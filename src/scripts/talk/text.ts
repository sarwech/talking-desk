/**
 * Type mode: no microphone. Each question goes to /api/talk/text, which
 * streams the answer back as NDJSON, one line per sentence with its MP3 and
 * character timings. Sentences are decoded and scheduled back to back on one
 * AudioContext; each one's caption and lip-sync timings go out as it starts
 * playing. A new question interrupts whatever is still playing.
 *
 * Voice mode (voice.ts) is this plus a microphone: it extends the class, so
 * turns, playback, captions and timings are the same code in both modes.
 *
 * With a video face (the server said so when the window opened), each
 * sentence comes with its clip: the clip is fetched before the sentence is
 * scheduled, and goes out as a `clip` event timed with its audio, which the
 * clip was made from (the same silence before and after). A sentence whose
 * clip couldn't be made is shown as words only: it is never heard without
 * his face saying it.
 */
import { createEmitter, type EndReason, type SpeechSession, type TalkEvent, type TalkStatus } from './events';
import { requestWindow, type TalkMode, type TalkWindow } from './api';
import { readNdjson } from './ndjson';
import { playThroughSilentSwitch } from '../audio-session';

/** What the server's tts() returns per sentence: seconds, relative to the clip. */
export interface ClipAlignment {
  chars: string[];
  starts: number[];
  ends: number[];
}

export type TextLine =
  /** Voice mode: what the server heard in the upload ('' for noise). */
  | { type: 'heard'; text: string }
  /** `clip`: its video (a live conversation with a video face). `clips`: by light (an answer made ahead of time). */
  | { type: 'sentence'; text: string; audio: string; alignment: ClipAlignment; clip?: string | null; clips?: { day: string; evening: string } }
  /** `left`: the prompts the visitor has after this answer (absent when nothing was asked). */
  | { type: 'done'; left?: number }
  /** `stt`: the server can't transcribe speech at all, only typing works. */
  | { type: 'error'; code: 'expired' | 'turns' | 'failed' | 'stt' };

/** Sends a turn to the server; the response streams TextLines. */
export type TurnRequest = (signal: AbortSignal) => Promise<Response>;

/** Scheduling headroom so the first sentence never starts in the past. */
const LEAD_S = 0.06;
/** After the answer to the visitor's last prompt has been heard, a moment before the conversation closes. */
export const LAST_WORD_MS = 1200;
/** Speech RMS sits around 0.03–0.15; this puts it in the 0.1–0.5 range the voice line and the jaw are tuned for. */
const LEVEL_GAIN = 3;

export interface TextSessionOptions {
  fetch?: typeof fetch;
  onWindow?: (win: TalkWindow) => void;
  /** An AudioContext created inside the tap that started the session (iOS needs that). The session closes it. */
  audioContext?: AudioContext;
  createAudioContext?: () => AudioContext;
  /** The page can show a video face: the light it shows now (asked for when the window opens, sent with every question). */
  light?: () => 'day' | 'evening';
  /** Answers made ahead of time: puts the video face up before the conversation begins; whether it did. */
  beforeLive?: () => Promise<boolean>;
}

interface Turn {
  ctrl: AbortController;
  sources: Set<AudioBufferSourceNode>;
  timers: Set<ReturnType<typeof setTimeout>>;
  /** Blob URLs of this turn's clips, revoked when it stops. */
  urls: Set<string>;
  /** Every line has been received. */
  received: boolean;
  /** Sentences scheduled but not finished. */
  pending: number;
  heard: boolean;
  /** A failure isn't worth telling the visitor about (the greeting). */
  quiet: boolean;
  /** The answer to the visitor's last prompt: once it has been heard, the conversation is over. */
  last: boolean;
}

export class TextSession implements SpeechSession {
  window: TalkWindow | undefined;

  protected readonly mode: TalkMode = 'text';
  protected readonly emitter = createEmitter<TalkEvent>();
  protected ctx: AudioContext | undefined;
  protected muted = false;
  protected started = false;
  protected ended = false;
  private analyser: AnalyserNode | undefined;
  private gain: GainNode | undefined;
  private samples: Float32Array<ArrayBuffer> | undefined;
  private turn: Turn | undefined;
  private playhead = 0; // context time when the last scheduled sentence ends
  /** The visitor's prompts are used: nothing more is asked, and the conversation closes in a moment. */
  private spent = false;
  private closing: ReturnType<typeof setTimeout> | undefined;
  private status: TalkStatus = 'idle';
  private statusDetail: string | undefined;

