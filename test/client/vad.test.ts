import { describe, expect, it } from 'vitest';
import { Vad, type VadContext, type VadEvent, type VadOptions } from '../../src/scripts/talk/vad';
import { join, mix, noise, RATE, speech } from './signals';


type Timed = VadEvent & { at: number };

/** Feeds a signal in uneven chunks; `ctx` may depend on the time. Events come back with their time in seconds. */
function run(vad: Vad, signal: Float32Array, ctx: (t: number, chunk: Float32Array, from: number) => VadContext = () => ({}), chunk = 341): Timed[] {
  const events: Timed[] = [];
  for (let i = 0; i < signal.length; i += chunk) {
    const part = signal.subarray(i, i + chunk);
    for (const e of vad.push(part, ctx(i / RATE, part, i))) events.push({ ...e, at: (i + part.length) / RATE });
  }
  return events;
}

const types = (events: Timed[]) => events.map((e) => e.type);
const ends = (events: Timed[]) => events.filter((e): e is Timed & { type: 'end' } => e.type === 'end');
const QUIET = 0.001;

// ── Segmentation ─────────────────────────────────────────────────────────────

describe('Vad: segmenting utterances', () => {
  it('starts after ~200 ms of speech and ends 700 ms after it stops, pre-roll included', () => {
    const vad = new Vad();
    const events = run(vad, mix(noise(4.5, QUIET), speech(1.5, 0.1), 1));
    expect(types(events)).toEqual(['start', 'end']);
    const [start, end] = events;
    expect(start.at).toBeGreaterThanOrEqual(1.2);
    expect(start.at).toBeLessThan(1.3);
    // The last syllable ends at 2.45 s; 700 ms of quiet later it's over.
    expect(end.at).toBeGreaterThan(3.1);
    expect(end.at).toBeLessThan(3.25);
    const { samples, speechMs } = ends(events)[0];
    // 400 ms before the first sound, the speech, and a short tail: not the whole 700 ms of silence.
    expect(samples.length / RATE).toBeGreaterThan(0.4 + 1.45);
    expect(samples.length / RATE).toBeLessThan(0.4 + 1.5 + 0.3);
    expect(speechMs).toBeGreaterThan(1000);
    // The pre-roll is the room, then the speech begins about 400 ms in.
    const loudFrom = samples.findIndex((v) => Math.abs(v) > 0.02);
    expect(loudFrom / RATE).toBeGreaterThan(0.33);
    expect(loudFrom / RATE).toBeLessThan(0.47);
    expect(vad.active).toBe(false);
  });

  it('ignores blips', () => {
    // Too short to start at all.
    expect(run(new Vad(), mix(noise(3, QUIET), speech(0.12, 0.2), 1))).toEqual([]);
    // Long enough to notice, too short to be a word: noticed, then dropped.
    const click = join(noise(1, QUIET), noise(0.24, 0.2, 7), noise(1.5, QUIET));
    expect(types(run(new Vad(), click))).toEqual(['start', 'cancel']);
  });

  it('keeps a sentence together across short pauses and splits at long ones', () => {
    const short = mix(mix(noise(6, QUIET), speech(1, 0.1), 0.5), speech(1, 0.1), 2);
    expect(types(run(new Vad(), short))).toEqual(['start', 'end']);
    const long = mix(mix(noise(6, QUIET), speech(1, 0.1), 0.5), speech(1, 0.1), 2.5);
    expect(types(run(new Vad(), long))).toEqual(['start', 'end', 'start', 'end']);
  });

  it('cuts an utterance at 20 seconds and carries on with the next', () => {
    const events = run(new Vad(), mix(noise(26, QUIET), speech(24, 0.1), 0.5));
    expect(types(events)).toEqual(['start', 'end', 'start', 'end']);
    expect(ends(events)[0].samples.length).toBe(20 * RATE);
    expect(ends(events)[1].samples.length / RATE).toBeLessThan(6);
  });

  it('honours its options', () => {
    const opts: VadOptions = { startMs: 100, endSilenceMs: 300, preRollMs: 100, minSpeechMs: 100 };
    const events = run(new Vad(opts), mix(noise(3, QUIET), speech(0.5, 0.1), 1));
    expect(types(events)).toEqual(['start', 'end']);
    expect(events[0].at).toBeLessThan(1.2);
    expect(events[1].at).toBeLessThan(1.85);
    expect(ends(events)[0].samples.length / RATE).toBeLessThan(0.1 + 0.5 + 0.3);
  });

  it('reset() drops the utterance in progress', () => {
    const vad = new Vad();
    expect(types(run(vad, mix(noise(1.6, QUIET), speech(0.6, 0.1), 1)))).toEqual(['start']);
    expect(vad.active).toBe(true);
    vad.reset();
    expect(vad.active).toBe(false);
    expect(run(vad, noise(2, QUIET, 3))).toEqual([]);
  });

  it('reports how loud the visitor is, above the room', () => {
    const vad = new Vad();
    run(vad, noise(2, 0.004));
    expect(vad.level).toBeLessThan(0.02);
    let peak = 0;
    run(vad, speech(1, 0.1), () => ((peak = Math.max(peak, vad.level)), {}));
    expect(peak).toBeGreaterThan(0.3);
  });
});

