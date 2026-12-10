/**
 * POST /api/talk/greeting {sessionId}: the line voice mode opens with, in the
 * same NDJSON shape as an answer (sentence lines, then "done"). Synthesised
 * once per server process, then served from memory, once per conversation.
 * A conversation with a video face gets it with its clips (made once, then
 * from the store, like any sentence).
 */
import type { APIRoute } from 'astro';
import { GREETING } from '../../../lib/talk/greeting';
import { SentenceBuffer } from '../../../lib/talk/guardrails';
import { json, logEvent, methodNotAllowed, ndjsonLine, originAllowed, readJson } from '../../../lib/talk/http';
import { runtime } from '../../../lib/talk/runtime';
import { DEADLINE_GRACE_MS, ndjsonResponse, synthesise, type TurnLine } from '../../../lib/talk/turns';

export const prerender = false;

const MAX_BODY_BYTES = 256;

export const POST: APIRoute = async ({ request }) => {
  const { config, textSessions, greeting, video } = runtime();
  if (!originAllowed(request, config.allowedOrigins)) return json(403, { reason: 'origin' });

  const body = await readJson(request, MAX_BODY_BYTES);
  if (!body.ok) return body.response;
  const sessionId = (body.value as { sessionId?: unknown } | null)?.sessionId;
  if (typeof sessionId !== 'string') return json(400, { reason: 'bad_request' });

  const session = textSessions.get(sessionId);
  if (!session) return json(404, { reason: 'unknown' });
  if (Date.now() > session.deadline + DEADLINE_GRACE_MS) return json(410, { reason: 'expired' });
  if (!session.voice) return json(400, { reason: 'bad_request' });
  if (!config.elevenLabsApiKey || !config.voiceId) return json(503, { reason: 'not_configured' });
  // The widget asks once, as the conversation opens; anything more is a loop.
  if (session.greeted) return json(429, { reason: 'rate' });
  session.greeted = true;

  if (session.video) {
    const light = session.video.light;
    const buffer = new SentenceBuffer();
    const sentences = [...buffer.push(GREETING), ...buffer.flush()];
    const tts = { ...config, ttsModel: video.config.ttsModel };
    const lines = sentences.map((s, i) => video.sentence(light, s, sentences.slice(0, i).join(' '), (t, p, sig) => synthesise(tts, t, p, sig), session.window));
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (const line of lines) {
            const v = await line;
            controller.enqueue(ndjsonLine({ type: 'sentence', text: v.text, audio: v.audio, alignment: v.alignment, clip: v.clip } satisfies TurnLine));
          }
          controller.enqueue(ndjsonLine({ type: 'done' } satisfies TurnLine));
        } catch (err) {
          logEvent({ event: 'error', where: 'greeting', error: err instanceof Error ? err.message.slice(0, 160) : String(err) });
          controller.enqueue(ndjsonLine({ type: 'error', code: 'failed' } satisfies TurnLine));
        }
        controller.close();
      },
    });
    return ndjsonResponse(body);
  }

  try {
    return ndjsonResponse((await greeting.get(config)) as Uint8Array<ArrayBuffer>);
  } catch {
    // Logged by the cache, once per attempt (a failure is remembered for a while, not retried per request).
    return json(502, { reason: 'upstream' });
  }
};

export const ALL: APIRoute = () => methodNotAllowed(['POST']);