  constructor(protected readonly opts: TextSessionOptions = {}) {}

  on(listener: (e: TalkEvent) => void): () => void {
    return this.emitter.on(listener);
  }

  /**
   * Call from the tap that starts the session, before anything async: iOS only
   * lets audio play from a context created or resumed inside a user gesture.
   */
  unlock(): void {
    if (this.ended) return;
    // A phone on silent would otherwise hear nothing (iOS mutes Web Audio unless it's media).
    playThroughSilentSwitch(this.mode === 'voice');
    if (!this.ctx) {
      const ctx = this.opts.audioContext ?? this.opts.createAudioContext?.() ?? new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      const gain = ctx.createGain();
      // The analyser sits before the mute gain, so the avatar keeps talking while muted.
      analyser.connect(gain);
      gain.connect(ctx.destination);
      gain.gain.value = this.muted ? 0 : 1;
      this.ctx = ctx;
      this.analyser = analyser;
      this.gain = gain;
      this.samples = new Float32Array(analyser.fftSize);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  async start(): Promise<void> {
    this.unlock();
    this.setStatus('connecting');
    try {
      await this.prepare();
      if (this.ended) return; // ended while the microphone prompt was up: no window is used
      const win = await this.openWindow();
      if (win) {
        this.window = win;
        this.opts.onWindow?.(win);
      }
    } catch (err) {
      this.ended = true;
      this.setStatus('error');
      this.closeAudio();
      throw err;
    }
    if (this.ended) return;
    this.started = true;
    this.ready();
  }

  async end(): Promise<void> {
    this.finish('user');
  }

  sendText(text: string): void {
    const message = text.trim();
    if (!message || !this.started || this.ended) return;
    this.unlock();
    const light = this.window?.video ? this.opts.light?.() : undefined;
    this.beginTurn((signal) => this.post('/api/talk/text', { 'content-type': 'application/json' }, JSON.stringify({ sessionId: this.window!.sessionId, message, ...(light ? { light } : {}) }), signal), {
      said: message,
    });
  }

  /** Whatever must be in place before a window is asked for (voice mode: the microphone). */
  protected async prepare(): Promise<void> {}

  /** Asks the server for a window (the day's prompts); none for answers made ahead of time. */
  protected openWindow(): Promise<TalkWindow | undefined> {
    return requestWindow(this.mode, { fetch: this.opts.fetch, video: this.opts.light?.() });
  }

  /** The window is granted: the conversation can begin. */
  protected ready(): void {
    this.idle();
  }

  /** Nothing is being asked or answered: the visitor's turn. */
  protected idle(): void {
    this.setStatus('listening');
  }

  protected post(path: string, headers: Record<string, string>, body: BodyInit, signal: AbortSignal): Promise<Response> {
    return (this.opts.fetch ?? fetch)(path, { method: 'POST', headers, body, credentials: 'same-origin', signal });
  }

  /**
   * Starts a turn: whatever was in flight or playing stops, then the answer
   * `request` streams back is played. `said` is shown as the visitor's line at
   * once (a typed question); `quiet` turns start and fail without a word.
   */
  protected beginTurn(request: TurnRequest, opts: { said?: string; quiet?: boolean } = {}): void {
    if (this.spent) return;
    this.stopTurn(true);
    if (opts.said) this.emitter.emit({ type: 'caption', who: 'user', text: opts.said });
    if (!opts.quiet) this.setStatus('thinking');
    const turn: Turn = {
      ctrl: new AbortController(),
      sources: new Set(),
      timers: new Set(),
      urls: new Set(),
      received: false,
      pending: 0,
      heard: false,
      quiet: !!opts.quiet,
      last: false,
    };
    this.turn = turn;
    this.run(turn, request).catch((err) => {
      if (turn.ctrl.signal.aborted || this.turn !== turn) return;
      console.warn('[talk] turn failed', err);
      this.turnFailed(turn, 'network');
    });
  }

  /** An answer is in flight (asked, but not yet fully heard). */
  protected get answering(): boolean {
    return this.turn !== undefined;
  }

  /** The AI's voice is scheduled or playing. */
  protected get playing(): boolean {
    return (this.turn?.pending ?? 0) > 0;
  }

  /** Stops the answer in flight (a barge-in): back to listening. */
  protected interrupt(): void {
    if (!this.turn) return;
    this.stopTurn(true);
    this.idle();
  }

  /** The server can't transcribe speech; voice mode stops listening. */
  protected cannotHear(): void {}

  getLevel(): number {
    const analyser = this.analyser;
    const samples = this.samples;
    if (!analyser || !samples || !this.turn?.heard) return 0;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / samples.length);
    return Number.isFinite(rms) ? Math.min(1, rms * LEVEL_GAIN) : 0;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gain && this.ctx) this.gain.gain.setValueAtTime(muted ? 0 : 1, this.ctx.currentTime);
  }

