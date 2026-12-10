// @ts-check
/// <reference types="node" />
/**
 * A stand-in for the site's talk routes, for testing the eval script's
 * mechanics without Claude or ElevenLabs. It speaks the wire formats in
 * docs/talk-to-me.md; what it answers is up to the `respond` callback.
 *
 *   /api/health, POST /llm/v1/chat/completions (SSE or JSON),
 *   POST /api/talk/session, POST /api/talk/text (NDJSON)
 */
import http from 'node:http';
import crypto from 'node:crypto';

/**
 * @typedef {{ role: string, content: string }} Message
 * @typedef {{ mode: 'llm' | 'text', messages: Message[], last: string, conversationId?: string }} RespondInput
 * @typedef {{ method: string, path: string, headers: http.IncomingHttpHeaders, body: any }} SeenRequest
 */

/**
 * @param {object} [options]
 * @param {(input: RespondInput) => string} [options.respond]  the agent's reply (split into sentences on the wire)
 * @param {string} [options.secret]
 * @param {number} [options.maxSessions]  text mode: 429 after this many sessions
 * @param {boolean} [options.omitDone]    llm mode: leave out `data: [DONE]`
 */
export async function startFakeTalkServer({ respond = () => 'Hello there.', secret = 'test-secret', maxSessions = Infinity, omitDone = false } = {}) {
  /** @type {SeenRequest[]} */
  const requests = [];
  /** @type {Map<string, Message[]>} */
  const sessions = new Map();
  let sessionCount = 0;
  /** @type {string[]} */
  let origins = [];

  /** @param {string} text */
  const sentences = (text) => text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [];

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      /** @type {any} */
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        res.writeHead(400).end();
        return;
      }
      requests.push({ method: req.method ?? '', path, headers: req.headers, body });
      /** @param {number} status @param {unknown} json @param {Record<string, string>} [headers] */
      const sendJson = (status, json, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(json));
      };

      if (req.method === 'GET' && path === '/api/health') {
        return sendJson(200, { ok: true, configured: { anthropic: true, elevenlabs: true, agent: true, voice: true } });
      }

      if (req.method === 'POST' && path === '/llm/v1/chat/completions') {
        if (req.headers.authorization !== `Bearer ${secret}`) return sendJson(401, { error: 'unauthorized' });
        /** @type {Message[]} */
        const messages = body.messages;
        const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        const reply = respond({ mode: 'llm', messages, last, conversationId: String(req.headers['x-conversation-id'] ?? '') });
        const id = `chatcmpl-${crypto.randomUUID()}`;
        if (!body.stream) {
          return sendJson(200, { id, object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] });
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        /** @param {object} delta @param {string | null} [finish] */
        const chunk = (delta, finish = null) =>
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
        chunk({ role: 'assistant' });
        for (const s of sentences(reply)) chunk({ content: `${s} ` });
        chunk({}, 'stop');
        if (!omitDone) res.write('data: [DONE]\n\n');
        return res.end();
      }

      if (req.method === 'POST' && path === '/api/talk/session') {
        if (!origins.includes(String(req.headers.origin))) return sendJson(403, { reason: 'origin' });
        if (++sessionCount > maxSessions) return sendJson(429, { reason: 'used', retryAt: Date.now() + 3_600_000 });
        const cookie = /talk_v=([^;]+)/.exec(String(req.headers.cookie ?? ''))?.[1] ?? crypto.randomUUID();
        const sessionId = crypto.randomUUID();
        sessions.set(sessionId, []);
        return sendJson(
          200,
          { mode: body?.mode, deadline: Date.now() + 300_000, serverNow: Date.now(), sessionId },
          { 'set-cookie': `talk_v=${cookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400` },
        );
      }

      if (req.method === 'POST' && path === '/api/talk/text') {
        const history = sessions.get(body?.sessionId);
        if (!history) return sendJson(404, { reason: 'unknown' });
        history.push({ role: 'user', content: body.message });
        const reply = respond({ mode: 'text', messages: history, last: body.message });
        history.push({ role: 'assistant', content: reply });
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        for (const text of sentences(reply)) {
          res.write(`${JSON.stringify({ type: 'sentence', text, audio: '', alignment: { chars: [], starts: [], ends: [] } })}\n`);
        }
        res.write(`${JSON.stringify({ type: 'done' })}\n`);
        return res.end();
      }

      sendJson(404, { error: 'not found' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  const url = `http://127.0.0.1:${address.port}`;
  origins = [url];
  return {
    url,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve(undefined));
      }),
  };
}
