/**
 * The loop station's audio: transport, four loop slots, mic capture and the
 * WAV export. The UI (ui.ts) only calls these methods and redraws on change.
 *
 * Adapted from an earlier stand-alone loop station (src/audio/engine.js): the same
 * look-ahead scheduler, frame-stamped AudioWorklet capture, bar-quantised
 * recording with latency compensation, echo-cancellation switch and offline
 * export, minus overdubs, pads, FX and imports. The keys play live and record
 * straight into a loop (with the mic) while one is recording.
 */
import {
  BPM,
  SLOTS,
  alignToLoop,
  assemble,
  barDur,
  beatDur,
  encodeWav,
  fadeEdges,
  gridTimes,
  loopDur,
  nextBoundary,
  normalGain,
  normalize,
  patternTimes,
  peak,
  type Chunk,
} from './core';
import { BEATS, click, drum, keyVoice, type Voice } from './sounds';

export type SlotState = 'empty' | 'waiting' | 'recording' | 'processing' | 'loop';
export type MicState = 'idle' | 'asking' | 'ok' | 'denied' | 'unsupported';

export const WORKLET_URL = '/worklets/loop-capture.js';
/** How far ahead the scheduler books sounds, and how often it runs. */
const LOOKAHEAD = 0.12;
const TICK_MS = 25;
/**
 * How long before a take ends the station starts its first replay from what it has captured so far.
 * The take's last moments only arrive a little after it ends (output and input latency, the capture's
 * buffering), so the whole take can't be looped until then. Without this the loop came in about a
 * third of a second late and its first beat was lost.
 */
const PREROLL = 0.2;

interface Slot {
  state: SlotState;
  muted: boolean;
  buf: AudioBuffer | null;
  src: AudioBufferSourceNode | null;
  gain: GainNode;
  meter: AnalyserNode;
}

interface Rec {
  slot: number;
  start: number;
  end: number;
  timers: ReturnType<typeof setTimeout>[];
  /** Other sound was playing while it recorded (for the headphones tip). */
  overSound: boolean;
  /** The first replay, from the take so far, playing until the whole take takes over. */
  pre?: { src: AudioBufferSourceNode; gain: GainNode };
}

export type StationEvent =
  | { type: 'change' }
  | { type: 'say'; text: string; tone?: 'info' | 'warn' }
  | { type: 'tip' };

export class LoopStation {
  readonly ctx: AudioContext;
  readonly bpm = BPM;
  playing = false;
  /** Context time of beat 1 of the first loop pass. */
  origin = 0;
  beat: string | null = null;
  headphones = false;
  mic: MicState = 'idle';
  rec: Rec | null = null;
  readonly slots: Slot[];

