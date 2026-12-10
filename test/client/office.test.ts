/** The office's small rules: when it is evening, and the order of the props' hint. */
import { describe, expect, it } from 'vitest';
import { digits, handAngles, timeIn } from '../../src/scripts/office/clock';
import { hintOrder } from '../../src/scripts/office/hints';
import { EVENING_FROM, EVENING_UNTIL, isEvening } from '../../src/scripts/office/time';

/** A moment on the visitor's own clock (months from 0). */
const at = (hour: number, minute = 0, second = 0) => new Date(2026, 10, 11, hour, minute, second);

describe('the evening photograph', () => {
  it('shows from 19:00 to 06:00, the visitor\'s time', () => {
    expect([EVENING_FROM, EVENING_UNTIL]).toEqual([19, 6]);
    expect(isEvening(at(18, 59, 59))).toBe(false);
    expect(isEvening(at(19, 0, 0))).toBe(true);
    expect(isEvening(at(23, 30))).toBe(true);
    expect(isEvening(at(0, 0))).toBe(true);
    expect(isEvening(at(5, 59, 59))).toBe(true);
    expect(isEvening(at(6, 0, 0))).toBe(false);
    expect(isEvening(at(12))).toBe(false);
  });

  it('is evening for exactly eleven of the day\'s hours', () => {
    const hours = Array.from({ length: 24 }, (_, h) => h).filter((h) => isEvening(at(h, 30)));
    expect(hours).toEqual([0, 1, 2, 3, 4, 5, 19, 20, 21, 22, 23]);
  });

  it('goes by the clock on the wall, not UTC', () => {
    // The same instant read in two places: 18:30 is day, 19:30 is evening.
    const day = new Date(2026, 10, 11, 18, 30);
    expect(isEvening(day)).toBe(false);
    expect(isEvening(new Date(day.getTime() + 3_600_000))).toBe(true);
  });

});

describe('the hint that the props can be pressed', () => {
  it('visits every prop once a round, from the far end of the desk', () => {
    expect(hintOrder(4)).toEqual([3, 2, 1, 0]);
    expect(hintOrder(1)).toEqual([0]);
    expect(hintOrder(0)).toEqual([]);
  });

  it('points at the dot on him first: it is how to ask', () => {
    expect(hintOrder(7, 0)).toEqual([0, 6, 5, 4, 3, 2, 1]);
    expect(hintOrder(4, 2)).toEqual([2, 3, 1, 0]);
    // No such prop (or it is out of the window): the usual order.
    expect(hintOrder(4, -1)).toEqual([3, 2, 1, 0]);
    expect(hintOrder(4, 9)).toEqual([3, 2, 1, 0]);
  });
});

describe('the clock on the wall', () => {
  it('shows the time in London, whatever the visitor\'s own clock says', () => {
    // Winter: London is on UTC. Summer: an hour ahead.
    expect(timeIn('Europe/London', new Date('2026-11-13T14:05:09Z'))).toEqual({ hours: 14, minutes: 5, seconds: 9 });
    expect(timeIn('Europe/London', new Date('2026-07-01T14:05:09Z'))).toEqual({ hours: 15, minutes: 5, seconds: 9 });
    // Midnight is 0, not 24, and the day rolls over there, not in UTC.
    expect(timeIn('Europe/London', new Date('2026-07-01T23:00:00Z'))).toEqual({ hours: 0, minutes: 0, seconds: 0 });
    expect(timeIn('Asia/Karachi', new Date('2026-11-13T14:05:09Z'))).toEqual({ hours: 19, minutes: 5, seconds: 9 });
    expect(digits({ hours: 9, minutes: 5, seconds: 59 })).toBe('09:05');
    expect(digits({ hours: 0, minutes: 0, seconds: 0 })).toBe('00:00');
  });

  it('turns its hands like a clock: the hour hand creeps between the hours', () => {
    expect(handAngles({ hours: 3, minutes: 0, seconds: 0 })).toEqual({ hour: 90, minute: 0, second: 0 });
    expect(handAngles({ hours: 15, minutes: 0, seconds: 0 }).hour).toBe(90);
    const tenPast = handAngles({ hours: 10, minutes: 10, seconds: 30 });
    expect(tenPast.hour).toBeCloseTo(305.25, 6);
    expect([tenPast.minute, tenPast.second]).toEqual([63, 180]);
    expect(handAngles({ hours: 0, minutes: 0, seconds: 0 })).toEqual({ hour: 0, minute: 0, second: 0 });
    expect(handAngles({ hours: 23, minutes: 59, seconds: 59 }).hour).toBeCloseTo(359.99, 1);
  });
});

