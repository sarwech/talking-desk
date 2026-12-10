/**
 * Voice-activity detection for voice mode: turns the microphone's samples
 * (16 kHz mono) into utterances.
 *
 * A frame counts as speech when it is clearly louder than the room. The
 * room's level is the quietest stretch of the last second and a half, so it
 * follows a fan switching on or off, while speech (which always has gaps)
 * can't drag it up. An utterance starts after ~200 ms of speech, includes the
 * 400 ms before it (soft first syllables), and ends after 700 ms of quiet.
 *
 * While the AI is speaking the bar is higher: louder, for longer, and above
 * whatever of the AI's own voice leaks back into the microphone past the
 * browser's echo cancellation. That leak is learned as a ratio between the
 * microphone and the playback level, fastest at the start of each answer
 * (the first second of the first one, while the echo canceller settles),
 * during which nothing counts as an interruption. An utterance already under
 * way when the AI starts must clear the same higher bar to carry on.
 *
 * Pure logic: no audio APIs, no timers. Time is the samples pushed in.
 */

export interface VadOptions {
  sampleRate?: number;
  /** Audio kept from before the speech was noticed. */
  preRollMs?: number;
  /** Speech needed to start an utterance. */
  startMs?: number;
  /** The same while the AI is speaking (barge-in). */
  bargeMs?: number;
  /** Quiet that ends an utterance. */
  endSilenceMs?: number;
  /** Utterances with less speech than this are dropped (a cough, a door). */
  minSpeechMs?: number;
  /** An utterance is cut off here, pre-roll included. */
  maxMs?: number;
}

export type VadEvent =
  /** Someone started speaking. */
  | { type: 'start' }
  /** They stopped: the utterance, from the pre-roll to a little after the last word. */
  | { type: 'end'; samples: Float32Array; speechMs: number }
  /** It wasn't speech after all. */
  | { type: 'cancel' };

export interface VadContext {
  /** The AI's voice is playing (or about to). */
  playing?: boolean;
  /** How loud the playback is right now, on any steady scale; 0 when it can't be heard (muted). */
  reference?: number;
}

const FRAME_MS = 20;
/** One-pole high-pass at about 100 Hz: rumble and DC aren't speech. */
const HIGH_PASS = 0.9615;

/** The room level is the minimum over this many sub-windows of this many frames (1.6 s). */
const FLOOR_WINDOWS = 8;
const FLOOR_WINDOW_FRAMES = 10;
const FLOOR_MIN = 0.0003;
const FLOOR_MAX = 0.05;
const FLOOR_START = 0.002;

/** Louder than the room by this factor (and than the absolute level) is speech… */
const ENTER_OVER_FLOOR = 3.5;
const ENTER_MIN = 0.006;
/** …and, once an utterance is under way, staying above these keeps it going. */
const STAY_OVER_FLOOR = 2.2;
const STAY_MIN = 0.004;
/** The bar while the AI is speaking. */
const BARGE_OVER_FLOOR = 8;
const BARGE_MIN = 0.02;
const BARGE_OVER_ECHO = 2.5;

/**
 * Speech swings in loudness from one syllable to the next; a fan, a hum or
 * hiss doesn't. An "utterance" whose loud frames vary less than this (standard
 * deviation over mean) is a change in the room's noise, not someone talking.
 */
const STEADY_VARIATION = 0.2;
/** A dip this short between the first syllables doesn't restart the count. */
const ONSET_GAP_MS = 160;
/** Quiet kept after the last word. */
const TAIL_MS = 240;
/** The AI's voice lingers in the room (and in the output buffer) this long after playback stops. */
const ECHO_TAIL_MS = 350;
/** Playback this quiet tells us nothing about the echo. */
const REFERENCE_MIN = 0.005;
/** The reference is held this long, to cover the delay between playing and hearing it back. */
const REFERENCE_HOLD_FRAMES = 13;
/**
 * Playback heard before interruptions are trusted: the first time, the echo
 * canceller is still settling; after that, the volume may have changed.
 */
const SETTLE_FIRST_MS = 1200;
const SETTLE_MS = 300;
const COUPLING_UP_SETTLING = 0.25;
/** Per frame: the leak estimate rises over ~2 s (so speech over the AI doesn't raise it in time) and falls over ~4 s. */
const COUPLING_UP = 0.01;
const COUPLING_DOWN = 0.005;

const LEVEL_GAIN = 4;

export class Vad {
  /** The visitor's loudness above the room, 0..1 (for the voice line). */
  level = 0;

  private readonly frameLen: number;
  private readonly opts: Required<VadOptions>;
  private readonly pending: Float32Array;
  private pendingLen = 0;

  private hpIn = 0;
  private hpOut = 0;

