/**
 * Voice mode: type mode plus a microphone. The microphone's samples go
 * through voice-activity detection (vad.ts); each utterance is uploaded as a
 * WAV to /api/talk/voice, which transcribes it and answers exactly as it
 * answers a typed question. The answer streams back and plays through the
 * code this class inherits from TextSession.
 *
 * The AI speaks first (a cached greeting). Speaking over it stops it
 * mid-sentence and what was said becomes the next question. Typing still
 * works throughout, and keeps working if the microphone or the server's
 * speech-to-text is lost.
 */
import { TalkStartError } from './api';
import { encodeWav, openMic, type Mic, type MicOptions } from './mic';
import { TextSession, type TextSessionOptions } from './text';
import { Vad, type VadOptions } from './vad';

export interface VoiceSessionOptions extends TextSessionOptions {
  openMic?: (opts: MicOptions) => Promise<Mic>;
  vad?: VadOptions;
}

export class VoiceSession extends TextSession {
  protected override readonly mode = 'voice';

  private readonly vad: Vad;
  private mic: Mic | undefined;
  /** The visitor is mid-utterance. */
  private hearing = false;
  /** That utterance began over the AI's voice, where only clear speech is noticed at all. */
  private overAi = false;
  private readonly onPageHide = () => void this.end();

  constructor(protected override readonly opts: VoiceSessionOptions = {}) {
    super(opts);
    this.vad = new Vad(opts.vad);
  }

  /** How loud the visitor is right now, 0..1, while it's their turn (the voice line shows it). */
  getInputLevel(): number {
    return this.mic && !this.playing ? this.vad.level : 0;
  }

  override sendText(text: string): void {
    // Typing takes the turn: whatever the microphone was in the middle of is dropped.
    this.vad.reset();
    this.hearing = this.overAi = false;
    super.sendText(text);
  }

  /** Asks for the microphone, inside the tap and before a talk window is used up. */
  protected override async prepare(): Promise<void> {
    let mic: Mic;
    try {
      mic = await (this.opts.openMic ?? openMic)({
        audioContext: this.ctx!,
        onSamples: (samples) => this.onSamples(samples),
        onEnded: () => this.micLost(),
      });
    } catch (err) {
      throw new TalkStartError('mic', undefined, { cause: err });
    }
    if (this.ended) return mic.close();
    this.mic = mic;
    // Leaving the page (or it going into the back/forward cache) must not leave a microphone open.
    globalThis.addEventListener?.('pagehide', this.onPageHide);
  }

  /** The AI speaks first; the microphone is already listening, so the greeting can be talked over. */
  protected override ready(): void {
    const body = JSON.stringify({ sessionId: this.window!.sessionId });
    this.beginTurn((signal) => this.post('/api/talk/greeting', { 'content-type': 'application/json' }, body, signal), { quiet: true });
  }

  protected override idle(): void {
    this.setStatus('listening', this.hearing ? 'hearing' : this.mic ? undefined : 'typing');
  }

  /** Speech-to-text is unavailable: no point listening. The conversation carries on typed. */
  protected override cannotHear(): void {
    this.closeMic();
  }

  protected override closeAudio(): void {
    this.closeMic();
    super.closeAudio();
  }

  private onSamples(samples: Float32Array) {
    if (this.ended) return;
    if (!this.started) {
      // Still connecting: nothing said yet counts, but the room's level is worth learning.
      this.vad.push(samples);
      this.vad.reset();
      return;
    }
    const events = this.vad.push(samples, { playing: this.playing, reference: this.muted ? 0 : this.getLevel() });
    for (const e of events) {
      if (e.type === 'start') {
        this.hearing = true;
        this.overAi = this.playing;
        this.showTurn();
      } else if (e.type === 'cancel') {
        // It wasn't speech: whatever was being answered or said carries on.
        this.hearing = false;
        this.showTurn();
      } else {
        this.hearing = false;
        const wav = encodeWav(e.samples);
        const light = this.window?.video ? this.opts.light?.() : undefined;
        const headers: Record<string, string> = { 'content-type': 'audio/wav', 'x-talk-session': this.window!.sessionId!, ...(light ? { 'x-talk-light': light } : {}) };
        this.beginTurn((signal) => this.post('/api/talk/voice', headers, wav, signal));
      }
    }
    // Barge-in: they're talking and the AI is (or is about to be). The AI stops. A sound that
    // began before the AI's voice did (while it was thinking) passed only the lower bar, so it
    // must first hold enough speech to be kept: a cough then doesn't throw the answer away.
    // If it ends as an utterance, that becomes the next question; if not, nothing is lost.
    if (this.hearing && this.playing && (this.overAi || this.vad.confirmed)) this.interrupt();
  }

  /** While they speak it shows as hearing them; a false alarm goes back to whatever was going on. */
  private showTurn() {
    if (this.hearing || !this.answering) this.idle();
    else if (!this.playing) this.setStatus('thinking');
  }

  private micLost() {
    if (this.ended || !this.mic) return;
    this.closeMic();
    this.setStatus('error', 'mic');
    if (!this.answering) this.idle();
  }

  private closeMic() {
    globalThis.removeEventListener?.('pagehide', this.onPageHide);
    this.mic?.close();
    this.mic = undefined;
    this.hearing = this.overAi = false;
    this.vad.reset();
  }
}
