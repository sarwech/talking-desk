// @ts-check
/**
 * Turns the office photographs into what the home page serves.
 *
 *   node scripts/office/build-plates.mjs            every photograph, and the book covers
 *   node scripts/office/build-plates.mjs desk-day   only that one (the others keep their files)
 *   node scripts/office/build-plates.mjs covers     only the book covers
 *
 * For every persona/office/<name>.jpg it writes, into public/office/:
 *
 *   desk-*   (the photograph: desk-day, desk-evening)
 *            <name>-3840.avif  <name>-2560.avif  <name>-1600.avif
 *            <name>-3840.webp  <name>-2560.webp  <name>-1600.webp
 *            <name>-2560.jpg                       (for old browsers)
 *   shelf-*  (the close-up of the bookshelf, fetched only when it is opened)
 *   tv-*     (the close-up of the TV, likewise)
 *            <name>-3840.avif  <name>-1920.avif
 *            <name>-3840.webp  <name>-1920.webp
 *
 * (a narrower picture gets its own width and whichever of those are smaller)
 *
 * and records each picture in src/data/office-plates.json: its size, the
 * widths made, a tiny blurred placeholder (a data URI the page paints before
 * the photograph arrives), its average colour and a short hash of the source
 * (added to the addresses, so a new photograph is never served from a cache).
 *
 * The front covers of the books on the shelf, persona/covers/<slug>.jpg,
 * become public/office/books/<slug>.webp (400 pixels wide at most; the card
 * that shows one is far smaller), with their sizes in
 * src/data/office-covers.json so the page can keep their room for them.
 *
 * Run it again whenever a photograph or a cover changes, and commit what it
 * writes. `sharp` comes with Astro, so there is nothing to install. Where
 * things sit in the photographs (his face, the props, the books) is in
 * persona/site.yaml → office and books.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PERSONA = path.resolve(ROOT, process.env.PERSONA_DIR ?? 'persona');
const SOURCES = path.join(PERSONA, 'office');
const OUT = path.join(ROOT, 'public/office');
const MANIFEST = path.join(ROOT, 'src/data/office-plates.json');
const COVER_SOURCES = path.join(PERSONA, 'covers');
const COVERS_OUT = path.join(OUT, 'books');
const COVER_MANIFEST = path.join(ROOT, 'src/data/office-covers.json');
/** A cover is shown about 150 CSS pixels wide: this is enough for the densest screens. */
const COVER_WIDTH = 400;

/**
 * The sizes made of each kind of picture, widest first (the photograph as shot; the others are
 * for smaller windows), and the width of the JPEG for browsers with neither AVIF nor WebP.
 */
const KINDS = [
  { match: /^(shelf|tv)-/, widths: [3840, 1920], jpeg: 0 },
  { match: /./, widths: [3840, 2560, 1600], jpeg: 2560 },
];
/** The placeholder: this many pixels wide, upscaled (and so blurred) by the browser. */
const PLACEHOLDER_WIDTH = 32;

const hex = (/** @type {number[]} */ rgb) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const kb = (/** @type {number} */ bytes) => `${(bytes / 1024).toFixed(0)} KB`;

/** @param {string} file */
async function build(file) {
  const name = path.basename(file, '.jpg');
  const source = await readFile(path.join(SOURCES, file));
  const meta = await sharp(source).metadata();
  const { width, height } = meta;
  if (!width || !height) throw new Error(`${file}: not an image sharp can read`);
  const kind = KINDS.find((k) => k.match.test(name)) ?? KINDS[KINDS.length - 1];
  const WIDTHS = kind.widths;
  // Never enlarged: a picture narrower than the widest size is kept at its own width.
  const widths = [...new Set([Math.min(width, WIDTHS[0]), ...WIDTHS.filter((w) => w < width)])];

  // Old sizes of this picture (a re-shoot may be narrower) go first.
  for (const old of await readdir(OUT)) {
    if (new RegExp(`^${name}-\\d+\\.(avif|webp|jpg)$`).test(old)) await rm(path.join(OUT, old));
  }

  /** @type {[string, number][]} */
  const written = [];
  const save = async (/** @type {string} */ to, /** @type {import('sharp').Sharp} */ image) => {
    const info = await image.toFile(path.join(OUT, to));
    written.push([to, info.size]);
  };
  for (const w of widths) {
    const resized = () => sharp(source).resize({ width: w, kernel: 'lanczos3', withoutEnlargement: true });
    // The widest is shown on dense screens, where a little less quality does not show.
    await save(`${name}-${w}.avif`, resized().avif({ quality: w >= WIDTHS[0] ? 56 : 66, effort: 6 }));
    await save(`${name}-${w}.webp`, resized().webp({ quality: w >= WIDTHS[0] ? 74 : 80, effort: 6, smartSubsample: true }));
  }
  const fallbackWidth = kind.jpeg ? Math.min(kind.jpeg, widths[0]) : 0;
  if (fallbackWidth) {
    await save(
      `${name}-${fallbackWidth}.jpg`,
      sharp(source).resize({ width: fallbackWidth, kernel: 'lanczos3', withoutEnlargement: true }).jpeg({ quality: 76, mozjpeg: true }),
    );
  }

  const tiny = await sharp(source)
    .resize({ width: PLACEHOLDER_WIDTH, kernel: 'cubic' })
    .blur(1)
    .webp({ quality: 50, effort: 6 })
    .toBuffer();
  // sharp's stats() reads the file it was given, whatever was asked of it since: cut the piece out first.
  const mean = async (/** @type {import('sharp').Region} */ region) => {
    const piece = await sharp(source).extract(region).png().toBuffer();
    return hex((await sharp(piece).stats()).channels.slice(0, 3).map((c) => c.mean));
  };
  // The strip behind the top bar, left and right: what its words are read against.
  const strip = (/** @type {number} */ left) =>
    mean({ left: Math.round(left * width), top: 0, width: Math.round(0.3 * width), height: Math.round(0.08 * height) });

  console.log(`${file}  ${width} x ${height}`);
  for (const [to, size] of written) console.log(`  public/office/${to.padEnd(22)} ${kb(size).padStart(8)}`);
  console.log(`  placeholder ${tiny.length} bytes`);

  return {
    key: `/office/${name}`,
    entry: {
      width,
      height,
      widths: [...widths].sort((a, b) => a - b),
      // 0: no JPEG is made of this one.
      fallback: fallbackWidth,
      hash: createHash('sha256').update(source).digest('hex').slice(0, 8),
      colour: await mean({ left: 0, top: 0, width, height }),
      topLeft: await strip(0),
      topRight: await strip(0.7),
      placeholder: `data:image/webp;base64,${tiny.toString('base64')}`,
    },
  };
}