describe('opening a prop in place', () => {
  it('reads which prop the address names', async () => {
    const { roomFromHash, withoutHash } = await import('../../src/scripts/office/rooms');
    const ids = ['radio', 'books', 'tv', 'loops'];
    expect(roomFromHash('#loops', ids)).toBe('loops');
    expect(roomFromHash('#tv', ids)).toBe('tv');
    expect(roomFromHash('', ids)).toBeNull();
    expect(roomFromHash('#', ids)).toBeNull();
    // Not everything with a # is ours: only the props in the list open, and "talk" is the stage itself.
    expect(roomFromHash('#keyboard', ids)).toBeNull();
    expect(roomFromHash('#talk', ids)).toBeNull();
    expect(roomFromHash('#Loops', ids)).toBeNull();
    expect(roomFromHash('#%E0%A4%A', ids)).toBeNull();
    expect(withoutHash({ pathname: '/', search: '' })).toBe('/');
    expect(withoutHash({ pathname: '/', search: '?x=1' })).toBe('/?x=1');
  });

  it('keeps About apart from the props: #about is its, and no prop opens for it', async () => {
    const { ABOUT_HASH, wantsAbout } = await import('../../src/scripts/office/about');
    const { roomFromHash } = await import('../../src/scripts/office/rooms');
    expect(ABOUT_HASH).toBe('#about');
    expect(wantsAbout('#about')).toBe(true);
    expect(wantsAbout('')).toBe(false);
    expect(wantsAbout('#About')).toBe(false);
    expect(wantsAbout('#about-now')).toBe(false);
    expect(wantsAbout('#radio')).toBe(false);
    expect(roomFromHash('#about', ['radio', 'books', 'tv', 'loops', 'journal'])).toBeNull();
  });

  it('lays the trailer on the glass of a set that stands at an angle', async () => {
    const { quadMatrix, quadSize, throughMatrix } = await import('../../src/scripts/office/tv');
    type Quad = Parameters<typeof quadMatrix>[2];
    const near = (p: readonly number[], q: readonly number[]) => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!);
    // The TV's own glass, in pixels of a close-up drawn 2046 by 1479 (a laptop's): each corner of the box lands on its corner.
    const glass: Quad = [
      [632.2, 556.1],
      [1160.1, 585.7],
      [1153.9, 1022.7],
      [632.2, 983.5],
    ];
    const size = quadSize(glass);
    expect(size.width).toBeCloseTo(526, 0);
    expect(size.height).toBeCloseTo(432, 0);
    const m = quadMatrix(size.width, size.height, glass)!;
    expect(m).toHaveLength(16);
    expect(near(throughMatrix(m, 0, 0), glass[0])).toBeLessThan(1e-6);
    expect(near(throughMatrix(m, size.width, 0), glass[1])).toBeLessThan(1e-6);
    expect(near(throughMatrix(m, size.width, size.height), glass[2])).toBeLessThan(1e-6);
    expect(near(throughMatrix(m, 0, size.height), glass[3])).toBeLessThan(1e-6);
    // Straight lines stay straight: the middle of the box lies where the glass's diagonals cross.
    const [mx, my] = throughMatrix(m, size.width / 2, size.height / 2);
    const cross = (() => {
      const [a, b, c, d] = glass;
      const t = ((d[0] - a[0]) * (b[1] - d[1]) - (d[1] - a[1]) * (b[0] - d[0])) / ((c[0] - a[0]) * (b[1] - d[1]) - (c[1] - a[1]) * (b[0] - d[0]));
      return [a[0] + t * (c[0] - a[0]), a[1] + t * (c[1] - a[1])];
    })();
    expect(near([mx, my], cross)).toBeLessThan(1e-6);
    // It is a matrix3d for a flat box: nothing moves in depth.
    expect([m[2], m[6], m[8], m[9], m[11], m[14]]).toEqual([0, 0, 0, 0, 0, 0]);
    expect([m[10], m[15]]).toEqual([1, 1]);

    // A screen seen head-on is a plain move and stretch.
    const flat = quadMatrix(100, 50, [[10, 20], [210, 20], [210, 120], [10, 120]])!;
    expect(flat.map((v) => +v.toFixed(9))).toEqual([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 10, 20, 0, 1]);
    // A leaning one (a parallelogram) has no vanishing point either.
    const lean = quadMatrix(100, 100, [[0, 0], [100, 10], [120, 110], [20, 100]])!;
    expect([+lean[3]!.toFixed(9), +lean[7]!.toFixed(9)]).toEqual([0, 0]);
    expect(near(throughMatrix(lean, 100, 100), [120, 110])).toBeLessThan(1e-6);

    // Not a shape a flat box can be laid on: three corners in a line, or no size.
    expect(quadMatrix(100, 100, [[0, 0], [50, 0], [100, 0], [0, 100]])).toBeNull();
    expect(quadMatrix(0, 100, glass)).toBeNull();
    // Folded over (a bow tie): a corner would lie behind the viewer.
    expect(quadMatrix(100, 100, [[0, 0], [100, 0], [0, 100], [100, 100]])).toBeNull();
  });

  it('builds the trailer\'s address, and only starts it by itself after a press', async () => {
    const { embedUrl, stepChannel } = await import('../../src/scripts/office/tv');
    const { playerMessage } = await import('../../src/scripts/office/tv');
    // What the player says: an error's code (a trailer that can't play here), that it is there, or nothing of interest.
    expect(playerMessage('{"event":"onError","info":150,"id":1,"channel":"widget"}')).toBe(150);
    expect(playerMessage({ event: 'onError', info: 100 })).toBe(100);
    expect(playerMessage('{"event":"initialDelivery","info":{}}')).toBe('ready');
    expect(playerMessage('{"event":"onStateChange","info":1}')).toBeNull();
    expect(playerMessage('not json')).toBeNull();
    expect(embedUrl('fVQUcaO4AvE', false)).toBe('https://www.youtube-nocookie.com/embed/fVQUcaO4AvE?rel=0&playsinline=1');
    expect(embedUrl('fVQUcaO4AvE', true)).toBe('https://www.youtube-nocookie.com/embed/fVQUcaO4AvE?rel=0&playsinline=1&autoplay=1');
    expect(new URL(embedUrl('D4eJx-0g3Do', true)).host).toBe('www.youtube-nocookie.com');
    // With this page's origin, the player talks back by message.
    const talking = new URL(embedUrl('D4eJx-0g3Do', true, 'https://sarwech.com'));
    expect([talking.searchParams.get('enablejsapi'), talking.searchParams.get('origin')]).toEqual(['1', 'https://sarwech.com']);
    // The dial goes round.
    expect(stepChannel(0, 11, 1)).toBe(1);
    expect(stepChannel(10, 11, 1)).toBe(0);
    expect(stepChannel(0, 11, -1)).toBe(10);
    expect(stepChannel(0, 0, 1)).toBe(-1);
  });
});

