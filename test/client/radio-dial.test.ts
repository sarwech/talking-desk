import { describe, expect, it } from 'vitest';
import {
  CAPTURE,
  MAX_FREQ,
  MIN_FREQ,
  formatDuration,
  formatFreq,
  freqToUnit,
  friction,
  mix,
  nearest,
  snapTarget,
  springStep,
  stationFreqs,
  stepStation,
  strength,
  unitToFreq,
} from '../../src/scripts/radio/dial';

const F = stationFreqs(14);

describe('station frequencies', () => {
  it('spreads fourteen stations evenly inside the scale', () => {
    expect(F).toHaveLength(14);
    expect(F[0]).toBe(88.5);
    expect(F[13]).toBe(107.5);
    for (let i = 1; i < F.length; i++) {
      expect(F[i] - F[i - 1]).toBeGreaterThan(1.3);
      expect(F[i] - F[i - 1]).toBeLessThan(1.6);
    }
    for (const f of F) expect(Number.isInteger(Math.round(f * 10))).toBe(true);
    expect(stationFreqs(1)).toEqual([98]);
    expect(stationFreqs(0)).toEqual([]);
  });

  it('maps frequencies to the scale and back, clamped', () => {
    expect(freqToUnit(MIN_FREQ)).toBe(0);
    expect(freqToUnit(MAX_FREQ)).toBe(1);
    expect(freqToUnit(200)).toBe(1);
    expect(unitToFreq(0.5)).toBeCloseTo(98);
    expect(unitToFreq(freqToUnit(94.3))).toBeCloseTo(94.3);
  });
});

describe('tuning', () => {
  it('finds the nearest station and its distance', () => {
    expect(nearest(F, 88.7)).toEqual({ index: 0, distance: expect.closeTo(0.2) });
    expect(nearest(F, 200).index).toBe(13);
    expect(nearest([], 90).index).toBe(-1);
  });

  it('is clear on a station, static far from one, monotonic between', () => {
    expect(strength(0)).toBe(1);
    expect(strength(0.05)).toBe(1);
    expect(strength(0.7)).toBe(0);
    let last = 1;
    for (let d = 0; d <= 0.7; d += 0.02) {
      const s = strength(d);
      expect(s).toBeLessThanOrEqual(last + 1e-12);
      last = s;
    }
  });

  it('crossfades the show and the static', () => {
    expect(mix(1).show).toBe(1);
    expect(mix(1).noise).toBeCloseTo(0.03);
    expect(mix(0).show).toBe(0);
    expect(mix(0).noise).toBe(1);
    const half = mix(0.5);
    expect(half.show).toBeGreaterThan(0.2);
    expect(half.noise).toBeGreaterThan(0.3);
  });
});

describe('snapping', () => {
  it('settles on a station let go near it', () => {
    expect(snapTarget(F, F[3] + 0.3)).toBe(F[3]);
    expect(snapTarget(F, F[3] - 0.7)).toBe(F[3]);
    expect(CAPTURE).toBeGreaterThan((F[4] - F[3]) / 2);
  });

  it('settles on the nearest station from anywhere between two', () => {
    const mid = (F[3] + F[4]) / 2;
    expect([F[3], F[4]]).toContain(snapTarget(F, mid));
    expect(snapTarget(F, mid - 0.1)).toBe(F[3]);
  });

  it('stays put outside the capture range', () => {
    const mid = (F[3] + F[4]) / 2;
    expect(snapTarget(F, mid, 0.3)).toBe(mid);
    expect(snapTarget(F, 200)).toBe(MAX_FREQ);
  });

  it('steps station by station and stops at the ends', () => {
    expect(stepStation(F, F[0], 1)).toBe(F[1]);
    expect(stepStation(F, F[1], -1)).toBe(F[0]);
    expect(stepStation(F, (F[1] + F[2]) / 2, 1)).toBe(F[2]);
    expect(stepStation(F, (F[1] + F[2]) / 2, -1)).toBe(F[1]);
    expect(stepStation(F, F[13], 1)).toBe(F[13]);
    expect(stepStation(F, F[0], -1)).toBe(F[0]);
    expect(stepStation(F, F[2] + 0.02, 1)).toBe(F[3]);
  });

  it('springs to the target without overshooting', () => {
    let s = { x: 90, v: 0 };
    let max = s.x;
    for (let i = 0; i < 120; i++) {
      s = springStep(s.x, s.v, 91, 1 / 60);
      max = Math.max(max, s.x);
    }
    expect(s.x).toBeCloseTo(91, 3);
    expect(max).toBeLessThanOrEqual(91 + 1e-6);
  });

  it('is stable with long frames', () => {
    let s = { x: 90, v: 50 };
    for (let i = 0; i < 20; i++) s = springStep(s.x, s.v, 91, 1);
    expect(Number.isFinite(s.x)).toBe(true);
    expect(s.x).toBeCloseTo(91, 2);
  });

  it('slows a fling down', () => {
    expect(friction(10, 0.1)).toBeLessThan(10);
    expect(friction(10, 0.1)).toBeGreaterThan(0);
  });
});

describe('formatting', () => {
  it('formats frequencies and durations', () => {
    expect(formatFreq(94.2999)).toBe('94.3');
    expect(formatFreq(98)).toBe('98.0');
    expect(formatDuration(2136)).toBe('36 min');
    expect(formatDuration(3623)).toBe('1 h 0 min');
    expect(formatDuration(13820)).toBe('3 h 50 min');
    expect(formatDuration(null)).toBe('');
  });
});