/** Every front cover, as a WebP no wider than COVER_WIDTH, and the list of them with their sizes. */
async function buildCovers() {
  const files = (await readdir(COVER_SOURCES).catch(() => [])).filter((f) => f.endsWith('.jpg')).sort();
  await rm(COVERS_OUT, { recursive: true, force: true });
  /** @type {Record<string, { width: number, height: number, hash: string }>} */
  const covers = {};
  if (files.length) await mkdir(COVERS_OUT, { recursive: true });
  let bytes = 0;
  for (const file of files) {
    const slug = path.basename(file, '.jpg');
    const source = await readFile(path.join(COVER_SOURCES, file));
    const info = await sharp(source)
      .resize({ width: COVER_WIDTH, kernel: 'lanczos3', withoutEnlargement: true })
      .webp({ quality: 82, effort: 6, smartSubsample: true })
      .toFile(path.join(COVERS_OUT, `${slug}.webp`));
    bytes += info.size;
    covers[`/office/books/${slug}.webp`] = { width: info.width, height: info.height, hash: createHash('sha256').update(source).digest('hex').slice(0, 8) };
    console.log(`  public/office/books/${`${slug}.webp`.padEnd(30)} ${String(info.width).padStart(3)} x ${info.height}  ${kb(info.size).padStart(6)}`);
  }
  await writeFile(COVER_MANIFEST, `${JSON.stringify(covers, null, 2)}\n`);
  console.log(`${files.length} covers, ${kb(bytes)}; ${path.relative(ROOT, COVER_MANIFEST)} written.`);
}

/** The size of everything under a folder. @param {string} dir @returns {Promise<number>} */
async function sizeOf(dir) {
  let sum = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    sum += entry.isDirectory() ? await sizeOf(full) : (await stat(full)).size;
  }
  return sum;
}

await mkdir(OUT, { recursive: true });
const all = (await readdir(SOURCES)).filter((f) => f.endsWith('.jpg')).sort();
if (!all.length) throw new Error(`no photographs in ${path.relative(ROOT, SOURCES)}`);
const args = process.argv.slice(2);
const asked = args.filter((n) => n !== 'covers').map((n) => `${n.replace(/\.jpg$/, '')}.jpg`);
for (const file of asked) if (!all.includes(file)) throw new Error(`no ${file} in ${path.relative(ROOT, SOURCES)}`);

if (asked.length || !args.length) {
  /** @type {Record<string, object>} */
  let manifest = {};
  if (asked.length) {
    // Only some: the rest keep their entries, as long as their photographs are still there.
    const before = JSON.parse(await readFile(MANIFEST, 'utf8').catch(() => '{}'));
    for (const [key, entry] of Object.entries(before)) if (all.includes(`${path.basename(key)}.jpg`)) manifest[key] = entry;
  }
  for (const file of asked.length ? asked : all) {
    const { key, entry } = await build(file);
    manifest[key] = entry;
  }
  manifest = Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b)));
  await writeFile(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`\n${path.relative(ROOT, MANIFEST)} written.`);
}
if (args.includes('covers') || !args.length) await buildCovers();
console.log(`\npublic/office/ holds ${kb(await sizeOf(OUT))} in all.`);
