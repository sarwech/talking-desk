/**
 * Loads persona/site.yaml, validates it, and exposes typed content to pages.
 *
 * The YAML is imported as raw text so Vite rebuilds on every edit in dev and
 * bundles it at build time. If the file doesn't match the schema, the build
 * stops with a list of exactly what's wrong and where.
 */
import { parse } from 'yaml';
import { z } from 'astro/zod';
import raw from '@persona/site.yaml?raw';
import plateManifest from '../data/office-plates.json';
import coverManifest from '../data/office-covers.json';

const TODO = 'TODO';

// "2024", "2024-02" or "2024-02-14". YAML reads a bare 2024 as a number, so
// accept that too.
const DateValue = z.preprocess(
  (v) => (typeof v === 'number' ? String(v) : v),
  z.union([
    z.literal(TODO),
    z
      .string()
      .regex(
        /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/,
        'Dates look like "2024", "2024-02" or "2024-02-28" (or "TODO")',
      ),
  ]),
);

const UrlValue = z
  .string()
  .refine(
    (v) => v === TODO || /^(https?:\/\/|mailto:|\/)/.test(v),
    'Links start with https://, mailto: or / (or use "TODO")',
  );

const Item = z
  .strictObject({
    title: z.string().min(1),
    role: z.string().optional(),
    tag: z.string().optional(),
    description: z.string().optional(),
    // A few lines on what you did there, shown under it as a short list (and known to the AI version of you).
    highlights: z.array(z.string().min(1)).max(8).default([]),
    url: UrlValue.optional(),
    date: DateValue.optional(),
    start: DateValue.optional(),
    end: DateValue.optional(),
    placeholder: z.boolean().default(false),
    hidden: z.boolean().default(false),
  })
  .superRefine((item, ctx) => {
    if (!item.date && !item.start) {
      ctx.addIssue({ code: 'custom', message: 'Needs a `date` (one moment) or a `start` (a span). Use "TODO" if unknown.' });
    }
    if (item.date && (item.start || item.end)) {
      ctx.addIssue({ code: 'custom', message: 'Use either `date`, or `start`/`end`, not both.' });
    }
    if (item.end && !item.start) {
      ctx.addIssue({ code: 'custom', message: '`end` needs a `start`.' });
    }
  });

// A toy on the Fun page: /fun/<slug>/ (src/pages/fun/<slug>/).
const Mini = z.strictObject({
  title: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'slug is lowercase words joined by "-", like "loops"'),
  description: z.string().min(1).max(100),
  status: z.enum(['live', 'soon']),
  date: DateValue,
  hidden: z.boolean().default(false),
});

// A side project: no dates.
const Side = z.strictObject({
  title: z.string().min(1),
  description: z.string().optional(),
  url: UrlValue.optional(),
  hidden: z.boolean().default(false),
});

const Link = z.strictObject({ label: z.string().min(1), url: UrlValue });

// ── The office (the home page's photograph) ──────────────────────────────────

// A position or a length in percent of a picture.
const Percent = z.number().min(0, 'Positions are percentages, 0 to 100').max(100, 'Positions are percentages, 0 to 100');

// A photograph made by scripts/office/build-plates.mjs, named without size or file type.
const PlatePath = z.string().regex(/^\/(?!\/)[\w./-]+$/, 'Pictures are named like "/office/desk-day" (no size, no file type)');
const PlateOrNone = z.union([z.literal(''), PlatePath]);

// A frame atlas's manifest, served from public/ (made by scripts/face/run.sh). "" for none.
const AtlasPath = z.string().refine((v) => v === '' || /^\/(?!\/).*\.json$/.test(v), 'atlas is a path like "/face/manifest.json" (or "" for none)');

// A rectangle of a picture: [x, y, width, height] in percent of it. Empty: not placed yet.
const Box = z
  .array(Percent)
  .refine((b) => b.length === 0 || b.length === 4, 'box is [x, y, width, height] (or [] until the close-up exists)')
  .refine((b) => b.length !== 4 || (b[2]! > 0 && b[3]! > 0 && b[0]! + b[2]! <= 100 && b[1]! + b[3]! <= 100), 'box must have a size and stay inside the picture');

// A box inside a close-up, in percent of it.
const InBox = z
  .strictObject({ x: Percent, y: Percent, w: Percent, h: Percent })
  .refine((b) => b.w > 0 && b.h > 0 && b.x + b.w <= 100 && b.y + b.h <= 100, 'a box must have a size and stay inside the close-up');
// A dial on the TV: its middle, and how far around it a press counts (percent of the close-up's width).
const Knob = z.strictObject({ x: Percent, y: Percent, r: z.number().min(0.5, '`r` is between 0.5 and 10').max(10, '`r` is between 0.5 and 10') });
/** Twice the area of a polygon, positive when it goes clockwise on a screen (y pointing down). */
function quadArea(points: Array<[number, number]>): number {
  return points.reduce((sum, [x, y], i) => {
    const [nx, ny] = points[(i + 1) % points.length]!;
    return sum + (x * ny - nx * y);
  }, 0);
}

