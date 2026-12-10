/**
 * The bookshelf, opened in place. The photograph is not blurred: it pushes in
 * on the shelf's region (site.yaml → office.shelf.region) until the shelf fills
 * the window, then a sharp close-up of exactly that region fades in over it.
 * Over each book lies a link placed by its box: on hover or focus a halo on the
 * book and a small card with its front cover, title and author, pointing at
 * it; Goodreads in a new tab on a click. On touch the first tap shows the card
 * and the second opens the page.
 *
 * Whatever else in the close-up opens (the radio on the top shelf: site.yaml →
 * office.shelf.also) has its dot there too, and pressing it goes straight to it.
 *
 * The close-up (and its evening version) and the covers are only fetched when
 * the shelf is opened.
 */
import { track } from '../stats';
import type { Room, RoomContext } from './rooms';

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Room left around the shelf: under the Back button, and a little at the sides and below. */
export interface Margins {
  top: number;
  side: number;
  bottom: number;
}

/** A rectangle in percent of a picture. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * How to move the photograph so that `focus` (in percent of it) fills the
 * window as far as its shape and the margins allow, without ever uncovering
 * the window. `plate` is where the photograph lies in the window at rest.
 * Returns the scale, the shift (for a transform about the photograph's top
 * left corner) and where `region` (the part the close-up shows) lands.
 */
export function shelfZoom(plate: Rect, region: Box, focus: Box, win: { width: number; height: number }, margins: Margins): { scale: number; tx: number; ty: number; rect: Rect } {
  const fw = (focus.w / 100) * plate.width;
  const fh = (focus.h / 100) * plate.height;
  const roomW = Math.max(1, win.width - 2 * margins.side);
  const roomH = Math.max(1, win.height - margins.top - margins.bottom);
  // Never smaller than it lies: the photograph must go on covering the window.
  const scale = Math.max(1, Math.min(roomW / fw, roomH / fh));
  // The focus in the middle of the room left for it...
  const left = margins.side + (roomW - fw * scale) / 2;
  const top = margins.top + (roomH - fh * scale) / 2;
  // ...unless that would pull an edge of the photograph into the window.
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const tx = clamp(left - plate.left - (focus.x / 100) * plate.width * scale, win.width - plate.left - plate.width * scale, -plate.left);
  const ty = clamp(top - plate.top - (focus.y / 100) * plate.height * scale, win.height - plate.top - plate.height * scale, -plate.top);
  return {
    scale,
    tx,
    ty,
    rect: {
      left: plate.left + tx + (region.x / 100) * plate.width * scale,
      top: plate.top + ty + (region.y / 100) * plate.height * scale,
      width: (region.w / 100) * plate.width * scale,
      height: (region.h / 100) * plate.height * scale,
    },
  };
}

/** A box given in percent of `region` (itself in percent of the picture), in percent of the picture, with `pad` percent of itself added all round. */
export function inPicture(box: Box, region: Box, pad = 0): Box {
  const x = region.x + ((box.x - (box.w * pad) / 100) / 100) * region.w;
  const y = region.y + ((box.y - (box.h * pad) / 100) / 100) * region.h;
  const w = ((box.w * (1 + (2 * pad) / 100)) / 100) * region.w;
  const h = ((box.h * (1 + (2 * pad) / 100)) / 100) * region.h;
  // Kept inside the region: the close-up has nothing sharp to show beyond it.
  const x0 = Math.max(region.x, x);
  const y0 = Math.max(region.y, y);
  return { x: x0, y: y0, w: Math.min(region.x + region.w, x + w) - x0, h: Math.min(region.y + region.h, y + h) - y0 };
}

/** Where a book's card goes: over the book, or beside it when there is no room above. */
export interface CardPlace {
  side: 'above' | 'right' | 'left';
  /** The card's top left corner, in the window. */
  left: number;
  top: number;
  /** Where its pointer sits along the edge that faces the book (from the card's left or top). */
  arrow: number;
}

/**
 * Puts a book's card next to the book without letting it leave the window.
 * Above the book is best (no other book is hidden); if it does not fit there,
 * or would lie over `avoid` (the Back button), it goes to the book's right,
 * else its left, level with the book. `gap` is the room between the two (the
 * pointer lives in it) and `margin` what is kept free at the window's edges.
 */
