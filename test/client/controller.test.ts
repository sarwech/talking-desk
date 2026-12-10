import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TalkStartError, type TalkMode, type TalkWindow } from '../../src/scripts/talk/api';
import type { AvatarDrivers, AvatarState, AvatarView, CreateAvatarOptions } from '../../src/scripts/talk/avatar';
import { createEmitter, type TalkEvent } from '../../src/scripts/talk/events';
import { avatarOptions, TalkController, type ControlledSession, type SessionHooks } from '../../src/scripts/talk/index';
import { LipSync } from '../../src/scripts/talk/lipsync';
import type { Notice, Phase, TalkView, ViewHandlers } from '../../src/scripts/talk/ui';

const T0 = Date.UTC(2026, 10, 8, 12, 0, 0);

class FakeView implements TalkView {
  handlers!: ViewHandlers;
  phases: [Phase, TalkMode | null][] = [];
  statuses: string[] = [];
  /** The detail that came with each status ('hearing', 'typing'). */
  details: (string | undefined)[] = [];
  notices: Notice[] = [];
  captions: [string, string][] = [];
  times: [number | null, number | undefined][] = [];
  muted = false;
  host = {} as HTMLElement;
  faceShown_ = 0;
  inputFocus = 0;
  armed: TalkMode[] = [];
  spent: boolean[] = [];

  bind(h: ViewHandlers) {
    this.handlers = h;
  }
  setPhase(phase: Phase, mode: TalkMode | null) {
    this.phases.push([phase, mode]);
  }
  setStatus(status: string, _mode?: TalkMode | null, detail?: string) {
    this.statuses.push(status);
    this.details.push(detail);
  }
  notice(n: Notice) {
    this.notices.push(n);
  }
  caption(who: 'ai' | 'user', text: string) {
    this.captions.push([who, text]);
  }
  clearCaptions() {
    this.captions = [];
  }
  setTime(ms: number | null, fraction?: number) {
    this.times.push([ms, fraction]);
  }
  setMuted(m: boolean) {
    this.muted = m;
  }
  setSpent(spent: boolean) {
    this.spent.push(spent);
  }
  deskFocus = 0;
  focusDesk() {
    this.deskFocus++;
  }
  faceHost() {
    return this.host;
  }
  faceShown() {
    this.faceShown_++;
  }
  /** [held, phase at the time] */
  holds: [boolean, Phase | undefined][] = [];
  holdFace(hold: boolean) {
    this.holds.push([hold, this.phase]);
  }
  focusInput() {
    this.inputFocus++;
  }
  arm(mode: TalkMode) {
    this.armed.push(mode);
  }
  get phase() {
    return this.phases.at(-1)?.[0];
  }
  get lastNotice() {
    return this.notices.at(-1);
  }
}

class FakeAvatar implements AvatarView {
  readonly kind = 'photo' as const;
  readonly ready = Promise.resolve('photo' as const);
  states: AvatarState[] = [];
  drivers: AvatarDrivers | undefined;
  frozen = false;
  disposed = false;
  mounted = false;
  host: unknown;
  constructor(readonly opts: CreateAvatarOptions) {}
  async mount(host: HTMLElement) {
    this.host = host;
    this.mounted = true;
  }
  setState(s: AvatarState) {
    this.states.push(s);
  }
  setDrivers(d: AvatarDrivers) {
    this.drivers = d;
  }
  setPointer() {}
  clearPointer() {}
  freeze() {
    this.frozen = true;
  }
  resume() {
    this.frozen = false;
  }
  dispose() {
    this.disposed = true;
  }
}

/** A session whose start() the test resolves, granting a window that ends `secondsLeft` from now. */
class FakeSession implements ControlledSession {
  window: TalkWindow | undefined;
  readonly emitter = createEmitter<TalkEvent>();
  sent: string[] = [];
  muted: boolean | undefined;
  ended = false;
  wrapUps = 0;
  activity = 0;
  level = 0;
  /** The visitor's loudness (voice mode). */
  inputLevel = 0;
  private resolveStart!: () => void;
  private rejectStart!: (e: unknown) => void;
  readonly started: Promise<void>;

  constructor(
    readonly mode: TalkMode,
    readonly hooks: SessionHooks,
  ) {
    this.started = new Promise((res, rej) => {
      this.resolveStart = res;
      this.rejectStart = rej;
    });
  }
  on(l: (e: TalkEvent) => void) {
    return this.emitter.on(l);
  }
  start() {
    this.emit({ type: 'status', status: 'connecting' });
    return this.started;
  }
  /**
   * The server grants a window; `skewMs` makes the server clock differ from
   * ours, `windowSeconds` is the whole window's length (unknown when omitted).
   */
  grant(secondsLeft: number, skewMs = 0, windowSeconds?: number, nextWindowAt?: number) {
    const serverNow = Date.now() + skewMs;
    const deadline = serverNow + secondsLeft * 1000;
    this.window = { mode: this.mode, deadline, serverNow, offsetMs: skewMs };
    if (windowSeconds !== undefined) this.window.windowStart = deadline - windowSeconds * 1000;
    if (nextWindowAt !== undefined) this.window.nextWindowAt = nextWindowAt;
    this.hooks.onWindow(this.window);
    this.emit({ type: 'status', status: 'listening' });
    this.resolveStart();
  }
  refuse(err: unknown) {
    this.rejectStart(err);
  }
  async end() {
    if (this.ended) return;
    this.ended = true;
    this.emit({ type: 'status', status: 'ended' });
    this.emit({ type: 'ended', reason: 'user' });
  }
  sendText(t: string) {
    this.sent.push(t);
  }
  getLevel() {
    return this.level;
  }
  getInputLevel() {
    return this.inputLevel;
  }
  setMuted(m: boolean) {
    this.muted = m;
  }
  userActivity() {
    this.activity++;
  }
  wrapUp() {
    this.wrapUps++;
  }
  emit(e: TalkEvent) {
    this.emitter.emit(e);
  }
}

