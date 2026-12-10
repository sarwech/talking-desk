import { describe, expect, it } from 'vitest';
import type { AvatarState } from '../../src/scripts/talk/avatar';
import {
  BLINK,
  EYE_LIMITS,
  FACE_KEYS,
  FaceMotion,
  HEAD_LIMITS,
  POINTER_HOLD_MS,
  writeFaceWeights,
  type FacePose,
} from '../../src/scripts/talk/idle';
import type { Weights } from '../../src/scripts/talk/lipsync';

const seeded =
  (seed = 1) =>
  () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

const STEP = 1000 / 60;

interface Sample extends FacePose {
  t: number;
  gazeYaw: number;
  gazePitch: number;
}

/** Runs the motion over [from, to) at 60 fps, copying each pose. */
function run(m: FaceMotion, from: number, to: number, opts: { level?: number; each?: (t: number) => void } = {}) {
  const out: Sample[] = [];
  for (let t = from; t < to; t += STEP) {
    opts.each?.(t);
    const p = m.update(t, opts.level ?? 0);
    out.push({ ...p, t, gazeYaw: p.headYaw + p.eyeYaw, gazePitch: p.headPitch + p.eyePitch });
  }
  return out;
}

/** Start times of blinks (eyelids leaving 0). */
function blinkStarts(samples: Sample[]) {
  const starts: number[] = [];
  let last = 0;
  for (const s of samples) {
    if (s.blink > 0 && last === 0) starts.push(s.t);
    last = s.blink;
  }
  return starts;
}

describe('FaceMotion blinks', () => {
  it('blinks every 2–6 s for 120–180 ms, with the occasional double blink', () => {
    // Reduced motion: blinks only, so no glance can trigger an extra one.
    const m = new FaceMotion({ random: seeded(7), reducedMotion: true });
    const samples = run(m, 0, 600_000);
    const starts = blinkStarts(samples);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    const doubles = gaps.filter((g) => g < 1000);
    expect(starts.length).toBeGreaterThan(600 / 6);
    expect(starts.length).toBeLessThan(600 / 2 + doubles.length + 1);
    for (const g of gaps) {
      // A quick second blink 60–140 ms after the first, else 2–6 s.
      const [lo, hi] =
        g < 1000 ? [BLINK.minMs + 60, BLINK.maxMs + 140] : [BLINK.minMs + BLINK.minGap, BLINK.maxMs + BLINK.maxGap];
      expect(g).toBeGreaterThanOrEqual(lo - STEP);
      expect(g).toBeLessThanOrEqual(hi + STEP);
    }
    // ~15% of blinks are doubles, and never triples.
    expect(doubles.length / starts.length).toBeGreaterThan(0.05);
    expect(doubles.length / starts.length).toBeLessThan(0.25);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i - 1] < 1000 && gaps[i] < 1000).toBe(false);

    // Each blink lasts 120–180 ms and closes fully.
    for (const start of starts.slice(0, 40)) {
      let closedFor = 0;
      for (let i = samples.findIndex((s) => s.t === start); samples[i].blink > 0; i++) closedFor += STEP;
      expect(closedFor).toBeGreaterThanOrEqual(BLINK.minMs - 2 * STEP);
      expect(closedFor).toBeLessThanOrEqual(BLINK.maxMs + STEP);
    }
    expect(Math.max(...samples.map((s) => s.blink))).toBeGreaterThan(0.95);
  });

  it('never drops a blink at a low frame rate: each one shows closed in some frame', () => {
    // 3 fps: a frame every 333 ms, longer than any blink.
    const m = new FaceMotion({ random: seeded(5), reducedMotion: true });
    const fast = new FaceMotion({ random: seeded(5), reducedMotion: true });
    const slow: number[] = [];
    for (let t = 0; t < 60_000; t += 1000 / 3) slow.push(m.update(t).blink);
    const closedFrames = slow.filter((b) => b >= 0.5).length;
    const blinks60 = blinkStarts(run(fast, 0, 60_000)).length;
    // Doubles can merge into one slow frame; otherwise one closed frame per blink, and never two in a row.
    expect(closedFrames).toBeGreaterThanOrEqual(Math.floor(blinks60 * 0.8));
    expect(closedFrames).toBeLessThanOrEqual(blinks60);
    expect(slow.some((b, i) => b >= 0.5 && slow[i + 1] >= 0.5)).toBe(false);
  });

  it('with reduced motion only blinks: no gaze, head or brow movement', () => {
    const m = new FaceMotion({ random: seeded(3), reducedMotion: true });
    const samples = run(m, 0, 30_000, {
      level: 0.4,
      each: (t) => m.setPointer(Math.sin(t / 300), Math.cos(t / 500), t),
    });
    const still = [
      'eyeYaw',
      'eyePitch',
      'headYaw',
      'headPitch',
      'headRoll',
      'browInner',
      'browOuterLeft',
      'browOuterRight',
    ] as const;
    for (const s of samples) for (const k of still) expect(s[k]).toBe(0);
    expect(blinkStarts(samples).length).toBeGreaterThan(4);
  });

  it('a big glance sometimes brings a blink, never closer than 0.8 s to the last one', () => {
    const m = new FaceMotion({ random: seeded(5) });
    const starts = blinkStarts(run(m, 0, 600_000));
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    expect(gaps.filter((g) => g >= 1000 && g < BLINK.minGap).length).toBeGreaterThan(0);
    for (const g of gaps) expect(g <= BLINK.maxMs + 140 + STEP || g >= 800 - STEP).toBe(true);
  });
});