export function placeCard(
  book: Rect,
  card: { width: number; height: number },
  win: { width: number; height: number },
  opts: { gap?: number; margin?: number; avoid?: Rect } = {},
): CardPlace {
  const gap = opts.gap ?? 12;
  const margin = opts.margin ?? 8;
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(lo, hi), Math.max(lo, v));
  const cx = book.left + book.width / 2;
  const cy = book.top + book.height / 2;
  // The pointer aims at the book's middle, but stays on the card's straight edge.
  const inset = (along: number, length: number) => clamp(along, Math.min(16, length / 2), length - Math.min(16, length / 2));
  const over = (left: number, top: number) => {
    const a = opts.avoid;
    return !!a && left < a.left + a.width + gap && left + card.width > a.left - gap && top < a.top + a.height + gap && top + card.height > a.top - gap;
  };

  const left = clamp(cx - card.width / 2, margin, win.width - margin - card.width);
  const top = book.top - gap - card.height;
  if (top >= margin && !over(left, top)) return { side: 'above', left, top, arrow: inset(cx - left, card.width) };

  const level = clamp(cy - card.height / 2, margin, win.height - margin - card.height);
  const arrow = inset(cy - level, card.height);
  const right = book.left + book.width + gap;
  const toLeft = book.left - gap - card.width;
  const fits = (x: number) => x >= margin && x + card.width <= win.width - margin && !over(x, level);
  if (fits(right)) return { side: 'right', left: right, top: level, arrow };
  if (fits(toLeft)) return { side: 'left', left: toLeft, top: level, arrow };
  // Nowhere fits (a tiny window): above, as far up as the window goes.
  return { side: 'above', left, top: Math.max(margin, top), arrow: inset(cx - left, card.width) };
}

const PUSH_MS = 1100;

