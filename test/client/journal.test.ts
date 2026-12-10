/** The journal's pages: which entry goes where, what a page says to a screen reader, the visitor's words where they wrote them, and what is drawn by hand. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LIMITS as FILTER_LIMITS } from '../../src/lib/journal/filter';
import { INK, LIMITS, checkInk, inkPoints, type Block, type Ink } from '../../src/lib/journal/shape';
import { TOLERANCE, fitScale, fitStroke, hasRoom, inkBounds, inkSvg, simplify, strokePath, tidyStroke } from '../../src/scripts/journal/ink';
import {
  BACK_EDGE,
  FIRST,
  HAND_SIZE,
  LINE_H,
  MIN_LINE,
  PAGE_H,
  PAGE_W,
  PER_PAGE,
  TURN_EDGE,
  canWrite,
  caretPoint,
  describePage,
  drawLiveStroke,
  drawPage,
  findBlock,
  fitWidth,
  formatDate,
  FLICK,
  isFlick,
  layoutBlock,
  layoutPages,
  pageKey,
  placeBlock,
  signature,
  spoken,
  startAt,
  wrap,
  wrapAt,
  zoneAt,
  type Draft,
  type Entry,
  type Page,
} from '../../src/scripts/journal/pages';

const entry = (n: number, over: Partial<Entry> = {}): Entry => ({ id: `id${n}`, name: `Name ${n}`, from: `Town ${n}`, message: `Message ${n}`, date: '2026-11-12T10:00:00.000Z', ...over });
const draft = (over: Partial<Draft> = {}): Draft => ({ blocks: [], caret: true, rev: 0, ...over });
/** A smile: a curve and two dots. */
const SMILE: Ink = [[300, 500, 340, 560, 420, 590, 500, 560, 540, 500], [360, 400], [480, 400]];
/** The hand as the recorder below measures it, and as these tests do: every letter 0.4 of its size wide. */
const measure = (s: string) => s.length * HAND_SIZE * 0.4;
const LETTER = HAND_SIZE * 0.4;

describe('laying the entries out on pages', () => {
  it('an empty journal is one spread: his page, and a blank one to write on', () => {
    expect(layoutPages([])).toEqual([{ kind: 'welcome' }, { kind: 'yours' }, { kind: 'end', more: false }, { kind: 'blank' }]);
  });

  it('puts two entries on a page, newest first, then the end, in whole spreads', () => {
    const five = [1, 2, 3, 4, 5].map((n) => entry(n));
    const pages = layoutPages(five);
    expect(PER_PAGE).toBe(2);
    expect(pages.map((p) => p.kind)).toEqual(['welcome', 'yours', 'entries', 'entries', 'entries', 'end']);
    expect(pages.length % 2).toBe(0);
    expect((pages[2] as Extract<Page, { kind: 'entries' }>).entries.map((e) => e.id)).toEqual(['id1', 'id2']);
    expect((pages[4] as Extract<Page, { kind: 'entries' }>).entries.map((e) => e.id)).toEqual(['id5']);
    // An odd count is padded with a blank page.
    expect(layoutPages([1, 2, 3, 4].map((n) => entry(n))).map((p) => p.kind)).toEqual(['welcome', 'yours', 'entries', 'entries', 'end', 'blank']);
  });

  it('the note being made is on the visitor\'s page, which is otherwise blank: notes still waiting from before come next, then everyone\'s', () => {
    const mine = [entry(9, { pending: true }), entry(8, { pending: true }), entry(7, { pending: true })];
    const d = draft({ blocks: [{ x: 100, y: 200, text: 'Hi' }] });
    const pages = layoutPages([entry(1)], mine, true, d);
    expect(pages[1]).toEqual({ kind: 'yours', draft: d });
    expect(pages.slice(2, 5)).toEqual([
      { kind: 'entries', entries: mine.slice(0, 2) },
      { kind: 'entries', entries: mine.slice(2) },
      { kind: 'entries', entries: [entry(1)] },
    ]);
    expect(pages.at(-1)).toEqual({ kind: 'end', more: true });
    // No draft, no key for one.
    expect(layoutPages([], mine)[1]).toEqual({ kind: 'yours' });
  });
});

describe('knowing when a page has to be drawn again', () => {
  it('a page keeps its key until what is on it changes', () => {
    const page: Page = { kind: 'entries', entries: [entry(1), entry(2)] };
    expect(pageKey(page, 3)).toBe(pageKey({ kind: 'entries', entries: [entry(1), entry(2)] }, 3));
    expect(pageKey(page, 3)).not.toBe(pageKey(page, 4));
    expect(pageKey(page, 3)).not.toBe(pageKey({ kind: 'entries', entries: [entry(1)] }, 3));
    // Glued in: the same entry, no longer waiting.
    expect(pageKey({ kind: 'entries', entries: [entry(1, { pending: true })] }, 3)).not.toBe(pageKey({ kind: 'entries', entries: [entry(1)] }, 3));
    expect(pageKey({ kind: 'end', more: false }, 6)).not.toBe(pageKey({ kind: 'end', more: true }, 6));
  });

  it('every change to the note being made, a letter, a line or the caret moving, is a new key', () => {
    const writing = (rev: number): Page => ({ kind: 'yours', draft: draft({ blocks: [{ x: 100, y: 200, text: 'Hel' }], rev }) });
    expect(pageKey(writing(1), 2)).not.toBe(pageKey(writing(2), 2));
    expect(pageKey(writing(1), 2)).not.toBe(pageKey({ kind: 'yours' }, 2));
    expect(pageKey(writing(3), 2)).toBe(pageKey(writing(3), 2));
  });
});

