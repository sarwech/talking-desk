/**
 * Reads the one audio format voice mode uploads: a RIFF/WAVE file holding
 * 16-bit mono PCM at 16 kHz. Anything else is refused before it can reach
 * (and be billed by) speech-to-text.
 */

export const WAV_RATE = 16_000;

export type Wav =
  | { ok: true; /** The samples: 16-bit little-endian, a view into the upload. */ pcm: Uint8Array; seconds: number }
  | { ok: false; reason: 'format' | 'short' | 'long' };

export interface WavLimits {
  minSeconds: number;
  maxSeconds: number;
}

const tag = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

export function readWav(bytes: Uint8Array, limits: WavLimits): Wav {
  const bad: Wav = { ok: false, reason: 'format' };
  if (bytes.byteLength < 44 || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') return bad;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let fmt = false;
  let at = 12;
  while (at + 8 <= bytes.byteLength) {
    const id = tag(bytes, at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.byteLength) return bad;
      const pcm = view.getUint16(body, true) === 1;
      const mono = view.getUint16(body + 2, true) === 1;
      const rate = view.getUint32(body + 4, true) === WAV_RATE;
      const bits = view.getUint16(body + 14, true) === 16;
      if (!pcm || !mono || !rate || !bits) return bad;
      fmt = true;
    } else if (id === 'data') {
      // The declared length must be what was sent: no trailing bytes smuggled past the header.
      if (!fmt || size === 0 || size % 2 !== 0 || body + size !== bytes.byteLength) return bad;
      const seconds = size / 2 / WAV_RATE;
      if (seconds < limits.minSeconds) return { ok: false, reason: 'short' };
      if (seconds > limits.maxSeconds) return { ok: false, reason: 'long' };
      return { ok: true, pcm: bytes.subarray(body, body + size), seconds };
    }
    at = body + size + (size % 2); // chunks are word-aligned
  }
  return bad;
}

/** The loudest sample, 0..1. */
export function peak(pcm: Uint8Array): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let max = 0;
  for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
    const v = Math.abs(view.getInt16(i, true));
    if (v > max) max = v;
  }
  return max / 32768;
}
