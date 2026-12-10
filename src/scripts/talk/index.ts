/**
 * The stage's controller: idle → connecting → live → (idle | ended → idle).
 *
 * It mounts the face once per page (unless the page says it has none), starts
 * a SpeechSession (voice or type mode) when asked, and wires its events to the
 * captions, the lip-sync, the face and the voice line. A visitor has so many
 * prompts a day (the server counts them and says nothing until they are
 * used). When the last one has been answered, or the server turns a start
 * down because none are left, the conversation is over and the outro card
 * (how to reach the real person) opens over the frozen face; from then on a
 * start just shows that card again. A server set up with a short time limit
 * (TALK_SECONDS) gets its countdown too. Everything the controller touches is
 * injected, so the state machine runs in tests without a DOM, audio or network.
 */
import { track } from '../stats';
import { msLeft, TalkStartError, type TalkMode, type TalkWindow } from './api';
import { avatarStateFor, createAvatar, type AvatarView, type CreateAvatarOptions } from './avatar';
import { CuratedSession, questionKey } from './curated';
import type { EndReason, SpeechSession, TalkEvent, TalkStatus } from './events';
import { LipSync } from './lipsync';
import { OutroModal, type OutroVariant } from './modal';
import { LAST_WORD_MS, TextSession } from './text';
import { TalkUI, type Phase, type TalkView } from './ui';
import type { VideoFaceOptions } from './video-face';
import { VoiceSession } from './voice';

export type { Phase } from './ui';

/** What the page tells the stage (data-talk on the root). */
export interface WidgetConfig {
  /**
   * The frame atlas's manifest (public/face/manifest.json); empty for none. Wins over `avatar`.
   * `false`: the page has no face of its own (data-talk='{"face":false}'), so nothing is mounted,
   * not even the photo.
   */
  face?: string | false;
  /** The atlas for the page's evening picture (the stage says which light it shows: data-light="evening"). */
  faceEvening?: string;
  /** The photo the face starts from; with an atlas, its poster. */
  photo?: string;
  /** LAM avatar zip; empty for none. */
  avatar?: string;
  /** The face lies on a picture of him, over his head: no circle, no movement of its own, no photo first (avatar.ts). */
  onPicture?: boolean;
  /** The furthest the gaze goes, in degrees either way. */
  gaze?: { yaw: number; pitch: number };
  /** How far the frames move his shoulders with his head: frame pixels per degree of yaw (right) and pitch (down). */
  drift?: { yaw: number; pitch: number };
  /** The page has a square for a video face (site.yaml → office.face.video): a conversation may ask the server for one. */
  video?: boolean;
  /** Answers made ahead of time have a clip for every sentence: their conversations have the video face, with these loops. */
  answersVideo?: { idle: { day: string; evening: string } };
}

/** What the page's config asks the face to be; null when it asks for no face at all. `evening`: the page shows its evening picture. */
export function avatarOptions(config: WidgetConfig | undefined, evening = false): CreateAvatarOptions | null {
  if (config?.face === false) return null;
  const opts: CreateAvatarOptions = {};
  const atlas = (evening && config?.faceEvening) || config?.face;
  if (atlas) opts.atlasUrl = atlas;
  else if (config?.avatar) opts.assetUrl = config.avatar;
  if (config?.photo) opts.photoUrl = config.photo;
  if (config?.onPicture) opts.onPicture = true;
  if (config?.gaze) opts.gazeLimit = { yaw: config.gaze.yaw, pitch: config.gaze.pitch };
  if (config?.drift) opts.bodyDrift = { yaw: config.drift.yaw, pitch: config.drift.pitch };
  return opts;
}

/** A session plus the optional extras voice.ts / text.ts offer. */
export interface ControlledSession extends SpeechSession {
  readonly window?: TalkWindow;
  userActivity?(): void;
  wrapUp?(): void;
  /** Voice mode: how loud the visitor is right now, 0..1. */
  getInputLevel?(): number;
}

