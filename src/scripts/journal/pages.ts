/**
 * The journal's pages: which entry goes on which page (`layoutPages`), and
 * drawing each page onto a canvas as aged paper with handwriting, ink sketches
 * and tape (`drawPage`). The 3D scene turns these canvases into textures; the
 * layout half has no DOM and is unit tested.
 *
 * Nothing is written on a page but what visitors wrote. The journal's own
 * pages are drawings: no words, no dates, no page numbers.
 *
 * A visitor writes and draws on their own page, anywhere on it. Their words
 * are in blocks, each where it was begun: `layoutBlock` lays one out (wrapping
 * before the edge of the page) and `findBlock` finds the place in one under a
 * tap. Their pencil strokes are where they drew them (`pencilStroke`). Once a
 * note is glued in, what was on that page is shown on a scrap of paper fitted
 * to the note's place on a page of the journal. What a press on their page is
 * for (to write or draw, or to turn the page) is decided here too (`zoneAt`).
 */
import { blocksText, type Block } from '../../lib/journal/shape';
import { HAND } from './font';
import { INK, fitScale, inkBounds, type Box, type Ink } from './ink';

export interface Entry {
  id: string;
  /** Signed under it, by notes from before they were written on the page: a name and a place, or either, or neither. */
  name: string;
  from: string;
  /** Its words. Empty when the note is a drawing and nothing else. */
  message: string;
  /** ISO date. */
  date: string;
  /** Where its words were written on its writer's page, when they were (src/lib/journal/shape.ts): then these are its words. */
  blocks?: Block[];
  /** What was drawn by hand, if anything: pencil strokes in page pixels (src/lib/journal/shape.ts). */
  ink?: Ink;
  /** Written here, not glued in yet. */
  pending?: boolean;
}

/**
 * What the visitor is writing and drawing on their page. It shows there as they go, and it saves
 * itself as they go: there is nothing to fill in first and nothing to press when it is done.
 */
export interface Draft {
  /** Its words, each block where it was begun. The one being written may have none yet. */
  blocks: Block[];
  /** While the keyboard is out: the block it writes into, and where in its text the caret is. */
  active?: { index: number; caret: number };
  /** The caret is showing (it blinks). */
  caret: boolean;
  /** What has been drawn on the page so far. */
  ink?: Ink;
  /** The journal turned it down as it is: a red line wavers under its words until they change. */
  refused?: boolean;
  /** It has been saved, and waits to be glued in. (Only screen readers are told: the page shows nothing but what the visitor made.) */
  saved?: boolean;
  /** Bumped on every change, so the page is drawn again. */
  rev: number;
}

export type Page =
  | { kind: 'welcome' }
  /** The visitor's own page: blank paper to write and draw on, or the note they are making there. */
  | { kind: 'yours'; draft?: Draft }
  | { kind: 'entries'; entries: Entry[] }
  /** After the last entry: a map scrap. */
  | { kind: 'end'; more: boolean }
  /** Keeps the page count even. */
  | { kind: 'blank' };

export const PER_PAGE = 2;

/**
 * His page, then the visitor's own, then what they left before notes saved themselves (still
 * waiting to be glued in), then everyone's, two to a page; then the end, padded to whole spreads.
 */
export function layoutPages(published: Entry[], mine: Entry[] = [], more = false, draft?: Draft): Page[] {
  const pages: Page[] = [{ kind: 'welcome' }, { kind: 'yours', ...(draft ? { draft } : {}) }];
  for (const list of [mine, published]) for (let i = 0; i < list.length; i += PER_PAGE) pages.push({ kind: 'entries', entries: list.slice(i, i + PER_PAGE) });
  pages.push({ kind: 'end', more });
  if (pages.length % 2) pages.push({ kind: 'blank' });
  return pages;
}

/** "11 Nov 2026": for screen readers and the plain page's list, never written on a page. */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** "— Ana, Lisbon" / "— Lisbon", or nothing: a note is signed only with what its writer wrote. */
export function signature(e: Pick<Entry, 'name' | 'from'>): string {
  const parts = [e.name, e.from].filter(Boolean);
  return parts.length ? `— ${parts.join(', ')}` : '';
}

/**
 * A line of handwriting that must fit `room` across (a signature: a name and a place can be long): the
 * size to write it at, from `max` down to `min`, and, if it is too wide even at `min`, how much it is
 * squeezed across (1: not at all). `width`: how wide it is at a size.
 */
export function fitWidth(width: (size: number) => number, room: number, max: number, min: number): { size: number; squeeze: number } {
  let size = max;
  while (size - 2 >= min && width(size) > room) size -= 2;
  const w = width(size);
  return { size, squeeze: w > room ? room / w : 1 };
}

/** Words on lines no wider than `max`, keeping the writer's line breaks. Long words are split. */
export function wrap(text: string, max: number, measure: (s: string) => number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (let word of para.split(' ').filter(Boolean)) {
      while (measure(word) > max && word.length > 1) {
        // A word longer than the line: break it where it fits.
        let cut = word.length - 1;
        while (cut > 1 && measure(word.slice(0, cut)) > max) cut--;
        if (line) out.push(line);
        out.push(word.slice(0, cut));
        line = '';
        word = word.slice(cut);
      }
      const next = line ? `${line} ${word}` : word;
      if (line && measure(next) > max) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

/**
 * Words on lines no wider than `max`, as `wrap` lays them, but with every character of the text on
 * a line (a space where a line breaks stays at the end of the line before it), so that a place in
 * the text can be found on the page and back: each line says where in the text it begins.
 */
export function wrapAt(text: string, max: number, measure: (s: string) => number): { text: string; start: number }[] {
  const out: { text: string; start: number }[] = [];
  let offset = 0;
  for (const para of text.split('\n')) {
    let line = '';
    let start = offset;
    // Each word with the spaces after it (or the spaces a line begins with).
    for (let word of para.match(/\S+\s*|\s+/g) ?? []) {
      while (measure(word.trimEnd()) > max && word.trimEnd().length > 1) {
        // A word longer than the line: broken where it fits, on lines of its own.
        if (line) {
          out.push({ text: line, start });
          start += line.length;
          line = '';
        }
        let cut = word.trimEnd().length - 1;
        while (cut > 1 && measure(word.slice(0, cut)) > max) cut--;
        out.push({ text: word.slice(0, cut), start });
        start += cut;
        word = word.slice(cut);
      }
      if (line && measure((line + word).trimEnd()) > max) {
        out.push({ text: line, start });
        start += line.length;
        line = word;
      } else line += word;
    }
    out.push({ text: line, start });
    offset += para.length + 1;
  }
  return out;
}

// ── Drawing ──────────────────────────────────────────────────────────────────

/** A page in pixels. A visitor's pencil strokes and words are placed in these, so the server knows the numbers too (shape.ts). */
export const PAGE_W = INK.w;
export const PAGE_H = INK.h;
const MARGIN = 92;
/** The smallest a signature is written: a long name and place get smaller to fit the page, down to this, and are then squeezed. */
const SIG_MIN = 30;

const INKS = ['#22304f', '#2b2420', '#1d3d4f', '#3a2a22', '#2a2f4a'];
const PENCIL = 'rgba(70,64,58,0.82)';
const PAPER = '#eee1c4';
const RED = '#a8432f';

export type Side = 'left' | 'right';

export interface DrawOptions {
  side: Side;
  /** 1-based page number: what the page's own look (a coffee ring, a doodle) is drawn from. It is not written on it. */
  number: number;
}

/** Where the pen is: the caret, in canvas pixels (for the 3D pencil). */
export interface PenPoint {
  x: number;
  y: number;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Small seeded PRNG (mulberry32), so a page looks the same every time it's drawn. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')!];
}

