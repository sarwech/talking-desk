import { describe, expect, it, vi } from 'vitest';
import { encodeWav, MIC_CONSTRAINTS, openMic, Resampler } from '../../src/scripts/talk/mic';

const tone = (hz: number, rate: number, seconds: number, amp = 0.5) =>
  Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));

function rms(x: Float32Array, from = 0, to = x.length) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / (to - from));
}

/** Resamples in uneven chunks, as the worklet's blocks arrive. */
function resample(input: Float32Array, from: number, chunk = 1024) {
  const r = new Resampler(from);
  const parts: Float32Array[] = [];
  for (let i = 0; i < input.length; i += chunk) parts.push(r.push(input.subarray(i, i + chunk)).slice());
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('Resampler', () => {
  it.each([48_000, 44_100, 32_000, 96_000])('brings %i Hz down to 16 kHz at the same pitch and loudness', (from) => {
    const out = resample(tone(1000, from, 1), from);
    // One second in, one second out (minus the filter's look-ahead).
    expect(out.length).toBeGreaterThan(15_950);
    expect(out.length).toBeLessThanOrEqual(16_000);
    expect(rms(out, 800, 15_000)).toBeCloseTo(0.5 / Math.SQRT2, 2);
    // Still 1 kHz, in phase with the input: sample n is sin(2π·1000·n/16000).
    let err = 0;
    for (let n = 800; n < 15_000; n++) err = Math.max(err, Math.abs(out[n] - 0.5 * Math.sin((2 * Math.PI * 1000 * n) / 16_000)));
    expect(err).toBeLessThan(0.01);
  });

  it('is the same whatever the chunking', () => {
    const input = tone(440, 44_100, 0.5);
    const a = resample(input, 44_100, 128);
    const b = resample(input, 44_100, 4096);
    const n = Math.min(a.length, b.length);
    expect(Math.abs(a.length - b.length)).toBeLessThanOrEqual(64);
    for (let i = 0; i < n; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(1e-6);
  });

  it('removes what 16 kHz cannot carry instead of folding it back', () => {
    // 11 kHz would alias to 5 kHz.
    expect(rms(resample(tone(11_000, 48_000, 0.5), 48_000), 800, 7000)).toBeLessThan(0.005);
    // Speech frequencies pass.
    expect(rms(resample(tone(3000, 48_000, 0.5), 48_000), 800, 7000)).toBeCloseTo(0.5 / Math.SQRT2, 2);
    expect(rms(resample(tone(6500, 48_000, 0.5), 48_000), 800, 7000)).toBeGreaterThan(0.3);
  });

  it('passes 16 kHz through untouched', () => {
    const input = tone(500, 16_000, 0.1);
    expect(resample(input, 16_000)).toEqual(input);
  });
});

describe('encodeWav', () => {
  it('writes a 16-bit mono PCM header and clips', () => {
    const bytes = encodeWav(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]));
    const view = new DataView(bytes.buffer);
    const text = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
    expect(bytes.length).toBe(44 + 14);
    expect([text(0), text(8), text(12), text(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect(view.getUint32(4, true)).toBe(36 + 14);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(28, true)).toBe(32_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(14);
    const samples = Array.from({ length: 7 }, (_, i) => view.getInt16(44 + i * 2, true));
    expect(samples).toEqual([0, 16384, -16383, 32767, -32767, 32767, -32767]); // Math.round(±16383.5)
  });

  it('holds 20 seconds in 640 KB', () => {
    expect(encodeWav(new Float32Array(20 * 16_000)).length).toBe(640_044);
  });
});

// ── openMic with fake audio objects ──────────────────────────────────────────

class FakeNode {
  connected: unknown[] = [];
  disconnected = false;
  connect(to: unknown) {
    this.connected.push(to);
  }
  disconnect() {
    this.disconnected = true;
  }
}

function fakeAudio(sampleRate = 48_000) {
  const tap = Object.assign(new FakeNode(), { port: { onmessage: null as ((e: { data: Float32Array }) => void) | null }, options: undefined as unknown });
  const source = new FakeNode();
  const sink = Object.assign(new FakeNode(), { gain: { value: 1 } });
  const modules: string[] = [];
  const ctx = {
    sampleRate,
    destination: {},
    audioWorklet: { addModule: vi.fn(async (url: string) => void modules.push(url)) },
    createMediaStreamSource: vi.fn(() => source),
    createGain: () => sink,
  };
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      constructor(_ctx: unknown, name: string, options: unknown) {
        tap.options = { name, ...(options as object) };
        return tap;
      }
    },
  );
  const track = { stopped: false, stop: () => (track.stopped = true), listeners: [] as (() => void)[], addEventListener: (_: string, l: () => void) => track.listeners.push(l) };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  return { ctx: ctx as unknown as AudioContext, tap, source, sink, modules, track, stream: stream as unknown as MediaStream };
}

describe('openMic', () => {
  it('asks for an echo-cancelled microphone before awaiting anything, and taps it at 16 kHz', async () => {
    const a = fakeAudio(48_000);
    const order: string[] = [];
    const getUserMedia = vi.fn(async (c: MediaStreamConstraints) => {
      order.push('getUserMedia');
      expect(c).toEqual(MIC_CONSTRAINTS);
      return a.stream;
    });
    (a.ctx.audioWorklet.addModule as any).mockImplementation(async (url: string) => void order.push(`addModule ${url}`));
    const got: Float32Array[] = [];
    const opening = openMic({ audioContext: a.ctx, getUserMedia, onSamples: (s) => got.push(s.slice()) });
    expect(getUserMedia).toHaveBeenCalledTimes(1); // synchronously: still inside the tap
    const mic = await opening;
    expect(order).toEqual(['getUserMedia', 'addModule /talk/mic-worklet.js']);
    expect(MIC_CONSTRAINTS.audio).toMatchObject({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
    expect(a.tap.options).toMatchObject({ name: 'talk-mic', channelCount: 1, channelCountMode: 'explicit' });
    expect(a.source.connected).toEqual([a.tap]);
    expect(a.sink.gain.value).toBe(0); // nothing of the microphone reaches the speakers

    // Three 1024-sample blocks at 48 kHz are about 1024 samples at 16 kHz.
    const block = tone(300, 48_000, 3072 / 48_000);
    for (let i = 0; i < 3; i++) a.tap.port.onmessage!({ data: block.subarray(i * 1024, (i + 1) * 1024) });
    const total = got.reduce((n, s) => n + s.length, 0);
    expect(total).toBeGreaterThan(980);
    expect(total).toBeLessThanOrEqual(1024);

    mic.close();
    mic.close();
    expect(a.track.stopped).toBe(true);
    expect([a.source.disconnected, a.tap.disconnected, a.sink.disconnected]).toEqual([true, true, true]);
    expect(a.tap.port.onmessage).toBeNull();
  });

  it('reports a lost microphone, but not one it closed itself', async () => {
    const a = fakeAudio();
    const onEnded = vi.fn();
    const mic = await openMic({ audioContext: a.ctx, getUserMedia: async () => a.stream, onSamples: () => {}, onEnded });
    a.track.listeners[0]();
    expect(onEnded).toHaveBeenCalledTimes(1);
    mic.close();
    a.track.listeners[0]();
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('rejects with the browser error when the microphone is refused', async () => {
    const a = fakeAudio();
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    await expect(openMic({ audioContext: a.ctx, getUserMedia: () => Promise.reject(denied), onSamples: () => {} })).rejects.toBe(denied);
  });

  it('releases the microphone if the worklet cannot load', async () => {
    const a = fakeAudio();
    (a.ctx.audioWorklet.addModule as any).mockRejectedValue(new Error('blocked by CSP'));
    await expect(openMic({ audioContext: a.ctx, getUserMedia: async () => a.stream, onSamples: () => {} })).rejects.toThrow('blocked');
    await new Promise((r) => setImmediate(r));
    expect(a.track.stopped).toBe(true);
  });
});
