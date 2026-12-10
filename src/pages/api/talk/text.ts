/**
 * POST /api/talk/text {sessionId, message, light?}: one typed turn (type mode,
 * or the text field in voice mode). The answer streams back as NDJSON; see
 * src/lib/talk/turns.ts. `light`: the light the page shows now, for a
 * conversation with a video face (the lamp may have changed it).
 */
import type { APIRoute } from 'astro';
import { json, methodNotAllowed, originAllowed, readJson } from '../../../lib/talk/http';
import { runtime } from '../../../lib/talk/runtime';
import { DEADLINE_GRACE_MS, streamTurn } from '../../../lib/talk/turns';
import { LIGHTS, type Light } from '../../../lib/talk/video';

export const prerender = false;

const MAX_BODY_BYTES = 4 * 1024;

export const POST: APIRoute = async ({ request }) => {
  const rt = runtime();
  const { config, textSessions } = rt;
  if (!originAllowed(request, config.allowedOrigins)) return json(403, { reason: 'origin' });

  const body = await readJson(request, MAX_BODY_BYTES);
  if (!body.ok) return body.response;
  const { sessionId, message, light } = (body.value ?? {}) as { sessionId?: unknown; message?: unknown; light?: unknown };
  if (typeof sessionId !== 'string' || typeof message !== 'string') return json(400, { reason: 'bad_request' });

  const session = textSessions.get(sessionId);
  if (!session) return json(404, { reason: 'unknown' });
  if (Date.now() > session.deadline + DEADLINE_GRACE_MS) return json(410, { reason: 'expired' });
  if (!config.elevenLabsApiKey || !config.voiceId) return json(503, { reason: 'not_configured' });
  if (session.video && LIGHTS.includes(light as Light)) session.video.light = light as Light;

  return streamTurn({ request, runtime: rt, session, label: 'text', message: async () => message });
};

export const ALL: APIRoute = () => methodNotAllowed(['POST']);
