/**
 * The curtain. While the site is still being worked on, everyone but its owner
 * gets one page whatever address they ask for: "Still cooking. Come back
 * soon." (src/pages/soon.astro, the same pane of dark glass as About).
 * server.mjs asks `decide` about every request before anything is served.
 *
 * Whether the curtain is down, and the words on it, are in teaser.json beside
 * this file. The owner gets past it with a link that carries a key,
 * /?preview=<key>: that leaves a cookie, and from then on that browser is
 * served the site itself. Only the key's hash is kept (in teaser.json), never
 * the key. /?preview=off drops the cookie again, to see what everyone else sees.
 *
 * What anyone may still have while the curtain is down: the health checks, the
 * icon (all the teaser page needs: its styles are in it), robots.txt, and the
 * one address under /llm/ that ElevenLabs' servers call with a secret of their
 * own. Everything else is the teaser (for a page) or nothing at all (a picture,
 * a feed, a script, the API).
 *
 * In the environment: TEASER=on|off overrides teaser.json (the tests use it, and
 * it lifts the curtain without a commit); TEASER_KEY sets the key itself.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';

/** The name of the address parameter that carries the key, and of the cookie it leaves. */
export const PARAM = 'preview';
export const COOKIE = 'preview';
/** How long a browser that was let in stays let in (seconds): a year. */
export const COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
/** For search engines and other machines told "not now": when to look again (seconds). */
export const RETRY_AFTER = 3600;

const KEY = /^[A-Za-z0-9_-]{16,128}$/;
const HASH = /^[0-9a-f]{64}$/;
/** What anyone may have while the curtain is down: these addresses, exactly as written here. */
const OPEN = /^\/(?:llm\/v1\/chat\/completions\/?|api\/health\/?|healthz|favicon\.svg|robots\.txt)$/;

/**
 * @typedef {{ on: boolean, keyHash: string }} Teaser  Whether the curtain is down, and the hash of the key that gets past it ('' for none).
 * @typedef {{ action: 'pass', owner?: boolean }
 *   | { action: 'teaser', status: 200 | 503 }
 *   | { action: 'deny', status: 403 | 404 }
 *   | { action: 'unlock', location: string, key: string }
 *   | { action: 'lock', location: string }} Verdict
 */

/** @param {string} key */
export const hashKey = (key) => createHash('sha256').update(String(key)).digest('hex');

/**
 * The curtain's settings: teaser.json, and the environment over it.
 * @param {Record<string, string | undefined>} [env]
 * @param {string | URL} [file]
 * @returns {Teaser}
 */
export function readTeaser(env = process.env, file = new URL('./teaser.json', import.meta.url)) {
  /** @type {{ on?: unknown, keyHash?: unknown }} */
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {};
  } catch {
    // No file (or not JSON): no curtain, unless the environment asks for one.
  }
  const flag = String(env.TEASER ?? '').trim().toLowerCase();
  const on = flag ? ['on', '1', 'true', 'yes'].includes(flag) : saved.on === true;
  const key = String(env.TEASER_KEY ?? '').trim();
  const keyHash = KEY.test(key) ? hashKey(key) : typeof saved.keyHash === 'string' && HASH.test(saved.keyHash) ? saved.keyHash : '';
  return { on, keyHash };
}

/** Whether `key` is the key whose hash is `keyHash`. */
function opens(key, keyHash) {
  if (!keyHash || typeof key !== 'string' || !KEY.test(key)) return false;
  return timingSafeEqual(Buffer.from(hashKey(key), 'hex'), Buffer.from(keyHash, 'hex'));
}

/** The name of one "name=value" of a query, as written in an address. */
function name(part) {
  const raw = part.split('=')[0].replace(/\+/g, ' ');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** One cookie's value out of a Cookie header. */
function cookieValue(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/**
 * What to do with a request.
 *   pass     serve it as ever: the curtain is up, or this browser holds the key (`owner`), or it is
 *            one of the few things anyone may have
 *   teaser   the teaser page: 200 at the front door, 503 ("not now, come back") anywhere else
 *   deny     not a page, and not for anyone outside: 403 for the API, 404 for a file
 *   unlock   the address carried the right key: leave the cookie and go on to `location`
 *   lock     ?preview=off: drop the cookie and go on to `location`
 * @param {{ method?: string, url?: string, cookie?: string }} request
 * @param {Teaser} teaser
 * @returns {Verdict}
 */
export function decide({ method = 'GET', url = '/', cookie }, teaser) {
  if (!teaser.on) return { action: 'pass' };
  let at;
  try {
    at = new URL(url, 'http://site.invalid');
  } catch {
    return { action: 'teaser', status: 503 };
  }
  const reading = method === 'GET' || method === 'HEAD';
  const given = at.searchParams.get(PARAM);
  if (reading && given !== null) {
    // Where the request was going, without the key: always a path of this site, whatever the
    // address was made to look like, and the rest of its query as it was written.
    const rest = at.search
      .slice(1)
      .split('&')
      .filter((part) => part && name(part) !== PARAM);
    const location = `/${at.pathname.replace(/^\/+/, '')}${rest.length ? `?${rest.join('&')}` : ''}`;
    if (given === 'off') return { action: 'lock', location };
    if (opens(given, teaser.keyHash)) return { action: 'unlock', location, key: given };
    // (A wrong key is no key.)
  }
  if (opens(cookieValue(cookie, COOKIE), teaser.keyHash)) return { action: 'pass', owner: true };

  const path = at.pathname;
  if (OPEN.test(path)) return { action: 'pass' };
  if (path.startsWith('/api/')) return { action: 'deny', status: 403 };
  // A page is anything without a file's ending. Nothing else is given out.
  if (reading && !/\.[A-Za-z0-9]+$/.test(path)) return { action: 'teaser', status: path === '/' ? 200 : 503 };
  return { action: 'deny', status: 404 };
}