describe('the words around an entry, for those who cannot see it', () => {
  it('signs with the name and the place, or what there is of them, or not at all', () => {
    expect(signature({ name: 'Ana', from: 'Lisbon' })).toBe('— Ana, Lisbon');
    expect(signature({ name: '', from: 'Lisbon' })).toBe('— Lisbon');
    expect(signature({ name: 'Ana', from: '' })).toBe('— Ana');
    // Nobody is made up: a note nobody signed is not signed.
    expect(signature({ name: '', from: '' })).toBe('');
  });

  it('dates the British way, whatever the reader\'s time zone', () => {
    expect(formatDate('2026-11-12T23:59:00.000Z')).toBe('12 Nov 2026');
    expect(formatDate('2026-01-01T00:00:00.000Z')).toBe('1 Jan 2026');
    expect(formatDate('not a date')).toBe('');
  });

  it('says each page out loud', () => {
    expect(describePage({ kind: 'welcome' })).toBe('My journal. Leave a note on the next page.');
    expect(describePage({ kind: 'yours' })).toBe('Your page, blank. Tap anywhere on it to write there, or drag to draw. Enter writes too.');
    // The note being made is read as it stands, its words read down the page; a page with nothing on it yet is a blank one.
    expect(describePage({ kind: 'yours', draft: draft({ blocks: [{ x: 100, y: 200, text: ' ' }] }) })).toMatch(/^Your page, blank/);
    const words: Block[] = [
      { x: 500, y: 900, text: '— Ana' },
      { x: 100, y: 200, text: 'Hello' },
    ];
    expect(describePage({ kind: 'yours', draft: draft({ blocks: words }) })).toBe('Your page: Hello\n— Ana');
    expect(describePage({ kind: 'yours', draft: draft({ blocks: words, saved: true }) })).toBe('Your page: Hello\n— Ana, saved, waiting to be glued in');
    expect(describePage({ kind: 'yours', draft: draft({ ink: [[1, 1, 5, 5]], saved: true }) })).toBe('Your page: A drawing, saved, waiting to be glued in');
    expect(describePage({ kind: 'entries', entries: [entry(1), entry(2, { name: '' }), entry(3, { name: '', from: '' })] })).toBe(
      'Message 1 — Name 1, Town 1, 12 Nov 2026. Message 2 — Town 2, 12 Nov 2026. Message 3, 12 Nov 2026',
    );
    expect(describePage({ kind: 'entries', entries: [entry(1, { pending: true })] })).toBe('Message 1 — Name 1, Town 1, waiting to be glued in');
    expect(describePage({ kind: 'end', more: false })).toBe('The end, so far.');
    expect(describePage({ kind: 'blank' })).toBe('A blank page.');
  });

  it('says that there is a drawing, since it cannot say what it is of', () => {
    expect(spoken({ message: 'Hello' })).toBe('Hello');
    expect(spoken({ message: 'Hello', ink: [] })).toBe('Hello');
    expect(spoken({ message: 'Hello', ink: SMILE })).toBe('Hello (with a drawing)');
    expect(spoken({ message: '', ink: SMILE })).toBe('A drawing');
    expect(describePage({ kind: 'entries', entries: [entry(1, { ink: SMILE }), entry(2, { message: '', name: '', from: '', ink: SMILE })] })).toBe(
      'Message 1 (with a drawing) — Name 1, Town 1, 12 Nov 2026. A drawing, 12 Nov 2026',
    );
  });
});

describe('fitting handwriting to the page', () => {
  // Every character is ten wide.
  const ten = (s: string) => s.length * 10;

  it('breaks between words, keeps the writer\'s own line breaks, and splits a word that is longer than the line', () => {
    expect(wrap('one two three four', 90, ten)).toEqual(['one two', 'three', 'four']);
    expect(wrap('one\ntwo three', 200, ten)).toEqual(['one', 'two three']);
    expect(wrap('abcdefghijklmnop', 60, ten)).toEqual(['abcdef', 'ghijkl', 'mnop']);
    expect(wrap('', 60, ten)).toEqual(['']);
    for (const line of wrap('a few words and aVeryLongWordThatWillNotFitAnywhere at all', 120, ten)) expect(ten(line)).toBeLessThanOrEqual(120);
  });

  it('wrapping words written on the page keeps every letter and space, and says where each line begins in the text', () => {
    const lines = wrapAt('one two three four', 90, ten);
    expect(lines).toEqual([
      { text: 'one two ', start: 0 },
      { text: 'three ', start: 8 },
      { text: 'four', start: 14 },
    ]);
    // The writer's own breaks; an empty line; spaces a line begins with.
    expect(wrapAt('one\n\n  two', 200, ten)).toEqual([
      { text: 'one', start: 0 },
      { text: '', start: 4 },
      { text: '  two', start: 5 },
    ]);
    expect(wrapAt('abcdefghijklmnop', 60, ten)).toEqual([
      { text: 'abcdef', start: 0 },
      { text: 'ghijkl', start: 6 },
      { text: 'mnop', start: 12 },
    ]);
    expect(wrapAt('', 60, ten)).toEqual([{ text: '', start: 0 }]);
    // Put back together, the lines are the text, whatever it is.
    const text = 'Hello from Lisbon!\nA very-long-word-that-will-never-fit and  two spaces.\n\nThe end ';
    const wrapped = wrapAt(text, 120, ten);
    for (const l of wrapped) expect(ten(l.text.trimEnd())).toBeLessThanOrEqual(120);
    expect(wrapped.map((l) => l.text).join('')).toBe(text.replace(/\n/g, ''));
    for (const l of wrapped) expect(text.slice(l.start, l.start + l.text.length)).toBe(l.text);
  });

  it('writes a line that must fit across as big as it may be, smaller if it is too wide, and squeezed only if even the smallest is', () => {
    // Twenty characters, each half as wide as the hand is big.
    const width = (size: number) => 20 * size * 0.5;
    expect(fitWidth(width, 1000, 48, 30)).toEqual({ size: 48, squeeze: 1 });
    expect(fitWidth(width, 400, 48, 30)).toEqual({ size: 40, squeeze: 1 });
    const tight = fitWidth(width, 240, 48, 30);
    expect(tight.size).toBe(30);
    expect(tight.squeeze).toBeCloseTo(240 / 300, 5);
    expect(width(tight.size) * tight.squeeze).toBeCloseTo(240, 5);
  });
});