function setup(opts: { avatar?: string; face?: false; autoplay?: boolean; spentUntil?: number; curated?: boolean; questions?: number; known?: string[] } = {}) {
  const view = new FakeView();
  const sessions: FakeSession[] = [];
  const avatars: FakeAvatar[] = [];
  const modals: { variant: string; close: () => void }[] = [];
  /** What the browser remembers between visits: until when the prompts are used. */
  const memory = {
    until: opts.spentUntil as number | undefined,
    read: () => memory.until,
    write: (until: number | undefined) => void (memory.until = until),
  };
  const lipsync = new LipSync();
  const onAlignment = vi.spyOn(lipsync, 'onAlignment');
  const clear = vi.spyOn(lipsync, 'clear');
  const controller = new TalkController({
    view,
    config: opts.face === false ? { face: false } : { avatar: opts.avatar ?? '' },
    lipsync,
    createSession: (mode, hooks) => {
      const s = new FakeSession(mode, hooks);
      sessions.push(s);
      return s;
    },
    createAvatar: async (o) => {
      const a = new FakeAvatar(o);
      avatars.push(a);
      return a;
    },
    openModal: (variant) =>
      new Promise<void>((resolve) => {
        modals.push({ variant, close: resolve });
      }),
    canAutoplay: async () => opts.autoplay ?? false,
    memory,
    curated: opts.curated,
    curatedQuestions: opts.questions,
    knownQuestions: opts.known,
  });
  return { controller, view, sessions, avatars, modals, memory, onAlignment, clear };
}

