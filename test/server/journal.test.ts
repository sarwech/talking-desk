import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startMockAnthropic } from '../mocks/anthropic-mock.mjs';
import { getJournalConfig } from '../../src/lib/journal/config';
import { checkEntry, cleanLine, cleanMessage, fold, hasBlockedLanguage, hasContact, hasLink } from '../../src/lib/journal/filter';
import { MAX_BODY_BYTES, SETTLE_MS, adminAction, adminList, createEntry, listEntries, settle, updateEntry } from '../../src/lib/journal/handlers';
import { Pace, WriteLimits, hashIp } from '../../src/lib/journal/limits';
import { classify, decide } from '../../src/lib/journal/moderate';
import { createJournalRuntime, type JournalRuntime } from '../../src/lib/journal/runtime';
import { INK, LIMITS, blocksText, checkBlocks, checkInk, inkPoints, type Block, type Ink } from '../../src/lib/journal/shape';
import { FILE_NAME, JournalStore, StoreFullError, changedAt, toPublic, type JournalEntry } from '../../src/lib/journal/store';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 11, 12);
const ORIGIN = 'https://sarwech.com';
const TOKEN = 'journal-admin-token-0123456789abcdef';

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-test-'));
  dirs.push(d);
  return d;
}
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

function entry(over: Partial<JournalEntry> = {}): JournalEntry {
  return { id: `id${Math.random().toString(36).slice(2, 16).padEnd(14, 'x')}`, name: 'Ana', from: 'Lisbon', message: 'Hello from the coast!', createdAt: T0, status: 'pending', ...over };
}

// ── Filter ───────────────────────────────────────────────────────────────────

describe('cleaning', () => {
  it('strips control, zero-width and bidi characters and squashes spaces', () => {
    expect(cleanLine('  Ana\u0000 ​de‮  Souza\t\n ')).toBe('Ana de Souza');
    expect(cleanLine(42)).toBe('');
  });

  it('keeps a few short lines in a message', () => {
    expect(cleanMessage('Hi!\r\n\r\n\r\nBuilding a boat.\n')).toBe('Hi!\n\nBuilding a boat.');
    expect(cleanMessage('1\n2\n3\n4\n5\n6\n7\n8').split('\n')).toEqual(['1', '2', '3', '4', '5', '6 7 8']);
  });
});

describe('checkEntry', () => {
  it('accepts a normal entry and trims it', () => {
    expect(checkEntry({ name: ' Ana ', from: 'Lisbon, Portugal', message: 'Building a tiny tea company. Loved the radio!' })).toEqual({
      ok: true,
      entry: { name: 'Ana', from: 'Lisbon, Portugal', message: 'Building a tiny tea company. Loved the radio!' },
    });
    expect(checkEntry({ message: 'Just a hello' })).toMatchObject({ ok: true, entry: { name: '', from: '' } });
  });

  it('needs a message and keeps to the limits', () => {
    expect(checkEntry({ name: 'Ana', message: '   ' })).toMatchObject({ ok: false, reason: 'empty' });
    expect(checkEntry({ message: 'x'.repeat(281) })).toMatchObject({ ok: false, reason: 'too_long', field: 'message' });
    expect(checkEntry({ message: '🌍'.repeat(280) })).toMatchObject({ ok: true });
    expect(checkEntry({ name: 'n'.repeat(41), message: 'hi' })).toMatchObject({ ok: false, reason: 'too_long', field: 'name' });
    expect(checkEntry({ from: 'f'.repeat(41), message: 'hi' })).toMatchObject({ ok: false, reason: 'too_long', field: 'from' });
  });

  it('turns down links in any field', () => {
    for (const text of ['see https://spam.example', 'visit www.shop.it', 'go to cheapstuff.com now', 'my site: blah dot io', 'join t.me/abc', 'example (dot) com']) {
      expect(hasLink(text), text).toBe(true);
    }
    expect(checkEntry({ name: 'bob.com', message: 'hi' })).toMatchObject({ ok: false, reason: 'link', field: 'name' });
    for (const text of ['I build boats. Next stop: Lisbon.', 'Hello from St. Ives', 'v2.0 is out', 'Node.js fan', 'e.g. this']) {
      expect(hasLink(text), text).toBe(false);
    }
  });

  it('turns down emails, phone numbers and handles', () => {
    for (const text of ['mail me: a.b@c.co', 'ana at gmail dot com', 'ana at gmail.com', 'ana (at) gmail (dot) com', 'ana [at] proton.me', 'call +44 7700 900123', '(555) 123-4567', 'follow @someone_cool']) {
      expect(hasContact(text), text).toBe(true);
    }
    for (const text of [
      'Since 2014, 10 years in',
      'Room 101',
      'Met at the market',
      'I am 3 of 12 siblings',
      // "x at y. Z" is a sentence, not an address spelled out.
      'Learning to code at 41. Your story about Lightful gave me a push. Thank you.',
      "I work at a bakery. It's great.",
      'Stayed up at night. So worth it.',
    ]) {
      expect(hasContact(text), text).toBe(false);
    }
    expect(checkEntry({ message: 'text me 07700 900 123' })).toMatchObject({ ok: false, reason: 'contact' });
  });

  it('turns down slurs and strong profanity, however spelled, but not innocent words', () => {
    for (const text of ['what the FUCK', 'f.u.c.k this', 'sh1t site', 'you ʙɪᴛᴄʜ'.normalize('NFKC').replace('ʙɪᴛᴄʜ', 'bitch'), 'f u c k', 'fuuuck', 'kill yourself', 'Fück']) {
      expect(hasBlockedLanguage(text), text).toBe(true);
    }
    for (const text of ['Greetings from Scunthorpe', 'Essex lad', 'a classic cocktail', 'Oh shoot!', 'Dick from Philip K. Dick', 'I love my Maine Coon', 'Assassin’s Creed fan', 'Sussex', 'shitake? no, shiitake']) {
      expect(hasBlockedLanguage(text), text).toBe(false);
    }
    expect(fold('Héllo, W0rld!')).toBe('hello world');
    expect(checkEntry({ name: 'shithead', message: 'hi' })).toMatchObject({ ok: true }); // not in the list: the queue catches it
    expect(checkEntry({ from: 'cunt', message: 'hi' })).toMatchObject({ ok: false, reason: 'language', field: 'from' });
  });
});

// ── Drawings ─────────────────────────────────────────────────────────────────

/** A smile: a curve and two dots. */
const SMILE: Ink = [[300, 500, 340, 560, 420, 590, 500, 560, 540, 500], [360, 400], [480, 400]];
/** The largest drawing an entry may hold: every stroke and every point allowed, with the longest numbers. */
const fullInk = (): Ink => Array.from({ length: INK.strokes }, () => Array.from({ length: (INK.points / INK.strokes) * 2 }, (_, i) => (i % 2 ? INK.h : INK.w)));

describe('checkInk', () => {
  it('takes strokes of whole numbers on the page, and hands back a copy', () => {
    const res = checkInk(SMILE);
    expect(res).toEqual({ ok: true, ink: SMILE });
    if (res.ok) {
      expect(res.ink).not.toBe(SMILE);
      expect(res.ink[0]).not.toBe(SMILE[0]);
    }
    // The corners of the page are on the page.
    expect(checkInk([[0, 0, INK.w, INK.h]])).toEqual({ ok: true, ink: [[0, 0, 1000, 1400]] });
    expect(JSON.stringify(checkInk([[-0, 5]]))).toBe('{"ok":true,"ink":[[0,5]]}');
  });

  it('no drawing is fine', () => {
    expect(checkInk(undefined)).toEqual({ ok: true, ink: [] });
    expect(checkInk(null)).toEqual({ ok: true, ink: [] });
    expect(checkInk([])).toEqual({ ok: true, ink: [] });
  });

  it('turns down anything that is not strokes of points', () => {
    for (const bad of [
      'a drawing',
      7,
      true,
      {},
      { 0: [1, 2], length: 1 },
      [1, 2, 3, 4], // points with no stroke around them
      [[]], // a stroke with nothing in it
      [[5]], // half a point
      [[1, 2, 3]],
      [[[1, 2], [3, 4]]], // pairs: the points are flat
      [['1', '2']],
      [[1.5, 2]],
      [[1, null]],
      [[1, NaN]],
      [[1, Infinity]],
      [[1e21, 2]],
      [[1, 2], 'x'],
      [[1, 2], null],
    ]) {
      expect(checkInk(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: 'bad_ink' });
    }
  });

  it('turns down a point that is off the page', () => {
    for (const bad of [[[-1, 5]], [[5, -1]], [[INK.w + 1, 5]], [[5, INK.h + 1]], [[INK.h, 5]], [[10, 10, 20, 20, 2000, 20]]]) {
      expect(checkInk(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: 'bad_ink' });
    }
  });

  it('caps the strokes and the points', () => {
    expect(INK).toMatchObject({ strokes: 200, points: 4000 });
    const dots = (n: number): Ink => Array.from({ length: n }, (_, i) => [i, i]);
    expect(checkInk(dots(INK.strokes))).toMatchObject({ ok: true });
    expect(checkInk(dots(INK.strokes + 1))).toEqual({ ok: false, reason: 'too_much_ink' });
    const line = (points: number) => Array.from({ length: points * 2 }, (_, i) => i % 7);
    expect(checkInk([line(INK.points)])).toMatchObject({ ok: true });
    expect(checkInk([line(INK.points), [1, 1]])).toEqual({ ok: false, reason: 'too_much_ink' });
    expect(checkInk([line(INK.points / 2), line(INK.points / 2 + 1)])).toEqual({ ok: false, reason: 'too_much_ink' });
    const full = fullInk();
    expect(inkPoints(full)).toBe(INK.points);
    expect(checkInk(full)).toMatchObject({ ok: true });
  });
});

