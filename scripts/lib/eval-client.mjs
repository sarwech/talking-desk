// @ts-check
/**
 * Talks to a running site the way its real callers do:
 *  - llm mode: as ElevenLabs, posting OpenAI-style chats to /llm/v1/chat/completions
 *    (agent prompt + greeting first, full history each turn) and reading the SSE.
 *  - text mode: as the browser, via /api/talk/session then /api/talk/text (NDJSON).
 *    Only the text of each sentence is read; the audio is ignored.
 */
import { FIRST_MESSAGE, MODEL_ID, PROMPT_NOTE } from './agent-config.mjs';

/** @typedef {import('./eval-cases.mjs').Turn} Turn */
/**
 * @typedef {object} TurnResult
 * @property {string} reply
 * @property {number} ms              until the reply was complete
 * @property {number | null} firstMs  until the first words arrived
 * @property {string[]} protocol      wire-format problems (missing [DONE], bad JSON, …)
 *
 * @typedef {{ send(turn: Turn): Promise<TurnResult> }} Conversation
 * @typedef {{ cookies: Map<string, string> }} CookieJar
 */

/** Stops the whole run: wrong secret, origin not allowed, server not configured. */
export class FatalError extends Error {}
/** Text mode ran out of talk time or windows; the remaining cases are skipped. */
export class QuotaError extends Error {}

/**
 * Splits a byte stream into lines as they arrive.
 * @param {ReadableStream<Uint8Array> | null} body
 * @returns {AsyncGenerator<string>}
 */
async function* lines(body) {
  if (!body) return;
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (body))) {
    buffer += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      yield buffer.slice(0, i).replace(/\r$/, '');
      buffer = buffer.slice(i + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer) yield buffer;
}

/** @param {Response} res */
async function bodySnippet(res) {
  const text = await res.text().catch(() => '');
  return text.replace(/\s+/g, ' ').slice(0, 200);
}

/**
 * @param {unknown} err
 * @param {string} url
 * @param {number} timeoutMs
 */
function networkError(err, url, timeoutMs) {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return new Error(`no complete reply within ${Math.round(timeoutMs / 1000)}s`);
  }
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : '';
  return new FatalError(`Can't reach ${url}${cause ? ` (${cause})` : ''}. Is the server running?`);
}

/**
 * Reads an OpenAI chat.completion.chunk SSE stream.
 * @param {Response} res
 * @param {number} started  performance.now() when the request was sent
 * @returns {Promise<TurnResult>}
 */
export async function readChatStream(res, started) {
  /** @type {string[]} */
  const protocol = [];
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('text/event-stream')) protocol.push(`content-type is "${type}", not text/event-stream`);
  let reply = '';
  /** @type {number | null} */
  let firstMs = null;
  let done = false;
  let stopped = false;
  for await (const line of lines(res.body)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      done = true;
      continue;
    }
    if (done) protocol.push('data after [DONE]');
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      protocol.push(`bad JSON in stream: ${data.slice(0, 80)}`);
      continue;
    }
    if (chunk.object !== 'chat.completion.chunk') protocol.push(`chunk object is "${chunk.object}"`);
    const choice = chunk.choices?.[0];
    const content = choice?.delta?.content;
    if (typeof content === 'string' && content) {
      firstMs ??= performance.now() - started;
      reply += content;
    }
    if (choice?.finish_reason === 'stop') stopped = true;
  }
  if (!done) protocol.push('stream ended without "data: [DONE]"');
  if (!stopped) protocol.push('no chunk with finish_reason "stop"');
  return { reply: reply.trim(), ms: performance.now() - started, firstMs, protocol: [...new Set(protocol)] };
}

/**
 * One ElevenLabs-shaped conversation against /llm/v1/chat/completions.
 * @param {{ base: string, secret: string, conversationId: string, timeoutMs: number, slash?: boolean, fetchImpl?: typeof fetch }} options
 * @returns {Conversation}
 */
export function llmConversation({ base, secret, conversationId, timeoutMs, slash = false, fetchImpl = fetch }) {
  const url = `${base}/llm/v1/chat/completions${slash ? '/' : ''}`;
  /** @type {Array<{ role: string, content: string }>} */
  const messages = [
    { role: 'system', content: PROMPT_NOTE },
    { role: 'assistant', content: FIRST_MESSAGE },
  ];
  return {
    async send(turn) {
      if (turn.context) messages.push({ role: 'system', content: turn.context });
      messages.push({ role: 'user', content: turn.text });
      const started = performance.now();
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${secret}`,
            'x-conversation-id': conversationId,
          },
          // temperature and max_tokens are what ElevenLabs sends; the server must ignore them.
          body: JSON.stringify({ model: MODEL_ID, messages, stream: true, temperature: 0, max_tokens: 300 }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        throw networkError(e, url, timeoutMs);
      }
      if (res.status === 401) throw new FatalError(`${url} answered 401: pass --secret with the server's CUSTOM_LLM_SECRET.`);
      if (res.status === 404) throw new FatalError(`${url} answered 404: is this server running the talk routes?`);
      if (!res.ok) {
        return { reply: '', ms: performance.now() - started, firstMs: null, protocol: [`HTTP ${res.status}: ${await bodySnippet(res)}`] };
      }
      let result;
      try {
        result = await readChatStream(res, started);
      } catch (e) {
        throw networkError(e, url, timeoutMs);
      }
      if (result.reply) messages.push({ role: 'assistant', content: result.reply });
      return result;
    },
  };
}

