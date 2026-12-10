/** Synthetic microphone signals for the voice-mode tests: 16 kHz mono, deterministic. */

export const RATE = 16_000;

function random(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1;
}

function scaleTo(x: Float32Array, level: number) {
  let sum = 0;
  for (const v of x) sum += v * v;
  const k = level / Math.sqrt(sum / x.length || 1);
  return x.map((v) => v * k);
}

/** Steady hiss (a room, a fan) at an RMS level. */
export function noise(seconds: number, level: number, seed = 1) {
  const r = random(seed);
  return scaleTo(Float32Array.from({ length: Math.round(seconds * RATE) }, () => r() + r() + r()), level);
}

/** A voiced buzz (140 Hz and its harmonics) in four syllables a second: loud, quiet, loud, like talking. */
export function speech(seconds: number, level: number) {
  const out = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    const inSyllable = (t % 0.25) / 0.2;
    const envelope = inSyllable < 1 ? Math.sin(Math.PI * inSyllable) : 0;
    let voiced = 0;
    for (let h = 1; h <= 12; h++) voiced += Math.sin(2 * Math.PI * 140 * h * t) / h;
    out[i] = envelope * voiced;
  }
  return scaleTo(out, level);
}

export function join(...parts: Float32Array[]) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** `a` with `b` mixed in from `atSeconds`. */
export function mix(a: Float32Array, b: Float32Array, atSeconds: number) {
  const out = a.slice();
  const from = Math.round(atSeconds * RATE);
  for (let i = 0; i < b.length && from + i < out.length; i++) out[from + i] += b[i];
  return out;
}