export interface SessionHooks {
  onWindow(win: TalkWindow): void;
  /** Created inside the tap that started the session, when the loader caught it. */
  audioContext?: AudioContext;
  /** The page can show a video face: the light it shows now. */
  light?: () => 'day' | 'evening';
  /** Answers made ahead of time with clips: puts the video face up before the conversation begins; whether it did. */
  beforeLive?: () => Promise<boolean>;
}

/** A start the loader passes on: a tap before the controller loaded, ⌘K's "Talk to me", or /?talk=. */
export interface PendingAction {
  mode: TalkMode;
  question?: string;
  audioContext?: AudioContext;
  /** From the address bar (/?talk=voice|text): no tap came with it. */
  fromUrl?: boolean;
}

/** Where the page remembers that the day's prompts are used, so a later visit goes straight to the card. */
export interface SpentMemory {
  /** Until when they are used (ms, this browser's clock); undefined if they aren't. */
  read(): number | undefined;
  write(until: number | undefined): void;
}

export interface ControllerDeps {
  view: TalkView;
  config?: WidgetConfig;
  /** The page shows its evening picture: the face uses the evening atlas, if the config has one. */
  evening?: boolean;
  createSession(mode: TalkMode, hooks: SessionHooks): ControlledSession;
  createAvatar?(opts: CreateAvatarOptions): Promise<AvatarView>;
  /** Shows the outro; resolves when the visitor closes it. */
  openModal(variant: OutroVariant): Promise<void>;
  lipsync?: LipSync;
  /** Whether audio may start without a tap right now (voice mode asked for by the URL). */
  canAutoplay?(): Promise<boolean>;
  memory?: SpentMemory;
  /**
   * Answers made ahead of time only (site.yaml → talk.live: false): every conversation is a type-mode
   * one that plays the page's answers (curated.ts); there is no voice mode to start.
   */
  curated?: boolean;
  /**
   * Answers made ahead of time with a clip for each sentence (public/talk/answers/clips/): every
   * conversation has the video face, with these listening loops, shown before it begins.
   */
  curatedVideo?: { idle: { day: string; evening: string } };
  /** Answers made ahead of time: how many questions there are (once every one has been asked, the card). */
  curatedQuestions?: number;
  /**
   * Those questions, as the page offers them. A typed question counts toward the card only when it
   * is one of these. Absent (tests): every question counts, as before there was a field.
   */
  knownQuestions?: readonly string[];
  /** Where a video face goes (the stage's `.office-video`), and how it is made; none: never asked for. */
  videoFace?: { host: HTMLElement; create(host: HTMLElement, opts: VideoFaceOptions): Promise<VideoFaceView> };
}

/** What the controller needs of a video face (video-face.ts). */
export interface VideoFaceView {
  start(): Promise<void>;
  play(url: string, atMs: number, seconds: number): void;
  stop(): void;
  setEvening(evening: boolean): void;
  freeze(): void;
  resume(): void;
  dispose(): void;
}

const WRAP_UP_MS = 15_000;
const TICK_MS = 250;
/** A window longer than this is not a time limit (it is the day the prompts are for): no countdown. */
export const CLOCK_MAX_MS = 30 * 60_000;
/** How long the prompts stay used when the server hasn't said: a day. */
const DAY_MS = 24 * 60 * 60_000;

export class TalkController {
  phase: Phase = 'idle';
  mode: TalkMode | null = null;

