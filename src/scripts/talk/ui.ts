/**
 * The stage's DOM: renders what the controller decides (phase, status,
 * captions, time left) and reports what the visitor does. Talk mode is
 * `html.talking` plus data-phase on the stage; how that looks is the page's
 * business (src/styles/office.css). All visible copy for states and errors
 * lives here.
 */
import type { TalkStatus } from './events';
import type { StartErrorKind, TalkMode } from './api';
import { VoiceLine, type LineMode } from './voiceline';

export type Phase = 'idle' | 'connecting' | 'live' | 'ended';

export type Notice =
  | { kind: 'start'; error: StartErrorKind }
  /** A turn failed. `detail` 'stt' or 'mic': the microphone side is gone, typing still works. */
  | { kind: 'turn'; detail?: string }
  | { kind: 'wrap-up' }
  /** `msLeft`: what is left of a time limit, when there is one worth showing. */
  | { kind: 'ended'; reason: 'user' | 'error'; msLeft?: number };

export interface ViewHandlers {
  start(mode: TalkMode): void;
  ask(text: string): void;
  typing(): void;
  toggleMute(): void;
  end(): void;
  /** Loudness 0..1 right now: the AI's voice, or the visitor's while it listens (the voice line follows it). */
  level(): number;
  /** The visitor is at the talk buttons (pointer over them, or focus): a start is likely. */
  prepare?(): void;
}

export interface TalkView {
  bind(handlers: ViewHandlers): void;
  setPhase(phase: Phase, mode: TalkMode | null): void;
  /** `detail` refines 'listening' in voice mode: 'hearing' (the visitor is speaking), 'typing' (no microphone). */
  setStatus(status: TalkStatus, mode: TalkMode | null, detail?: string): void;
  notice(n: Notice): void;
  caption(who: 'ai' | 'user', text: string): void;
  clearCaptions(): void;
  /** null hides the time and the countdown line; `fraction` is how much of the window is left. */
  setTime(msLeft: number | null, fraction?: number): void;
  /** The visitor has used the day's prompts (or has them again): asking anything, the laptop included, now brings up the card. */
  setSpent(spent: boolean): void;
  /** Back at the desk with focus nowhere (the card has closed): puts it on what a keyboard would press next. */
  focusDesk(): void;
  setMuted(muted: boolean): void;
  /** The element the face fills. */
  faceHost(): HTMLElement;
  /** The face is mounted: the server-rendered photo can go. */
  faceShown(): void;
  /** Keeps the face at its current size (true) until released (false), whatever the phase. */
  holdFace(hold: boolean): void;
  focusInput(): void;
  /** Audio can't start without a tap: asks for one on the talk button. */
  arm(mode: TalkMode): void;
}

const STATUS: Record<TalkStatus, string | Record<TalkMode, string>> = {
  idle: '',
  connecting: 'Connecting…',
  listening: { voice: 'Listening', text: 'Your turn' },
  thinking: 'Thinking…',
  speaking: 'Speaking',
  ended: '',
  error: '',
};

const LINE: Record<TalkStatus, LineMode> = {
  idle: 'idle',
  connecting: 'thinking',
  listening: 'listening',
  thinking: 'thinking',
  speaking: 'speaking',
  ended: 'idle',
  error: 'listening',
};

/** What the line under the prompt box says when a conversation can't start. `used` and `ip` get the card instead. */
export const START_ERRORS: Record<StartErrorKind, string> = {
  used: "That's all I can answer here today.",
  ip: "That's all I can answer here today.",
  busy: 'Lots of people talking today. Try again later?',
  not_configured: "Talking isn't switched on right now.",
  origin: 'Talking only works on this site.',
  network: "Couldn't connect. Try again?",
  mic: 'No microphone access. You can type instead.',
  failed: 'Something went wrong. Try again?',
};

const TURN_FAILED = "That one didn't come through. Ask again?";
const CANT_HEAR = "I can't hear you right now. You can type instead.";
const HEARING = 'Hearing you';
const ARMED = 'Ready when you are.';
/** The browser bar's colour while talking, unless the stage names its own (data-talk-theme). */
const THEME_TALK = '#e8573f';

