import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { COOKIE, PARAM, decide, hashKey, readTeaser } from '../../teaser.mjs';

const KEY = 'a-key-for-the-owner-0123';
const down = { on: true, keyHash: hashKey(KEY) };
const up = { on: false, keyHash: hashKey(KEY) };
const get = (url: string, cookie?: string) => decide({ method: 'GET', url, cookie }, down);

describe('the curtain: who gets what', () => {
  it('up, everything is served as ever, and a key in the address means nothing', () => {
    for (const url of ['/', '/about/', '/office/desk-day-1920.avif?v=0dc8e4fc', '/api/talk/session/', `/?${PARAM}=${KEY}`, `/?${PARAM}=off`]) {
      expect(decide({ method: 'GET', url }, up)).toEqual({ action: 'pass' });
      expect(decide({ method: 'POST', url }, up)).toEqual({ action: 'pass' });
    }
  });

  it('down, a visitor gets the teaser for any page: at the front door as a page, anywhere else as "not now"', () => {
    expect(get('/')).toEqual({ action: 'teaser', status: 200 });
    expect(get('/?utm_source=x')).toEqual({ action: 'teaser', status: 200 });
    for (const url of ['/about/', '/about', '/fun/', '/fun/journal/', '/fun/journal/?embed', '/fun/journal/admin/', '/archive/some-post/', '/soon/', '/no/such/page', '/.well-known/anything']) {
      expect(get(url)).toEqual({ action: 'teaser', status: 503 });
      expect(decide({ method: 'HEAD', url }, down)).toEqual({ action: 'teaser', status: 503 });
    }
  });

  it('down, nothing else of the site is given out: not a picture, a feed or a script, and not the API', () => {
    for (const url of ['/office/desk-day-1920.avif?v=0dc8e4fc', '/office/books/dune.webp', '/face/atlas.webp', '/me.jpg', '/images/a-post/chart.png', '/rss.xml', '/sitemap-index.xml', '/sitemap-0.xml', '/theme.js', '/talk/worklet.js', '/404.html']) {
      expect(get(url)).toEqual({ action: 'deny', status: 404 });
    }
    for (const url of ['/api/talk/session/', '/api/talk/text', '/api/journal/entries/', '/api/journal/admin/entries/', '/api/radio/stations/', '/api/health/extra']) {
      expect(get(url)).toEqual({ action: 'deny', status: 403 });
      expect(decide({ method: 'POST', url }, down)).toEqual({ action: 'deny', status: 403 });
    }
    // A page is read, not written to.
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) expect(decide({ method, url: '/' }, down)).toEqual({ action: 'deny', status: 404 });
  });

  it('down, anyone may still have the icon, the health checks, robots.txt, and the door ElevenLabs knocks at', () => {
    for (const url of ['/favicon.svg', '/robots.txt', '/healthz', '/api/health', '/api/health/', '/api/health?x=1', '/llm/v1/chat/completions', '/llm/v1/chat/completions/']) {
      expect(get(url)).toEqual({ action: 'pass' });
    }
    expect(decide({ method: 'POST', url: '/llm/v1/chat/completions' }, down)).toEqual({ action: 'pass' });
    // Only those, exactly: a name that begins like one of them is not one of them, nor is anything beside them.
    expect(get('/robots.txt.bak')).toEqual({ action: 'deny', status: 404 });
    expect(get('/favicon.svg/x')).toEqual({ action: 'teaser', status: 503 });
    expect(get('/api/healthy')).toEqual({ action: 'deny', status: 403 });
    expect(get('/llm/v1/models')).toEqual({ action: 'teaser', status: 503 });
    expect(get('/llm/v1/chat/completions/extra.json')).toEqual({ action: 'deny', status: 404 });
    // The site's scripts and styles are the site's: the teaser has its own inside it.
    for (const url of ['/_astro/index.abc123.js', '/_astro/global.abc123.css', '/_astro/fraunces-latin.woff2']) expect(get(url)).toEqual({ action: 'deny', status: 404 });
  });

  it('down, an address dressed up as one that is open is still what it is', () => {
    // However the dots and slashes are written, what counts is the path the address comes to.
    for (const url of ['/api/health/../talk/session/', '/api/health/%2e%2e/journal/entries/', '/robots.txt/../me.jpg', '/favicon.svg/../office/desk-day-1920.avif', '/healthz/../rss.xml']) {
      expect(get(url).action).toBe('deny');
    }
    for (const url of ['/favicon.svg%2F..%2Fme.jpg', '/api/health%2F..%2Ftalk%2Fsession', '/robots.txt%00.jpg', '/FAVICON.SVG', '/api/health/x']) {
      expect(get(url).action).not.toBe('pass');
    }
  });
});

