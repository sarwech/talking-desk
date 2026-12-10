/**
 * The microphone for voice mode: asks for it, taps it with an AudioWorklet on
 * the session's AudioContext and hands the page 16 kHz mono samples. Also the
 * two bits of audio plumbing around it: the resampler and the WAV encoder for
 * uploads.
 */

export const MIC_RATE = 16_000;

/** Echo cancellation matters most: the AI's voice comes out of the same device. */
export const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
};

/** Served from public/: the CSP only allows worklets from this origin. */
const WORKLET_URL = '/talk/mic-worklet.js';

export interface MicOptions {
  /** The session's context, created in the tap that started it. */
  audioContext: AudioContext;
  /** 16 kHz mono samples, in blocks of about 20 ms. */
  onSamples(samples: Float32Array): void;
  /** The microphone went away (unplugged, permission withdrawn). */
  onEnded?(): void;
  getUserMedia?(constraints: MediaStreamConstraints): Promise<MediaStream>;
  workletUrl?: string;
}

export interface Mic {
  /** Stops capturing and releases the device (the browser's recording indicator goes off). */
  close(): void;
}

/**
 * Opens the microphone. Call it inside the tap that starts voice mode: the
 * permission prompt is asked for before anything is awaited. Rejects with the
 * browser's error (NotAllowedError, NotFoundError, …) when there's no
 * microphone to be had.
 */
export async function openMic(opts: MicOptions): Promise<Mic> {
  const ctx = opts.audioContext;
  const getUserMedia = opts.getUserMedia ?? ((c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c));
  const asked = getUserMedia(MIC_CONSTRAINTS);
  asked.catch(() => {});
  const stop = (stream: MediaStream) => stream.getTracks().forEach((t) => t.stop());

  let stream: MediaStream;
  try {
    await ctx.audioWorklet.addModule(opts.workletUrl ?? WORKLET_URL);
    stream = await asked;
  } catch (err) {
    asked.then(stop, () => {});
    throw err;
  }

  const resampler = new Resampler(ctx.sampleRate, MIC_RATE);
  let source: MediaStreamAudioSourceNode;
  let tap: AudioWorkletNode;
  let sink: GainNode;
  try {
    source = ctx.createMediaStreamSource(stream);
    tap = new AudioWorkletNode(ctx, 'talk-mic', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    // Browsers only run a node that leads to the output; the tap writes silence, and this keeps it that way.
    sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(tap);
    tap.connect(sink);
    sink.connect(ctx.destination);
  } catch (err) {
    // E.g. a browser that can't join a microphone and a context at different sample rates.
    stop(stream);
    throw err;
  }

  let closed = false;
  tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
    if (closed) return;
    const samples = resampler.push(e.data);
    if (samples.length) opts.onSamples(samples);
  };
  const ended = () => {
    if (!closed) opts.onEnded?.();
  };
  for (const track of stream.getAudioTracks()) track.addEventListener('ended', ended);

  return {
    close() {
      if (closed) return;
      closed = true;
      tap.port.onmessage = null;
      for (const node of [source, tap, sink]) {
        try {
          node.disconnect();
        } catch {
          // the context is already closed
        }
      }
      stop(stream);
    },
  };
}

/** Half-width of the low-pass, in input samples at the cutoff's scale. */
const TAPS_EACH_SIDE = 12;
const PHASES = 64;

/**
 * Streaming sample-rate conversion (the microphone's 44.1 or 48 kHz down to
 * 16 kHz): a windowed-sinc low-pass evaluated at each output sample's
 * position, with the filter tabulated at 64 sub-sample offsets. Good enough
 * for speech recognition; nothing above ~7.4 kHz folds back.
 */
export class Resampler {
  /** Input samples per output sample. */
  private readonly step: number;
  private readonly half: number;
  private readonly table: Float32Array;
  /** The input not yet fully consumed, starting `half` samples before `position`'s integer part can reach. */
  private history: Float32Array;
  /** Where the next output sample sits, in samples from the start of `history`. */
  private position: number;

  constructor(
    readonly from: number,
    readonly to: number = MIC_RATE,
  ) {
    this.step = from / to;
    // Cutoff just under the lower Nyquist, as a fraction of the input rate.
    const cutoff = (0.46 * Math.min(from, to)) / from;
    this.half = Math.ceil(TAPS_EACH_SIDE / (2 * cutoff));
    const width = 2 * this.half;
    this.table = new Float32Array((PHASES + 1) * width);
    for (let p = 0; p <= PHASES; p++) {
      const frac = p / PHASES;
      let sum = 0;
      for (let k = 0; k < width; k++) {
        // The tap for the input sample k - half + 1 places after the output position's integer part.
        const t = k - this.half + 1 - frac;
        const x = 2 * cutoff * t;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        const window = 0.5 + 0.5 * Math.cos((Math.PI * t) / this.half);
        const h = Math.abs(t) >= this.half ? 0 : 2 * cutoff * sinc * window;
        this.table[p * width + k] = h;
        sum += h;
      }
      // Unity gain at DC for every phase.
      for (let k = 0; k < width; k++) this.table[p * width + k] /= sum;
    }
    this.history = new Float32Array(this.half - 1);
    this.position = this.half - 1;
  }

  /** Feeds input samples; returns the output samples they complete. */
  push(input: Float32Array): Float32Array {
    if (this.from === this.to) return input.slice();
    const buffer = new Float32Array(this.history.length + input.length);
    buffer.set(this.history);
    buffer.set(input, this.history.length);

    const width = 2 * this.half;
    const out = new Float32Array(Math.max(0, Math.ceil((buffer.length - this.half - this.position) / this.step) + 1));
    let n = 0;
    let pos = this.position;
    // An output at `pos` needs input from floor(pos) - half + 1 to floor(pos) + half.
    while (Math.floor(pos) + this.half < buffer.length) {
      const base = Math.floor(pos);
      const phase = Math.round((pos - base) * PHASES) * width;
      let acc = 0;
      for (let k = 0, i = base - this.half + 1; k < width; k++, i++) acc += buffer[i] * this.table[phase + k];
      out[n++] = acc;
      pos += this.step;
    }

    // Keep what the next output still needs.
    const keepFrom = Math.max(0, Math.floor(pos) - this.half + 1);
    this.history = buffer.slice(keepFrom);
    this.position = pos - keepFrom;
    return out.subarray(0, n);
  }
}

/** Mono samples (-1..1) as a 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, rate: number = MIC_RATE): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i);
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return bytes;
}
