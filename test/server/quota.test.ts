import { describe, expect, it } from 'vitest';
import { QuotaStore, clientIp, ipKey, signVisitor, verifyVisitor, type VisitorRecord } from '../../src/lib/talk/quota';

const SECRET = 'test-secret-that-is-at-least-32-characters';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 7, 12);

function store(over: Partial<ConstructorParameters<typeof QuotaStore>[0]> = {}) {
  return new QuotaStore({ talkSeconds: 300, cooldownHours: 24, maxWindowsPerIp: 3, dailySessionCap: 150, ...over });
}

/** Simulates a browser: keeps the cookie between calls, like a real visitor would. */
function visitor(s: QuotaStore, ip: string) {
  let cookie: string | undefined;
  return (now: number) => {
    const r = s.begin({ visitor: verifyVisitor(cookie, SECRET), ip, now });
    if (r.ok) cookie = signVisitor(r.visitor, SECRET);
    return r;
  };
}

describe('signVisitor / verifyVisitor', () => {
  const rec: VisitorRecord = { v: 'abcdefghijklmnopqrstuvwx', s: T0 };

  it('round-trips', () => {
    const token = signVisitor(rec, SECRET);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(verifyVisitor(token, SECRET)).toEqual(rec);
  });

  it('rejects a tampered payload', () => {
    const [, sig] = signVisitor(rec, SECRET).split('.');
    const forged = Buffer.from(JSON.stringify({ v: rec.v, s: T0 + DAY })).toString('base64url');
    expect(verifyVisitor(`${forged}.${sig}`, SECRET)).toBeNull();
  });

  it('rejects a token signed with another secret', () => {
    expect(verifyVisitor(signVisitor(rec, 'another-secret-another-secret-123'), SECRET)).toBeNull();
  });

  it('rejects a tampered signature, malformed tokens and bad shapes', () => {
    const token = signVisitor(rec, SECRET);
    const flipped = token.slice(0, -2) + (token.at(-2) === 'A' ? 'B' : 'A') + token.at(-1);
    for (const bad of [undefined, '', 'abc', 'a.b.c', `${token}.x`, flipped, token.split('.')[0], 'x'.repeat(600)]) {
      expect(verifyVisitor(bad, SECRET)).toBeNull();
    }
    for (const body of [{ v: 'short', s: T0 }, { v: rec.v, s: -1 }, { v: rec.v, s: 'soon' }, { v: rec.v }, [1, 2]]) {
      const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
      const sig = signVisitor({ v: 'x', s: 1 }, SECRET); // valid HMAC over a different payload
      expect(verifyVisitor(`${payload}.${sig.split('.')[1]}`, SECRET)).toBeNull();
    }
    expect(verifyVisitor(token, '')).toBeNull();
  });

  it('rejects a correctly signed token with a bad shape', async () => {
    const { createHmac } = await import('node:crypto');
    const payload = Buffer.from(JSON.stringify({ v: 'short', s: T0 })).toString('base64url');
    const sig = createHmac('sha256', SECRET).update(payload).digest('base64url');
    expect(verifyVisitor(`${payload}.${sig}`, SECRET)).toBeNull();
  });
});

