/**
 * Podcast feeds for the radio, read on the server: a small, defensive RSS
 * reader (no XML library: only the handful of fields the radio shows), a
 * size- and time-limited fetch that stops reading once it has what it needs,
 * and an in-memory cache that serves stale data while it refreshes and never
 * lets a failed fetch wipe a good entry.
 */
import { site } from '../site';
import type { StationDef } from './stations';

export interface Episode {
  title: string;
  /** https enclosure URL, played directly by the browser. */
  audio: string;
  /** Seconds, when the feed says. */
  duration: number | null;
  /** ISO date, when the feed says. */
  published: string | null;
  /**
   * Whether the browser may read the audio cross-origin (every redirect hop
   * sends CORS headers). If so the page routes it through Web Audio; if not it
   * plays it in a plain element. Unknown (undefined) until probed.
   */
  cors?: boolean;
}

export interface Station {
  id: string;
  name: string;
  by: string;
  artwork: string | null;
  episode: Episode | null;
}

// ── Parsing ──────────────────────────────────────────────────────────────────

const MAX_TITLE = 200;
const MAX_URL = 2048;

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Text of an element's content: CDATA unwrapped, tags dropped, entities decoded, whitespace collapsed. */
export function textOf(raw: string): string {
  let s = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c: string) => c.replace(/&/g, '&amp;').replace(/</g, '&lt;'));
  s = s.replace(/<[^>]*>/g, ' ');
  return decodeEntities(s).replace(/\s+/g, ' ').trim();
}

function escapeTag(tag: string): string {
  return tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Content of the first <tag>…</tag> in `xml`, or null. */
export function element(xml: string, tag: string): string | null {
  const t = escapeTag(tag);
  const m = new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}\\s*>`, 'i').exec(xml);
  return m ? m[1] : null;
}

/** Attributes of the first <tag …> in `xml` (self-closing or not), or null. */
export function attributes(xml: string, tag: string): Record<string, string> | null {
  const m = new RegExp(`<${escapeTag(tag)}(\\s[^>]*?)?/?>`, 'i').exec(xml);
  if (!m) return null;
  const attrs: Record<string, string> = {};
  for (const a of (m[1] ?? '').matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? '');
  }
  return attrs;
}

/** "3600", "60:00", "1:00:00" (or "1:00:00.5") in seconds; null when unreadable. */
export function parseDuration(raw: string | null): number | null {
  if (!raw) return null;
  const s = raw.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s)) || null;
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.\d+)?$/.exec(s);
  if (!m) return null;
  const total = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return total || null;
}

/** An https URL no longer than MAX_URL, else null. */
export function safeHttpsUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (s.length > MAX_URL) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

export interface FeedItem extends Episode {
  guid: string | null;
  /** itunes:episodeType: full, trailer or bonus. */
  type: string | null;
  /** Milliseconds since the epoch, NaN when unknown. */
  time: number;
}

/** One <item>'s fields; null when it has no playable https audio enclosure. */
export function parseItem(xml: string): FeedItem | null {
  const enc = attributes(xml, 'enclosure');
  const audio = safeHttpsUrl(enc?.url);
  if (!audio) return null;
  const type = enc?.type?.toLowerCase() ?? '';
  if (type && !type.startsWith('audio/')) return null;
  const titleRaw = element(xml, 'title') ?? element(xml, 'itunes:title');
  const title = titleRaw ? textOf(titleRaw).slice(0, MAX_TITLE) : '';
  if (!title) return null;
  const pub = element(xml, 'pubDate');
  const time = pub ? Date.parse(textOf(pub)) : NaN;
  const guid = element(xml, 'guid');
  const epType = element(xml, 'itunes:episodeType');
  return {
    title,
    audio,
    duration: parseDuration(element(xml, 'itunes:duration') && textOf(element(xml, 'itunes:duration')!)),
    published: Number.isFinite(time) ? new Date(time).toISOString() : null,
    guid: guid ? textOf(guid) : null,
    type: epType ? textOf(epType).toLowerCase() : null,
    time,
  };
}

/** Every complete <item> in `xml`, in feed order. */
export function parseItems(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item\s*>/gi)) {
    const item = parseItem(m[0]);
    if (item) items.push(item);
  }
  return items;
}

export function matchesPin(item: FeedItem, pin: NonNullable<StationDef['pin']>): boolean {
  if (pin.guid && item.guid === pin.guid) return true;
  return !!pin.title && pin.title.test(item.title);
}

/**
 * The episode a station plays: the pinned one, or the newest full episode
 * (trailers only if there's nothing else). Feeds are usually newest-first,
 * but not always, so it goes by date.
 */
export function pickEpisode(items: FeedItem[], pin?: StationDef['pin']): FeedItem | null {
  if (pin) return items.find((i) => pin.guid && i.guid === pin.guid) ?? items.find((i) => matchesPin(i, pin)) ?? null;
  const full = items.filter((i) => i.type !== 'trailer');
  const pool = full.length ? full : items;
  let best: FeedItem | null = null;
  for (const item of pool) {
    if (!best || (Number.isFinite(item.time) && !(item.time <= best.time))) best = item;
  }
  return best;
}

function toEpisode(i: FeedItem): Episode {
  // Picks fields explicitly: FeedItem's extras (guid, time…) stay on the server.
  return { title: i.title, audio: i.audio, duration: i.duration, published: i.published };
}

// ── Fetching ─────────────────────────────────────────────────────────────────

export interface FetchLimits {
  /** Give up on the whole request after this long. */
  timeoutMs: number;
  /** Stop reading after this many bytes. */
  maxBytes: number;
  /** For the newest episode: stop once this many items have been read. */
  enoughItems: number;
}

export const FEED_LIMITS: FetchLimits = { timeoutMs: 10_000, maxBytes: 12 * 1024 * 1024, enoughItems: 10 };

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const USER_AGENT = `personal-site-radio/1.0 (+${site.profile.url}/fun/podcasts/)`;

/**
 * Reads a station's feed and picks its episode. The body streams in and
 * reading stops as soon as the answer is known (the newest episodes come
 * first in almost every feed, and some feeds are many megabytes).
 */
export async function fetchEpisode(def: StationDef, fetcher: Fetcher = fetch, limits: FetchLimits = FEED_LIMITS): Promise<Episode> {
  const signal = AbortSignal.timeout(limits.timeoutMs);
  const res = await fetcher(def.feed, {
    signal,
    redirect: 'follow',
    headers: { accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.1', 'user-agent': USER_AGENT },
  });
  if (!res.ok || !res.body) throw new Error(`feed ${def.id}: HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limits.maxBytes * 4) throw new Error(`feed ${def.id}: too large`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let scanned = 0; // text before this index holds no unread complete item
  const items: FeedItem[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
      // Parse the items completed by this chunk.
      const re = /<item[\s>][\s\S]*?<\/item\s*>/gi;
      re.lastIndex = scanned;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        const item = parseItem(m[0]);
        if (item) items.push(item);
        scanned = re.lastIndex;
      }
      // Keep only the unparsed tail (an item still arriving).
      text = text.slice(scanned);
      scanned = 0;
      if (def.pin ? items.some((i) => matchesPin(i, def.pin!)) : items.length >= limits.enoughItems) break;
      if (bytes > limits.maxBytes) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const picked = pickEpisode(items, def.pin);
  if (!picked) throw new Error(`feed ${def.id}: no playable episode`);
  return toEpisode(picked);
}

