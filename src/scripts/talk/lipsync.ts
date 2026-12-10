/**
 * Text-driven lip-sync: ElevenLabs character timings → words → Oculus visemes
 * (vendored TalkingHead LipsyncEn) → ARKit mouth weights for the avatar.
 *
 * Keyframes use TalkingHead's speakAudio envelope and live on the
 * performance.now() clock. The mouth is gated by the smoothed output level so
 * it closes when the audio does (pauses, stalls, interruptions), even if the
 * schedule says otherwise. Blinks, gaze and brows live in idle.ts.
 */
import { LipsyncEn } from './vendor/lipsync-en';
import { OVR_TO_ARKIT, VISEMES, VISEME_ARKIT_KEYS } from './visemes';

export type Weights = Record<string, number>;

/** Every key `frame()` writes, always all of them (renderers keep stale values for missing keys). */
export const DRIVEN_KEYS: readonly string[] = Object.freeze([...VISEME_ARKIT_KEYS]);

export interface LipSyncOptions {
  /** Multiplies every mouth shape except jawOpen. */
  mouthGain?: number;
  /** Multiplies jawOpen. */
  jawGain?: number;
  /** Smoothed level below which the mouth is fully closed. */
  gateFloor?: number;
  /** Smoothed level at which the mouth is fully open. */
  gateFull?: number;
}

interface Keyframe {
  v: number; // index into VISEMES
  t0: number; // ramp starts (ms, performance.now clock)
  t1: number; // peak reached
  th: number; // peak held until (a sound lasts its duration, not just an instant)
  t2: number; // back to zero
  peak: number;
}

const ATTACK_MS = 30;
const RELEASE_MS = 120;
// A character counts as spoken if it's a letter, digit or a symbol LipsyncEn
// spells out; leading/trailing punctuation shouldn't stretch a word's timing.
const SPOKEN = /[\p{L}\p{N}%€&+$]/u;
const SPACE = /\s/;

const VISEME_INDEX = new Map<string, number>(VISEMES.map((v, i) => [v, i]));
const KEY_INDEX = new Map<string, number>(DRIVEN_KEYS.map((k, i) => [k, i]));
const JAW_OPEN = KEY_INDEX.get('jawOpen')!;

// Sparse mix matrix: for viseme v, MIX_KEYS[v][n] gets MIX_VALUES[v][n].
const MIX_KEYS: Uint8Array[] = [];
const MIX_VALUES: Float32Array[] = [];
for (const v of VISEMES) {
  const mix = Object.entries(OVR_TO_ARKIT[`viseme_${v}`]);
  MIX_KEYS.push(Uint8Array.from(mix.map(([k]) => KEY_INDEX.get(k)!)));
  MIX_VALUES.push(Float32Array.from(mix.map(([, value]) => value)));
}

const clamp01 = (x: number) => (x > 0 ? (x < 1 ? x : 1) : 0);
const smoothstep = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

export class LipSync {
  mouthGain: number;
  jawGain: number;
  gateFloor: number;
  gateFull: number;

  private readonly text = new LipsyncEn();
  private keys: Keyframe[] = [];
  private head = 0; // keys before this index have ended
  private readonly vis = new Float32Array(VISEMES.length);
  private readonly gated = new Float32Array(VISEMES.length);
  private gate = 1;
  private readonly acc = new Float32Array(DRIVEN_KEYS.length);
  private lastNow = Number.NaN;
  private level = 0;
  private levelSeen = false; // until a level source shows signs of life, don't gate on it

  constructor(opts: LipSyncOptions = {}) {
    this.mouthGain = opts.mouthGain ?? 1;
    this.jawGain = opts.jawGain ?? 1;
    this.gateFloor = opts.gateFloor ?? 0.03;
    this.gateFull = opts.gateFull ?? 0.12;
  }

  /** Schedules one alignment chunk. Times are chunk-relative ms; atMs is when the chunk starts being heard. */
  onAlignment(chars: string[], startsMs: number[], durationsMs: number[], atMs: number): void {
    const n = Math.min(chars.length, startsMs.length, durationsMs.length);
    const before = this.keys.length;
    let first = -1; // first and last spoken char of the current word
    let last = -1;
    for (let i = 0; i <= n; i++) {
      const c = i < n ? String(chars[i] ?? '') : ' ';
      if (SPACE.test(c) || c === '') {
        if (first >= 0) {
          const start = startsMs[first];
          const end = startsMs[last] + Math.max(0, durationsMs[last]);
          const word = chars.slice(first, last + 1).join('');
          if (Number.isFinite(start) && Number.isFinite(end)) this.scheduleWord(word, atMs + start, Math.max(0, end - start));
        }
        first = last = -1;
        continue;
      }
      if (SPOKEN.test(c)) {
        if (first < 0) first = i;
        last = i;
      }
    }
    // Chunks normally arrive in order; sort only when one didn't.
    const keys = this.keys;
    for (let i = Math.max(1, before); i < keys.length; i++) {
      if (keys[i].t0 < keys[i - 1].t0) {
        const pending = keys.slice(this.head).sort((a, b) => a.t0 - b.t0);
        this.keys = pending;
        this.head = 0;
        break;
      }
    }
  }