describe('the visitor\'s words, where they wrote them', () => {
  it('a tap puts the start of the words where it was, with the tap in the middle of the letters, in whole pixels', () => {
    expect(startAt(300.4, 400.2)).toEqual({ x: 300, y: Math.round(400.2 + HAND_SIZE * 0.3) });
    // Anywhere on the paper; but not so near the right edge that there is no room for a line, nor off the top or the foot.
    expect(startAt(990, 700).x).toBe(PAGE_W - 44 - MIN_LINE);
    expect(startAt(-5, -5)).toEqual({ x: 44, y: 44 + HAND_SIZE });
    expect(startAt(500, PAGE_H + 50).y).toBe(PAGE_H - 44);
    expect(placeBlock(FIRST.x, FIRST.y)).toEqual(FIRST);
  });

  it('wraps before the right edge of the page, and Enter is a new line under the first', () => {
    const b: Block = { x: 600, y: 300, text: 'Words that go on and on across the page.\nA new line.' };
    const laid = layoutBlock(b, measure);
    expect(laid.lines.length).toBeGreaterThan(3);
    for (const l of laid.lines) {
      expect(l.x).toBe(600);
      expect(l.x + l.w).toBeLessThanOrEqual(PAGE_W - 44);
    }
    laid.lines.forEach((l, i) => expect(l.y).toBe(300 + i * LINE_H));
    expect(laid.lines.at(-1)).toMatchObject({ text: 'A new line.', start: b.text.indexOf('A new') });
    expect(laid.box).toMatchObject({ x: 600, y: 300 - HAND_SIZE * 0.8 });
    expect(laid.box.y + laid.box.h).toBeCloseTo(laid.lines.at(-1)!.y + HAND_SIZE * 0.3, 5);
  });

  it('words begun at the foot of the page move up as they grow, so that they stay on it', () => {
    const low = layoutBlock({ x: 100, y: 1340, text: 'one\ntwo\nthree' }, measure);
    expect(low.lines.map((l) => l.y)).toEqual([PAGE_H - 44 - 2 * LINE_H, PAGE_H - 44 - LINE_H, PAGE_H - 44]);
    // One line fits where it was put.
    expect(layoutBlock({ x: 100, y: 1340, text: 'one' }, measure).lines[0].y).toBe(1340);
  });

  it('the caret is after the letters before it, on their line', () => {
    const b: Block = { x: 100, y: 300, text: 'Hello there\nyou' };
    const laid = layoutBlock(b, measure);
    expect(caretPoint(laid, 0, measure)).toEqual({ x: 100, y: 300 });
    expect(caretPoint(laid, 5, measure)).toEqual({ x: 100 + measure('Hello'), y: 300 });
    // After the line break: the start of the next line.
    expect(caretPoint(laid, 12, measure)).toEqual({ x: 100, y: 300 + LINE_H });
    expect(caretPoint(laid, 15, measure)).toEqual({ x: 100 + measure('you'), y: 300 + LINE_H });
    // A line that wrapped: the caret after its space is at the start of the next.
    const wrapped = layoutBlock({ x: 700, y: 300, text: 'aaaaaaa bbbbbbb' }, measure);
    expect(wrapped.lines.map((l) => l.text)).toEqual(['aaaaaaa ', 'bbbbbbb']);
    expect(caretPoint(wrapped, 8, measure)).toEqual({ x: 700, y: 300 + LINE_H });
  });

  it('a tap on words already written finds the place in them nearest the tap; a tap on bare paper finds none', () => {
    const blocks: Block[] = [
      { x: 100, y: 300, text: 'Hello there\nyou' },
      { x: 400, y: 900, text: 'Ana' },
    ];
    // Between "Hel" and "lo", on the first line; at the end of "you", on the second (a tap past the end of a line is its end).
    expect(findBlock(blocks, 100 + 3 * LETTER + 2, 300 - 14, measure)).toEqual({ index: 0, caret: 3 });
    expect(findBlock(blocks, 100 + 9 * LETTER, 300 + LINE_H - 14, measure)).toEqual({ index: 0, caret: 15 });
    expect(findBlock(blocks, 400 + LETTER * 1.2, 890, measure)).toEqual({ index: 1, caret: 1 });
    // Bare paper, beside the words or under them: new words begin there.
    expect(findBlock(blocks, 700, 300, measure)).toBeNull();
    expect(findBlock(blocks, 100, 600, measure)).toBeNull();
    // A block with nothing in it yet is no words to land on.
    expect(findBlock([{ x: 100, y: 300, text: '' }], 100, 290, measure)).toBeNull();
    // Words written over others: the last written is on top.
    expect(findBlock([...blocks, { x: 100, y: 300, text: 'Over' }], 100 + LETTER, 290, measure)).toEqual({ index: 2, caret: 1 });
    // On a line broken where it was too long, the caret goes before the space it broke at.
    expect(findBlock([{ x: 700, y: 300, text: 'aaaaaaa bbbbbbb' }], 700 + 7.6 * LETTER, 290, measure)).toEqual({ index: 0, caret: 7 });
  });
});

describe('how long an entry may be', () => {
  it('is one set of numbers for the page and the server', () => {
    expect(FILTER_LIMITS).toBe(LIMITS);
    expect(LIMITS).toEqual({ name: 40, from: 40, message: 280, lines: 6 });
  });

  it('and so is the page a drawing is drawn on, and words are written on', () => {
    expect([PAGE_W, PAGE_H]).toEqual([INK.w, INK.h]);
    expect(INK).toEqual({ w: 1000, h: 1400, strokes: 200, points: 4000 });
  });
});

// ── Drawing by hand ──────────────────────────────────────────────────────────

/** How far a point is from a line through flat points. */
function distanceTo(line: number[], x: number, y: number): number {
  let best = Infinity;
  if (line.length === 2) return Math.hypot(x - line[0], y - line[1]);
  for (let i = 0; i + 3 < line.length; i += 2) {
    const [ax, ay, bx, by] = [line[i], line[i + 1], line[i + 2], line[i + 3]];
    const len = (bx - ax) ** 2 + (by - ay) ** 2;
    const t = len ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / len)) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay)));
  }
  return best;
}
/** A circle as a pointer would draw it: many points close together. */
const circle = (cx: number, cy: number, r: number, n = 240): number[] => Array.from({ length: n + 1 }, (_, i) => [cx + Math.cos((i / n) * Math.PI * 2) * r, cy + Math.sin((i / n) * Math.PI * 2) * r]).flat();

