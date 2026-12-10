/**
 * Conversations, typed or spoken. The history lives on the server, so the
 * browser can't rewrite what the agent said or slip in fake assistant turns.
 *
 * What a visitor can spend belongs to their talk window (a day), not to a
 * conversation: however many conversations they start in it (End → ask
 * again, voice ↔ type, a reload), those share one record with one history,
 * one count of prompts, one speech-to-text allowance and one turn at a time.
 * Only the newest conversation is live. A window whose prompts are used
 * starts no more conversations, and nor does one that has started a great
 * many.
 */
import { randomBytes } from 'node:crypto';
import type { Turn } from './claude';
import type { Light } from './video';

/** Conversations one visitor may start in one window: restarts, reloads and mode switches, not a loop. */
export const MAX_SESSIONS_PER_WINDOW = 40;

/** One visitor's talk window, shared by every conversation they start in it. */
export interface VisitorWindow {
  deadline: number;
  history: Turn[];
  /** Turns answered in this window. */
  turns: number;
  /** When each recent speech-to-text call was made (ms), for the per-minute limit. */
  heardAt: number[];
  /** Speech-to-text calls made in this window, for its allowance. */
  heard: number;
  /** Conversations started in this window. */
  sessions: number;
  /** Voice uploads whose audio is still arriving. */
  uploads: number;
  /** The turn being answered, so a newer one can stop it before touching the history. */
  active?: { ctrl: AbortController; done: Promise<void> };
  /** The id of the one live conversation. */
  live?: string;
  /** Answers that had clips made for them (video conversations; cached answers don't count). */
  madeAnswers?: number;
}

export interface TextSession {
  window: VisitorWindow;
  deadline: number;
  /** Started as voice mode: it may also upload speech. */
  voice: boolean;
  /** The spoken greeting has been asked for (it is served once). */
  greeted: boolean;
  /** Replaced by the visitor's next conversation: nothing more is answered on it. */
  closed: boolean;
  /**
   * The conversation has a video face (video.ts), decided when it started and kept to its end, and
   * the light the page shows (the lamp can change that). Absent: the frame atlas, as ever.
   */
  video?: { light: Light };
}

export type Created =
  | { ok: true; id: string }
  /** `used`: this window has no prompts left (or has started all the conversations it may). `busy`: no room for another visitor right now. */
  | { ok: false; reason: 'used' | 'busy' };

export class TextSessions {
  private readonly sessions = new Map<string, TextSession>();
  private readonly windows = new Map<string, VisitorWindow>();

  /**
   * `graceMs`: how long an expired session is kept, so a late request gets
   * "expired" (410) rather than "unknown" (404). `maxSessions` bounds memory:
   * the number of visitor windows held, each with at most one live session.
   */
  constructor(private readonly opts: { graceMs?: number; maxSessions?: number; maxPerWindow?: number; onForget?: (win: VisitorWindow) => void } = {}) {}

  /**
   * Starts a conversation in the window named by `visitor` (the cookie's
   * visitor id and window start), ending that visitor's previous one. Without
   * `visitor` the conversation gets a window of its own. `maxTurns`: the
   * window's prompts; one that has asked that many starts nothing more.
   */
  create(deadline: number, opts: { voice?: boolean; visitor?: string; maxTurns?: number } = {}): Created {
    const id = randomBytes(18).toString('base64url');
    // Visitor keys contain a colon, which no id does.
    const key = opts.visitor ?? id;
    let win = this.windows.get(key);
    if (!win) {
      // Full: refuse the newcomer. Evicting would let one visitor end everyone else's conversation.
      if (this.windows.size >= (this.opts.maxSessions ?? 2000)) return { ok: false, reason: 'busy' };
      win = { deadline, history: [], turns: 0, heardAt: [], heard: 0, sessions: 0, uploads: 0 };
      this.windows.set(key, win);
    } else if (win.sessions >= (this.opts.maxPerWindow ?? MAX_SESSIONS_PER_WINDOW) || (opts.maxTurns !== undefined && win.turns >= opts.maxTurns)) {
      return { ok: false, reason: 'used' };
    }

    const previous = win.live === undefined ? undefined : this.sessions.get(win.live);
    if (previous) {
      previous.closed = true;
      this.sessions.delete(win.live!);
    }
    // Its turn stops now; the next turn waits for it to finish, as within one conversation.
    win.active?.ctrl.abort();
    win.sessions += 1;
    win.live = id;
    this.sessions.set(id, { window: win, deadline: win.deadline, voice: !!opts.voice, greeted: false, closed: false });
    return { ok: true, id };
  }

  /** The live record: callers push to `window.history` and bump `window.turns` in place. */
  get(id: string): TextSession | undefined {
    return typeof id === 'string' ? this.sessions.get(id) : undefined;
  }

  /** Forgets windows (and their conversations) whose deadline passed more than the grace period ago. */
  prune(now: number): void {
    const grace = this.opts.graceMs ?? 10 * 60 * 1000;
    for (const [key, win] of this.windows) {
      if (win.deadline + grace >= now) continue;
      win.active?.ctrl.abort();
      if (win.live !== undefined) this.sessions.delete(win.live);
      this.windows.delete(key);
      this.opts.onForget?.(win);
    }
  }

  /** Live conversations. */
  get size(): number {
    return this.sessions.size;
  }

  /** Visitor windows held. */
  get windowCount(): number {
    return this.windows.size;
  }
}
