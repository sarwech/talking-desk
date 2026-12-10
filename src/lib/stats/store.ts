/**
 * Visits, counted without cookies and without keeping anyone's address.
 *
 * Each event is one line in its day's file, <dir>/<YYYY-MM-DD>.ndjson (UTC). A visitor is a hash of
 * their address and browser with a salt that lives one day (<dir>/salt-<day>; older salts are
 * deleted), so a visitor is the same visitor all day, and after that can't be told apart from
 * anyone else or followed from one day to the next. The address itself is never written.
 *
 * The folder: STATS_DIR, or `stats` inside JOURNAL_DIR (on most hosts, a persistent volume). With neither, nothing
 * is kept (a local run).
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const EVENT_NAMES = ['view', 'open', 'ask', 'question', 'heard', 'cut', 'menu', 'station', 'book', 'note', 'unavailable'] as const;
export type EventName = (typeof EVENT_NAMES)[number];
export const DEVICES = ['phone', 'tablet', 'desktop'] as const;
export type Device = (typeof DEVICES)[number];

export interface StatEvent {
  /** When (ms). */
  ts: number;
  /** The visitor, for this day only. */
  v: string;
  n: EventName;
  /** The page's path. */
  p?: string;
  /** What: the thing opened, the question, the station, the book. */
  x?: string;
  /** Where the visit came from (a view): the referring site, or a ?ref= / ?utm_source= tag. */
  r?: string;
  d?: Device;
}