describe('the curtain: the key', () => {
  it('the right key in the address leaves the cookie and goes on to where the request was going, without the key', () => {
    expect(get(`/?${PARAM}=${KEY}`)).toEqual({ action: 'unlock', location: '/', key: KEY });
    expect(get(`/fun/journal/?embed&${PARAM}=${KEY}`)).toEqual({ action: 'unlock', location: '/fun/journal/?embed', key: KEY });
    expect(get(`/about/?a=1&${PARAM}=${KEY}&b=two%20words`)).toEqual({ action: 'unlock', location: '/about/?a=1&b=two%20words', key: KEY });
    expect(decide({ method: 'HEAD', url: `/?${PARAM}=${KEY}` }, down)).toEqual({ action: 'unlock', location: '/', key: KEY });
    // Even where a visitor would get nothing.
    expect(get(`/me.jpg?${PARAM}=${KEY}`)).toEqual({ action: 'unlock', location: '/me.jpg', key: KEY });
  });

  it('a wrong key is no key', () => {
    for (const wrong of ['', 'nope', KEY.slice(0, -1), `${KEY}x`, KEY.toUpperCase(), hashKey(KEY), 'a key with spaces 0123456789', '../../etc/passwd-0123456789']) {
      expect(get(`/?${PARAM}=${encodeURIComponent(wrong)}`)).toEqual({ action: 'teaser', status: 200 });
      expect(get('/', `${COOKIE}=${wrong}`)).toEqual({ action: 'teaser', status: 200 });
    }
    // And it cannot be written with: a key is only read from the address of a page being fetched.
    expect(decide({ method: 'POST', url: `/api/journal/entries/?${PARAM}=${KEY}` }, down)).toEqual({ action: 'deny', status: 403 });
  });

  it('a browser that holds the key is served the site itself, all of it', () => {
    const cookie = `theme=dark; ${COOKIE}=${KEY}; other=1`;
    for (const url of ['/', '/about/', '/fun/journal/?embed', '/office/desk-day-1920.avif?v=0dc8e4fc', '/rss.xml', '/soon/']) expect(get(url, cookie)).toEqual({ action: 'pass', owner: true });
    for (const method of ['POST', 'PUT']) expect(decide({ method, url: '/api/journal/entries/', cookie }, down)).toEqual({ action: 'pass', owner: true });
    expect(get('/', `${COOKIE}=${KEY}`)).toEqual({ action: 'pass', owner: true });
    expect(get('/', ` ${COOKIE} = ${KEY} `)).toEqual({ action: 'pass', owner: true });
    // Another cookie that only ends in its name is not it.
    expect(get('/', `not${COOKIE}=${KEY}`)).toEqual({ action: 'teaser', status: 200 });
  });

  it('?preview=off drops the cookie again, whoever asks', () => {
    expect(get(`/?${PARAM}=off`, `${COOKIE}=${KEY}`)).toEqual({ action: 'lock', location: '/' });
    expect(get(`/about/?${PARAM}=off&x=1`)).toEqual({ action: 'lock', location: '/about/?x=1' });
  });

  it('where it goes on to is always a path of this site', () => {
    for (const url of [`//evil.example/?${PARAM}=off`, `/\\evil.example/?${PARAM}=off`, `///evil.example?${PARAM}=${KEY}`, `http://evil.example/?${PARAM}=off`, `/%2F%2Fevil.example?${PARAM}=off`]) {
      const verdict = decide({ method: 'GET', url }, down) as { location: string };
      expect(verdict.location).toMatch(/^\/(?!\/)/);
      expect(new URL(verdict.location, 'https://sarwech.com').origin).toBe('https://sarwech.com');
    }
  });

  it('with no key set, nobody gets past', () => {
    const shut = { on: true, keyHash: '' };
    expect(decide({ url: `/?${PARAM}=${KEY}` }, shut)).toEqual({ action: 'teaser', status: 200 });
    expect(decide({ url: '/', cookie: `${COOKIE}=${KEY}` }, shut)).toEqual({ action: 'teaser', status: 200 });
    expect(decide({ url: '/', cookie: `${COOKIE}=` }, shut)).toEqual({ action: 'teaser', status: 200 });
  });

  it('an address that is not one gets the teaser, not an error', () => {
    expect(decide({ url: 'http://[' }, down)).toEqual({ action: 'teaser', status: 503 });
    expect(decide({}, down)).toEqual({ action: 'teaser', status: 200 });
  });
});