// Something around the desk. Exactly one of ask / prompt / menu / toy / tv / shelf / soon says what it does.
const PROP_ACTIONS = ['ask', 'prompt', 'menu', 'about', 'toy', 'tv', 'shelf', 'soon'] as const;
const Prop = z
  .strictObject({
    // Also its address: /#<id> opens it.
    id: z.string().regex(/^[a-z][a-z0-9-]*$/, 'id is lowercase letters, digits and "-", like "loops"'),
    label: z.string().min(1).max(24),
    note: z.string().min(1).max(40),
    x: Percent,
    y: Percent,
    side: z.enum(['left', 'right']),
    ask: z.string().min(1).max(80).optional(),
    prompt: z.literal(true).optional(),
    menu: z.literal(true).optional(),
    about: z.literal(true).optional(),
    toy: z.string().min(1).optional(),
    tv: z.literal(true).optional(),
    shelf: z.literal(true).optional(),
    soon: z.literal(true).optional(),
  })
  .superRefine((prop, ctx) => {
    const set = PROP_ACTIONS.filter((k) => prop[k] !== undefined);
    if (set.length !== 1) {
      ctx.addIssue({ code: 'custom', message: `Needs exactly one of ${PROP_ACTIONS.join(', ')}${set.length ? ` (it has ${set.join(' and ')})` : ''}.` });
    }
  });

