/**
 * The browser side of POST /api/talk/session: asks the server for a talk
 * window and turns every way that can fail into one typed error the widget
 * can explain.
 */

export type TalkMode = 'voice' | 'text';

export interface TalkWindow {
  mode: TalkMode;
  /** Server clock (ms since epoch) when the window closes. */
  deadline: number;
  /** Server clock when the window opened (a resumed window started earlier); absent from older servers. */
  windowStart?: number;
  /** Server clock when the visitor's next window can start (when this one's used up); absent from older servers. */
  nextWindowAt?: number;
  /** Server clock when it answered. */
  serverNow: number;
  /** Add to Date.now() to get the server's clock. */
  offsetMs: number;
  /** The conversation this window opened: sent with every question, typed or spoken. */
  sessionId?: string;
  /** The conversation has a video face (src/lib/talk/video.ts): the listening loops, by light. Absent: the frame atlas. */
  video?: { idle: { day: string; evening: string } };
}

export type StartErrorKind =
  | 'used' // this visitor's prompts for the day are spent (until a day after the first)
  | 'ip' // too many visitors from this network today
  | 'busy' // the server-wide daily cap
  | 'not_configured' // keys missing on the server
  | 'origin'
  | 'network'
  | 'mic' // microphone denied or missing
  | 'failed';

export class TalkStartError extends Error {
  constructor(
    readonly kind: StartErrorKind,
    /** When a refused window can be asked for again (server clock, ms). */
    readonly retryAt?: number,
    options?: { cause?: unknown },
  ) {
    super(`talk session refused: ${kind}`, options);
    this.name = 'TalkStartError';
  }
}

const REFUSALS = new Set<StartErrorKind>(['used', 'ip', 'busy', 'not_configured', 'origin']);

export interface RequestWindowOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Asks for a video face, in the light the page shows; the server decides. */
  video?: 'day' | 'evening';
}

export async function requestWindow(mode: TalkMode, opts: RequestWindowOptions = {}): Promise<TalkWindow> {
  const doFetch = opts.fetch ?? fetch;
  const sent = Date.now();
  let res: Response;
  try {
    res = await doFetch('/api/talk/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts.video ? { mode, video: { light: opts.video } } : { mode }),
      credentials: 'same-origin',
      signal: opts.signal,
    });
  } catch (err) {
    throw new TalkStartError('network', undefined, { cause: err });
  }
  const received = Date.now();
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;

  if (!res.ok) {
    const reason = typeof body?.reason === 'string' ? (body.reason as StartErrorKind) : undefined;
    const retryAt = typeof body?.retryAt === 'number' ? body.retryAt : undefined;
    if (reason && REFUSALS.has(reason)) throw new TalkStartError(reason, retryAt);
    if (res.status === 503) throw new TalkStartError('not_configured');
    if (res.status === 429) throw new TalkStartError('busy', retryAt);
    throw new TalkStartError('failed');
  }

  const deadline = Number(body?.deadline);
  const serverNow = Number(body?.serverNow);
  if (!Number.isFinite(deadline) || !Number.isFinite(serverNow)) throw new TalkStartError('failed');
  const win: TalkWindow = {
    mode,
    deadline,
    serverNow,
    // The server read its clock somewhere between sending and receiving; the midpoint is the best guess.
    offsetMs: serverNow - (sent + received) / 2,
  };
  const windowStart = body?.windowStart;
  if (typeof windowStart === 'number' && Number.isFinite(windowStart) && windowStart < deadline) win.windowStart = windowStart;
  const nextWindowAt = body?.nextWindowAt;
  if (typeof nextWindowAt === 'number' && Number.isFinite(nextWindowAt) && nextWindowAt >= deadline) win.nextWindowAt = nextWindowAt;
  if (typeof body?.sessionId === 'string') win.sessionId = body.sessionId;
  const video = body?.video as { idle?: { day?: unknown; evening?: unknown } } | undefined;
  if (opts.video && typeof video?.idle?.day === 'string' && typeof video.idle.evening === 'string') win.video = { idle: { day: video.idle.day, evening: video.idle.evening } };
  if (!win.sessionId) throw new TalkStartError('failed');
  return win;
}

/** Milliseconds of the window left, by the server's clock. */
export function msLeft(win: Pick<TalkWindow, 'deadline' | 'offsetMs'>, now = Date.now()): number {
  return win.deadline - (now + win.offsetMs);
}
