import { describe, expect, it } from 'vitest';
import { MAX_SESSIONS_PER_WINDOW, TextSessions } from '../../src/lib/talk/text-sessions';

const started = (s: TextSessions, deadline: number, opts: { voice?: boolean; visitor?: string; maxTurns?: number } = {}) => {
  const made = s.create(deadline, opts);
  if (!made.ok) throw new Error(`refused: ${made.reason}`);
  return made.id;
};

describe('TextSessions', () => {
  it('creates random ids and returns the live record', () => {
    const s = new TextSessions();
    const a = started(s, 1000);
    const b = started(s, 2000);
    expect(a).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(a).not.toBe(b);
    const rec = s.get(a)!;
    expect(rec).toMatchObject({ deadline: 1000, voice: false, greeted: false, closed: false });
    expect(rec.window).toEqual({ deadline: 1000, history: [], turns: 0, heardAt: [], heard: 0, sessions: 1, uploads: 0, live: a });
    expect(s.get(started(s, 1000, { voice: true }))!.voice).toBe(true);
    rec.window.history.push({ role: 'user', text: 'hi' });
    rec.window.turns++;
    expect(s.get(a)!.window).toMatchObject({ history: [{ role: 'user', text: 'hi' }], turns: 1 });
    expect(s.get('nope')).toBeUndefined();
    expect(s.get(undefined as unknown as string)).toBeUndefined();
  });

  it('keeps expired sessions for a grace period, then prunes them and their window', () => {
    const s = new TextSessions({ graceMs: 100 });
    const id = started(s, 1000, { visitor: 'v:1' });
    s.prune(1050);
    expect(s.get(id)).toBeDefined();
    s.prune(1101);
    expect(s.get(id)).toBeUndefined();
    expect(s.size).toBe(0);
    expect(s.windowCount).toBe(0);
  });
});

describe('TextSessions: one budget per visitor window', () => {
  it("a visitor's conversations share one window record: turns, speech-to-text calls, history", () => {
    const s = new TextSessions();
    const a = s.get(started(s, 1000, { visitor: 'v:1' }))!;
    a.window.turns = 7;
    a.window.heardAt.push(1, 2, 3);
    a.window.history.push({ role: 'user', text: 'hi' });
    const b = s.get(started(s, 1000, { visitor: 'v:1', voice: true }))!;
    expect(b.window).toBe(a.window);
    expect(b.window).toMatchObject({ turns: 7, heardAt: [1, 2, 3], history: [{ role: 'user', text: 'hi' }], sessions: 2 });
    // Another visitor, and the same visitor's next window, start from nothing.
    expect(s.get(started(s, 1000, { visitor: 'w:1' }))!.window).toMatchObject({ turns: 0, sessions: 1 });
    expect(s.get(started(s, 9000, { visitor: 'v:2' }))!.window).toMatchObject({ turns: 0, sessions: 1, deadline: 9000 });
  });

  it('only the newest conversation of a visitor is live; starting it stops the turn in flight', () => {
    const s = new TextSessions();
    const first = started(s, 1000, { visitor: 'v:1' });
    const old = s.get(first)!;
    const ctrl = new AbortController();
    old.window.active = { ctrl, done: Promise.resolve() };
    const second = started(s, 1000, { visitor: 'v:1' });
    expect(s.get(first)).toBeUndefined();
    expect(old.closed).toBe(true);
    expect(ctrl.signal.aborted).toBe(true);
    expect(s.get(second)).toMatchObject({ closed: false });
    expect(s.size).toBe(1);
    expect(s.windowCount).toBe(1);
  });

  it(`refuses more than ${MAX_SESSIONS_PER_WINDOW} conversations in one window, leaving the live one alone`, () => {
    const s = new TextSessions();
    let last = '';
    for (let i = 0; i < MAX_SESSIONS_PER_WINDOW; i++) last = started(s, 1000, { visitor: 'v:1' });
    // A window is open all day: room for reloads and for switching between speaking and typing, not for a loop.
    expect(MAX_SESSIONS_PER_WINDOW).toBe(40);
    expect(s.create(1000, { visitor: 'v:1' })).toEqual({ ok: false, reason: 'used' });
    expect(s.get(last)).toMatchObject({ closed: false });
    expect(s.get(last)!.window.sessions).toBe(40);
    // Someone else is not affected.
    expect(s.create(1000, { visitor: 'w:1' }).ok).toBe(true);
  });

  it('a window whose prompts are used starts no more conversations, and keeps the one it has', () => {
    const s = new TextSessions();
    const first = started(s, 1000, { visitor: 'v:1', maxTurns: 10 });
    const win = s.get(first)!.window;
    win.turns = 9;
    // One prompt left: asking again (a reload, the other mode) still gets a conversation.
    const second = started(s, 1000, { visitor: 'v:1', maxTurns: 10 });
    expect(s.get(second)!.window).toBe(win);
    win.turns = 10;
    expect(s.create(1000, { visitor: 'v:1', maxTurns: 10 })).toEqual({ ok: false, reason: 'used' });
    // Refusing changed nothing: no count of a conversation, and the live one is still the live one.
    expect(win.sessions).toBe(2);
    expect(s.get(second)).toMatchObject({ closed: false });
    // The visitor's next window (another day) and other visitors start with all of theirs.
    expect(s.create(9000, { visitor: 'v:2', maxTurns: 10 }).ok).toBe(true);
    expect(s.create(1000, { visitor: 'w:1', maxTurns: 10 }).ok).toBe(true);
    // Without a number of prompts, there is nothing to have used.
    expect(s.create(1000, { visitor: 'v:1' }).ok).toBe(true);
  });

  it("when the store is full a new visitor is refused; nobody else's conversation is evicted", () => {
    const s = new TextSessions({ maxSessions: 2 });
    const a = started(s, 1000, { visitor: 'a:1' });
    const b = started(s, 1000, { visitor: 'b:1' });
    expect(s.create(1000, { visitor: 'c:1' })).toEqual({ ok: false, reason: 'busy' });
    expect(s.create(1000)).toEqual({ ok: false, reason: 'busy' });
    expect(s.get(a)).toBeDefined();
    expect(s.get(b)).toBeDefined();
    // A visitor who is already in can still restart: it replaces their own conversation.
    const a2 = started(s, 1000, { visitor: 'a:1' });
    expect(s.get(a)).toBeUndefined();
    expect(s.get(a2)).toBeDefined();
    expect(s.get(b)).toBeDefined();
    expect(s.size).toBe(2);
  });

  it('one visitor restarting over and over never grows the store', () => {
    const s = new TextSessions({ maxPerWindow: 1000 });
    for (let i = 0; i < 500; i++) started(s, 1000, { visitor: 'v:1' });
    expect(s.size).toBe(1);
    expect(s.windowCount).toBe(1);
  });
});