  private readonly mins = new Float32Array(FLOOR_WINDOWS).fill(Infinity);
  private minIndex = 0;
  private minCount = 0;
  private minNow = Infinity;
  private roomLevel = FLOOR_START;

  private readonly refs = new Float32Array(REFERENCE_HOLD_FRAMES);
  private refIndex = 0;
  private coupling = 0;
  /** Audible playback still to hear before an interruption is believed. */
  private settleMs = SETTLE_FIRST_MS;
  private tailMs = 0;

  /** Recent frames, for the pre-roll. */
  private readonly recent: Float32Array[] = [];
  private readonly recentMax: number;
  private runMs = 0;
  private runFrames = 0;
  private gapMs = 0;

  private utterance: Float32Array[] | null = null;
  private speechMs = 0;
  private silenceMs = 0;
  /** Count, sum and sum of squares of the utterance's loud frames. */
  private loud = [0, 0, 0];

  constructor(opts: VadOptions = {}) {
    this.opts = {
      sampleRate: 16_000,
      preRollMs: 400,
      startMs: 200,
      bargeMs: 250,
      endSilenceMs: 700,
      minSpeechMs: 300,
      maxMs: 20_000,
      ...opts,
    };
    this.frameLen = Math.round((this.opts.sampleRate * FRAME_MS) / 1000);
    this.pending = new Float32Array(this.frameLen);
    this.recentMax = Math.ceil((this.opts.preRollMs + Math.max(this.opts.startMs, this.opts.bargeMs) + ONSET_GAP_MS) / FRAME_MS) + 1;
  }

  /** An utterance is under way. */
  get active(): boolean {
    return this.utterance !== null;
  }

  /**
   * The utterance under way would be kept if it ended now: it holds enough
   * speech and isn't a steady noise. Until then it may still be a cough or a
   * door, which ends in "cancel".
   */
  get confirmed(): boolean {
    return this.utterance !== null && this.speechMs >= this.opts.minSpeechMs && !this.steady();
  }

  /** The room's level as last measured (linear RMS). */
  get floor(): number {
    return this.roomLevel;
  }

  /** Feeds samples in chunks of any size; returns what happened in them, in order. */
  push(samples: Float32Array, ctx: VadContext = {}): VadEvent[] {
    const events: VadEvent[] = [];
    let at = 0;
    while (at < samples.length) {
      const take = Math.min(this.frameLen - this.pendingLen, samples.length - at);
      this.pending.set(samples.subarray(at, at + take), this.pendingLen);
      this.pendingLen += take;
      at += take;
      if (this.pendingLen === this.frameLen) {
        this.pendingLen = 0;
        this.frame(this.pending.slice(), ctx, events);
      }
    }
    return events;
  }

  /** Forgets any utterance in progress (the room level and the echo estimate are kept). */
  reset(): void {
    this.utterance = null;
    this.runMs = this.runFrames = this.gapMs = 0;
    this.speechMs = this.silenceMs = 0;
    this.level = 0;
  }

