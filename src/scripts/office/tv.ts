/**
 * The TV, opened in place. Nothing is drawn: the photograph moves in on the
 * real set (site.yaml → office.tv.region) until it fills the window, a sharp
 * close-up of exactly that part fades in over it, and the trailers play on the
 * set's own screen: one frame from YouTube (youtube-nocookie.com), laid on the
 * four corners of the glass. The set stands at an angle, so the frame is
 * transformed to fit them.
 *
 * Its two dials are the controls: the upper one goes on to the next channel,
 * the lower one back, as do the arrow keys. A change of channel swaps the frame
 * behind a short burst of static and shows the channel's number for a moment.
 *
 * Nothing comes from YouTube until the TV is opened; closing removes the frame.
 *
 * A trailer YouTube won't play here (taken down, or not shown in the visitor's country) is passed
 * over: the player says so (`playerError`), and the set goes on to the next channel, with its burst of
 * static, as if the dial had been turned again. It is counted (src/scripts/stats.ts), by name, so it
 * can be swapped for another.
 */
import { track } from '../stats';
import type { Room, RoomContext } from './rooms';
import { shelfZoom, type Box, type Rect } from './shelf';

const STATIC_MS = 420;
/** How long the photograph takes to move in (the transition in office.css). */
const PUSH_MS = 1100;
/** How long the channel's number stays on the screen. */
const NUMBER_MS = 1800;

export const PLAYER_ORIGIN = 'https://www.youtube-nocookie.com';

/**
 * The player's address for a video. `autoplay` only after the visitor pressed something. With
 * `origin` (this page's), the player talks back by message: how it is doing, and whether it can play.
 */
export function embedUrl(id: string, autoplay: boolean, origin?: string): string {
  const params = new URLSearchParams({ rel: '0', playsinline: '1' });
  if (autoplay) params.set('autoplay', '1');
  if (origin) {
    params.set('enablejsapi', '1');
    params.set('origin', origin);
  }
  return `${PLAYER_ORIGIN}/embed/${encodeURIComponent(id)}?${params}`;
}

/**
 * What the player's message says, as far as the TV cares: 'ready' (it is listening), an error code
 * (the video can't play here: 100 gone, 101 or 150 not allowed here, 2 or 5 broken), or null.
 */
export function playerMessage(data: unknown): 'ready' | number | null {
  let m: unknown = data;
  if (typeof data === 'string') {
    try {
      m = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!m || typeof m !== 'object') return null;
  const { event, info } = m as { event?: unknown; info?: unknown };
  if (event === 'onError') return typeof info === 'number' ? info : Number(info) || 0;
  if (event === 'onReady' || event === 'initialDelivery' || event === 'infoDelivery') return 'ready';
  return null;
}

/** The channel `delta` away from `index`, wrapping round the dial. */
export function stepChannel(index: number, count: number, delta: number): number {
  if (count <= 0) return -1;
  return (((index + delta) % count) + count) % count;
}

export type Point = [number, number];

/**
 * The CSS `matrix3d` that lays a box of `width` by `height` (its top left
 * corner at the origin, transformed about that corner) on four points: its top
 * left, top right, bottom right and bottom left corners, in that order. A
 * screen seen at an angle is such a shape. Returns the sixteen numbers in the
 * order `matrix3d()` takes them, or null when the points do not make a shape a
 * flat box can be laid on (three in a line, or folded over).
 */
export function quadMatrix(width: number, height: number, quad: readonly [Point, Point, Point, Point]): number[] | null {
  if (!(width > 0) || !(height > 0)) return null;
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad;
  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const dy3 = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < 1e-9) return null;
  // The unit square onto the points: X = (a u + b v + c) / (g u + h v + 1), and Y likewise.
  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const h = (dx1 * dy3 - dx3 * dy1) / det;
  // A corner behind the viewer: not something a screen does.
  if (g + 1 <= 0 || h + 1 <= 0 || g + h + 1 <= 0) return null;
  const a = x1 - x0 + g * x1;
  const b = x3 - x0 + h * x3;
  const d = y1 - y0 + g * y1;
  const e = y3 - y0 + h * y3;
  // Column by column, with u = x / width and v = y / height.
  return [a / width, d / width, 0, g / width, b / height, e / height, 0, h / height, 0, 0, 1, 0, x0, y0, 0, 1];
}