describe('zooming in on the bookshelf', () => {
  const region = { x: 65.08, y: 11.71, w: 30.26, h: 30.28 };
  const margins = { top: 68, side: 12, bottom: 48 };

  it('fits the shelf into the window, and says where it lands', async () => {
    const { shelfZoom } = await import('../../src/scripts/office/shelf');
    // A laptop window: the photograph (16:9) lies a little wider than the window.
    const plate = { left: -44.44, top: 0, width: 1528.89, height: 860 };
    const win = { width: 1440, height: 860 };
    const z = shelfZoom(plate, region, region, win, margins);
    // As tall as the room under the Back button allows.
    expect(z.rect.height).toBeCloseTo(860 - 68 - 48, 3);
    expect(z.rect.width / z.rect.height).toBeCloseTo((region.w * plate.width) / (region.h * plate.height), 6);
    expect(z.rect.left + z.rect.width / 2).toBeCloseTo(720, 3);
    expect(z.rect.top).toBeCloseTo(68, 3);
    // The region's corner in the moved photograph is where the close-up is laid.
    expect(plate.left + z.tx + (region.x / 100) * plate.width * z.scale).toBeCloseTo(z.rect.left, 6);
    expect(plate.top + z.ty + (region.y / 100) * plate.height * z.scale).toBeCloseTo(z.rect.top, 6);
  });

  it('never pulls an edge of the photograph into the window', async () => {
    const { shelfZoom, inPicture } = await import('../../src/scripts/office/shelf');
    const row = { x: 24.9, y: 46.39, w: 56.48, h: 41.57 };
    for (const [width, height] of [
      [390, 664],
      [360, 740],
      [768, 1024],
      [1440, 860],
      [2560, 1000],
    ] as const) {
      const pw = Math.max(width, (height * 16) / 9);
      const plate = { left: Math.min(0, Math.max(width - pw, width / 2 - 0.566 * pw)), top: (height - (pw * 9) / 16) / 2, width: pw, height: (pw * 9) / 16 };
      for (const focus of [region, inPicture(row, region, 4)]) {
        const z = shelfZoom(plate, region, focus, { width, height }, margins);
        const left = plate.left + z.tx;
        const top = plate.top + z.ty;
        expect(z.scale, `${width}x${height}`).toBeGreaterThanOrEqual(1);
        expect(left, `${width}x${height} left`).toBeLessThanOrEqual(1e-6);
        expect(top, `${width}x${height} top`).toBeLessThanOrEqual(1e-6);
        expect(left + plate.width * z.scale, `${width}x${height} right`).toBeGreaterThanOrEqual(width - 1e-6);
        expect(top + plate.height * z.scale, `${width}x${height} bottom`).toBeGreaterThanOrEqual(height - 1e-6);
      }
    }
  });

  it('frames the row of books on a phone, so a book is wide enough to tap', async () => {
    const { shelfZoom, inPicture } = await import('../../src/scripts/office/shelf');
    const row = { x: 24.9, y: 46.39, w: 56.48, h: 41.57 };
    const focus = inPicture(row, region, 4);
    // Inside the region, and a little larger than the row itself.
    expect(focus.x).toBeGreaterThan(region.x);
    expect(focus.x + focus.w).toBeLessThan(region.x + region.w);
    expect(focus.w).toBeCloseTo((row.w * 1.08 * region.w) / 100, 6);
    const plate = { left: -473.3, top: 0, width: 1180.44, height: 664 };
    const win = { width: 390, height: 664 };
    const whole = shelfZoom(plate, region, region, win, margins);
    const books = shelfZoom(plate, region, focus, win, margins);
    expect(books.scale).toBeGreaterThan(whole.scale * 1.5);
    // A single book (about 3% of the close-up) on the phone, in CSS pixels.
    expect((3.1 / 100) * books.rect.width).toBeGreaterThan(18);
    expect((3.1 / 100) * whole.rect.width).toBeLessThan(12);
  });
});