describe('checkEntry with a drawing', () => {
  it('a drawing needs no words, and words need no drawing, but a note needs one of them', () => {
    expect(checkEntry({ ink: SMILE })).toEqual({ ok: true, entry: { name: '', from: '', message: '', ink: SMILE } });
    expect(checkEntry({ message: '  ', name: 'Ana', ink: SMILE })).toMatchObject({ ok: true, entry: { name: 'Ana', message: '', ink: SMILE } });
    expect(checkEntry({ message: 'Hello', ink: SMILE })).toMatchObject({ ok: true, entry: { message: 'Hello', ink: SMILE } });
    // No strokes is no drawing: the entry has no `ink` at all, and still needs its words.
    expect(checkEntry({ message: 'Hello', ink: [] })).toEqual({ ok: true, entry: { name: '', from: '', message: 'Hello' } });
    expect(checkEntry({ message: '', ink: [] })).toEqual({ ok: false, reason: 'empty', field: 'message' });
    expect(checkEntry({ name: 'Ana' })).toEqual({ ok: false, reason: 'empty', field: 'message' });
  });

  it('says what is wrong with a drawing, and still filters the words beside one', () => {
    expect(checkEntry({ message: 'Hello', ink: [[1, 2, 3]] })).toEqual({ ok: false, reason: 'bad_ink', field: 'ink' });
    expect(checkEntry({ message: 'Hello', ink: 'scribble' })).toEqual({ ok: false, reason: 'bad_ink', field: 'ink' });
    expect(checkEntry({ ink: Array.from({ length: INK.strokes + 1 }, () => [1, 1]) })).toEqual({ ok: false, reason: 'too_much_ink', field: 'ink' });
    expect(checkEntry({ message: 'see cheapstuff.com', ink: SMILE })).toEqual({ ok: false, reason: 'link', field: 'message' });
    expect(checkEntry({ name: 'x'.repeat(41), ink: SMILE })).toEqual({ ok: false, reason: 'too_long', field: 'name' });
    expect(checkEntry({ from: 'cunt', ink: SMILE })).toEqual({ ok: false, reason: 'language', field: 'from' });
  });
});

describe('checkBlocks', () => {
  it('takes words at whole-number places on the page, and hands back a copy', () => {
    const blocks: Block[] = [
      { x: 92, y: 150, text: 'Hello' },
      { x: 0, y: INK.h, text: '' },
      { x: INK.w, y: 0, text: 'a\nb' },
    ];
    const res = checkBlocks(blocks);
    expect(res).toEqual({ ok: true, blocks });
    if (res.ok) expect(res.blocks[0]).not.toBe(blocks[0]);
    // Nothing else about a block is kept.
    expect(checkBlocks([{ x: 1, y: 2, text: 'a', colour: 'red' }])).toEqual({ ok: true, blocks: [{ x: 1, y: 2, text: 'a' }] });
    expect(JSON.stringify(checkBlocks([{ x: -0, y: 5, text: 'a' }]))).toBe('{"ok":true,"blocks":[{"x":0,"y":5,"text":"a"}]}');
  });

  it('no words written on the page is fine', () => {
    expect(checkBlocks(undefined)).toEqual({ ok: true, blocks: [] });
    expect(checkBlocks(null)).toEqual({ ok: true, blocks: [] });
    expect(checkBlocks([])).toEqual({ ok: true, blocks: [] });
  });

  it('turns down anything that is not words at places on the page', () => {
    for (const bad of [
      'words',
      7,
      {},
      [null],
      ['Hello'],
      [[92, 150, 'Hello']],
      [{ x: 92, y: 150 }],
      [{ x: 92, y: 150, text: 7 }],
      [{ x: '92', y: 150, text: 'a' }],
      [{ x: 92.5, y: 150, text: 'a' }],
      [{ x: -1, y: 150, text: 'a' }],
      [{ x: INK.w + 1, y: 150, text: 'a' }],
      [{ x: 92, y: INK.h + 1, text: 'a' }],
      [{ x: 92, y: NaN, text: 'a' }],
      [{ x: 92, y: 150, text: 'a' }, 'b'],
    ]) {
      expect(checkBlocks(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: 'bad_blocks' });
    }
  });

  it('there are never more blocks than a message may have lines', () => {
    const at = (n: number): Block[] => Array.from({ length: n }, (_, i) => ({ x: 92, y: 150 + i * 100, text: `${i}` }));
    expect(checkBlocks(at(LIMITS.lines))).toMatchObject({ ok: true });
    expect(checkBlocks(at(LIMITS.lines + 1))).toEqual({ ok: false, reason: 'too_long' });
  });

  it("reads a note's words down the page, each block on a line of its own, and those level with each other from the left", () => {
    expect(
      blocksText([
        { x: 500, y: 900, text: '— Ana' },
        { x: 600, y: 150, text: 'there' },
        { x: 92, y: 150, text: 'Hello\nfrom Lisbon' },
      ]),
    ).toBe('Hello\nfrom Lisbon\nthere\n— Ana');
    expect(blocksText([])).toBe('');
  });
});

describe('checkEntry with words written on the page', () => {
  it('keeps where its words were written, cleaned, and its message is those words read down the page', () => {
    expect(checkEntry({ blocks: [{ x: 500, y: 900, text: '  — Ana ' }, { x: 92, y: 150, text: 'Hello​  from\r\n\n\n\nLisbon!\n' }] })).toEqual({
      ok: true,
      entry: {
        name: '',
        from: '',
        message: 'Hello from\n\nLisbon!\n— Ana',
        blocks: [
          { x: 500, y: 900, text: '— Ana' },
          { x: 92, y: 150, text: 'Hello from\n\nLisbon!' },
        ],
      },
    });
    // With a drawing.
    expect(checkEntry({ blocks: [{ x: 92, y: 150, text: 'A boat' }], ink: SMILE })).toMatchObject({ ok: true, entry: { message: 'A boat', blocks: [{ x: 92, y: 150, text: 'A boat' }], ink: SMILE } });
  });

  it('a block with no words is no block; and the words are the blocks: a message sent beside them is not used', () => {
    expect(checkEntry({ blocks: [{ x: 92, y: 150, text: 'Hi' }, { x: 300, y: 600, text: ' \n ' }], message: 'Something else' })).toEqual({
      ok: true,
      entry: { name: '', from: '', message: 'Hi', blocks: [{ x: 92, y: 150, text: 'Hi' }] },
    });
    expect(checkEntry({ blocks: [{ x: 92, y: 150, text: '   ' }], message: 'Something else' })).toEqual({ ok: false, reason: 'empty', field: 'message' });
    expect(checkEntry({ blocks: [{ x: 92, y: 150, text: '' }], ink: SMILE })).toEqual({ ok: true, entry: { name: '', from: '', message: '', ink: SMILE } });
    // No blocks at all: the message is the words, as it always was.
    expect(checkEntry({ blocks: [], message: 'Hello' })).toEqual({ ok: true, entry: { name: '', from: '', message: 'Hello' } });
  });

  it('holds the words, all together, to what a message may be, and filters them as one', () => {
    // 280 letters, a line break between each block counted: as many as a message may have, and one more is too many.
    const most = [
      { x: 92, y: 150, text: 'a'.repeat(139) },
      { x: 92, y: 600, text: 'b'.repeat(140) },
    ];
    expect(checkEntry({ blocks: most })).toMatchObject({ ok: true });
    expect(checkEntry({ blocks: [most[0], { ...most[1], text: 'b'.repeat(141) }] })).toEqual({ ok: false, reason: 'too_long', field: 'message' });
    // Six lines, however they are shared out; seven are too many (a message's are folded, but these are where they were written).
    const lines = (...n: number[]) => n.map((k, i) => ({ x: 92, y: 150 + i * 200, text: Array.from({ length: k }, (_, j) => `line ${j}`).join('\n') }));
    expect(checkEntry({ blocks: lines(3, 3) })).toMatchObject({ ok: true });
    expect(checkEntry({ blocks: lines(1, 1, 1, 1, 1, 1) })).toMatchObject({ ok: true });
    expect(checkEntry({ blocks: lines(4, 3) })).toEqual({ ok: false, reason: 'too_long', field: 'blocks' });
    expect(checkEntry({ blocks: lines(1, 1, 1, 1, 1, 1, 1) })).toEqual({ ok: false, reason: 'too_long', field: 'blocks' });
    // A link, a handle or a word split across blocks is still one: they are read as one message.
    expect(checkEntry({ blocks: [{ x: 92, y: 150, text: 'Visit cheapstuff.com' }] })).toEqual({ ok: false, reason: 'link', field: 'message' });
    expect(checkEntry({ blocks: [{ x: 92, y: 150, text: 'Follow me' }, { x: 92, y: 300, text: '@someone_here' }] })).toEqual({ ok: false, reason: 'contact', field: 'message' });
    expect(checkEntry({ blocks: [{ x: 92, y: 150, text: 'You' }, { x: 600, y: 150, text: 'cunt' }] })).toEqual({ ok: false, reason: 'language', field: 'message' });
    // And they must be blocks.
    expect(checkEntry({ blocks: 'Hello', ink: SMILE })).toEqual({ ok: false, reason: 'bad_blocks', field: 'blocks' });
    expect(checkEntry({ blocks: [{ x: 92, y: 150, text: 'Hi' }], ink: 'scribble' })).toEqual({ ok: false, reason: 'bad_ink', field: 'ink' });
  });
});

// ── Limits ───────────────────────────────────────────────────────────────────

