/**
 * The shape of a journal entry: how long its words may be, where on the page
 * they were written, and what a drawing is. Shared by the server
 * (src/lib/journal/filter.ts, handlers.ts) and the page that writes one
 * (src/scripts/journal/), and nothing else lives here: the page must not pull
 * the filter's word lists into its bundle.
 */
export const LIMITS = { name: 40, from: 40, message: 280, lines: 6 } as const;

/**
 * A drawing is pencil strokes on the visitor's page. A stroke is its points in
 * page pixels, flat: [x0, y0, x1, y1, …], whole numbers, on a page `w` × `h`.
 * One point is a dot. The caps keep an entry under ~40 KB of JSON.
 */
export const INK = { w: 1000, h: 1400, strokes: 200, points: 4000 } as const;

export type Stroke = number[];
export type Ink = Stroke[];

export type InkProblem = 'bad_ink' | 'too_much_ink';
export type InkResult = { ok: true; ink: Ink } | { ok: false; reason: InkProblem };

/** How many points a drawing has. */
export const inkPoints = (ink: Ink): number => ink.reduce((n, s) => n + (s.length >> 1), 0);

/**
 * Checks a drawing as it arrived (anything at all) and returns a copy of it,
 * or why not: `bad_ink` for anything that isn't strokes of whole numbers on
 * the page, `too_much_ink` for more strokes or points than an entry may hold.
 * No drawing (undefined, null or no strokes) is fine: it is [].
 */
export function checkInk(raw: unknown): InkResult {
  if (raw === undefined || raw === null) return { ok: true, ink: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: 'bad_ink' };
  if (raw.length > INK.strokes) return { ok: false, reason: 'too_much_ink' };
  const ink: Ink = [];
  let points = 0;
  for (const stroke of raw as unknown[]) {
    if (!Array.isArray(stroke) || stroke.length < 2 || stroke.length % 2) return { ok: false, reason: 'bad_ink' };
    points += stroke.length / 2;
    if (points > INK.points) return { ok: false, reason: 'too_much_ink' };
    const copy: Stroke = [];
    for (let i = 0; i < stroke.length; i++) {
      const v: unknown = stroke[i];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > (i % 2 ? INK.h : INK.w)) return { ok: false, reason: 'bad_ink' };
      // -0 is a whole number too; it is stored as 0.
      copy.push(v + 0);
    }
    ink.push(copy);
  }
  return { ok: true, ink };
}

/**
 * Words written on the page itself, where the visitor tapped: a block is some
 * text (it may run to several lines) and where its first line begins, in the
 * same page pixels as a drawing: `x` at its left, `y` on its baseline. A note's
 * blocks, read down the page (`blocksText`), are its message, and are held to
 * the same LIMITS as one: so there are never more blocks than a message may
 * have lines.
 */
export interface Block {
  x: number;
  y: number;
  text: string;
}

export type BlocksProblem = 'bad_blocks' | 'too_long';
export type BlocksResult = { ok: true; blocks: Block[] } | { ok: false; reason: BlocksProblem };

const onPage = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

/**
 * Checks blocks as they arrived (anything at all) and returns a copy of them,
 * or why not: `bad_blocks` for anything that isn't text at whole-number places
 * on the page, `too_long` for more blocks than a message may have lines. Their
 * words are not cleaned or measured here (the filter does that, for all of
 * them together). No blocks (undefined or null) is [].
 */
export function checkBlocks(raw: unknown): BlocksResult {
  if (raw === undefined || raw === null) return { ok: true, blocks: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: 'bad_blocks' };
  if (raw.length > LIMITS.lines) return { ok: false, reason: 'too_long' };
  const blocks: Block[] = [];
  for (const b of raw as unknown[]) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return { ok: false, reason: 'bad_blocks' };
    const { x, y, text } = b as Record<string, unknown>;
    if (!onPage(x, INK.w) || !onPage(y, INK.h) || typeof text !== 'string') return { ok: false, reason: 'bad_blocks' };
    // (-0 is stored as 0, as in a drawing.)
    blocks.push({ x: x + 0, y: y + 0, text });
  }
  return { ok: true, blocks };
}

/** A note's words as they are read: its blocks from the top of the page down (and, level with each other, from the left), each on a line of its own. */
export function blocksText(blocks: readonly Block[]): string {
  return [...blocks]
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((b) => b.text)
    .join('\n');
}