  private readonly view: TalkView;
  private readonly lipsync: LipSync;
  private session: ControlledSession | undefined;
  private unsubscribe: (() => void) | undefined;
  private window: TalkWindow | undefined;
  /** The whole window's length, for the countdown line. */
  private windowMs = 0;
  /** The window is short enough to be a time limit: the time left is shown. */
  private clock = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private wrapped = false;
  private endingForTime = false;
  private muted = false;
  /** The visitor's prompts for the day are used: nothing more to start. */
  private spent = false;
  /** When the visitor's next window opens (this browser's clock), once the server has said. */
  private retryAt: number | undefined;
  /** The light the page is in: which of the face's atlases is shown. */
  private evening: boolean;
  /** Counts the faces asked for, so that one overtaken by the next is thrown away. */
  private faces = 0;
  private pendingQuestion: string | undefined;
  /** The question asked last (for counting whether its answer was heard). */
  private lastQuestion: string | undefined;
  /** Answers made ahead of time: the questions asked so far on this page. */
  private readonly asked = new Set<string>();
  /** …and the card that says how to reach him has been shown for having asked them all. */
  private allAsked = false;
  private status: TalkStatus = 'idle';
  private face: AvatarView | undefined;
  /** This conversation's video face, when the server gave it one. */
  private videoFace: VideoFaceView | undefined;
  private outroOpen = false;
  /** The page has something open over the face (a toy, the TV, the bookshelf). */
  private paused = false;
  private disposed = false;

  constructor(private readonly deps: ControllerDeps) {
    this.view = deps.view;
    this.lipsync = deps.lipsync ?? new LipSync();
    this.evening = !!deps.evening;
  }

  /** Binds the view and mounts the face; resolves once the face is on the page. */
  async init(): Promise<void> {
    this.view.bind({
      start: (mode) => void this.start(mode),
      ask: (text) => this.ask(text),
      typing: () => this.session?.userActivity?.(),
      toggleMute: () => this.setMuted(!this.muted),
      end: () => void this.end(),
      level: () => this.lineLevel(),
      prepare: () => this.face?.prepareTalk?.(),
    });
    this.view.setPhase('idle', null);
    // Used earlier today, on this browser: the laptop goes straight to the card.
    const until = this.deps.memory?.read();
    if (until !== undefined && until > Date.now()) {
      this.spent = true;
      this.retryAt = until;
      this.view.setSpent(true);
    }
    await this.mountFace().catch((err) => console.warn('[talk] face failed', err));
  }

  /** A start from outside the stage's own buttons. */
  request(p: PendingAction): void {
    if (p.fromUrl && p.mode === 'voice' && !this.deps.curated) {
      // Without a tap, the agent's voice could start silent (Safari): ask for one unless audio is allowed already.
      const can = this.deps.canAutoplay ?? (() => Promise.resolve(false));
      void can().then((ok) => {
        if (this.phase !== 'idle') return;
        if (ok) this.start('voice');
        else this.view.arm('voice');
      });
      return;
    }
    const started = this.start(p.mode, p.question, p.audioContext);
    if (started) return;
    void p.audioContext?.close().catch(() => {});
    // Already talking: "Type a question" goes to the field.
    if (p.mode === 'text' && (this.phase === 'live' || this.phase === 'connecting')) this.view.focusInput();
  }