  /** Drops everything scheduled (interruption / end). */
  clear(): void {
    this.keys = [];
    this.head = 0;
  }

  /** Weights for this moment: a fresh object with every DRIVEN_KEYS key, each in 0..1. */
  frame(nowMs: number, level: number): Weights {
    const gate = this.advance(nowMs, level);
    const vis = this.vis;
    const acc = this.acc;
    acc.fill(0);

    // Oculus → ARKit. Shapes add up, as overlapping viseme morphs would.
    for (let v = 0; v < vis.length; v++) {
      const w = vis[v];
      if (w <= 0) continue;
      const mk = MIX_KEYS[v];
      const mv = MIX_VALUES[v];
      for (let j = 0; j < mk.length; j++) acc[mk[j]] += w * mv[j];
    }
    const mouth = this.mouthGain * gate;
    for (let i = 0; i < acc.length; i++) acc[i] *= i === JAW_OPEN ? this.jawGain * gate : mouth;

    const out: Weights = {};
    for (let i = 0; i < DRIVEN_KEYS.length; i++) out[DRIVEN_KEYS[i]] = clamp01(acc[i]);
    return out;
  }

  /**
   * The Oculus viseme weights (VISEMES order, 0..1) times the audio gate: what
   * the mouth is saying, for renderers that pick mouth shapes themselves (the
   * frame atlas). Without arguments, as of the last `frame()`. With a time and
   * a level it advances to that moment first, as `frame()` does, but skips the
   * ARKit mix, so nothing is allocated. The same array is returned every time.
   */
  visemes(nowMs?: number, level = 0): Float32Array {
    if (nowMs !== undefined) this.advance(nowMs, level);
    const vis = this.vis;
    const out = this.gated;
    const gate = this.gate;
    for (let i = 0; i < vis.length; i++) out[i] = vis[i] * gate;
    return out;
  }

  /** Moves the level smoothing and the viseme envelopes to `nowMs`; returns the audio gate (0 silent … 1 voiced). */
  private advance(nowMs: number, level: number): number {
    const dt = Number.isFinite(this.lastNow) ? Math.min(250, Math.max(0, nowMs - this.lastNow)) : 16;
    this.lastNow = nowMs;

    const lv = Number.isFinite(level) ? clamp01(level) : 0;
    this.level += (lv - this.level) * (1 - Math.exp(-dt / (lv > this.level ? ATTACK_MS : RELEASE_MS)));
    if (this.level > this.gateFloor) this.levelSeen = true;
    const gate = this.levelSeen ? smoothstep((this.level - this.gateFloor) / (this.gateFull - this.gateFloor)) : 1;
    this.gate = gate;

    const vis = this.vis;
    vis.fill(0);

    // Active visemes, max-blended per viseme.
    const keys = this.keys;
    while (this.head < keys.length && keys[this.head].t2 <= nowMs) this.head++;
    for (let i = this.head; i < keys.length; i++) {
      const k = keys[i];
      if (k.t0 > nowMs) break;
      if (nowMs >= k.t2) continue;
      const w =
        nowMs < k.t1
          ? k.peak * smoothstep((nowMs - k.t0) / (k.t1 - k.t0 || 1))
          : nowMs < k.th
            ? k.peak
            : k.peak * (1 - smoothstep((nowMs - k.th) / (k.t2 - k.th || 1)));
      if (w > vis[k.v]) vis[k.v] = w;
    }
    if (this.head > 64 && this.head * 2 > keys.length) {
      keys.splice(0, this.head);
      this.head = 0;
    }
    return gate;
  }

  private scheduleWord(word: string, time: number, duration: number): void {
    let visemes;
    try {
      visemes = this.text.wordsToVisemes(this.text.preProcessText(word));
    } catch {
      return;
    }
    const { visemes: codes, times, durations } = visemes;
    const n = codes.length;
    if (!n) return;
    const dTotal = times[n - 1] + durations[n - 1];
    if (!(dTotal > 0)) return;

    // TalkingHead's speakAudio: longer words get more emphasis, and a word's
    // visemes never stretch beyond 200 ms each.
    const overdrive = Math.min(duration, Math.max(0, duration - n * 150));
    const level = duration > 0 ? 0.6 + (overdrive / duration) * 0.4 : 0.6;
    const span = Math.min(duration, n * 200);
    for (let j = 0; j < n; j++) {
      const v = VISEME_INDEX.get(codes[j]);
      if (v === undefined) continue;
      const t = time + (times[j] / dTotal) * span;
      const d = (durations[j] / dTotal) * span;
      const t0 = t - Math.min(60, (2 * d) / 3);
      const t2 = t + d + Math.min(60, d / 2);
      if (!(t2 > t0)) continue;
      // TalkingHead peaks each viseme 25 ms in and lets it fade at once, which
      // turns a word into a flutter of pulses; holding the peak for most of the
      // sound gives vowels their length.
      const t1 = t + Math.min(25, d / 2);
      this.keys.push({
        v,
        t0,
        t1,
        th: Math.max(t1, t + d * 0.6),
        t2,
        peak: codes[j] === 'PP' || codes[j] === 'FF' ? 0.9 : level,
      });
    }
  }
}