/** Lets queued promise callbacks run. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('TalkController', () => {
  it('boots idle with the face mounted in the stage', async () => {
    const { controller, view, avatars } = setup();
    await controller.init();
    expect(view.phase).toBe('idle');
    expect(avatars).toHaveLength(1);
    expect(avatars[0].opts).toEqual({});
    expect(avatars[0].mounted).toBe(true);
    expect(avatars[0].host).toBe(view.host);
    expect(view.faceShown_).toBe(1);
    expect(avatars[0].states.at(-1)).toBe('Idle');
  });

  it('asks for the LAM head when one is configured, once per page', async () => {
    const { controller, view, sessions, avatars } = setup({ avatar: '/avatar/me.zip' });
    await controller.init();
    expect(avatars.map((a) => a.opts)).toEqual([{ assetUrl: '/avatar/me.zip' }]);
    view.handlers.start('voice');
    sessions[0].refuse(new TalkStartError('busy'));
    await flush();
    view.handlers.start('text');
    sessions[1].grant(60);
    await flush();
    expect(avatars).toHaveLength(1);
  });

  it('goes idle → connecting → live, then times out into the outro', async () => {
    const { controller, view, sessions, avatars, modals } = setup();
    await controller.init();

    view.handlers.start('text');
    expect(view.phase).toBe('connecting');
    expect(sessions).toHaveLength(1);
    expect(sessions[0].mode).toBe('text');

    sessions[0].grant(60, 0, 300);
    await flush();
    expect(view.phase).toBe('live');
    expect(view.times.at(-1)).toEqual([60_000, 60_000 / 300_000]);

    // Counts down against the deadline.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(view.times.at(-1)![0]).toBe(50_000);

    // Wrapping up at 15 s.
    await vi.advanceTimersByTimeAsync(35_000);
    expect(sessions[0].wrapUps).toBe(1);
    expect(view.notices).toContainEqual({ kind: 'wrap-up' });

    // Deadline: the session is ended and the outro opens over a frozen avatar.
    await vi.advanceTimersByTimeAsync(15_000);
    await flush();
    expect(sessions[0].ended).toBe(true);
    expect(view.phase).toBe('ended');
    expect(view.spent).toEqual([true]);
    expect(modals.map((m) => m.variant)).toEqual(['time']);
    expect(avatars[0].frozen).toBe(true);
    expect(avatars[0].states.at(-1)).toBe('Idle');

    // Its size was held from before talk mode ended (a frozen canvas mustn't be resized).
    expect(view.holds).toEqual([[true, 'live']]);

    // Back: the same face lives on (a page gets one LAM head).
    modals[0].close();
    await flush();
    expect(view.holds.at(-1)).toEqual([false, 'ended']);
    expect(avatars[0].frozen).toBe(false);
    expect(avatars[0].disposed).toBe(false);
    expect(avatars).toHaveLength(1);
    // The desk is as it was: the toys still work.
    expect(view.phase).toBe('idle');

    // Nothing more to start: another tap shows the outro again without a new session.
    view.handlers.start('voice');
    await flush();
    expect(sessions).toHaveLength(1);
    expect(modals.map((m) => m.variant)).toEqual(['time', 'used']);
  });

  it.each(['used', 'ip'] as const)('opens the card straight away when the server says "%s": the prompts were used already', async (kind) => {
    const { controller, view, sessions, modals, memory } = setup();
    await controller.init();
    view.handlers.start('voice');
    sessions[0].refuse(new TalkStartError(kind, T0 + 3_600_000));
    await flush();
    expect(view.phase).toBe('ended');
    // The card says it all: no line under the prompt box.
    expect(view.notices).toEqual([]);
    expect(view.spent).toEqual([true]);
    expect(modals.map((m) => m.variant)).toEqual(['used']);
    // Remembered until the server's next window.
    expect(memory.until).toBe(T0 + 3_600_000);
    modals[0].close();
    await flush();
    expect(view.phase).toBe('idle');
  });

  it('the last prompt answered: the card, then the desk again, where the laptop brings the card back', async () => {
    const { controller, view, sessions, avatars, modals, memory } = setup();
    await controller.init();
    view.handlers.ask('What are you building at the moment?');
    // A day-long window: the server's clock runs 5 s ahead, and the next window opens a day after this one.
    sessions[0].grant(86_400 - 600, 5_000, 86_400, T0 + 5_000 - 600_000 + 86_400_000);
    await flush();
    expect(view.phase).toBe('live');
    // The prompts are what run out, so nothing counts down.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.times).toEqual([]);

    // The session has played the answer to the last prompt.
    sessions[0].emit({ type: 'ended', reason: 'spent' });
    await flush();
    expect(view.phase).toBe('ended');
    expect(view.notices).toEqual([]);
    expect(view.spent).toEqual([true]);
    expect(modals.map((m) => m.variant)).toEqual(['used']);
    expect(avatars[0].frozen).toBe(true);
    expect(view.holds).toEqual([[true, 'live']]);
    // Remembered on this browser's clock, until the next window opens.
    expect(memory.until).toBe(T0 - 600_000 + 86_400_000);

    modals[0].close();
    await flush();
    expect(view.phase).toBe('idle');
    expect(avatars[0].frozen).toBe(false);
    // Focus was in the chat, which is gone: it is put back on the desk.
    expect(view.deskFocus).toBe(1);

    // Asking again (the laptop, a suggestion, the quick menu) shows the card, and starts nothing.
    view.handlers.ask('One more?');
    view.handlers.start('voice');
    controller.request({ mode: 'text' });
    await flush();
    expect(sessions).toHaveLength(1);
    expect(modals.map((m) => m.variant)).toEqual(['used', 'used']);
  });

  it('a later visit the same day goes straight to the card', async () => {
    const { controller, view, sessions, modals } = setup({ spentUntil: T0 + 5 * 3_600_000 });
    await controller.init();
    expect(view.spent).toEqual([true]);
    expect(view.phase).toBe('idle');
    view.handlers.start('text');
    await flush();
    expect(sessions).toHaveLength(0);
    expect(modals.map((m) => m.variant)).toEqual(['used']);
  });

  it('the next day there are prompts again: what was remembered has lapsed', async () => {
    const lapsed = setup({ spentUntil: T0 - 60_000 });
    await lapsed.controller.init();
    expect(lapsed.view.spent).toEqual([]);
    lapsed.view.handlers.start('text');
    expect(lapsed.sessions).toHaveLength(1);

    // And on a page left open overnight.
    const open = setup();
    await open.controller.init();
    open.view.handlers.start('text');
    open.sessions[0].refuse(new TalkStartError('used', T0 + 3_600_000));
    await flush();
    open.modals[0].close();
    await flush();
    await vi.advanceTimersByTimeAsync(3_600_000 + 1_000);
    open.view.handlers.start('text');
    expect(open.sessions).toHaveLength(2);
    expect(open.view.spent).toEqual([true, false]);
    expect(open.memory.until).toBeUndefined();
    expect(open.modals).toHaveLength(1);
  });

  it.each(['busy', 'not_configured', 'network', 'failed'] as const)('explains a %s refusal and stays startable', async (kind) => {
    const { controller, view, sessions, modals } = setup();
    await controller.init();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    view.handlers.start('voice');
    sessions[0].refuse(new TalkStartError(kind));
    await flush();
    expect(view.phase).toBe('idle');
    expect(view.lastNotice).toMatchObject({ kind: 'start', error: kind });
    expect(modals).toHaveLength(0);
    view.handlers.start('text');
    expect(sessions).toHaveLength(2);
  });

  it('a denied microphone offers type mode without the outro', async () => {
    const { controller, view, sessions, modals } = setup();
    await controller.init();
    view.handlers.start('voice');
    sessions[0].refuse(new TalkStartError('mic'));
    await flush();
    expect(view.phase).toBe('idle');
    expect(view.lastNotice).toEqual({ kind: 'start', error: 'mic', retryAt: undefined });
    expect(modals).toHaveLength(0);
  });

  it('wires session events to the captions, the lip-sync and the avatar', async () => {
    const { controller, view, sessions, avatars, onAlignment, clear } = setup();
    await controller.init();
    view.handlers.start('voice');
    const s = sessions[0];
    s.grant(120);
    await flush();

    s.emit({ type: 'status', status: 'speaking' });
    expect(avatars[0].states.at(-1)).toBe('Responding');
    expect(view.statuses.at(-1)).toBe('speaking');
    s.emit({ type: 'caption', who: 'ai', text: 'Hi there.' });
    expect(view.captions).toContainEqual(['ai', 'Hi there.']);
    s.emit({ type: 'alignment', chars: ['H', 'i'], startsMs: [0, 50], durationsMs: [50, 50], atMs: 123 });
    expect(onAlignment).toHaveBeenCalledWith(['H', 'i'], [0, 50], [50, 50], 123);
    s.emit({ type: 'interrupted' });
    expect(clear).toHaveBeenCalled();
    s.emit({ type: 'status', status: 'listening' });
    expect(avatars[0].states.at(-1)).toBe('Listening');

    // The avatar's drivers read the live session's level.
    s.level = 0.4;
    expect(avatars[0].drivers!.level()).toBe(0.4);
    expect(Object.keys(avatars[0].drivers!.weights())).toContain('jawOpen');

    // A failed turn is a notice, not the end.
    s.emit({ type: 'status', status: 'error', detail: 'network' });
    expect(view.lastNotice).toEqual({ kind: 'turn', detail: 'network' });
    expect(view.phase).toBe('live');
  });

  it('voice mode: shows the visitor being heard, and their voice on the line, never on the face', async () => {
    const { controller, view, sessions, avatars } = setup();
    await controller.init();
    view.handlers.start('voice');
    const s = sessions[0];
    s.grant(120);
    await flush();

    // The AI speaking: the line and the face follow its voice.
    s.emit({ type: 'status', status: 'speaking' });
    s.level = 0.5;
    s.inputLevel = 0.9;
    expect(view.handlers.level()).toBe(0.5);

    // The visitor's turn: the line follows the microphone; the face's mouth stays shut.
    s.level = 0;
    s.emit({ type: 'status', status: 'listening', detail: 'hearing' });
    expect(view.statuses.at(-1)).toBe('listening');
    expect(view.details.at(-1)).toBe('hearing');
    expect(view.handlers.level()).toBe(0.9);
    expect(avatars[0].drivers!.level()).toBe(0);
    expect(avatars[0].states.at(-1)).toBe('Listening');

    // The server can't transcribe: a notice that typing still works.
    s.emit({ type: 'status', status: 'error', detail: 'stt' });
    expect(view.lastNotice).toEqual({ kind: 'turn', detail: 'stt' });
    s.emit({ type: 'status', status: 'listening', detail: 'typing' });
    expect(view.details.at(-1)).toBe('typing');
    expect(view.phase).toBe('live');
  });

  it('asks questions in the live session, or starts type mode with them', async () => {
    const { controller, view, sessions } = setup();
    await controller.init();

    // A chip while idle starts type mode; the question goes out once connected.
    view.handlers.ask('What are you working on right now?');
    expect(sessions[0].mode).toBe('text');
    expect(sessions[0].sent).toEqual([]);
    view.handlers.ask('And before that?'); // while connecting: replaces the queued one
    sessions[0].grant(100);
    await flush();
    expect(sessions[0].sent).toEqual(['And before that?']);

    view.handlers.ask('  How could we work together?  ');
    expect(sessions[0].sent.at(-1)).toBe('How could we work together?');
    view.handlers.typing();
    expect(sessions[0].activity).toBe(1);
  });

  it('answers made ahead of time: every start is a type-mode one, whatever was pressed', async () => {
    const { controller, view, sessions } = setup({ curated: true });
    await controller.init();
    // The mic, the quick menu's "Talk to me", /?talk=voice: all open the questions.
    view.handlers.start('voice');
    expect(sessions[0].mode).toBe('text');
    sessions[0].grant(100);
    await flush();
    expect(controller.phase).toBe('live');
    view.handlers.ask('What are you building at the moment?');
    expect(sessions[0].sent).toEqual(['What are you building at the moment?']);
    await controller.end();
    controller.request({ mode: 'voice', fromUrl: true });
    expect(sessions[1].mode).toBe('text');
    expect(view.armed).toEqual([]);
  });

  it('answers made ahead of time with clips: the video face is up before the conversation begins, and goes when it ends', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    try {
      const view = new FakeView();
      const sessions: FakeSession[] = [];
      const attrs = new Set<string>();
      const stage = { setAttribute: (a: string) => attrs.add(a), removeAttribute: (a: string) => attrs.delete(a) };
      const host = { closest: () => stage } as unknown as HTMLElement;
      const made: { opts: unknown; started: number; disposed: number }[] = [];
      const controller = new TalkController({
        view,
        config: { avatar: '' },
        createSession: (mode, hooks) => {
          const s = new FakeSession(mode, hooks);
          sessions.push(s);
          return s;
        },
        createAvatar: async (o) => new FakeAvatar(o),
        openModal: () => Promise.resolve(),
        curated: true,
        curatedVideo: { idle: { day: '/avatar/idle-day.mp4', evening: '/avatar/idle-evening.mp4' } },
        videoFace: {
          host,
          create: async (_host, opts) => {
            const face = { opts, started: 0, disposed: 0 };
            made.push(face);
            return { start: async () => void face.started++, play() {}, stop() {}, setEvening() {}, freeze() {}, resume() {}, dispose: () => void face.disposed++ };
          },
        },
      });
      await controller.init();
      view.handlers.ask('What are you building at the moment?');
      const hooks = sessions[0].hooks;
      expect(hooks.beforeLive).toBeTypeOf('function');
      // The session asks for it before it begins (curated.ts); it is up, with the page's loops, before anything is said.
      expect(await hooks.beforeLive!()).toBe(true);
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({ opts: { idle: { day: '/avatar/idle-day.mp4', evening: '/avatar/idle-evening.mp4' }, evening: false }, started: 1 });
      expect(attrs.has('data-face-video')).toBe(true);
      sessions[0].grant(100);
      await flush();
      await controller.end();
      expect(made[0].disposed).toBe(1);
      expect(attrs.has('data-face-video')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('answers made ahead of time: once every question has been answered and heard, a beat later the card says how to reach him', async () => {
    const { controller, view, sessions, modals } = setup({ curated: true, questions: 2 });
    await controller.init();
    view.handlers.ask('What are you building at the moment?');
    sessions[0].grant(100);
    await flush();
    sessions[0].emit({ type: 'status', status: 'speaking' });
    sessions[0].emit({ type: 'status', status: 'listening' });
    vi.advanceTimersByTime(5000);
    expect(modals).toHaveLength(0); // one of two asked
    // The same question again doesn't count twice.
    view.handlers.ask('What are you building at the moment?');
    sessions[0].emit({ type: 'status', status: 'listening' });
    vi.advanceTimersByTime(5000);
    expect(modals).toHaveLength(0);
    view.handlers.ask("What's an AI Growth Engineer?");
    sessions[0].emit({ type: 'status', status: 'speaking' });
    sessions[0].emit({ type: 'status', status: 'listening' });
    vi.advanceTimersByTime(500);
    expect(modals).toHaveLength(0); // the last word is heard first
    vi.advanceTimersByTime(1500);
    await flush();
    expect(sessions[0].ended).toBe(true);
    expect(controller.phase).toBe('idle');
    expect(modals.map((m) => m.variant)).toEqual(['asked']);
    modals[0].close();
    await flush();
    // Once a page: asking again plays the answer, without the card.
    view.handlers.ask('What are you building at the moment?');
    sessions[1].grant(100);
    await flush();
    sessions[1].emit({ type: 'status', status: 'listening' });
    vi.advanceTimersByTime(5000);
    expect(modals).toHaveLength(1);
  });

  it('a typed question that is not ready-made does not count toward the card, and one that only differs in wording does', async () => {
    const known = ['What are you building at the moment?'];
    const { controller, view, sessions, modals } = setup({ curated: true, questions: known.length, known });
    await controller.init();
    view.handlers.ask('Tell me a secret');
    sessions[0].grant(100);
    await flush();
    expect(sessions[0].sent).toEqual(['Tell me a secret']);
    sessions[0].emit({ type: 'status', status: 'speaking' });
    sessions[0].emit({ type: 'status', status: 'listening' });
    vi.advanceTimersByTime(5000);
    expect(modals).toHaveLength(0);
    view.handlers.ask('  what are you building at the moment? ');
    sessions[0].emit({ type: 'status', status: 'speaking' });
    sessions[0].emit({ type: 'status', status: 'listening' });
    vi.advanceTimersByTime(500);
    expect(modals).toHaveLength(0);
    vi.advanceTimersByTime(1500);
    await flush();
    expect(modals.map((m) => m.variant)).toEqual(['asked']);
    expect(controller.phase).toBe('idle');
  });

  it("⌘K's \"Type a question\" with answers made ahead of time starts type mode and focuses the field", async () => {
    const { controller, view, sessions } = setup({ curated: true });
    await controller.init();
    controller.request({ mode: 'text' });
    expect(sessions.map((s) => s.mode)).toEqual(['text']);
    expect(view.phase).toBe('connecting');
    expect(view.inputFocus).toBeGreaterThan(0);
    sessions[0].grant(100);
    await flush();
    expect(view.phase).toBe('live');
    // Asking again while that session is up focuses the field and does not start another.
    const focused = view.inputFocus;
    controller.request({ mode: 'text' });
    expect(sessions).toHaveLength(1);
    expect(view.inputFocus).toBeGreaterThan(focused);
  });

  it('answers made ahead of time without clips, or a page without a video face: no video face is asked for', async () => {
    const { controller, view, sessions } = setup({ curated: true });
    await controller.init();
    view.handlers.ask('What are you building at the moment?');
    expect(sessions[0].hooks.beforeLive).toBeUndefined();
  });

  it('mutes the session and remembers it for the next one', async () => {
    const { controller, view, sessions } = setup();
    await controller.init();
    view.handlers.start('text');
    sessions[0].grant(100);
    await flush();
    view.handlers.toggleMute();
    expect(sessions[0].muted).toBe(true);
    expect(view.muted).toBe(true);
    view.handlers.end();
    await flush();
    view.handlers.start('voice');
    expect(sessions[1].muted).toBe(true);
  });

  it('ending early keeps the window: idle, and the next session gets the same deadline', async () => {
    const { controller, view, sessions, modals } = setup();
    await controller.init();
    view.handlers.start('text');
    sessions[0].grant(200, 0, 300);
    await flush();
    await vi.advanceTimersByTimeAsync(20_000);
    view.handlers.end();
    await flush();
    expect(view.phase).toBe('idle');
    expect(view.lastNotice).toEqual({ kind: 'ended', reason: 'user', msLeft: 180_000 });
    expect(view.times.at(-1)).toEqual([180_000, 180_000 / 300_000]);
    expect(modals).toHaveLength(0);

    // Old session's late events are ignored.
    sessions[0].emit({ type: 'caption', who: 'ai', text: 'stale' });
    expect(view.captions).not.toContainEqual(['ai', 'stale']);

    view.handlers.start('voice');
    expect(sessions).toHaveLength(2);
  });

  it('uses the server clock: a skewed local clock does not change the time left', async () => {
    const { controller, view, sessions } = setup();
    await controller.init();
    view.handlers.start('text');
    sessions[0].grant(90, 3_600_000); // server is an hour ahead
    await flush();
    expect(view.times.at(-1)![0]).toBe(90_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.times.at(-1)![0]).toBe(60_000);
  });

  it('a window that is already over ends at once', async () => {
    const { controller, view, sessions, modals } = setup();
    await controller.init();
    view.handlers.start('text');
    sessions[0].grant(0);
    await flush();
    expect(sessions[0].ended).toBe(true);
    expect(view.phase).toBe('ended');
    expect(modals[0].variant).toBe('time');
  });

  it('a prompt the server turns down (none are left) shows the card, then the face lives on', async () => {
    const { controller, view, sessions, avatars, modals } = setup();
    await controller.init();
    view.handlers.start('voice');
    sessions[0].grant(200);
    await flush();
    sessions[0].emit({ type: 'ended', reason: 'remote' });
    await flush();
    expect(view.phase).toBe('ended');
    expect(modals.map((m) => m.variant)).toEqual(['used']);
    expect(avatars[0].frozen).toBe(true);
    modals[0].close();
    await flush();
    expect(view.phase).toBe('idle');
    expect(avatars[0].frozen).toBe(false);
    expect(avatars).toHaveLength(1);
    // Nothing more to start today.
    view.handlers.start('text');
    await flush();
    expect(sessions).toHaveLength(1);
    expect(modals).toHaveLength(2);
  });

  it('an error ending is explained and can be retried', async () => {
    const { controller, view, sessions, modals } = setup();
    await controller.init();
    view.handlers.start('voice');
    sessions[0].grant(200);
    await flush();
    sessions[0].emit({ type: 'ended', reason: 'error' });
    expect(view.phase).toBe('idle');
    expect(view.lastNotice).toMatchObject({ kind: 'ended', reason: 'error' });
    expect(modals).toHaveLength(0);
  });

  it('a session ending with reason "time" (server limit) goes to the outro', async () => {
    const { controller, view, sessions, modals } = setup();
    await controller.init();
    view.handlers.start('voice');
    sessions[0].grant(200);
    await flush();
    sessions[0].emit({ type: 'ended', reason: 'time' });
    await flush();
    expect(view.phase).toBe('ended');
    expect(modals[0].variant).toBe('time');
  });

  it('the countdown line uses the real window length', async () => {
    const { controller, view, sessions } = setup();
    await controller.init();
    view.handlers.start('voice');
    sessions[0].grant(30, 0, 40); // a 40 s window with 30 s left
    await flush();
    expect(view.times.at(-1)).toEqual([30_000, 0.75]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(view.times.at(-1)).toEqual([20_000, 0.5]);
  });

  it('without the window start, the time left at the first grant counts as the whole window', async () => {
    const { controller, view, sessions } = setup();
    await controller.init();
    view.handlers.start('text');
    sessions[0].grant(120);
    await flush();
    expect(view.times.at(-1)).toEqual([120_000, 1]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(view.times.at(-1)).toEqual([60_000, 0.5]);
    view.handlers.end();
    await flush();
    // A second session in the same window keeps the first one's length.
    view.handlers.start('voice');
    sessions[1].grant(60);
    await flush();
    expect(view.times.at(-1)).toEqual([60_000, 0.5]);
  });

  it('ending while still connecting (no window yet) leaves it startable', async () => {
    const { controller, view, sessions, modals } = setup();
    await controller.init();
    view.handlers.start('voice');
    await controller.end();
    expect(view.phase).toBe('idle');
    expect(view.lastNotice).toEqual({ kind: 'ended', reason: 'user', msLeft: undefined });
    expect(modals).toHaveLength(0);
    view.handlers.start('text');
    expect(sessions).toHaveLength(2);
  });

  it('type mode puts focus in the question field', async () => {
    const { controller, view } = setup();
    await controller.init();
    view.handlers.start('voice');
    expect(view.inputFocus).toBe(0);
    await controller.end();
    view.handlers.start('text');
    expect(view.inputFocus).toBe(1);
  });

  it('ignores a second start while connecting', async () => {
    const { controller, view, sessions } = setup();
    await controller.init();
    view.handlers.start('voice');
    view.handlers.start('text');
    expect(sessions).toHaveLength(1);
  });
});

describe('a page without a face (the office photograph shows him)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it('reads what the page asks the face to be, and "none" as none', () => {
    expect(avatarOptions(undefined)).toEqual({});
    expect(avatarOptions({})).toEqual({});
    expect(avatarOptions({ face: '/face/manifest.json', photo: '/face/neutral.webp', avatar: '/avatar/me.zip' })).toEqual({ atlasUrl: '/face/manifest.json', photoUrl: '/face/neutral.webp' });
    expect(avatarOptions({ face: '', avatar: '/avatar/me.zip' })).toEqual({ assetUrl: '/avatar/me.zip' });
    // data-talk='{"face":false}': nothing at all, whatever else is set.
    expect(avatarOptions({ face: false })).toBeNull();
    expect(avatarOptions({ face: false, photo: '/me.jpg', avatar: '/avatar/me.zip' })).toBeNull();
    expect(avatarOptions({ face: false, faceEvening: '/face-evening/manifest.json' }, true)).toBeNull();
  });

  it('on a picture of him: the frames that match its light, no movement of its own, a small gaze', () => {
    const office = { face: '/face/manifest.json', faceEvening: '/face-evening/manifest.json', onPicture: true, gaze: { yaw: 12, pitch: 8 } };
    expect(avatarOptions(office)).toEqual({ atlasUrl: '/face/manifest.json', onPicture: true, gazeLimit: { yaw: 12, pitch: 8 } });
    expect(avatarOptions(office, false)).toMatchObject({ atlasUrl: '/face/manifest.json' });
    expect(avatarOptions(office, true)).toEqual({ atlasUrl: '/face-evening/manifest.json', onPicture: true, gazeLimit: { yaw: 12, pitch: 8 } });
    // No evening frames: the day ones serve at any hour.
    expect(avatarOptions({ face: '/face/manifest.json', onPicture: true }, true)).toEqual({ atlasUrl: '/face/manifest.json', onPicture: true });
    // How far the frames move his shoulders goes along, for them to be drawn back by.
    expect(avatarOptions({ ...office, drift: { yaw: 0, pitch: 1.25 } }, true)).toEqual({
      atlasUrl: '/face-evening/manifest.json',
      onPicture: true,
      gazeLimit: { yaw: 12, pitch: 8 },
      bodyDrift: { yaw: 0, pitch: 1.25 },
    });
  });

  it('mounts nothing, and still talks, runs out of time and shows the outro', async () => {
    const { controller, view, sessions, avatars, modals } = setup({ face: false });
    await controller.init();
    expect(view.phase).toBe('idle');
    expect(avatars).toHaveLength(0);
    expect(view.faceShown_).toBe(0);

    view.handlers.ask('What are you building at the moment?');
    sessions[0].grant(5);
    await flush();
    expect(view.phase).toBe('live');
    expect(sessions[0].sent).toEqual(['What are you building at the moment?']);
    sessions[0].emit({ type: 'status', status: 'speaking' });
    sessions[0].emit({ type: 'caption', who: 'ai', text: 'Right now I work on growth at VEED.' });
    expect(view.captions.at(-1)).toEqual(['ai', 'Right now I work on growth at VEED.']);

    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(view.phase).toBe('ended');
    expect(modals.map((m) => m.variant)).toEqual(['time']);
    // There is no face to keep still under the card.
    expect(view.holds).toEqual([]);
    modals[0].close();
    await flush();
    expect(view.holds).toEqual([]);
    expect(avatars).toHaveLength(0);
    controller.dispose();
  });
});

describe('a face on the page\'s picture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  function office(evening: boolean) {
    const view = new FakeView();
    const sessions: FakeSession[] = [];
    const avatars: FakeAvatar[] = [];
    const modals: { variant: string; close: () => void }[] = [];
    const controller = new TalkController({
      view,
      config: { face: '/face/manifest.json', faceEvening: '/face-evening/manifest.json', onPicture: true, gaze: { yaw: 12, pitch: 8 } },
      evening,
      createSession: (mode, hooks) => {
        const s = new FakeSession(mode, hooks);
        sessions.push(s);
        return s;
      },
      createAvatar: async (o) => {
        const a = new FakeAvatar(o);
        avatars.push(a);
        return a;
      },
      openModal: (variant) => new Promise<void>((resolve) => modals.push({ variant, close: resolve })),
    });
    return { controller, view, sessions, avatars, modals };
  }

  it('mounts the frames that match the picture\'s light', async () => {
    const day = office(false);
    await day.controller.init();
    expect(day.avatars.map((a) => a.opts)).toEqual([{ atlasUrl: '/face/manifest.json', onPicture: true, gazeLimit: { yaw: 12, pitch: 8 } }]);
    const evening = office(true);
    await evening.controller.init();
    expect(evening.avatars[0].opts.atlasUrl).toBe('/face-evening/manifest.json');
    expect(day.avatars[0].mounted && evening.avatars[0].mounted).toBe(true);
  });

  it('the lamp changes the light: the face changes to the frames that match', async () => {
    const { controller, view, avatars } = office(false);
    await controller.init();
    await controller.setEvening(true);
    expect(avatars[0].disposed).toBe(true);
    expect(avatars.map((a) => a.opts.atlasUrl)).toEqual(['/face/manifest.json', '/face-evening/manifest.json']);
    expect(avatars[1].mounted).toBe(true);
    expect(view.faceShown_).toBe(2);
    // The same light again: nothing to do.
    await controller.setEvening(true);
    expect(avatars).toHaveLength(2);
    // Pressed twice in a hurry: the face overtaken on its way is thrown away, the last one stays.
    const back = controller.setEvening(false);
    const again = controller.setEvening(true);
    await Promise.all([back, again]);
    expect(avatars.map((a) => a.opts.atlasUrl).slice(2)).toEqual(['/face/manifest.json', '/face-evening/manifest.json']);
    expect(avatars.map((a) => a.disposed)).toEqual([true, true, true, false]);
    expect(avatars[3].mounted).toBe(true);
  });

  it('a face with one set of frames keeps it in any light', async () => {
    const { controller, avatars } = setup({ avatar: '/avatar/me.zip' });
    await controller.init();
    await controller.setEvening(true);
    expect(avatars).toHaveLength(1);
    expect(avatars[0].disposed).toBe(false);
  });

  it('holds still while the page has something open over it, and lives again after', async () => {
    const { controller, avatars } = office(false);
    await controller.init();
    expect(avatars[0].frozen).toBe(false);
    controller.setPaused(true);
    expect(avatars[0].frozen).toBe(true);
    controller.setPaused(true);
    controller.setPaused(false);
    expect(avatars[0].frozen).toBe(false);
  });

  it('stays still if something was opened before the face arrived', async () => {
    const { controller, avatars } = office(false);
    controller.setPaused(true);
    await controller.init();
    expect(avatars[0].frozen).toBe(true);
    controller.setPaused(false);
    expect(avatars[0].frozen).toBe(false);
  });

  it('the outro and a pause each keep it still until both are over', async () => {
    const { controller, view, sessions, avatars, modals } = office(false);
    await controller.init();
    view.handlers.start('text');
    sessions[0].grant(5);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(modals).toHaveLength(1);
    expect(avatars[0].frozen).toBe(true);
    // Something is opened under the card, then closed again: the card still holds the face.
    controller.setPaused(true);
    controller.setPaused(false);
    expect(avatars[0].frozen).toBe(true);
    // The card closes while something is open: the face waits for that too.
    controller.setPaused(true);
    modals[0].close();
    await flush();
    expect(avatars[0].frozen).toBe(true);
    controller.setPaused(false);
    expect(avatars[0].frozen).toBe(false);
  });
});

describe('TalkController with a slow face', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it("doesn't hold the outro back for a face that's still loading, and freezes it when it lands", async () => {
    const view = new FakeView();
    const sessions: FakeSession[] = [];
    const avatars: FakeAvatar[] = [];
    let finishFace!: () => void;
    const modals: { variant: string; close: () => void }[] = [];
    const controller = new TalkController({
      view,
      config: { avatar: '/avatar/me.zip' },
      createSession: (mode, hooks) => {
        const s = new FakeSession(mode, hooks);
        sessions.push(s);
        return s;
      },
      createAvatar: (o) =>
        new Promise<FakeAvatar>((resolve) => {
          finishFace = () => {
            const a = new FakeAvatar(o);
            avatars.push(a);
            resolve(a);
          };
        }),
      openModal: (variant) => new Promise<void>((resolve) => modals.push({ variant, close: resolve })),
    });
    const init = controller.init();
    view.handlers.start('text');
    sessions[0].grant(5);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(modals.map((m) => m.variant)).toEqual(['time']);
    finishFace();
    await init;
    expect(avatars[0].frozen).toBe(true); // landed under the blur: frozen, not animating
    expect(view.faceShown_).toBe(1);
    modals[0].close();
    await flush();
    expect(avatars[0].frozen).toBe(false);
  });
});

describe('TalkController starts from outside the stage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it('/?talk=voice starts at once when audio may play', async () => {
    const { controller, view, sessions } = setup({ autoplay: true });
    await controller.init();
    controller.request({ mode: 'voice', fromUrl: true });
    await flush();
    expect(sessions.map((s) => s.mode)).toEqual(['voice']);
    expect(view.armed).toEqual([]);
  });

  it('/?talk=voice asks for a tap when audio would start silent', async () => {
    const { controller, view, sessions } = setup({ autoplay: false });
    await controller.init();
    controller.request({ mode: 'voice', fromUrl: true });
    await flush();
    expect(sessions).toHaveLength(0);
    expect(view.armed).toEqual(['voice']);
    expect(view.phase).toBe('idle');
  });

  it('/?talk=text starts type mode with the field focused', async () => {
    const { controller, view, sessions } = setup();
    await controller.init();
    controller.request({ mode: 'text', fromUrl: true });
    expect(sessions.map((s) => s.mode)).toEqual(['text']);
    expect(view.inputFocus).toBe(1);
  });

  it("⌘K's \"Type a question\" while talking goes to the field, and a spare audio context is closed", async () => {
    const { controller, view, sessions } = setup();
    await controller.init();
    controller.request({ mode: 'voice' });
    sessions[0].grant(100);
    await flush();
    const close = vi.fn(async () => {});
    controller.request({ mode: 'text', audioContext: { close } as unknown as AudioContext });
    expect(sessions).toHaveLength(1);
    expect(close).toHaveBeenCalled();
    expect(view.inputFocus).toBe(1);
  });

  it('passes the audio context made inside the tap to the session', async () => {
    const { controller, sessions } = setup();
    await controller.init();
    const ctx = { close: vi.fn() } as unknown as AudioContext;
    controller.request({ mode: 'text', question: 'Hi?', audioContext: ctx });
    expect(sessions[0].hooks.audioContext).toBe(ctx);
    sessions[0].grant(100);
    await flush();
    expect(sessions[0].sent).toEqual(['Hi?']);
  });
});