// ── The room ─────────────────────────────────────────────────────────────────

describe('Vad: the noise floor', () => {
  it('never mistakes a steady room for speech, quiet or noisy', () => {
    for (const level of [0.0005, 0.004, 0.02]) {
      const vad = new Vad();
      expect(run(vad, noise(20, level)), `level ${level}`).toEqual([]);
      expect(vad.floor).toBeGreaterThan(level * 0.5);
      expect(vad.floor).toBeLessThan(level * 1.2);
    }
  });

  it('a fan switching on is not an utterance, and speech over it still is', () => {
    const vad = new Vad();
    const room = join(noise(2, QUIET), noise(12, 0.03, 5));
    const events = run(vad, mix(room, speech(1.5, 0.2), 8));
    // The jump is noticed, found to be steady, and dropped: nothing is uploaded for it.
    expect(types(events)).toEqual(['start', 'cancel', 'start', 'end']);
    expect(events[1].at).toBeLessThan(2 + 3.5);
    expect(vad.floor).toBeGreaterThan(0.015);
    expect(events[2].at).toBeGreaterThan(8.15);
    expect(events[2].at).toBeLessThan(8.4);
    expect(events[3].at).toBeGreaterThan(9.9);
    expect(events[3].at).toBeLessThan(10.6);
  });

  it('follows the room down again, so quiet speech is heard after the fan stops', () => {
    const vad = new Vad();
    const room = join(noise(4, 0.03, 5), noise(6, QUIET));
    // At 0.015 this speech is below the fan; two seconds after it stops it must be heard.
    const events = run(vad, mix(room, speech(1.2, 0.015), 6));
    expect(types(events)).toEqual(['start', 'end']);
    expect(events[0].at).toBeGreaterThan(6.15);
    expect(vad.floor).toBeLessThan(0.003);
  });

  it('speech does not drag the floor up: a second sentence right after a long one is still heard', () => {
    const vad = new Vad();
    const events = run(vad, mix(mix(noise(14, QUIET), speech(8, 0.1), 1), speech(1, 0.03), 10.2));
    expect(types(events)).toEqual(['start', 'end', 'start', 'end']);
  });
});

// ── While the AI is speaking ─────────────────────────────────────────────────

/** The AI's voice as the page plays it, and its level as the session reports it (RMS × 3 per chunk). */
function playback(seconds: number, level = 0.12) {
  const signal = speech(seconds, level);
  const reference = (chunk: Float32Array, from: number) => {
    let sum = 0;
    for (let i = 0; i < chunk.length; i++) sum += signal[from + i] ** 2 || 0;
    return Math.min(1, Math.sqrt(sum / chunk.length) * 3);
  };
  /** What the microphone picks up of it: `leak` of the signal, 40 ms late. */
  const echo = (leak: number) => join(new Float32Array(0.04 * RATE), signal.subarray(0, signal.length - 0.04 * RATE)).map((v) => v * leak);
  return { signal, reference, echo };
}