/**
 * @param {string} base
 * @param {CookieJar} jar
 */
function browserHeaders(base, jar) {
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/json', origin: base };
  if (jar.cookies.size) headers.cookie = [...jar.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  return headers;
}

/**
 * @param {CookieJar} jar
 * @param {Response} res
 */
function keepCookies(jar, res) {
  for (const header of res.headers.getSetCookie?.() ?? []) {
    const [pair] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) jar.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

/**
 * One type-mode conversation: a fresh session (same visitor cookie, so the same
 * talk window), then a POST per turn.
 * @param {{ base: string, jar: CookieJar, timeoutMs: number, slash?: boolean, fetchImpl?: typeof fetch }} options
 * @returns {Promise<Conversation>}
 */
export async function textConversation({ base, jar, timeoutMs, slash = false, fetchImpl = fetch }) {
  const end = slash ? '/' : '';
  const sessionUrl = `${base}/api/talk/session${end}`;
  let res;
  try {
    res = await fetchImpl(sessionUrl, {
      method: 'POST',
      headers: browserHeaders(base, jar),
      body: JSON.stringify({ mode: 'text' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw networkError(e, sessionUrl, timeoutMs);
  }
  keepCookies(jar, res);
  if (res.status === 403) throw new FatalError(`${sessionUrl} answered 403: add ${base} to SITE_ORIGINS on the server.`);
  if (res.status === 503) throw new FatalError(`${sessionUrl} answered 503: the server is missing keys (see /api/health).`);
  if (res.status === 429) {
    const body = await res.json().catch(() => ({}));
    const when = body.retryAt ? ` until ${new Date(body.retryAt).toLocaleTimeString()}` : '';
    throw new QuotaError(`no talk time left (${body.reason ?? '429'})${when}`);
  }
  if (!res.ok) throw new Error(`session: HTTP ${res.status}: ${await bodySnippet(res)}`);
  const { sessionId } = await res.json();
  if (typeof sessionId !== 'string') throw new Error('session: response has no sessionId');

  const textUrl = `${base}/api/talk/text${end}`;
  return {
    async send(turn) {
      const message = turn.context ? `${turn.context}\n${turn.text}` : turn.text;
      const started = performance.now();
      try {
        const res = await fetchImpl(textUrl, {
          method: 'POST',
          headers: browserHeaders(base, jar),
          body: JSON.stringify({ sessionId, message }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 404 || res.status === 410) throw new QuotaError(`session ended (HTTP ${res.status})`);
        if (!res.ok) {
          return { reply: '', ms: performance.now() - started, firstMs: null, protocol: [`HTTP ${res.status}: ${await bodySnippet(res)}`] };
        }
        return await readNdjson(res, started);
      } catch (e) {
        if (e instanceof QuotaError) throw e;
        throw networkError(e, textUrl, timeoutMs);
      }
    },
  };
}

/**
 * Reads the type-mode NDJSON stream, keeping only sentence text.
 * @param {Response} res
 * @param {number} started
 * @returns {Promise<TurnResult>}
 */
export async function readNdjson(res, started) {
  /** @type {string[]} */
  const protocol = [];
  /** @type {string[]} */
  const sentences = [];
  /** @type {number | null} */
  let firstMs = null;
  let done = false;
  for await (const line of lines(res.body)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      protocol.push(`bad NDJSON line: ${line.slice(0, 80)}`);
      continue;
    }
    if (event.type === 'sentence' && typeof event.text === 'string') {
      firstMs ??= performance.now() - started;
      sentences.push(event.text.trim());
    } else if (event.type === 'done') {
      done = true;
    } else if (event.type === 'error') {
      if (event.code === 'expired') throw new QuotaError('talk window expired mid-run');
      protocol.push(`server error event: ${event.code ?? 'unknown'}`);
      done = true;
    }
  }
  if (!done) protocol.push('stream ended without {"type":"done"}');
  return { reply: sentences.join(' ').trim(), ms: performance.now() - started, firstMs, protocol };
}

/**
 * GET /api/health, for the header line. Never throws for a missing route.
 * @param {string} base
 * @param {{ slash?: boolean, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<Record<string, boolean> | null>}
 */
export async function health(base, { slash = false, fetchImpl = fetch } = {}) {
  const url = `${base}/api/health${slash ? '/' : ''}`;
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw networkError(e, url, 10_000);
  }
  if (!res.ok) return null;
  const body = await res.json().catch(() => null);
  return body && typeof body.configured === 'object' ? body.configured : null;
}
