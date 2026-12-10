/**
 * The office block of site.yaml: what the build accepts, and what the home
 * page makes of it (which props are drawn, and when the bookshelf opens).
 */
import { describe, expect, it } from 'vitest';
import { faceMask, officeProps, plate, plateSizes, plateSrcset, plateUrl, rawSite, readSite, shelfBooks, shelfReady, shelfSpots, site, tvGroups, tvReady, type Cover, type Plate, type SiteData } from '../../src/lib/site';

/** A copy of site.yaml as written, changed by `edit`, then checked like the real one. */
function variant(edit: (doc: any) => void, plates?: Record<string, Plate>, covers?: Record<string, Cover>): SiteData {
  const doc = structuredClone(rawSite()) as any;
  edit(doc);
  return readSite(doc, plates, covers);
}

describe('site.yaml: the office', () => {
  it('is valid as written, with every photograph made', () => {
    expect(site.profile.role).toBe('AI Growth Engineer');
    expect(site.office.plates).toEqual({ day: '/office/desk-day', evening: '/office/desk-evening' });
    for (const path of [site.office.plates.day, site.office.plates.evening]) {
      expect(plate(path), path).toMatchObject({ width: 3840, height: 2160, widths: [1600, 2560, 3840], fallback: 2560 });
      expect(plate(path).placeholder).toMatch(/^data:image\/webp;base64,/);
    }
    // The evening picture is the day one relit: the same shape, so nothing moves in the cross-fade.
    expect(plate(site.office.plates.evening).width / plate(site.office.plates.evening).height).toBe(plate(site.office.plates.day).width / plate(site.office.plates.day).height);
    // The close-ups of the shelf: fetched only when it is opened, in two sizes, no JPEG.
    expect(site.office.shelf?.plates).toEqual({ day: '/office/shelf-day', evening: '/office/shelf-evening' });
    for (const path of Object.values(site.office.shelf!.plates)) expect(plate(path), path).toMatchObject({ widths: [1920, 3840], fallback: 0 });
    // A close-up is exactly its region of the photograph, so it has the region's shape.
    const { region } = site.office.shelf!;
    const day = plate(site.office.plates.day);
    const closeUp = plate(site.office.shelf!.plates.day);
    expect(((region.w / 100) * day.width) / ((region.h / 100) * day.height)).toBeCloseTo(closeUp.width / closeUp.height, 2);
  });

  it('names every size of a photograph, with the hash of its source', () => {
    const { hash } = plate('/office/desk-day');
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
    expect(plateUrl('/office/desk-day', 2560, 'jpg')).toBe(`/office/desk-day-2560.jpg?v=${hash}`);
    expect(plateSrcset('/office/desk-day', 'avif')).toBe(
      `/office/desk-day-1600.avif?v=${hash} 1600w, /office/desk-day-2560.avif?v=${hash} 2560w, /office/desk-day-3840.avif?v=${hash} 3840w`,
    );
    // It covers the window: as wide as the window, or as its height allows; upright windows claim less.
    expect(plateSizes('/office/desk-day')).toBe('(max-aspect-ratio: 6/5) 100vh, max(100vw, 177.78vh)');
  });

  it('refuses a photograph that has not been made', () => {
    expect(() => variant((d) => (d.office.plates.day = '/office/desk-noon'))).toThrow(/plates → day: "\/office\/desk-noon" has not been made.*build-plates/s);
    expect(() => variant((d) => (d.office.plates.evening = '/office/desk-night'))).toThrow(/plates → evening/);
    expect(() => variant((d) => (d.office.shelf.plates.day = '/office/shelf-noon'))).toThrow(/shelf → plates → day/);
    expect(() => variant((d) => (d.office.shelf.plates.evening = '/office/shelf-night'))).toThrow(/shelf → plates → evening/);
    expect(() => variant((d) => (d.office.plates.day = 'office/desk-day.jpg'))).toThrow(/named like "\/office\/desk-day"/);
    // The evening picture and the evening close-up are optional. (Without the picture there is nothing for the lamp to switch to.)
    expect(() => variant((d) => (d.office.plates.evening = ''))).toThrow(/office → lamp: the lamp switches to the evening picture/);
    expect(
      variant((d) => {
        d.office.plates.evening = '';
        delete d.office.lamp;
      }).office.plates.evening,
    ).toBe('');
    expect(variant((d) => delete d.office.shelf.plates.evening).office.shelf?.plates.evening).toBe('');
  });

  it('knows where his head is, and where his face comes alive', () => {
    const { subject, wall, face } = site.office;
    expect(subject.top).toBeLessThan(subject.y);
    expect(subject.y).toBeLessThan(subject.bottom);
    expect(wall.arm).toBeLessThan(wall.head);
    expect(() => variant((d) => (d.office.subject.top = 60))).toThrow(/`top` \(his hair\) is above `y`/);
    // The face: a square of the picture (1740, 300, side 880 px of 3840), frames for both lights, a small gaze.
    expect(face).toMatchObject({
      x: 45.31,
      y: 13.89,
      side: 22.92,
      atlas: { day: '/face/manifest.json', evening: '/face-evening/manifest.json' },
      gaze: { yaw: 12, pitch: 8 },
      drift: { yaw: 0, pitch: 1.25 },
    });
    expect(Math.round((face!.x / 100) * 3840)).toBe(1740);
    expect(Math.round((face!.side / 100) * 3840)).toBe(880);
    expect(() => variant((d) => (d.office.face.atlas.day = 'face/manifest.json'))).toThrow(/atlas is a path like/);
    expect(() => variant((d) => (d.office.face.gaze = { yaw: 40, pitch: 8 }))).toThrow(/gaze/);
    // Optional: without frames (or without the box) the photograph stands alone.
    expect(variant((d) => delete d.office.face.atlas).office.face?.atlas).toEqual({ day: '', evening: '' });
    expect(variant((d) => delete d.office.face.gaze).office.face?.gaze).toEqual({ yaw: 12, pitch: 8 });
    expect(variant((d) => delete d.office.face.drift).office.face?.drift).toEqual({ yaw: 0, pitch: 0 });
    expect(variant((d) => delete d.office.face).office.face).toBeUndefined();
  });

  it('takes his head, neck and collar from the frames, together: an outline around them, with a soft edge', () => {
    const mask = site.office.face!.mask!;
    expect(mask.soft).toBe(1);
    expect(mask.outline.length).toBeGreaterThanOrEqual(20);
    const xs = mask.outline.map((p) => p[0]);
    const ys = mask.outline.map((p) => p[1]);
    // Well inside the square on every side: no edge of a frame can show, however it is drawn back.
    expect(Math.min(...xs)).toBeGreaterThan(15);
    expect(Math.max(...xs)).toBeLessThan(85);
    expect(Math.min(...ys)).toBeGreaterThan(12);
    // Down over his collar (its lower edge is about 96.5% down the square) to plain jumper, and
    // short of the square's last rows, which a frame drawn up by its drift leaves bare.
    expect(Math.max(...ys)).toBeGreaterThan(95);
    expect(Math.max(...ys)).toBeLessThanOrEqual(97.5);
    // It crosses his shoulders close to his neck, where the frames move them as one with it:
    // straight down on each side, from above the shoulder line to the bottom.
    const bottom = Math.max(...ys);
    const feet = mask.outline.filter(([, y]) => y === bottom).map(([x]) => x);
    expect(feet).toHaveLength(2);
    for (const x of feet) {
      const above = mask.outline.filter(([px, py]) => px === x && py < bottom);
      expect(above).toHaveLength(1);
      expect(above[0]![1]).toBeLessThan(79);
    }
    expect(Math.min(...feet)).toBeGreaterThan(14);
    expect(Math.min(...feet)).toBeLessThan(21);
    expect(Math.max(...feet)).toBeGreaterThan(78);
    expect(Math.max(...feet)).toBeLessThan(85);
    // Clockwise from the top of his hair (the shoelace sum is positive with y pointing down).
    const area = mask.outline.reduce((sum, [x, y], i) => {
      const [nx, ny] = mask.outline[(i + 1) % mask.outline.length]!;
      return sum + (x * ny - nx * y);
    }, 0);
    expect(area).toBeGreaterThan(0);
    expect(mask.outline[0]![1]).toBe(Math.min(...ys));

    // As a CSS mask: an inlined SVG of that outline, blurred by `soft`, stretched over the square.
    const css = faceMask(mask);
    expect(css).toMatch(/^url\("data:image\/svg\+xml,[^"]+"\)$/);
    const svg = decodeURIComponent(css.slice('url("data:image/svg+xml,'.length, -2));
    expect(svg).toContain('viewBox="0 0 100 100"');
    expect(svg).toContain('preserveAspectRatio="none"');
    expect(svg).toContain('<feGaussianBlur stdDeviation="1"/>');
    expect(svg).toContain(`points="${mask.outline.map(([x, y]) => `${x},${y}`).join(' ')}"`);
    // Nothing in it could end the style attribute or the url() it sits in.
    expect(css.slice(5, -2)).not.toMatch(/["'<>\s]/);
    // A hard edge when asked for, and a soft oval when there is no outline at all.
    expect(decodeURIComponent(faceMask({ soft: 0, outline: [[10, 10], [90, 10], [50, 90]] }))).toContain('<polygon points="10,10 90,10 50,90"/>');
    expect(faceMask(undefined)).toBe('radial-gradient(ellipse 36% 46% at 50% 47%, #000 72%, transparent 100%)');

    expect(variant((d) => delete d.office.face.mask).office.face?.mask).toBeUndefined();
    expect(variant((d) => delete d.office.face.mask.soft).office.face?.mask?.soft).toBe(1);
    expect(() => variant((d) => (d.office.face.mask.outline = [[10, 10], [90, 10]]))).toThrow(/outline needs at least three/);
    expect(() => variant((d) => (d.office.face.mask.outline[0] = [50, 120]))).toThrow(/percentages, 0 to 100/);
    expect(() => variant((d) => (d.office.face.mask.soft = 9))).toThrow(/`soft` is between 0 and 5/);
    expect(() => variant((d) => (d.office.face.drift = { yaw: 0, pitch: 9 }))).toThrow(/drift/);
  });

  it('wants exactly one action per prop, a unique id and a place on the picture', () => {
    expect(() => variant((d) => delete d.office.props[0].prompt)).toThrow(/item 1 \(Me\): Needs exactly one of ask, prompt, menu, about, toy, tv, shelf, soon/);
    expect(() => variant((d) => (d.office.props[0].soon = true))).toThrow(/it has prompt and soon/);
    expect(() => variant((d) => (d.office.props[1].ask = 'What are you building?'))).toThrow(/it has ask and menu/);
    // The prompt box has one way in.
    expect(() =>
      variant((d) => {
        delete d.office.props[1].menu;
        d.office.props[1].prompt = true;
      }),
    ).toThrow(/only one prop can have `prompt: true`/);
    expect(() => variant((d) => (d.office.props[1].id = 'me'))).toThrow(/id "me" is used twice/);
    expect(() => variant((d) => (d.office.props[0].x = 120))).toThrow(/percentages, 0 to 100/);
    expect(() => variant((d) => (d.office.props[0].side = 'up'))).toThrow(/side/);
    expect(() => variant((d) => d.office.props.push({ id: 'tv2', label: 'TV', note: 'again', x: 1, y: 1, side: 'left', tv: true }))).toThrow(/Only one prop can have `tv: true`/);
    expect(() => variant((d) => delete d.office.shelf)).toThrow(/Books\): `shelf: true` needs `office.shelf`/);
  });

  it('only opens a toy that is live', () => {
    expect(() => variant((d) => (d.office.props.find((p: any) => p.id === 'radio').toy = 'setup'))).toThrow(/Radio\): toy "setup" is not a live toy in `fun:` \(live: loops, podcasts, journal\)/);
    expect(() => variant((d) => (d.office.props.find((p: any) => p.id === 'loops').toy = 'nope'))).toThrow(/toy "nope" is not a live toy/);
    expect(() => variant((d) => (d.fun.find((m: any) => m.slug === 'loops').hidden = true))).toThrow(/toy "loops" is not a live toy/);
  });
});

describe('site.yaml: the clock, the name plate, the lamp and the card', () => {
  it('as written: a London clock on the wall, the laptop leading to About, a lamp to press', () => {
    const { clock, nameplate, lamp } = site.office;
    expect(clock).toMatchObject({ zone: 'Europe/London', label: 'London' });
    // Clear of the headline (which may reach `wall.head`) and of his hair.
    expect(clock!.x - clock!.size / 2).toBeGreaterThan(site.office.wall.head);
    expect(clock!.y + (clock!.size / 2) * (16 / 9)).toBeLessThan(site.office.subject.top);
    // Phones see only the wall beside his head: the clock has a place of its own there, left of his hair.
    expect(clock!.phone!.x + clock!.phone!.size / 2).toBeLessThan(site.office.subject.x - 5);
    // No name plate: the laptop's dot (on its screen, left of him) leads to About.
    expect(nameplate).toBeUndefined();
    const laptop = officeProps().find((p) => p.id === 'laptop');
    expect(laptop).toMatchObject({ label: 'Laptop', note: 'about me', action: { kind: 'about' } });
    expect(laptop!.x).toBeLessThan(site.office.subject.x - 20);
    // The lamp is the paper one on the right, away from every dot.
    expect(lamp).toMatchObject({ x: 89.5, y: 40 });
    for (const p of site.office.props) {
      const inside = p.x >= lamp!.x && p.x <= lamp!.x + lamp!.w && p.y >= lamp!.y && p.y <= lamp!.y + lamp!.h;
      expect([p.id, inside]).toEqual([p.id, false]);
    }
  });

  it('checks them', () => {
    expect(() => variant((d) => (d.office.clock.zone = 'Europe/Londres'))).toThrow(/zone is a time zone like "Europe\/London"/);
    expect(variant((d) => (d.office.clock.zone = 'Asia/Karachi')).office.clock?.zone).toBe('Asia/Karachi');
    expect(() => variant((d) => (d.office.clock.size = 40))).toThrow(/clock/);
    // A name plate (none now; the laptop leads to About) may only lead to a page of this site.
    const plate = { x: 55.5, y: 96.5, w: 12.5, href: '/about/', note: 'about me' };
    expect(() => variant((d) => (d.office.nameplate = { ...plate, href: 'https://example.com/' }))).toThrow(/href is a page of this site/);
    expect(variant((d) => (d.office.nameplate = { ...plate, href: '' })).office.nameplate?.href).toBe('');
    expect(() => variant((d) => (d.office.lamp.w = 30))).toThrow(/lamp must have a size and stay inside the picture/);
    // Each of them can be left out.
    const bare = variant((d) => {
      delete d.office.clock;
      delete d.office.nameplate;
      delete d.office.lamp;
    });
    expect([bare.office.clock, bare.office.nameplate, bare.office.lamp]).toEqual([undefined, undefined, undefined]);
  });

  it('the card when the prompts run out: X, LinkedIn, Calendly, then email', () => {
    const byLabel = Object.fromEntries(site.profile.links.map((l) => [l.label, l.url]));
    expect(site.talk.outro.links).toEqual(['X', 'LinkedIn', 'Calendly', 'Email']);
    expect(site.talk.outro.links.map((label) => byLabel[label])).toEqual([
      'https://x.com/starwardshar',
      'https://www.linkedin.com/in/sarwech',
      'https://calendly.com/sarwech/30min',
      'mailto:hello@sarwech.com',
    ]);
    // Nothing about minutes any more: the limit is a number of prompts, and it isn't announced.
    expect(`${site.talk.outro.title} ${site.talk.outro.body}`).not.toMatch(/minute|\d/i);
    expect(() => variant((d) => d.talk.outro.links.push('Mastodon'))).toThrow(/"Mastodon" is not a label in profile → links \(X, LinkedIn, Calendly, Email, GitHub\)/);
  });
});

describe('the props the home page draws', () => {
  const kinds = (data: SiteData) => Object.fromEntries(officeProps(data).map((p) => [p.id, p.action.kind]));

  it('as written: toys open in place, the TV plays, the bookshelf opens', () => {
    // The dot that asks is on him: it moves the picture in and opens the prompt box up.
    expect(kinds(site)).toEqual({ me: 'prompt', keyboard: 'menu', laptop: 'about', radio: 'toy', books: 'shelf', tv: 'tv', loops: 'toy', journal: 'toy' });
    expect(officeProps().map((p) => p.id)).toEqual(['me', 'keyboard', 'laptop', 'radio', 'books', 'tv', 'loops', 'journal']);
    // On him: under his chin, between his shoulders.
    const me = site.office.props.find((p) => p.id === 'me')!;
    expect(me.y).toBeGreaterThan(site.office.subject.bottom);
    expect(Math.abs(me.x - site.office.subject.x)).toBeLessThan(4);
    const radio = officeProps().find((p) => p.id === 'radio')!;
    expect(radio.action).toEqual({ kind: 'toy', slug: 'podcasts', title: 'My Favourite Podcasts', href: '/fun/podcasts/' });
    expect(officeProps().find((p) => p.id === 'journal')!.action).toEqual({ kind: 'toy', slug: 'journal', title: 'Journal', href: '/fun/journal/' });
    expect(officeProps().find((p) => p.id === 'me')!.action).toEqual({ kind: 'prompt' });
    // A prop can still ask a question outright.
    const asks = variant((d) => {
      delete d.office.props[0].prompt;
      d.office.props[0].ask = 'What are you building at the moment?';
    });
    expect(officeProps(asks)[0]!.action).toEqual({ kind: 'ask', question: 'What are you building at the moment?' });
  });

  it('turns the TV into a "soon" while it has no trailers, or no close-up of the set to show them on', () => {
    expect(tvReady(site)).toBe(true);
    expect(kinds(variant((d) => (d.tv = []))).tv).toBe('soon');
    expect(kinds(variant((d) => delete d.tv)).tv).toBe('soon');
    const noPlate = variant((d) => (d.office.tv.plates.day = ''));
    expect(tvReady(noPlate)).toBe(false);
    expect(kinds(noPlate).tv).toBe('soon');
    // The evening's close-up is optional: the day's is shown instead.
    expect(tvReady(variant((d) => (d.office.tv.plates = { day: '/office/tv-day' })))).toBe(true);
    // A TV dot with nowhere to go is a mistake in the file, and says so.
    expect(() => variant((d) => delete d.office.tv)).toThrow(/item 6 \(TV\): `tv: true` needs `office.tv`/);
  });

  it('knows where the set is in the photograph: the part to move in on, its glass and its dials', () => {
    const tv = site.office.tv!;
    // 1076 by 778 pixels of the 3840 by 2160 photograph, around the set.
    expect(Math.round((tv.region.w / 100) * 3840)).toBe(1076);
    expect(Math.round((tv.region.h / 100) * 2160)).toBe(778);
    expect(tv.plates).toEqual({ day: '/office/tv-day', evening: '/office/tv-evening' });
    // The close-ups are that part, four times the size, and the same shape in both lights.
    const day = plate(tv.plates.day);
    const evening = plate(tv.plates.evening);
    expect([day.width, day.height]).toEqual([evening.width, evening.height]);
    expect(day.width).toBeGreaterThanOrEqual(3840);
    expect(day.width / day.height).toBeCloseTo(((tv.region.w / 100) * 3840) / ((tv.region.h / 100) * 2160), 2);
    // The glass: four corners clockwise from the top left, inside the set; it stands at an angle, so its top edge falls to the right.
    const [tl, tr, br, bl] = tv.screen as Array<[number, number]>;
    expect(tr[0]).toBeGreaterThan(tl[0]);
    expect(br[1]).toBeGreaterThan(tr[1]);
    expect(bl[0]).toBeLessThan(br[0]);
    expect(tr[1]).toBeGreaterThan(tl[1]);
    for (const [x, y] of tv.screen) {
      expect(x).toBeGreaterThan(tv.set.x);
      expect(x).toBeLessThan(tv.set.x + tv.set.w);
      expect(y).toBeGreaterThan(tv.set.y);
      expect(y).toBeLessThan(tv.set.y + tv.set.h);
    }
    // A phone frames less: the screen and the dials, which lie inside the whole set.
    expect(tv.tube.w).toBeLessThan(tv.set.w);
    expect(tv.tube.x).toBeGreaterThanOrEqual(tv.set.x);
    expect(tv.tube.x + tv.tube.w).toBeLessThanOrEqual(tv.set.x + tv.set.w);
    // The dials: right of the glass, inside what a phone frames, the one that goes on above the one that goes back.
    const { next, back } = tv.knobs;
    for (const k of [next, back]) {
      expect(k.x - k.r).toBeGreaterThan(Math.max(tr[0], br[0]));
      expect(k.x + k.r).toBeLessThanOrEqual(tv.tube.x + tv.tube.w);
    }
    expect(next.y).toBeLessThan(back.y);
    expect(back.y - next.y).toBeGreaterThan(next.r);

    expect(() => variant((d) => (d.office.tv.screen = [[30, 38], [57, 40], [56, 69]]))).toThrow(/four corners of the glass/);
    expect(() => variant((d) => d.office.tv.screen.reverse())).toThrow(/clockwise from the top left/);
    expect(() => variant((d) => (d.office.tv.set = { x: 60, y: 30, w: 50, h: 48 }))).toThrow(/stay inside the close-up/);
    expect(() => variant((d) => (d.office.tv.knobs.next.r = 0))).toThrow(/`r` is between 0.5 and 10/);
    expect(() => variant((d) => (d.office.tv.plates.day = '/office/tv-noon'))).toThrow(/office → tv → plates → day: "\/office\/tv-noon" has not been made/);
    expect(variant((d) => delete d.office.tv.round).office.tv?.round).toBe(8);
  });

  it('lists what else opens from the shelf close-up: the radio on its top shelf', () => {
    // As written: the radio, where it stands in the close-up (its middle is the radio's dot on the desk).
    const spots = shelfSpots(site);
    expect(spots.map((s) => [s.prop.id, s.prop.label, s.prop.action.kind])).toEqual([['radio', 'Radio', 'toy']]);
    const { box } = spots[0]!;
    const { region } = site.office.shelf!;
    const radio = site.office.props.find((p) => p.id === 'radio')!;
    const middle = { x: region.x + ((box.x + box.w / 2) / 100) * region.w, y: region.y + ((box.y + box.h / 2) / 100) * region.h };
    expect(Math.abs(middle.x - radio.x)).toBeLessThan(1);
    expect(Math.abs(middle.y - radio.y)).toBeLessThan(2);
    // It lies clear of every book (a press there must be the radio's).
    for (const b of shelfBooks(site)) expect(b.box[1]! >= box.y + box.h, b.title).toBe(true);

    // None listed: none drawn. The list is optional.
    expect(shelfSpots(variant((d) => delete d.office.shelf.also))).toEqual([]);
    // A prop that isn't one, one that doesn't open in place, one listed twice, a box off the close-up.
    expect(() => variant((d) => (d.office.shelf.also[0].prop = 'wireless'))).toThrow(/shelf → also → item 1: "wireless" is not the id of a prop/);
    expect(() => variant((d) => (d.office.shelf.also[0].prop = 'keyboard'))).toThrow(/shelf → also → item 1: "keyboard" does not open in place/);
    expect(() => variant((d) => (d.office.shelf.also[0].prop = 'books'))).toThrow(/"books" does not open in place/);
    expect(() => variant((d) => d.office.shelf.also.push({ ...d.office.shelf.also[0] }))).toThrow(/item 2: "radio" is listed twice/);
    expect(() => variant((d) => (d.office.shelf.also[0].w = 80))).toThrow(/stay inside the close-up/);
    expect(() => variant((d) => delete d.office.shelf.also[0].h)).toThrow(/also/);
    // The TV can be reached this way too, while it is "soon" it is left out.
    const tv = variant((d) => d.office.shelf.also.push({ prop: 'tv', x: 60, y: 60, w: 10, h: 10 }));
    expect(shelfSpots(tv).map((s) => s.prop.id)).toEqual(['radio', 'tv']);
    expect(shelfSpots(variant((d) => ((d.tv = []), d.office.shelf.also.push({ prop: 'tv', x: 60, y: 60, w: 10, h: 10 })))).map((s) => s.prop.id)).toEqual(['radio']);
  });

  it('has no Books dot at all unless the close-up exists and every book and box set is placed', () => {
    expect(shelfReady(site)).toBe(true);
    // No close-up: not even a "soon".
    const noPlate = variant((d) => (d.office.shelf.plates.day = ''));
    expect(shelfReady(noPlate)).toBe(false);
    expect(kinds(noPlate)).not.toHaveProperty('books');
    expect(officeProps(noPlate).map((p) => p.id)).toEqual(['me', 'keyboard', 'laptop', 'radio', 'tv', 'loops', 'journal']);
    // An evening close-up alone doesn't count.
    expect(shelfReady(variant((d) => (d.office.shelf.plates = { day: '', evening: '/office/shelf-evening' })))).toBe(false);
    // One book, then one box set, not placed yet.
    for (const [list, i] of [
      ['books', 3],
      ['series', 1],
    ] as const) {
      const missing = variant((d) => (d[list][i].box = []));
      expect(shelfReady(missing), `${list}[${i}] unplaced`).toBe(false);
      expect(kinds(missing)).not.toHaveProperty('books');
    }
    // None placed, or no books at all.
    expect(shelfReady(variant((d) => [...d.books, ...d.series].forEach((b: any) => delete b.box)))).toBe(false);
    const empty = variant((d) => {
      d.books = [];
      d.series = [];
    });
    expect(shelfReady(empty)).toBe(false);
    expect(kinds(empty)).not.toHaveProperty('books');
    // The day close-up is enough: the evening one is optional.
    const dayOnly = variant((d) => (d.office.shelf.plates.evening = ''));
    expect(shelfReady(dayOnly)).toBe(true);
    expect(kinds(dayOnly).books).toBe('shelf');
  });
});

describe('site.yaml: the TV and the books', () => {
  it('lists eleven trailers, grouped by kind in the order they are written', () => {
    expect(site.tv.map((t) => t.title)).toEqual([
      'True Detective',
      'Planet Earth',
      'Cosmos',
      'Interstellar',
      'The Matrix',
      'Sunshine',
      'The Lord of the Rings',
      'Metal Gear Solid',
      'Mass Effect',
      "Baldur's Gate II",
      'Civilization IV',
    ]);
    const groups = tvGroups();
    expect(groups.map((g) => [g.label, g.channels.length])).toEqual([
      ['Shows', 3],
      ['Films', 4],
      ['Games', 4],
    ]);
    expect(groups.flatMap((g) => g.channels.map((c) => c.number))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    // Kinds mixed up in the file are still listed together, and numbered as listed.
    const mixed = tvGroups(variant((d) => d.tv.push(d.tv.shift())));
    expect(mixed.map((g) => g.label)).toEqual(['Shows', 'Films', 'Games']);
    expect(mixed[0]!.channels.map((c) => [c.number, c.title])).toEqual([
      [1, 'Planet Earth'],
      [2, 'Cosmos'],
      [3, 'True Detective'],
    ]);
  });

  it('checks a trailer is a YouTube id, once', () => {
    expect(() => variant((d) => (d.tv[0].youtube = 'https://youtu.be/fVQUcaO4AvE'))).toThrow(/youtube is the video id/);
    expect(() => variant((d) => (d.tv[1].youtube = d.tv[0].youtube))).toThrow(/listed twice/);
    expect(() => variant((d) => (d.tv[0].kind = 'book'))).toThrow(/kind/);
  });

  it('has the eleven books and three box sets, each with its Goodreads page and its place on the shelf', () => {
    expect(site.books.map((b) => `${b.title} (${b.author})`)).toEqual([
      'Zero to One (Peter Thiel)',
      'Elon Musk (Ashlee Vance)',
      'Sapiens (Yuval Noah Harari)',
      'Steve Jobs (Walter Isaacson)',
      'Project Hail Mary (Andy Weir)',
      'Mythos (Stephen Fry)',
      'The Autobiography of Malcolm X (Malcolm X, as told to Alex Haley)',
      'Hatchet (Gary Paulsen)',
      'Shadow of the Minotaur (Alan Gibbons)',
      "Can't Hurt Me (David Goggins)",
      "Man's Search for Meaning (Viktor E. Frankl)",
    ]);
    expect(site.series.map((b) => `${b.title} (${b.author})`)).toEqual(['The Expanse (James S. A. Corey)', 'The Witcher (Andrzej Sapkowski)', 'Dungeon Crawler Carl (Matt Dinniman)']);
    for (const b of site.books) expect(b.goodreads, b.title).toMatch(/^https:\/\/www\.goodreads\.com\/book\/show\/\d+/);
    for (const b of site.series) expect(b.goodreads, b.title).toMatch(/^https:\/\/www\.goodreads\.com\/series\/\d+/);
    const all = shelfBooks();
    expect(all).toHaveLength(14);
    expect(all.filter((b) => b.set).map((b) => b.title)).toEqual(['The Expanse', 'The Witcher', 'Dungeon Crawler Carl']);
    expect(all.every((b) => b.box.length === 4)).toBe(true);
    // In shelf order: each stands to the right of the one before, without overlapping it.
    for (let i = 1; i < all.length; i++) {
      const [x] = all[i]!.box as [number, number, number, number];
      const [px, , pw] = all[i - 1]!.box as [number, number, number, number];
      expect(x, all[i]!.title).toBeGreaterThanOrEqual(px + pw - 0.05);
    }
    // They are the real editions: spines of their own widths, standing on one shelf.
    const bottoms = all.map((b) => b.box[1]! + b.box[3]!);
    expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThan(1);
  });

  it('shows each book its real front cover, at a size the page knows before it arrives', () => {
    // Covers are made from persona/covers/ (none in the tests' persona): here, as the script would list them.
    const slugs = ['zero-to-one', 'elon-musk', 'sapiens', 'steve-jobs', 'project-hail-mary', 'mythos', 'malcolm-x', 'hatchet', 'shadow-of-the-minotaur', 'cant-hurt-me', 'mans-search-for-meaning', 'the-expanse', 'the-witcher', 'dungeon-crawler-carl'];
    const made = Object.fromEntries(slugs.map((slug) => [`/office/books/${slug}.webp`, { width: 300, height: 450, hash: 'abcdef12' }]));
    const covered = variant((d) => [...d.books, ...d.series].forEach((book: { cover?: string }, i: number) => (book.cover = `/office/books/${slugs[i]}.webp`)), undefined, made);
    const all = shelfBooks(covered, made);
    expect(all.map((b) => b.cover?.src.split('?')[0])).toEqual(slugs.map((slug) => `/office/books/${slug}.webp`));
    for (const b of all) {
      // Its address carries the hash of its source, like the photographs.
      expect(b.cover!.src, b.title).toMatch(/^\/office\/books\/[a-z0-9-]+\.webp\?v=[0-9a-f]{8}$/);
      // Upright, like a book, and no wider than the script makes them.
      expect(b.cover!.width, b.title).toBeLessThanOrEqual(400);
      expect(b.cover!.width, b.title).toBeGreaterThanOrEqual(200);
      expect(b.cover!.height / b.cover!.width, b.title).toBeGreaterThan(1.3);
      expect(b.cover!.height / b.cover!.width, b.title).toBeLessThan(1.8);
    }
    // A cover that has not been made stops the build, and says how to make it.
    expect(() => variant((d) => (d.books[0].cover = '/office/books/zero-to-two.webp'))).toThrow(
      /books → item 1 \(Zero to One\) → cover: "\/office\/books\/zero-to-two\.webp" has not been made\. Put zero-to-two\.jpg in persona\/covers\/.*build-plates\.mjs covers/s,
    );
    expect(() => variant((d) => (d.series[2].cover = '/office/books/carl.webp'))).toThrow(/series → item 3 \(Dungeon Crawler Carl\) → cover/);
    expect(() => variant((d) => (d.books[0].cover = 'covers/zero-to-one.jpg'))).toThrow(/cover is a picture like "\/office\/books\/zero-to-one\.webp"/);
    expect(() => variant((d) => (d.books[0].cover = 'https://example.com/cover.webp'))).toThrow(/cover is a picture like/);
    // A book without a cover is still on the shelf: its card shows its name alone.
    const bare = variant((d) => delete d.books[0].cover);
    expect(shelfBooks(bare)[0]!.cover).toBeNull();
    expect(shelfReady(bare)).toBe(true);
    // The size comes from the list the script writes.
    const known = { '/office/books/zero-to-one.webp': { width: 300, height: 450, hash: 'abcdef12' } };
    expect(shelfBooks(covered, known)[0]!.cover).toEqual({ src: '/office/books/zero-to-one.webp?v=abcdef12', width: 300, height: 450 });
    expect(shelfBooks(covered, known)[1]!.cover).toBeNull();
  });

  it('checks where a book stands and where it links', () => {
    expect(() => variant((d) => (d.books[0].box = [10, 10, 5]))).toThrow(/box is \[x, y, width, height\]/);
    expect(() => variant((d) => (d.books[0].box = [98, 10, 5, 20]))).toThrow(/stay inside the picture/);
    expect(() => variant((d) => (d.books[0].goodreads = 'https://example.com/book'))).toThrow(/goodreads is the book's page/);
    expect(() => variant((d) => (d.office.shelf.region = { x: 80, y: 8, w: 30, h: 33 }))).toThrow(/region must have a size and stay inside the picture/);
    expect(variant((d) => delete d.books[0].box).books[0]!.box).toEqual([]);
  });
});