/** The origin the page is served from, sent when probing CORS (hosts that echo it answer as they would the browser). */
export const PROBE_ORIGIN = site.profile.url;

/**
 * Some audio CDNs answer browsers differently from other clients (simplecast
 * leaves out CORS headers for anything that looks like a browser), so the
 * probe introduces itself like one.
 */
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/**
 * Hosts whose CORS headers come and go between requests (simplecast's audio
 * CDN sends them to some clients and edges but not others, seen in testing).
 * Audio that passes through one is played without Web Audio, so the page
 * never depends on a header that might not be there.
 */
const UNRELIABLE_CORS = [/(^|\.)simplecastaudio\.com$/i];

/**
 * Follows an audio URL's redirects the way a browser's <audio crossorigin>
 * would and reports whether every hop allows a cross-origin read. Stops
 * reading at once.
 */
export async function probeCors(url: string, fetcher: Fetcher = fetch, origin = PROBE_ORIGIN, timeoutMs = 6000): Promise<boolean> {
  const signal = AbortSignal.timeout(timeoutMs);
  let next = url;
  for (let hop = 0; hop < 10; hop++) {
    if (UNRELIABLE_CORS.some((re) => re.test(new URL(next).hostname))) return false;
    const res = await fetcher(next, { signal, redirect: 'manual', headers: { origin, range: 'bytes=0-', accept: '*/*', 'user-agent': BROWSER_UA } });
    void res.body?.cancel().catch(() => {});
    const allow = res.headers.get('access-control-allow-origin');
    if (allow !== '*' && allow !== origin) return false;
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      const to = loc ? safeHttpsUrl(new URL(loc, next).href) : null;
      if (!to) return false;
      next = to;
      continue;
    }
    return res.ok;
  }
  return false;
}