const Office = z.strictObject({
  plates: z.strictObject({ day: PlatePath, evening: PlateOrNone.default('') }),
  // What the photograph shows, in words.
  alt: z.string().max(200).default(''),
  // His head: the middle of his face, the top of his hair and the underside of his chin.
  subject: z
    .strictObject({ x: Percent, y: Percent, top: Percent, bottom: Percent })
    .refine((s) => s.top < s.y && s.y < s.bottom, '`top` (his hair) is above `y` (his face), and `bottom` (his chin) below it'),
  // How far right the words on the wall may reach: beside his head, and beside his arm.
  wall: z.strictObject({ head: Percent, arm: Percent }),
  // His face, alive, laid over his head: a square (its side in percent of the picture's width),
  // the frame atlases for the day and the evening picture, how far it may look, how far the
  // frames move his shoulders (they are drawn back by it) and the outline of what is taken
  // from them (without one: a soft oval).
  face: z
    .strictObject({
      x: Percent,
      y: Percent,
      side: Percent,
      atlas: z.strictObject({ day: AtlasPath.default(''), evening: AtlasPath.default('') }).prefault({}),
      gaze: z.strictObject({ yaw: z.number().min(0).max(24), pitch: z.number().min(0).max(16) }).default({ yaw: 12, pitch: 8 }),
      drift: z.strictObject({ yaw: z.number().min(-4).max(4), pitch: z.number().min(-4).max(4) }).default({ yaw: 0, pitch: 0 }),
      mask: z
        .strictObject({
          soft: z.number().min(0, '`soft` is between 0 and 5 (percent of the square)').max(5, '`soft` is between 0 and 5 (percent of the square)').default(1),
          outline: z.array(z.tuple([Percent, Percent]), 'outline is a list of [x, y] points').min(3, 'outline needs at least three [x, y] points'),
        })
        .optional(),
      // The square a video face fills (src/lib/talk/video.ts): his head and both shoulders, down to
      // above his crossed arms. `x` and `side` in percent of the picture's width, `y` of its height.
      video: z.strictObject({ x: Percent, y: Percent, side: Percent }).optional(),
    })
    .optional(),
  hint: z.string().max(80).default(''),
  // The lamp: pressing it switches the room between day and evening. Where it is in the picture
  // (it has no dot). Needs an evening picture.
  lamp: z
    .strictObject({ x: Percent, y: Percent, w: Percent, h: Percent })
    .refine((r) => r.w > 0 && r.h > 0 && r.x + r.w <= 100 && r.y + r.h <= 100, 'lamp must have a size and stay inside the picture')
    .optional(),
  // A clock on the wall, showing the time where he is. `x`/`y`: its middle; `size`: its width in
  // percent of the picture's WIDTH. `phone`: another place for upright windows, which see less wall.
  clock: z
    .strictObject({
      x: Percent,
      y: Percent,
      size: z.number().min(2).max(20),
      phone: z.strictObject({ x: Percent, y: Percent, size: z.number().min(2).max(30) }).optional(),
      // An IANA time zone, and the word on the dial.
      zone: z.string().refine((zone) => {
        try {
          new Intl.DateTimeFormat('en-GB', { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      }, 'zone is a time zone like "Europe/London"'),
      label: z.string().max(16).default(''),
    })
    .optional(),
  // The name plate on the desk. `x`: its middle; `y`: its foot, where it stands on the desk;
  // `w`: its width in percent of the picture's WIDTH. `href`: where pressing it goes ("" for nowhere).
  nameplate: z
    .strictObject({
      x: Percent,
      y: Percent,
      w: z.number().min(4).max(40),
      phone: z.strictObject({ x: Percent, y: Percent, w: z.number().min(4).max(60) }).optional(),
      // Very wide windows crop the front of the desk away: another place for it there.
      wide: z.strictObject({ x: Percent, w: z.number().min(4).max(40) }).optional(),
      href: z
        .string()
        .refine((v) => v === '' || /^\/(?!\/)/.test(v), 'href is a page of this site, like "/about/" (or "" for none)')
        .default(''),
      // What a pointer over it says ("" for nothing).
      note: z.string().max(40).default(''),
    })
    .optional(),
  props: z
    .array(Prop)
    .default([])
    .superRefine((props, ctx) => {
      const seen = new Set<string>();
      props.forEach((p, i) => {
        if (seen.has(p.id)) ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `id "${p.id}" is used twice` });
        seen.add(p.id);
      });
      for (const one of ['tv', 'shelf'] as const) {
        if (props.filter((p) => p[one]).length > 1) ctx.addIssue({ code: 'custom', message: `Only one prop can have \`${one}: true\`.` });
      }
    }),
  shelf: z
    .strictObject({
      region: z
        .strictObject({ x: Percent, y: Percent, w: Percent, h: Percent })
        .refine((r) => r.w > 0 && r.h > 0 && r.x + r.w <= 100 && r.y + r.h <= 100, 'region must have a size and stay inside the picture'),
      // Close-ups of exactly that region, for the day and for the evening.
      plates: z.strictObject({ day: PlateOrNone.default(''), evening: PlateOrNone.default('') }).prefault({}),
      // Other props seen in the close-up (the radio): where to press, in percent of the close-up.
      also: z
        .array(
          z
            .strictObject({ prop: z.string().min(1), x: Percent, y: Percent, w: Percent, h: Percent })
            .refine((b) => b.w > 0 && b.h > 0 && b.x + b.w <= 100 && b.y + b.h <= 100, 'a box must have a size and stay inside the close-up'),
        )
        .default([]),
    })
    .optional(),
  // The TV in the photograph: the page moves in on `region`, close-ups of it fade in, and the
  // trailers play on its own screen. Everything but `region` is in percent of the close-up.
  tv: z
    .strictObject({
      region: z
        .strictObject({ x: Percent, y: Percent, w: Percent, h: Percent })
        .refine((r) => r.w > 0 && r.h > 0 && r.x + r.w <= 100 && r.y + r.h <= 100, 'region must have a size and stay inside the picture'),
      plates: z.strictObject({ day: PlateOrNone.default(''), evening: PlateOrNone.default('') }).prefault({}),
      // What a wide window frames (the whole set) and what an upright one does (its screen and knobs).
      set: InBox,
      tube: InBox,
      // The corners of the glass, clockwise from the top left.
      screen: z
        .array(z.tuple([Percent, Percent]), 'screen is the four corners of the glass: [x, y], clockwise from the top left')
        .length(4, 'screen is the four corners of the glass: [x, y], clockwise from the top left')
        .refine((q) => quadArea(q) > 0, 'screen goes clockwise from the top left corner'),
      round: z.number().min(0).max(30).default(8),
      knobs: z.strictObject({ next: Knob, back: Knob }),
    })
    .optional(),
});

// A trailer on the TV.
const Trailer = z.strictObject({
  title: z.string().min(1).max(40),
  kind: z.enum(['film', 'show', 'game']),
  youtube: z.string().regex(/^[\w-]{11}$/, 'youtube is the video id: the 11 characters after "watch?v="'),
});

// A book (or a box set) on the shelf.
const Book = z.strictObject({
  title: z.string().min(1).max(60),
  author: z.string().min(1).max(60),
  goodreads: z.string().regex(/^https:\/\/www\.goodreads\.com\/(book\/show|series|search)\b/, 'goodreads is the book\'s page on https://www.goodreads.com/'),
  // Its front cover, made by scripts/office/build-plates.mjs from persona/covers/<name>.jpg. "" for none.
  cover: z
    .string()
    .refine((v) => v === '' || /^\/office\/books\/[a-z0-9-]+\.webp$/.test(v), 'cover is a picture like "/office/books/zero-to-one.webp" (or "" for none)')
    .default(''),
  box: Box.default([]),
});

// "Talk to me" on the home page. Every field has a default, so the whole block
// (or any part of it) can be left out.
const Talk = z
  .strictObject({
    enabled: z.boolean().default(true),
    // The coral button.
    title: z.string().min(1).max(40).default('Talk to me'),
    // The tiny line under it ("" for none).
    hint: z.string().max(80).default(''),
    // The live face: the frame atlas's manifest, served from public/ (made by scripts/face/run.sh).
    // "" switches it off: the LAM avatar below if set, else the photo.
    face: z
      .string()
      .refine((v) => v === '' || /^\/(?!\/).*\.json$/.test(v), 'face is a path like "/face/manifest.json" (or "" for none)')
      .default('/face/manifest.json'),
    // A LAM avatar zip served from public/ (e.g. /avatar/me.zip). Used when `face` is "". Empty shows the photo.
    avatar: z
      .string()
      .refine((v) => v === '' || /^(https:\/\/|\/)/.test(v), 'avatar is a path like "/avatar/me.zip" (or "" for the photo)')
      .default(''),
    // Live answers on the home page (the mic as well as the field, answered as they're made). false:
    // the field stays, the questions in `answers` play speech made ahead of time, and anything else
    // is told those are the only ones for now. Nothing a visitor does costs anything. The server
    // has its own switch (TALK_LIVE), off unless set.
    live: z.boolean().default(false),
    // The questions the prompt bar offers while `live` is false, each with its answer, said in my
    // voice. The speech is made ahead of time (scripts/talk/answers.ts → public/talk/answers/).
    answers: z
      .array(z.strictObject({ q: z.string().min(1).max(80), a: z.string().min(1).max(520) }))
      .max(6, 'Up to 6 questions')
      .refine((xs) => new Set(xs.map((x) => x.q.trim().toLowerCase())).size === xs.length, 'Each question only once')
      .default([]),
    // Tappable questions in type mode (live), before the first one is asked.
    suggestions: z
      .array(z.string().min(1).max(80))
      .max(4, 'Up to 4 suggested questions')
      .default(['What are you working on?', 'How did you learn to code?', "I'm working on something. Can I tell you about it?"]),
    // The card when a visitor has used the day's prompts: two lines, then how to reach him.
    // `links` are labels from profile.links, in the order they are shown.
    outro: z
      .strictObject({
        title: z.string().min(1).default("That's all for today."),
        // The card's title when every question offered has been asked (answers made ahead of time).
        asked: z.string().min(1).default("That's everything I can answer here."),
        body: z.string().min(1).default('Here is where to find the real me.'),
        links: z.array(z.string().min(1)).default([]),
      })
      .prefault({}),
  })
  .prefault({});

// Judging, mentoring, talks: what you have given your time to. Like an item, but a date is optional.
const Community = z
  .strictObject({
    title: z.string().min(1),
    role: z.string().optional(),
    description: z.string().optional(),
    url: UrlValue.optional(),
    date: DateValue.optional(),
    placeholder: z.boolean().default(false),
    hidden: z.boolean().default(false),
  });

const Site = z.strictObject({
  profile: z.strictObject({
    name: z.string().min(1),
    // How the site and the AI version of you refer to you: "he", "she" or "they".
    pronouns: z.enum(['he', 'she', 'they']).default('they'),
    // Where the site lives (no path): links, link previews and the talk API's allowed origin.
    url: z.string().regex(/^https?:\/\/[^/]+\/?$/, 'url is the site\'s address, like "https://example.com"').transform((u) => u.replace(/\/$/, '')),
    title: z.string().min(1),
    description: z.string().min(1),
    // His job title, for the structured data ("" for none).
    role: z.string().max(40).default(''),
    // Who he is, by name, for search engines and AI tools: in the home page's text and in every
    // page's structured data ("" for none).
    about: z.string().max(600).default(''),
    // The same in his own words: the opening of the About page ("" for none).
    bio: z.string().max(600).default(''),
    // One short line on what he is open to, under the bio on the About page and known to the AI
    // version of him ("" for none: nothing is said about it).
    availability: z.string().max(140).default(''),
    headline: z.string().min(1),
    intro: z.array(z.string()).default([]),
    links: z.array(Link).default([]),
  }),
  office: Office,
  now: z.array(Item).default([]),
  side: z.array(Side).default([]),
  past: z.array(Item).default([]),
  community: z.array(Community).default([]),
  press: z.array(Item).default([]),
  fun: z
    .array(Mini)
    .default([])
    .superRefine((minis, ctx) => {
      const seen = new Set<string>();
      minis.forEach((m, i) => {
        if (seen.has(m.slug)) ctx.addIssue({ code: 'custom', path: [i, 'slug'], message: `slug "${m.slug}" is used twice` });
        seen.add(m.slug);
      });
    }),
  tv: z
    .array(Trailer)
    .default([])
    .superRefine((trailers, ctx) => {
      const seen = new Set<string>();
      trailers.forEach((t, i) => {
        if (seen.has(t.youtube)) ctx.addIssue({ code: 'custom', path: [i, 'youtube'], message: `video "${t.youtube}" is listed twice` });
        seen.add(t.youtube);
      });
    }),
  books: z.array(Book).default([]),
  series: z.array(Book).default([]),
  talk: Talk,
  // Old blog posts (persona/posts/<slug>/index.md): how the archive is named. With no posts there
  // is no archive, and nothing links to one.
  archive: z
    .strictObject({
      label: z.string().min(1).default('Archive'),
      description: z.string().default(''),
    })
    .prefault({}),
});

export type Item = z.infer<typeof Item>;
export type CommunityItem = z.infer<typeof Community>;
export type Mini = z.infer<typeof Mini>;
export type Side = z.infer<typeof Side>;
export type TalkContent = z.infer<typeof Talk>;
export type Prop = z.infer<typeof Prop>;
export type Trailer = z.infer<typeof Trailer>;
export type Book = z.infer<typeof Book>;
export type SiteData = z.infer<typeof Site>;

/** A photograph as scripts/office/build-plates.mjs made it (src/data/office-plates.json). */
export interface Plate {
  width: number;
  height: number;
  /** The widths made, narrowest first. */
  widths: number[];
  /** The width of the JPEG for browsers without AVIF or WebP; 0 when none is made (the close-ups). */
  fallback: number;
  /** Of the source file: part of every address, so a new photograph is never served from a cache. */
  hash: string;
  /** Its average colour, and that of the strip behind the top bar on each side. */
  colour: string;
  topLeft: string;
  topRight: string;
  /** A few blurred pixels as a data URI, painted until the photograph arrives. */
  placeholder: string;
}

const PLATES: Record<string, Plate> = plateManifest;

/** A book's front cover as scripts/office/build-plates.mjs made it (src/data/office-covers.json). */
export interface Cover {
  width: number;
  height: number;
  /** Of the source file: part of the address, so a new cover is never served from a cache. */
  hash: string;
}

const COVERS: Record<string, Cover> = coverManifest;

/** Rules that need more than one part of the file. */
function crossChecks(data: SiteData, plates: Record<string, Plate>, covers: Record<string, Cover>): string[] {
  const problems: string[] = [];
  const { office } = data;
  const made = (path: string, where: string) => {
    if (path && !plates[path]) {
      problems.push(`${where}: "${path}" has not been made. Put ${path.split('/').pop()}.jpg in persona/office/ and run \`node scripts/office/build-plates.mjs\`.`);
    }
  };
  made(office.plates.day, 'office → plates → day');
  made(office.plates.evening, 'office → plates → evening');
  made(office.shelf?.plates.day ?? '', 'office → shelf → plates → day');
  made(office.shelf?.plates.evening ?? '', 'office → shelf → plates → evening');
  made(office.tv?.plates.day ?? '', 'office → tv → plates → day');
  made(office.tv?.plates.evening ?? '', 'office → tv → plates → evening');
  if (office.lamp && !office.plates.evening) problems.push('office → lamp: the lamp switches to the evening picture, so it needs `office.plates.evening`.');

  // The card's links are ones the site has.
  const labels = new Set(data.profile.links.map((l) => l.label));
  data.talk.outro.links.forEach((label, i) => {
    if (!labels.has(label)) problems.push(`talk → outro → links → item ${i + 1}: "${label}" is not a label in profile → links (${[...labels].join(', ')}).`);
  });
  if (office.props.filter((p) => p.prompt).length > 1) problems.push('office → props: only one prop can have `prompt: true`.');

  // A toy opens in place, so it has to be a live one (its page is checked by src/pages/fun/index.astro).
  const live = new Set(data.fun.filter((m) => m.status === 'live' && !m.hidden).map((m) => m.slug));
  office.props.forEach((p, i) => {
    if (p.toy !== undefined && !live.has(p.toy)) {
      problems.push(`office → props → item ${i + 1} (${p.label}): toy "${p.toy}" is not a live toy in \`fun:\`${live.size ? ` (live: ${[...live].join(', ')})` : ''}.`);
    }
    if (p.shelf && !office.shelf) problems.push(`office → props → item ${i + 1} (${p.label}): \`shelf: true\` needs \`office.shelf\`.`);
    if (p.tv && !office.tv) problems.push(`office → props → item ${i + 1} (${p.label}): \`tv: true\` needs \`office.tv\` (where the set is in the photograph).`);
  });
  // What else opens from the shelf's close-up: a toy or the TV, each once.
  (office.shelf?.also ?? []).forEach((spot, i, all) => {
    const where = `office → shelf → also → item ${i + 1}`;
    const p = office.props.find((x) => x.id === spot.prop);
    if (!p) problems.push(`${where}: "${spot.prop}" is not the id of a prop in office → props (${office.props.map((x) => x.id).join(', ')}).`);
    else if (p.toy === undefined && !p.tv) problems.push(`${where}: "${spot.prop}" does not open in place (only a prop with \`toy:\` or \`tv: true\` can be reached from the shelf).`);
    if (all.findIndex((x) => x.prop === spot.prop) !== i) problems.push(`${where}: "${spot.prop}" is listed twice.`);
  });

  for (const list of ['books', 'series'] as const) {
    data[list].forEach((b, i) => {
      if (b.cover && !covers[b.cover]) {
        const name = b.cover.split('/').pop()!.replace(/\.webp$/, '.jpg');
        problems.push(`${list} → item ${i + 1} (${b.title}) → cover: "${b.cover}" has not been made. Put ${name} in persona/covers/ and run \`node scripts/office/build-plates.mjs covers\`.`);
      }
    });
  }
  return problems;
}

/** Checks a parsed site.yaml and returns it with defaults filled in; throws with every problem listed. */
export function readSite(doc: unknown, plates: Record<string, Plate> = PLATES, covers: Record<string, Cover> = COVERS): SiteData {
  const result = Site.safeParse(doc);
  const lines = result.success
    ? crossChecks(result.data, plates, covers).map((problem) => `  • ${problem}`)
    : result.error.issues.map((issue) => {
        // e.g. "now → item 2 (Space Bandits) → start"
        const parts = issue.path.map((key, i) => {
          if (typeof key !== 'number') return String(key);
          const node = issue.path.slice(0, i + 1).reduce<any>((acc, k) => acc?.[k as any], doc);
          const name = node?.title ?? node?.label;
          return name ? `item ${key + 1} (${name})` : `item ${key + 1}`;
        });
        return `  • ${parts.length ? parts.join(' → ') : '(top level)'}: ${issue.message}`;
      });
  if (lines.length) throw new Error(`persona/site.yaml has ${lines.length} problem(s):\n${lines.join('\n')}`);
  return result.data!;
}

/** persona/site.yaml as written, before any checks (tests change a copy of it). */
export function rawSite(): unknown {
  try {
    return parse(raw);
  } catch (err) {
    throw new Error(`persona/site.yaml is not valid YAML:\n${(err as Error).message}`);
  }
}

export const site = readSite(rawSite());

/** The first word of your name ("Ada" for "Ada Lovelace"). */
export function firstName(data: SiteData = site): string {
  return data.profile.name.trim().split(/\s+/)[0]!;
}

/**
 * Text written about {NAME} ({FIRST} for short) with he/him/his, said of you instead: your name and
 * your pronouns (persona/site.yaml → profile). Used for the instructions the AI version of you is given.
 */
export function aboutYou(text: string, data: SiteData = site): string {
  const name = data.profile.name.trim();
  const out = text.replaceAll('{NAME}', name).replaceAll('{FIRST}', firstName(data));
  const p = data.profile.pronouns;
  if (p === 'he') return out;
  const she = p === 'she';
  return out
    .replace(/\bhe has\b/g, she ? 'she has' : 'they have')
    .replace(/\bhe (loves|thinks|makes|reads|knows|works|wants)\b/g, (_, v: string) => (she ? `she ${v}` : `they ${v.slice(0, -1)}`))
    .replace(/\bhe's\b/g, she ? "she's" : "they're")
    .replace(/\bHe's\b/g, she ? "She's" : "They're")
    .replace(/\bhimself\b/g, she ? 'herself' : 'themselves')
    .replace(/\bhis\b/g, she ? 'her' : 'their')
    .replace(/\bHis\b/g, she ? 'Her' : 'Their')
    .replace(/\bhim\b/g, she ? 'her' : 'them')
    .replace(/\bhe\b/g, she ? 'she' : 'they')
    .replace(/\bHe\b/g, she ? 'She' : 'They');
}

/** How many old posts there are (persona/posts/<slug>/index.md). None: no archive. */
export const POST_COUNT = Object.keys(import.meta.glob('@persona/posts/*/index.md')).length;
export const hasArchive = POST_COUNT > 0;

// ── TODO report ──────────────────────────────────────────────────────────────
// Printed once per build so placeholders never go live unnoticed.

const SECTIONS = ['now', 'past', 'community', 'press'] as const;

export function isTodo(v: unknown): boolean {
  return v === TODO;
}

function todoFields(item: Partial<Item>): string[] {
  return (['url', 'date', 'start', 'end'] as const).filter((k) => isTodo(item[k]));
}

const report: string[] = [];
for (const section of SECTIONS) {
  site[section].forEach((item, i) => {
    if (item.hidden) return;
    const bits = [...(item.placeholder ? ['placeholder'] : []), ...todoFields(item).map((f) => `${f}: TODO`)];
    if (bits.length) report.push(`  ${section}[${i}] "${item.title}": ${bits.join(', ')}`);
  });
}
if (report.length && !(globalThis as any).__siteTodoReported) {
  (globalThis as any).__siteTodoReported = true;
  console.warn(`\n\x1b[33m[site.yaml] ${report.length} item(s) still to fill in:\x1b[0m\n${report.join('\n')}\n`);
}

// ── The office ───────────────────────────────────────────────────────────────

/** The photograph behind a path from site.yaml (readSite has checked that it was made). */
export function plate(path: string, plates: Record<string, Plate> = PLATES): Plate {
  return plates[path]!;
}

/** "/office/desk-day-2560.avif?v=0dc8e4fc": server.mjs lets browsers keep these for good. */
export function plateUrl(path: string, width: number, type: 'avif' | 'webp' | 'jpg', plates: Record<string, Plate> = PLATES): string {
  return `${path}-${width}.${type}?v=${plates[path]!.hash}`;
}

/**
 * How wide the photograph is drawn, for the browser to pick a size. It covers the window, so it is
 * as wide as the window or as wide as the window's height allows, whichever is more. In an upright
 * window only its middle shows, far wider than the screen: claiming the window's height there keeps
 * phones off the widest file. (The same condition as the stacked layout in office.css.)
 */
export function plateSizes(path: string, plates: Record<string, Plate> = PLATES): string {
  const { width, height } = plates[path]!;
  return `(max-aspect-ratio: 6/5) 100vh, max(100vw, ${((width / height) * 100).toFixed(2)}vh)`;
}

/** Every width made, as a srcset. */
export function plateSrcset(path: string, type: 'avif' | 'webp', plates: Record<string, Plate> = PLATES): string {
  return plates[path]!.widths.map((w) => `${plateUrl(path, w, type, plates)} ${w}w`).join(', ');
}

/** A book as the shelf shows it: `set` for a box set, and its cover's address and size (null without one). */
export type ShelfBook = Omit<Book, 'cover'> & { set: boolean; cover: { src: string; width: number; height: number } | null };

/**
 * The part of the face's square that is taken from the frames, as a CSS mask image: the outline
 * from site.yaml with a soft edge (an SVG, inlined), or a soft oval when there is none.
 */
export function faceMask(mask: { soft: number; outline: Array<[number, number]> } | undefined): string {
  if (!mask) return 'radial-gradient(ellipse 36% 46% at 50% 47%, #000 72%, transparent 100%)';
  const points = mask.outline.map(([x, y]) => `${x},${y}`).join(' ');
  // The square is 100 by 100 units, stretched to the box. The blur needs room beyond the outline's own box.
  const blur = mask.soft > 0 ? `<filter id="s" x="-25%" y="-25%" width="150%" height="150%"><feGaussianBlur stdDeviation="${mask.soft}"/></filter>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none">${blur}<polygon${blur ? ' filter="url(#s)"' : ''} points="${points}"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** The books and the box sets, in shelf order. */
export function shelfBooks(data: SiteData = site, covers: Record<string, Cover> = COVERS): ShelfBook[] {
  const shown = (b: Book, set: boolean): ShelfBook => {
    const made = b.cover ? covers[b.cover] : undefined;
    // "/office/books/zero-to-one.webp?v=1a2b3c4d": kept for good by browsers, like the photographs (server.mjs).
    return { ...b, set, cover: made ? { src: `${b.cover}?v=${made.hash}`, width: made.width, height: made.height } : null };
  };
  return [...data.books.map((b) => shown(b, false)), ...data.series.map((b) => shown(b, true))];
}

/**
 * The bookshelf opens only when there is a close-up picture of it and every
 * book and box set has been placed on that picture. Until then the home page
 * has no Books dot at all.
 */
export function shelfReady(data: SiteData = site): boolean {
  const books = shelfBooks(data);
  return !!data.office.shelf?.plates.day && books.length > 0 && books.every((b) => b.box.length === 4);
}

/** Something else in the shelf's close-up that opens: the prop it is, and where to press (percent of the close-up). */
export interface ShelfSpot {
  prop: OfficeProp;
  box: { x: number; y: number; w: number; h: number };
}

/** The other props to press in the shelf's close-up (the radio): those the page draws and that open in place. */
export function shelfSpots(data: SiteData = site): ShelfSpot[] {
  const props = officeProps(data);
  return (data.office.shelf?.also ?? []).flatMap(({ prop, ...box }): ShelfSpot[] => {
    const p = props.find((x) => x.id === prop);
    return p && (p.action.kind === 'toy' || p.action.kind === 'tv') ? [{ prop: p, box }] : [];
  });
}

/** The TV opens when there are trailers to show and a close-up of the set to show them on. Until then its dot says "soon". */
export function tvReady(data: SiteData = site): boolean {
  return data.tv.length > 0 && !!data.office.tv?.plates.day;
}

/** What a prop does when it is pressed. */
export type PropAction =
  | { kind: 'ask'; question: string }
  /** Puts the cursor in the prompt box under the headline. */
  | { kind: 'prompt' }
  | { kind: 'menu' }
  | { kind: 'about' }
  | { kind: 'toy'; slug: string; title: string; href: string }
  | { kind: 'tv' }
  | { kind: 'shelf' }
  | { kind: 'soon' };

export interface OfficeProp extends Pick<Prop, 'id' | 'label' | 'note' | 'x' | 'y' | 'side'> {
  action: PropAction;
}

/**
 * The props as the home page draws them: the TV is a "soon" while there are
 * no trailers, the bookshelf is left out until it is ready, and the dot on you
 * while talk is off.
 */
export function officeProps(data: SiteData = site): OfficeProp[] {
  return data.office.props.flatMap((p): OfficeProp[] => {
    const base = { id: p.id, label: p.label, note: p.note, x: p.x, y: p.y, side: p.side };
    // With talk off there is no one to ask: those dots are left out.
    if (p.ask !== undefined) return data.talk.enabled ? [{ ...base, action: { kind: 'ask', question: p.ask } }] : [];
    if (p.prompt) return data.talk.enabled ? [{ ...base, action: { kind: 'prompt' } }] : [];
    if (p.menu) return [{ ...base, action: { kind: 'menu' } }];
    if (p.about) return [{ ...base, action: { kind: 'about' } }];
    if (p.toy !== undefined) {
      const toy = data.fun.find((m) => m.slug === p.toy)!;
      return [{ ...base, action: { kind: 'toy', slug: toy.slug, title: toy.title, href: `/fun/${toy.slug}/` } }];
    }
    if (p.tv) return [{ ...base, action: tvReady(data) ? { kind: 'tv' } : { kind: 'soon' } }];
    if (p.shelf) return shelfReady(data) ? [{ ...base, action: { kind: 'shelf' } }] : [];
    return [{ ...base, action: { kind: 'soon' } }];
  });
}

const KIND_LABELS: Record<Trailer['kind'], string> = { film: 'Films', show: 'Shows', game: 'Games' };

/**
 * The TV's channels, grouped by kind (in the order each kind first appears)
 * and numbered as they are listed on the page, so "next" always goes down the list.
 */
export function tvGroups(data: SiteData = site): Array<{ label: string; channels: Array<Trailer & { number: number }> }> {
  const kinds = [...new Set(data.tv.map((t) => t.kind))];
  let number = 0;
  return kinds.map((kind) => ({
    label: KIND_LABELS[kind],
    channels: data.tv.filter((t) => t.kind === kind).map((t) => ({ ...t, number: ++number })),
  }));
}

// ── Helpers for templates ────────────────────────────────────────────────────

/** Fun toys to show (not hidden), in file order. */
export function visibleMinis(minis: Mini[] = site.fun): Mini[] {
  return minis.filter((m) => !m.hidden);
}

export function miniHref(mini: Mini): string | undefined {
  return mini.status === 'live' ? `/fun/${mini.slug}/` : undefined;
}

export function visible<T extends { hidden: boolean }>(items: T[]): T[] {
  return items.filter((i) => !i.hidden);
}

export function href(item: { url?: string }): string | undefined {
  return item.url && !isTodo(item.url) ? item.url : undefined;
}

export function isExternal(url: string): boolean {
  return /^https?:\/\//.test(url);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function dateHtml(value: string): string {
  if (isTodo(value)) return '<span class="todo" title="Date to add">20??</span>';
  const [y, m, d] = value.split('-');
  const label = m ? `${d ? `${Number(d)} ` : ''}${MONTHS[Number(m) - 1]} ${y}` : y;
  return `<time datetime="${escape(value)}">${label}</time>`;
}

/** "Feb 2024", "28 Nov 2026", "2019 – now", "Jun 2020 – 2021"; "" for no date at all. Returns HTML. */
export function whenHtml(item: Pick<Item, 'date' | 'start' | 'end'>): string {
  if (item.date) return dateHtml(item.date);
  if (!item.start) return '';
  const start = dateHtml(item.start!);
  return item.end ? `${start} – ${dateHtml(item.end)}` : `${start} – now`;
}

/** Escapes text and turns [label](url) into links. Nothing else. */
export function inline(text: string): string {
  return escape(text).replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => `<a href="${url}">${label}</a>`);
}

/** "Sep 2020" for a Date, matching the YAML date labels. */
export function monthYear(date: Date): string {
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

export function formatPostDate(date: Date): string {
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
