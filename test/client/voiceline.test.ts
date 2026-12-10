import { describe, expect, it } from 'vitest';
import { LineMotion, shapeLine } from '../../src/scripts/talk/voiceline';

/** Runs the motion for `ms` at 60 fps with a constant level. */
function run(m: LineMotion, ms: number, level: number) {
  for (let t = 0; t < ms; t += 16) m.update(16, level);
}

describe('shapeLine', () => {
  it('rests both ends on the centre line and stays within the amplitude', () => {
    const out = new Float32Array(72);
    for (const phase of [0, 1.3, 7.7, 100]) {
      shapeLine(out, phase, 0.8);
      expect(out[0]).toBeCloseTo(0, 6);
      expect(out[71]).toBeCloseTo(0, 6);
      expect(Math.max(...out.map(Math.abs))).toBeLessThanOrEqual(0.8);
      expect(Math.max(...out.map(Math.abs))).toBeGreaterThan(0.1);
    }
  });

  it('is flat at zero amplitude and writes into the buffer it is given', () => {
    const out = new Float32Array(16).fill(5);
    expect(shapeLine(out, 2, 0)).toBe(out);
    expect([...out].every((v) => v === 0)).toBe(true);
  });

  it('moves as the phase moves', () => {
    const a = shapeLine(new Float32Array(32), 0, 0.5);
    const b = shapeLine(new Float32Array(32), 0.5, 0.5);
    expect([...a]).not.toEqual([...b]);
  });
});

describe('LineMotion', () => {
  it('rises quickly with the voice and settles back when it stops', () => {
    const m = new LineMotion();
    m.mode = 'speaking';
    run(m, 300, 0.35);
    expect(m.amp).toBeGreaterThan(0.75);
    const loud = m.amp;
    run(m, 1500, 0);
    expect(m.amp).toBeLessThan(0.15);
    expect(m.amp).toBeLessThan(loud);
  });

  it('a quiet source still ripples clearly, a loud one fills the line', () => {
    const quiet = new LineMotion();
    quiet.mode = 'speaking';
    run(quiet, 300, 0.035);
    expect(quiet.amp).toBeGreaterThan(0.3);
    const loud = new LineMotion();
    loud.mode = 'speaking';
    run(loud, 300, 0.45);
    expect(loud.amp).toBeGreaterThan(0.85);
    expect(loud.amp).toBeGreaterThan(quiet.amp);
  });

  it('breathes at a low height while listening and drifts faster while thinking', () => {
    const listening = new LineMotion();
    listening.mode = 'listening';
    run(listening, 2000, 0);
    expect(listening.amp).toBeGreaterThan(0.02);
    expect(listening.amp).toBeLessThan(0.1);

    const thinking = new LineMotion();
    thinking.mode = 'thinking';
    run(thinking, 2000, 0);
    expect(thinking.amp).toBeGreaterThan(listening.amp);
    expect(thinking.phase).toBeGreaterThan(listening.phase);
  });

  it('never goes past full height, and ignores junk levels', () => {
    const m = new LineMotion();
    m.mode = 'speaking';
    run(m, 500, 5);
    expect(m.amp).toBeLessThanOrEqual(1);
    run(m, 100, Number.NaN);
    expect(Number.isFinite(m.amp)).toBe(true);
  });

  it('reduced motion: the ripple holds still, and the height follows gently and lower', () => {
    const m = new LineMotion();
    m.reducedMotion = true;
    m.mode = 'speaking';
    run(m, 100, 0.35);
    const early = m.amp;
    run(m, 2000, 0.35);
    expect(m.phase).toBe(0);
    expect(m.amp).toBeLessThanOrEqual(0.45);

    const quick = new LineMotion();
    quick.mode = 'speaking';
    run(quick, 100, 0.35);
    expect(early).toBeLessThan(quick.amp);
  });

  it('treats a long gap between frames (a background tab) as a short one', () => {
    const m = new LineMotion();
    m.mode = 'thinking';
    m.update(60_000, 0);
    expect(m.t).toBeCloseTo(0.1, 5);
  });
});