  /** Starts a session, unless one is running (then a question is just asked). Returns whether it started one. */
  start(mode: TalkMode, question?: string, audioContext?: AudioContext): boolean {
    // Answers made ahead of time: the questions are the way in, whatever was pressed.
    if (this.deps.curated) {
      mode = 'text';
      if (question) this.noteAsked(question);
    }
    if (this.phase === 'live') {
      if (question && this.session) this.say(this.session, question);
      return false;
    }
    if (this.phase === 'connecting') {
      if (question) this.pendingQuestion = question;
      return false;
    }
    if (this.spent) {
      if (this.retryAt === undefined || Date.now() < this.retryAt) {
        void this.showOutro('used');
        return false;
      }
      // A new day (the page was left open): they have prompts again.
      this.setSpent(false);
    }

    this.mode = mode;
    this.pendingQuestion = question;
    this.face?.prepareTalk?.();
    this.wrapped = false;
    this.endingForTime = false;
    this.view.clearCaptions();
    this.setPhase('connecting');
    this.view.setStatus('connecting', mode);
    // Type mode is for typing: the field, whatever started it.
    if (mode === 'text') this.view.focusInput();

    const light = this.deps.videoFace ? (): 'day' | 'evening' => (this.evening ? 'evening' : 'day') : undefined;
    // Answers made ahead of time with clips: the video face is up before anything is said, for the whole conversation.
    const answersVideo = this.deps.curated && this.deps.videoFace ? this.deps.curatedVideo : undefined;
    const beforeLive = answersVideo
      ? async () => {
          try {
            await this.showVideoFace(session, answersVideo);
          } catch (err) {
            console.warn('[talk] video face failed', err);
          }
          return this.session === session && !!this.videoFace;
        }
      : undefined;
    const session = this.deps.createSession(mode, { onWindow: (w) => this.onWindow(session, w), audioContext, light, beforeLive });
    this.session = session;
    this.unsubscribe = session.on((e) => this.onEvent(session, e));
    session.setMuted(this.muted);

    session.start().then(
      () => {
        if (this.session !== session || this.phase !== 'connecting') return;
        this.setPhase('live');
        const q = this.pendingQuestion;
        this.pendingQuestion = undefined;
        if (q) this.say(session, q);
      },
      (err) => {
        if (this.session !== session) return;
        this.failStart(err instanceof TalkStartError ? err : new TalkStartError('failed', undefined, { cause: err }));
      },
    );
    return true;
  }

  /** Asks `q` in the session, and counts it (src/scripts/stats.ts). */
  private say(session: ControlledSession, q: string) {
    this.lastQuestion = q;
    track('question', this.counted());
    session.sendText(q);
  }

  /**
   * Answers made ahead of time: remember a question only when it is one that has an answer.
   * A custom question is still asked (the chat says it can't answer that yet) and doesn't
   * count toward the card that comes once every ready-made question has been asked.
   */
  private noteAsked(text: string): void {
    if (!this.deps.curated) return;
    const q = text.trim();
    if (!q) return;
    const known = this.deps.knownQuestions;
    if (!known?.length) {
      this.asked.add(q);
      return;
    }
    const key = questionKey(q);
    const hit = known.find((item) => questionKey(item) === key);
    if (hit) this.asked.add(hit);
  }

  /** The question as counted: word for word only when it is one of the questions offered (answers made ahead of time); what someone typed stays theirs. */
  private counted(): string | undefined {
    return this.deps.curated ? this.lastQuestion : undefined;
  }

  /** A typed question or a suggestion: asked in the running session, or starts type mode with it. */
  ask(text: string): void {
    const q = text.trim();
    if (!q) return;
    this.noteAsked(q);
    if (this.phase === 'live' && this.session) this.say(this.session, q);
    else this.start(this.phase === 'connecting' ? (this.mode ?? 'text') : 'text', q);
  }

  async end(): Promise<void> {
    const session = this.session;
    if (!session) return;
    // Left while he was answering.
    if (this.status === 'speaking') track('cut', this.counted());
    await session.end();
    // Sessions emit 'ended'; this covers one that was still connecting.
    if (this.session === session) this.finish('user');
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.session?.setMuted(muted);
    this.view.setMuted(muted);
  }