/** Where a point of the box ends up under `quadMatrix`'s matrix (for tests, and for placing things on the screen). */
export function throughMatrix(m: readonly number[], x: number, y: number): Point {
  const w = m[3]! * x + m[7]! * y + m[15]!;
  return [(m[0]! * x + m[4]! * y + m[12]!) / w, (m[1]! * x + m[5]! * y + m[13]!) / w];
}

/** The size to give the box that is laid on the glass: the glass's own, as near as a rectangle gets. */
export function quadSize(quad: readonly [Point, Point, Point, Point]): { width: number; height: number } {
  const len = (p: Point, q: Point) => Math.hypot(q[0] - p[0], q[1] - p[1]);
  return { width: (len(quad[0], quad[1]) + len(quad[3], quad[2])) / 2, height: (len(quad[0], quad[3]) + len(quad[1], quad[2])) / 2 };
}

interface Channel {
  youtube: string;
  title: string;
}

export function tvRoom(dialog: HTMLDialogElement): Room {
  const panel = dialog.querySelector<HTMLElement>('[data-room-panel="tv"]')!;
  const view = panel.querySelector<HTMLElement>('[data-tv-view]')!;
  const screen = panel.querySelector<HTMLElement>('[data-tv-screen]')!;
  const holder = panel.querySelector<HTMLElement>('[data-tv-frame]')!;
  const number = panel.querySelector<HTMLElement>('[data-tv-number]');
  const live = panel.querySelector<HTMLElement>('[data-tv-live]');
  const channels: Channel[] = [...panel.querySelectorAll<HTMLElement>('[data-tv-channel]')].map((el) => ({ youtube: el.dataset.youtube ?? '', title: el.dataset.title ?? '' }));
  const region = JSON.parse(panel.dataset.region ?? '{}') as Box;
  /** In percent of the close-up: the whole set, and its screen with the knobs. */
  const set = JSON.parse(panel.dataset.set ?? 'null') as Box | null;
  const tube = JSON.parse(panel.dataset.tube ?? 'null') as Box | null;
  const glass = JSON.parse(panel.dataset.screen ?? '[]') as Point[];
  // The same windows as the stacked layout in office.css, and ones too low for the whole set.
  const narrow = matchMedia('(max-aspect-ratio: 6/5), (max-width: 46rem), (max-height: 30rem)');

  let index = 0;
  /** Which way the dial was last turned: a trailer that can't play is passed over in that direction. */
  let heading = 1;
  /** Trailers YouTube won't play for this visitor (passed over from now on). */
  const unplayable = new Set<number>();
  /** Asking the player to talk back: until it does, now and then. */
  let hello: ReturnType<typeof setInterval> | undefined;
  let ctx: RoomContext | undefined;
  let landed: ReturnType<typeof setTimeout> | undefined;
  let staticTimer: ReturnType<typeof setTimeout> | undefined;
  let numberTimer: ReturnType<typeof setTimeout> | undefined;

  const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  /** A box given in percent of the close-up, in percent of the photograph. */
  const inPicture = (box: Box): Box => ({ x: region.x + (box.x / 100) * region.w, y: region.y + (box.y / 100) * region.h, w: (box.w / 100) * region.w, h: (box.h / 100) * region.h });

  const place = () => {
    if (!ctx) return;
    const plate = ctx.root.querySelector<HTMLElement>('[data-plate]')!;
    // Where the photograph lies at rest: layout values, which a transform doesn't change.
    const at: Rect = { left: plate.offsetLeft, top: plate.offsetTop, width: plate.offsetWidth, height: plate.offsetHeight };
    const r = rem();
    const upright = narrow.matches;
    const margins = upright ? { top: 4 * r, side: 0.5 * r, bottom: 1.5 * r } : { top: 4.25 * r, side: 0.75 * r, bottom: 2 * r };
    const focus = inPicture((upright ? tube : set) ?? { x: 0, y: 0, w: 100, h: 100 });
    const zoom = shelfZoom(at, region, focus, { width: innerWidth, height: innerHeight }, margins);
    const s = ctx.root.style;
    s.setProperty('--tx', `${zoom.tx}px`);
    s.setProperty('--ty', `${zoom.ty}px`);
    s.setProperty('--ts', String(zoom.scale));
    Object.assign(view.style, { left: `${zoom.rect.left}px`, top: `${zoom.rect.top}px`, width: `${zoom.rect.width}px`, height: `${zoom.rect.height}px` });

    // The frame, laid on the glass: a box of the glass's size, bent onto its four corners.
    if (glass.length === 4) {
      const quad = glass.map(([x, y]) => [(x / 100) * zoom.rect.width, (y / 100) * zoom.rect.height]) as [Point, Point, Point, Point];
      const size = quadSize(quad);
      const matrix = quadMatrix(size.width, size.height, quad);
      screen.style.width = `${size.width}px`;
      screen.style.height = `${size.height}px`;
      screen.style.transform = matrix ? `matrix3d(${matrix.map((v) => +v.toFixed(8)).join(',')})` : `translate(${quad[0][0]}px, ${quad[0][1]}px)`;
    }
  };

  /** The close-up for the light the page is in, fetched now. */
  const picture = (evening: boolean): HTMLImageElement | undefined => {
    const wanted = evening && panel.querySelector('[data-tv-plate="evening"]') ? 'evening' : 'day';
    let shown: HTMLImageElement | undefined;
    for (const pic of panel.querySelectorAll<HTMLElement>('[data-tv-plate]')) {
      const on = pic.dataset.tvPlate === wanted;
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

  const show = (i: number, opts: { autoplay: boolean; announce: boolean; burst: boolean }) => {
    const channel = channels[i];
    if (!channel || !ctx) return;
    index = i;
    const label = String(i + 1).padStart(2, '0');
    panel.dataset.channel = label;
    if (number) number.textContent = label;
    if (live && opts.announce) live.textContent = `Channel ${i + 1}: ${channel.title}`;

    // A new frame each time: changing an existing frame's page would add to the Back button's history.
    const frame = document.createElement('iframe');
    frame.className = 'tv-video';
    frame.title = `${channel.title}: trailer (YouTube)`;
    frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    frame.allowFullscreen = true;
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    frame.src = embedUrl(channel.youtube, opts.autoplay, location.origin);
    frame.dataset.channel = String(i);
    frame.dataset.autoplay = opts.autoplay ? '1' : '';
    holder.replaceChildren(frame);
    // The player only says how it is doing once asked (YouTube's embed messages).
    clearInterval(hello);
    frame.addEventListener('load', () => {
      let tries = 0;
      const ask = () => {
        if (!frame.isConnected || ++tries > 12) return clearInterval(hello);
        const say = (m: object) => frame.contentWindow?.postMessage(JSON.stringify({ ...m, id: i, channel: 'widget' }), PLAYER_ORIGIN);
        say({ event: 'listening' });
        // Errors are only sent to a page that asked for them.
        say({ event: 'command', func: 'addEventListener', args: ['onError'] });
      };
      clearInterval(hello);
      ask();
      hello = setInterval(ask, 400);
    });
    panel.dataset.on = '';

    clearTimeout(staticTimer);
    clearTimeout(numberTimer);
    if (opts.burst && !ctx.reducedMotion) {
      panel.dataset.static = '';
      staticTimer = setTimeout(() => delete panel.dataset.static, STATIC_MS);
    } else {
      delete panel.dataset.static;
    }
    // The number shows while the channel settles, as on a set of that age.
    panel.dataset.number = '';
    numberTimer = setTimeout(() => delete panel.dataset.number, NUMBER_MS);
  };

  /** The next channel `delta` away that can play here; -1 when none can. */
  const playable = (from: number, delta: number) => {
    for (let i = stepChannel(from, channels.length, delta), n = 0; n < channels.length; i = stepChannel(i, channels.length, delta), n++) if (!unplayable.has(i)) return i;
    return -1;
  };

  const tune = (delta: number) => {
    if (!ctx || !('on' in panel.dataset)) return;
    heading = delta;
    const next = playable(index, delta);
    if (next < 0) return;
    // Pressed by the visitor, so the trailer may start by itself (unless they prefer stillness).
    show(next, { autoplay: !ctx.reducedMotion, announce: true, burst: true });
  };

  // What the player says: once it is listening, stop asking; a trailer it can't play is passed over.
  addEventListener('message', (e) => {
    const frame = holder.querySelector<HTMLIFrameElement>('iframe');
    if (!ctx || e.origin !== PLAYER_ORIGIN || !frame || e.source !== frame.contentWindow) return;
    const said = playerMessage(e.data);
    if (said === null) return;
    clearInterval(hello);
    if (said === 'ready') return;
    const i = Number(frame.dataset.channel);
    if (unplayable.has(i)) return;
    unplayable.add(i);
    track('unavailable', channels[i]?.title);
    const next = playable(i, heading);
    if (next >= 0) show(next, { autoplay: frame.dataset.autoplay === '1', announce: true, burst: true });
  });
  panel.querySelector('[data-tv-prev]')?.addEventListener('click', () => tune(-1));
  panel.querySelector('[data-tv-next]')?.addEventListener('click', () => tune(1));
  // The arrow keys turn the dial too (not from inside the trailer's own frame: those keys are YouTube's).
  dialog.addEventListener('keydown', (e) => {
    if (!ctx || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    tune(delta);
  });

  return {
    async open(c: RoomContext) {
      ctx = c;
      delete panel.dataset.sharp;
      delete panel.dataset.on;
      const img = picture(c.root.dataset.time === 'evening');
      const decoded = img?.decode?.().catch(() => {}) ?? Promise.resolve();
      clearTimeout(landed);
      // It comes on at the channel it was left on, with a flicker, and plays if the visitor pressed the TV.
      const switchOn = () => show(index, { autoplay: c.gesture && !c.reducedMotion, announce: false, burst: true });
      if (c.reducedMotion) {
        // No push-in: the desk gives way to the set in one cross-fade (or at once, where the browser can't).
        await decoded;
        if (ctx !== c) return;
        const jump = () => {
          place();
          panel.dataset.sharp = '';
          switchOn();
        };
        const doc = document as Document & { startViewTransition?: (update: () => void) => { finished: Promise<void> } };
        if (doc.startViewTransition) await doc.startViewTransition(jump).finished.catch(() => {});
        else jump();
        return;
      }
      // The stage's CSS animates the push-in from these numbers.
      place();
      // The set comes on as the camera arrives; the close-up sharpens it once it can be drawn.
      await new Promise((r) => (landed = setTimeout(r, PUSH_MS)));
      if (ctx !== c) return;
      switchOn();
      await decoded;
      if (ctx === c) panel.dataset.sharp = '';
    },
    close() {
      ctx = undefined;
      clearInterval(hello);
      clearTimeout(landed);
      clearTimeout(staticTimer);
      clearTimeout(numberTimer);
      delete panel.dataset.static;
      delete panel.dataset.number;
      delete panel.dataset.sharp;
      delete panel.dataset.on;
      holder.replaceChildren();
    },
    resize() {
      place();
    },
  };
}
