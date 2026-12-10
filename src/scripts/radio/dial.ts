/**
 * The radio's dial, as numbers: where each station sits on the FM scale, how
 * well the needle is tuned to it, and how the needle settles. Pure functions,
 * shared by the page, the 3D radio and the tests.
 */

/** Ends of the scale, in MHz. */
export const MIN_FREQ = 87.5;
export const MAX_FREQ = 108.5;
/** First and last station. The rest are spread evenly between them. */
const FIRST = 88.5;
const LAST = 107.5;

/** Closer than this (MHz), a station comes in clear. */
export const CLEAR = 0.08;
/** Further than this, it's only static. */
export const REACH = 0.6;
/**
 * Let go within this of a station and the needle settles on it. Stations are
 * about 1.46 MHz apart, so letting go anywhere settles on the nearest one;
 * the static is for the journey (and for Shift+arrow fine-tuning).
 */
export const CAPTURE = 0.8;

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const round1 = (v: number) => Math.round(v * 10) / 10;

/** Frequencies for `count` stations, spread evenly, to one decimal. */
export function stationFreqs(count: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [round1((FIRST + LAST) / 2)];
  const step = (LAST - FIRST) / (count - 1);
  return Array.from({ length: count }, (_, i) => round1(FIRST + i * step));
}

/** 0–1 along the scale. */
export const freqToUnit = (f: number) => (clamp(f, MIN_FREQ, MAX_FREQ) - MIN_FREQ) / (MAX_FREQ - MIN_FREQ);
export const unitToFreq = (u: number) => MIN_FREQ + clamp(u, 0, 1) * (MAX_FREQ - MIN_FREQ);

/** Index of the station nearest `f`, and how far it is (MHz). */
export function nearest(freqs: readonly number[], f: number): { index: number; distance: number } {
  let index = -1;
  let distance = Infinity;
  freqs.forEach((s, i) => {
    const d = Math.abs(s - f);
    if (d < distance) {
      distance = d;
      index = i;
    }
  });
  return { index, distance };
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Signal strength 0–1 at `distance` MHz from a station: 1 when clear, 0 past REACH. */
export const strength = (distance: number) => 1 - smoothstep(CLEAR, REACH, distance);

/** The station's level and the static's, for a signal strength. They cross over smoothly. */
export function mix(s: number): { show: number; noise: number } {
  const show = Math.pow(clamp(s, 0, 1), 1.6);
  // A whisper of hiss stays even when tuned in, like a real set.
  const noise = 0.03 + 0.97 * Math.pow(1 - clamp(s, 0, 1), 1.3);
  return { show, noise };
}

/** Where the needle should come to rest after being let go at `f`: a station if one is close, else where it is. */
export function snapTarget(freqs: readonly number[], f: number, capture = CAPTURE): number {
  const { index, distance } = nearest(freqs, f);
  return index >= 0 && distance <= capture ? freqs[index] : clamp(f, MIN_FREQ, MAX_FREQ);
}

/** The station `dir` steps along from `f` (−1 left, +1 right); stays at the ends. */
export function stepStation(freqs: readonly number[], f: number, dir: -1 | 1): number {
  const eps = 0.05;
  if (dir > 0) return freqs.find((s) => s > f + eps) ?? freqs[freqs.length - 1];
  for (let i = freqs.length - 1; i >= 0; i--) if (freqs[i] < f - eps) return freqs[i];
  return freqs[0];
}

/**
 * One step of a critically damped spring pulling `x` (moving at `v`) towards
 * `target`: no overshoot, a gentle settle. `omega` sets how quick.
 */
export function springStep(x: number, v: number, target: number, dt: number, omega = 9): { x: number; v: number } {
  const t = Math.min(dt, 0.1);
  const d = x - target;
  const e = Math.exp(-omega * t);
  const c = v + omega * d;
  return { x: target + (d + c * t) * e, v: (v - c * omega * t) * e };
}

/** A fling's velocity after `dt` of friction. */
export const friction = (v: number, dt: number, k = 5) => v * Math.exp(-k * Math.min(dt, 0.1));

/** "94.3" */
export const formatFreq = (f: number) => round1(f).toFixed(1);

/** 3623 → "1 h 0 min", 2136 → "36 min". */
export function formatDuration(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return '';
  const m = Math.round(sec / 60);
  if (m < 60) return `${Math.max(1, m)} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