describe('WriteLimits', () => {
  it('allows three writes per IP per rolling day', () => {
    const l = new WriteLimits({ perIpDaily: 3, dailyCap: 200 });
    const ip = hashIp('203.0.113.5');
    for (let i = 0; i < 3; i++) {
      expect(l.check(ip, T0 + i)).toEqual({ ok: true });
      l.record(ip, T0 + i);
    }
    expect(l.check(ip, T0 + 10)).toEqual({ ok: false, reason: 'ip', retryAt: T0 + DAY });
    expect(l.check(hashIp('203.0.113.6'), T0 + 10)).toEqual({ ok: true });
    expect(l.check(ip, T0 + DAY + 1)).toEqual({ ok: true });
  });

  it('treats one IPv6 /64 as one visitor', () => {
    expect(hashIp('2001:db8:1:2::1')).toBe(hashIp('2001:db8:1:2:ffff::9'));
    expect(hashIp('2001:db8:1:2::1')).not.toBe(hashIp('2001:db8:1:3::1'));
  });

  it("tags an address with the server's own key, so the tag can't be worked back by trying every address", () => {
    const tag = hashIp('203.0.113.5', 'the-session-secret');
    expect(tag).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(tag).toBe(hashIp('203.0.113.5', 'the-session-secret'));
    expect(tag).not.toBe(hashIp('203.0.113.5', 'another-secret'));
    expect(tag).not.toBe(hashIp('203.0.113.5'));
    expect(tag).not.toContain('203');
  });

  it('caps the whole site', () => {
    const l = new WriteLimits({ perIpDaily: 3, dailyCap: 2 });
    l.record(hashIp('1.1.1.1'), T0);
    l.record(hashIp('1.1.1.2'), T0 + 5);
    expect(l.check(hashIp('1.1.1.3'), T0 + 6)).toEqual({ ok: false, reason: 'busy', retryAt: T0 + DAY });
  });

  it('is seeded from stored entries, ignoring old ones', () => {
    const l = new WriteLimits({ perIpDaily: 2, dailyCap: 200 });
    const h = hashIp('9.9.9.9');
    l.seed([{ ipHash: h, createdAt: T0 - DAY - 1 }, { ipHash: h, createdAt: T0 - 100 }, { ipHash: h, createdAt: T0 - 50 }], T0);
    expect(l.check(h, T0)).toMatchObject({ ok: false, reason: 'ip' });
  });

  it('gives a write back when its note is taken out again', () => {
    const l = new WriteLimits({ perIpDaily: 1, dailyCap: 1 });
    const h = hashIp('9.9.9.9');
    l.record(h, T0);
    expect(l.check(h, T0 + 1)).toMatchObject({ ok: false, reason: 'ip' });
    expect(l.check(hashIp('8.8.8.8'), T0 + 1)).toMatchObject({ ok: false, reason: 'busy' });
    // Not this one: nothing was written then.
    l.forget(h, T0 + 5);
    expect(l.check(h, T0 + 6)).toMatchObject({ ok: false, reason: 'ip' });
    l.forget(h, T0);
    expect(l.check(h, T0 + 7)).toEqual({ ok: true });
    expect(l.check(hashIp('8.8.8.8'), T0 + 7)).toEqual({ ok: true });
    // Asked twice, or for a note with no tag: nothing breaks.
    l.forget(h, T0);
    l.forget(undefined, T0);
  });
});

describe('Pace', () => {
  it('lets a visitor save a few times a minute and no faster, and says when the next save may come', () => {
    const p = new Pace({ max: 3, windowMs: 60_000 });
    expect(p.take('a', T0)).toEqual({ ok: true });
    expect(p.take('a', T0 + 1000)).toEqual({ ok: true });
    expect(p.take('a', T0 + 2000)).toEqual({ ok: true });
    expect(p.take('a', T0 + 3000)).toEqual({ ok: false, retryAt: T0 + 60_000 });
    // Turned away, it has not used anything up.
    expect(p.take('a', T0 + 59_999)).toEqual({ ok: false, retryAt: T0 + 60_000 });
    // Someone else is not held up.
    expect(p.take('b', T0 + 3000)).toEqual({ ok: true });
    // The first save has aged out: one more, and then the second one is the wait.
    expect(p.take('a', T0 + 60_001)).toEqual({ ok: true });
    expect(p.take('a', T0 + 60_002)).toEqual({ ok: false, retryAt: T0 + 61_000 });
  });
});

// ── Store ────────────────────────────────────────────────────────────────────

