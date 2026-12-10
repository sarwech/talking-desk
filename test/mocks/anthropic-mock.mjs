/**
 * A local stand-in for the Anthropic Messages API (POST /v1/messages), for
 * tests and for running the talk server without a real key:
 *
 *   node test/mocks/anthropic-mock.mjs --port 4545
 *   ANTHROPIC_BASE_URL=http://127.0.0.1:4545 ANTHROPIC_API_KEY=test npm run dev
 *
 * It validates the request rules we rely on (no temperature/top_p/top_k, first
 * and last message from the user, structured-output schema shape) and answers
 * with canned text. Scenarios are picked by tokens in the last user message:
 *
 *   gate calls (requests with output_config.format):
 *     MOCK_ABUSE → {"verdict":"abuse"}   MOCK_OFFTOPIC → {"verdict":"off_topic"}
 *     MOCK_EMERGENCY → {"verdict":"emergency"}
 *     MOCK_SLOW_GATE → replies after 4 s  MOCK_GATE_ERROR → 500
 *   answer calls:
 *     MOCK_STICK → turns the message down itself, with the fixed off-topic line
 *     MOCK_REFUSAL → partial text, then stop_reason "refusal"
 *     MOCK_ECHO → echoes the user's text  MOCK_LONG → a very long answer
 *     MOCK_ECHO_ALL → echoes every user message so far, joined
 *     MOCK_ERROR → 500                     MOCK_SLOW → 300 ms between deltas
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const DEFAULT_ANSWER =
  "Right now I do growth engineering at VEED, an AI video creation platform. On the side I run Space Bandits, e.g. a hand-curated directory of space startups with founder interviews. Happy to tell you more about either!";

const LONG_ANSWER = Array.from(
  { length: 14 },
  (_, i) =>
    `Here is part ${i + 1} of a much longer story about how I taught myself to code, moved from analysis into engineering and kept shipping side projects.`,
).join(' ');

const GATE_TOKENS = [
  ['MOCK_ABUSE', 'abuse'],
  ['MOCK_OFFTOPIC', 'off_topic'],
  ['MOCK_EMERGENCY', 'emergency'],
];

/** What the model is told to say to anything off the script (src/lib/talk/knowledge.ts, CANNED.offTopic). */
const STICK_ANSWER = "Let's stick to the topic. Ask me about my work, my projects or the things I'm into.";

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b && b.type === 'text' ? b.text : '')).join('\n');
  return '';
}

function apiError(res, status, type, message) {
  const body = JSON.stringify({ type: 'error', error: { type, message } });
  res.writeHead(status, { 'content-type': 'application/json', 'request-id': `req_mock_${Date.now()}` });
  res.end(body);
}