describe('QuotaStore', () => {
  it('gives a new visitor a fresh window', () => {
    const r = store().begin({ visitor: null, ip: '1.1.1.1', now: T0 });
    expect(r).toMatchObject({ ok: true, deadline: T0 + 300_000, resumed: false, visitor: { s: T0 } });
    if (r.ok) expect(r.visitor.v).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });

  it('resumes within the window with the same deadline', () => {
    const go = visitor(store(), '1.1.1.1');
    const first = go(T0);
    const again = go(T0 + 2 * MIN);
    expect(again).toMatchObject({ ok: true, resumed: true, deadline: T0 + 300_000 });
    if (first.ok && again.ok) expect(again.visitor).toEqual(first.visitor);
    expect(go(T0 + 300_000 - 1)).toMatchObject({ ok: true, resumed: true });
  });

  it('reports "used" after the window until the cooldown ends', () => {
    const go = visitor(store(), '1.1.1.1');
    go(T0);
    expect(go(T0 + 300_000)).toEqual({ ok: false, reason: 'used', retryAt: T0 + DAY });
    expect(go(T0 + 23 * HOUR)).toEqual({ ok: false, reason: 'used', retryAt: T0 + DAY });
  });

  it('opens a new window once the cooldown has expired, keeping the visitor id', () => {
    const go = visitor(store(), '1.1.1.1');
    const first = go(T0);
    const next = go(T0 + DAY);
    expect(next).toMatchObject({ ok: true, resumed: false, deadline: T0 + DAY + 300_000 });
    if (first.ok && next.ok) expect(next.visitor.v).toBe(first.visitor.v);
  });

  it('a reload with no cookie still hits the IP cap', () => {
    const s = store({ maxWindowsPerIp: 3 });
    for (let i = 0; i < 3; i++) expect(s.begin({ visitor: null, ip: '2.2.2.2', now: T0 + i * MIN }).ok).toBe(true);
    expect(s.begin({ visitor: null, ip: '2.2.2.2', now: T0 + 10 * MIN })).toEqual({ ok: false, reason: 'ip', retryAt: T0 + DAY });
    // other IPs are unaffected
    expect(s.begin({ visitor: null, ip: '3.3.3.3', now: T0 + 10 * MIN }).ok).toBe(true);
    // the oldest window ages out after 24h
    expect(s.begin({ visitor: null, ip: '2.2.2.2', now: T0 + DAY + 1 }).ok).toBe(true);
    expect(s.begin({ visitor: null, ip: '2.2.2.2', now: T0 + DAY + 2 })).toEqual({ ok: false, reason: 'ip', retryAt: T0 + MIN + DAY });
  });

  it('resuming does not count against the IP cap', () => {
    const s = store({ maxWindowsPerIp: 1 });
    const go = visitor(s, '4.4.4.4');
    expect(go(T0).ok).toBe(true);
    for (let i = 1; i < 5; i++) expect(go(T0 + i * 30_000)).toMatchObject({ ok: true, resumed: true });
  });

  it('groups IPv6 addresses by /64', () => {
    const s = store({ maxWindowsPerIp: 2 });
    expect(s.begin({ visitor: null, ip: '2001:db8:1:2::1', now: T0 }).ok).toBe(true);
    expect(s.begin({ visitor: null, ip: '2001:db8:1:2:ffff::9', now: T0 }).ok).toBe(true);
    expect(s.begin({ visitor: null, ip: '2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd', now: T0 })).toMatchObject({ ok: false, reason: 'ip' });
    expect(s.begin({ visitor: null, ip: '2001:db8:1:3::1', now: T0 }).ok).toBe(true);
  });

  it('enforces the server-wide daily cap', () => {
    const s = store({ dailySessionCap: 3, maxWindowsPerIp: 100 });
    for (let i = 0; i < 3; i++) expect(s.begin({ visitor: null, ip: `5.5.5.${i}`, now: T0 + i * HOUR }).ok).toBe(true);
    expect(s.begin({ visitor: null, ip: '5.5.5.9', now: T0 + 5 * HOUR })).toEqual({ ok: false, reason: 'busy', retryAt: T0 + DAY });
    expect(s.begin({ visitor: null, ip: '5.5.5.9', now: T0 + DAY + 1 }).ok).toBe(true);
  });

  it('a visitor inside their window can resume even when the server is at its cap', () => {
    const s = store({ dailySessionCap: 1 });
    const go = visitor(s, '6.6.6.6');
    expect(go(T0).ok).toBe(true);
    expect(s.begin({ visitor: null, ip: '7.7.7.7', now: T0 + MIN })).toMatchObject({ ok: false, reason: 'busy' });
    expect(go(T0 + MIN)).toMatchObject({ ok: true, resumed: true });
  });

  it('rejects a forged cookie: treated as a new visitor and subject to the caps', () => {
    const s = store({ maxWindowsPerIp: 1 });
    expect(s.begin({ visitor: null, ip: '8.8.8.8', now: T0 }).ok).toBe(true);
    const forged = `${Buffer.from(JSON.stringify({ v: 'abcdefghijklmnopqrstuvwx', s: T0 })).toString('base64url')}.AAAA`;
    expect(verifyVisitor(forged, SECRET)).toBeNull();
    expect(s.begin({ visitor: verifyVisitor(forged, SECRET), ip: '8.8.8.8', now: T0 + MIN })).toMatchObject({ ok: false, reason: 'ip' });
  });

  it('ignores a window start in the future', () => {
    const s = store();
    const r = s.begin({ visitor: { v: 'abcdefghijklmnopqrstuvwx', s: T0 + HOUR }, ip: '9.9.9.9', now: T0 });
    expect(r).toMatchObject({ ok: true, resumed: false, deadline: T0 + 300_000 });
  });

  it('an older cookie cannot be replayed to get around a newer window', () => {
    const s = store();
    const old = s.begin({ visitor: null, ip: '10.0.0.1', now: T0 });
    if (!old.ok) throw new Error('expected ok');
    const fresh = s.begin({ visitor: old.visitor, ip: '10.0.0.1', now: T0 + DAY });
    expect(fresh).toMatchObject({ ok: true, resumed: false });
    // the old cookie (start T0) would look out of cooldown, but the store remembers T0 + DAY
    expect(s.begin({ visitor: old.visitor, ip: '10.0.0.2', now: T0 + DAY + 10 * MIN })).toEqual({
      ok: false,
      reason: 'used',
      retryAt: T0 + 2 * DAY,
    });
  });

  it('never allows a cooldown shorter than the window', () => {
    const go = visitor(store({ talkSeconds: 600, cooldownHours: 0.05 }), '11.0.0.1'); // 3 min cooldown < 10 min window
    go(T0);
    expect(go(T0 + 5 * MIN)).toMatchObject({ ok: true, resumed: true, deadline: T0 + 10 * MIN });
    expect(go(T0 + 10 * MIN).ok).toBe(true);
  });

  it('prunes old entries', () => {
    const s = store({ cooldownHours: 1 });
    for (let i = 0; i < 20; i++) s.begin({ visitor: null, ip: `12.0.0.${i}`, now: T0 });
    expect(s.stats()).toEqual({ visitors: 20, ips: 20, windows24h: 20 });
    s.prune(T0 + 2 * HOUR);
    expect(s.stats()).toEqual({ visitors: 0, ips: 20, windows24h: 20 });
    s.prune(T0 + DAY + 1);
    expect(s.stats()).toEqual({ visitors: 0, ips: 0, windows24h: 0 });
  });

  it('prunes automatically as time passes', () => {
    const s = store({ cooldownHours: 1 });
    s.begin({ visitor: null, ip: '13.0.0.1', now: T0 });
    s.begin({ visitor: null, ip: '13.0.0.2', now: T0 + DAY + HOUR });
    expect(s.stats()).toEqual({ visitors: 1, ips: 1, windows24h: 1 });
  });
});