let paperBase: HTMLCanvasElement | null = null;

/** Aged paper: warm base, fibres, blotches and foxing. Drawn once and reused under every page. */
function paper(): HTMLCanvasElement {
  if (paperBase) return paperBase;
  const [c, g] = canvas(PAGE_W, PAGE_H);
  const r = rng(7);
  g.fillStyle = PAPER;
  g.fillRect(0, 0, PAGE_W, PAGE_H);
  // Big soft tone variations.
  for (let i = 0; i < 26; i++) {
    const x = r() * PAGE_W;
    const y = r() * PAGE_H;
    const rad = 120 + r() * 380;
    const grad = g.createRadialGradient(x, y, 0, x, y, rad);
    const warm = r() > 0.5;
    grad.addColorStop(0, warm ? 'rgba(196,160,96,0.10)' : 'rgba(255,250,235,0.16)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  // Fibres.
  for (let i = 0; i < 2600; i++) {
    const x = r() * PAGE_W;
    const y = r() * PAGE_H;
    const len = 3 + r() * 14;
    const a = r() * Math.PI;
    g.strokeStyle = r() > 0.5 ? `rgba(120,90,50,${0.03 + r() * 0.05})` : `rgba(255,252,240,${0.05 + r() * 0.08})`;
    g.lineWidth = 0.6 + r() * 0.8;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
    g.stroke();
  }
  // Foxing: little rust spots.
  for (let i = 0; i < 40; i++) {
    const x = r() * PAGE_W;
    const y = r() * PAGE_H;
    const rad = 1.5 + r() * 6;
    g.fillStyle = `rgba(150,95,45,${0.05 + r() * 0.12})`;
    g.beginPath();
    g.arc(x, y, rad, 0, Math.PI * 2);
    g.fill();
  }
  // Darker, yellower edges.
  const edge = (x0: number, y0: number, x1: number, y1: number, a: number) => {
    const grad = g.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, `rgba(150,105,45,${a})`);
    grad.addColorStop(1, 'rgba(150,105,45,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, PAGE_W, PAGE_H);
  };
  edge(0, 0, 0, 70, 0.22);
  edge(0, PAGE_H, 0, PAGE_H - 70, 0.24);
  paperBase = c;
  return c;
}

/** The page's background for its side: shading into the spine, and a darker outer edge. */
function drawPaper(g: CanvasRenderingContext2D, side: Side, seed: number) {
  g.drawImage(paper(), 0, 0);
  const spineX = side === 'right' ? 0 : PAGE_W;
  const outerX = side === 'right' ? PAGE_W : 0;
  let grad = g.createLinearGradient(spineX, 0, spineX + (side === 'right' ? 140 : -140), 0);
  grad.addColorStop(0, 'rgba(90,60,30,0.30)');
  grad.addColorStop(0.35, 'rgba(90,60,30,0.08)');
  grad.addColorStop(1, 'rgba(90,60,30,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, PAGE_W, PAGE_H);
  grad = g.createLinearGradient(outerX, 0, outerX + (side === 'right' ? -60 : 60), 0);
  grad.addColorStop(0, 'rgba(140,95,40,0.25)');
  grad.addColorStop(1, 'rgba(140,95,40,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, PAGE_W, PAGE_H);
  // Sometimes a coffee ring.
  const r = rng(seed);
  if (r() < 0.35) {
    const x = 180 + r() * 640;
    const y = 200 + r() * 1000;
    const rad = 70 + r() * 30;
    g.save();
    g.strokeStyle = 'rgba(120,70,25,0.12)';
    g.lineWidth = 6;
    g.beginPath();
    g.arc(x, y, rad, 0.3, Math.PI * 2 - 0.2);
    g.stroke();
    g.lineWidth = 2;
    g.strokeStyle = 'rgba(120,70,25,0.08)';
    g.beginPath();
    g.arc(x + 4, y - 3, rad - 9, 0, Math.PI * 1.6);
    g.stroke();
    g.restore();
  }
}

function hand(size: number, weight = 500) {
  return `${weight} ${size}px ${HAND}`;
}

/** A slightly wobbly ink line through points, drawn twice like a real nib. */
function sketch(g: CanvasRenderingContext2D, pts: [number, number][], r: () => number, width = 3, color = '#2b2420') {
  g.save();
  g.strokeStyle = color;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (let pass = 0; pass < 2; pass++) {
    g.globalAlpha = pass ? 0.35 : 0.85;
    g.lineWidth = pass ? width * 0.6 : width;
    g.beginPath();
    pts.forEach(([x, y], i) => {
      const jx = x + (r() - 0.5) * (pass ? 3 : 1.2);
      const jy = y + (r() - 0.5) * (pass ? 3 : 1.2);
      if (i === 0) g.moveTo(jx, jy);
      else g.lineTo(jx, jy);
    });
    g.stroke();
  }
  g.restore();
}

/**
 * One stroke of a visitor's pencil: flat points [x0, y0, x1, y1, …], as drawn
 * (no wobble added: it is their hand, not ours). Drawn twice like `sketch`,
 * the second pass thinner and a hair to one side, so the line is darker at its
 * heart and swells and thins a little as it turns, like graphite on paper.
 * `index` (which stroke of the drawing) picks its width; `thicken` keeps a
 * line readable when the drawing is shown smaller than it was made.
 */
function pencilStroke(g: CanvasRenderingContext2D, pts: ArrayLike<number>, index: number, thicken = 1) {
  const n = pts.length >> 1;
  if (!n) return;
  const r = rng(131 + index * 977);
  // About as heavy as the hand the typed lines are written in, so the two sit together on a page.
  const width = (4.1 + r() * 1.1) * thicken;
  const lean = r() * Math.PI * 2;
  g.save();
  g.strokeStyle = PENCIL;
  g.fillStyle = PENCIL;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (let pass = 0; pass < 2; pass++) {
    const w = pass ? width * 0.55 : width;
    const dx = pass ? Math.cos(lean) * width * 0.18 : 0;
    const dy = pass ? Math.sin(lean) * width * 0.18 : 0;
    g.globalAlpha = pass ? 0.5 : 0.85;
    g.lineWidth = w;
    g.beginPath();
    if (n === 1) {
      // A dot: the pencil pressed down and lifted. A little fuller than the line is wide, as a pressed point is.
      g.arc(pts[0] + dx, pts[1] + dy, w * 0.85, 0, Math.PI * 2);
      g.fill();
      continue;
    }
    g.moveTo(pts[0] + dx, pts[1] + dy);
    for (let i = 1; i < n; i++) g.lineTo(pts[i * 2] + dx, pts[i * 2 + 1] + dy);
    g.stroke();
  }
  g.restore();
}

/** A whole drawing, where it was drawn. */
function drawInk(g: CanvasRenderingContext2D, ink: Ink, thicken = 1) {
  ink.forEach((stroke, i) => pencilStroke(g, stroke, i, thicken));
}

function compassRose(g: CanvasRenderingContext2D, x: number, y: number, rad: number, r: () => number, ink: string) {
  g.save();
  g.translate(x, y);
  g.rotate(-0.08);
  const ring = (rr: number) => sketch(g, Array.from({ length: 49 }, (_, i) => [Math.cos((i / 48) * Math.PI * 2) * rr, Math.sin((i / 48) * Math.PI * 2) * rr] as [number, number]), r, 2.2, ink);
  ring(rad);
  ring(rad * 0.82);
  // Eight points: long on the cardinals.
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2 - Math.PI / 2;
    const len = k % 2 ? rad * 0.55 : rad * 1.12;
    const w = k % 2 ? rad * 0.09 : rad * 0.14;
    const tip: [number, number] = [Math.cos(a) * len, Math.sin(a) * len];
    const l: [number, number] = [Math.cos(a - Math.PI / 2) * w, Math.sin(a - Math.PI / 2) * w];
    const rr: [number, number] = [Math.cos(a + Math.PI / 2) * w, Math.sin(a + Math.PI / 2) * w];
    sketch(g, [l, tip, rr, l], r, 2.4, ink);
    // Shade one half of each point.
    g.fillStyle = ink;
    g.globalAlpha = 0.55;
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(...tip);
    g.lineTo(...rr);
    g.closePath();
    g.fill();
    g.globalAlpha = 1;
  }
  // No letters at the points: the long one is north, as on any compass.
  g.restore();
}

function mountains(g: CanvasRenderingContext2D, x: number, y: number, w: number, r: () => number, ink: string) {
  const pts: [number, number][] = [];
  const peaks = [0, 0.12, 0.2, 0.33, 0.42, 0.5, 0.63, 0.72, 0.86, 1];
  const hs = [0, 0.35, 0.18, 0.8, 0.45, 0.62, 0.25, 0.55, 0.15, 0];
  peaks.forEach((p, i) => pts.push([x + p * w, y - hs[i] * w * 0.32]));
  sketch(g, pts, r, 3, ink);
  // Snow caps and a few hatch strokes.
  for (const i of [3, 5]) {
    const [px, py] = pts[i];
    sketch(g, [[px - 18, py + 22], [px - 6, py + 14], [px + 4, py + 24], [px + 16, py + 16]], r, 2, ink);
  }
  for (let k = 0; k < 9; k++) {
    const px = x + w * (0.25 + k * 0.035);
    sketch(g, [[px, y - 30 - (k % 3) * 8], [px + 12, y - 8]], r, 1.6, ink);
  }
  // Ground line.
  sketch(g, [[x - 20, y + 4], [x + w * 0.5, y + 1], [x + w + 25, y + 5]], r, 2, ink);
}

function tape(g: CanvasRenderingContext2D, x: number, y: number, w: number, angle: number, r: () => number) {
  g.save();
  g.translate(x, y);
  g.rotate(angle);
  const h = 58;
  g.beginPath();
  // Torn ends.
  g.moveTo(-w / 2, -h / 2);
  for (let k = 0; k <= 6; k++) g.lineTo(-w / 2 + (k % 2 ? 6 : 0) + r() * 3, -h / 2 + (k / 6) * h);
  g.lineTo(w / 2, h / 2);
  for (let k = 6; k >= 0; k--) g.lineTo(w / 2 - (k % 2 ? 6 : 0) - r() * 3, -h / 2 + (k / 6) * h);
  g.closePath();
  g.fillStyle = 'rgba(232,214,160,0.62)';
  g.fill();
  g.strokeStyle = 'rgba(160,130,70,0.25)';
  g.lineWidth = 1.5;
  g.stroke();
  g.restore();
}

function mapScrap(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, angle: number, r: () => number) {
  g.save();
  g.translate(x, y);
  g.rotate(angle);
  g.shadowColor = 'rgba(60,40,20,0.25)';
  g.shadowBlur = 14;
  g.shadowOffsetY = 4;
  g.fillStyle = '#e4d3a8';
  g.beginPath();
  g.moveTo(-w / 2, -h / 2);
  g.lineTo(w / 2, -h / 2);
  for (let k = 0; k <= 10; k++) g.lineTo(w / 2 - r() * 10, -h / 2 + (k / 10) * h);
  g.lineTo(-w / 2, h / 2);
  g.closePath();
  g.fill();
  g.shadowColor = 'transparent';
  // Fold lines.
  g.strokeStyle = 'rgba(110,80,40,0.25)';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(0, -h / 2);
  g.lineTo(0, h / 2);
  g.moveTo(-w / 2, 0);
  g.lineTo(w / 2, 0);
  g.stroke();
  // Sea hatching and a coastline.
  const coast: [number, number][] = [];
  for (let k = 0; k <= 14; k++) coast.push([-w / 2 + 20 + Math.sin(k * 1.3) * 18 + k * 4, -h / 2 + (k / 14) * h]);
  g.save();
  g.beginPath();
  g.rect(-w / 2, -h / 2, w, h);
  g.clip();
  for (let k = 0; k < 9; k++) sketch(g, [[-w / 2 + 6, -h / 2 + 20 + k * (h / 9)], [-w / 2 + 34, -h / 2 + 16 + k * (h / 9)]], r, 1.4, 'rgba(40,70,90,0.6)');
  sketch(g, coast, r, 2.4, '#4a3420');
  // Contour rings.
  for (const rr of [26, 44]) {
    sketch(g, Array.from({ length: 25 }, (_, i) => [w * 0.18 + Math.cos((i / 24) * Math.PI * 2) * rr * 1.3, -h * 0.12 + Math.sin((i / 24) * Math.PI * 2) * rr] as [number, number]), r, 1.4, 'rgba(90,60,30,0.6)');
  }
  // The dotted route to an X.
  g.setLineDash([4, 9]);
  g.strokeStyle = '#a8432f';
  g.lineWidth = 3;
  g.beginPath();
  g.moveTo(-w * 0.2, h * 0.35);
  g.bezierCurveTo(-w * 0.05, h * 0.05, w * 0.05, h * 0.3, w * 0.24, h * 0.12);
  g.stroke();
  g.setLineDash([]);
  sketch(g, [[w * 0.24 - 12, h * 0.12 - 12], [w * 0.24 + 12, h * 0.12 + 12]], r, 3.4, '#a8432f');
  sketch(g, [[w * 0.24 + 12, h * 0.12 - 12], [w * 0.24 - 12, h * 0.12 + 12]], r, 3.4, '#a8432f');
  g.restore();
  g.restore();
}

function paperPlane(g: CanvasRenderingContext2D, x: number, y: number, s: number, r: () => number, ink: string) {
  sketch(g, [[x, y], [x + s, y - s * 0.35], [x + s * 0.35, y + s * 0.15], [x, y]], r, 2.4, ink);
  sketch(g, [[x + s * 0.35, y + s * 0.15], [x + s * 0.42, y + s * 0.42], [x + s * 0.52, y + s * 0.1]], r, 2.2, ink);
  g.save();
  g.setLineDash([3, 10]);
  g.strokeStyle = ink;
  g.globalAlpha = 0.6;
  g.lineWidth = 2.4;
  g.beginPath();
  g.moveTo(x - 8, y + 6);
  g.bezierCurveTo(x - s * 0.6, y + s * 0.4, x - s * 1.2, y - s * 0.3, x - s * 1.8, y + s * 0.2);
  g.stroke();
  g.restore();
}

function star(g: CanvasRenderingContext2D, x: number, y: number, s: number, r: () => number, ink: string) {
  const pts: [number, number][] = [];
  for (let k = 0; k <= 10; k++) {
    const a = (k / 10) * Math.PI * 2 - Math.PI / 2;
    const rr = k % 2 ? s * 0.42 : s;
    pts.push([x + Math.cos(a) * rr, y + Math.sin(a) * rr]);
  }
  sketch(g, pts, r, 2.2, ink);
}

function sun(g: CanvasRenderingContext2D, x: number, y: number, s: number, r: () => number, ink: string) {
  sketch(g, Array.from({ length: 21 }, (_, i) => [x + Math.cos((i / 20) * Math.PI * 2) * s, y + Math.sin((i / 20) * Math.PI * 2) * s] as [number, number]), r, 2.2, ink);
  for (let k = 0; k < 10; k++) {
    const a = (k / 10) * Math.PI * 2;
    sketch(g, [[x + Math.cos(a) * s * 1.35, y + Math.sin(a) * s * 1.35], [x + Math.cos(a) * s * 1.8, y + Math.sin(a) * s * 1.8]], r, 2, ink);
  }
}

function waves(g: CanvasRenderingContext2D, x: number, y: number, w: number, r: () => number, ink: string) {
  for (let row = 0; row < 2; row++) {
    const pts: [number, number][] = [];
    for (let k = 0; k <= 24; k++) pts.push([x + (k / 24) * w + row * 14, y + row * 16 + Math.sin((k / 24) * Math.PI * 6) * 6]);
    sketch(g, pts, r, 2, ink);
  }
}

const DOODLES = [star, sun, paperPlane, (g: CanvasRenderingContext2D, x: number, y: number, s: number, r: () => number, ink: string) => waves(g, x - s, y, s * 2, r, ink)];

/** Faint ruled lines, like a notebook that's seen some weather. */
function ruled(g: CanvasRenderingContext2D, top: number, gap: number, side: Side) {
  g.save();
  g.strokeStyle = 'rgba(80,110,140,0.13)';
  g.lineWidth = 2;
  for (let y = top; y < PAGE_H - 120; y += gap) {
    g.beginPath();
    g.moveTo(side === 'right' ? 70 : 40, y);
    g.lineTo(side === 'right' ? PAGE_W - 40 : PAGE_W - 70, y);
    g.stroke();
  }
  g.restore();
}

interface Inked {
  lines: string[];
  size: number;
  lineH: number;
  /** It did not fit even at the smallest size: the last lines are missing. */
  clipped?: boolean;
}

function fitText(g: CanvasRenderingContext2D, text: string, width: number, height: number, max = 62, min = 34): Inked {
  for (let size = max; size >= min; size -= 2) {
    g.font = hand(size);
    const lines = wrap(text, width, (s) => g.measureText(s).width);
    const lineH = size * 1.12;
    if (lines.length * lineH <= height) return { lines, size, lineH };
  }
  g.font = hand(min);
  const lineH = min * 1.12;
  return { lines: wrap(text, width, (s) => g.measureText(s).width).slice(0, Math.max(1, Math.floor(height / lineH))), size: min, lineH, clipped: true };
}

// ── The visitor's words, where they wrote them ───────────────────────────────

/** How big the visitor's handwriting is on their page, and how far apart its lines are (page pixels). */
export const HAND_SIZE = 48;
export const LINE_H = Math.round(HAND_SIZE * 1.15);
/** Kept clear at the edges of the page: lines wrap before the right one, and none goes off the top or the foot. */
const EDGE = 44;
/** The least room a block's lines have across: one is never begun so near the right edge that its words go down the page a letter at a time. */
export const MIN_LINE = 200;
/** Where words go that were given no place (typed before any tap, or on the plain page): where a page is begun, at its top left. */
export const FIRST: Readonly<{ x: number; y: number }> = { x: MARGIN, y: 150 };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Where a block may begin (its left, and its first line's baseline): anywhere on the paper that leaves room for a line, in whole pixels. */
export function placeBlock(x: number, y: number): { x: number; y: number } {
  return { x: Math.round(clamp(x, EDGE, PAGE_W - EDGE - MIN_LINE)), y: Math.round(clamp(y, EDGE + HAND_SIZE, PAGE_H - EDGE)) };
}

/** A new block for a tap at (x, y) on the page: its first line begins there, with the tap in the middle of its letters. */
export const startAt = (x: number, y: number) => placeBlock(x, y + HAND_SIZE * 0.3);

export interface LaidLine {
  text: string;
  /** Where in the block's text it begins. */
  start: number;
  /** Its left, and its baseline. */
  x: number;
  y: number;
  /** How far its letters go across (a space it ends with is not counted). */
  w: number;
}

export interface LaidBlock {
  lines: LaidLine[];
  /** Around its letters. */
  box: Box;
}

/**
 * A block's words on the page: on lines that wrap before the right edge, one under another from
 * where it was begun, and moved up as far as need be (never off the top) for its last line to be
 * on the paper. `measure`: how wide some words are in the hand at HAND_SIZE.
 */
export function layoutBlock(b: Block, measure: (s: string) => number): LaidBlock {
  const at = placeBlock(b.x, b.y);
  const rows = wrapAt(b.text, PAGE_W - EDGE - at.x, measure);
  const y0 = Math.max(EDGE + HAND_SIZE, Math.min(at.y, PAGE_H - EDGE - (rows.length - 1) * LINE_H));
  const lines = rows.map((r, i) => ({ ...r, x: at.x, y: y0 + i * LINE_H, w: measure(r.text.trimEnd()) }));
  const top = y0 - HAND_SIZE * 0.8;
  return { lines, box: { x: at.x, y: top, w: Math.max(...lines.map((l) => l.w)), h: lines[lines.length - 1].y + HAND_SIZE * 0.3 - top } };
}

/** Where the caret is on the page when it is at `index` in a laid-out block's text: on its line, after the letters before it. */
export function caretPoint(laid: LaidBlock, index: number, measure: (s: string) => number): PenPoint {
  let line = laid.lines[0];
  for (const l of laid.lines) if (l.start <= index) line = l;
  return { x: line.x + measure(line.text.slice(0, index - line.start)), y: line.y };
}

/** How far around a block's letters a tap still lands on it (page pixels). */
const NEAR = 16;

/**
 * The words a tap at (x, y) lands on, if any: which block, and the place in its text nearest the tap
 * (between two letters, on the line under it). The block written last lies on top. Null: the tap is
 * on bare paper (or on a drawing), where new words begin.
 */
export function findBlock(blocks: readonly Block[], x: number, y: number, measure: (s: string) => number): { index: number; caret: number } | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (!blocks[i].text.trim()) continue;
    const { lines, box } = layoutBlock(blocks[i], measure);
    if (x < box.x - NEAR || x > box.x + box.w + NEAR || y < box.y - NEAR || y > box.y + box.h + NEAR) continue;
    // The line whose letters are nearest the tap, measured from their middle.
    const mid = (l: LaidLine) => Math.abs(l.y - HAND_SIZE * 0.3 - y);
    const k = lines.reduce((best, l, j) => (mid(l) < mid(lines[best]) ? j : best), 0);
    const line = lines[k];
    // A line broken where it was too long ends with the space it broke at: the caret goes before that, as it would on its own line.
    const soft = k + 1 < lines.length && lines[k + 1].start === line.start + line.text.length;
    const end = soft ? line.text.trimEnd().length : line.text.length;
    const off = (n: number) => Math.abs(line.x + measure(line.text.slice(0, n)) - x);
    let best = 0;
    for (let n = 1; n <= end; n++) if (off(n) < off(best)) best = n;
    return { index: i, caret: line.start + best };
  }
  return null;
}

let measurer: CanvasRenderingContext2D | null = null;

/** How wide some words are in the visitor's hand at HAND_SIZE, as their page writes them: for finding a place in them under a tap. */
export function handWidth(s: string): number {
  measurer ??= canvas(1, 1)[1];
  measurer.font = hand(HAND_SIZE);
  return measurer.measureText(s).width;
}

/** A red line wavering under words the journal turned down: the page says so without a word of its own. */
function squiggle(g: CanvasRenderingContext2D, x0: number, x1: number, y: number) {
  const pts: [number, number][] = [];
  for (let x = x0; x < x1 + 4; x += 4) pts.push([x, y + Math.sin((x - x0) / 6) * 3.5]);
  sketch(g, pts, rng(Math.round(x0 * 31 + y)), 2.8, RED);
}

/** A visitor's words where they wrote them, in one ink. `refused`: and a red line under them. Returns them laid out. */
function drawBlocks(g: CanvasRenderingContext2D, blocks: readonly Block[], color: string, refused = false): LaidBlock[] {
  g.save();
  g.font = hand(HAND_SIZE);
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  const laid = blocks.map((b) => layoutBlock(b, (s) => g.measureText(s).width));
  const lines = laid.flatMap((b) => b.lines).filter((l) => l.text.trim());
  g.fillStyle = color;
  g.globalAlpha = 0.92;
  for (const l of lines) g.fillText(l.text, l.x, l.y);
  g.globalAlpha = 1;
  if (refused) for (const l of lines) squiggle(g, l.x, l.x + l.w, l.y + 14);
  g.restore();
  return laid;
}

/** Around everything on a visitor's page: their words and their drawing. Null for nothing. */
function pageBounds(g: CanvasRenderingContext2D, blocks: readonly Block[], ink: Ink): Box | null {
  g.save();
  g.font = hand(HAND_SIZE);
  const boxes = blocks.filter((b) => b.text.trim()).map((b) => layoutBlock(b, (s) => g.measureText(s).width).box);
  g.restore();
  const drawn = inkBounds(ink);
  if (drawn) boxes.push(drawn);
  if (!boxes.length) return null;
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  return { x: x0, y: y0, w: Math.max(...boxes.map((b) => b.x + b.w)) - x0, h: Math.max(...boxes.map((b) => b.y + b.h)) - y0 };
}

// ── A note in the journal ────────────────────────────────────────────────────

/** Where a scrap of paper goes in an entry's box: its middle, its size, its tilt, and how much what is on it is shrunk to fit. */
interface Scrap {
  cx: number;
  cy: number;
  w: number;
  h: number;
  angle: number;
  scale: number;
  bounds: Box;
}

const SCRAP_PAD = 26;
/** In a note's box, the first baseline of its words. */
const TOP = 58;
/** Kept clear under a scrap, in a note's box: its signature. */
const SCRAP_UNDER = 100;
/**
 * How a note's words and its drawing share its box, tried in turn until the
 * words all fit: [the smallest the words may be written, the least height
 * kept for the scrap]. 34 is the smallest a note's words are without a
 * drawing; a scrap 150 high shows a drawing about 100 high.
 */
const SHARES: [number, number][] = [
  [34, 150],
  [34, 110],
  [26, 150],
  [26, 110],
  [26, 70],
];

/** Fits what was on a visitor's page (around `bounds`) on a scrap inside `area`: as big as it was if there is room, smaller if not, never stretched. */
function placeScrap(bounds: Box, area: Box, r: () => number): Scrap {
  const scale = fitScale(bounds.w, bounds.h, area, SCRAP_PAD);
  // A dot still gets a piece of paper worth gluing in.
  const w = Math.min(area.w, Math.max(170, bounds.w * scale + SCRAP_PAD * 2));
  const h = Math.min(area.h, Math.max(110, bounds.h * scale + SCRAP_PAD * 2));
  // Left of the middle, and not in the same place on every page: a signature goes under it, to the right.
  const x = area.x + (area.w - w) * (0.1 + r() * 0.45);
  return { cx: x + w / 2, cy: area.y + h / 2, w, h, angle: (r() - 0.5) * 0.05, scale, bounds };
}

/**
 * What was on a visitor's page, glued in: a scrap of lighter paper, cut by hand and taped down, with
 * their words and pencil lines on it as they were on the page. `content` draws them in the page's own
 * pixels, given how much to thicken lines that are shown much smaller than they were drawn.
 */
function drawScrap(g: CanvasRenderingContext2D, s: Scrap, r: () => number, content: (thicken: number) => void) {
  g.save();
  g.translate(s.cx, s.cy);
  g.rotate(s.angle);
  g.shadowColor = 'rgba(60,40,20,0.24)';
  g.shadowBlur = 12;
  g.shadowOffsetY = 4;
  // A little paler than the page, not as white as a new slip: it has been in the journal a while.
  g.fillStyle = 'rgba(246,238,216,0.97)';
  // Edges cut with scissors, not a ruler.
  const edge = (x0: number, y0: number, x1: number, y1: number) => {
    for (let k = 1; k <= 5; k++) g.lineTo(x0 + ((x1 - x0) * k) / 5 + (k < 5 ? (r() - 0.5) * 4 : 0), y0 + ((y1 - y0) * k) / 5 + (k < 5 ? (r() - 0.5) * 4 : 0));
  };
  g.beginPath();
  g.moveTo(-s.w / 2, -s.h / 2);
  edge(-s.w / 2, -s.h / 2, s.w / 2, -s.h / 2);
  edge(s.w / 2, -s.h / 2, s.w / 2, s.h / 2);
  edge(s.w / 2, s.h / 2, -s.w / 2, s.h / 2);
  edge(-s.w / 2, s.h / 2, -s.w / 2, -s.h / 2);
  g.closePath();
  g.fill();
  g.shadowColor = 'transparent';
  g.strokeStyle = 'rgba(120,90,50,0.16)';
  g.lineWidth = 1.5;
  g.stroke();
  // What was on the page in the middle of it. Lines shown much smaller are kept from thinning away.
  g.save();
  g.translate((-s.bounds.w * s.scale) / 2, (-s.bounds.h * s.scale) / 2);
  g.scale(s.scale, s.scale);
  g.translate(-s.bounds.x, -s.bounds.y);
  content(Math.max(1, 0.62 / s.scale));
  g.restore();
  tape(g, -s.w / 2 + 26, -s.h / 2 + 8, 104, -0.62, r);
  g.restore();
}

/**
 * One entry in a box on the page. A note written on the page in the book is
 * what was on that page, on a scrap. One from before (a line typed into a
 * box, and maybe a drawing) has its words across the top, its drawing on a
 * scrap under them, and its signature, if it was signed.
 */
function drawEntry(g: CanvasRenderingContext2D, e: Entry, box: Box) {
  const r = rng(hash(e.id));
  const ink = INKS[hash(e.id) % INKS.length];
  const tilt = (r() - 0.5) * 0.03;
  g.save();
  g.translate(box.x + box.w / 2, box.y + box.h / 2);
  g.rotate(tilt);
  g.translate(-box.w / 2, -box.h / 2);

  const sig = signature(e);
  const placed = e.blocks?.length ? e.blocks : null;
  const drawn = e.ink?.length ? e.ink : null;
  // Room kept at the foot of the box for a signature, when there is one.
  const under = sig ? SCRAP_UNDER : SCRAP_PAD;
  let body: Inked = { lines: [], size: 48, lineH: 0 };
  if (e.message && !placed) {
    if (!drawn) body = fitText(g, e.message, box.w - 20, box.h - TOP - 58);
    else {
      // With a drawing, the words keep to the top and the drawing has what is left. Few words leave
      // it plenty; many are first given more of the box, then written smaller than a note's words
      // otherwise are, so that every word is there and the drawing is still big enough to make out.
      for (const [smallest, forDrawing] of SHARES) {
        body = fitText(g, e.message, box.w - 20, box.h - TOP - 18 - under - forDrawing, 62, smallest);
        if (!body.clipped) break;
      }
    }
  }
  g.fillStyle = ink;
  g.textBaseline = 'alphabetic';
  g.textAlign = 'left';
  g.globalAlpha = 0.92;
  g.font = hand(body.size);
  body.lines.forEach((line, i) => {
    const y = TOP + i * body.lineH;
    // Each word sits a hair off the line, like real writing.
    let x = 0;
    line.split(/(\s+)/).forEach((word, k) => {
      if (!word) return;
      if (word.trim()) g.fillText(word, x, y + ((hash(`${e.id}:${y}:${k}`) % 100) / 100 - 0.5) * 3.5);
      x += g.measureText(word).width;
    });
  });
  g.globalAlpha = 1;

  let sigY = TOP + body.lines.length * body.lineH + 18;
  const bounds = placed || drawn ? pageBounds(g, placed ?? [], drawn ?? []) : null;
  if (bounds) {
    // The scrap goes under the words (or at the top, when there are none), and its signature under it.
    const top = body.lines.length ? TOP + (body.lines.length - 1) * body.lineH + body.size * 0.3 + 18 : 10;
    const scrap = placeScrap(bounds, { x: 0, y: top, w: box.w, h: Math.max(70, box.h - top - under) }, r);
    drawScrap(g, scrap, r, (thicken) => {
      if (placed) drawBlocks(g, placed, ink);
      if (drawn) drawInk(g, drawn, thicken);
    });
    sigY = scrap.cy + scrap.h / 2 + 50;
  } else if (r() < 0.5 && !e.pending) {
    // A margin doodle for some entries.
    const d = DOODLES[Math.floor(r() * DOODLES.length)];
    d(g, 50, sigY - 8, 26, r, ink);
  }
  if (sig) {
    // (Words shrunk to make room for a drawing may be smaller than a signature should get.) A long name and
    // place are written smaller, so as not to run off the page, and squeezed if even that is not enough.
    const sigWidth = (size: number) => {
      g.font = hand(size, 700);
      return g.measureText(sig).width;
    };
    const signed = fitWidth(sigWidth, box.w, Math.min(48, bounds ? Math.max(34, body.size) : body.size), SIG_MIN);
    g.font = hand(signed.size, 700);
    g.fillStyle = ink;
    g.globalAlpha = 0.9;
    const w = g.measureText(sig).width * signed.squeeze;
    if (signed.squeeze < 1) g.fillText(sig, box.w - w, sigY, w);
    else g.fillText(sig, box.w - w, sigY);
    g.globalAlpha = 1;
  }
  g.restore();
}

function welcome(g: CanvasRenderingContext2D, r: () => number) {
  const ink = '#2b2420';
  // His page: no words, only drawings. A sun and a paper plane over the hills, the compass, a map taped in.
  sun(g, 760, 260, 54, r, ink);
  paperPlane(g, 470, 430, 120, r, ink);
  compassRose(g, 290, 1020, 105, r, ink);
  mountains(g, 520, 1180, 360, r, ink);
  mapScrap(g, 735, 950, 270, 200, 0.12, r);
  tape(g, 640, 860, 130, -0.5, r);
}

function yours(g: CanvasRenderingContext2D, draft?: Draft): PenPoint | null {
  // Blank paper, until the visitor puts something on it.
  return draft ? drawDraft(g, draft) : null;
}

/** The note being made on the visitor's page: their words and their pencil, and the caret while they type. Returns where the caret is (for the pencil). */
function drawDraft(g: CanvasRenderingContext2D, d: Draft): PenPoint | null {
  const laid = drawBlocks(g, d.blocks, INKS[0], d.refused);
  // What they have drawn, where they drew it.
  if (d.ink?.length) drawInk(g, d.ink);
  const block = d.active ? laid[d.active.index] : undefined;
  if (!d.active || !block) return null;
  g.save();
  g.font = hand(HAND_SIZE);
  const pen = caretPoint(block, d.active.caret, (s) => g.measureText(s).width);
  if (d.caret) {
    g.globalAlpha = 0.85;
    g.fillStyle = INKS[0];
    g.fillRect(pen.x + 2, pen.y - HAND_SIZE * 0.72, 3.5, HAND_SIZE * 0.9);
  }
  g.restore();
  return pen;
}

function entriesPage(g: CanvasRenderingContext2D, entries: Entry[], r: () => number) {
  ruled(g, 150, 66, 'right');
  const slot = (PAGE_H - 200) / PER_PAGE;
  entries.forEach((e, i) => {
    drawEntry(g, e, { x: MARGIN, y: 90 + i * slot, w: PAGE_W - MARGIN * 2, h: slot - 60 });
    if (i < entries.length - 1) {
      // A little divider squiggle.
      const y = 90 + (i + 1) * slot - 30;
      sketch(g, [[PAGE_W / 2 - 60, y], [PAGE_W / 2 - 20, y - 8], [PAGE_W / 2 + 20, y + 6], [PAGE_W / 2 + 60, y - 2]], r, 2, 'rgba(60,45,35,0.5)');
    }
  });
  if (hash(entries.map((e) => e.id).join()) % 3 === 0) tape(g, PAGE_W - 150, 70, 150, 0.35, r);
}

function end(g: CanvasRenderingContext2D, r: () => number) {
  const ink = '#2b2420';
  mapScrap(g, PAGE_W / 2, 520, 560, 420, -0.06, r);
  tape(g, PAGE_W / 2 - 250, 330, 140, -0.6, r);
  tape(g, PAGE_W / 2 + 260, 720, 140, -0.5, r);
  star(g, PAGE_W / 2 - 160, 930, 30, r, ink);
  paperPlane(g, 640, 1150, 110, r, ink);
}

function blank(g: CanvasRenderingContext2D, r: () => number) {
  // An old stamp, faded: two rings and a star.
  g.save();
  g.translate(PAGE_W / 2 + 120, 1020);
  g.rotate(-0.25);
  g.strokeStyle = 'rgba(168,67,47,0.35)';
  g.lineWidth = 5;
  g.beginPath();
  g.arc(0, 0, 120, 0, Math.PI * 2);
  g.stroke();
  g.lineWidth = 2;
  g.beginPath();
  g.arc(0, 0, 100, 0, Math.PI * 2);
  g.stroke();
  star(g, 0, 0, 52, r, 'rgba(168,67,47,0.35)');
  g.restore();
  mountains(g, 120, 520, 300, r, 'rgba(43,36,32,0.55)');
}

/** Draws page `page` onto `g` (PAGE_W × PAGE_H). Returns where the caret is, while the visitor types on it. */
export function drawPage(g: CanvasRenderingContext2D, page: Page, opts: DrawOptions): PenPoint | null {
  const seed = hash(`${page.kind}:${opts.number}`);
  const r = rng(seed);
  g.save();
  g.clearRect(0, 0, PAGE_W, PAGE_H);
  drawPaper(g, opts.side, seed);
  let pen: PenPoint | null = null;
  if (page.kind === 'welcome') welcome(g, r);
  else if (page.kind === 'yours') pen = yours(g, page.draft);
  else if (page.kind === 'entries') entriesPage(g, page.entries, r);
  else if (page.kind === 'end') end(g, r);
  else blank(g, r);
  g.restore();
  return pen;
}

/**
 * A stroke as it is being drawn: the page as it was when the pencil came down
 * (`base`, a copy of its canvas) with the stroke so far on top, in one line
 * each time, so its soft pencil grey does not build up where it would
 * otherwise overlap itself. `index` is which stroke of the drawing this will be.
 */
export function drawLiveStroke(g: CanvasRenderingContext2D, base: CanvasImageSource, pts: ArrayLike<number>, index: number) {
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.drawImage(base, 0, 0);
  pencilStroke(g, pts, index);
  g.restore();
}

/** A stable key for a page's look, so unchanged pages keep their texture. */
export function pageKey(page: Page, n: number): string {
  if (page.kind === 'entries') return `${n}:entries:${page.entries.map((e) => `${e.id}${e.pending ? 'p' : ''}`).join(',')}`;
  if (page.kind === 'yours') return `${n}:yours${page.draft ? `:d${page.draft.rev}` : ''}`;
  if (page.kind === 'end') return `${n}:end:${page.more}`;
  return `${n}:${page.kind}`;
}

// ── What a press on the visitor's own page is for ────────────────────────────

type Yours = Extract<Page, { kind: 'yours' }>;

/** May the visitor write or draw on this page? Only on their own. */
export function canWrite(page: Page | undefined): page is Yours {
  return page?.kind === 'yours';
}

/**
 * The strip down the outer edge of the visitor's page (page pixels) that still
 * turns it. Everywhere else on that page a tap writes and a drag draws, so the
 * page needs a place to be taken hold of: wide enough for a thumb on a phone.
 */
export const TURN_EDGE = 130;
/** One page at a time (a phone): the strip down the spine side that goes back to the page before. */
export const BACK_EDGE = 90;

export type Zone = 'draw' | 'next' | 'prev';

/**
 * What a press at (x, y) on the visitor's page (a right-hand page: the spine
 * is at x = 0) is for. `draw`: a tap writes there and a drag draws, anywhere
 * on the page. `next` / `prev`: the page is turned from here, as any other page
 * is from anywhere. While the visitor types nothing turns, so the edges are
 * for writing and drawing too.
 */
export function zoneAt(_page: Yours, x: number, _y: number, view: { single: boolean; typing: boolean }): Zone {
  if (view.typing) return 'draw';
  if (x >= PAGE_W - TURN_EDGE) return 'next';
  if (view.single && x <= BACK_EDGE) return 'prev';
  return 'draw';
}

/**
 * A finger's swipe across the visitor's page that is quick, long and level turns the page, as a swipe
 * does everywhere else in the book: it is not a line. Quick: over within `ms`. Long: at least `across`
 * of the page's width on the screen. Level: it strays up or down by no more than `slant` of how far it
 * went across, and does not wander (in all, it goes no more than `wander` times as far as across).
 * Anything slower, shorter or steeper is drawn, as before.
 */
export const FLICK = { ms: 300, across: 0.4, slant: 0.5, wander: 1.4 } as const;

/**
 * Was a finger's stroke on the visitor's page a swipe to turn it (FLICK)? `dx`, `dy`: from where it came
 * down to where it lifted; `travel`: how far it went in all; `page`: the page's width (all in screen
 * pixels); `ms`: how long it took.
 */
export function isFlick(s: { dx: number; dy: number; travel: number; ms: number; page: number }): boolean {
  const across = Math.abs(s.dx);
  return s.ms <= FLICK.ms && across >= s.page * FLICK.across && Math.abs(s.dy) <= across * FLICK.slant && s.travel <= across * FLICK.wander;
}

// ── For those who cannot see the pages ───────────────────────────────────────

/** What a note says, for those who cannot see it: its words, and that there is a drawing when there is one. */
export function spoken(e: Pick<Entry, 'message' | 'ink'>): string {
  if (!e.ink?.length) return e.message;
  return e.message ? `${e.message} (with a drawing)` : 'A drawing';
}

/** What a page says, for screen readers (and only to them: none of it is on the page). */
export function describePage(page: Page): string {
  if (page.kind === 'welcome') return 'My journal. Leave a note on the next page.';
  if (page.kind === 'yours') {
    const d = page.draft;
    const words = d ? blocksText(d.blocks.map((b) => ({ ...b, text: b.text.trim() })).filter((b) => b.text)) : '';
    // The note being made, if there is anything on it yet.
    if (d && (words || d.ink?.length)) return `Your page: ${spoken({ message: words, ink: d.ink })}${d.saved ? ', saved, waiting to be glued in' : ''}`;
    return 'Your page, blank. Tap anywhere on it to write there, or drag to draw. Enter writes too.';
  }
  if (page.kind === 'entries') return page.entries.map((e) => `${[spoken(e), signature(e)].filter(Boolean).join(' ')}, ${e.pending ? 'waiting to be glued in' : formatDate(e.date)}`).join('. ');
  if (page.kind === 'end') return 'The end, so far.';
  return 'A blank page.';
}
