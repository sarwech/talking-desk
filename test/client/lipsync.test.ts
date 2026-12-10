import { describe, expect, it } from 'vitest';
import { DRIVEN_KEYS, LipSync, type Weights } from '../../src/scripts/talk/lipsync';
import { OVR_TO_ARKIT, VISEMES, VISEME_ARKIT_KEYS } from '../../src/scripts/talk/visemes';

/** Synthetic ElevenLabs-style alignment at a fixed speaking rate. */
function align(text: string, charsPerSecond = 14) {
  const chars = [...text];
  const step = 1000 / charsPerSecond;
  return { chars, startsMs: chars.map((_, i) => i * step), durationsMs: chars.map(() => step) };
}

const MOUTH = VISEME_ARKIT_KEYS;
const mouthSum = (w: Weights) => MOUTH.reduce((s, k) => s + w[k], 0);

/** Samples frames every `step` ms over [from, to). */
function run(ls: LipSync, from: number, to: number, level: number | ((t: number) => number) = 0.5, step = 1000 / 60) {
  const out: { t: number; w: Weights }[] = [];
  for (let t = from; t < to; t += step) out.push({ t, w: ls.frame(t, typeof level === 'number' ? level : level(t)) });
  return out;
}

describe('visemes table', () => {
  it('covers all 15 Oculus visemes with weights in 0..1', () => {
    expect(VISEMES).toHaveLength(15);
    for (const v of VISEMES) {
      const mix = OVR_TO_ARKIT[`viseme_${v}`];
      expect(mix).toBeDefined();
      for (const value of Object.values(mix)) expect(value).toBeGreaterThan(0), expect(value).toBeLessThanOrEqual(1);
    }
    expect(OVR_TO_ARKIT.viseme_aa).toEqual({ jawOpen: 0.6 });
    expect(VISEME_ARKIT_KEYS).toContain('mouthRollLower');
  });
});

