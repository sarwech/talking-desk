/**
 * Unit tests for the HTTP edge helpers (src/lib/talk/http.ts) and the shared
 * runtime (src/lib/talk/runtime.ts). No build or server needed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { bearerMatches, isHttps, json, methodNotAllowed, originAllowed, readJson } from '../../src/lib/talk/http';
import { ConversationTurns, createRuntime, runtime, setRuntime } from '../../src/lib/talk/runtime';

function req(headers: Record<string, string>, body?: BodyInit, url = 'http://localhost:8080/api/x/') {
  return new Request(url, { method: body === undefined ? 'GET' : 'POST', headers, body, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) } as RequestInit);
}

describe('json / methodNotAllowed', () => {
  it('is never cached', async () => {
    const res = json(418, { a: 1 }, { 'x-extra': 'y' });
    expect(res.status).toBe(418);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('x-extra')).toBe('y');
    expect(await res.json()).toEqual({ a: 1 });
    const m = methodNotAllowed(['GET', 'HEAD']);
    expect(m.status).toBe(405);
    expect(m.headers.get('allow')).toBe('GET, HEAD');
  });
});

describe('originAllowed', () => {
  const allowed = ['https://sarwech.com', 'http://localhost:4321'];
  it('matches exactly, ignoring case and a trailing slash', () => {
    expect(originAllowed(req({ origin: 'https://sarwech.com' }), allowed)).toBe(true);
    expect(originAllowed(req({ origin: 'HTTPS://Sarwech.com/' }), allowed)).toBe(true);
    expect(originAllowed(req({ origin: 'https://sarwech.com.evil.io' }), allowed)).toBe(false);
    expect(originAllowed(req({ origin: 'http://sarwech.com' }), allowed)).toBe(false);
    expect(originAllowed(req({ origin: 'null' }), allowed)).toBe(false);
  });
  it('treats a missing Origin as refused unless the route is server-to-server', () => {
    expect(originAllowed(req({}), allowed)).toBe(false);
    expect(originAllowed(req({}), allowed, { optional: true })).toBe(true);
    expect(originAllowed(req({ origin: 'https://evil.io' }), allowed, { optional: true })).toBe(false);
  });
});

describe('isHttps', () => {
  it('follows the Origin, then the proxy header', () => {
    expect(isHttps(req({ origin: 'https://sarwech.com' }))).toBe(true);
    expect(isHttps(req({ origin: 'http://localhost:4321', 'x-forwarded-proto': 'https' }))).toBe(false);
    expect(isHttps(req({ 'x-forwarded-proto': 'https, http' }))).toBe(true);
    expect(isHttps(req({}))).toBe(false);
  });
});

describe('readJson', () => {
  it('parses a body within the limit', async () => {
    expect(await readJson(req({}, '{"mode":"text"}'), 100)).toEqual({ ok: true, value: { mode: 'text' } });
  });
  it('answers 413 from Content-Length without reading', async () => {
    const r = await readJson(req({ 'content-length': '5000' }, 'x'.repeat(5000)), 100);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(413);
  });
  it('answers 413 for a streamed body that grows past the limit', async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(new TextEncoder().encode('x'.repeat(64)));
        if (pulls > 100) c.close();
      },
    });
    const r = await readJson(req({}, stream), 200);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(413);
    expect(pulls).toBeLessThan(10); // stopped early
  });
  it('answers 400 for invalid JSON or no body', async () => {
    for (const r of [await readJson(req({}, '{nope'), 100), await readJson(req({}), 100)]) {
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.response.status).toBe(400);
        expect(await r.response.json()).toEqual({ reason: 'bad_request' });
      }
    }
  });
});

describe('bearerMatches', () => {
  it('accepts only the exact secret', () => {
    expect(bearerMatches('Bearer s3cret', 's3cret')).toBe(true);
    expect(bearerMatches('bearer s3cret', 's3cret')).toBe(true);
    expect(bearerMatches('Bearer   s3cret  ', 's3cret')).toBe(true);
    expect(bearerMatches('Bearer s3cre', 's3cret')).toBe(false);
    expect(bearerMatches('Bearer s3cret-and-more', 's3cret')).toBe(false);
    expect(bearerMatches('s3cret', 's3cret')).toBe(false);
    expect(bearerMatches('Basic s3cret', 's3cret')).toBe(false);
    expect(bearerMatches('Bearer a b', 'a b')).toBe(false);
  });
  it('refuses everything when no secret is configured', () => {
    expect(bearerMatches('Bearer ', undefined)).toBe(false);
    expect(bearerMatches('Bearer undefined', undefined)).toBe(false);
    expect(bearerMatches(null, 's3cret')).toBe(false);
  });
});

describe('ConversationTurns', () => {
  it('counts turns, but not a retried request with the same history', () => {
    const c = new ConversationTurns();
    expect(c.count('a', 1, 'hello', 0)).toBe(1);
    expect(c.count('a', 1, 'hello', 1)).toBe(1); // ElevenLabs retry
    expect(c.count('a', 2, 'hello', 2)).toBe(2); // the visitor asked the same thing again
    expect(c.count('a', 3, 'next', 3)).toBe(3);
    expect(c.count('b', 1, 'hello', 4)).toBe(1);
  });
  it('remembers deadlines and forgets idle conversations', () => {
    const c = new ConversationTurns({ ttlMs: 1000 });
    c.setDeadline('a', 5000, 0);
    expect(c.deadline('a')).toBe(5000);
    c.count('b', 1, 'x', 900);
    c.prune(1500);
    expect(c.deadline('a')).toBeUndefined();
    expect(c.size).toBe(1);
  });
  it('is bounded, dropping the least recently seen', () => {
    const c = new ConversationTurns({ max: 2 });
    c.count('a', 1, 'x', 0);
    c.count('b', 1, 'x', 1);
    c.count('a', 2, 'y', 2); // touch a
    c.count('c', 1, 'x', 3); // evicts b
    expect(c.size).toBe(2);
    expect(c.count('a', 2, 'y', 4)).toBe(2);
    expect(c.count('b', 1, 'x', 5)).toBe(1);
  });
});

describe('runtime', () => {
  afterEach(() => setRuntime());

  it('builds everything from env, with a client only when there is a key', () => {
    const bare = createRuntime({});
    expect(bare.client).toBeUndefined();
    expect(bare.config.talkSeconds).toBe(86_400);
    expect(bare.config.maxTurns).toBe(10);
    const rt = createRuntime({ ANTHROPIC_API_KEY: 'k', TALK_SECONDS: '60' });
    expect(rt.client).toBeDefined();
    expect(rt.config.talkSeconds).toBe(60);
  });

  it('is one shared instance per process', () => {
    setRuntime();
    expect(runtime()).toBe(runtime());
    const custom = createRuntime({ TALK_MAX_TURNS: '7' });
    setRuntime(custom);
    expect(runtime().config.maxTurns).toBe(7);
  });
});