describe('the curtain: its settings', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
  });
  async function file(content: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'teaser-test-'));
    dirs.push(dir);
    const f = path.join(dir, 'teaser.json');
    await fs.writeFile(f, content);
    return f;
  }
  const hash = hashKey(KEY);

  it('teaser.json says whether it is down, and holds the hash of the key', async () => {
    expect(readTeaser({}, await file(JSON.stringify({ on: true, keyHash: hash })))).toEqual({ on: true, keyHash: hash });
    expect(readTeaser({}, await file(JSON.stringify({ on: false, keyHash: hash })))).toEqual({ on: false, keyHash: hash });
    // Only `true` is down; anything that is not a hash is no key.
    expect(readTeaser({}, await file(JSON.stringify({ on: 'yes', keyHash: KEY })))).toEqual({ on: false, keyHash: '' });
    expect(readTeaser({}, await file('not json'))).toEqual({ on: false, keyHash: '' });
    expect(readTeaser({}, await file('null'))).toEqual({ on: false, keyHash: '' });
    expect(readTeaser({}, path.join(os.tmpdir(), 'no-such-teaser.json'))).toEqual({ on: false, keyHash: '' });
  });

  it('the environment wins: TEASER raises or lowers it, TEASER_KEY sets the key', async () => {
    const saved = await file(JSON.stringify({ on: true, keyHash: hash }));
    for (const off of ['off', 'OFF', '0', 'false', 'no', 'anything else']) expect(readTeaser({ TEASER: off }, saved).on).toBe(false);
    const lifted = await file(JSON.stringify({ on: false, keyHash: hash }));
    for (const on of ['on', 'ON', ' on ', '1', 'true', 'yes']) expect(readTeaser({ TEASER: on }, lifted).on).toBe(true);
    expect(readTeaser({ TEASER: '' }, saved).on).toBe(true);
    const other = 'another-key-0123456789';
    expect(readTeaser({ TEASER_KEY: other }, saved)).toEqual({ on: true, keyHash: hashKey(other) });
    // A key too short to be one is not used: the saved one stands.
    expect(readTeaser({ TEASER_KEY: 'short' }, saved).keyHash).toBe(hash);
  });

  it("the site's own teaser.json is well formed: the words, and a hash (or none yet), never a key", async () => {
    const own = JSON.parse(await fs.readFile(new URL('../../teaser.json', import.meta.url), 'utf8'));
    expect(typeof own.on).toBe('boolean');
    expect(own.title).toBeTruthy();
    expect(own.keyHash).toMatch(/^(|[0-9a-f]{64})$/);
    expect(Object.keys(own).sort()).toEqual(['keyHash', 'line', 'on', 'title']);
  });
});