describe('tidying a pencil stroke before it is kept', () => {
  it('a straight line is its two ends, however many points the pointer made of it', () => {
    const line = Array.from({ length: 50 }, (_, i) => [100 + i * 4, 200 + i * 2]).flat();
    expect(simplify(line, 1)).toEqual([100, 200, 296, 298]);
    expect(simplify([1, 2], 1)).toEqual([1, 2]);
    expect(simplify([1, 2, 3, 4], 1)).toEqual([1, 2, 3, 4]);
    expect(simplify([], 1)).toEqual([]);
  });

  it('keeps the corners, and never strays further from the line that was drawn than it may', () => {
    // An L, with a wobble of half a pixel that is not worth keeping.
    const ell = [0, 0, 50, 0.5, 100, 0, 100.4, 50, 100, 100];
    expect(simplify(ell, 1)).toEqual([0, 0, 100, 0, 100, 100]);
    const round = circle(500, 700, 120);
    const kept = simplify(round, TOLERANCE);
    expect(kept.length).toBeLessThan(round.length / 4);
    expect(kept.length / 2).toBeGreaterThan(12);
    for (let i = 0; i < round.length; i += 2) expect(distanceTo(kept, round[i], round[i + 1])).toBeLessThanOrEqual(TOLERANCE + 1e-9);
    // A loop ends where it began: both ends are kept, and it has not fallen flat for having them in one place.
    expect(kept.slice(0, 2)).toEqual([620, 700]);
    expect(kept.slice(-2)).toEqual([expect.closeTo(620, 6), expect.closeTo(700, 6)]);
    const ys = kept.filter((_, i) => i % 2);
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(236);
  });

  it('a very long scribble does not run out of stack', () => {
    const scribble = Array.from({ length: 40_000 }, (_, i) => [500 + Math.sin(i / 3) * 300, 700 + Math.cos(i / 7) * 500]).flat();
    expect(simplify(scribble, 2).length).toBeGreaterThan(4);
  });

  it('puts every point on the page, in whole pixels, with no point twice in a row', () => {
    expect(tidyStroke([-40.2, 10.6, 500.4, 700.5, 1200, 1500])).toEqual([0, 11, 500, 701, 1000, 1400]);
    // A press that hardly moved is a dot; nothing is nothing.
    expect(tidyStroke([300.2, 400.1, 300.4, 400.3, 300.1, 399.9])).toEqual([300, 400]);
    expect(tidyStroke([300, 400])).toEqual([300, 400]);
    expect(tidyStroke([])).toEqual([]);
    expect(tidyStroke([NaN, 5, 7, Infinity])).toEqual([]);
    const drawn = tidyStroke(circle(500, 700, 120));
    expect(drawn.every((v) => Number.isInteger(v))).toBe(true);
    for (let i = 2; i < drawn.length; i += 2) expect(drawn[i] !== drawn[i - 2] || drawn[i + 1] !== drawn[i - 1]).toBe(true);
  });

  it('what it makes is what the server takes', () => {
    const wild = Array.from({ length: 600 }, (_, i) => [Math.sin(i * 1.7) * 1400, Math.cos(i * 0.9) * 2000]).flat();
    const ink = [tidyStroke(wild), tidyStroke(circle(900, 1300, 300)), tidyStroke([5, 5])];
    expect(checkInk(ink)).toEqual({ ok: true, ink });
    expect(checkInk(JSON.parse(JSON.stringify(ink)))).toEqual({ ok: true, ink });
  });
});

describe('room for a drawing', () => {
  const dots = (n: number): Ink => Array.from({ length: n }, (_, i) => [i, i]);

  it('there is room until the strokes or the points run out', () => {
    expect(hasRoom([])).toBe(true);
    expect(hasRoom(dots(INK.strokes - 1))).toBe(true);
    expect(hasRoom(dots(INK.strokes))).toBe(false);
    const long = [Array.from({ length: INK.points * 2 }, (_, i) => i % 9)];
    expect(inkPoints(long)).toBe(INK.points);
    expect(hasRoom(long)).toBe(false);
    expect(hasRoom([long[0].slice(2)])).toBe(true);
  });

  it('a stroke that would not fit is kept more roughly, or not at all', () => {
    const round = circle(500, 700, 300);
    const whole = fitStroke([], round)!;
    expect(whole).toEqual(tidyStroke(round));
    // Twenty points left, where the circle wants more: it is kept with fewer, and is still a circle.
    const nearlyFull: Ink = [Array.from({ length: (INK.points - 20) * 2 }, (_, i) => i % 9)];
    expect(whole.length / 2).toBeGreaterThan(20);
    const rough = fitStroke(nearlyFull, round)!;
    expect(rough.length / 2).toBeLessThanOrEqual(20);
    expect(rough.length / 2).toBeGreaterThanOrEqual(8);
    for (let i = 0; i < round.length; i += 2) expect(distanceTo(rough, round[i], round[i + 1])).toBeLessThan(21);
    expect(checkInk([...nearlyFull, rough])).toMatchObject({ ok: true });
    // Three points left: too few to make anything like it. It is not kept.
    expect(fitStroke([Array.from({ length: (INK.points - 3) * 2 }, (_, i) => i % 9)], round)).toBeNull();
    // No points left, or no strokes left: nothing more.
    expect(fitStroke([Array.from({ length: INK.points * 2 }, (_, i) => i % 9)], round)).toBeNull();
    expect(fitStroke(dots(INK.strokes), [5, 5])).toBeNull();
    expect(fitStroke([], [])).toBeNull();
    // A dot fits while there is a point left.
    expect(fitStroke(nearlyFull, [5.2, 5.4])).toEqual([5, 5]);
  });
});

describe('fitting a drawing somewhere smaller', () => {
  it('measures what was drawn', () => {
    expect(inkBounds(SMILE)).toEqual({ x: 300, y: 400, w: 240, h: 190 });
    expect(inkBounds([[7, 9]])).toEqual({ x: 7, y: 9, w: 0, h: 0 });
    expect(inkBounds([])).toBeNull();
  });

  it('shrinks it to fit, keeps its proportions, and never makes it bigger than it was drawn', () => {
    expect(fitScale(240, 190, { w: 800, h: 300 })).toBe(1);
    expect(fitScale(800, 1200, { w: 800, h: 300 })).toBe(0.25);
    expect(fitScale(1600, 100, { w: 800, h: 300 })).toBe(0.5);
    // With room kept around it.
    expect(fitScale(800, 100, { w: 800, h: 300 }, 40)).toBe(0.9);
    // A dot has no size to divide by.
    expect(fitScale(0, 0, { w: 800, h: 300 }, 40)).toBe(1);
  });
});

describe('a drawing where there is no canvas', () => {
  /** Enough of a document to build an SVG in. */
  const fakeDoc = () => {
    const make = (ns: string, tag: string) => {
      const attrs: Record<string, string> = {};
      const children: unknown[] = [];
      return { ns, tag, attrs, children, setAttribute: (k: string, v: string) => void (attrs[k] = v), append: (...c: unknown[]) => void children.push(...c) };
    };
    return { createElementNS: make } as unknown as Document;
  };

  it('is a path a stroke, and a dot is a ring too small to have a hole', () => {
    expect(strokePath([300, 500, 340, 560, 420, 590])).toBe('M300 500L340 560L420 590');
    // Round the point, 1.6 out: stroked as wide as the pencil, a full dot.
    expect(strokePath([360, 400])).toBe('M358.4 400a1.6 1.6 0 1 0 3.2 0a1.6 1.6 0 1 0 -3.2 0');
    expect(strokePath([])).toBe('');
  });

  it('is an SVG cropped to the drawing, labelled for those who cannot see it', () => {
    const svg = inkSvg(SMILE, fakeDoc()) as unknown as { ns: string; tag: string; attrs: Record<string, string>; children: { tag: string; attrs: Record<string, string> }[] };
    expect(svg.tag).toBe('svg');
    expect(svg.ns).toBe('http://www.w3.org/2000/svg');
    expect(svg.attrs.viewBox).toBe('286 386 268 218');
    expect(svg.attrs).toMatchObject({ width: '134', height: '109', role: 'img', 'aria-label': 'A drawing' });
    expect(svg.children).toHaveLength(1);
    expect(svg.children[0].tag).toBe('path');
    expect(svg.children[0].attrs.d).toBe('M300 500L340 560L420 590L500 560L540 500M358.4 400a1.6 1.6 0 1 0 3.2 0a1.6 1.6 0 1 0 -3.2 0M478.4 400a1.6 1.6 0 1 0 3.2 0a1.6 1.6 0 1 0 -3.2 0');
    expect(svg.children[0].attrs).toMatchObject({ fill: 'none', 'stroke-linecap': 'round', 'stroke-width': '4.6' });
  });
});