describe('LipSync', () => {
  it('drives every key, clamped, in a fresh object each frame', () => {
    const ls = new LipSync();
    const a = ls.frame(0, 0);
    const b = ls.frame(16, 0);
    expect(a).not.toBe(b);
    expect(Object.keys(a).sort()).toEqual([...DRIVEN_KEYS].sort());
    a.jawOpen = 99;
    expect(ls.frame(32, 0).jawOpen).toBe(0);
    // Mouth only: blinks, gaze and brows come from idle.ts.
    expect(DRIVEN_KEYS).toEqual([...VISEME_ARKIT_KEYS]);
    expect(DRIVEN_KEYS).not.toContain('eyeBlinkLeft');
  });

  it('peaks while the word is heard, and is silent before and after', () => {
    const ls = new LipSync();
    // "papa" heard from atMs + 500 for 400 ms.
    ls.onAlignment(['p', 'a', 'p', 'a'], [500, 600, 700, 800], [100, 100, 100, 100], 1000);
    const frames = run(ls, 0, 3000);
    const at = (t: number) => frames.find((f) => f.t >= t)!.w;
    expect(mouthSum(at(1300))).toBe(0);
    expect(mouthSum(at(2100))).toBe(0);
    const peak = frames.reduce((best, f) => (f.w.jawOpen > best.w.jawOpen ? f : best));
    expect(peak.w.jawOpen).toBeGreaterThan(0.3);
    expect(peak.t).toBeGreaterThanOrEqual(1500 - 60);
    expect(peak.t).toBeLessThanOrEqual(1900);
    // The bilabials close the lips (mouthRoll) inside the word too.
    expect(Math.max(...frames.map((f) => f.w.mouthRollLower))).toBeGreaterThan(0.5);
  });

  it('places each word at its own start time', () => {
    const ls = new LipSync();
    const { chars, startsMs, durationsMs } = align('Hi, I am Sarwech. Nice to meet you.');
    ls.onAlignment(chars, startsMs, durationsMs, 10_000);
    const frames = run(ls, 9_000, 14_000);
    const firstActive = frames.find((f) => mouthSum(f.w) > 0.05)!;
    expect(firstActive.t).toBeGreaterThan(10_000 - 60);
    expect(firstActive.t).toBeLessThan(10_000 + 150);
    // "Nice" starts at char 18.
    const nice = 10_000 + startsMs[18];
    expect(Math.max(...frames.filter((f) => f.t > nice && f.t < nice + 200).map((f) => mouthSum(f.w)))).toBeGreaterThan(0.2);
    const end = 10_000 + startsMs[chars.length - 1] + durationsMs[chars.length - 1];
    expect(frames.filter((f) => f.t > end + 150).every((f) => mouthSum(f.w) === 0)).toBe(true);
  });

  it('clamps everything to 0..1 whatever the gains or level', () => {
    const ls = new LipSync({ mouthGain: 12, jawGain: 12 });
    const { chars, startsMs, durationsMs } = align('Approach far away, momma papa.');
    ls.onAlignment(chars, startsMs, durationsMs, 0);
    let maxJaw = 0;
    for (const { w } of run(ls, 0, 3000, (t) => (t % 300 < 150 ? 5 : Number.NaN))) {
      for (const k of DRIVEN_KEYS) {
        expect(w[k]).toBeGreaterThanOrEqual(0);
        expect(w[k]).toBeLessThanOrEqual(1);
      }
      maxJaw = Math.max(maxJaw, w.jawOpen);
    }
    expect(maxJaw).toBe(1);
    ls.mouthGain = -3;
    ls.jawGain = -3;
    ls.onAlignment(chars, startsMs, durationsMs, 3000);
    for (const { w } of run(ls, 3000, 5000)) expect(w.jawOpen).toBe(0);
  });

  it('clear() drops everything that was queued', () => {
    const ls = new LipSync();
    const { chars, startsMs, durationsMs } = align('Mama papa mama papa');
    ls.onAlignment(chars, startsMs, durationsMs, 1000);
    expect(Math.max(...run(ls, 1000, 1400).map((f) => mouthSum(f.w)))).toBeGreaterThan(0.2);
    ls.clear();
    expect(run(ls, 1400, 3000).every((f) => mouthSum(f.w) === 0)).toBe(true);
  });

  it('closes the mouth when the audio goes quiet, but ignores a level source that never moves', () => {
    const { chars, startsMs, durationsMs } = align('Mama papa mama papa mama papa');
    const gated = new LipSync();
    gated.onAlignment(chars, startsMs, durationsMs, 0);
    const frames = run(gated, 0, 2000, (t) => (t < 600 ? 0.4 : 0));
    expect(Math.max(...frames.filter((f) => f.t < 600).map((f) => f.w.jawOpen))).toBeGreaterThan(0.3);
    // Release is ~120 ms: well after the level drops, the mouth is shut.
    expect(Math.max(...frames.filter((f) => f.t > 1000).map((f) => mouthSum(f.w)))).toBeLessThan(0.01);

    const ungated = new LipSync();
    ungated.onAlignment(chars, startsMs, durationsMs, 0);
    expect(Math.max(...run(ungated, 0, 2000, 0).map((f) => f.w.jawOpen))).toBeGreaterThan(0.3);
  });

  it('copes with digits, symbols, punctuation, emoji and odd input', () => {
    const ls = new LipSync();
    const text = 'In 2026, I’d say 50% — “really”! (ok?) 3.5x… 😀 #1 @me';
    const { chars, startsMs, durationsMs } = align(text);
    expect(() => ls.onAlignment(chars, startsMs, durationsMs, 0)).not.toThrow();
    // "2026" is spoken as words, so the mouth moves while it's heard.
    const t2026 = startsMs[3];
    const frames = run(ls, 0, 6000);
    expect(Math.max(...frames.filter((f) => f.t > t2026 && f.t < t2026 + 280).map((f) => mouthSum(f.w)))).toBeGreaterThan(0.1);
    expect(() => ls.onAlignment(['', ' ', '.', ','], [0, 1, 2, Number.NaN], [1, 1, -5, 1], 0)).not.toThrow();
    expect(() => ls.onAlignment(['a', 'b'], [0], [10, 10, 10], 0)).not.toThrow();
    expect(() => ls.onAlignment([], [], [], 0)).not.toThrow();
  });

  it('handles chunks that arrive out of order', () => {
    const ls = new LipSync();
    ls.onAlignment(['m', 'a', 'm', 'a'], [0, 80, 160, 240], [80, 80, 80, 80], 5000);
    ls.onAlignment(['p', 'a', 'p', 'a'], [0, 80, 160, 240], [80, 80, 80, 80], 1000);
    const frames = run(ls, 900, 5500);
    expect(Math.max(...frames.filter((f) => f.t < 1400).map((f) => f.w.jawOpen))).toBeGreaterThan(0.2);
    expect(Math.max(...frames.filter((f) => f.t > 5000).map((f) => f.w.jawOpen))).toBeGreaterThan(0.2);
  });

  it('is cheap per frame', () => {
    const ls = new LipSync();
    const text = 'Hi, I am an AI version of Sarwech. Ask me about my work, what I am building now, and how we could work together. '.repeat(4);
    const { chars, startsMs, durationsMs } = align(text);
    ls.onAlignment(chars, startsMs, durationsMs, 0);
    const n = 20_000;
    for (let i = 0; i < 2000; i++) ls.frame(i, 0.3); // warm up
    const t0 = performance.now();
    for (let i = 0; i < n; i++) ls.frame(2000 + i * 1.5, 0.3);
    const perFrame = (performance.now() - t0) / n;
    expect(perFrame).toBeLessThan(0.2);
  });
});