  private async run(turn: Turn, request: TurnRequest) {
    const res = await request(turn.ctrl.signal);
    if (this.turn !== turn) return;
    if (res.status === 410) return this.finish('time');
    if (res.status === 404) return this.finish('error');
    // 429: too many uploads in a minute (a noisy room). Nothing to say about it; keep listening.
    if (res.status === 429) turn.quiet = true;
    if (!res.ok || !res.body) return this.turnFailed(turn, `http_${res.status}`);

    // Decode sentences in parallel, schedule them in order.
    let chain = Promise.resolve();
    for await (const line of readNdjson<TextLine>(res.body)) {
      if (this.turn !== turn) return;
      if (line.type === 'sentence') {
        // A video conversation's sentence without a clip: the words alone (never his voice without his face).
        const clipUrl = this.clipOf(line);
        if (this.hasVideo && !clipUrl) {
          chain = chain.then(() => {
            if (this.turn === turn) this.captionInTurn(turn, line.text);
          });
          continue;
        }
        const decoded = this.decode(line.audio);
        decoded.catch(() => {});
        const clip = clipUrl ? this.fetchClip(turn, clipUrl) : undefined;
        clip?.catch(() => {});
        chain = chain.then(async () => {
          let buffer: AudioBuffer;
          let url: string | undefined;
          try {
            [buffer, url] = await Promise.all([decoded, clip]);
          } catch (err) {
            console.warn('[talk] could not load a sentence; showing it without audio', err);
            if (this.turn === turn) this.emitter.emit({ type: 'caption', who: 'ai', text: line.text });
            return;
          }
          if (this.turn === turn) this.schedule(turn, buffer, line, url);
        });
      } else if (line.type === 'heard') {
        if (line.text) this.emitter.emit({ type: 'caption', who: 'user', text: line.text });
      } else if (line.type === 'error') {
        await chain;
        if (this.turn !== turn) return;
        if (line.code === 'expired') return this.finish('time');
        if (line.code === 'turns') return this.finish('remote');
        if (line.code === 'stt') this.cannotHear();
        return this.turnFailed(turn, line.code === 'stt' ? 'stt' : 'failed');
      } else if (line.type === 'done') {
        if (line.left === 0) turn.last = true;
        break;
      }
    }
    await chain;
    if (this.turn !== turn) return;
    turn.received = true;
    this.settle(turn);
  }

  /** This conversation has a video face (the server gave it one when the window opened). */
  protected get hasVideo(): boolean {
    return !!this.window?.video;
  }

  /** A sentence's clip, if it has one. */
  protected clipOf(line: Extract<TextLine, { type: 'sentence' }>): string | null | undefined {
    return line.clip;
  }

  /** Words alone, shown when what is scheduled before them has been heard. */
  private captionInTurn(turn: Turn, text: string) {
    const ctx = this.ctx;
    const delayMs = ctx ? Math.max(0, (this.playhead - ctx.currentTime) * 1000) : 0;
    const timer = setTimeout(() => {
      turn.timers.delete(timer);
      if (this.turn === turn) this.emitter.emit({ type: 'caption', who: 'ai', text });
    }, delayMs);
    turn.timers.add(timer);
  }