describe('JournalStore', () => {
  it('keeps an IP tag only for the day it is needed', async () => {
    const dir = await tempDir();
    const s = new JournalStore(dir);
    const DAY = 24 * 60 * 60 * 1000;
    await s.add(entry({ id: 'old-entry-000000', createdAt: T0 - DAY - 1, ipHash: 'tagOfLongAgo0000' }));
    await s.add(entry({ id: 'recent-entry-000', createdAt: T0 - 1000, ipHash: 'tagOfToday000000' }));
    // The next write tidies up: yesterday's tag goes, today's stays, and nothing else about the entries changes.
    await s.add(entry({ id: 'new-entry-000000', createdAt: T0, ipHash: 'tagOfNow00000000' }));
    const byId = Object.fromEntries((await s.all()).map((e) => [e.id, e]));
    expect(byId['old-entry-000000']).toEqual(entry({ id: 'old-entry-000000', createdAt: T0 - DAY - 1 }));
    expect(byId['recent-entry-000'].ipHash).toBe('tagOfToday000000');
    expect(byId['new-entry-000000'].ipHash).toBe('tagOfNow00000000');
    // And it is what's on disk.
    const onDisk = JSON.parse(await fs.readFile(s.file, 'utf8')) as { entries: JournalEntry[] };
    expect(onDisk.entries.find((e) => e.id === 'old-entry-000000')).not.toHaveProperty('ipHash');
  });

  it('starts empty, saves atomically and reloads', async () => {
    const dir = await tempDir();
    const s = new JournalStore(path.join(dir, 'nested'));
    expect(await s.all()).toEqual([]);
    expect(await s.writable()).toBe(true);
    const e = entry();
    await s.add(e);
    const files = await fs.readdir(path.join(dir, 'nested'));
    expect(files).toEqual([FILE_NAME]); // no temp files left behind
    const again = new JournalStore(path.join(dir, 'nested'));
    expect(await again.all()).toEqual([e]);
  });

  it('keeps a drawing with its entry, on disk and after a restart', async () => {
    const dir = await tempDir();
    const s = new JournalStore(dir);
    const drawn = entry({ id: 'drawn-entry-0000', message: '', ink: SMILE });
    await s.add(drawn);
    await s.add(entry({ id: 'typed-entry-0000', createdAt: T0 + 1 }));
    const onDisk = JSON.parse(await fs.readFile(s.file, 'utf8')) as { entries: JournalEntry[] };
    expect(onDisk.entries.find((e) => e.id === 'drawn-entry-0000')?.ink).toEqual(SMILE);
    expect(onDisk.entries.find((e) => e.id === 'typed-entry-0000')).not.toHaveProperty('ink');
    const again = new JournalStore(dir);
    expect(await again.get('drawn-entry-0000')).toEqual(drawn);
    // Approving keeps it.
    expect((await again.approve('drawn-entry-0000', T0 + 5))?.ink).toEqual(SMILE);
  });

  it('keeps where the words of a note were written, on disk, after a restart and in what the page is sent; saved again, they are as they are now', async () => {
    const dir = await tempDir();
    const s = new JournalStore(dir);
    const blocks: Block[] = [
      { x: 92, y: 150, text: 'Hello' },
      { x: 500, y: 900, text: '— Ana' },
    ];
    const written = await s.add(entry({ id: 'written-entry-00', name: '', from: '', message: 'Hello\n— Ana', blocks, ink: SMILE }));
    expect((await new JournalStore(dir).get(written.id))?.blocks).toEqual(blocks);
    expect(toPublic(written)).toEqual({ id: written.id, name: '', from: '', message: 'Hello\n— Ana', date: new Date(T0).toISOString(), blocks, ink: SMILE });
    expect(toPublic(entry())).not.toHaveProperty('blocks');
    // The same words in the same places are no change; the same words somewhere else on the page are one.
    expect(await s.update(written.id, { name: '', from: '', message: 'Hello\n— Ana', blocks, ink: SMILE }, T0 + 5)).toEqual({ ok: true, entry: written });
    const moved = await s.update(written.id, { name: '', from: '', message: 'Hello\n— Ana', blocks: [blocks[0], { ...blocks[1], x: 400 }], ink: SMILE }, T0 + 6);
    expect(moved).toMatchObject({ ok: true, entry: { updatedAt: T0 + 6, blocks: [blocks[0], { x: 400, y: 900, text: '— Ana' }] } });
    // A drawing alone, now: the words and their places go.
    const drawn = await s.update(written.id, { name: '', from: '', message: '', ink: SMILE }, T0 + 7);
    expect((drawn as { entry: JournalEntry }).entry).not.toHaveProperty('blocks');
    expect((await new JournalStore(dir).get(written.id))?.message).toBe('');
  });

  it('keeps the drawings together to a size it can carry: past it a note with a drawing is turned away, and words still fit', async () => {
    const s = new JournalStore(await tempDir(), { maxInkPoints: 10 });
    const six = await s.add(entry({ id: 'six-points-00000', ink: [[1, 1, 2, 2, 3, 3], [4, 4, 5, 5, 6, 6]] }));
    await s.add(entry({ id: 'four-points-0000', ink: [[1, 1, 2, 2, 3, 3, 4, 4]] }));
    // Ten points are kept now: not one more.
    await expect(s.add(entry({ id: 'one-point-000000', ink: [[9, 9]] }))).rejects.toBeInstanceOf(StoreFullError);
    await s.add(entry({ id: 'just-words-00000' }));
    expect((await s.all()).map((e) => e.id).sort()).toEqual(['four-points-0000', 'just-words-00000', 'six-points-00000']);
    // Once a drawing is taken out there is room again.
    await s.remove(six.id);
    await s.add(entry({ id: 'one-point-000000', ink: [[9, 9]] }));
    expect((await s.all()).length).toBe(3);
  });

  it('serializes concurrent writes', async () => {
    const s = new JournalStore(await tempDir());
    const many = Array.from({ length: 40 }, (_, i) => entry({ id: `concurrent${String(i).padStart(6, '0')}`, createdAt: T0 + i }));
    await Promise.all(many.map((e) => s.add(e)));
    const reloaded = new JournalStore(s.dir);
    expect((await reloaded.all()).length).toBe(40);
  });

  it('pages published entries newest first', async () => {
    const s = new JournalStore(await tempDir());
    for (let i = 0; i < 5; i++) await s.add(entry({ id: `published${String(i).padStart(7, '0')}`, createdAt: T0 + i * 1000, status: 'published' }));
    await s.add(entry({ id: 'pendingentry0000', createdAt: T0 + 99_000 }));
    const p1 = await s.published({ limit: 2 });
    expect(p1.entries.map((e) => e.createdAt)).toEqual([T0 + 4000, T0 + 3000]);
    expect(p1.total).toBe(5);
    const p2 = await s.published({ limit: 2, before: p1.next! });
    expect(p2.entries.map((e) => e.createdAt)).toEqual([T0 + 2000, T0 + 1000]);
    const p3 = await s.published({ limit: 2, before: p2.next! });
    expect(p3.entries.map((e) => e.createdAt)).toEqual([T0]);
    expect(p3.next).toBeNull();
  });

  it('approves and removes', async () => {
    const s = new JournalStore(await tempDir());
    const e = await s.add(entry());
    expect(await s.approve('nope')).toBeUndefined();
    expect(await s.approve(e.id, T0 + 5)).toMatchObject({ status: 'published', publishedAt: T0 + 5, via: 'admin' });
    expect(await s.remove(e.id)).toMatchObject({ id: e.id });
    expect(await s.all()).toEqual([]);
  });

  it('saves a waiting note again, and nothing else', async () => {
    const dir = await tempDir();
    const s = new JournalStore(dir);
    const e = await s.add(entry({ ipHash: 'tag', editHash: 'hash', judgedAt: T0 }));
    const saved = await s.update(e.id, { name: 'Ana', from: 'Porto', message: 'Hello again!', ink: [[1, 2, 3, 4]] }, T0 + 9);
    // What it says and shows is replaced; who wrote it, when, and by what right stay; Claude's old verdict goes.
    expect(saved).toEqual({ ok: true, entry: { id: e.id, name: 'Ana', from: 'Porto', message: 'Hello again!', ink: [[1, 2, 3, 4]], createdAt: T0, updatedAt: T0 + 9, status: 'pending', ipHash: 'tag', editHash: 'hash' } });
    expect(changedAt(e)).toBe(T0);
    expect(changedAt((saved as { entry: JournalEntry }).entry)).toBe(T0 + 9);
    // A drawing can be taken off again.
    const plain = await s.update(e.id, { name: '', from: '', message: 'Only words now' }, T0 + 20);
    expect(plain).toMatchObject({ ok: true, entry: { message: 'Only words now', updatedAt: T0 + 20 } });
    expect((plain as { entry: JournalEntry }).entry).not.toHaveProperty('ink');
    // It is what's on disk.
    expect((await new JournalStore(dir).get(e.id))?.message).toBe('Only words now');

    expect(await s.update('nope', { name: '', from: '', message: 'x' })).toEqual({ ok: false, reason: 'gone' });
    await s.approve(e.id, T0 + 30);
    expect(await s.update(e.id, { name: '', from: '', message: 'Too late' }, T0 + 40)).toMatchObject({ ok: false, reason: 'glued' });
    expect((await s.get(e.id))?.message).toBe('Only words now');
  });

  it('a save that changes nothing changes nothing: not its time, not the file', async () => {
    const dir = await tempDir();
    const s = new JournalStore(dir);
    const e = await s.add(entry({ name: 'Ana', from: 'Porto', message: 'Hello!', ink: [[1, 2, 3, 4]], editHash: 'hash', judgedAt: T0 }));
    const before = (await fs.stat(s.file)).mtimeMs;
    const again = await s.update(e.id, { name: 'Ana', from: 'Porto', message: 'Hello!', ink: [[1, 2, 3, 4]] }, T0 + 50);
    // The very note that was there: still as it was last looked at (and as Claude last read it).
    expect(again).toEqual({ ok: true, entry: e });
    expect(changedAt((await s.get(e.id))!)).toBe(T0);
    expect((await fs.stat(s.file)).mtimeMs).toBe(before);
    expect(await s.approveSeen(e.id, T0, 'admin', T0 + 60)).toMatchObject({ ok: true });
    // Any difference at all is a change: a word, the name, a point of the drawing, the drawing going.
    for (const [i, input] of [
      { name: 'Ana', from: 'Porto', message: 'Hello.', ink: [[1, 2, 3, 4]] },
      { name: 'Anna', from: 'Porto', message: 'Hello!', ink: [[1, 2, 3, 4]] },
      { name: 'Ana', from: 'Porto', message: 'Hello!', ink: [[1, 2, 3, 5]] },
      { name: 'Ana', from: 'Porto', message: 'Hello!' },
    ].entries()) {
      const t = new JournalStore(await tempDir());
      const f = await t.add(entry({ name: 'Ana', from: 'Porto', message: 'Hello!', ink: [[1, 2, 3, 4]] }));
      expect(await t.update(f.id, input, T0 + 70 + i)).toMatchObject({ ok: true, entry: { updatedAt: T0 + 70 + i } });
    }
  });

  it('adds a note once: a second with the same key is the first, handed back', async () => {
    const dir = await tempDir();
    const s = new JournalStore(dir);
    const [a, b] = await Promise.all([s.add(entry({ id: 'noteA_0123456789', editHash: 'same-key', message: 'first to arrive' })), s.add(entry({ id: 'noteB_0123456789', editHash: 'same-key', message: 'second' }))]);
    expect([a.id, b.id]).toEqual(['noteA_0123456789', 'noteA_0123456789']);
    expect((await new JournalStore(dir).all()).map((e) => e.message)).toEqual(['first to arrive']);
    // Notes with no key at all (from before notes had them) are all their own.
    await s.add(entry({ id: 'noteC_0123456789' }));
    await s.add(entry({ id: 'noteD_0123456789' }));
    expect(await s.all()).toHaveLength(3);
  });

  it('finds a note by the hash of its key', async () => {
    const s = new JournalStore(await tempDir());
    const a = await s.add(entry({ id: 'noteA_0123456789', editHash: 'hash-a' }));
    await s.add(entry({ id: 'noteB_0123456789' }));
    expect(await s.byEditHash('hash-a')).toEqual(a);
    expect(await s.byEditHash('hash-b')).toBeUndefined();
  });

  it('counts a note\'s own drawing once when it is saved again', async () => {
    const s = new JournalStore(await tempDir(), { maxInkPoints: 6 });
    const a = await s.add(entry({ ink: [[1, 1, 2, 2, 3, 3]] }));
    const b = await s.add(entry({ ink: [[1, 1, 2, 2]] }));
    // The same size again fits (its old drawing makes way); a bigger one would push the journal past what it carries.
    expect(await s.update(b.id, { name: '', from: '', message: '', ink: [[5, 5, 6, 6, 7, 7]] })).toMatchObject({ ok: true });
    await expect(s.update(a.id, { name: '', from: '', message: '', ink: [[1, 1, 2, 2, 3, 3, 4, 4]] })).rejects.toBeInstanceOf(StoreFullError);
    expect((await s.get(a.id))?.ink).toEqual([[1, 1, 2, 2, 3, 3]]);
  });

  it('glues in only the note that was looked at', async () => {
    const s = new JournalStore(await tempDir());
    const e = await s.add(entry());
    await s.update(e.id, { name: 'Ana', from: 'Lisbon', message: 'Changed my mind' }, T0 + 50);
    // The owner looked before the change: nothing is glued in, and they get the note as it is now.
    const stale = await s.approveSeen(e.id, T0, 'admin', T0 + 60);
    expect(stale).toMatchObject({ ok: false, reason: 'changed', entry: { message: 'Changed my mind', status: 'pending' } });
    expect((await s.get(e.id))?.status).toBe('pending');
    const fresh = await s.approveSeen(e.id, T0 + 50, 'admin', T0 + 70);
    expect(fresh).toMatchObject({ ok: true, entry: { status: 'published', publishedAt: T0 + 70, via: 'admin', message: 'Changed my mind' } });
    // Already in: asked again, it is simply there.
    expect(await s.approveSeen(e.id, T0, 'admin', T0 + 80)).toMatchObject({ ok: true, entry: { publishedAt: T0 + 70 } });
    expect(await s.approveSeen('nope', T0)).toEqual({ ok: false, reason: 'gone' });
  });

  it('takes a waiting note out for its writer, never one that is in the journal', async () => {
    const s = new JournalStore(await tempDir());
    const waiting = await s.add(entry());
    const glued = await s.add(entry());
    await s.approve(glued.id);
    expect(await s.removePending(waiting.id)).toMatchObject({ id: waiting.id });
    expect(await s.removePending(glued.id)).toBeUndefined();
    expect(await s.removePending('nope')).toBeUndefined();
    expect((await s.all()).map((e) => e.id)).toEqual([glued.id]);
  });

  it('refuses entries beyond the cap', async () => {
    const s = new JournalStore(await tempDir(), { maxEntries: 2 });
    await s.add(entry());
    await s.add(entry());
    await expect(s.add(entry())).rejects.toBeInstanceOf(StoreFullError);
    expect((await s.all()).length).toBe(2);
  });

  it('sets an unreadable file aside instead of overwriting it', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, FILE_NAME), '{not json');
    const logs: object[] = [];
    const s = new JournalStore(dir, { log: (e) => logs.push(e) });
    expect(await s.all()).toEqual([]);
    expect((await fs.readdir(dir)).some((f) => f.startsWith(`${FILE_NAME}.unreadable-`))).toBe(true);
    expect(logs[0]).toMatchObject({ event: 'store_unreadable' });
  });

  it('reports an unwritable folder', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'a-file');
    await fs.writeFile(file, '');
    expect(await new JournalStore(path.join(file, 'journal')).writable()).toBe(false);
  });
});

// ── Config ───────────────────────────────────────────────────────────────────

describe('getJournalConfig', () => {
  it('has safe defaults', () => {
    expect(getJournalConfig({}, '/app')).toEqual({ dir: '/app/data/journal', dirSet: false, moderation: 'open', adminToken: undefined, perIpDaily: 3, dailyCap: 200, maxStored: 5000 });
  });
  it('reads the environment', () => {
    expect(
      getJournalConfig({ JOURNAL_DIR: '/data/journal', JOURNAL_MODERATION: 'AUTO', JOURNAL_ADMIN_TOKEN: ' t ', JOURNAL_DAILY_CAP: '50', JOURNAL_MAX_ENTRIES: 'lots' }, '/app'),
    ).toEqual({ dir: '/data/journal', dirSet: true, moderation: 'auto', adminToken: 't', perIpDaily: 3, dailyCap: 50, maxStored: 5000 });
    expect(getJournalConfig({ JOURNAL_MODERATION: 'yolo' }).moderation).toBe('open');
    expect(getJournalConfig({ JOURNAL_MODERATION: 'QUEUE' }).moderation).toBe('queue');
  });
});

// ── Moderation (Claude mocked) ──────────────────────────────────────────────