describe('what a press on "Your page" is for', () => {
  const blank: Extract<Page, { kind: 'yours' }> = { kind: 'yours' };
  const making: Extract<Page, { kind: 'yours' }> = { kind: 'yours', draft: draft({ ink: SMILE }) };
  const book = { single: false, typing: false };
  const phone = { single: true, typing: false };

  it('only their own page can be written or drawn on, blank or not, saved or not', () => {
    expect(canWrite(blank)).toBe(true);
    expect(canWrite(making)).toBe(true);
    expect(canWrite({ kind: 'yours', draft: draft({ saved: true }) })).toBe(true);
    // Everyone else's pages are only read.
    for (const page of [{ kind: 'welcome' }, { kind: 'entries', entries: [entry(1)] }, { kind: 'entries', entries: [entry(1, { pending: true })] }, { kind: 'end', more: false }, { kind: 'blank' }] as Page[]) expect(canWrite(page)).toBe(false);
    expect(canWrite(undefined)).toBe(false);
  });

  it('a tap writes and a drag draws all over it, but for a strip down the outer edge that still turns the page', () => {
    expect(zoneAt(blank, 500, 700, book)).toBe('draw');
    expect(zoneAt(blank, 5, 5, book)).toBe('draw');
    expect(zoneAt(blank, PAGE_W - TURN_EDGE - 1, 700, book)).toBe('draw');
    expect(zoneAt(blank, PAGE_W - TURN_EDGE, 700, book)).toBe('next');
    expect(zoneAt(blank, PAGE_W - 2, 1390, book)).toBe('next');
    expect(zoneAt(making, PAGE_W - 10, 20, book)).toBe('next');
    // The foot of the page is paper like the rest: there is nothing on it to press.
    expect(zoneAt(making, 240, PAGE_H - 180, book)).toBe('draw');
    expect(zoneAt(making, 700, PAGE_H - 180, phone)).toBe('draw');
    // Wide enough for a thumb on a phone (a page is at least 300 px wide there), and most of the page is still for the pencil.
    expect((TURN_EDGE / PAGE_W) * 300).toBeGreaterThanOrEqual(36);
    expect(TURN_EDGE + BACK_EDGE).toBeLessThan(PAGE_W * 0.25);
    // Words begun as near the edge as a tap may be still have room for a line before it.
    expect(startAt(PAGE_W - TURN_EDGE - 1, 700).x + MIN_LINE).toBeLessThanOrEqual(PAGE_W - 44);
  });

  it('one page at a time, the spine side goes back', () => {
    expect(zoneAt(blank, BACK_EDGE, 700, phone)).toBe('prev');
    expect(zoneAt(blank, BACK_EDGE + 1, 700, phone)).toBe('draw');
    expect(zoneAt(blank, BACK_EDGE, 700, book)).toBe('draw');
    expect(zoneAt(blank, PAGE_W - 5, 700, phone)).toBe('next');
  });

  it('a quick, long, level swipe of a finger turns the page; anything slower, shorter, steeper or wandering draws', () => {
    // A phone: the page is 270 pixels across on the screen. A swipe back across most of it, in a quarter of a second.
    const swipe = { dx: 230, dy: 4, travel: 232, ms: 240, page: 270 };
    expect(isFlick(swipe)).toBe(true);
    expect(isFlick({ ...swipe, dx: -230 })).toBe(true);
    // Slower: a line drawn with care.
    expect(isFlick({ ...swipe, ms: FLICK.ms + 1 })).toBe(false);
    // Shorter: a stroke of a letter, or an underline.
    expect(isFlick({ ...swipe, dx: 91, travel: 92 })).toBe(false);
    // Steeper: down the page as much as across it.
    expect(isFlick({ ...swipe, dy: 160 })).toBe(false);
    // Wandering: a quick zigzag that happens to end far to one side.
    expect(isFlick({ ...swipe, travel: 600 })).toBe(false);
  });

  it('while the visitor types nothing turns: the edges are paper too', () => {
    const typing = { single: true, typing: true };
    expect(zoneAt(making, PAGE_W - 5, 700, typing)).toBe('draw');
    expect(zoneAt(making, 5, 700, typing)).toBe('draw');
  });
});

describe('a note being drawn', () => {
  it('every stroke is a new key for the page, like every letter', () => {
    const drawing = (ink: Ink, rev: number): Page => ({ kind: 'yours', draft: draft({ ink, rev, caret: false }) });
    expect(pageKey(drawing([SMILE[0]], 1), 2)).not.toBe(pageKey(drawing(SMILE, 2), 2));
    expect(pageKey(drawing(SMILE, 2), 2)).toBe(pageKey(drawing(SMILE, 2), 2));
  });

  it("is laid out with its drawing on the visitor's page, and a note in the journal keeps its own", () => {
    const d = draft({ ink: SMILE });
    const pages = layoutPages([entry(1, { ink: SMILE })], [], false, d);
    expect(pages[1]).toEqual({ kind: 'yours', draft: d });
    expect((pages[2] as Extract<Page, { kind: 'entries' }>).entries[0].ink).toBe(SMILE);
  });
});

// ── What is drawn on a page ──────────────────────────────────────────────────

// The pencil's grey, and the red of a line under words that were turned down (src/scripts/journal/pages.ts).
const PENCIL = 'rgba(70,64,58,0.82)';
const RED = '#a8432f';

interface Mark {
  /** Where, in page pixels. A line has many points; a word or a box has one. */
  pts: [number, number][];
  text?: string;
  size?: number;
  /** A text squeezed to fit: how wide it is let be. */
  max?: number;
  w?: number;
  /** Its colour. */
  style: string;
  /** Its turn among everything drawn. */
  n: number;
}

/**
 * A stand-in for a canvas's 2D context. It draws nothing, and remembers where
 * the words, boxes and lines went, in page pixels (whatever was translated,
 * turned or scaled on the way). Every letter is 0.4 of its size wide.
 */