describe('Vad: barge-in while the AI speaks', () => {
  const playing = (p: ReturnType<typeof playback>, until = Infinity) => (t: number, chunk: Float32Array, from: number): VadContext =>
    t < until ? { playing: true, reference: p.reference(chunk, from) } : { playing: false };

  it("the AI's own voice coming back through the microphone never interrupts it", () => {
    // From a good echo canceller (a whisper of leak) to none at all (as loud as a person).
    for (const leak of [0.02, 0.15, 0.6, 1.2]) {
      const p = playback(10);
      const vad = new Vad();
      const mic = mix(noise(10, QUIET), p.echo(leak), 0);
      expect(run(vad, mic, playing(p)), `leak ${leak}`).toEqual([]);
    }
  });

  it('nor does its tail in the room when it stops', () => {
    const p = playback(4);
    const vad = new Vad();
    // The echo runs 40 ms past the end of playback; then the room.
    const mic = mix(noise(7, QUIET), p.echo(0.5), 0);
    expect(run(vad, mic, playing(p, 3.96))).toEqual([]);
  });

  it('the visitor speaking over it does, after a quarter of a second', () => {
    const p = playback(8);
    const vad = new Vad();
    const mic = mix(mix(noise(8, QUIET), p.echo(0.02), 0), speech(1.5, 0.1), 4);
    const events = run(vad, mic, playing(p));
    expect(types(events)[0]).toBe('start');
    expect(events[0].at).toBeGreaterThanOrEqual(4.25);
    expect(events[0].at).toBeLessThan(4.45);
  });

  it('even with a poor echo canceller, if they speak up', () => {
    const p = playback(8);
    const vad = new Vad();
    const mic = mix(mix(noise(8, QUIET), p.echo(0.3), 0), speech(1.5, 0.3), 4);
    const events = run(vad, mic, playing(p));
    expect(types(events)[0]).toBe('start');
    expect(events[0].at).toBeLessThan(5);
  });

  it('a short noise over it does not', () => {
    const p = playback(6);
    const vad = new Vad();
    const mic = mix(mix(noise(6, QUIET), p.echo(0.02), 0), noise(0.18, 0.2, 9), 3);
    expect(run(vad, mic, playing(p))).toEqual([]);
  });

  it('quiet talk in the room that would count while listening does not interrupt', () => {
    const p = playback(6);
    const quiet = speech(1.5, 0.012);
    expect(types(run(new Vad(), mix(noise(6, QUIET), quiet, 3)))).toEqual(['start', 'end']);
    expect(run(new Vad(), mix(mix(noise(6, QUIET), p.echo(0.02), 0), quiet, 3), playing(p))).toEqual([]);
  });

  it("nothing interrupts in the first second of playback, while the echo canceller is settling", () => {
    const p = playback(6);
    const vad = new Vad();
    // A burst as the greeting starts (the canceller hasn't converged), then silence.
    const mic = mix(mix(noise(6, QUIET), p.echo(0.02), 0), speech(0.9, 0.1), 0.1);
    expect(run(vad, mic, playing(p))).toEqual([]);
  });

  it('listens to the start of each later answer before believing an interruption, and relearns the echo there', () => {
    const vad = new Vad();
    const first = playback(3);
    run(vad, mix(noise(3, QUIET), first.echo(0.02), 0), playing(first));
    run(vad, noise(2, QUIET, 4)); // the visitor's turn passes in silence
    // The volume went up ten times: the second answer's echo is far louder than anything learned so far.
    const second = playback(5);
    expect(run(vad, mix(noise(5, QUIET), second.echo(0.2), 0), playing(second))).toEqual([]);
  });

  it('muted playback cannot echo: only the higher bar applies', () => {
    const p = playback(6);
    const vad = new Vad();
    const mic = mix(noise(6, QUIET), speech(1, 0.1), 0.5);
    const events = run(vad, mic, () => ({ playing: true, reference: 0 }));
    expect(types(events)[0]).toBe('start');
    expect(events[0].at).toBeLessThan(0.9);
    expect(p.signal.length).toBe(6 * RATE);
  });

  it('an utterance is confirmed once it holds enough speech to be kept; a click or a hum never is', () => {
    const feed = (vad: Vad, signal: Float32Array) => {
      const seen: boolean[] = [];
      for (let i = 0; i < signal.length; i += 320) {
        vad.push(signal.subarray(i, i + 320));
        seen.push(vad.confirmed);
      }
      return seen;
    };
    const talk = new Vad();
    const seen = feed(talk, mix(noise(4.5, QUIET), speech(1.5, 0.1), 1));
    const at = (t: number) => seen[Math.round(t / 0.02)];
    expect(at(1.1)).toBe(false); // not noticed yet
    expect(at(1.22)).toBe(false); // noticed (200 ms), but it could still be a cough
    expect(at(1.6)).toBe(true);
    expect(at(2.9)).toBe(true); // …until it ends
    expect(seen.at(-1)).toBe(false);

    expect(feed(new Vad(), join(noise(1, QUIET), noise(0.24, 0.2, 7), noise(1.5, QUIET))).some(Boolean)).toBe(false);
    // A fan switching on: loud and long, but steady.
    expect(feed(new Vad(), join(noise(1, QUIET), noise(4, 0.05, 3))).some(Boolean)).toBe(false);
  });

  it("an utterance that began before the AI spoke is not kept going by the AI's echo", () => {
    // A 240 ms noise while the answer is on its way, then the answer plays and leaks into the microphone
    // at a level that would count as (quiet) speech while listening.
    const p = playback(4);
    const lead = 1.3;
    const mic = join(mix(noise(lead, QUIET), noise(0.24, 0.2, 7), 1), mix(noise(4, QUIET, 5), p.echo(0.1), 0), noise(1.5, QUIET, 6));
    const ctx = (t: number, chunk: Float32Array, from: number): VadContext =>
      t >= lead && t < lead + 4 ? { playing: true, reference: p.reference(chunk, from - lead * RATE) } : { playing: false };
    const vad = new Vad();
    const events = run(vad, mic, ctx);
    expect(types(events)).toEqual(['start', 'cancel']);
    // Dropped 700 ms after the noise, not carried along by the four seconds of echo.
    expect(events[1].at).toBeLessThan(2.2);
  });

  it('…but the visitor carrying on over the AI is', () => {
    const p = playback(4);
    const lead = 1.3;
    // They start 100 ms before the answer does and keep talking for a second and a half.
    const mic = mix(join(noise(lead, QUIET), mix(noise(4, QUIET, 5), p.echo(0.02), 0), noise(1.5, QUIET, 6)), speech(1.5, 0.1), lead - 0.3);
    const ctx = (t: number, chunk: Float32Array, from: number): VadContext =>
      t >= lead && t < lead + 4 ? { playing: true, reference: p.reference(chunk, from - lead * RATE) } : { playing: false };
    const vad = new Vad();
    const events: Timed[] = [];
    let confirmedAt = 0;
    for (let i = 0; i < mic.length; i += 341) {
      const part = mic.subarray(i, i + 341);
      for (const e of vad.push(part, ctx(i / RATE, part, i))) events.push({ ...e, at: (i + part.length) / RATE });
      if (!confirmedAt && vad.confirmed) confirmedAt = i / RATE;
    }
    expect(types(events)).toEqual(['start', 'end']);
    expect(events[0].at).toBeLessThan(lead);
    expect(confirmedAt).toBeGreaterThan(lead);
    expect(confirmedAt).toBeLessThan(lead + 0.4);
    expect(ends(events)[0].speechMs).toBeGreaterThan(900);
  });

  it('once playback has stopped, the usual bar is back', () => {
    const p = playback(3);
    const vad = new Vad();
    const mic = mix(mix(noise(8, QUIET), p.echo(0.05), 0), speech(1, 0.012), 4.5);
    const events = run(vad, mic, playing(p, 3));
    expect(types(events)).toEqual(['start', 'end']);
    expect(events[0].at).toBeGreaterThan(4.65);
  });
});
