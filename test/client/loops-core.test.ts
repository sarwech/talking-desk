import { describe, expect, it } from 'vitest';
import {
  BPM,
  alignToLoop,
  assemble,
  barDur,
  beatDur,
  decodeWav,
  encodeWav,
  fadeEdges,
  gridTimes,
  loopDur,
  mixFileName,
  nextBoundary,
  normalGain,
  normalize,
  patternTimes,
  peak,
  phase,
  rms,
} from '../../src/scripts/loops/core';
import { BEATS } from '../../src/scripts/loops/sounds';

describe('tempo grid', () => {
  it('derives beat, bar and loop lengths from the tempo', () => {
    expect(beatDur(90)).toBeCloseTo(2 / 3);
    expect(barDur(90)).toBeCloseTo(8 / 3);
    expect(loopDur(90)).toBeCloseTo(16 / 3);
    expect(BPM).toBe(90);
  });

  it('reports the phase within a cycle, 0 before it starts', () => {
    expect(phase(5, 10, 4)).toBe(0);
    expect(phase(11, 10, 4)).toBeCloseTo(0.25);
    expect(phase(15, 10, 4)).toBeCloseTo(0.25);
  });
});

describe('nextBoundary (bar-quantised record start)', () => {
  it('is the origin while the count-in is still running', () => {
    expect(nextBoundary(0, 2.77, 2.67, 0.08)).toBe(2.77);
  });
  it('snaps to the next bar line, leaving the lead time', () => {
    expect(nextBoundary(3.0, 1, 2, 0.08)).toBe(5);
    // Exactly on a line (within the lead) waits for the next.
    expect(nextBoundary(4.95, 1, 2, 0.08)).toBe(7);
    expect(nextBoundary(4.9, 1, 2, 0.1)).toBe(5);
  });
});

describe('gridTimes (click scheduling)', () => {
  it('returns each beat in the window once, with count-in beats negative', () => {
    const origin = 10;
    const ticks = gridTimes(7, 11.5, origin, 1);
    expect(ticks.map((t) => t.n)).toEqual([-3, -2, -1, 0, 1]);
    expect(ticks.map((t) => t.time)).toEqual([7, 8, 9, 10, 11]);
  });
  it('never repeats a beat across consecutive windows', () => {
    const seen: number[] = [];
    for (let k = 0; k < 100; k++) seen.push(...gridTimes(k * 0.1, (k + 1) * 0.1, 0, 2 / 3).map((t) => t.n));
    expect(seen).toEqual([...new Set(seen)]);
    expect(seen.length).toBe(15);
  });
});

describe('patternTimes (beat scheduling)', () => {
  const pattern = [
    { sound: 'kick', step: 0 },
    { sound: 'snare', step: 4 },
  ];
  it('places 16th steps within the bar and repeats every bar', () => {
    const hits = patternTimes(pattern, 0, 4, 0, 2);
    expect(hits).toEqual([
      { sound: 'kick', time: 0 },
      { sound: 'snare', time: 0.5 },
      { sound: 'kick', time: 2 },
      { sound: 'snare', time: 2.5 },
    ]);
  });
  it('plays nothing before the origin (count-in)', () => {
    expect(patternTimes(pattern, 0, 1, 5, 2)).toEqual([]);
  });
  it('covers a long run in small windows without gaps or doubles', () => {
    const bar = barDur();
    const all: number[] = [];
    const end = bar * 8;
    for (let k = 0; k * 0.025 < end; k++) {
      all.push(...patternTimes(BEATS[0].pattern, k * 0.025, Math.min(end, (k + 1) * 0.025), 0, bar).map((h) => h.time));
    }
    expect(all.length).toBe(BEATS[0].pattern.length * 8);
  });
  it('ships beats with steps inside one bar', () => {
    for (const b of BEATS) for (const h of b.pattern) expect(h.step).toBeGreaterThanOrEqual(0), expect(h.step).toBeLessThan(16);
  });
});

describe('recording', () => {
  it('assembles frame-stamped chunks into a window, leaving gaps silent', () => {
    const chunks = [
      { frame: 95, data: Float32Array.from([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]) },
      { frame: 108, data: Float32Array.from([2, 2, 2, 2]) },
      { frame: 500, data: Float32Array.from([9]) },
    ];
    expect([...assemble(chunks, 100, 12)]).toEqual([1, 1, 1, 1, 1, 0, 0, 0, 2, 2, 2, 2]);
  });

  it('rotates a take that started mid-loop so it lines up with the loop', () => {
    const sr = 10;
    const take = Float32Array.from({ length: 20 }, (_, i) => i);
    // Loop is 2 s; recording began at origin + 1 s (bar 2), so sample 0 belongs at index 10.
    const out = alignToLoop(take, 6, 5, sr);
    expect(out[10]).toBe(0);
    expect(out[0]).toBe(10);
    expect(out[19]).toBe(9);
    // On a loop boundary it is unchanged (and a copy).
    const same = alignToLoop(take, 9, 5, sr);
    expect([...same]).toEqual([...take]);
    expect(same).not.toBe(take);
  });

  it('normalises quiet takes with a gain cap, and fades the seam', () => {
    const d = Float32Array.from([0.1, -0.2, 0.05]);
    normalize(d, 0.8, 8);
    expect(peak(d)).toBeCloseTo(0.8);
    const q = Float32Array.from([0.01, -0.01]);
    normalize(q, 0.8, 8);
    expect(peak(q)).toBeCloseTo(0.08);
    const f = fadeEdges(new Float32Array(10).fill(1), 4);
    expect(f[0]).toBe(0);
    expect(f[9]).toBe(0);
    expect(f[5]).toBe(1);
  });

  it("gives the take's first replay the gain normalising would (so the hand-over is level)", () => {
    expect(normalGain(0.2)).toBeCloseTo(4);
    expect(normalGain(0.01)).toBe(8);
    expect(normalGain(0)).toBe(1);
    const d = Float32Array.from([0.1, -0.4, 0.2]);
    const g = normalGain(peak(d));
    normalize(d);
    expect(d[0]).toBeCloseTo(0.1 * g);
  });
});

describe('WAV', () => {
  it('encodes a stereo 16-bit file that decodes back', () => {
    const l = Float32Array.from([0, 0.5, -0.5, 1, -1, 2]);
    const r = Float32Array.from([0.25, 0, 0, 0, 0, -2]);
    const ab = encodeWav([l, r], 48000);
    expect(ab.byteLength).toBe(44 + 6 * 4);
    const text = (o: number, n: number) => String.fromCharCode(...new Uint8Array(ab, o, n));
    expect(text(0, 4)).toBe('RIFF');
    expect(text(8, 4)).toBe('WAVE');
    expect(text(36, 4)).toBe('data');
    const back = decodeWav(ab);
    expect(back.sampleRate).toBe(48000);
    expect(back.channels).toHaveLength(2);
    expect(back.channels[0][1]).toBeCloseTo(0.5, 3);
    expect(back.channels[0][5]).toBeCloseTo(1, 3); // clipped
    expect(back.channels[1][5]).toBeCloseTo(-1, 3);
    expect(rms(back.channels[1])).toBeGreaterThan(0);
  });

  it('names the file with tempo and time', () => {
    expect(mixFileName(new Date(2026, 10, 10, 9, 5))).toBe('loops-90bpm-2026-11-10-09-05.wav');
  });
});
