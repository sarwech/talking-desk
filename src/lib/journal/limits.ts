/**
 * How many journal entries may be written: a few per visitor IP and a cap for
 * the whole site, both over a rolling 24 hours. Kept in memory and seeded from
 * the stored entries at start-up, so a deploy doesn't reset them.
 */
import { createHmac } from 'node:crypto';
import { ipKey } from '../talk/quota';

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A short one-way tag for an IP key, so the file never holds addresses. It is
 * keyed with a secret of the server's (the session secret, where there is one):
 * there are few enough addresses that an unkeyed hash could simply be tried for
 * each. The tag is only needed for a day, and the store drops it after that.
 */
export function hashIp(ip: string, key = 'journal'): string {
  return createHmac('sha256', key).update(ipKey(ip)).digest('base64url').slice(0, 16);
}

export type LimitResult = { ok: true } | { ok: false; reason: 'ip' | 'busy'; retryAt: number };

export class WriteLimits {
  private readonly ips = new Map<string, number[]>(); // ip hash → write times in the last 24 h
  private daily: number[] = [];

  constructor(private readonly cfg: { perIpDaily: number; dailyCap: number }) {}

  /** Remembers writes that happened before this process started. */
  seed(writes: { ipHash?: string; createdAt: number }[], now = Date.now()): void {
    for (const w of writes) {
      if (w.createdAt <= now - DAY_MS) continue;
      this.daily.push(w.createdAt);
      if (w.ipHash) this.ips.set(w.ipHash, [...(this.ips.get(w.ipHash) ?? []), w.createdAt]);
    }
    this.daily.sort((a, b) => a - b);
    for (const list of this.ips.values()) list.sort((a, b) => a - b);
  }

  check(ipHash: string, now = Date.now()): LimitResult {
    const mine = (this.ips.get(ipHash) ?? []).filter((t) => t > now - DAY_MS);
    if (mine.length >= this.cfg.perIpDaily) return { ok: false, reason: 'ip', retryAt: mine[mine.length - this.cfg.perIpDaily] + DAY_MS };
    this.daily = this.daily.filter((t) => t > now - DAY_MS);
    if (this.daily.length >= this.cfg.dailyCap) return { ok: false, reason: 'busy', retryAt: this.daily[this.daily.length - this.cfg.dailyCap] + DAY_MS };
    return { ok: true };
  }

  /** Counts a write (call after `check` said ok). */
  record(ipHash: string, now = Date.now()): void {
    const mine = (this.ips.get(ipHash) ?? []).filter((t) => t > now - DAY_MS);
    this.ips.set(ipHash, [...mine, now]);
    this.daily.push(now);
    if (this.ips.size > 10_000) this.prune(now);
  }

  /** Gives a write back: its writer took the note out again before anyone had to look at it. */
  forget(ipHash: string | undefined, at: number): void {
    const drop = (list: number[]) => {
      const i = list.indexOf(at);
      if (i >= 0) list.splice(i, 1);
    };
    drop(this.daily);
    const mine = ipHash ? this.ips.get(ipHash) : undefined;
    if (mine) drop(mine);
  }

  prune(now = Date.now()): void {
    for (const [k, list] of this.ips) {
      const recent = list.filter((t) => t > now - DAY_MS);
      if (recent.length) this.ips.set(k, recent);
      else this.ips.delete(k);
    }
    this.daily = this.daily.filter((t) => t > now - DAY_MS);
  }
}

/**
 * How fast one visitor may save: a note saves itself as it is written, a few
 * times a minute at most (the page waits for a pause and spaces its saves), so
 * anything much quicker is not a person writing. In memory only.
 */
export class Pace {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly cfg: { max: number; windowMs: number }) {}

  /** Counts a save and says whether it may go ahead; if not, when the next one may. */
  take(key: string, now = Date.now()): { ok: true } | { ok: false; retryAt: number } {
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - this.cfg.windowMs);
    if (recent.length >= this.cfg.max) {
      this.hits.set(key, recent);
      return { ok: false, retryAt: recent[recent.length - this.cfg.max] + this.cfg.windowMs };
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) {
      for (const [k, list] of this.hits) if (!list.some((t) => t > now - this.cfg.windowMs)) this.hits.delete(k);
    }
    return { ok: true };
  }
}