describe('FaceMotion gaze', () => {
  it('follows the pointer: the eyes lead, the head follows and stays within its limits', () => {
    const m = new FaceMotion({ random: seeded(11) });
    run(m, 0, 2000); // settle into idle
    const t0 = 2000;
    const before = m.update(t0);
    const head0 = before.headYaw;
    m.setPointer(1, 0, t0);
    const at = (ms: number) => {
      const s = run(m, t0 + STEP, t0 + ms);
      return s[s.length - 1];
    };
    const early = at(150);
    // Eyes are most of the way there; the head has barely started.
    expect(early.eyeYaw).toBeGreaterThan(8);
    expect(early.headYaw - head0).toBeLessThan(0.5 * (HEAD_LIMITS.yaw - head0));
    m.setPointer(1, 0, t0 + 150);
    const late = run(m, t0 + 150, t0 + 1500).at(-1)!;
    expect(late.headYaw).toBeGreaterThan(HEAD_LIMITS.yaw - 2);
    expect(late.headYaw).toBeLessThanOrEqual(HEAD_LIMITS.yaw);
    expect(late.eyeYaw).toBeGreaterThan(10);
    expect(late.eyeYaw).toBeLessThanOrEqual(EYE_LIMITS.yaw);

    // Left and up.
    m.setPointer(-0.6, 0.8, t0 + 1500);
    const ul = run(m, t0 + 1500, t0 + 3000).at(-1)!;
    expect(ul.headYaw).toBeLessThan(-5);
    expect(ul.eyeYaw).toBeLessThan(0);
    expect(ul.headPitch).toBeGreaterThan(3);
    expect(ul.eyePitch).toBeGreaterThan(0);
  });

  it('keeps the head within ±limits whatever the pointer does', () => {
    const m = new FaceMotion({ random: seeded(13) });
    const rnd = seeded(99);
    const samples = run(m, 0, 60_000, { level: 0.5, each: (t) => m.setPointer((rnd() - 0.5) * 6, (rnd() - 0.5) * 6, t) });
    for (const s of samples) {
      expect(Math.abs(s.headYaw)).toBeLessThanOrEqual(HEAD_LIMITS.yaw);
      expect(Math.abs(s.headPitch)).toBeLessThanOrEqual(HEAD_LIMITS.pitch);
      expect(Math.abs(s.headRoll)).toBeLessThanOrEqual(HEAD_LIMITS.roll);
      expect(Math.abs(s.eyeYaw)).toBeLessThanOrEqual(EYE_LIMITS.yaw);
      expect(Math.abs(s.eyePitch)).toBeLessThanOrEqual(EYE_LIMITS.pitch);
    }
  });

  it('goes back to glancing around once the pointer stops moving', () => {
    const m = new FaceMotion({ random: seeded(17) });
    m.setPointer(1, 1, 0);
    run(m, 0, 1000);
    expect(m.following(1000)).toBe(true);
    expect(m.following(POINTER_HOLD_MS + 1)).toBe(false);
    const after = run(m, 1000, 20_000).filter((s) => s.t > POINTER_HOLD_MS + 1500);
    // No longer pinned to the top right corner.
    expect(Math.min(...after.map((s) => s.gazeYaw))).toBeLessThan(10);
    m.setPointer(1, 0, 20_000);
    m.clearPointer();
    expect(m.following(20_001)).toBe(false);
  });

  it('glances around every 1.5–4 s and keeps coming back to the viewer', () => {
    const m = new FaceMotion({ random: seeded(23) });
    const samples = run(m, 0, 180_000);
    // Saccades: the gaze jumps by more than 0.6° in a frame.
    const onsets: number[] = [];
    for (let i = 1; i < samples.length; i++) {
      const d = Math.abs(samples[i].gazeYaw - samples[i - 1].gazeYaw) + Math.abs(samples[i].gazePitch - samples[i - 1].gazePitch);
      if (d > 0.6 && (!onsets.length || samples[i].t - onsets.at(-1)! > 300)) onsets.push(samples[i].t);
    }
    const gaps = onsets.slice(1).map((t, i) => t - onsets[i]);
    expect(onsets.length).toBeGreaterThan(180 / 4 / 2);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1500 - 2 * STEP);
    const median = gaps.sort((a, b) => a - b)[gaps.length >> 1];
    expect(median).toBeGreaterThan(1500);
    expect(median).toBeLessThan(6000);
    const centred = samples.filter((s) => Math.abs(s.gazeYaw) < 4 && Math.abs(s.gazePitch) < 4).length / samples.length;
    expect(centred).toBeGreaterThan(0.25);
    expect(Math.max(...samples.map((s) => Math.abs(s.gazeYaw)))).toBeGreaterThan(10);
    expect(Math.max(...samples.map((s) => Math.abs(s.gazeYaw)))).toBeLessThan(18 + 5);
  });

  it('looks at the viewer more while talking or listening, and up while thinking', () => {
    const stats = (state: AvatarState, pointer = false) => {
      const m = new FaceMotion({ random: seeded(29) });
      m.state = state;
      const samples = run(m, 0, 180_000, {
        level: state === 'Responding' ? 0.3 : 0,
        each: pointer ? (t) => m.setPointer(1, 0, t) : undefined,
      });
      return {
        centred: samples.filter((s) => Math.abs(s.gazeYaw) < 5 && Math.abs(s.gazePitch) < 5).length / samples.length,
        meanYaw: samples.reduce((a, s) => a + Math.abs(s.gazeYaw), 0) / samples.length,
        meanPitch: samples.reduce((a, s) => a + s.gazePitch, 0) / samples.length,
      };
    };
    const idle = stats('Idle');
    const talking = stats('Responding');
    const listening = stats('Listening');
    expect(talking.centred).toBeGreaterThan(0.55);
    expect(talking.centred).toBeGreaterThan(idle.centred);
    expect(listening.centred).toBeGreaterThan(idle.centred);
    expect(talking.meanYaw).toBeLessThan(idle.meanYaw);
    expect(stats('Thinking').meanPitch).toBeGreaterThan(2);
    // The pointer pulls a talking face only a little.
    expect(stats('Responding', true).meanYaw).toBeLessThan(stats('Idle', true).meanYaw / 2);
  });

  it('nods a little and lifts the brows with speech', () => {
    const quiet = new FaceMotion({ random: seeded(31) });
    const loud = new FaceMotion({ random: seeded(31) });
    quiet.state = loud.state = 'Responding';
    const q = run(quiet, 0, 10_000);
    // Syllable-like bursts.
    const l: Sample[] = [];
    for (let t = 0; t < 10_000; t += STEP) {
      const p = loud.update(t, t % 250 < 150 ? 0.45 : 0.05);
      l.push({ ...p, t, gazeYaw: 0, gazePitch: 0 });
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    expect(mean(l.map((s) => s.browInner))).toBeGreaterThan(mean(q.map((s) => s.browInner)) + 0.05);
    const pitchSpread = (xs: Sample[]) => Math.max(...xs.map((s) => s.headPitch)) - Math.min(...xs.map((s) => s.headPitch));
    expect(pitchSpread(l)).toBeGreaterThan(pitchSpread(q));
  });

  it('updates one pose object in place, cheaply', () => {
    const m = new FaceMotion({ random: seeded(37) });
    const pose = m.update(0);
    expect(m.update(16)).toBe(pose);
    const n = 100_000;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) m.update(32 + i * STEP, (i % 20) / 40);
    expect((performance.now() - t0) / n).toBeLessThan(0.01);
  });

  it('copes with odd clocks and inputs', () => {
    const m = new FaceMotion({ random: seeded(41) });
    m.setPointer(Number.NaN, 0, 0);
    expect(m.following(0)).toBe(false);
    for (const t of [0, 0, -50, 1e9, 1e9 + 16, 5]) {
      const p = m.update(t, Number.NaN);
      for (const v of Object.values(p)) expect(Number.isFinite(v)).toBe(true);
    }
  });
});