  private listeners = new Set<(e: StationEvent) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private schedPtr = 0;
  private master: GainNode;
  private beatBus!: GainNode;
  private clickBus!: GainNode;
  private chunks: Chunk[] = [];
  private capturing = false;
  private capNode: AudioWorkletNode | null = null;
  private micSrc: MediaStreamAudioSourceNode | null = null;
  private stream: MediaStream | null = null;
  private workletLoaded = false;
  private micPromise: Promise<boolean> | null = null;
  private tipped = false;
  private keysBus: GainNode;
  /** Keys → capture, delayed to line up with the mic (which arrives late by the input latency). */
  private keysToCap: DelayNode;
  private voices = new Map<number, Voice>();

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -8;
    comp.ratio.value = 12;
    comp.knee.value = 6;
    comp.attack.value = 0.003;
    comp.release.value = 0.2;
    comp.connect(ctx.destination);
    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    this.master.connect(comp);
    this.newBuses();
    this.keysBus = ctx.createGain();
    this.keysBus.gain.value = 0.9;
    this.keysBus.connect(this.master);
    this.keysToCap = ctx.createDelay(0.5);
    this.keysBus.connect(this.keysToCap);
    this.slots = Array.from({ length: SLOTS }, () => {
      const gain = ctx.createGain();
      const meter = ctx.createAnalyser();
      meter.fftSize = 512;
      gain.connect(this.master);
      gain.connect(meter);
      return { state: 'empty' as SlotState, muted: false, buf: null, src: null, gain, meter };
    });
  }

  on(fn: (e: StationEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(e: StationEvent = { type: 'change' }) {
    for (const fn of this.listeners) fn(e);
  }
  private say(text: string, tone: 'info' | 'warn' = 'info') {
    this.emit({ type: 'say', text, tone });
  }

  get barDur() {
    return barDur(this.bpm);
  }
  get loopDur() {
    return loopDur(this.bpm);
  }
  get hasLoops() {
    return this.slots.some((s) => s.state === 'loop');
  }
  /** Seconds from the scheduled sound to the speaker, plus a little for the mic. */
  get recLatency() {
    return (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0) + 0.012;
  }

  /** New beat and click buses, fading out the old ones (and the hits already booked on them). */
  private newBuses() {
    const now = this.ctx.currentTime;
    for (const old of [this.beatBus, this.clickBus]) {
      if (!old) continue;
      old.gain.setTargetAtTime(0, now, 0.015);
      setTimeout(() => old.disconnect(), 400);
    }
    this.beatBus = this.ctx.createGain();
    this.beatBus.gain.value = 0.7;
    this.beatBus.connect(this.master);
    // The click skips the export and the compressor.
    this.clickBus = this.ctx.createGain();
    this.clickBus.gain.value = 0.5;
    this.clickBus.connect(this.ctx.destination);
  }

  // ── Transport ──────────────────────────────────────────────────────────────

  play(countIn = false) {
    if (this.playing) return;
    if (this.ctx.state !== 'running') void this.ctx.resume();
    const now = this.ctx.currentTime;
    this.origin = now + 0.1 + (countIn ? this.barDur : 0);
    this.schedPtr = now;
    this.playing = true;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
    for (const s of this.slots) this.startSlot(s);
    this.emit();
  }

  stop() {
    if (!this.playing) return;
    if (this.rec) this.cancelRec();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.slots) this.stopSlot(s);
    this.newBuses();
    this.playing = false;
    this.emit();
  }

  toggle() {
    if (this.playing) this.stop();
    else this.play();
  }

  /**
   * The click plays for the count-in and the take (not past its end: the new loop takes over there),
   * or when there's nothing else to hear.
   */
  private wantsClick(at: number) {
    if (this.rec && this.rec.start !== Infinity) return at < this.rec.end - 1e-6;
    return !this.beat && !this.slots.some((s) => s.state === 'loop' && !s.muted);
  }

  private tick() {
    const ctx = this.ctx;
    const a = this.schedPtr;
    const b = ctx.currentTime + LOOKAHEAD;
    if (b <= a) return;
    for (const t of gridTimes(a, b, this.origin, beatDur(this.bpm))) {
      if (t.time >= ctx.currentTime && this.wantsClick(t.time)) click(ctx, this.clickBus, t.time, ((t.n % 4) + 4) % 4 === 0);
    }
    const beat = BEATS.find((x) => x.id === this.beat);
    if (beat) {
      for (const h of patternTimes(beat.pattern, a, b, this.origin, this.barDur)) {
        if (h.time >= ctx.currentTime) drum(ctx, this.beatBus, h.time, h.sound);
      }
    }
    this.schedPtr = b;
  }

  setBeat(id: string | null) {
    this.beat = BEATS.some((b) => b.id === id) ? id : null;
    if (this.beat && !this.playing) this.play();
    this.emit();
  }

  /** Where in the loop a moment falls (seconds from the loop's start). */
  private loopOffset(when: number) {
    const dur = this.loopDur;
    return (((when - this.origin) % dur) + dur) % dur;
  }

  /** Starts the slot's loop in step with the transport; returns when it starts. */
  private startSlot(s: Slot): number | null {
    this.stopSlot(s);
    if (!this.playing || !s.buf) return null;
    const ctx = this.ctx;
    const when = Math.max(ctx.currentTime + 0.03, this.origin);
    const src = ctx.createBufferSource();
    src.buffer = s.buf;
    src.loop = true;
    src.loopStart = 0;
    src.loopEnd = this.loopDur;
    src.connect(s.gain);
    src.start(when, this.loopOffset(when));
    s.src = src;
    return when;
  }

  private stopSlot(s: Slot) {
    if (!s.src) return;
    try {
      s.src.stop();
    } catch {
      // Never started.
    }
    s.src.disconnect();
    s.src = null;
  }

  // ── Slots ──────────────────────────────────────────────────────────────────

  /** The one action on a slot: record if empty, cancel if recording, else mute/unmute. */
  tap(i: number) {
    const s = this.slots[i];
    if (!s) return;
    if (this.rec) {
      if (this.rec.slot === i) {
        this.cancelRec();
        this.say(`Loop ${i + 1} cancelled.`);
      } else {
        this.say(`Loop ${this.rec.slot + 1} is still recording.`);
      }
      return;
    }
    if (s.state === 'loop') {
      this.setMuted(i, !s.muted);
      return;
    }
    if (s.state === 'empty') void this.record(i);
  }

  setMuted(i: number, muted: boolean) {
    const s = this.slots[i];
    if (s.state !== 'loop') return;
    s.muted = muted;
    s.gain.gain.setTargetAtTime(muted ? 0 : 1, this.ctx.currentTime, 0.015);
    this.say(`Loop ${i + 1} ${muted ? 'muted' : 'on'}.`);
    this.emit();
  }

  clear(i: number) {
    const s = this.slots[i];
    if (!s) return;
    if (this.rec?.slot === i) this.cancelRec();
    if (s.state === 'empty') return;
    this.stopSlot(s);
    s.buf = null;
    s.state = 'empty';
    s.muted = false;
    s.gain.gain.cancelScheduledValues(this.ctx.currentTime);
    s.gain.gain.value = 1;
    this.say(`Loop ${i + 1} cleared.`);
    this.emit();
  }

  private async record(i: number) {
    const s = this.slots[i];
    // Holds the slot while the mic is asked for, so another tap cancels it.
    const rec: Rec = { slot: i, start: Infinity, end: Infinity, timers: [], overSound: false };
    this.rec = rec;
    s.state = 'waiting';
    this.emit();
    if (!(await this.ensureMic()) || this.rec !== rec) {
      if (this.rec === rec) this.rec = null;
      if (s.state === 'waiting') s.state = 'empty';
      this.emit();
      return;
    }
    const ctx = this.ctx;
    if (!this.playing) this.play(true);
    rec.start = nextBoundary(ctx.currentTime, this.origin, this.barDur, 0.08);
    rec.end = rec.start + this.loopDur;
    rec.overSound = !!this.beat || this.slots.some((x) => x.state === 'loop' && !x.muted);
    this.chunks = [];
    this.capturing = true;
    this.capNode!.port.postMessage(true);
    rec.timers = [
      setTimeout(() => {
        if (this.rec !== rec) return;
        s.state = 'recording';
        this.say(`Recording loop ${i + 1}. Two bars, go!`);
      }, (rec.start - ctx.currentTime) * 1000),
      setTimeout(() => this.preroll(rec), (rec.end - PREROLL - ctx.currentTime) * 1000),
      setTimeout(() => this.finish(rec), (rec.end + this.recLatency + 0.25 - ctx.currentTime) * 1000),
    ];
    this.say(`Loop ${i + 1} starts on the next bar.`);
  }

  private releaseCapture() {
    this.capturing = false;
    this.capNode?.port.postMessage(false);
  }

  private cancelRec() {
    const rec = this.rec;
    if (!rec) return;
    rec.timers.forEach(clearTimeout);
    this.dropPre(rec);
    this.rec = null;
    this.releaseCapture();
    const s = this.slots[rec.slot];
    if (s.state === 'waiting' || s.state === 'recording') s.state = 'empty';
    this.emit();
  }

  /** The take as captured so far, cut to the loop and in its place in the loop (not yet normalised). */
  private takeSoFar(rec: Rec): Float32Array {
    const sr = this.ctx.sampleRate;
    const raw = assemble(this.chunks, Math.round((rec.start + this.recLatency) * sr), Math.ceil(this.loopDur * sr));
    fadeEdges(raw, 256);
    return alignToLoop(raw, rec.start, this.origin, sr);
  }

  /**
   * Just before the take ends: its first replay starts on time from what has been captured so far (all
   * but the last moments, which aren't due for another loop), so the loop comes in on the very next
   * beat. finish() hands over to the whole take a moment later, sample for sample.
   */
  private preroll(rec: Rec) {
    if (this.rec !== rec || !this.playing) return;
    const ctx = this.ctx;
    const data = this.takeSoFar(rec);
    const p = peak(data);
    if (p < 0.004) return;
    const buf = ctx.createBuffer(1, data.length, ctx.sampleRate);
    buf.getChannelData(0).set(data);
    const when = Math.max(rec.end, ctx.currentTime + 0.02);
    const gain = ctx.createGain();
    gain.gain.value = normalGain(p);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain).connect(this.slots[rec.slot].gain);
    src.start(when, this.loopOffset(when));
    rec.pre = { src, gain };
  }

  /** Stops the first replay, at `when` (now if not given). */
  private dropPre(rec: Rec, when?: number) {
    const pre = rec.pre;
    if (!pre) return;
    rec.pre = undefined;
    try {
      pre.src.stop(when);
    } catch {
      // Never started.
    }
    pre.src.onended = () => pre.gain.disconnect();
  }

  private finish(rec: Rec) {
    if (this.rec !== rec) return;
    const ctx = this.ctx;
    const s = this.slots[rec.slot];
    s.state = 'processing';
    this.rec = null;
    this.emit();
    const data = this.takeSoFar(rec);
    this.releaseCapture();
    this.chunks = [];
    const p = peak(data);
    if (p < 0.004) {
      this.dropPre(rec);
      s.state = 'empty';
      this.say("Didn't hear anything. Is the mic on?", 'warn');
      this.emit();
      return;
    }
    normalize(data, 0.8, 8);
    const buf = ctx.createBuffer(1, data.length, ctx.sampleRate);
    buf.getChannelData(0).set(data);
    s.buf = buf;
    s.state = 'loop';
    s.muted = false;
    s.gain.gain.cancelScheduledValues(ctx.currentTime);
    s.gain.gain.value = 1;
    // The first replay matches the whole take from here on, then gives way to it.
    rec.pre?.gain.gain.setValueAtTime(normalGain(p), ctx.currentTime);
    this.dropPre(rec, this.startSlot(s) ?? undefined);
    this.say(`Loop ${rec.slot + 1} is looping.`);
    this.emit();
    if (rec.overSound && !this.headphones && !this.tipped) {
      this.tipped = true;
      this.emit({ type: 'tip' });
    }
  }

  // ── Mic ────────────────────────────────────────────────────────────────────

  ensureMic(): Promise<boolean> {
    if (this.capNode) return Promise.resolve(true);
    if (this.micPromise) return this.micPromise;
    this.micPromise = this.openMic().finally(() => {
      this.micPromise = null;
    });
    return this.micPromise;
  }

  private async openMic(): Promise<boolean> {
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === 'undefined') {
      this.mic = 'unsupported';
      this.say('This browser can’t record here. Try Chrome, Safari or Firefox.', 'warn');
      this.emit();
      return false;
    }
    this.mic = 'asking';
    this.emit();
    try {
      // iOS: keep playing through the speaker while the mic is open.
      const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
      if (session) session.type = 'play-and-record';
      const stream = await navigator.mediaDevices.getUserMedia({
        // Speakers: the browser cancels the loops bleeding back into the mic.
        // Headphones: the raw mic sounds better.
        audio: { echoCancellation: !this.headphones, noiseSuppression: false, autoGainControl: false },
      });
      const ctx = this.ctx;
      if (!this.workletLoaded) {
        await ctx.audioWorklet.addModule(WORKLET_URL);
        this.workletLoaded = true;
      }
      const src = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'loop-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      node.port.onmessage = (e: MessageEvent<Chunk>) => {
        if (this.capturing) this.chunks.push(e.data);
      };
      const sink = ctx.createGain();
      sink.gain.value = 0;
      src.connect(node).connect(sink).connect(ctx.destination);
      this.keysToCap.delayTime.value = Math.max(0, Math.min(0.5, this.recLatency - 0.012));
      this.keysToCap.connect(node);
      this.stream = stream;
      this.micSrc = src;
      this.capNode = node;
      this.mic = 'ok';
      this.emit();
      return true;
    } catch (err) {
      const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      this.mic = denied ? 'denied' : 'unsupported';
      this.say(
        denied
          ? 'The mic is blocked. Allow it in the address bar, then tap again.'
          : 'Couldn’t open a microphone on this device.',
        'warn',
      );
      this.emit();
      return false;
    }
  }

  private closeMic() {
    this.stream?.getTracks().forEach((t) => t.stop());
    try {
      this.micSrc?.disconnect();
      if (this.capNode) this.keysToCap.disconnect(this.capNode);
      this.capNode?.disconnect();
    } catch {
      // Already disconnected.
    }
    this.stream = null;
    this.micSrc = null;
    this.capNode = null;
  }

  /** Headphones: raw mic. Speakers: echo cancellation on. Reopens the mic if it's open and idle. */
  async setHeadphones(on: boolean) {
    this.headphones = on;
    this.emit();
    if (this.capNode && !this.rec) {
      this.closeMic();
      await this.ensureMic();
    }
  }

  // ── Keys ───────────────────────────────────────────────────────────────────

  noteOn(midi: number) {
    if (this.ctx.state !== 'running') void this.ctx.resume();
    this.voices.get(midi)?.release();
    this.voices.set(midi, keyVoice(this.ctx, this.keysBus, midi));
  }

  noteOff(midi: number) {
    this.voices.get(midi)?.release();
    this.voices.delete(midi);
  }

  // ── Output ─────────────────────────────────────────────────────────────────

  /** A loop's loudness right now, 0–1 (after its mute). */
  level(i: number): number {
    const m = this.slots[i]?.meter;
    if (!m) return 0;
    const d = new Float32Array(m.fftSize);
    m.getFloatTimeDomainData(d);
    let sum = 0;
    for (let k = 0; k < d.length; k++) sum += d[k] * d[k];
    return Math.sqrt(sum / d.length);
  }

  get canExport() {
    return !!this.beat || this.slots.some((s) => s.state === 'loop' && !s.muted);
  }

  /** Four passes of the loop (beat and unmuted loops, no click) as a WAV, or null if silent. */
  async exportMix(passes = 4): Promise<ArrayBuffer | null> {
    const live = this.slots.filter((s) => s.state === 'loop' && !s.muted && s.buf);
    const beat = BEATS.find((b) => b.id === this.beat);
    if (!live.length && !beat) return null;
    const sr = this.ctx.sampleRate;
    const L = this.loopDur;
    const N = Math.round(L * sr);
    // One extra pass first, so the beat's tails wrap into the start like they do live.
    const off = new OfflineAudioContext(2, N * (passes + 1), sr);
    const comp = off.createDynamicsCompressor();
    comp.threshold.value = -8;
    comp.ratio.value = 12;
    comp.knee.value = 6;
    comp.attack.value = 0.003;
    comp.release.value = 0.2;
    comp.connect(off.destination);
    const master = off.createGain();
    master.gain.value = 0.9;
    master.connect(comp);
    for (const s of live) {
      const src = off.createBufferSource();
      src.buffer = s.buf;
      src.loop = true;
      src.loopEnd = L;
      src.connect(master);
      src.start(0);
    }
    if (beat) {
      const bus = off.createGain();
      bus.gain.value = 0.7;
      bus.connect(master);
      for (const h of patternTimes(beat.pattern, 0, (passes + 1) * L, 0, this.barDur)) drum(off, bus, h.time, h.sound);
    }
    const out = await off.startRendering();
    return encodeWav([out.getChannelData(0).slice(N), out.getChannelData(1).slice(N)], sr);
  }
}