describe("a book's card", () => {
  const win = { width: 1440, height: 860 };
  const card = { width: 170, height: 300 };
  const opts = { gap: 12, margin: 8 };
  /** Whether the card is wholly inside the window. */
  const inside = (p: { left: number; top: number }, c = card, w = win) => p.left >= 0 && p.top >= 0 && p.left + c.width <= w.width && p.top + c.height <= w.height;

  it('stands above its book, centred on it, pointing down at its middle', async () => {
    const { placeCard } = await import('../../src/scripts/office/shelf');
    const book = { left: 700, top: 420, width: 56, height: 330 };
    const p = placeCard(book, card, win, opts);
    expect(p.side).toBe('above');
    expect(p.top).toBe(420 - 12 - 300);
    expect(p.left + card.width / 2).toBe(728);
    expect(p.left + p.arrow).toBe(728);
  });

  it('is pushed back into the window at the edges, and its pointer stays on the book', async () => {
    const { placeCard } = await import('../../src/scripts/office/shelf');
    const first = placeCard({ left: 20, top: 420, width: 40, height: 330 }, card, win, opts);
    expect(first).toMatchObject({ side: 'above', left: 8 });
    expect(first.left + first.arrow).toBe(40);
    const last = placeCard({ left: 1390, top: 420, width: 40, height: 330 }, card, win, opts);
    expect(last).toMatchObject({ side: 'above', left: 1440 - 8 - 170 });
    expect(last.left + last.arrow).toBe(1410);
    // A book right in the corner: the pointer stays on the card's straight edge.
    const corner = placeCard({ left: 0, top: 420, width: 10, height: 330 }, card, win, opts);
    expect(corner.arrow).toBe(16);
  });

  it('goes beside the book when there is no room above it: right first, else left', async () => {
    const { placeCard } = await import('../../src/scripts/office/shelf');
    const low = { width: 844, height: 390 };
    const small = { width: 130, height: 250 };
    const left = placeCard({ left: 200, top: 80, width: 40, height: 250 }, small, low, opts);
    expect(left).toMatchObject({ side: 'right', left: 252 });
    // Level with the book, as far as the window allows, and pointing at its middle.
    expect(left.top).toBe(80);
    expect(left.top + left.arrow).toBe(205);
    const right = placeCard({ left: 760, top: 80, width: 40, height: 250 }, small, low, opts);
    expect(right).toMatchObject({ side: 'left', left: 760 - 12 - 130 });
    expect(inside(right, small, low)).toBe(true);
    // A book that runs out of the window at the bottom: the card stays inside, and its pointer on its edge.
    const tall = placeCard({ left: 200, top: 150, width: 40, height: 460 }, small, low, opts);
    expect(tall.side).toBe('right');
    expect(tall.top).toBe(390 - 8 - 250);
    expect(tall.arrow).toBe(250 - 16);
  });

  it('keeps clear of the Back button', async () => {
    const { placeCard } = await import('../../src/scripts/office/shelf');
    const avoid = { left: 16, top: 16, width: 190, height: 40 };
    // Above this book the card would lie over the button: it goes beside the book.
    const under = placeCard({ left: 120, top: 360, width: 40, height: 300 }, card, win, { ...opts, avoid });
    expect(under.side).toBe('right');
    // Further along the shelf it can go up again, though it reaches as high.
    const along = placeCard({ left: 420, top: 360, width: 40, height: 300 }, card, win, { ...opts, avoid });
    expect(along).toMatchObject({ side: 'above', top: 48 });
  });

  it('never leaves the window, wherever the book is and however small the window', async () => {
    const { placeCard } = await import('../../src/scripts/office/shelf');
    for (const w of [
      { width: 1920, height: 1080 },
      { width: 1280, height: 720 },
      { width: 844, height: 390 },
      { width: 390, height: 664 },
      { width: 360, height: 740 },
      { width: 320, height: 480 },
    ]) {
      const c = { width: 140, height: Math.min(290, w.height - 16) };
      for (let x = 0; x <= w.width - 20; x += 20) {
        for (const top of [40, w.height * 0.3, w.height * 0.5, w.height * 0.7]) {
          const p = placeCard({ left: x, top, width: 20, height: w.height * 0.2 }, c, w, { ...opts, avoid: { left: 16, top: 16, width: 190, height: 40 } });
          expect(inside(p, c, w), `${w.width}x${w.height} book at ${x},${top} → ${p.side} ${p.left},${p.top}`).toBe(true);
          const edge = p.side === 'above' ? c.width : c.height;
          expect(p.arrow).toBeGreaterThanOrEqual(16);
          expect(p.arrow).toBeLessThanOrEqual(edge - 16);
        }
      }
    }
  });
});