describe('moderation', () => {
  let mock: Awaited<ReturnType<typeof startMockAnthropic>>;
  let client: Anthropic;
  beforeAll(async () => {
    mock = await startMockAnthropic();
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic({ apiKey: 'test', baseURL: mock.url, maxRetries: 0 });
  });
  afterAll(() => mock?.close());

  const clean = { name: 'Ana', from: 'Lisbon', message: 'Hello from the coast' };

  it('asks for a schema-bound verdict, with the entry quoted', async () => {
    expect(await classify(clean, { client, model: 'claude-opus-5-5' })).toBe('ok');
    const req = mock.requests.at(-1)!;
    expect(req.kind).toBe('gate');
    expect(req.body.output_config.format.schema.properties.verdict.enum).toEqual(['ok', 'review']);
    expect(req.body.messages[0].content).toContain(JSON.stringify(clean));
    expect(req.body.stream).toBeUndefined();
  });

  it('fails closed: other verdicts, errors and timeouts all queue', async () => {
    const logs: any[] = [];
    expect(await classify({ ...clean, message: 'MOCK_ABUSE' }, { client, model: 'claude-opus-5-5' })).toBe('review');
    expect(await classify({ ...clean, message: 'MOCK_GATE_ERROR' }, { client, model: 'claude-opus-5-5', log: (e) => logs.push(e) })).toBe('review');
    expect(logs.at(-1)).toMatchObject({ verdict: 'error', failClosed: true });
    expect(await classify({ ...clean, message: 'MOCK_SLOW_GATE' }, { client, model: 'claude-opus-5-5', timeoutMs: 200 })).toBe('review');
    expect(await classify(clean, { client: undefined, model: 'x' })).toBe('review');
  });

  it('only auto mode with a client can publish', async () => {
    const before = mock.requests.length;
    expect(await decide(clean, 'queue', { client, model: 'claude-opus-5-5' })).toBe('pending');
    expect(mock.requests.length).toBe(before); // queue mode never asks Claude
    expect(await decide(clean, 'auto', { client: undefined, model: 'claude-opus-5-5' })).toBe('pending');
    expect(await decide(clean, 'auto', { client, model: 'claude-opus-5-5' })).toBe('published');
    expect(await decide({ ...clean, message: 'MOCK_OFFTOPIC' }, 'auto', { client, model: 'claude-opus-5-5' })).toBe('pending');
  });

  it('a drawing always waits for the owner: Claude is not even asked', async () => {
    const before = mock.requests.length;
    // The same words publish at once without the drawing (the test above).
    expect(await decide({ ...clean, ink: SMILE }, 'auto', { client, model: 'claude-opus-5-5' })).toBe('pending');
    expect(await decide({ name: '', from: '', message: '', ink: [[5, 5]] }, 'auto', { client, model: 'claude-opus-5-5' })).toBe('pending');
    expect(await decide({ ...clean, ink: SMILE }, 'queue', { client, model: 'claude-opus-5-5' })).toBe('pending');
    expect(mock.requests.length).toBe(before);
    // No strokes is no drawing.
    expect(await decide({ ...clean, ink: [] }, 'auto', { client, model: 'claude-opus-5-5' })).toBe('published');
  });

  it('shows Claude the words only, never the points of a drawing', async () => {
    await classify({ ...clean, ink: SMILE }, { client, model: 'claude-opus-5-5' });
    const sent = mock.requests.at(-1)!.body.messages[0].content as string;
    expect(sent).toContain(JSON.stringify(clean));
    expect(sent).not.toContain('ink');
    expect(sent).not.toContain('300,500');
  });
});

// ── Handlers ─────────────────────────────────────────────────────────────────