export function shelfRoom(dialog: HTMLDialogElement): Room {
  const panel = dialog.querySelector<HTMLElement>('[data-room-panel="shelf"]')!;
  const view = panel.querySelector<HTMLElement>('[data-shelf-view]')!;
  const books = [...panel.querySelectorAll<HTMLAnchorElement>('[data-book]')];
  const region = JSON.parse(panel.dataset.region ?? '{}') as Box;
  /** The row of books within the close-up: what a narrow window frames, so each book is wide enough to tap. */
  const row = JSON.parse(panel.dataset.books ?? 'null') as Box | null;
  const cards = books.map((book) => book.querySelector<HTMLElement>('[data-book-card]'));
  const back = dialog.querySelector<HTMLElement>('[data-room-close]');
  // The same windows as the stacked layout in office.css, and ones too low for the whole shelf.
  const narrow = matchMedia('(max-aspect-ratio: 6/5), (max-width: 46rem), (max-height: 30rem)');
  let ctx: RoomContext | undefined;
  let landed: ReturnType<typeof setTimeout> | undefined;

  const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const place = () => {
    if (!ctx) return;
    const plate = ctx.root.querySelector<HTMLElement>('[data-plate]')!;
    // Where the photograph lies at rest: layout values, which a transform doesn't change.
    const at = { left: plate.offsetLeft, top: plate.offsetTop, width: plate.offsetWidth, height: plate.offsetHeight };
    const r = rem();
    const win = { width: innerWidth, height: innerHeight };
    const margins = { top: 4.25 * r, side: 0.75 * r, bottom: 3 * r };
    let focus = region;
    if (narrow.matches && row) {
      focus = inPicture(row, region, 4);
      // The row of books sits low enough for a book's card to stand above it, where the window is tall enough.
      const tallest = Math.max(0, ...cards.map((card) => card?.offsetHeight ?? 0));
      const rowHeight = ((win.width - 2 * margins.side) * focus.h * at.height) / (focus.w * at.width);
      if (tallest && margins.top + tallest + 0.75 * r + rowHeight + margins.bottom <= win.height) margins.top += tallest + 0.75 * r;
    }
    const zoom = shelfZoom(at, region, focus, win, margins);
    const s = ctx.root.style;
    s.setProperty('--tx', `${zoom.tx}px`);
    s.setProperty('--ty', `${zoom.ty}px`);
    s.setProperty('--ts', String(zoom.scale));
    Object.assign(view.style, { left: `${zoom.rect.left}px`, top: `${zoom.rect.top}px`, width: `${zoom.rect.width}px`, height: `${zoom.rect.height}px` });

    // Each book's card: beside its book, inside the window, clear of the Back button. All from
    // layout values (the dialog fills the window), so nothing moving on screen can throw them off.
    const avoid = back ? { left: back.offsetLeft, top: back.offsetTop, width: back.offsetWidth, height: back.offsetHeight } : undefined;
    books.forEach((book, i) => {
      const card = cards[i];
      if (!card) return;
      const spine = { left: zoom.rect.left + book.offsetLeft, top: zoom.rect.top + book.offsetTop, width: book.offsetWidth, height: book.offsetHeight };
      const spot = placeCard(spine, { width: card.offsetWidth, height: card.offsetHeight }, win, { gap: 0.75 * r, margin: 0.5 * r, avoid });
      card.dataset.side = spot.side;
      card.style.left = `${spot.left - spine.left}px`;
      card.style.top = `${spot.top - spine.top}px`;
      card.style.setProperty('--arrow', `${spot.arrow}px`);
    });
  };

  /** The covers, fetched the first time the shelf is opened. */
  const covers = () => {
    // Only the covers: the close-ups wait in data-src too, and `picture` fetches just the one for this light.
    for (const img of panel.querySelectorAll<HTMLImageElement>('[data-book-card] img[data-src]')) {
      img.src = img.dataset.src!;
      delete img.dataset.src;
    }
  };

  /** The close-up for the light the page is in, fetched now. */
  const picture = (evening: boolean): HTMLImageElement | undefined => {
    const wanted = evening && panel.querySelector('[data-shelf-plate="evening"]') ? 'evening' : 'day';
    let shown: HTMLImageElement | undefined;
    for (const pic of panel.querySelectorAll<HTMLElement>('[data-shelf-plate]')) {
      const on = pic.dataset.shelfPlate === wanted;
      pic.hidden = !on;
      if (!on) continue;
      for (const source of pic.querySelectorAll('source')) if (source.dataset.srcset) source.srcset = source.dataset.srcset;
      const img = pic.querySelector('img') ?? undefined;
      if (img && !img.getAttribute('src')) {
        if (img.dataset.srcset) img.srcset = img.dataset.srcset;
        if (img.dataset.src) img.src = img.dataset.src;
      }
      shown = img;
    }
    return shown;
  };

  // Touch: the first tap on a book shows its halo and card, the second opens it.
  let touch = false;
  panel.addEventListener('pointerdown', (e) => (touch = e.pointerType === 'touch'), true);
  const clearPicked = () => books.forEach((b) => b.classList.remove('is-picked'));
  for (const book of books) {
    book.addEventListener('click', (e) => {
      if (!touch || book.classList.contains('is-picked')) {
        if (!e.defaultPrevented) track('book', book.querySelector('.book-name b')?.textContent?.trim() ?? '');
        return;
      }
      e.preventDefault();
      clearPicked();
      book.classList.add('is-picked');
    });
  }
  // The radio on the top shelf (and whatever else opens from here): straight to it.
  for (const spot of panel.querySelectorAll<HTMLElement>('[data-shelf-go]')) {
    spot.addEventListener('click', () => {
      // A book's card is up (touch) and may lie over this: the tap puts the card away, as one anywhere else does.
      if (books.some((b) => b.classList.contains('is-picked'))) return;
      ctx?.go(spot.dataset.shelfGo!);
    });
  }
  panel.addEventListener('click', (e) => {
    if (!(e.target as Element).closest('[data-book]')) clearPicked();
  });

  return {
    async open(c: RoomContext) {
      ctx = c;
      clearPicked();
      delete panel.dataset.sharp;
      covers();
      const img = picture(c.root.dataset.time === 'evening');
      const decoded = img?.decode?.().catch(() => {}) ?? Promise.resolve();
      clearTimeout(landed);
      if (c.reducedMotion) {
        // No push-in: the desk gives way to the sharp shelf in one cross-fade (or at once, where the browser can't).
        await decoded;
        if (ctx !== c) return;
        const jump = () => {
          place();
          panel.dataset.sharp = '';
        };
        const doc = document as Document & { startViewTransition?: (update: () => void) => { finished: Promise<void> } };
        if (doc.startViewTransition) await doc.startViewTransition(jump).finished.catch(() => {});
        else jump();
        return;
      }
      // The stage's CSS animates the push-in from these numbers (no blur for this kind).
      place();
      // The close-up comes in once the push-in has landed and the picture can be drawn.
      await Promise.all([decoded, new Promise((r) => (landed = setTimeout(r, PUSH_MS)))]);
      if (ctx === c) panel.dataset.sharp = '';
    },
    close() {
      ctx = undefined;
      clearTimeout(landed);
      clearPicked();
      delete panel.dataset.sharp;
    },
    resize() {
      place();
    },
  };
}