function recorder() {
  type M = [number, number, number, number, number, number];
  let m: M = [1, 0, 0, 1, 0, 0];
  const saved: M[] = [];
  let path: [number, number][] = [];
  let n = 0;
  const state: Record<string, unknown> = { font: '10px serif', fillStyle: '#000', strokeStyle: '#000', globalAlpha: 1, textAlign: 'left', lineWidth: 1 };
  const at = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const size = () => Number(/([\d.]+)px/.exec(String(state.font))?.[1] ?? 10);
  // (A gradient has no name.)
  const colour = (v: unknown) => (typeof v === 'string' ? v : 'gradient');
  const texts: Mark[] = [];
  const rects: Mark[] = [];
  const strokes: Mark[] = [];
  const fills: Mark[] = [];
  // Anything else a page asks of its canvas (gradients, shadows, clips, pictures) is taken and ignored.
  const sink: unknown = new Proxy(function () {}, { get: () => sink, apply: () => sink });
  const own: Record<string, unknown> = {
    save: () => void saved.push([...m] as M),
    restore: () => void (m = saved.pop() ?? m),
    translate: (x: number, y: number) => void (m = [m[0], m[1], m[2], m[3], ...at(x, y)]),
    scale: (x: number, y: number) => void (m = [m[0] * x, m[1] * x, m[2] * y, m[3] * y, m[4], m[5]]),
    rotate: (a: number) => {
      const c = Math.cos(a);
      const s = Math.sin(a);
      m = [m[0] * c + m[2] * s, m[1] * c + m[3] * s, m[2] * c - m[0] * s, m[3] * c - m[1] * s, m[4], m[5]];
    },
    setTransform: (...v: number[]) => void (m = v as M),
    measureText: (s: string) => ({ width: s.length * size() * 0.4 }),
    fillText: (text: string, x: number, y: number, max?: number) => void texts.push({ pts: [at(x, y)], text, size: size(), ...(max === undefined ? {} : { max }), style: colour(state.fillStyle), n: n++ }),
    fillRect: (x: number, y: number, w: number) => void rects.push({ pts: [at(x, y)], w, style: colour(state.fillStyle), n: n++ }),
    beginPath: () => void (path = []),
    moveTo: (x: number, y: number) => void path.push(at(x, y)),
    lineTo: (x: number, y: number) => void path.push(at(x, y)),
    arc: (x: number, y: number) => void path.push(at(x, y)),
    stroke: () => void strokes.push({ pts: path.slice(), style: colour(state.strokeStyle), n: n++ }),
    fill: () => void fills.push({ pts: path.slice(), style: colour(state.fillStyle), n: n++ }),
  };
  const ctx = new Proxy(own, {
    get: (t, k: string) => (k in t ? t[k] : k in state ? state[k] : sink),
    set: (_t, k: string, v) => {
      state[k] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  const word = (re: RegExp) => texts.find((t) => re.test(t.text ?? ''));
  return {
    ctx,
    texts,
    rects,
    strokes,
    word,
    /** The lines of a visitor's pencil: each stroke is drawn twice, the second pass a hair to one side. */
    pencil: () => strokes.filter((s) => s.style === PENCIL),
    /** Its dots. */
    dots: () => fills.filter((f) => f.style === PENCIL && f.pts.length === 1),
    /** The caret: a thin bar. */
    carets: () => rects.filter((r) => r.w === 3.5),
  };
}

/** The box around some marks' points. */
function around(marks: Mark[]) {
  const pts = marks.flatMap((s) => s.pts);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

describe('what is drawn on a page', () => {
  // The pages make their own canvases for the paper under everything: here, more stand-ins.
  const real = (globalThis as { document?: unknown }).document;
  beforeAll(() => {
    (globalThis as { document?: unknown }).document = { createElement: () => ({ width: 0, height: 0, getContext: () => recorder().ctx }) };
  });
  afterAll(() => {
    (globalThis as { document?: unknown }).document = real;
  });

  const draw = (page: Page, side: 'left' | 'right' = 'right', number = 2) => {
    const r = recorder();
    const pen = drawPage(r.ctx, page, { side, number });
    return { ...r, pen };
  };
  const yours = (d: Partial<Draft>) => draw({ kind: 'yours', draft: draft(d) });

  it('nothing is written on a page but what visitors wrote: his page, a blank one of theirs, the end and the padding have no words, no dates and no numbers', () => {
    for (const [page, side, number] of [
      [{ kind: 'welcome' }, 'left', 1],
      [{ kind: 'yours' }, 'right', 2],
      [{ kind: 'end', more: false }, 'left', 5],
      [{ kind: 'end', more: true }, 'left', 7],
      [{ kind: 'blank' }, 'right', 8],
    ] as [Page, 'left' | 'right', number][]) {
      const { texts, strokes } = draw(page, side, number);
      expect(texts.map((t) => t.text), page.kind).toEqual([]);
      // (His page and the end are drawings: there is ink on them, only no words.)
      if (page.kind !== 'yours') expect(strokes.length, page.kind).toBeGreaterThan(0);
    }
  });

  it('and on a page of notes, only their words and their signatures: no date, and no signature made up for one nobody signed', () => {
    const placed: Block[] = [
      { x: 120, y: 200, text: 'Free flow works!' },
      { x: 520, y: 700, text: '— Kai' },
    ];
    const notes = [entry(1, { message: 'Hello from Lisbon, building things.', ink: SMILE }), entry(2, { name: '', from: '', message: 'Free flow works!\n— Kai', blocks: placed, ink: SMILE })];
    const { texts } = draw({ kind: 'entries', entries: notes }, 'left', 3);
    const theirs = ['Hello from Lisbon, building things.', '— Name 1, Town 1', 'Free flow works!', '— Kai'];
    expect(texts.length).toBeGreaterThan(4);
    for (const t of texts) expect(theirs.some((w) => w.includes(t.text!)), t.text).toBe(true);
    expect(texts.some((t) => /20\d\d|Nov|visitor/.test(t.text!))).toBe(false);
    // So is a note still waiting from before notes saved themselves: no slip saying so.
    const waiting = draw({ kind: 'entries', entries: [entry(3, { pending: true })] }, 'left', 3);
    expect(waiting.texts.map((t) => t.text)).toEqual(['Message', '3', '— Name 3, Town 3']);
  });

  it("the visitor's own page: their words where they put them, in ink, and nothing else written on it", () => {
    const at = startAt(300, 400);
    const page = yours({ blocks: [{ ...at, text: 'Hello' }, { x: 500, y: 1000, text: '— Ana' }], caret: false });
    expect(page.texts.map((t) => [t.text, ...t.pts[0]])).toEqual([
      ['Hello', 300, at.y],
      ['— Ana', 500, 1000],
    ]);
    expect(page.texts.every((t) => t.size === HAND_SIZE && t.style === '#22304f')).toBe(true);
    // Nobody is typing: no caret, and no place for the pencil.
    expect(page.carets()).toHaveLength(0);
    expect(page.pen).toBeNull();
  });

  it('the caret is where the tap was, and moves along as the words are written', () => {
    // Tapped at (300, 400): nothing written there yet.
    const at = startAt(300, 400);
    const fresh = yours({ blocks: [{ ...at, text: '' }], active: { index: 0, caret: 0 } });
    expect(fresh.texts).toHaveLength(0);
    expect(fresh.pen).toEqual({ x: 300, y: at.y });
    expect(fresh.carets()).toHaveLength(1);
    const bar = fresh.carets()[0].pts[0];
    expect(bar[0]).toBeGreaterThanOrEqual(300);
    expect(bar[0]).toBeLessThan(306);
    // The bar covers the tap: the tap was in the middle of where the letters go.
    expect(bar[1]).toBeLessThan(400);
    expect(bar[1] + HAND_SIZE * 0.9).toBeGreaterThan(400);
    // Five letters on.
    const typed = yours({ blocks: [{ ...at, text: 'Hello' }], active: { index: 0, caret: 5 } });
    expect(typed.pen).toEqual({ x: 300 + 5 * LETTER, y: at.y });
    // Between them, wherever it was put.
    expect(yours({ blocks: [{ ...at, text: 'Hello' }], active: { index: 0, caret: 2 } }).pen).toEqual({ x: 300 + 2 * LETTER, y: at.y });
    // Enter: a new line, under the first, from the same place across.
    expect(yours({ blocks: [{ ...at, text: 'Hello\n' }], active: { index: 0, caret: 6 } }).pen).toEqual({ x: 300, y: at.y + LINE_H });
    // The caret blinks: when it is off, the pencil is still on its place.
    const off = yours({ blocks: [{ ...at, text: 'Hello' }], active: { index: 0, caret: 5 }, caret: false });
    expect(off.carets()).toHaveLength(0);
    expect(off.pen).toEqual(typed.pen);
    // In a second block, somewhere else on the page.
    const second = yours({ blocks: [{ ...at, text: 'Hello' }, { x: 600, y: 1100, text: 'Ana' }], active: { index: 1, caret: 3 } });
    expect(second.pen).toEqual({ x: 600 + 3 * LETTER, y: 1100 });
  });

  it('words that were turned down get a red line under them, and nothing written to say why', () => {
    const blocks: Block[] = [{ x: 100, y: 300, text: 'See cheapstuff.com\nNow' }];
    const fine = yours({ blocks, caret: false });
    expect(fine.strokes.filter((s) => s.style === RED)).toHaveLength(0);
    const refused = yours({ blocks, caret: false, refused: true });
    const red = refused.strokes.filter((s) => s.style === RED);
    // Two lines, each underlined (twice, like the nib of a pen).
    expect(red).toHaveLength(4);
    const under = around(red.slice(0, 2));
    expect(under.x0).toBeGreaterThanOrEqual(99);
    expect(under.x1).toBeGreaterThan(100 + 17 * LETTER);
    expect(under.y0).toBeGreaterThan(300);
    expect(under.y1).toBeLessThan(300 + LINE_H - HAND_SIZE * 0.75);
    expect(refused.texts.map((t) => t.text)).toEqual(['See cheapstuff.com', 'Now']);
  });

  it('a drawing in the making is on the page where it was drawn, with nothing written around it', () => {
    const page = yours({ caret: false, ink: SMILE });
    const lines = page.pencil();
    // The curve, twice: once as drawn, once a hair to one side.
    expect(lines).toHaveLength(2);
    expect(lines[0].pts).toEqual([[300, 500], [340, 560], [420, 590], [500, 560], [540, 500]]);
    lines[1].pts.forEach(([x, y], i) => expect(Math.hypot(x - lines[0].pts[i][0], y - lines[0].pts[i][1])).toBeLessThan(1.5));
    // The two dots.
    const dots = page.dots().map((d) => d.pts[0]);
    expect(dots).toHaveLength(4);
    for (const [x, y] of dots) expect(Math.min(Math.hypot(x - 360, y - 400), Math.hypot(x - 480, y - 400))).toBeLessThan(1.5);
    expect(page.texts).toHaveLength(0);
    // Saved or not, it looks the same: the page says nothing about it.
    const kept = yours({ caret: false, ink: SMILE, saved: true });
    expect(kept.texts).toHaveLength(0);
    expect(kept.pencil()).toHaveLength(2);
    // Words written beside it, and its caret, with the drawing still there.
    const both = yours({ blocks: [{ x: 100, y: 200, text: 'Hi' }], active: { index: 0, caret: 2 }, ink: SMILE });
    expect(both.pencil()).toHaveLength(2);
    expect(both.texts.map((t) => t.text)).toEqual(['Hi']);
    expect(both.carets()).toHaveLength(1);
  });

  it('a line being drawn is the page as it was with the line on it, drawn in one go', () => {
    const r = recorder();
    drawLiveStroke(r.ctx, {} as CanvasImageSource, [10.5, 20.25, 30, 40, 55.5, 61], 3);
    expect(r.pencil()).toHaveLength(2);
    expect(r.pencil()[0].pts).toEqual([[10.5, 20.25], [30, 40], [55.5, 61]]);
  });

  it("a note written on the page is glued in as it was: its words and its drawing where they were, on a scrap, shrunk together and never enlarged", () => {
    const placed: Block[] = [
      { x: 120, y: 200, text: 'Free flow works!' },
      { x: 520, y: 700, text: '— Kai' },
    ];
    const drawn: Ink = [[200, 400, 400, 600, 600, 400]];
    const r = recorder();
    drawPage(r.ctx, { kind: 'entries', entries: [entry(1, { name: '', from: '', message: 'Free flow works!\n— Kai', blocks: placed, ink: drawn })] }, { side: 'left', number: 3 });
    // Its words are written once, as they were placed (not again across the top, as a message).
    expect(r.texts.map((t) => t.text)).toEqual(['Free flow works!', '— Kai']);
    const [free, kai] = r.texts;
    const line = r.pencil()[0].pts;
    // Everything on the scrap keeps its place relative to the rest (it was all shrunk the same, and turned a hair).
    const scale = Math.hypot(kai.pts[0][0] - free.pts[0][0], kai.pts[0][1] - free.pts[0][1]) / Math.hypot(400, 500);
    expect(scale).toBeGreaterThan(0.5);
    expect(scale).toBeLessThanOrEqual(1.0001);
    expect(kai.size).toBe(HAND_SIZE);
    const stroke = Math.hypot(line[2][0] - line[0][0], line[2][1] - line[0][1]) / 400;
    expect(stroke).toBeCloseTo(scale, 2);
    // On the page, in the note's place: the upper half, between the margins.
    const all = around([...r.texts, ...r.pencil()]);
    expect(all.x0).toBeGreaterThan(92 - 12);
    expect(all.x1).toBeLessThan(908 + 12);
    expect(all.y0).toBeGreaterThan(90);
    expect(all.y1).toBeLessThan(630);
    // A little one is as big as it was written.
    const small = recorder();
    drawPage(small.ctx, { kind: 'entries', entries: [entry(2, { name: '', from: '', message: 'Hi', blocks: [{ x: 300, y: 300, text: 'Hi' }, { x: 300, y: 400, text: 'there' }] })] }, { side: 'left', number: 3 });
    const [hi, there] = small.texts;
    expect(Math.hypot(there.pts[0][0] - hi.pts[0][0], there.pts[0][1] - hi.pts[0][1])).toBeCloseTo(100, 0);
  });

  it("a note from before keeps its words across the top, its drawing on a scrap under them, and its signature under that", () => {
    // A cross from corner to corner of the page it was drawn on, and the small smile.
    const WHOLE: Ink = [[0, 0, 1000, 1400], [1000, 0, 0, 1400]];
    const r = recorder();
    drawPage(r.ctx, { kind: 'entries', entries: [entry(1, { ink: WHOLE }), entry(2, { message: '', ink: SMILE })] }, { side: 'left', number: 3 });
    // Two notes to a page, one above the other: each has the page's width between the margins, and half its height.
    const upper = [...r.pencil(), ...r.dots()].filter((s) => s.pts[0][1] < 660);
    const lower = [...r.pencil(), ...r.dots()].filter((s) => s.pts[0][1] >= 660);
    const big = around(upper);
    expect(big.x0).toBeGreaterThan(92 - 12);
    expect(big.x1).toBeLessThan(908 + 12);
    expect(big.y0).toBeGreaterThan(90);
    expect(big.y1).toBeLessThan(630);
    expect(big.w / big.h).toBeCloseTo(1000 / 1400, 1);
    expect(big.h).toBeGreaterThan(180);
    // With its words above it (each word of a note is set down on its own) and its signature under it.
    expect(r.word(/^Message$/)!.pts[0][1]).toBeLessThan(big.y0);
    expect(r.word(/^— Name 1, Town 1$/)!.pts[0][1]).toBeGreaterThan(big.y1);
    expect(r.word(/^— Name 1, Town 1$/)!.pts[0][1]).toBeLessThan(640);

    // The smile is as big as it was drawn (240 × 190), in the lower note's place, signed under it; that note has no words.
    const small = around(lower);
    expect(small.w).toBeGreaterThan(232);
    expect(small.w).toBeLessThan(250);
    expect(small.h).toBeGreaterThan(184);
    expect(small.h).toBeLessThan(200);
    expect(small.y0).toBeGreaterThan(690);
    expect(small.y1).toBeLessThan(1230);
    expect(r.word(/^— Name 2, Town 2$/)!.pts[0][1]).toBeGreaterThan(small.y1);
    expect(r.texts.filter((t) => t.text === 'Message')).toHaveLength(1);
    // A note with no drawing has no pencil of a visitor's on it.
    const plain = recorder();
    drawPage(plain.ctx, { kind: 'entries', entries: [entry(1), entry(2)] }, { side: 'left', number: 3 });
    expect(plain.pencil()).toHaveLength(0);
    expect(plain.texts.filter((t) => t.text === 'Message')).toHaveLength(2);
  });

  it('many words and a drawing still both fit: the words are all there, smaller, and the drawing under them', () => {
    const long = 'Learning to code at 41. Your story gave me a push. Thank you. And here is a much longer note than most, to see how the words and a drawing share the room they have when there are many of the first, right up to the two hundred and eighty characters a note may have. There, nearly.';
    expect(long.length).toBeGreaterThan(270);
    expect(long.length).toBeLessThanOrEqual(LIMITS.message);
    const r = recorder();
    drawPage(r.ctx, { kind: 'entries', entries: [entry(1, { message: long, ink: SMILE })] }, { side: 'left', number: 3 });
    // Its words are set down one by one, before the signature.
    const signed = r.word(/^— Name 1, Town 1$/)!;
    const words = r.texts.filter((t) => t.n < signed.n);
    expect(words.map((t) => t.text).join(' ')).toBe(long);
    const scrap = around([...r.pencil(), ...r.dots()]);
    expect(scrap.y0).toBeGreaterThan(Math.max(...words.map((t) => t.pts[0][1])));
    expect(signed.pts[0][1]).toBeGreaterThan(scrap.y1);
    expect(signed.pts[0][1]).toBeLessThan(640);
    expect(scrap.y1).toBeLessThan(630);
    expect(scrap.w / scrap.h).toBeCloseTo(240 / 190, 1);
  });

  it('a long name and place stay on the page: written smaller, and squeezed if need be', () => {
    // How far a mark of the recorder's goes across: its own width, or less if it was squeezed.
    const right = (t: { pts: [number, number][]; text?: string; size?: number; max?: number }) => t.pts[0][0] + (t.max ?? t.text!.length * t.size! * 0.4);
    const r = recorder();
    drawPage(r.ctx, { kind: 'entries', entries: [entry(1, { name: 'N'.repeat(LIMITS.name), from: 'F'.repeat(LIMITS.from) }), entry(2, { name: 'QA desktop test note, please ignore.', ink: SMILE })] }, { side: 'left', number: 3 });
    for (const sig of [r.word(/^— N+, F+$/)!, r.word(/^— QA desktop/)!]) {
      expect(sig.pts[0][0]).toBeGreaterThanOrEqual(92 - 12);
      expect(right(sig)).toBeLessThanOrEqual(PAGE_W - 92 + 12);
    }
    expect(r.word(/^— N+, F+$/)!.max).toBeDefined();
    // (Each entry is turned a hair on the page: 12 is room for that.) The short ones are as they were.
    const plain = recorder();
    drawPage(plain.ctx, { kind: 'entries', entries: [entry(1)] }, { side: 'left', number: 3 });
    expect(plain.word(/^— Name 1, Town 1$/)!.max).toBeUndefined();
  });
});
