import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOT_UA, StatsStore, parseHit, statsDir, summarise, type StatEvent } from '../../src/lib/stats/store';

describe('parseHit', () => {
  it('keeps what a page may send, trimmed, and nothing else', () => {
    expect(parseHit({ n: 'open', p: '/', x: ' books ', r: 'X.com', d: 'phone', extra: 1 })).toEqual({ n: 'open', p: '/', x: 'books', r: 'x.com', d: 'phone' });
    expect(parseHit({ n: 'question', x: 'a'.repeat(500) })!.x).toHaveLength(120);
  });
  it('refuses unknown events and drops malformed fields', () => {
    expect(parseHit({ n: 'purchase' })).toBeNull();
    expect(parseHit(null)).toBeNull();
    expect(parseHit({ n: 'view', p: 'http://evil', r: 'a b', d: 'fridge' })).toEqual({ n: 'view' });
  });
});

describe('BOT_UA', () => {
  it('knows crawlers, previews and automated browsers, not people', () => {
    for (const ua of ['Twitterbot/1.0', 'facebookexternalhit/1.1', 'Mozilla/5.0 HeadlessChrome/130', 'Slackbot-LinkExpanding', 'curl/8']) expect(BOT_UA.test(ua)).toBe(true);
    expect(BOT_UA.test('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1')).toBe(false);
  });
});

describe('statsDir', () => {
  it('is STATS_DIR, else inside JOURNAL_DIR, else nothing (a local run keeps nothing)', () => {
    expect(statsDir({ STATS_DIR: '/s' })).toBe('/s');
    expect(statsDir({ JOURNAL_DIR: '/data/journal' })).toBe(path.join('/data/journal', 'stats'));
    expect(statsDir({})).toBe('');
  });
});

describe('StatsStore', () => {
  it('writes a line per event in its day file, and reads the days back', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stats-'));
    const store = new StatsStore(dir);
    const now = Date.UTC(2026, 10, 16, 12);
    await store.record({ ts: now - 86_400_000, v: 'a', n: 'view' });
    await store.record({ ts: now, v: 'b', n: 'open', x: 'books' });
    expect(readFileSync(path.join(dir, '2026-11-16.ndjson'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect((await store.read(2, now)).map((e) => e.n)).toEqual(['view', 'open']);
    expect((await store.read(1, now)).map((e) => e.n)).toEqual(['open']);
  });
  it('a visitor is the same all day, someone else on another day, and the address is not kept', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stats-'));
    const store = new StatsStore(dir);
    const day = Date.UTC(2026, 10, 16, 9);
    const a = await store.visitor('203.0.113.7', 'Safari', day);
    expect(await store.visitor('203.0.113.7', 'Safari', day + 3_600_000)).toBe(a);
    expect(await store.visitor('203.0.113.8', 'Safari', day)).not.toBe(a);
    expect(await store.visitor('203.0.113.7', 'Safari', day + 86_400_000)).not.toBe(a);
    // Only the new day's salt is left.
    expect(readdirSync(dir).filter((f) => f.startsWith('salt-'))).toEqual(['salt-2026-11-17']);
    for (const f of readdirSync(dir)) expect(readFileSync(path.join(dir, f), 'utf8')).not.toContain('203.0.113');
  });
  it('keeps nothing without a folder', async () => {
    const store = new StatsStore('');
    expect(store.enabled).toBe(false);
    await store.record({ ts: Date.now(), v: 'x', n: 'view' });
    expect(await store.read(7)).toEqual([]);
  });
});

describe('summarise', () => {
  it('counts views and visitors by day, sources, devices, what was opened and how answers went', () => {
    const now = Date.UTC(2026, 10, 16, 18);
    const t = now - 3_600_000;
    const ev: StatEvent[] = [
      { ts: t, v: 'a', n: 'view', p: '/', r: 'x.com', d: 'phone' },
      { ts: t, v: 'a', n: 'open', x: 'books', d: 'phone' },
      { ts: t, v: 'a', n: 'question', x: 'What are you building at the moment?' },
      { ts: t, v: 'a', n: 'heard', x: 'What are you building at the moment?' },
      { ts: t, v: 'b', n: 'view', p: '/', d: 'desktop' },
      { ts: t, v: 'b', n: 'view', p: '/about/', d: 'desktop' },
      { ts: t, v: 'b', n: 'question', x: 'What are you building at the moment?' },
      { ts: t, v: 'b', n: 'cut', x: 'What are you building at the moment?' },
      { ts: t, v: 'b', n: 'open', x: 'books' },
      { ts: t - 86_400_000, v: 'a', n: 'view', p: '/', r: 'linkedin.com' },
      { ts: t, v: 'b', n: 'unavailable', x: 'Sunshine' },
    ];
    const s = summarise(ev, 7, now);
    expect(s.views).toBe(4);
    // a today, b today, a yesterday (another day: another visitor).
    expect(s.visitors).toBe(3);
    expect(s.days[0]).toEqual({ day: '2026-11-16', views: 3, visitors: 2 });
    expect(s.days[1]).toEqual({ day: '2026-11-15', views: 1, visitors: 1 });
    expect(s.sources).toEqual([['direct', 2], ['x.com', 1], ['linkedin.com', 1]]);
    expect(Object.fromEntries(s.devices)).toEqual({ phone: 1, desktop: 1 });
    expect(s.opened).toEqual([['books', 2, 2]]);
    expect(s.questions).toEqual([{ q: 'What are you building at the moment?', asked: 2, heard: 1, cut: 1 }]);
    expect(s.unavailable).toEqual([['Sunshine', 1]]);
  });
});
