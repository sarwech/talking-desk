/**
 * POST /llm/v1/chat/completions: the custom LLM ElevenLabs' voice agent calls.
 *
 * OpenAI Chat Completions in, OpenAI-style SSE out, with our own system
 * prompt and guardrails in between (see claude.ts). ElevenLabs' prompt and
 * sampling settings (temperature, top_p, max_tokens, tools,
 * elevenlabs_extra_body) are ignored. When ElevenLabs closes the request (the
 * visitor interrupted), the Claude stream is aborted.
 *
 * ElevenLabs posts to the path without a trailing slash; server.mjs adds it
 * internally so `trailingSlash: 'always'` doesn't answer with a redirect.
 */
import { randomUUID } from 'node:crypto';
import type { APIRoute } from 'astro';
import { answer, type Turn } from '../../../../lib/talk/claude';
import { bearerMatches, encodeText, json, logEvent, methodNotAllowed, readJson } from '../../../../lib/talk/http';
import { chatCompletion, sseChunk, SSE_DONE, toTurns, type OpenAIMessage } from '../../../../lib/talk/openai-compat';
import { runtime } from '../../../../lib/talk/runtime';

export const prerender = false;

const MAX_BODY_BYTES = 256 * 1024;
/** Requests after the visitor's deadline (when known) plus this get a goodbye instead of Claude. */
const DEADLINE_GRACE_MS = 15_000;
const CONVERSATION_ID = /^[\w-]{1,128}$/;

export const TURN_LIMIT_REPLY =
  "We've covered a lot, and that's as many questions as I can take in one chat. If you'd like to keep talking, my email's on the site.";
export const TIME_UP_REPLY = "That's our time up. It was lovely to meet you!";

function unauthorized(): Response {
  // OpenAI's error shape, so ElevenLabs logs something readable.
  return json(401, { error: { message: 'Invalid or missing bearer token', type: 'invalid_request_error', code: 'invalid_api_key' } });
}

export const POST: APIRoute = async ({ request }) => {
  const { config, conversations, client } = runtime();
  if (!bearerMatches(request.headers.get('authorization'), config.customLlmSecret)) return unauthorized();

  const body = await readJson(request, MAX_BODY_BYTES);
  if (!body.ok) return body.response;
  const req = (body.value ?? {}) as { messages?: unknown; stream?: unknown };
  if (!Array.isArray(req.messages)) {
    return json(400, { error: { message: '`messages` must be an array', type: 'invalid_request_error' } });
  }

  const started = Date.now();
  const turns = toTurns(req.messages as OpenAIMessage[]);
  const userTurns = turns.filter((t) => t.role === 'user');
  const last = turns.at(-1);
  const rawId = request.headers.get('x-conversation-id');
  const conversation = rawId && CONVERSATION_ID.test(rawId) ? rawId : undefined;

  let canned: string | undefined;
  let turn: number | undefined;
  if (last?.role === 'user' && conversation) {
    conversations.prune(started);
    turn = conversations.count(conversation, userTurns.length, last.text, started);
    const deadline = conversations.deadline(conversation);
    if (deadline && started > deadline + DEADLINE_GRACE_MS) canned = TIME_UP_REPLY;
    else if (turn > config.maxTurns) canned = TURN_LIMIT_REPLY;
  }
  logEvent({ event: 'llm', conversation: conversation?.slice(0, 40), turn, ...(canned ? { canned: canned === TURN_LIMIT_REPLY ? 'turns' : 'time' } : {}) });

  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  request.signal.addEventListener('abort', stop, { once: true });
  const sentences = speak(turns, canned, { client, config, signal: ctrl.signal });

  const id = `chatcmpl-${randomUUID()}`;
  const model = config.claudeModel;

  if (req.stream !== true) {
    try {
      const parts: string[] = [];
      for await (const s of sentences) parts.push(s);
      return json(200, chatCompletion(id, model, parts.join(' ')));
    } finally {
      request.signal.removeEventListener('abort', stop);
    }
  }

  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (open) controller.enqueue(encodeText(text));
      };
      // The role chunk goes out at once, so ElevenLabs sees the first byte before Claude's.
      send(sseChunk(id, model, { role: 'assistant', content: '' }));
      (async () => {
        try {
          for await (const s of sentences) {
            if (ctrl.signal.aborted) break;
            send(sseChunk(id, model, { content: `${s} ` }));
          }
        } catch (err) {
          // answer() turns failures into canned lines; this is a last resort.
          logEvent({ event: 'error', where: 'llm', error: err instanceof Error ? err.message.slice(0, 160) : String(err) });
        }
        if (ctrl.signal.aborted || !open) return;
        send(sseChunk(id, model, {}, 'stop'));
        send(SSE_DONE);
        open = false;
        controller.close();
      })()
        .catch(() => {})
        .finally(() => {
          request.signal.removeEventListener('abort', stop);
          ctrl.abort();
          logEvent({ event: 'llm_done', conversation: conversation?.slice(0, 40), ms: Date.now() - started });
        });
    },
    cancel() {
      open = false; // enqueue/close throw once the reader has cancelled
      ctrl.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      'x-accel-buffering': 'no',
    },
  });
};

/** The answer's sentences, or a single canned line; nothing when the history doesn't end with the visitor. */
async function* speak(turns: Turn[], canned: string | undefined, deps: Parameters<typeof answer>[1]): AsyncGenerator<string> {
  if (turns.at(-1)?.role !== 'user') return;
  if (canned) {
    yield canned;
    return;
  }
  yield* answer(turns, deps);
}

export const ALL: APIRoute = () => methodNotAllowed(['POST']);
