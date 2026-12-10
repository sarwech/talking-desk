/**
 * POST /api/talk/session {mode: 'voice' | 'text'}
 *
 * Hands out a talk window: checks the Origin, the visitor cookie and the
 * per-IP / server-wide caps, then returns the deadline and the id of a new
 * conversation. A window lasts a day and holds the visitor's prompts for it
 * (TALK_MAX_TURNS). Asking again, reloading or switching modes within the
 * window gets the same window and what is left of its prompts: the new
 * conversation replaces the visitor's previous one. A window with no prompts
 * left is refused as `used`, and the page shows how to reach the real person.
 * A voice-mode conversation may also upload speech (/api/talk/voice) and
 * fetch the spoken greeting (/api/talk/greeting).
 *
 * `video: {light}` asks for a video face (src/lib/talk/video.ts): the page can
 * show one, in that light. The answer's `video` says whether it has one, and
 * that holds until the conversation ends.
 */
import type { APIRoute } from 'astro';
import type { TalkConfig } from '../../../lib/talk/config';
import { isHttps, json, logEvent, methodNotAllowed, originAllowed, readJson, socketAddress } from '../../../lib/talk/http';
import { clientIp, signVisitor, verifyVisitor } from '../../../lib/talk/quota';
import { runtime } from '../../../lib/talk/runtime';
import { LIGHTS, type Light } from '../../../lib/talk/video';

export const prerender = false;

const COOKIE = 'talk_v';
const MAX_BODY_BYTES = 256;
/** How soon to try again when there is no room for another visitor: windows end all the time. */
const BUSY_RETRY_MS = 60_000;

export const POST: APIRoute = async (context) => {
  const { request, cookies } = context;
  const { config, quota, textSessions, greeting, video } = runtime();

  if (!originAllowed(request, config.allowedOrigins)) return json(403, { reason: 'origin' });

  const body = await readJson(request, MAX_BODY_BYTES);
  if (!body.ok) return body.response;
  const { mode, video: wants } = (body.value ?? {}) as { mode?: unknown; video?: { light?: unknown } };
  if (mode !== 'voice' && mode !== 'text') return json(400, { reason: 'bad_request' });
  const light = LIGHTS.includes(wants?.light as Light) ? (wants!.light as Light) : undefined;

  // Live answers are off: the page plays answers made ahead of time, and nothing here may cost anything.
  if (!config.live) {
    logEvent({ event: 'session', mode, refused: 'off' });
    return json(403, { reason: 'off' });
  }
  if (!configured(config)) {
    logEvent({ event: 'session', mode, refused: 'not_configured' });
    return json(503, { reason: 'not_configured' });
  }
  const secret = config.sessionSecret!;

  const now = Date.now();
  const ip = clientIp(request.headers, socketAddress(context), config.trustProxyHops, config.clientIpHeader);
  const result = quota.begin({ visitor: verifyVisitor(cookies.get(COOKIE)?.value, secret), ip, now });
  if (!result.ok) {
    logEvent({ event: 'session', mode, refused: result.reason });
    const retryAfter = Math.max(1, Math.ceil((result.retryAt - now) / 1000));
    return json(429, { reason: result.reason, retryAt: result.retryAt }, { 'retry-after': String(retryAfter) });
  }

  cookies.set(COOKIE, signVisitor(result.visitor, secret), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: Math.round(config.cooldownHours * 60 * 60),
    secure: isHttps(request),
  });

  textSessions.prune(now);
  // The conversation joins the visitor's window: one budget and one live conversation per window.
  const created = textSessions.create(result.deadline, { voice: mode === 'voice', visitor: `${result.visitor.v}:${result.visitor.s}`, maxTurns: config.maxTurns });
  if (!created.ok) {
    // `used`: this window's prompts are spent (the page shows its closing card). `busy`: the server holds
    // as many visitors as it can; their conversations stay.
    const retryAt = created.reason === 'used' ? quota.nextWindowAt(result.visitor.s) : now + BUSY_RETRY_MS;
    logEvent({ event: 'session', mode, refused: created.reason, ...(created.reason === 'busy' ? { full: true } : {}) });
    return json(429, { reason: created.reason, retryAt }, { 'retry-after': String(Math.max(1, Math.ceil((retryAt - now) / 1000))) });
  }
  // A video face, if the page can show one and the day's budget has room for this conversation's share.
  const session = textSessions.get(created.id)!;
  const face = light ? video.grant(session.window) : undefined;
  if (light && face?.ok) session.video = { light };
  logEvent({ event: 'session', mode, resumed: result.resumed, ...(light ? { video: face?.ok ? 'on' : face?.reason } : {}) });

  // Start synthesising the greeting (once per process) so it's ready when the browser asks.
  if (mode === 'voice' && !session.video) greeting.get(config).catch(() => {});
  return json(200, {
    mode,
    deadline: result.deadline,
    windowStart: result.visitor.s,
    nextWindowAt: quota.nextWindowAt(result.visitor.s),
    serverNow: now,
    sessionId: created.id,
    ...(session.video ? { video: { idle: { day: video.idleUrl('day'), evening: video.idleUrl('evening') } } } : {}),
  });
};

/** Both modes need Claude for the answers, the visitor-cookie secret, and ElevenLabs with the cloned voice. */
function configured(config: TalkConfig): boolean {
  return !!(config.sessionSecret && config.anthropicApiKey && config.elevenLabsApiKey && config.voiceId);
}

export const ALL: APIRoute = () => methodNotAllowed(['POST']);