/** "4:05" */
export function formatTime(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The status line's words for a session status ('' for none). */
export function statusText(status: TalkStatus, mode: TalkMode | null, detail?: string): string {
  if (status === 'listening' && detail === 'hearing') return HEARING;
  const label = STATUS[status];
  // Voice mode without a working microphone is type mode.
  return typeof label === 'string' ? label : label[detail === 'typing' ? 'text' : (mode ?? 'text')];
}

/** The line under the prompt box once a conversation has ended; undefined for the usual hint. */
export function endedText(n: Extract<Notice, { kind: 'ended' }>): string | undefined {
  if (n.reason === 'error') return 'The connection dropped. Try again?';
  return n.msLeft !== undefined && n.msLeft > 0 ? `${formatTime(n.msLeft)} left` : undefined;
}

export class TalkUI implements TalkView {
  private readonly face: HTMLElement;
  private readonly actions: HTMLElement;
  private readonly voiceBtn: HTMLButtonElement;
  private readonly textBtn: HTMLButtonElement;
  /** The chat log (the home page): every caption becomes a message. */
  private readonly log: HTMLElement | null;
  private logAi: HTMLElement | null = null;
  /** The idle prompt box: typing a question there starts type mode with it. */
  private readonly prompt: HTMLFormElement | null;
  private readonly hint: HTMLElement;
  private readonly live: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly status: HTMLElement;
  private readonly time: HTMLElement;
  private readonly bar: HTMLElement;
  private readonly barFill: HTMLElement;
  private readonly capUser: HTMLElement;
  private readonly capAi: HTMLElement;
  private readonly chips: HTMLElement | null;
  private readonly dock: HTMLFormElement;
  private readonly input: HTMLInputElement;
  private readonly muteBtn: HTMLButtonElement;
  /** The sound on a phone, in the corner opposite the menu key (the chat there has no header). */
  private readonly volumeBtn: HTMLButtonElement | null;
  private readonly endBtn: HTMLButtonElement;
  private readonly defaultHint: string;

  private line: VoiceLine | undefined;
  private mode: TalkMode | null = null;
  private phase: Phase = 'idle';
  private hasCaptions = false;
  private lastTimeText = '';
  /** The stage's most recently focused control, to rescue focus when a phase change hides it. */
  private lastFocus: HTMLElement | undefined;
  private themeColors: [HTMLMetaElement, string | null][] | undefined;

  constructor(private readonly root: HTMLElement) {
    const q = <T extends Element>(sel: string) => {
      const el = root.querySelector<T>(sel);
      if (!el) throw new Error(`[talk] missing ${sel}`);
      return el;
    };
    this.face = q('[data-talk-face]');
    this.actions = q('[data-talk-start]');
    this.voiceBtn = q('[data-talk-voice]');
    this.textBtn = q('[data-talk-text]');
    this.hint = q('[data-talk-hint]');
    this.live = q('[data-talk-live]');
    this.canvas = q('[data-talk-line]');
    this.status = q('[data-talk-status]');
    this.time = q('[data-talk-time]');
    this.bar = q('[data-talk-bar]');
    this.barFill = q('[data-talk-bar-fill]');
    this.capUser = q('[data-talk-cap-user]');
    this.capAi = q('[data-talk-cap-ai]');
    this.chips = root.querySelector('[data-talk-chips]');
    this.dock = q('[data-talk-form]');
    this.input = q('[data-talk-input]');
    this.muteBtn = q('[data-talk-mute]');
    this.endBtn = q('[data-talk-end]');
    this.volumeBtn = root.querySelector('[data-talk-volume]');
    this.log = root.querySelector('[data-talk-log]');
    this.prompt = root.querySelector('[data-talk-prompt]');
    this.defaultHint = this.hint.textContent?.trim() ?? '';
  }

  bind(h: ViewHandlers): void {
    this.line = new VoiceLine(this.canvas, { level: () => h.level() });
    this.voiceBtn.addEventListener('click', () => h.start('voice'));
    this.textBtn.addEventListener('click', () => h.start('text'));
    const prepare = () => h.prepare?.();
    this.actions.addEventListener('pointerenter', prepare, { once: true });
    this.actions.addEventListener('focusin', prepare, { once: true });
    this.muteBtn.addEventListener('click', () => h.toggleMute());
    this.volumeBtn?.addEventListener('click', () => h.toggleMute());
    this.endBtn.addEventListener('click', () => h.end());
    // A tap or click off the chat puts it away, as End does, when it is words (a spoken conversation keeps
    // going: there End is the way out). Only a press that began off the chat while it was already up
    // counts, so the press that opened it doesn't also close it.
    let away = false;
    const offChat = (t: EventTarget | null) =>
      t instanceof Element && t.isConnected && !t.closest('.office-chat, [data-talk-volume], .topbar, dialog, [data-menu]');
    document.addEventListener('pointerdown', (e) => (away = this.phase === 'live' && this.mode === 'text' && e.isPrimary && offChat(e.target)), true);
    document.addEventListener('click', (e) => {
      if (!away) return;
      away = false;
      if (this.phase === 'live' && this.mode === 'text' && offChat(e.target)) h.end();
    });
    // Suggested questions, wherever they sit on the stage.
    this.root.addEventListener('click', (e) => {
      const q = (e.target as Element).closest<HTMLElement>('[data-talk-ask]')?.dataset.talkAsk;
      if (!q) return;
      // Each place it's offered shows it's been asked.
      for (const chip of this.root.querySelectorAll<HTMLElement>('[data-talk-ask]')) if (chip.dataset.talkAsk === q) chip.setAttribute('data-asked', '');
      h.ask(q);
    });
    if (this.prompt) {
      const field = this.prompt.querySelector<HTMLTextAreaElement | HTMLInputElement>('[data-talk-prompt-input]');
      const send = () => {
        const text = field?.value.trim();
        if (!field || !text) return;
        field.value = '';
        h.ask(text);
      };
      this.prompt.addEventListener('submit', (e) => {
        e.preventDefault();
        send();
      });
      // Enter sends; Shift+Enter is a new line.
      field?.addEventListener('keydown', (e) => {
        const k = e as KeyboardEvent;
        if (k.key === 'Enter' && !k.shiftKey && !k.isComposing) {
          e.preventDefault();
          send();
        }
      });
    }
    this.dock.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = this.input.value.trim();
      if (!text) return;
      this.input.value = '';
      h.ask(text);
    });
    this.input.addEventListener('input', () => h.typing());
    this.root.addEventListener('focusin', (e) => (this.lastFocus = e.target as HTMLElement));
    this.root.addEventListener('focusout', (e) => {
      const next = e.relatedTarget as Node | null;
      if (next && !this.root.contains(next)) this.lastFocus = undefined;
    });
  }

  setPhase(phase: Phase, mode: TalkMode | null): void {
    const was = this.phase;
    this.phase = phase;
    this.mode = mode;
    const r = this.root.dataset;
    r.phase = phase;
    if (mode) r.mode = mode;
    else delete r.mode;
    delete this.voiceBtn.dataset.armed;

    const talking = phase === 'connecting' || phase === 'live';
    document.documentElement.classList.toggle('talking', talking);
    this.setThemeColor(talking);
    this.actions.hidden = talking;
    this.hint.hidden = talking;
    this.live.hidden = !talking;
    // The field stays up in either mode, beside the suggestions. Live answers off still
    // accepts a typed question (the chat says when it can only answer the ready-made ones).
    this.dock.hidden = !talking;
    if (talking) {
      if (was !== 'connecting' && was !== 'live') {
        this.clearStatus();
        this.line?.setMode('thinking');
      }
      this.line?.start();
    } else {
      this.line?.stop();
      this.setTime(null);
      // Nothing is being said or asked any more.
      this.clearStatus();
      if (phase === 'idle' && was === 'ended') this.setHint(this.defaultHint);
    }
    this.syncChips();

    this.rescueFocus(!talking ? this.restingFocus() : mode === 'text' ? this.input : this.muteBtn);
  }

  /** Where the keyboard goes when a conversation is over: the talk button, or the text field (answers made ahead of time, where there is no mic). */
  private restingFocus(): HTMLElement {
    if (this.curated) return this.promptField() ?? this.input;
    return this.voiceBtn;
  }

  /** The idle prompt's field, the one on the wall. */
  private promptField(): HTMLElement | null {
    return this.prompt?.querySelector<HTMLElement>('[data-talk-prompt-input]') ?? null;
  }

  setStatus(status: TalkStatus, mode: TalkMode | null = this.mode, detail?: string): void {
    // 'ended' and 'error' are explained by a notice from the controller.
    if (status === 'ended' || status === 'error') return;
    this.line?.setMode(LINE[status]);
    this.root.dataset.status = status;
    // A failed turn's notice stays up while it's simply the visitor's move.
    if (status === 'listening' && detail !== 'hearing' && this.status.dataset.tone === 'warn') return;
    this.setStatusText(statusText(status, mode, detail));
  }

  notice(n: Notice): void {
    switch (n.kind) {
      case 'start':
        this.setHint(START_ERRORS[n.error], true);
        if (n.error === 'mic') this.focusSoon(this.textBtn);
        return;
      case 'turn':
        this.setStatusText(n.detail === 'stt' || n.detail === 'mic' ? CANT_HEAR : TURN_FAILED, true);
        return;
      case 'wrap-up':
        // The time left says it; the agent gets its own nudge.
        return;
      case 'ended':
        this.setHint(endedText(n) ?? this.defaultHint, n.reason === 'error');
        return;
    }
  }

  caption(who: 'ai' | 'user', text: string): void {
    this.hasCaptions = true;
    this.logMessage(who, text);
    if (who === 'user') {
      this.capUser.textContent = text;
      this.capAi.classList.add('is-stale');
      // A typed question that is one of the chips (the session says it in the chip's own words).
      for (const chip of this.root.querySelectorAll<HTMLElement>('[data-talk-ask]')) if (chip.dataset.talkAsk === text) chip.setAttribute('data-asked', '');
    } else {
      this.capAi.classList.remove('is-stale');
      this.capAi.textContent = text;
    }
    this.syncChips();
  }

  clearCaptions(): void {
    this.hasCaptions = false;
    this.log?.replaceChildren();
    this.logAi = null;
    this.capUser.textContent = '';
    this.capAi.textContent = '';
    this.capAi.classList.remove('is-stale');
    this.syncChips();
  }

  setTime(msLeft: number | null, fraction = 1): void {
    // How much of the window is left (1 = all of it), for a page that wants to draw it.
    if (msLeft === null) this.root.style.removeProperty('--light');
    else this.root.style.setProperty('--light', Math.min(1, Math.max(0, fraction)).toFixed(4));
    if (msLeft === null) {
      this.time.hidden = true;
      this.bar.hidden = true;
      this.lastTimeText = '';
      this.root.removeAttribute('data-low');
      return;
    }
    this.time.hidden = false;
    this.bar.hidden = false;
    const text = `${formatTime(msLeft)} left`;
    if (text !== this.lastTimeText) {
      this.lastTimeText = text;
      this.time.textContent = text;
    }
    this.barFill.style.transform = `scaleX(${Math.min(1, Math.max(0, fraction)).toFixed(4)})`;
    this.root.toggleAttribute('data-low', msLeft <= 30_000);
  }

  setSpent(spent: boolean): void {
    this.root.toggleAttribute('data-spent', spent);
  }

  focusDesk(): void {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      // Only when it was left nowhere (on the page itself, or on a button of the card that has
      // just closed): never taken from where the visitor put it.
      const nowhere = !active || active === document.body || !active.isConnected || active.getClientRects().length === 0;
      if (nowhere) (this.curated ? (this.promptField() ?? this.input) : this.voiceBtn).focus({ preventScroll: true });
    });
  }

  setMuted(muted: boolean): void {
    this.muteBtn.setAttribute('aria-pressed', String(muted));
    // Says what pressing it does.
    this.muteBtn.textContent = muted ? 'Unmute' : 'Mute';
    this.volumeBtn?.setAttribute('aria-pressed', String(muted));
  }

  faceHost(): HTMLElement {
    return this.face;
  }

  faceShown(): void {
    this.face.querySelector('[data-talk-photo]')?.remove();
  }

  holdFace(hold: boolean): void {
    const style = this.face.style;
    if (hold) {
      const { width, height } = this.face.getBoundingClientRect();
      style.width = `${width}px`;
      style.height = `${height}px`;
    } else {
      style.removeProperty('width');
      style.removeProperty('height');
    }
  }

  focusInput(): void {
    this.focusSoon(this.input);
  }

  /** Only answers made ahead of time (site.yaml → talk.live: false): the questions stay, and there is no mic. */
  private get curated(): boolean {
    return this.root.hasAttribute('data-curated');
  }

  arm(_mode: TalkMode): void {
    if (this.phase !== 'idle' && this.phase !== 'ended') return;
    this.voiceBtn.dataset.armed = '';
    this.setHint(ARMED);
    this.focusSoon(this.voiceBtn);
  }

  /** The visitor's line starts a new exchange; the AI's sentences join its reply as they're spoken. */
  private logMessage(who: 'ai' | 'user', text: string) {
    const log = this.log;
    if (!log || !text) return;
    if (who === 'user') {
      const p = document.createElement('p');
      p.className = 'talk-msg talk-msg-user';
      p.textContent = text;
      log.append(p);
      this.logAi = null;
    } else {
      if (!this.logAi) {
        this.logAi = document.createElement('p');
        this.logAi.className = 'talk-msg talk-msg-ai';
        log.append(this.logAi);
      }
      this.logAi.textContent = this.logAi.textContent ? `${this.logAi.textContent} ${text}` : text;
    }
    log.scrollTop = log.scrollHeight;
  }

  /** Suggestions show in type mode until the first question, and stay beside the field when the answers were made ahead of time. */
  private syncChips() {
    if (this.chips) this.chips.hidden = !(this.mode === 'text' && this.phase !== 'idle' && this.phase !== 'ended' && (this.curated || !this.hasCaptions));
  }

  private setHint(text: string, warn = false) {
    if (this.hint.textContent !== text) this.hint.textContent = text;
    if (warn) this.hint.dataset.tone = 'warn';
    else delete this.hint.dataset.tone;
  }

  private setStatusText(text: string, warn = false) {
    if (this.status.textContent !== text) this.status.textContent = text;
    if (warn) this.status.dataset.tone = 'warn';
    else delete this.status.dataset.tone;
  }

  private clearStatus() {
    delete this.root.dataset.status;
    this.setStatusText('');
  }

  /** The browser bar follows the page into talk mode, and back. */
  private setThemeColor(talking: boolean) {
    if (talking && !this.themeColors) {
      const colour = this.root.dataset.talkTheme || THEME_TALK;
      this.themeColors = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((m) => [m, m.getAttribute('content')]);
      for (const [meta] of this.themeColors) meta.setAttribute('content', colour);
    } else if (!talking && this.themeColors) {
      for (const [meta, content] of this.themeColors) if (content !== null) meta.setAttribute('content', content);
      this.themeColors = undefined;
    }
  }

  /**
   * When the stage's focused control was just hidden by the phase change (the
   * talk button once talking, the dock once it ends), moves focus to
   * `target`, so keyboard users aren't sent back to the top of the page.
   * Never steals focus from outside the stage.
   */
  private rescueFocus(target: HTMLElement) {
    const last = this.lastFocus;
    if (!last) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== last) return; // focus moved on purpose
    const gone = !last.isConnected || !!last.closest('[hidden]') || (last as HTMLButtonElement).disabled;
    if (gone || active !== last) this.focusSoon(target);
  }

  /** Next frame, once the phase change has made `target` visible. */
  private focusSoon(target: HTMLElement) {
    requestAnimationFrame(() => {
      if (target.closest('[hidden]') || (target as HTMLButtonElement).disabled) return;
      target.focus({ preventScroll: true });
    });
  }
}
