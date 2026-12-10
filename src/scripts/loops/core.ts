/**
 * Pure maths for the loop station (/fun/loops/): tempo grid, scheduling
 * windows, bar-quantised recording and WAV encoding. No Web Audio here, so it
 * all runs (and is tested) in Node. Adapted from an earlier stand-alone loop station
 * (src/audio/engine.js, dsp.js).
 */

/** One fixed tempo keeps the app to zero settings. */
export const BPM = 90;
export const BEATS_PER_BAR = 4;
/** Every loop is this many bars long. */
export const LOOP_BARS = 2;
/** Beat patterns are one bar of 16th notes. */
export const STEPS_PER_BAR = 16;
export const SLOTS = 4;

export const beatDur = (bpm = BPM) => 60 / bpm;
export const barDur = (bpm = BPM) => (60 / bpm) * BEATS_PER_BAR;
export const loopDur = (bpm = BPM) => barDur(bpm) * LOOP_BARS;

/** Where `now` sits in a cycle of `dur` seconds that started at `origin`, 0–1 (0 before it starts). */
export function phase(now: number, origin: number, dur: number): number {
  if (now <= origin || dur <= 0) return 0;
  return ((now - origin) % dur) / dur;
}

/**
 * The first grid line (origin + k·unit, k ≥ 0) at or after `now + lead`.
 * Recording starts on the next bar line: `lead` leaves time to schedule it.
 */
export function nextBoundary(now: number, origin: number, unit: number, lead = 0): number {
  const t = now + lead;
  if (t <= origin) return origin;
  return origin + Math.ceil((t - origin) / unit - 1e-9) * unit;
}

export interface Tick {
  time: number;
  /** Beat number from the origin; negative during the count-in. */
  n: number;
}

/** Every grid line in [from, to), including the ones before the origin (the count-in). */
export function gridTimes(from: number, to: number, origin: number, unit: number): Tick[] {
  const out: Tick[] = [];
  // (+ 0 turns a -0 into 0.)
  for (let n = Math.ceil((from - origin) / unit - 1e-9) + 0; origin + n * unit < to; n++) out.push({ time: origin + n * unit, n });
  return out;
}

export interface Hit<S extends string = string> {
  sound: S;
  /** 16th-note step within the bar, 0–15. */
  step: number;
}

/** The pattern's hits in [from, to), repeating every `cycle` seconds from `origin` (never before it). */
export function patternTimes<S extends string>(
  pattern: readonly Hit<S>[],
  from: number,
  to: number,
  origin: number,
  cycle: number,
  steps = STEPS_PER_BAR,
): { sound: S; time: number }[] {
  const out: { sound: S; time: number }[] = [];
  const a = Math.max(from, origin);
  if (to <= a) return out;
  for (const hit of pattern) {
    const offset = (hit.step / steps) * cycle;
    for (let k = Math.max(0, Math.ceil((a - origin - offset) / cycle - 1e-9)); ; k++) {
      const time = origin + k * cycle + offset;
      if (time >= to) break;
      if (time >= a) out.push({ sound: hit.sound, time });
    }
  }
  return out.sort((x, y) => x.time - y.time);
}

/** What the capture worklet posts: a run of mono samples starting at an AudioContext frame. */
export interface Chunk {
  frame: number;
  data: Float32Array;
}

/** `len` samples of captured audio from `startFrame`, gaps left silent. */
export function assemble(chunks: readonly Chunk[], startFrame: number, len: number): Float32Array {
  const out = new Float32Array(len);
  for (const c of chunks) {
    const o = c.frame - startFrame;
    if (o + c.data.length <= 0 || o >= len) continue;
    const a = Math.max(0, -o);
    const b = Math.min(c.data.length, len - o);
    out.set(c.data.subarray(a, b), o + a);
  }
  return out;
}

/**
 * A recording that started `start` seconds in (on a bar line, maybe mid-loop)
 * is rotated so its first sample plays at that point of the loop: sample i of
 * the result plays at origin + i/sr (mod the loop).
 */
export function alignToLoop(data: Float32Array, start: number, origin: number, sr: number): Float32Array {
  const len = data.length;
  if (!len) return data;
  const dur = len / sr;
  const shift = Math.round((((start - origin) % dur) + dur) % dur * sr) % len;
  if (!shift) return data.slice();
  const out = new Float32Array(len);
  out.set(data.subarray(0, len - shift), shift);
  out.set(data.subarray(len - shift), 0);
  return out;
}

export function peak(data: Float32Array): number {
  let p = 0;
  for (let i = 0; i < data.length; i++) {
    const v = Math.abs(data[i]);
    if (v > p) p = v;
  }
  return p;
}

export function rms(data: Float32Array): number {
  if (!data.length) return 0;
  let s = 0;
  for (let i = 0; i < data.length; i++) s += data[i] * data[i];
  return Math.sqrt(s / data.length);
}

/** The gain that brings a take with peak `p` to `target`, boosting quiet takes by at most `maxGain`. */
export function normalGain(p: number, target = 0.8, maxGain = 8): number {
  return p < 1e-5 ? 1 : Math.min(maxGain, target / p);
}

/** Scales to `target` peak, boosting quiet takes by at most `maxGain`. In place. */
export function normalize(data: Float32Array, target = 0.8, maxGain = 8): Float32Array {
  const g = normalGain(peak(data), target, maxGain);
  if (g === 1) return data;
  for (let i = 0; i < data.length; i++) data[i] *= g;
  return data;
}

/** Short linear fades at both ends so the loop seam doesn't click. In place. */
export function fadeEdges(data: Float32Array, n = 128): Float32Array {
  const len = data.length;
  const f = Math.min(n, len >> 1);
  for (let i = 0; i < f; i++) {
    const g = i / f;
    data[i] *= g;
    data[len - 1 - i] *= g;
  }
  return data;
}

/** 16-bit PCM WAV (1 or 2 channels). */
export function encodeWav(channels: readonly Float32Array[], sampleRate: number): ArrayBuffer {
  const numCh = Math.min(2, channels.length);
  const len = channels[0]?.length ?? 0;
  const blockAlign = numCh * 2;
  const dataSize = len * blockAlign;
  const ab = new ArrayBuffer(44 + dataSize);
  const v = new DataView(ab);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, numCh, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataSize, true);
  let off = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i] || 0));
      v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
  }
  return ab;
}

/** Reads back a 16-bit PCM WAV from encodeWav (for tests and the e2e check). */
export function decodeWav(ab: ArrayBuffer): { sampleRate: number; channels: Float32Array[] } {
  const v = new DataView(ab);
  const numCh = v.getUint16(22, true);
  const sampleRate = v.getUint32(24, true);
  const dataSize = v.getUint32(40, true);
  const len = dataSize / (numCh * 2);
  const channels = Array.from({ length: numCh }, () => new Float32Array(len));
  let off = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = v.getInt16(off, true);
      channels[c][i] = s < 0 ? s / 0x8000 : s / 0x7fff;
      off += 2;
    }
  }
  return { sampleRate, channels };
}

/** "loops-90bpm-2026-11-10-14-05.wav" */
export function mixFileName(date = new Date(), bpm = BPM): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}-${p(date.getHours())}-${p(date.getMinutes())}`;
  return `loops-${bpm}bpm-${stamp}.wav`;
}