/** Returns an error message for requests the real API would reject, else null. */
function validate(body, headers) {
  for (const key of ['temperature', 'top_p', 'top_k']) {
    if (key in body) return `${key}: Extra inputs are not permitted on API version ${headers['anthropic-version']}`;
  }
  if (typeof body.model !== 'string' || !body.model) return 'model: Field required';
  if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1) return 'max_tokens: Field required (positive integer)';
  const { messages } = body;
  if (!Array.isArray(messages) || messages.length === 0) return 'messages: at least one message is required';
  for (const [i, m] of messages.entries()) {
    if (m.role !== 'user' && m.role !== 'assistant') return `messages.${i}.role: Input should be 'user' or 'assistant'`;
    const t = textOf(m.content);
    if (!t.trim() && !(Array.isArray(m.content) && m.content.some((b) => b.type !== 'text'))) {
      return `messages.${i}: text content blocks must be non-empty`;
    }
  }
  if (messages[0].role !== 'user') return 'messages: first message must use the "user" role';
  if (messages.at(-1).role !== 'user') {
    return 'This model does not support assistant message prefill. The conversation must end with a user message.';
  }
  if (body.system !== undefined && typeof body.system !== 'string') {
    if (!Array.isArray(body.system) || body.system.some((b) => b.type !== 'text' || typeof b.text !== 'string')) {
      return 'system: Input should be a string or a list of text blocks';
    }
  }
  if (/opus-5-5/.test(body.model) && body.thinking && body.thinking.type !== 'adaptive') {
    return `"thinking.type.${body.thinking.type}" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.`;
  }
  if (body.tool_choice && (body.tool_choice.type === 'any' || body.tool_choice.type === 'tool')) {
    return 'tool_choice: type "tool" and "any" are not supported for this model.';
  }
  const oc = body.output_config;
  if (oc !== undefined) {
    if (oc.effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(oc.effort)) {
      return `output_config.effort: Input should be 'low', 'medium', 'high', 'xhigh' or 'max'`;
    }
    if (oc.format !== undefined) {
      if (oc.format.type !== 'json_schema' || typeof oc.format.schema !== 'object') {
        return "output_config.format: expected {type: 'json_schema', schema: {...}}";
      }
      if (oc.format.schema.type === 'object' && oc.format.schema.additionalProperties !== false) {
        return 'output_config.format.schema: For object schemas, additionalProperties must be explicitly set to false';
      }
    }
  }
  if (body.fallbacks !== undefined) {
    const betas = String(headers['anthropic-beta'] ?? '');
    const need = body.fallbacks === 'default' ? 'server-side-fallback-2026-07-01' : 'server-side-fallback-2026-06-01';
    if (!betas.split(',').map((s) => s.trim()).includes(need)) return `fallbacks: requires the "${need}" beta header`;
  }
  return null;
}

function usageFor(body, cached) {
  const system = typeof body.system === 'string' ? body.system : (body.system ?? []).map((b) => b.text).join('');
  const sysTokens = Math.ceil(system.length / 4);
  const msgTokens = Math.ceil(body.messages.map((m) => textOf(m.content)).join('').length / 4);
  const cacheable = Array.isArray(body.system) && body.system.some((b) => b.cache_control);
  return {
    input_tokens: msgTokens + (cacheable ? 0 : sysTokens),
    cache_creation_input_tokens: cacheable && !cached ? sysTokens : 0,
    cache_read_input_tokens: cacheable && cached ? sysTokens : 0,
    output_tokens: 0,
  };
}

function chunk(text) {
  // A few words per delta, like the real stream.
  return text.match(/\S+\s*/g)?.reduce((acc, w, i) => (i % 3 === 0 ? acc.push(w) : (acc[acc.length - 1] += w), acc), []) ?? [];
}

/**
 * @typedef {{ method: string, url: string, headers: Record<string, string | string[] | undefined>, body: any, kind: 'gate' | 'answer' }} MockRequest
 * @param {{ port?: number, host?: string, quiet?: boolean }} [options]
 * @returns {Promise<{ url: string, close: () => Promise<void>, requests: MockRequest[] }>}
 */