  /** Holds the face still while the page has something open over it, and lets it live again after. */
  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    if (paused) {
      this.face?.freeze();
      this.videoFace?.freeze();
    } else if (!this.outroOpen) {
      this.face?.resume();
      this.videoFace?.resume();
    }
  }

  /**
   * The page has changed its light (the lamp): the face changes to the frames
   * that match. Resolves once they are on the page (at once if the face has
   * only the one set).
   */
  async setEvening(evening: boolean): Promise<void> {
    if (evening === this.evening) return;
    this.evening = evening;
    this.videoFace?.setEvening(evening);
    const config = this.deps.config;
    // One atlas for both lights (or no face at all): nothing to swap.
    if (!config?.face || !config.faceEvening) return;
    this.faces++; // a face still on its way belongs to the other light
    this.face?.dispose();
    this.face = undefined;
    await this.mountFace().catch((err) => console.warn('[talk] face failed', err));
  }

  /** Stops everything (page teardown, tests). */
  dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.unsubscribe?.();
    void this.session?.end();
    this.session = undefined;
    this.face?.dispose();
    this.face = undefined;
    this.dropVideoFace();
  }

  // ── Session events ─────────────────────────────────────────────────────────

  private onEvent(session: ControlledSession, e: TalkEvent) {
    if (session !== this.session) return;
    switch (e.type) {
      case 'status':
        // An answer heard to its last word.
        if (e.status === 'listening' && this.status === 'speaking') track('heard', this.counted());
        this.status = e.status;
        this.face?.setState(avatarStateFor(e.status));
        if (e.status === 'error' && this.phase === 'live') this.view.notice({ kind: 'turn', detail: e.detail });
        else this.view.setStatus(e.status, this.mode, e.detail);
        if (e.status === 'listening') this.afterAnswer(session);
        break;
      case 'caption':
        this.view.caption(e.who, e.text);
        break;
      case 'alignment':
        this.lipsync.onAlignment(e.chars, e.startsMs, e.durationsMs, e.atMs);
        break;
      case 'clip':
        this.videoFace?.play(e.url, e.atMs, e.seconds);
        break;
      case 'interrupted':
        this.lipsync.clear();
        this.videoFace?.stop();
        break;
      case 'ended':
        this.finish(this.endingForTime ? 'time' : e.reason);
        break;
    }
  }

  private onWindow(session: ControlledSession, win: TalkWindow) {
    if (session !== this.session) return;
    this.window = win;
    if (win.nextWindowAt !== undefined) this.retryAt = win.nextWindowAt - win.offsetMs;
    const length = win.windowStart !== undefined ? win.deadline - win.windowStart : 0;
    // The server says when the window opened; an older one doesn't, and then the most left so far is all of it.
    this.windowMs = length > 0 ? length : Math.max(this.windowMs, msLeft(win), 1);
    this.clock = this.windowMs <= CLOCK_MAX_MS;
    this.startTimer();
    if (win.video) void this.showVideoFace(session, win.video);
  }

  /**
   * The server gave this conversation a video face: it takes over from the frame atlas until the
   * conversation ends (never in the middle of one). Without it, nothing changes.
   */
  private async showVideoFace(session: ControlledSession, video: NonNullable<TalkWindow['video']>) {
    const vf = this.deps.videoFace;
    if (!vf) return;
    const face = await vf.create(vf.host, { idle: video.idle, evening: this.evening, reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches });
    if (this.session !== session || this.disposed) return face.dispose();
    this.videoFace = face;
    if (this.paused || this.outroOpen) face.freeze();
    await face.start();
    if (this.videoFace === face) vf.host.closest<HTMLElement>('[data-stage]')?.setAttribute('data-face-video', '');
  }

  private dropVideoFace() {
    const face = this.videoFace;
    if (!face) return;
    this.videoFace = undefined;
    this.deps.videoFace?.host.closest<HTMLElement>('[data-stage]')?.removeAttribute('data-face-video');
    face.dispose();
  }

  private failStart(err: TalkStartError) {
    this.detach();
    this.status = 'idle';
    this.face?.setState('Idle');
    // Their prompts are used (or their network's are): the card says how to reach the real person.
    if (err.kind === 'used' || err.kind === 'ip') {
      this.retryAt = err.retryAt ?? this.retryAt;
      this.conclude('used');
      return;
    }
    this.setPhase('idle');
    this.view.notice({ kind: 'start', error: err.kind });
    if (err.kind !== 'mic') console.warn('[talk] could not start', err.kind, err.cause ?? '');
  }

  private finish(reason: EndReason) {
    if (!this.session) return;
    // No window yet (ended while connecting): nothing was used.
    const left = this.window ? msLeft(this.window) : undefined;
    this.detach();
    // The conversation is over: the frame atlas is his face again (it never changes within one).
    this.dropVideoFace();
    this.lipsync.clear();
    this.status = 'idle';
    this.face?.setState('Idle');

    // The last prompt was answered (`spent`), the server turned one down (`remote`), or a time limit ran out.
    if (reason === 'spent' || reason === 'remote') return this.conclude('used');
    if (reason === 'time' || (left !== undefined && left <= 0)) return this.conclude('time');
    this.setPhase('idle');
    this.view.notice({ kind: 'ended', reason, msLeft: this.clock ? left : undefined });
  }

  /**
   * Nothing more to ask today: the card, over the dimmed photograph. When the
   * visitor closes it the desk is as it was (the toys still work), except that
   * the laptop now brings the card up again.
   */
  private conclude(variant: OutroVariant) {
    this.setSpent(true);
    // Before leaving talk mode: the card holds the face at the size it has now.
    const closed = this.showOutro(variant);
    this.setPhase('ended');
    void closed.then(() => {
      if (this.disposed || this.phase !== 'ended') return;
      this.setPhase('idle');
      // What had focus is gone with the chat: back to the prompt box's mic.
      this.view.focusDesk();
    });
  }

  private setSpent(spent: boolean) {
    this.spent = spent;
    if (!spent) this.retryAt = undefined;
    this.view.setSpent(spent);
    this.deps.memory?.write(spent ? (this.retryAt ?? Date.now() + DAY_MS) : undefined);
  }

  /** Forgets the current session (it has ended or never started). */
  private detach() {
    this.stopTimer();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.session = undefined;
    this.pendingQuestion = undefined;
  }

  // ── Clock ──────────────────────────────────────────────────────────────────

  private startTimer() {
    this.stopTimer();
    this.tick();
    if (this.window && this.session) this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  private stopTimer() {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick() {
    const win = this.window;
    const session = this.session;
    if (!win || !session) return;
    const left = Math.max(0, msLeft(win));
    // A day-long window is no countdown: the prompts are what run out.
    if (this.clock) this.view.setTime(left, left / this.windowMs);
    if (left <= WRAP_UP_MS && !this.wrapped && left > 0) {
      this.wrapped = true;
      this.view.notice({ kind: 'wrap-up' });
      session.wrapUp?.();
    }
    if (left <= 0) this.timeUp(session);
  }

  private timeUp(session: ControlledSession) {
    this.stopTimer();
    this.endingForTime = true;
    void session.end().finally(() => {
      if (this.session === session) this.finish('time');
    });
  }

  // ── Face and outro ─────────────────────────────────────────────────────────

  /** The one face for the page: the photo at once, the atlas or the LAM head later (avatar.ts). None if the page has none. */
  private async mountFace() {
    const opts = avatarOptions(this.deps.config, this.evening);
    if (!opts) return;
    const asked = ++this.faces;
    const make = this.deps.createAvatar ?? createAvatar;
    const face = await make(opts);
    // Torn down meanwhile, or the light changed again: this one is not wanted.
    if (this.disposed || asked !== this.faces) return face.dispose();
    face.setDrivers({
      weights: () => this.lipsync.frame(performance.now(), this.level()),
      visemes: () => this.lipsync.visemes(performance.now(), this.level()),
      level: () => this.level(),
    });
    face.setState(avatarStateFor(this.status));
    if (this.outroOpen || this.paused) face.freeze();
    // A start that came before the face did.
    if (this.phase !== 'idle') face.prepareTalk?.();
    this.face = face;
    await face.mount(this.view.faceHost());
    this.view.faceShown();
  }

  private level(): number {
    return this.session?.getLevel() ?? 0;
  }

  /** The voice line follows the AI's voice, and the visitor's while it's listening to them. */
  private lineLevel(): number {
    const session = this.session;
    if (!session) return 0;
    return this.status === 'listening' ? (session.getInputLevel?.() ?? 0) : session.getLevel();
  }

  /**
   * Answers made ahead of time: once the last question there is has been answered and heard, a beat
   * later the conversation ends and the card says how to reach him (once a page).
   */
  private afterAnswer(session: ControlledSession) {
    const all = this.deps.curatedQuestions;
    if (!this.deps.curated || !all || this.allAsked || this.asked.size < all) return;
    this.allAsked = true;
    setTimeout(() => {
      if (this.session !== session || this.phase !== 'live' || this.status !== 'listening') {
        // Something else was asked meanwhile: the card waits for that answer.
        if (this.session === session && this.phase === 'live') this.allAsked = false;
        return;
      }
      void this.end().then(() => this.showOutro('asked'));
    }, LAST_WORD_MS);
  }

  /**
   * Freezes the face under the outro card and lets it live again once the
   * card closes. Call it before leaving talk mode: the face keeps its size
   * meanwhile, because resizing a stopped canvas would blank it.
   */
  private async showOutro(variant: OutroVariant) {
    if (this.outroOpen) return;
    this.outroOpen = true;
    // A page without a face has nothing to hold still.
    const faceless = avatarOptions(this.deps.config) === null;
    if (!faceless) this.view.holdFace(true);
    this.face?.freeze();
    this.videoFace?.freeze();
    try {
      await this.deps.openModal(variant);
    } finally {
      this.outroOpen = false;
    }
    if (this.disposed) return;
    if (!faceless) this.view.holdFace(false);
    if (!this.paused) this.face?.resume();
  }

  private setPhase(phase: Phase) {
    this.phase = phase;
    this.view.setPhase(phase, this.mode);
  }
}

// ── Page wiring ──────────────────────────────────────────────────────────────

function readConfig(root: HTMLElement): WidgetConfig {
  try {
    return JSON.parse(root.dataset.talk || '{}') as WidgetConfig;
  } catch {
    return {};
  }
}

/**
 * Whether audio may start without a tap right now. After a same-site link
 * click Chrome usually allows it; Safari doesn't. Asks the browser when it can
 * say (Firefox), else tries a silent AudioContext.
 */
export async function canAutoplay(): Promise<boolean> {
  const policy = (navigator as Navigator & { getAutoplayPolicy?(type: 'audiocontext'): string }).getAutoplayPolicy?.('audiocontext');
  if (policy) return policy === 'allowed';
  let ctx: AudioContext;
  try {
    ctx = new AudioContext();
  } catch {
    return false;
  }
  try {
    if (ctx.state === 'running') return true;
    // A refused resume() never settles, so give it a moment.
    const resumed = ctx.resume().then(
      () => ctx.state === 'running',
      () => false,
    );
    return await Promise.race([resumed, new Promise<boolean>((r) => setTimeout(() => r(false), 300))]);
  } finally {
    void ctx.close().catch(() => {});
  }
}

/** After the outro: the talk button, which (spent) shows the card again; with answers made ahead of time, the text field. */
function returnFocus(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>(root.hasAttribute('data-curated') ? '[data-talk-prompt-input]' : '[data-talk-voice]');
}

const SPENT_KEY = 'talk:spent';

/** The browser's own storage; a private window or blocked storage simply forgets. */
const browserMemory: SpentMemory = {
  read() {
    try {
      const until = Number(localStorage.getItem(SPENT_KEY));
      return Number.isFinite(until) && until > 0 ? until : undefined;
    } catch {
      return undefined;
    }
  },
  write(until) {
    try {
      if (until === undefined) localStorage.removeItem(SPENT_KEY);
      else localStorage.setItem(SPENT_KEY, String(Math.round(until)));
    } catch {
      // nothing to remember it in
    }
  },
};

let booted: TalkController | undefined;
let faceOnly = false;

/**
 * Called by the home page's loader (Office.astro) after first paint, and again
 * (harmlessly) with each start it passes on.
 */
export function boot(root: HTMLElement, pending?: PendingAction): TalkController | undefined {
  if (!booted && !faceOnly) {
    // Talking switched off in site.yaml: just the face.
    if (!root.querySelector('[data-talk-voice]')) {
      faceOnly = true;
      void mountFace(root);
    } else {
      booted = create(root);
    }
  }
  if (pending) {
    if (booted) booted.request(pending);
    else void pending.audioContext?.close().catch(() => {});
  }
  return booted;
}

/** Whether the stage shows its evening picture (the office sets data-light once, at load). */
const showsEvening = (root: HTMLElement) => root.dataset.light === 'evening';

async function mountFace(root: HTMLElement) {
  const host = root.querySelector<HTMLElement>('[data-talk-face]');
  const opts = avatarOptions(readConfig(root), showsEvening(root));
  if (!host || !opts) return;
  const face = await createAvatar(opts);
  await face.mount(host);
  host.querySelector('[data-talk-photo]')?.remove();
}

/** The page's answers made ahead of time (question → file), when live answers are off. */
function readAnswers(root: HTMLElement): Record<string, string> | undefined {
  if (!root.hasAttribute('data-curated')) return undefined;
  try {
    return JSON.parse(root.querySelector('[data-talk-answers]')?.textContent || '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

/** Whether this browser can play the video face's clips (H.264 in MP4), muted and inline. (video-face.ts loads only when one is given.) */
function canShowVideoFace(): boolean {
  const probe = document.createElement('video');
  return probe.canPlayType('video/mp4; codecs="avc1.4D401F"') !== '' || probe.canPlayType('video/mp4') !== '';
}

function create(root: HTMLElement): TalkController {
  const view = new TalkUI(root);
  const answers = readAnswers(root);
  const dialog = document.querySelector<HTMLDialogElement>('[data-talk-modal]');
  const modal = dialog ? new OutroModal(dialog) : undefined;
  const config = readConfig(root);
  const videoHost = config.video ? root.querySelector<HTMLElement>('[data-talk-video]') : null;
  const controller = new TalkController({
    view,
    config,
    evening: showsEvening(root),
    createSession: (mode, hooks) =>
      answers
        ? new CuratedSession(answers, { audioContext: hooks.audioContext, light: hooks.light, beforeLive: hooks.beforeLive })
        : mode === 'voice'
          ? new VoiceSession({ onWindow: hooks.onWindow, audioContext: hooks.audioContext, light: hooks.light })
          : new TextSession({ onWindow: hooks.onWindow, audioContext: hooks.audioContext, light: hooks.light }),
    curated: !!answers,
    curatedVideo: answers ? config.answersVideo : undefined,
    curatedQuestions: answers ? Object.keys(answers).length : undefined,
    knownQuestions: answers ? Object.keys(answers) : undefined,
    // A video face only where the page has its square and the browser can play the clips (H.264 MP4).
    videoFace:
      videoHost && canShowVideoFace()
        ? { host: videoHost, create: async (host, opts) => new (await import('./video-face')).VideoFace(host, opts) }
        : undefined,
    openModal: (variant) => modal?.open(variant, () => returnFocus(root)) ?? Promise.resolve(),
    canAutoplay,
    memory: browserMemory,
  });
  void controller.init();
  // The lamp changed the light (src/scripts/office/index.ts): his face changes with it.
  root.addEventListener('office:light', (e) => {
    const { evening, done } = (e as CustomEvent<{ evening: boolean; done(): void }>).detail;
    void controller.setEvening(evening).then(done, done);
  });
  // While the page has something open over him (data-open on the stage), the face holds still.
  const pause = () => controller.setPaused(root.hasAttribute('data-open'));
  new MutationObserver(pause).observe(root, { attributes: true, attributeFilter: ['data-open'] });
  pause();
  return controller;
}