  /** A sentence's clip, whole, as a blob: URL (so it plays at once, from its first frame). */
  private async fetchClip(turn: Turn, url: string): Promise<string> {
    const res = await (this.opts.fetch ?? fetch)(url, { credentials: 'same-origin', signal: turn.ctrl.signal });
    if (!res.ok) throw new Error(`clip ${res.status}`);
    const blobUrl = URL.createObjectURL(await res.blob());
    turn.urls.add(blobUrl);
    return blobUrl;
  }

  private decode(base64: string): Promise<AudioBuffer> {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return this.ctx!.decodeAudioData(bytes.buffer);
  }

  private schedule(turn: Turn, buffer: AudioBuffer, line: Extract<TextLine, { type: 'sentence' }>, clipUrl?: string) {
    const ctx = this.ctx!;
    const now = ctx.currentTime;
    const start = Math.max(now + LEAD_S, this.playhead);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.analyser!);
    source.start(start);
    this.playhead = start + buffer.duration;
    turn.sources.add(source);
    turn.pending++;

    const delayMs = (start - now) * 1000;
    const atMs = performance.now() + delayMs + (ctx.outputLatency || 0) * 1000;
    if (clipUrl) this.emitter.emit({ type: 'clip', url: clipUrl, atMs, seconds: buffer.duration });
    const { chars, starts, ends } = line.alignment;
    const n = Math.min(chars.length, starts.length, ends.length);
    this.emitter.emit({
      type: 'alignment',
      chars: chars.slice(0, n),
      startsMs: starts.slice(0, n).map((s) => s * 1000),
      durationsMs: ends.slice(0, n).map((e, i) => Math.max(0, e - starts[i]) * 1000),
      atMs,
    });

    const timer = setTimeout(() => {
      turn.timers.delete(timer);
      if (this.turn !== turn) return;
      turn.heard = true;
      this.emitter.emit({ type: 'caption', who: 'ai', text: line.text });
      this.setStatus('speaking');
    }, delayMs);
    turn.timers.add(timer);

    source.onended = () => {
      turn.sources.delete(source);
      turn.pending--;
      if (this.turn === turn) this.settle(turn);
    };
  }

  /** After a sentence ends or the stream closes: back to listening once nothing is left, else waiting for more. */
  private settle(turn: Turn) {
    if (turn.pending > 0) return;
    if (turn.received) {
      // Every clip has been seen (and faded): their blob URLs can go.
      for (const u of turn.urls) setTimeout(() => URL.revokeObjectURL(u), 2000);
      this.turn = undefined;
      this.playhead = 0;
      if (turn.last) this.lastWord();
      else this.idle();
    } else if (this.status === 'speaking') {
      this.setStatus('thinking');
    }
  }

  private turnFailed(turn: Turn, detail: string) {
    if (this.turn !== turn || this.ended) return;
    turn.received = true;
    if (!turn.quiet) this.setStatus('error', detail);
    if (turn.pending === 0) {
      this.turn = undefined;
      this.idle();
    }
  }

  /** Stops the turn in flight: its request, its timers and anything playing or queued. */
  private stopTurn(announce: boolean) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    turn.ctrl.abort();
    for (const t of turn.timers) clearTimeout(t);
    // (A clip still on screen holds its own reference; the URLs only stop new loads.)
    for (const u of turn.urls) setTimeout(() => URL.revokeObjectURL(u), 30_000);
    for (const s of turn.sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        // never started
      }
    }
    this.playhead = 0;
    if (announce) this.emitter.emit({ type: 'interrupted' });
  }

  /** The last prompt has been answered and heard: a beat, then the conversation is over. */
  private lastWord() {
    this.spent = true;
    this.setStatus('idle');
    this.closing = setTimeout(() => this.finish('spent'), LAST_WORD_MS);
  }

  private finish(reason: EndReason) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.closing);
    this.stopTurn(false);
    this.closeAudio();
    this.setStatus('ended');
    this.emitter.emit({ type: 'ended', reason });
  }

  protected closeAudio() {
    const ctx = this.ctx;
    this.ctx = this.analyser = this.gain = undefined;
    if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
  }

  protected setStatus(status: TalkStatus, detail?: string) {
    if (status === this.status && detail === this.statusDetail) return;
    this.status = status;
    this.statusDetail = detail;
    this.emitter.emit(detail ? { type: 'status', status, detail } : { type: 'status', status });
  }
}