  private frame(frame: Float32Array, ctx: VadContext, events: VadEvent[]) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) {
      const x = frame[i];
      const y = x - this.hpIn + HIGH_PASS * this.hpOut;
      this.hpIn = x;
      this.hpOut = y;
      sum += y * y;
    }
    const energy = Math.sqrt(sum / frame.length);

    // Guarded: the AI is audible, or was a moment ago.
    if (ctx.playing) {
      // A new answer: listen to a little of it first (the first-ever answer keeps its longer wait).
      if (this.tailMs <= 0 && this.settleMs <= 0) this.settleMs = SETTLE_MS;
      this.tailMs = ECHO_TAIL_MS;
    } else if (this.tailMs > 0) {
      this.tailMs -= FRAME_MS;
    }
    const guarded = !!ctx.playing || this.tailMs > 0;

    const reference = this.holdReference(ctx.playing ? (ctx.reference ?? 0) : 0);
    const audible = reference >= REFERENCE_MIN;
    const settling = audible && this.settleMs > 0;

    if (this.utterance) {
      // Over the AI's voice only what clears the barge-in bar is the visitor: the AI's echo
      // must not keep going an utterance that began before the AI spoke.
      this.continueUtterance(frame, energy, ctx.playing ? this.bargeBar(reference) : 0, events);
    } else {
      if (guarded) this.learnEcho(energy, reference, audible, settling);
      else this.trackRoom(energy);
      this.watchForSpeech(frame, energy, guarded, reference, settling, events);
    }
    this.level = Math.min(1, Math.max(0, energy - this.roomLevel * 2) * LEVEL_GAIN);
  }

  /** The loudest playback level of the last quarter second. */
  private holdReference(reference: number): number {
    this.refs[this.refIndex] = reference;
    this.refIndex = (this.refIndex + 1) % this.refs.length;
    let max = 0;
    for (let i = 0; i < this.refs.length; i++) if (this.refs[i] > max) max = this.refs[i];
    return max;
  }

  /** Minimum statistics: the quietest frame of the last 1.6 s is the room. */
  private trackRoom(energy: number) {
    if (energy < this.minNow) this.minNow = energy;
    if (++this.minCount >= FLOOR_WINDOW_FRAMES) {
      this.mins[this.minIndex] = this.minNow;
      this.minIndex = (this.minIndex + 1) % FLOOR_WINDOWS;
      this.minCount = 0;
      this.minNow = Infinity;
    }
    let min = this.minNow;
    for (let i = 0; i < FLOOR_WINDOWS; i++) if (this.mins[i] < min) min = this.mins[i];
    if (Number.isFinite(min)) this.roomLevel = Math.min(FLOOR_MAX, Math.max(FLOOR_MIN, min));
  }

  /** How much of the playback comes back through the microphone. */
  private learnEcho(energy: number, reference: number, audible: boolean, settling: boolean) {
    if (!audible) return;
    if (settling) this.settleMs -= FRAME_MS;
    const ratio = energy / reference;
    const rate = ratio > this.coupling ? (settling ? COUPLING_UP_SETTLING : COUPLING_UP) : COUPLING_DOWN;
    this.coupling += (ratio - this.coupling) * rate;
  }

  private watchForSpeech(frame: Float32Array, energy: number, guarded: boolean, reference: number, settling: boolean, events: VadEvent[]) {
    this.recent.push(frame);
    if (this.recent.length > this.recentMax) this.recent.shift();

    const bar = guarded ? this.bargeBar(reference) : Math.max(this.roomLevel * ENTER_OVER_FLOOR, ENTER_MIN);
    if (energy > bar && !settling) {
      this.runMs += FRAME_MS;
      this.gapMs = 0;
    } else if (this.runMs > 0) {
      this.gapMs += FRAME_MS;
      if (this.gapMs > ONSET_GAP_MS) this.runMs = this.runFrames = this.gapMs = 0;
    }
    if (this.runMs > 0) this.runFrames++;
    if (this.runMs < (guarded ? this.opts.bargeMs : this.opts.startMs)) return;

    // It's speech: the utterance starts with the pre-roll and everything since the first loud frame.
    const keep = Math.min(this.recent.length, this.runFrames + Math.round(this.opts.preRollMs / FRAME_MS));
    this.utterance = this.recent.splice(this.recent.length - keep);
    this.recent.length = 0;
    this.speechMs = this.runMs;
    this.silenceMs = 0;
    this.loud = [0, 0, 0];
    this.runMs = this.runFrames = this.gapMs = 0;
    events.push({ type: 'start' });
  }

  /** What the visitor must be louder than while the AI is audible: the room, and what leaks back of the AI. */
  private bargeBar(reference: number): number {
    return Math.max(this.roomLevel * BARGE_OVER_FLOOR, BARGE_MIN, this.coupling * reference * BARGE_OVER_ECHO);
  }

  private steady(): boolean {
    const [n, sum, squares] = this.loud;
    if (n < 2) return false;
    const mean = sum / n;
    const variance = Math.max(0, squares / n - mean * mean);
    return Math.sqrt(variance) < mean * STEADY_VARIATION;
  }

  /** `over`: a level the frame must also clear to count as speech (the barge-in bar, while the AI is playing). */
  private continueUtterance(frame: Float32Array, energy: number, over: number, events: VadEvent[]) {
    const utterance = this.utterance!;
    utterance.push(frame);
    // The room keeps being measured, so a noise that started with the "utterance" ends it.
    this.trackRoom(energy);
    if (energy > Math.max(this.roomLevel * STAY_OVER_FLOOR, STAY_MIN, over)) {
      this.speechMs += FRAME_MS;
      this.silenceMs = 0;
      this.loud[0]++;
      this.loud[1] += energy;
      this.loud[2] += energy * energy;
    } else {
      this.silenceMs += FRAME_MS;
    }
    const full = utterance.length * FRAME_MS >= this.opts.maxMs;
    if (this.silenceMs < this.opts.endSilenceMs && !full) return;

    this.utterance = null;
    if (this.speechMs < this.opts.minSpeechMs || this.steady()) {
      events.push({ type: 'cancel' });
      return;
    }
    const drop = Math.max(0, Math.floor((this.silenceMs - TAIL_MS) / FRAME_MS));
    const frames = utterance.slice(0, utterance.length - drop);
    const samples = new Float32Array(frames.length * this.frameLen);
    frames.forEach((f, i) => samples.set(f, i * this.frameLen));
    events.push({ type: 'end', samples, speechMs: this.speechMs });
  }
}