describe('writeFaceWeights', () => {
  const pose = (p: Partial<FacePose>): FacePose => ({
    blink: 0,
    eyeYaw: 0,
    eyePitch: 0,
    headYaw: 0,
    headPitch: 0,
    headRoll: 0,
    browInner: 0,
    browOuterLeft: 0,
    browOuterRight: 0,
    ...p,
  });

  it('turns eye angles into ARKit eyeLook weights (ARKit left = the face’s own left)', () => {
    const out: Weights = {};
    // Toward the viewer's right: the face's left eye looks out, its right eye in.
    writeFaceWeights(pose({ eyeYaw: 15, eyePitch: 10, blink: 0.4 }), out);
    expect(Object.keys(out).sort()).toEqual([...FACE_KEYS].sort());
    expect(out.eyeLookOutLeft).toBeCloseTo(0.5);
    expect(out.eyeLookInRight).toBeCloseTo(0.5);
    expect(out.eyeLookInLeft).toBe(0);
    expect(out.eyeLookOutRight).toBe(0);
    expect(out.eyeLookUpLeft).toBeGreaterThan(0.3);
    expect(out.eyeLookUpRight).toBe(out.eyeLookUpLeft);
    expect(out.eyeLookDownLeft).toBe(0);
    expect(out.eyeBlinkLeft).toBe(0.4);
    expect(out.eyeBlinkRight).toBe(0.4);

    expect(writeFaceWeights(pose({ eyeYaw: -60, eyePitch: -60, blink: 3, browInner: -1 }), out)).toBe(out);
    expect(out.eyeLookInLeft).toBe(1);
    expect(out.eyeLookOutRight).toBe(1);
    expect(out.eyeLookOutLeft).toBe(0);
    expect(out.eyeLookDownLeft).toBe(1);
    expect(out.eyeLookUpLeft).toBe(0);
    expect(out.eyeBlinkLeft).toBe(1);
    expect(out.browInnerUp).toBe(0);
  });
});