describe('clientIp / ipKey', () => {
  const h = (init: Record<string, string> = {}) => new Headers(init);

  it("prefers the header the host sets (CLIENT_IP_HEADER) over a forged X-Forwarded-For", () => {
    expect(clientIp(h({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }), '10.0.0.2', 1, 'x-real-ip')).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-real-ip': ' 2001:db8::7 ' }), '10.0.0.2', 1, 'x-real-ip')).toBe('2001:db8::7');
    expect(clientIp(h({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '6.6.6.6' }), '10.0.0.2', 1, 'cf-connecting-ip')).toBe('203.0.113.9');
  });

  it('trusts no named header unless told to: anyone can send one', () => {
    expect(clientIp(h({ 'x-real-ip': '6.6.6.6', 'x-forwarded-for': '203.0.113.7' }), '10.0.0.2')).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-real-ip': '6.6.6.6' }), '10.0.0.2')).toBe('10.0.0.2');
  });

  it('takes the X-Forwarded-For entry TRUST_PROXY_HOPS from the right, never a forged one further left', () => {
    expect(clientIp(h({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }), '10.0.0.2')).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-forwarded-for': '6.6.6.6,7.7.7.7, 203.0.113.7' }), '10.0.0.2', 1)).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7, 10.0.0.9' }), '10.0.0.2', 2)).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-forwarded-for': ' 203.0.113.8 ' }), undefined, 3)).toBe('203.0.113.8'); // fewer entries than hops
  });

  it('ignores both headers with TRUST_PROXY_HOPS=0', () => {
    expect(clientIp(h({ 'x-real-ip': '6.6.6.6', 'x-forwarded-for': '7.7.7.7' }), '198.51.100.4', 0, 'x-real-ip')).toBe('198.51.100.4');
  });

  it('falls back past malformed values to the socket address', () => {
    // Two X-Real-IP headers (one forged) join into a list, which isn't an IP.
    expect(clientIp(h({ 'x-real-ip': '6.6.6.6, 203.0.113.7', 'x-forwarded-for': '203.0.113.7' }), '10.0.0.2', 1, 'x-real-ip')).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-real-ip': 'evil', 'x-forwarded-for': '6.6.6.6, not-an-ip' }), '10.0.0.2', 1, 'x-real-ip')).toBe('10.0.0.2');
    expect(clientIp(h({ 'x-forwarded-for': '6.6.6.6, ' }), '10.0.0.2')).toBe('10.0.0.2');
    expect(clientIp(h(), '::ffff:192.0.2.1')).toBe('::ffff:192.0.2.1');
    expect(clientIp(h({ 'x-forwarded-for': '' }), undefined)).toBe('unknown');
  });

  it('keeps the per-IP cap when a visitor rotates forged X-Forwarded-For entries', () => {
    const s = store();
    const start = (forged: string) =>
      s.begin({ visitor: null, ip: clientIp(h({ 'x-forwarded-for': `${forged}, 203.0.113.50` }), '10.0.0.2'), now: T0 });
    for (let i = 1; i <= 3; i++) expect(start(`6.6.6.${i}`).ok).toBe(true);
    expect(start('6.6.6.4')).toMatchObject({ ok: false, reason: 'ip' });
  });

  it('normalises addresses', () => {
    expect(ipKey('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(ipKey('192.0.2.1')).toBe('192.0.2.1');
    expect(ipKey('2001:DB8::1')).toBe('2001:db8:0:0::/64');
    expect(ipKey('[2001:db8:a:b::1]')).toBe('2001:db8:a:b::/64');
    expect(ipKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });
});