describe('handlers', () => {
  let mock: Awaited<ReturnType<typeof startMockAnthropic>>;
  let client: Anthropic;
  beforeAll(async () => {
    mock = await startMockAnthropic();
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic({ apiKey: 'test', baseURL: mock.url, maxRetries: 0 });
  });
  afterAll(() => mock?.close());
  afterEach(() => {});

  async function rt(env: Record<string, string> = {}, withClient = false): Promise<JournalRuntime> {
    const r = createJournalRuntime({ JOURNAL_DIR: await tempDir(), JOURNAL_ADMIN_TOKEN: TOKEN, ...env }, { client: () => (withClient ? client : undefined) });
    r.allowedOrigins = () => [ORIGIN];
    r.trustProxyHops = () => 1;
    r.clientIpHeader = () => 'x-real-ip';
    r.ipKey = () => 'journal-test-key';
    r.model = () => 'claude-opus-5-5';
    return r;
  }

  let ip = 1;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new Request('http://localhost/api/journal/entries/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-real-ip': `198.51.100.${ip++}`, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  /** The page saving a note again. A different address each time unless one is given: the key is the right, not the address. */
  const put = (body: unknown, headers: Record<string, string> = {}) =>
    new Request('http://localhost/api/journal/entries/', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-real-ip': `198.51.100.${ip++}`, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const admin = (method: 'GET' | 'POST', body?: unknown, token = TOKEN) =>
    new Request('http://localhost/api/journal/admin/entries/', {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it('queues a new entry by default and keeps it off the public list', async () => {
    const r = await rt();
    const res = await createEntry(post({ name: 'Ana', from: 'Lisbon', message: 'Hello!' }), r);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'pending', entry: { name: 'Ana', from: 'Lisbon', message: 'Hello!' } });
    expect(body.entry.id).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(body.entry).not.toHaveProperty('ipHash');
    // The page gets a key to save the note again with. The server keeps only a hash of it, and shows neither to anyone.
    expect(body.key).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(body.entry).not.toHaveProperty('editHash');
    const kept = await r.store.get(body.entry.id);
    expect(kept?.editHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(kept)).not.toContain(body.key);
    expect(JSON.stringify(await (await adminList(admin('GET'), r)).json())).not.toContain(kept!.editHash);
    const list = await listEntries(new Request(`http://localhost/api/journal/entries/?check=${body.entry.id}`), r);
    expect(list.headers.get('cache-control')).toMatch(/max-age=5/);
    expect(await list.json()).toEqual({ entries: [], next: null, total: 0, status: { [body.entry.id]: 'pending' } });
  });

  it('checks origin, size, shape and content', async () => {
    const r = await rt();
    expect((await createEntry(post({ message: 'hi' }, { origin: 'https://evil.example' }), r)).status).toBe(403);
    const huge = await createEntry(post('{"message": "' + 'x'.repeat(MAX_BODY_BYTES) + '"}'), r);
    expect(huge.status).toBe(413);
    expect(await huge.json()).toEqual({ reason: 'too_large' });
    // Under the size limit (which has room for a drawing), words are still held to their own.
    const long = await createEntry(post('{"message": "' + 'x'.repeat(5000) + '"}'), r);
    expect(long.status).toBe(422);
    expect(await long.json()).toEqual({ reason: 'too_long', field: 'message' });
    expect((await createEntry(post('not json'), r)).status).toBe(400);
    expect((await createEntry(post([1]), r)).status).toBe(400);
    expect((await createEntry(post({ message: 7 }), r)).status).toBe(400);
    const bad = await createEntry(post({ message: 'buy at cheap.shop' }), r);
    expect(bad.status).toBe(422);
    expect(await bad.json()).toEqual({ reason: 'link', field: 'message' });
    expect(await r.store.all()).toEqual([]);
  });

  it('limits each IP to three entries a day', async () => {
    const r = await rt();
    const h = { 'x-real-ip': '192.0.2.77' };
    for (let i = 0; i < 3; i++) expect((await createEntry(post({ message: `hi ${i}` }, h), r)).status).toBe(201);
    const res = await createEntry(post({ message: 'one more' }, h), r);
    expect(res.status).toBe(429);
    expect((await res.json()).reason).toBe('ip');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(80_000);
  });

  it('caps the whole site with JOURNAL_DAILY_CAP', async () => {
    const r = await rt({ JOURNAL_DAILY_CAP: '2' });
    expect((await createEntry(post({ message: 'a' }), r)).status).toBe(201);
    expect((await createEntry(post({ message: 'b' }), r)).status).toBe(201);
    expect(await (await createEntry(post({ message: 'c' }), r)).json()).toMatchObject({ reason: 'busy' });
  });

  it('remembers the per-IP count across a restart', async () => {
    const r = await rt({ JOURNAL_PER_IP_DAILY: '1' });
    expect((await createEntry(post({ message: 'a' }, { 'x-real-ip': '192.0.2.8' }), r)).status).toBe(201);
    const restarted = createJournalRuntime({ JOURNAL_DIR: r.config.dir, JOURNAL_PER_IP_DAILY: '1' }, { client: () => undefined });
    restarted.allowedOrigins = () => [ORIGIN];
    restarted.trustProxyHops = r.trustProxyHops;
    restarted.clientIpHeader = r.clientIpHeader;
    // The same server, so the same secret: its tags for an address are the same as before.
    restarted.ipKey = r.ipKey;
    expect((await createEntry(post({ message: 'b' }, { 'x-real-ip': '192.0.2.8' }), restarted)).status).toBe(429);
    const raw = await fs.readFile(path.join(r.config.dir, FILE_NAME), 'utf8');
    expect(raw).not.toContain('192.0.2.8');
  });

  it('pretends to take a honeypot entry but keeps nothing', async () => {
    const r = await rt();
    const res = await createEntry(post({ message: 'hello', website: 'http://x' }), r);
    expect(res.status).toBe(201);
    expect(await r.store.all()).toEqual([]);
  });

  it('open mode (the default): every note goes up once it has been left alone, a drawing too, and nobody is asked', async () => {
    const r = await rt({}, true);
    const asked = mock.requests.length;
    const words = await (await createEntry(post({ message: 'Hello from Leeds' }), r, undefined, T0)).json();
    const drawn = await (await createEntry(post({ message: '', ink: [[10, 10, 200, 300]] }), r, undefined, T0)).json();
    expect([words.status, drawn.status]).toEqual(['pending', 'pending']);
    // Still being written: nothing goes up yet.
    await settle(r, T0 + SETTLE_MS - 1);
    expect((await r.store.all()).every((e) => e.status === 'pending')).toBe(true);
    await settle(r, T0 + SETTLE_MS);
    expect(await r.store.get(words.entry.id)).toMatchObject({ status: 'published', via: 'auto' });
    expect(await r.store.get(drawn.entry.id)).toMatchObject({ status: 'published', via: 'auto' });
    expect(mock.requests.length).toBe(asked);
    // The filter still turns things away before they are saved.
    expect((await createEntry(post({ message: 'buy now at spam.example.com' }), r, undefined, T0)).status).toBe(422);
  });

  it('auto mode: a note waits at first; left alone long enough, Claude reads it, and what passes is glued in', async () => {
    const r = await rt({ JOURNAL_MODERATION: 'auto' }, true);
    const asked = mock.requests.length;
    // Its first save is not its last word: nothing is read yet, whatever it says.
    const ok = await (await createEntry(post({ name: 'Kai', message: 'Building a kite shop in Tarifa' }), r, undefined, T0)).json();
    expect(ok.status).toBe('pending');
    const meh = await (await createEntry(post({ message: 'MOCK_ABUSE you' }), r, undefined, T0)).json();
    expect(meh.status).toBe('pending');
    await settle(r, T0 + SETTLE_MS - 1);
    expect(mock.requests.length).toBe(asked);
    expect((await r.store.all()).every((e) => e.status === 'pending')).toBe(true);

    await settle(r, T0 + SETTLE_MS);
    expect(mock.requests.length).toBe(asked + 2);
    expect(await r.store.get(ok.entry.id)).toMatchObject({ status: 'published', via: 'auto', publishedAt: T0 + SETTLE_MS });
    const list = await (await listEntries(new Request('http://localhost/api/journal/entries/'), r)).json();
    expect(list.entries).toEqual([{ id: ok.entry.id, name: 'Kai', from: '', message: 'Building a kite shop in Tarifa', date: expect.any(String) }]);

    // The other waits for the owner, and Claude is not asked about it again as long as it stays as it is.
    await settle(r, T0 + SETTLE_MS + 60_000);
    expect(mock.requests.length).toBe(asked + 2);
    expect(await r.store.get(meh.entry.id)).toMatchObject({ status: 'pending', judgedAt: T0 });
    // Its writer changes it: it is a new note to read, once it has been left alone again.
    expect((await updateEntry(put({ id: meh.entry.id, key: meh.key, message: 'Hello from Oslo' }), r, undefined, T0 + SETTLE_MS + 120_000)).status).toBe(200);
    await settle(r, T0 + SETTLE_MS + 180_000);
    expect(mock.requests.length).toBe(asked + 2);
    await settle(r, T0 + 2 * SETTLE_MS + 120_000);
    expect(mock.requests.length).toBe(asked + 3);
    expect(await r.store.get(meh.entry.id)).toMatchObject({ status: 'published', via: 'auto', message: 'Hello from Oslo' });
  });

  it('auto mode: a note changed while Claude was reading it is not glued in as it was read', async () => {
    const r = await rt({ JOURNAL_MODERATION: 'auto' }, true);
    const made = await (await createEntry(post({ message: 'Building a kite shop in Tarifa' }), r, undefined, T0)).json();
    const pass = settle(r, T0 + SETTLE_MS);
    // (The pass is on its way; one at a time.)
    expect(settle(r, T0 + SETTLE_MS)).toBe(pass);
    await r.store.update(made.entry.id, { name: '', from: '', message: 'Something else entirely' }, T0 + SETTLE_MS + 1);
    await pass;
    expect(await r.store.get(made.entry.id)).toMatchObject({ status: 'pending', message: 'Something else entirely' });
    // The queue alone never asks anyone.
    const queue = await rt({}, true);
    const before = mock.requests.length;
    await createEntry(post({ message: 'hi' }), queue, undefined, T0);
    await settle(queue, T0 + DAY);
    expect(mock.requests.length).toBe(before);
  });

  it('auto mode without an Anthropic key behaves like the queue', async () => {
    const r = await rt({ JOURNAL_MODERATION: 'auto' }, false);
    expect((await (await createEntry(post({ message: 'hi' }), r)).json()).status).toBe('pending');
  });

  it('keeps a drawing with the note: in the answer, in the queue, and in the journal once it is glued in', async () => {
    const r = await rt();
    const res = await createEntry(post({ name: 'Ana', from: 'Lisbon', message: 'Hello!', ink: SMILE }), r);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ status: 'pending', key: expect.any(String), entry: { id: expect.any(String), name: 'Ana', from: 'Lisbon', message: 'Hello!', date: expect.any(String), ink: SMILE } });
    // A drawing with no words at all.
    const only = await (await createEntry(post({ ink: [[10, 10, 500, 700]] }), r)).json();
    expect(only).toMatchObject({ status: 'pending', entry: { message: '', name: '', from: '', ink: [[10, 10, 500, 700]] } });

    // Waiting: the owner sees the drawing, the public list has nothing.
    const waiting = await (await adminList(admin('GET'), r)).json();
    expect(waiting.pending.find((e: any) => e.id === body.entry.id).ink).toEqual(SMILE);
    expect(waiting.pending.find((e: any) => e.id === only.entry.id).ink).toEqual([[10, 10, 500, 700]]);
    expect((await (await listEntries(new Request('http://localhost/api/journal/entries/'), r)).json()).entries).toEqual([]);

    expect((await adminAction(admin('POST', { id: body.entry.id, action: 'approve' }), r)).status).toBe(200);
    const list = await (await listEntries(new Request(`http://localhost/api/journal/entries/?check=${body.entry.id},${only.entry.id}`), r)).json();
    expect(list.entries).toEqual([{ id: body.entry.id, name: 'Ana', from: 'Lisbon', message: 'Hello!', date: body.entry.date, ink: SMILE }]);
    expect(list.status).toEqual({ [body.entry.id]: 'published', [only.entry.id]: 'pending' });
    // And it is what's on disk.
    const onDisk = JSON.parse(await fs.readFile(path.join(r.config.dir, FILE_NAME), 'utf8')) as { entries: JournalEntry[] };
    expect(onDisk.entries.find((e) => e.id === body.entry.id)).toMatchObject({ status: 'published', via: 'admin', ink: SMILE });
  });

  it('keeps where the words were written: in the answer, in the queue, and in the journal once it is glued in', async () => {
    const r = await rt();
    const blocks: Block[] = [
      { x: 500, y: 900, text: '— Ana' },
      { x: 92, y: 150, text: 'Hello from the coast' },
    ];
    const res = await createEntry(post({ blocks, ink: SMILE }), r);
    expect(res.status).toBe(201);
    const body = await res.json();
    // Its message is its words read down the page: what the owner reads, and the plain page shows.
    expect(body).toEqual({ status: 'pending', key: expect.any(String), entry: { id: expect.any(String), name: '', from: '', message: 'Hello from the coast\n— Ana', date: expect.any(String), blocks, ink: SMILE } });
    const waiting = (await (await adminList(admin('GET'), r)).json()).pending[0];
    expect(waiting).toMatchObject({ message: 'Hello from the coast\n— Ana', blocks });
    // Saved again with its words moved and some more written: the same note, as it is now.
    const now = [{ ...blocks[0], y: 1000 }, blocks[1], { x: 600, y: 400, text: 'and a boat' }];
    expect((await updateEntry(put({ id: body.entry.id, key: body.key, blocks: now, ink: SMILE }), r)).status).toBe(200);
    expect(await r.store.get(body.entry.id)).toMatchObject({ message: 'Hello from the coast\nand a boat\n— Ana', blocks: now });
    expect((await adminAction(admin('POST', { id: body.entry.id, action: 'approve' }), r)).status).toBe(200);
    const list = await (await listEntries(new Request('http://localhost/api/journal/entries/'), r)).json();
    expect(list.entries).toEqual([{ id: body.entry.id, name: '', from: '', message: 'Hello from the coast\nand a boat\n— Ana', date: body.entry.date, blocks: now, ink: SMILE }]);
    // Words that are not words at places on the page are turned down, and nothing is kept.
    const bad = await createEntry(post({ blocks: [{ x: 92, y: 9999, text: 'Hi' }] }), r);
    expect(bad.status).toBe(422);
    expect(await bad.json()).toEqual({ reason: 'bad_blocks', field: 'blocks' });
    const many = await createEntry(post({ blocks: Array.from({ length: LIMITS.lines + 1 }, (_, i) => ({ x: 92, y: 100 + i * 100, text: 'Hi' })) }), r);
    expect(await many.json()).toEqual({ reason: 'too_long', field: 'blocks' });
    expect(await r.store.all()).toHaveLength(1);
  });

  it('auto mode reads a note written on the page as its words, read down the page, and its words alone', async () => {
    const r = await rt({ JOURNAL_MODERATION: 'auto' }, true);
    const placed: Block[] = [
      { x: 500, y: 900, text: '— Kai' },
      { x: 92, y: 150, text: 'Building a kite shop in Tarifa' },
    ];
    const made = await (await createEntry(post({ blocks: placed }), r, undefined, T0)).json();
    await settle(r, T0 + SETTLE_MS);
    const sent = mock.requests.at(-1)!.body.messages[0].content as string;
    expect(sent).toContain(JSON.stringify({ name: '', from: '', message: 'Building a kite shop in Tarifa\n— Kai' }));
    expect(sent).not.toContain('900');
    expect(await r.store.get(made.entry.id)).toMatchObject({ status: 'published', via: 'auto', blocks: placed });
  });

  it('turns down a drawing that is not one, or is too much, and keeps nothing of it', async () => {
    const r = await rt();
    for (const [ink, reason] of [
      ['scribble', 'bad_ink'],
      [[[1, 2, 3]], 'bad_ink'],
      [[[10.5, 20]], 'bad_ink'],
      [[[10, 20, 3000, 20]], 'bad_ink'],
      [[[[10, 20]]], 'bad_ink'],
      [Array.from({ length: INK.strokes + 1 }, () => [1, 1]), 'too_much_ink'],
      [[Array.from({ length: (INK.points + 1) * 2 }, () => 9)], 'too_much_ink'],
    ] as const) {
      const res = await createEntry(post({ message: 'With a drawing', ink }), r);
      expect(res.status, JSON.stringify(ink).slice(0, 40)).toBe(422);
      expect(await res.json()).toEqual({ reason, field: 'ink' });
    }
    // No words and no strokes is still nothing to leave.
    expect(await (await createEntry(post({ message: '', ink: [] }), r)).json()).toEqual({ reason: 'empty', field: 'message' });
    expect(await r.store.all()).toEqual([]);
  });

  it('has room in a request for the largest drawing there may be, with the longest words', async () => {
    const r = await rt();
    // (And words written on the page: the most a message may be, in as many blocks as it may have lines.)
    const blocks = Array.from({ length: LIMITS.lines }, (_, i) => ({ x: INK.w, y: INK.h - i, text: '🌍'.repeat(i ? 46 : 45) }));
    expect([...blocksText(blocks)].length).toBe(LIMITS.message);
    const body = JSON.stringify({ name: '🌍'.repeat(40), from: '🌍'.repeat(40), message: '🌍'.repeat(280), blocks, website: '', ink: fullInk() });
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(Buffer.byteLength(body)).toBeGreaterThan(40_000);
    const res = await createEntry(post(body), r);
    expect(res.status).toBe(201);
    expect(inkPoints((await res.json()).entry.ink)).toBe(INK.points);
  });

  it('auto mode never publishes a note with a drawing, whatever its words', async () => {
    const r = await rt({ JOURNAL_MODERATION: 'auto' }, true);
    const words = { name: 'Kai', message: 'Building a kite shop in Tarifa' };
    const asked = mock.requests.length;
    await createEntry(post(words), r, undefined, T0);
    const drawn = await (await createEntry(post({ ...words, ink: SMILE }), r, undefined, T0)).json();
    expect(drawn.status).toBe('pending');
    expect((await (await createEntry(post({ ink: [[5, 5]] }), r, undefined, T0)).json()).status).toBe('pending');
    // Left alone long enough, the words alone go in. The same words with a drawing wait, and so does a
    // drawing on its own, however long they are left: Claude is asked about neither.
    await settle(r, T0 + DAY);
    expect(mock.requests.length).toBe(asked + 1);
    const list = await (await listEntries(new Request('http://localhost/api/journal/entries/'), r)).json();
    expect(list.entries.map((e: any) => e.message)).toEqual([words.message]);
    expect(list.entries[0]).not.toHaveProperty('ink');
    expect(await r.store.get(drawn.entry.id)).toMatchObject({ status: 'pending', ink: SMILE });
    expect(await r.store.get(drawn.entry.id)).not.toHaveProperty('publishedAt');
  });

  it('says the journal is full when the drawings already kept fill their share, and still takes words', async () => {
    const r = await rt();
    r.store = new JournalStore(r.config.dir, { maxInkPoints: 5 });
    expect((await createEntry(post({ ink: [[1, 1, 2, 2, 3, 3]] }), r)).status).toBe(201);
    const res = await createEntry(post({ message: 'One more', ink: SMILE }), r);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ reason: 'full' });
    expect((await createEntry(post({ message: 'Just words' }), r)).status).toBe(201);
    expect((await r.store.all()).length).toBe(2);
  });

  it('a honeypot entry with a drawing is thanked and dropped like any other', async () => {
    const r = await rt();
    const res = await createEntry(post({ ink: SMILE, website: 'http://x' }), r);
    expect(res.status).toBe(201);
    expect(await r.store.all()).toEqual([]);
  });

  it('a note is saved again by the page that began it: the same note, as it is now', async () => {
    const r = await rt();
    const made = await (await createEntry(post({ name: 'Ana', message: 'Hel' }), r, undefined, T0)).json();
    const res = await updateEntry(put({ id: made.entry.id, key: made.key, name: 'Ana', from: 'Lisbon', message: 'Hello from the coast!', ink: SMILE }), r, undefined, T0 + 4000);
    expect(res.status).toBe(200);
    // Still one note, still waiting, dated when it was begun.
    expect(await res.json()).toEqual({ status: 'pending', entry: { id: made.entry.id, name: 'Ana', from: 'Lisbon', message: 'Hello from the coast!', date: made.entry.date, ink: SMILE } });
    expect(await r.store.all()).toHaveLength(1);
    expect(await r.store.get(made.entry.id)).toMatchObject({ createdAt: T0, updatedAt: T0 + 4000, status: 'pending', ink: SMILE });
    // The drawing can come off again, and the words can go while the drawing stays.
    await updateEntry(put({ id: made.entry.id, key: made.key, message: 'Just words' }), r, undefined, T0 + 8000);
    expect(await r.store.get(made.entry.id)).not.toHaveProperty('ink');
    expect((await updateEntry(put({ id: made.entry.id, key: made.key, message: '', ink: [[5, 5]] }), r, undefined, T0 + 12_000)).status).toBe(200);
    expect(await r.store.get(made.entry.id)).toMatchObject({ message: '', ink: [[5, 5]] });
  });

  it('saving again needs the note\'s own key, and is checked like a first save', async () => {
    const r = await rt();
    const made = await (await createEntry(post({ message: 'Hello!' }), r)).json();
    const other = await (await createEntry(post({ message: 'Another note' }), r)).json();
    const id = made.entry.id;
    const same = async () => expect((await r.store.get(id))?.message).toBe('Hello!');

    // No key, a bad one, someone else's, or the note's own id used as one: not theirs to change.
    expect((await updateEntry(put({ id, message: 'Mine now' }), r)).status).toBe(400);
    expect((await updateEntry(put({ id, key: 'short', message: 'Mine now' }), r)).status).toBe(400);
    expect((await updateEntry(put({ id: '../../x', key: made.key, message: 'Mine now' }), r)).status).toBe(400);
    for (const key of [other.key, id, 'A'.repeat(16)]) {
      const res = await updateEntry(put({ id, key, message: 'Mine now' }), r);
      expect([res.status, await res.json()]).toEqual([403, { reason: 'forbidden' }]);
    }
    await same();
    // A note from before notes had keys cannot be changed by anyone.
    const old = await r.store.add(entry({ id: 'oldnote_withoutK' }));
    expect((await updateEntry(put({ id: old.id, key: 'A'.repeat(16), message: 'Mine now' }), r)).status).toBe(403);

    // From another site, too big, not an object, fields that are not text.
    expect((await updateEntry(put({ id, key: made.key, message: 'x' }, { origin: 'https://evil.example' }), r)).status).toBe(403);
    expect((await updateEntry(put(JSON.stringify({ id, key: made.key, message: 'x', pad: 'y'.repeat(MAX_BODY_BYTES) })), r)).status).toBe(413);
    expect((await updateEntry(put('[]'), r)).status).toBe(400);
    expect((await updateEntry(put({ id, key: made.key, message: 7 }), r)).status).toBe(400);
    // What the filter turns down is turned down here as well, and the note stays as it was.
    for (const [body, reason, field] of [
      [{ message: 'see https://example.com' }, 'link', 'message'],
      [{ message: 'hi', name: 'call 07700 900123' }, 'contact', 'name'],
      [{ message: 'x'.repeat(400) }, 'too_long', 'message'],
      [{ message: 'hi', ink: [[1, 2, 3]] }, 'bad_ink', 'ink'],
    ] as const) {
      const res = await updateEntry(put({ id, key: made.key, ...body }), r);
      expect([res.status, await res.json()]).toEqual([422, { reason, field }]);
    }
    await same();
    expect((await r.store.get(id))?.updatedAt).toBeUndefined();
  });

  it('a note that has been glued in, or turned down, can no longer be saved', async () => {
    const r = await rt();
    const a = await (await createEntry(post({ message: 'first' }), r)).json();
    const b = await (await createEntry(post({ message: 'second' }), r)).json();
    await adminAction(admin('POST', { id: a.entry.id, action: 'approve' }), r);
    await adminAction(admin('POST', { id: b.entry.id, action: 'reject' }), r);
    const glued = await updateEntry(put({ id: a.entry.id, key: a.key, message: 'first, but different' }), r);
    expect([glued.status, await glued.json()]).toEqual([409, { reason: 'glued' }]);
    // Not even to take it out: what is in the journal is the owner's to remove.
    expect((await updateEntry(put({ id: a.entry.id, key: a.key, message: '' }), r)).status).toBe(409);
    expect((await r.store.get(a.entry.id))?.message).toBe('first');
    const gone = await updateEntry(put({ id: b.entry.id, key: b.key, message: 'second again' }), r);
    expect([gone.status, await gone.json()]).toEqual([409, { reason: 'gone' }]);
    expect(await r.store.get(b.entry.id)).toBeUndefined();
  });

  it('a page that is cleared takes its note out, and the day\'s allowance has that note back', async () => {
    const r = await rt({ JOURNAL_PER_IP_DAILY: '1' });
    const me = { 'x-real-ip': '203.0.113.9' };
    const made = await (await createEntry(post({ message: 'A first try' }, me), r, undefined, T0)).json();
    expect((await createEntry(post({ message: 'One more' }, me), r, undefined, T0 + 1000)).status).toBe(429);
    const res = await updateEntry(put({ id: made.entry.id, key: made.key, message: '   ', name: 'Ana' }, me), r, undefined, T0 + 2000);
    expect([res.status, await res.json()]).toEqual([200, { removed: true }]);
    expect(await r.store.all()).toEqual([]);
    // Cleared again by a slow page: it is simply gone.
    expect((await updateEntry(put({ id: made.entry.id, key: made.key, message: '' }, me), r, undefined, T0 + 3000)).status).toBe(409);
    const again = await createEntry(post({ message: 'A better line' }, me), r, undefined, T0 + 4000);
    expect(again.status).toBe(201);
    expect((await createEntry(post({ message: 'And another' }, me), r, undefined, T0 + 5000)).status).toBe(429);
  });

  it('the page may bring the note\'s key itself: then the same first save again is the same note', async () => {
    const r = await rt({ JOURNAL_PER_IP_DAILY: '1' });
    const me = { 'x-real-ip': '203.0.113.20' };
    const key = 'pageMadeKey_0123';
    const first = await createEntry(post({ message: 'Written, and then the tab was closed', key }, me), r, undefined, T0);
    const made = await first.json();
    expect([first.status, made.key, made.status]).toEqual([201, key, 'pending']);
    // The page never read that answer. It comes back and sends its note again, as it is now.
    const again = await createEntry(post({ message: 'Written, and then the tab was closed. And reopened.', name: 'Ana', key }, me), r, undefined, T0 + 60_000);
    expect([again.status, await again.json()]).toEqual([200, { status: 'pending', key, entry: { id: made.entry.id, name: 'Ana', from: '', message: 'Written, and then the tab was closed. And reopened.', date: made.entry.date } }]);
    // One note, counted once against the day; and from here it is saved again like any other.
    expect(await r.store.all()).toHaveLength(1);
    expect((await createEntry(post({ message: 'A second note' }, me), r, undefined, T0 + 61_000)).status).toBe(429);
    expect((await updateEntry(put({ id: made.entry.id, key, message: 'Now with the id' }, me), r, undefined, T0 + 62_000)).status).toBe(200);
    // Sent once more exactly as it is: nothing changes, so it is still the note that was last looked at.
    const seen = changedAt((await r.store.get(made.entry.id))!);
    expect((await createEntry(post({ message: 'Now with the id', key }, me), r, undefined, T0 + 63_000)).status).toBe(200);
    expect(changedAt((await r.store.get(made.entry.id))!)).toBe(seen);

    // What the filter turns down is turned down, and the note stays as it was.
    const bad = await createEntry(post({ message: 'see https://example.com', key }, me), r, undefined, T0 + 64_000);
    expect([bad.status, await bad.json()]).toEqual([422, { reason: 'link', field: 'message' }]);
    expect((await r.store.get(made.entry.id))?.message).toBe('Now with the id');
    // With nothing on it, it takes the note out, and the day has that note back.
    const cleared = await createEntry(post({ message: '', key }, me), r, undefined, T0 + 65_000);
    expect([cleared.status, await cleared.json()]).toEqual([200, { removed: true }]);
    expect(await r.store.all()).toEqual([]);
    // Cleared again (or a key nothing was ever kept under): there is nothing to take out, and nothing to keep.
    const nothing = await createEntry(post({ message: '', key }, me), r, undefined, T0 + 66_000);
    expect([nothing.status, await nothing.json()]).toEqual([422, { reason: 'empty', field: 'message' }]);
    expect((await createEntry(post({ message: 'A better line', key }, me), r, undefined, T0 + 67_000)).status).toBe(201);
  });

  it('the same first save arriving twice at once is one note, counted once', async () => {
    const r = await rt({ JOURNAL_PER_IP_DAILY: '2' });
    const me = { 'x-real-ip': '203.0.113.21' };
    const key = 'pageMadeKey_race';
    // (Both are in before either has been kept: as the page is left, and as it comes back.)
    const [a, b] = await Promise.all([createEntry(post({ message: 'Sent as the tab closed', key }, me), r, undefined, T0), createEntry(post({ message: 'Sent as the tab closed', key }, me), r, undefined, T0 + 5)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    const [one, two] = [await a.json(), await b.json()];
    expect(one.entry.id).toBe(two.entry.id);
    expect(await r.store.all()).toHaveLength(1);
    // One note of the day's two is used, not both.
    expect((await createEntry(post({ message: 'A second note' }, me), r, undefined, T0 + 1000)).status).toBe(201);
    expect((await createEntry(post({ message: 'A third' }, me), r, undefined, T0 + 2000)).status).toBe(429);
  });

  it('a first save sent again once its note is in the journal is told so; a key must look like one', async () => {
    const r = await rt();
    const key = 'pageMadeKey_4567';
    const made = await (await createEntry(post({ message: 'Hello!', key }), r)).json();
    await adminAction(admin('POST', { id: made.entry.id, action: 'approve' }), r);
    const late = await createEntry(post({ message: 'Hello! And more.', key }), r);
    expect([late.status, await late.json()]).toEqual([409, { reason: 'glued' }]);
    expect((await createEntry(post({ message: '', key }), r)).status).toBe(409);
    expect((await r.store.get(made.entry.id))?.message).toBe('Hello!');
    expect(await r.store.all()).toHaveLength(1);
    // Turned down by the owner: the key is free again, and the note sent again is a new one.
    const other = await (await createEntry(post({ message: 'Another', key: 'pageMadeKey_89ab' }), r)).json();
    await adminAction(admin('POST', { id: other.entry.id, action: 'reject' }), r);
    const anew = await createEntry(post({ message: 'Another', key: 'pageMadeKey_89ab' }), r);
    expect(anew.status).toBe(201);
    expect((await anew.json()).entry.id).not.toBe(other.entry.id);

    for (const bad of ['short', 'x'.repeat(17), 'has spaces in it!', 7, null, ['pageMadeKey_0123']]) {
      expect((await createEntry(post({ message: 'Hello', key: bad }), r)).status).toBe(400);
    }
    // No key at all (a page from before notes saved themselves): the server makes one.
    const keyless = await (await createEntry(post({ message: 'Hello' }), r)).json();
    expect(keyless.key).toMatch(/^[A-Za-z0-9_-]{16}$/);
    // A honeypot entry with a key is thanked with it, and nothing is kept under it.
    const bot = await createEntry(post({ message: 'Buy now', website: 'http://spam.example', key: 'pageMadeKey_cdef' }), r);
    expect([(bot.status), (await bot.json()).key]).toEqual([201, 'pageMadeKey_cdef']);
    expect(await r.store.byEditHash(createHash('sha256').update('pageMadeKey_cdef').digest('base64url'))).toBeUndefined();
  });

  it('a note that could not be kept does not count against the day', async () => {
    const r = await rt({ JOURNAL_PER_IP_DAILY: '1' });
    r.store = new JournalStore(r.config.dir, { maxInkPoints: 2 });
    const me = { 'x-real-ip': '203.0.113.10' };
    expect((await createEntry(post({ ink: SMILE }, me), r, undefined, T0)).status).toBe(503);
    expect((await createEntry(post({ message: 'Words fit' }, me), r, undefined, T0 + 1000)).status).toBe(201);
  });

  it('holds one visitor to the pace of someone writing, first saves and later ones together', async () => {
    const r = await rt();
    r.pace = new Pace({ max: 3, windowMs: 60_000 });
    const me = { 'x-real-ip': '203.0.113.11' };
    const made = await (await createEntry(post({ message: 'One' }, me), r, undefined, T0)).json();
    expect((await updateEntry(put({ id: made.entry.id, key: made.key, message: 'One, two' }, me), r, undefined, T0 + 1000)).status).toBe(200);
    expect((await updateEntry(put({ id: made.entry.id, key: made.key, message: 'One, two, three' }, me), r, undefined, T0 + 2000)).status).toBe(200);
    const fast = await updateEntry(put({ id: made.entry.id, key: made.key, message: 'One, two, three, four' }, me), r, undefined, T0 + 3000);
    expect([fast.status, await fast.json(), fast.headers.get('retry-after')]).toEqual([429, { reason: 'slow', retryAt: T0 + 60_000 }, '57']);
    expect((await createEntry(post({ message: 'A second note' }, me), r, undefined, T0 + 3500)).status).toBe(429);
    expect((await r.store.get(made.entry.id))?.message).toBe('One, two, three');
    // Someone else is not held up, and a minute on neither is this visitor.
    expect((await createEntry(post({ message: 'Hello' }), r, undefined, T0 + 4000)).status).toBe(201);
    expect((await updateEntry(put({ id: made.entry.id, key: made.key, message: 'One, two, three, four' }, me), r, undefined, T0 + 60_001)).status).toBe(200);
  });

  it('admin: a note that changed after the owner looked is not glued in: they get it as it is now', async () => {
    const r = await rt();
    const made = await (await createEntry(post({ message: 'A kind word' }), r, undefined, T0)).json();
    let row = (await (await adminList(admin('GET'), r)).json()).pending[0];
    expect(row).toMatchObject({ id: made.entry.id, seen: T0, changed: new Date(T0).toISOString() });
    await updateEntry(put({ id: made.entry.id, key: made.key, message: 'Something the owner never saw' }), r, undefined, T0 + 5000);
    const stale = await adminAction(admin('POST', { id: made.entry.id, action: 'approve', seen: row.seen }), r);
    expect(stale.status).toBe(409);
    const body = await stale.json();
    expect(body).toMatchObject({ reason: 'changed', entry: { message: 'Something the owner never saw', status: 'pending', seen: T0 + 5000 } });
    expect((await r.store.get(made.entry.id))?.status).toBe('pending');
    // Looked at again, it goes in.
    row = body.entry;
    const fresh = await adminAction(admin('POST', { id: made.entry.id, action: 'approve', seen: row.seen }), r);
    expect(fresh.status).toBe(200);
    expect((await fresh.json()).entry).toMatchObject({ status: 'published', message: 'Something the owner never saw' });
    expect((await adminAction(admin('POST', { id: made.entry.id, action: 'approve', seen: 'yesterday' }), r)).status).toBe(400);
    expect((await adminAction(admin('POST', { id: 'x'.repeat(16), action: 'approve', seen: T0 }), r)).status).toBe(404);
  });

  it('rejects bad paging cursors', async () => {
    const r = await rt();
    expect((await listEntries(new Request('http://localhost/api/journal/entries/?before=../../x'), r)).status).toBe(400);
  });

  it('admin: needs the token, lists, approves, rejects and deletes', async () => {
    const r = await rt();
    expect((await adminList(admin('GET', undefined, ''), r)).status).toBe(401);
    expect((await adminList(admin('GET', undefined, 'wrong'), r)).status).toBe(401);
    const off = await rt({ JOURNAL_ADMIN_TOKEN: '' });
    expect((await adminList(admin('GET'), off)).status).toBe(503);
    expect((await adminAction(admin('POST', { id: 'x'.repeat(16), action: 'approve' }), off)).status).toBe(503);

    const a = (await (await createEntry(post({ message: 'first' }), r)).json()).entry.id;
    const b = (await (await createEntry(post({ message: 'second' }), r)).json()).entry.id;
    let all = await (await adminList(admin('GET'), r)).json();
    expect(all.pending.map((e: any) => e.message).sort()).toEqual(['first', 'second']);
    expect(all.moderation).toBe('open');

    expect((await adminAction(admin('POST', { id: a, action: 'approve' }), r)).status).toBe(200);
    expect((await adminAction(admin('POST', { id: b, action: 'reject' }), r)).status).toBe(200);
    expect((await adminAction(admin('POST', { id: b, action: 'reject' }), r)).status).toBe(404);
    expect((await adminAction(admin('POST', { id: a, action: 'explode' }), r)).status).toBe(400);
    expect((await adminAction(admin('POST', { id: a, action: 'approve' }, 'nope'), r)).status).toBe(401);
    all = await (await adminList(admin('GET'), r)).json();
    expect(all.pending).toEqual([]);
    expect(all.published.map((e: any) => [e.message, e.via])).toEqual([['first', 'admin']]);
    const pub = await (await listEntries(new Request(`http://localhost/api/journal/entries/?check=${a},${b}`), r)).json();
    expect(pub.entries.map((e: any) => e.message)).toEqual(['first']);
    expect(pub.status).toEqual({ [a]: 'published', [b]: 'gone' });

    expect((await adminAction(admin('POST', { id: a, action: 'delete' }), r)).status).toBe(200);
    expect(await r.store.all()).toEqual([]);
  });
});