/** What a page may send: checked, trimmed, or refused (null). */
export function parseHit(raw: unknown): Pick<StatEvent, 'n' | 'p' | 'x' | 'r' | 'd'> | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.n !== 'string' || !(EVENT_NAMES as readonly string[]).includes(o.n)) return null;
  const out: Pick<StatEvent, 'n' | 'p' | 'x' | 'r' | 'd'> = { n: o.n as EventName };
  if (typeof o.p === 'string' && /^\/[^\s?#]{0,200}$/.test(o.p)) out.p = o.p;
  if (typeof o.x === 'string' && o.x.trim()) out.x = o.x.trim().slice(0, 120);
  if (typeof o.r === 'string' && /^[\w.:-]{1,80}$/.test(o.r)) out.r = o.r.toLowerCase();
  if (typeof o.d === 'string' && (DEVICES as readonly string[]).includes(o.d)) out.d = o.d as Device;
  return out;
}

/** Crawlers, link previews, scripts and automated browsers: not visitors. */
export const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|headless|lighthouse|python|curl|wget|httpclient|okhttp|go-http|node-fetch|axios/i;

export function statsDir(env: Record<string, string | undefined>): string {
  const own = env.STATS_DIR?.trim();
  if (own) return own;
  const journal = env.JOURNAL_DIR?.trim();
  return journal ? path.join(journal, 'stats') : '';
}

export const dayOf = (ts: number) => new Date(ts).toISOString().slice(0, 10);

export class StatsStore {
  private salts = new Map<string, Promise<string>>();
  private made = false;

  constructor(private readonly dir: string) {}

  get enabled(): boolean {
    return !!this.dir;
  }

  /** The visitor's id for the day of `ts`. */
  async visitor(address: string, agent: string, ts: number): Promise<string> {
    const day = dayOf(ts);
    const salt = await this.salt(day);
    return createHash('sha256').update(`${salt}|${day}|${address}|${agent}`).digest('base64url').slice(0, 12);
  }

  private salt(day: string): Promise<string> {
    let s = this.salts.get(day);
    if (!s) {
      s = this.loadSalt(day);
      this.salts.clear();
      this.salts.set(day, s);
    }
    return s;
  }

  private async loadSalt(day: string): Promise<string> {
    if (!this.dir) return randomBytes(16).toString('hex');
    await this.ensure();
    const file = path.join(this.dir, `salt-${day}`);
    try {
      const saved = (await fs.readFile(file, 'utf8')).trim();
      if (saved) return saved;
    } catch {
      // A new day.
    }
    const salt = randomBytes(16).toString('hex');
    await fs.writeFile(file, salt, { flag: 'w' });
    // Yesterday's salt goes: nobody can match yesterday's visitors with anyone now.
    for (const f of await fs.readdir(this.dir)) if (f.startsWith('salt-') && f !== `salt-${day}`) await fs.rm(path.join(this.dir, f), { force: true });
    return salt;
  }

  private async ensure() {
    if (this.made) return;
    await fs.mkdir(this.dir, { recursive: true });
    this.made = true;
  }

  async record(e: StatEvent): Promise<void> {
    if (!this.dir) return;
    await this.ensure();
    await fs.appendFile(path.join(this.dir, `${dayOf(e.ts)}.ndjson`), `${JSON.stringify(e)}\n`);
  }

  /** The last `days` days' events (today included), oldest first. */
  async read(days: number, now = Date.now()): Promise<StatEvent[]> {
    if (!this.dir) return [];
    const out: StatEvent[] = [];
    for (let i = days - 1; i >= 0; i--) {
      let text = '';
      try {
        text = await fs.readFile(path.join(this.dir, `${dayOf(now - i * 86_400_000)}.ndjson`), 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          out.push(JSON.parse(line) as StatEvent);
        } catch {
          // A line cut short by a restart.
        }
      }
    }
    return out;
  }
}

/** What the stats page shows: counts by day, by source, by device, and what people did on the desk. */
export interface Summary {
  days: { day: string; views: number; visitors: number }[];
  views: number;
  visitors: number;
  sources: [string, number][];
  devices: [string, number][];
  pages: [string, number][];
  /** For each thing: times, and visitors who did it. */
  actions: { name: string; times: number; visitors: number }[];
  opened: [string, number, number][];
  questions: { q: string; asked: number; heard: number; cut: number }[];
  stations: [string, number][];
  books: [string, number][];
  /** Trailers the TV couldn't play for someone (gone, or not shown in their country). */
  unavailable: [string, number][];
}

const top = (m: Map<string, number>, n = 12): [string, number][] => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);
const bump = (m: Map<string, number>, k: string, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

export function summarise(events: StatEvent[], days: number, now = Date.now()): Summary {
  const byDay = new Map<string, { views: number; visitors: Set<string> }>();
  for (let i = days - 1; i >= 0; i--) byDay.set(dayOf(now - i * 86_400_000), { views: 0, visitors: new Set() });
  const visitors = new Set<string>();
  const sources = new Map<string, number>();
  const deviceOf = new Map<string, string>();
  const pages = new Map<string, number>();
  const did = new Map<string, { times: number; who: Set<string> }>();
  const opened = new Map<string, { times: number; who: Set<string> }>();
  const qs = new Map<string, { asked: number; heard: number; cut: number }>();
  const stations = new Map<string, number>();
  const books = new Map<string, number>();
  const unavailable = new Map<string, number>();
  let views = 0;
  for (const e of events) {
    const day = byDay.get(dayOf(e.ts));
    const who = `${dayOf(e.ts)}:${e.v}`;
    visitors.add(who);
    day?.visitors.add(e.v);
    if (e.d) deviceOf.set(who, e.d);
    if (e.n === 'view') {
      views++;
      if (day) day.views++;
      bump(sources, e.r || 'direct');
      if (e.p) bump(pages, e.p);
      continue;
    }
    const a = did.get(e.n) ?? { times: 0, who: new Set<string>() };
    a.times++;
    a.who.add(who);
    did.set(e.n, a);
    if (e.n === 'open' && e.x) {
      const o = opened.get(e.x) ?? { times: 0, who: new Set<string>() };
      o.times++;
      o.who.add(who);
      opened.set(e.x, o);
    }
    if ((e.n === 'question' || e.n === 'heard' || e.n === 'cut') && e.x) {
      const q = qs.get(e.x) ?? { asked: 0, heard: 0, cut: 0 };
      if (e.n === 'question') q.asked++;
      else if (e.n === 'heard') q.heard++;
      else q.cut++;
      qs.set(e.x, q);
    }
    if (e.n === 'station' && e.x) bump(stations, e.x);
    if (e.n === 'book' && e.x) bump(books, e.x);
    if (e.n === 'unavailable' && e.x) bump(unavailable, e.x);
  }
  const devices = new Map<string, number>();
  for (const d of deviceOf.values()) bump(devices, d);
  return {
    days: [...byDay].map(([day, d]) => ({ day, views: d.views, visitors: d.visitors.size })).reverse(),
    views,
    visitors: visitors.size,
    sources: top(sources),
    devices: top(devices),
    pages: top(pages),
    actions: [...did].map(([name, a]) => ({ name, times: a.times, visitors: a.who.size })).sort((a, b) => b.visitors - a.visitors),
    opened: [...opened].map(([k, o]): [string, number, number] => [k, o.times, o.who.size]).sort((a, b) => b[2] - a[2]),
    questions: [...qs].map(([q, c]) => ({ q, ...c })).sort((a, b) => b.asked - a.asked),
    stations: top(stations),
    books: top(books),
    unavailable: top(unavailable),
  };
}
