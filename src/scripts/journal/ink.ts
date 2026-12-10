/**
 * Pencil strokes on the visitor's page: tidying what a pointer drew before it
 * is kept (on the page, whole numbers, no more points than its shape needs),
 * measuring a drawing so it can be fitted somewhere smaller, and turning one
 * into an SVG for the places that have no canvas (the flat page, the owner's
 * queue). No three.js and no canvas, so all of it is unit tested.
 */
import { INK, inkPoints, type Ink, type Stroke } from '../../lib/journal/shape';

export { INK, inkPoints, type Ink, type Stroke };

/** How far (page pixels) a kept line may stray from the one that was drawn: under a screen pixel on any screen. */
export const TOLERANCE = 1.25;

/**
 * Ramer–Douglas–Peucker on flat points [x0, y0, x1, y1, …]: keeps the ends and
 * every point that is more than `tolerance` from the line through its kept
 * neighbours. Distances are to the segment, so a loop that ends where it began
 * keeps its shape. Iterative: a long stroke must not run out of stack.
 */
export function simplify(pts: ArrayLike<number>, tolerance: number): number[] {
  const n = pts.length >> 1;
  if (n <= 2) return Array.from(pts).slice(0, n * 2);
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [0, n - 1];
  const limit = tolerance * tolerance;
  while (stack.length) {
    const b = stack.pop()!;
    const a = stack.pop()!;
    const ax = pts[a * 2];
    const ay = pts[a * 2 + 1];
    const dx = pts[b * 2] - ax;
    const dy = pts[b * 2 + 1] - ay;
    const len = dx * dx + dy * dy;
    let worst = 0;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i * 2] - ax;
      const py = pts[i * 2 + 1] - ay;
      const t = len ? Math.max(0, Math.min(1, (px * dx + py * dy) / len)) : 0;
      const ex = px - t * dx;
      const ey = py - t * dy;
      const d = ex * ex + ey * ey;
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > limit) {
      keep[at] = 1;
      stack.push(a, at, at, b);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i * 2], pts[i * 2 + 1]);
  return out;
}

/**
 * A stroke as it is kept and sent: every point on the page, simplified, in
 * whole pixels, no point twice in a row. A stroke that never left its first
 * pixel is one point: a dot. Nothing drawn is [].
 */
export function tidyStroke(raw: ArrayLike<number>, tolerance = TOLERANCE): Stroke {
  const n = raw.length >> 1;
  const on: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = raw[i * 2];
    const y = raw[i * 2 + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    on.push(Math.max(0, Math.min(INK.w, x)), Math.max(0, Math.min(INK.h, y)));
  }
  const kept = simplify(on, tolerance);
  const out: Stroke = [];
  for (let i = 0; i < kept.length; i += 2) {
    const x = Math.round(kept[i]);
    const y = Math.round(kept[i + 1]);
    if (out.length && out[out.length - 2] === x && out[out.length - 1] === y) continue;
    out.push(x, y);
  }
  return out;
}

/** Is there room in a drawing for one more stroke of `points` points? */
export function hasRoom(ink: Ink, points = 1): boolean {
  return ink.length < INK.strokes && inkPoints(ink) + points <= INK.points;
}

/**
 * A stroke made to fit what is left of a drawing's points: simplified more and
 * more roughly until it does. Null when there is no room for it at all.
 */
export function fitStroke(ink: Ink, raw: ArrayLike<number>): Stroke | null {
  if (ink.length >= INK.strokes) return null;
  const left = INK.points - inkPoints(ink);
  for (let tolerance = TOLERANCE; tolerance <= 24; tolerance *= 2) {
    const stroke = tidyStroke(raw, tolerance);
    if (!stroke.length) return null;
    if (stroke.length / 2 <= left) return stroke;
  }
  return null;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The smallest box around every point of a drawing. Null for no drawing. */
export function inkBounds(ink: Ink): Box | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const stroke of ink) {
    for (let i = 0; i + 1 < stroke.length; i += 2) {
      x0 = Math.min(x0, stroke[i]);
      x1 = Math.max(x1, stroke[i]);
      y0 = Math.min(y0, stroke[i + 1]);
      y1 = Math.max(y1, stroke[i + 1]);
    }
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * The scale at which a drawing of size `w` × `h` fits in `box` with `pad`
 * around it, keeping its proportions and never made bigger than it was drawn.
 */
export function fitScale(w: number, h: number, box: { w: number; h: number }, pad = 0): number {
  const sx = (box.w - 2 * pad) / Math.max(1, w);
  const sy = (box.h - 2 * pad) / Math.max(1, h);
  return Math.max(0.01, Math.min(1, sx, sy));
}

/** The pencil's width in an SVG, and the radius of the little ring a dot is drawn as: stroked that wide, the ring is a full round dot, a little fuller than a line, as on the page. */
const SVG_PENCIL = 4.6;
const SVG_DOT = 1.6;

/** A stroke as SVG path data (to be stroked, not filled). A dot is a ring too small to have a hole. */
export function strokePath(stroke: Stroke): string {
  if (stroke.length < 2) return '';
  if (stroke.length === 2) return `M${stroke[0] - SVG_DOT} ${stroke[1]}a${SVG_DOT} ${SVG_DOT} 0 1 0 ${SVG_DOT * 2} 0a${SVG_DOT} ${SVG_DOT} 0 1 0 ${-SVG_DOT * 2} 0`;
  let d = `M${stroke[0]} ${stroke[1]}`;
  for (let i = 2; i + 1 < stroke.length; i += 2) d += `L${stroke[i]} ${stroke[i + 1]}`;
  return d;
}

const SVG = 'http://www.w3.org/2000/svg';

/**
 * A drawing as an SVG picture, cropped to what was drawn, in pencil grey. For
 * pages with no canvas; built with the DOM (no markup strings, no styles the
 * site's security policy would mind).
 */
export function inkSvg(ink: Ink, doc: Document = document): SVGSVGElement {
  const svg = doc.createElementNS(SVG, 'svg');
  const b = inkBounds(ink) ?? { x: 0, y: 0, w: 0, h: 0 };
  const pad = 14;
  const w = b.w + pad * 2;
  const h = b.h + pad * 2;
  svg.setAttribute('viewBox', `${b.x - pad} ${b.y - pad} ${w} ${h}`);
  // Where CSS gives it a box of another shape, it keeps to the left of it, like the words above.
  svg.setAttribute('preserveAspectRatio', 'xMinYMid meet');
  // Half the size it was drawn at on the 1000-pixel page, which is about its size on a screen; CSS may shrink it further.
  svg.setAttribute('width', String(Math.round(w / 2)));
  svg.setAttribute('height', String(Math.round(h / 2)));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'A drawing');
  const path = doc.createElementNS(SVG, 'path');
  path.setAttribute('d', ink.map(strokePath).join(''));
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', '#46403a');
  path.setAttribute('stroke-opacity', '0.85');
  path.setAttribute('stroke-width', String(SVG_PENCIL));
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}