/** Show artwork from Apple's directory: one lookup for every show, small square JPEGs. */
export async function fetchArtwork(ids: number[], fetcher: Fetcher = fetch, timeoutMs = 8000): Promise<Map<number, string>> {
  const res = await fetcher(`https://itunes.apple.com/lookup?id=${ids.join(',')}&entity=podcast`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
  });
  if (!res.ok) throw new Error(`artwork: HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 512 * 1024) throw new Error('artwork: too large');
  const data = JSON.parse(text) as { results?: { collectionId?: unknown; artworkUrl600?: unknown }[] };
  const out = new Map<number, string>();
  for (const r of data.results ?? []) {
    if (typeof r.collectionId !== 'number' || typeof r.artworkUrl600 !== 'string') continue;
    const url = safeHttpsUrl(r.artworkUrl600.replace(/\/\d+x\d+bb\.(jpe?g|png|webp)$/i, '/300x300bb.jpg'));
    if (url && /(^|\.)mzstatic\.com$/i.test(new URL(url).hostname)) out.set(r.collectionId, url);
  }
  return out;
}

// ── Cache ────────────────────────────────────────────────────────────────────

export interface CacheOptions {
  /** Entries younger than this are served without a refresh. */
  freshMs: number;
  /** After a failure, wait this long before trying that feed again. */
  retryMs: number;
  now: () => number;
}

interface Entry<T> {
  value: T | null;
  at: number; // when `value` was fetched
  failedAt: number; // last failure, 0 if none
  pending: Promise<void> | null;
}

/**
 * Keyed stale-while-revalidate cache. `get` returns what it has (possibly
 * stale) and starts a refresh in the background; only an empty entry makes
 * the caller wait. A failed load keeps the previous value.
 */
export class SwrCache<T> {
  private entries = new Map<string, Entry<T>>();
  private load: (key: string) => Promise<T>;
  private opts: CacheOptions;
  private onError: (key: string, err: unknown) => void;

  constructor(load: (key: string) => Promise<T>, opts: CacheOptions, onError: (key: string, err: unknown) => void = () => {}) {
    this.load = load;
    this.opts = opts;
    this.onError = onError;
  }

  private entry(key: string): Entry<T> {
    let e = this.entries.get(key);
    if (!e) this.entries.set(key, (e = { value: null, at: 0, failedAt: 0, pending: null }));
    return e;
  }

  private refresh(key: string, e: Entry<T>): Promise<void> {
    e.pending ??= this.load(key)
      .then(
        (value) => {
          e.value = value;
          e.at = this.opts.now();
          e.failedAt = 0;
        },
        (err) => {
          e.failedAt = this.opts.now();
          this.onError(key, err);
        },
      )
      .finally(() => {
        e.pending = null;
      });
    return e.pending;
  }

  /** The cached value, refreshing if stale. Waits (up to `waitMs`) only when there's nothing cached. */
  async get(key: string, waitMs = Infinity): Promise<T | null> {
    const e = this.entry(key);
    const now = this.opts.now();
    const stale = !e.value || now - e.at >= this.opts.freshMs;
    const coolingDown = e.failedAt > 0 && now - e.failedAt < this.opts.retryMs;
    if (stale && !coolingDown) void this.refresh(key, e);
    if (e.value || !e.pending) return e.value;
    if (waitMs === Infinity) await e.pending;
    else await Promise.race([e.pending, new Promise((r) => setTimeout(r, waitMs))]);
    return e.value;
  }

  /** Test helper: the entry's bookkeeping. */
  peek(key: string): { value: T | null; at: number; failedAt: number; loading: boolean } | undefined {
    const e = this.entries.get(key);
    return e && { value: e.value, at: e.at, failedAt: e.failedAt, loading: !!e.pending };
  }
}

export const HOUR = 3600_000;

export interface RadioOptions {
  fetcher?: Fetcher;
  now?: () => number;
  /** How long a request may wait for feeds that have never loaded. */
  waitMs?: number;
  log?: (event: string, detail: Record<string, unknown>) => void;
}

/** The stations with their current episodes, from a shared cache. */
export function createRadio(stations: readonly StationDef[], opts: RadioOptions = {}) {
  const fetcher = opts.fetcher ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const byId = new Map(stations.map((s) => [s.id, s]));
  const episodes = new SwrCache<Episode>(
    async (id) => {
      const def = byId.get(id)!;
      // One quick retry: a dropped connection shouldn't cost a station five minutes.
      const episode = await fetchEpisode(def, fetcher).catch(() => new Promise((r) => setTimeout(r, 500)).then(() => fetchEpisode(def, fetcher)));
      episode.cors = await probeCors(episode.audio, fetcher).catch((err) => {
        log('cors_probe_failed', { station: id, error: String((err as Error)?.message ?? err) });
        return undefined;
      });
      return episode;
    },
    { freshMs: 6 * HOUR, retryMs: 5 * 60_000, now },
    (id, err) => log('feed_failed', { station: id, error: String((err as Error)?.message ?? err) }),
  );
  const artwork = new SwrCache<Map<number, string>>(
    () => fetchArtwork(stations.map((s) => s.appleId), fetcher),
    { freshMs: 24 * HOUR, retryMs: 15 * 60_000, now },
    (_, err) => log('artwork_failed', { error: String((err as Error)?.message ?? err) }),
  );

  return {
    async list(): Promise<Station[]> {
      const waitMs = opts.waitMs ?? 8000;
      const [art, eps] = await Promise.all([artwork.get('all', waitMs), Promise.all(stations.map((s) => episodes.get(s.id, waitMs)))]);
      return stations.map((s, i) => ({ id: s.id, name: s.name, by: s.by, artwork: art?.get(s.appleId) ?? null, episode: eps[i] }));
    },
    episodes,
    artwork,
  };
}
