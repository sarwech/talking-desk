/**
 * Per-visitor talk windows, enforced on the server so a reload doesn't reset
 * the clock. A signed cookie carries the visitor id and window start; an
 * in-memory store (one server instance) adds per-IP and server-wide caps and
 * remembers each visitor's latest window, so an older cookie can't be replayed.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { TalkConfig } from './config';

export interface VisitorRecord {
  v: string; // visitor id
  s: number; // window start (ms)
}

const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60_000;
const CLOCK_SKEW_MS = 60_000;
const VISITOR_ID = /^[A-Za-z0-9_-]{16,64}$/;

function mac(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(payload).digest();
}

/** base64url(json).base64url(hmac-sha256) */
export function signVisitor(rec: VisitorRecord, secret: string): string {
  const payload = Buffer.from(JSON.stringify({ v: rec.v, s: rec.s })).toString('base64url');
  return `${payload}.${mac(payload, secret).toString('base64url')}`;
}

export function verifyVisitor(token: string | undefined, secret: string): VisitorRecord | null {
  if (!token || !secret || token.length > 512) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = mac(payload, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const rec = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<VisitorRecord>;
    if (typeof rec.v !== 'string' || !VISITOR_ID.test(rec.v)) return null;
    if (typeof rec.s !== 'number' || !Number.isSafeInteger(rec.s) || rec.s <= 0) return null;
    return { v: rec.v, s: rec.s };
  } catch {
    return null;
  }
}

export function newVisitorId(): string {
  return randomBytes(18).toString('base64url');
}

function validIp(raw: string | null | undefined): string | undefined {
  const v = raw?.trim();
  return v && isIP(v) ? v : undefined;
}

/**
 * The visitor's IP for the per-IP cap. Clients can send any forwarding header,
 * so only values written by the proxies in front of the server count:
 * 1. `header` (CLIENT_IP_HEADER): the one header your host sets to the
 *    visitor's address and overwrites whatever the caller sent, if it has one
 *    (Railway and nginx: X-Real-IP; Cloudflare: CF-Connecting-IP; Fly.io:
 *    Fly-Client-IP). Name it only if your host really does overwrite it:
 *    otherwise anyone can pretend to be anyone.
 * 2. Else the X-Forwarded-For entry `trustedHops` from the right: each proxy
 *    appends the address it saw, so entries further left may be forged.
 * 3. Else the socket address; `trustedHops` 0 (nothing in front) uses only this.
 */
export function clientIp(
  headers: { get(name: string): string | null },
  socketAddress: string | undefined,
  trustedHops = 1,
  header?: string,
): string {
  if (trustedHops > 0) {
    const named = header ? validIp(headers.get(header)) : undefined;
    if (named) return named;
    const chain = headers.get('x-forwarded-for')?.split(',');
    const forwarded = chain && validIp(chain[Math.max(0, chain.length - trustedHops)]);
    if (forwarded) return forwarded;
  }
  return socketAddress || 'unknown';
}

/** IPv4 as-is, IPv6 by /64 (one household or VM usually owns a whole /64). */
export function ipKey(ip: string): string {
  let a = ip.trim().toLowerCase();
  if (a.startsWith('[')) a = a.slice(1, a.indexOf(']') > 0 ? a.indexOf(']') : undefined);
  a = a.replace(/%.*$/, '');
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (isIP(a) !== 6) return a;
  const [head, tail = ''] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = a.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

export type BeginResult =
  | { ok: true; visitor: VisitorRecord; deadline: number; resumed: boolean }
  | { ok: false; reason: 'used' | 'ip' | 'busy'; retryAt: number };

type QuotaConfig = Pick<TalkConfig, 'talkSeconds' | 'cooldownHours' | 'maxWindowsPerIp' | 'dailySessionCap'>;

export class QuotaStore {
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly visitors = new Map<string, number>(); // visitor id → latest window start
  private readonly ips = new Map<string, number[]>(); // ip key → window starts in the last 24h
  private daily: number[] = []; // all window starts in the last 24h, oldest first
  private lastPrune = 0;

  constructor(private readonly cfg: QuotaConfig) {
    this.windowMs = cfg.talkSeconds * 1000;
    // The cooldown can't be shorter than the window itself.
    this.cooldownMs = Math.max(cfg.cooldownHours * 60 * 60 * 1000, this.windowMs);
  }

  begin({ visitor, ip, now }: { visitor: VisitorRecord | null; ip: string; now: number }): BeginResult {
    if (now - this.lastPrune >= PRUNE_EVERY_MS) this.prune(now);

    // A start in the future means a forged or wildly skewed cookie: ignore it.
    const known = visitor && visitor.s <= now + CLOCK_SKEW_MS ? visitor : null;
    if (known) {
      const start = Math.max(known.s, this.visitors.get(known.v) ?? 0);
      if (now < start + this.windowMs) {
        return { ok: true, visitor: { v: known.v, s: start }, deadline: start + this.windowMs, resumed: true };
      }
      if (now < start + this.cooldownMs) return { ok: false, reason: 'used', retryAt: start + this.cooldownMs };
    }

    const key = ipKey(ip);
    const ipStarts = (this.ips.get(key) ?? []).filter((t) => t > now - DAY_MS);
    if (ipStarts.length >= this.cfg.maxWindowsPerIp) {
      return { ok: false, reason: 'ip', retryAt: ipStarts[ipStarts.length - this.cfg.maxWindowsPerIp] + DAY_MS };
    }
    this.daily = this.daily.filter((t) => t > now - DAY_MS);
    if (this.daily.length >= this.cfg.dailySessionCap) {
      return { ok: false, reason: 'busy', retryAt: this.daily[this.daily.length - this.cfg.dailySessionCap] + DAY_MS };
    }

    const rec: VisitorRecord = { v: known?.v ?? newVisitorId(), s: now };
    this.visitors.set(rec.v, now);
    this.ips.set(key, [...ipStarts, now]);
    this.daily.push(now);
    return { ok: true, visitor: rec, deadline: now + this.windowMs, resumed: false };
  }

  /** When a visitor whose window began at `start` may open their next one. */
  nextWindowAt(start: number): number {
    return start + this.cooldownMs;
  }

  /** Forgets windows older than 24h and visitors whose cooldown is over. */
  prune(now: number): void {
    this.lastPrune = now;
    for (const [v, start] of this.visitors) if (start + this.cooldownMs <= now) this.visitors.delete(v);
    for (const [key, starts] of this.ips) {
      const recent = starts.filter((t) => t > now - DAY_MS);
      if (recent.length) this.ips.set(key, recent);
      else this.ips.delete(key);
    }
    this.daily = this.daily.filter((t) => t > now - DAY_MS);
  }

  /** Entry counts, for tests and /api/health-style diagnostics. */
  stats(): { visitors: number; ips: number; windows24h: number } {
    return { visitors: this.visitors.size, ips: this.ips.size, windows24h: this.daily.length };
  }
}