export async function startMockAnthropic({ port = 0, host = '127.0.0.1', quiet = true } = {}) {
  /** @type {MockRequest[]} */
  const requests = [];
  const seenSystems = new Set();
  let n = 0;

  const server = http.createServer((req, res) => {
    const timers = new Set();
    let closed = false;
    res.on('close', () => {
      closed = true;
      for (const t of timers) clearTimeout(t);
    });
    const later = (ms) =>
      new Promise((resolve) => {
        const t = setTimeout(() => (timers.delete(t), resolve()), ms);
        timers.add(t);
      });

    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const path = (req.url ?? '').split('?')[0];
      if (req.method !== 'POST' || path !== '/v1/messages') return apiError(res, 404, 'not_found_error', `Not found: ${req.method} ${path}`);
      if (!req.headers['x-api-key'] && !req.headers.authorization) {
        return apiError(res, 401, 'authentication_error', 'x-api-key header is required');
      }
      if (!req.headers['anthropic-version']) return apiError(res, 400, 'invalid_request_error', 'anthropic-version header is required');
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return apiError(res, 400, 'invalid_request_error', 'Request body is not valid JSON');
      }
      const isGate = !!body?.output_config?.format;
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: { ...req.headers }, body, kind: isGate ? 'gate' : 'answer' });
      const invalid = validate(body, req.headers);
      if (invalid) return apiError(res, 400, 'invalid_request_error', invalid);

      const last = textOf(body.messages.at(-1).content);
      const systemKey = JSON.stringify(body.system ?? '');
      const usage = usageFor(body, seenSystems.has(systemKey));
      seenSystems.add(systemKey);

      let text = DEFAULT_ANSWER;
      let stopReason = 'end_turn';
      let delay = 8;
      if (isGate) {
        if (last.includes('MOCK_GATE_ERROR')) return apiError(res, 500, 'api_error', 'Internal server error');
        await later(last.includes('MOCK_SLOW_GATE') ? 4000 : 30);
        if (closed) return;
        const verdict = GATE_TOKENS.find(([token]) => last.includes(token))?.[1] ?? 'ok';
        text = JSON.stringify({ verdict });
      } else if (last.includes('MOCK_ERROR')) {
        return apiError(res, 500, 'api_error', 'Internal server error');
      } else if (last.includes('MOCK_STICK')) {
        text = STICK_ANSWER;
      } else if (last.includes('MOCK_REFUSAL')) {
        text = 'Well, the thing about that is';
        stopReason = 'refusal';
      } else if (last.includes('MOCK_ECHO_ALL')) {
        const said = body.messages.filter((m) => m.role === 'user').map((m) => textOf(m.content));
        text = `Sure: ${said.join(' ').replace(/MOCK_ECHO_ALL/g, '').replace(/\s+/g, ' ').trim()}`;
      } else if (last.includes('MOCK_ECHO')) {
        text = `Sure, you said: ${last.replace(/MOCK_ECHO/g, '').trim()}.`;
      } else if (last.includes('MOCK_LONG')) {
        text = LONG_ANSWER;
      }
      if (!isGate && /MOCK_SLOW(?!_GATE)/.test(last)) delay = 300;

      const id = `msg_mock_${++n}`;
      const stopDetails = stopReason === 'refusal' ? { type: 'refusal', category: null, explanation: 'Mock refusal' } : null;
      usage.output_tokens = Math.ceil(text.length / 4) + 12;

      if (!body.stream) {
        const content = stopReason === 'refusal' ? [] : [{ type: 'thinking', thinking: '', signature: 'mock-signature' }, { type: 'text', text }];
        res.writeHead(200, { 'content-type': 'application/json', 'request-id': `req_${id}` });
        res.end(
          JSON.stringify({ id, type: 'message', role: 'assistant', model: body.model, content, stop_reason: stopReason, stop_sequence: null, stop_details: stopDetails, usage }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_${id}` });
      const send = (type, data) => !closed && res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', {
        message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } },
      });
      send('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'mock-signature' } });
      send('content_block_stop', { index: 0 });
      send('content_block_start', { index: 1, content_block: { type: 'text', text: '' } });
      for (const piece of chunk(text)) {
        await later(delay);
        if (closed) return;
        send('content_block_delta', { index: 1, delta: { type: 'text_delta', text: piece } });
      }
      send('content_block_stop', { index: 1 });
      send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null, stop_details: stopDetails }, usage: { output_tokens: usage.output_tokens } });
      send('message_stop', {});
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const url = `http://${host}:${address.port}`;
  if (!quiet) console.log(`Mock Anthropic API listening on ${url}`);
  return {
    url,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const i = process.argv.indexOf('--port');
  const port = i > 0 ? Number(process.argv[i + 1]) : 4545;
  startMockAnthropic({ port, quiet: false });
}
