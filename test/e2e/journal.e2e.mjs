/**
 * Browser check of the journal (/fun/journal/) against the production server
 * (server.mjs, so the real CSP), in Chromium, with a journal folder of its own.
 * No keys, no network: notes wait for approval (JOURNAL_MODERATION=queue; the
 * site's default lets a note go up by itself after five minutes), and the owner's
 * page approves them with a token made up here. Nothing is pressed to keep a
 * note: it saves itself, so the checks write and then wait for the journal to
 * have it.
 *
 * Nothing on the journal is the site's own words: what is to be seen is the
 * book and what visitors put in it. The checks hold it to that twice over: the
 * words to be seen on the page (in the HTML), and every word written onto a
 * canvas (the book's pages), are the visitors' and nothing else.
 *
 *   npm run build
 *   node test/e2e/journal.e2e.mjs [--dir .] [--port 4790] [--out test-results/journal-e2e] [--only book,write,...] [--shots] [--gl]
 *
 *   --dir <path>   where server.mjs and dist/ are (default: the project)
 *   --only <list>  book,flat,write,keys,draw,save,phone,limit,owner,fun
 *   --shots        also save screenshots to --out
 *   --gl           draw WebGL with the machine's own GL (ANGLE on EGL: Mesa's llvmpipe where there is
 *                  no GPU) instead of Chromium's SwiftShader, which is much slower at the book
 *
 * What it checks:
 *   book   the 3D journal opens on an empty journal with nothing written anywhere (no title, no
 *          hints, no words on his page or on the blank one), pages turn with the keys and are read
 *          out; notes in the journal, from before notes were written on the page and since, are
 *          their writers' words and drawings and nothing more (no dates); on its own page it lies
 *          over the blurred, darkened office, as it does opened from the desk on the home page,
 *          with the same way back
 *   flat   ?flat: the field and the list, with no words of the page's own and no button; what is
 *          turned down is said (to screen readers) and shown (the field turns red); a note saves
 *          itself, can be changed, and is taken out when the field is emptied; a note left the old
 *          way (handed in) still shows as waiting, to a screen reader
 *   write  a click on "Your page" puts the caret there (the pencil at it, the field with the keys),
 *          and what is typed is written from there; Enter is a new line; a click on bare paper
 *          starts words there, and a click on words puts the caret among them; Esc puts the
 *          keyboard away; the note is sent once and then saved again as it changes; words the
 *          journal turns down get a red line and stay to be mended; rubbed out, the note leaves
 *          the queue
 *   keys   the book has the keys as soon as it opens, here and opened in place on the home page:
 *          Enter, or a letter, starts writing at the top of a blank "Your page" (turning back to it
 *          if need be) or at the end of the words written last; Enter in the words is a new line,
 *          up to the lines a note may have; words wrap before the edge of the page
 *   draw   a drag on "Your page" is a pencil line (and the pencil follows it); a click writes, and a
 *          press held still is a dot; Ctrl+Z takes a line back; the drawing saves itself with the
 *          note, waits for approval, is on "Your page" after a reload and in the journal once
 *          glued in; a drag on anyone else's page turns it and draws nothing; the edge of "Your
 *          page" still turns it
 *   save   the pencil beside the book starts writing; left alone, the note goes on its own;
 *          written on, it is saved again; written and left at once, it goes as the page goes (and
 *          is one note when the page comes back, a first save too); when the journal cannot be
 *          reached the page says so (to screen readers) and tries again; a note glued in while
 *          still being changed is in the journal as the owner saw it
 *   phone  one page at a time, with nothing written around it; a tap on "Your page" puts the caret
 *          where it was (the cursor in the field, so the keyboard comes up), clear of the keyboard,
 *          and a tap off the book puts the keyboard away; a finger draws (down the page too, where
 *          a swipe would scroll), and its edge turns it; so does a quick, level swipe across it,
 *          which draws nothing, while a slow one draws
 *   limit  three notes a day from one address, then a friendly no; changing a note is not a new
 *          one, and taking one out gives its place back
 *   owner  /fun/journal/admin/: a wrong token, the right one, glue one in, turn one down (and
 *          the drawing of a note that has one is there to be judged); a note changed after the
 *          page showed it is not glued in unseen; the pages that wrote them then find one in the
 *          journal and the other gone
 *   fun    the Fun carousel's card is live, with the journal turning its own pages
 *
 * Exits non-zero if any check fails.
 */
import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const { values: args } = parseArgs({
  options: {
    dir: { type: 'string', default: ROOT },
    port: { type: 'string', default: '4790' },
    out: { type: 'string', default: path.join(ROOT, 'test-results/journal-e2e') },
    only: { type: 'string' },
    shots: { type: 'boolean', default: false },
    gl: { type: 'boolean', default: false },
  },
});
const BASE = `http://127.0.0.1:${args.port}`;
const OUT = path.resolve(args.out);
const DATA = path.join(OUT, 'journal-data');
const TOKEN = 'journal-e2e-admin-token';
const want = (name) => !args.only || args.only.split(',').includes(name);

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

// ── Server ───────────────────────────────────────────────────────────────────

/** Starts the site with an empty journal. `perIp`: notes one address may leave a day. */
async function startServer(perIp) {
  await rm(DATA, { recursive: true, force: true });
  await mkdir(DATA, { recursive: true });
  const scrub = /^(ANTHROPIC_|CLAUDE_|ELEVENLABS_|CUSTOM_LLM_|SESSION_SECRET|SITE_ORIGINS|TALK_|JOURNAL_|PORT$|HOST$)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !scrub.test(k)));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: path.resolve(args.dir),
    env: {
      ...env,
      NODE_ENV: 'production',
      ASTRO_NODE_AUTOSTART: 'disabled',
      // The site itself, whatever teaser.json says: these checks are of what is behind the curtain.
      TEASER: 'off',
      PORT: args.port,
      HOST: '127.0.0.1',
      SESSION_SECRET: 'journal-e2e-session-secret-0123456789abcdef',
      SITE_ORIGINS: BASE,
      JOURNAL_DIR: DATA,
      JOURNAL_ADMIN_TOKEN: TOKEN,
      // Every note waits for the owner (the default, open, would let one go up by itself after five minutes).
      JOURNAL_MODERATION: 'queue',
      JOURNAL_PER_IP_DAILY: String(perIp),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(`server exited:\n${logs.join('')}\n(did you run \`npm run build\`?)`);
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return child;
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server did not start:\n${logs.join('')}`);
}

const admin = (init) => fetch(`${BASE}/api/journal/admin/entries/`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } });
const queue = async () => (await admin()).json();
const publicList = async () => (await fetch(`${BASE}/api/journal/entries/`)).json();
/** Leaves a note straight through the API, as a page would (`note`: its words, as a message or as blocks, and a drawing, if any), and, if asked, glues it in. */
async function leave(note, approve = true) {
  const res = await fetch(`${BASE}/api/journal/entries/`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(note) });
  const body = await res.json();
  if (res.status !== 201) throw new Error(`could not leave ${JSON.stringify(note).slice(0, 60)}: ${res.status} ${JSON.stringify(body)}`);
  if (approve) await admin({ method: 'POST', body: JSON.stringify({ id: body.entry.id, action: 'approve' }) });
  return body.entry.id;
}

// ── Pages ────────────────────────────────────────────────────────────────────

const BROWSER_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k)));

function instrument() {
  window.__csp = [];
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  // Every word written onto a canvas, in order, and the size of the canvas: the book's pages are drawn on
  // canvases, so this is every word on them.
  window.__inked = [];
  const fillText = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
    window.__inked.push({ text: String(text), w: this.canvas.width, h: this.canvas.height });
    return fillText.call(this, text, ...rest);
  };
}

async function open(browser, options = { viewport: { width: 1280, height: 800 } }) {
  const context = await browser.newContext(options);
  await context.addInitScript(instrument);
  const page = await context.newPage();
  const errors = [];
  // What the page sends to the journal: a note's first save (POST), and the same note saved again (PUT).
  const posts = [];
  const puts = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  page.on('request', (r) => {
    if (!r.url().includes('/api/journal/entries/')) return;
    if (r.method() === 'POST') posts.push(r.postDataJSON());
    if (r.method() === 'PUT') puts.push(r.postDataJSON());
  });
  let cdp = null;
  return {
    context,
    page,
    posts,
    puts,
    /** The page's DevTools session, for input with times of its own. */
    cdp: async () => (cdp ??= await context.newCDPSession(page)),
    shot: async (name) => {
      if (args.shots) await page.screenshot({ path: path.join(OUT, `${name}.png`) });
    },
    /** The journal in 3D, settled. */
    book: async (query = '') => {
      await page.goto(`${BASE}/fun/journal/${query}`, { waitUntil: 'load' });
      await page.waitForSelector('[data-journal][data-mode="3d"]', { timeout: 30_000 });
      await page.waitForTimeout(1200);
    },
    live: () => page.locator('[data-live]').textContent(),
    /** Waits until the live region says something matching. */
    said: (pattern) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector('[data-live]').textContent), pattern.source, { timeout: 15_000 }),
    clean: async (tag, also) => {
      const csp = await page.evaluate(() => window.__csp);
      // A 4xx the check asked for (a note turned down, a wrong token, a note that changed or was glued in meanwhile)
      // is logged by the browser as a failed resource. `also`: whatever else this check brought about on purpose.
      const real = errors.filter((e) => !/Failed to load resource: the server responded with a status of (401|409|422|429)/.test(e) && !also?.test(e));
      check(`${tag}: no console errors, no policy violations`, real.length === 0 && csp.length === 0, [...real, ...csp].slice(0, 4).join(' | '));
    },
    close: () => context.close(),
  };
}

/** The field the visitor's words are typed into (out of sight while the book is up). */
const FIELD = '[data-field="words"]';
const writing = (page) => page.evaluate(() => 'writing' in document.querySelector('[data-journal]').dataset);
const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('journal:v1') ?? '{"mine":[]}'));
/** Where a point of "Your page" is on the screen. */
const point = (page, x, y) => page.evaluate(([px, py]) => window.__journal.point(px, py), [x, y]);
/**
 * Waits until the view has stopped moving: a point of the page is where it was a frame of the book ago. (The book is
 * drawn in software here, at whatever pace the machine allows: two looks with no frame between them prove nothing.)
 */
async function settled(page) {
  const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  let last = null;
  for (let i = 0; i < 60; i++) {
    const now = await point(page, 500, 700);
    if (last && Math.hypot(now.x - last.x, now.y - last.y) < 0.4) return;
    last = now;
    await frame();
    await page.waitForTimeout(100);
  }
}

/** How the saving of the visitor's note stands: {id, saved, saving, settled} (src/scripts/journal/ui.ts). */
const noteOf = (page) => page.evaluate(() => window.__journal.note());
/** Waits until the journal has the note as it is on the page. Nothing is pressed for that: it goes when the writing pauses. */
const kept = (page, timeout = 25_000) => page.waitForFunction(() => window.__journal.note().saved, null, { timeout });
/** Waits until nothing is on its way and nothing is waiting to go: the note is saved, or was turned down, or there is none. */
const quiet = (page, timeout = 25_000) => page.waitForFunction(() => window.__journal.note().settled, null, { timeout });
/** Whether the note is on the server as it stands (nothing on the page shows it: this is for screen readers, and for these checks). */
const marked = (page) => page.evaluate(() => document.querySelector('[data-journal]').hasAttribute('data-saved'));
/** Asks until `fn` says yes (the server, about something a page has just sent). */
async function until(fn, timeout = 15_000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
}

/**
 * The words to be seen on a page (or in a frame): every bit of text that is drawn on the screen,
 * inside the window, and not hidden, transparent, clipped away or out of sight for screen readers
 * only. A field's typed words are not text of the page, and neither is a canvas's.
 */
const seenWords = (where) =>
  where.evaluate(() => {
    const out = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const text = n.textContent.replace(/\s+/g, ' ').trim();
      const el = n.parentElement;
      if (!text || !el || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(el.tagName)) continue;
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
      // Clipped to nothing on the way up (out of sight for all but screen readers).
      let clipped = false;
      for (let a = el; a && !clipped; a = a.parentElement) {
        const style = getComputedStyle(a);
        const box = a.getBoundingClientRect();
        clipped = (style.clipPath !== 'none' && /inset\(50%/.test(style.clipPath)) || (style.overflow !== 'visible' && (box.width < 2 || box.height < 2));
      }
      if (!clipped) out.push(text);
    }
    return out;
  });
/** The way back to the home page, top left: the site's, not the journal's (OverRoom.astro). The one thing on the page that is written there. */
const WAY_BACK = 'Back to my desk';
/**
 * Every word written onto a canvas so far (instrument). `pages`: only those on the journal's pages (1000 × 1400,
 * src/scripts/journal/pages.ts), where other things on the page (the Fun page's other toys) write words of their own.
 */
const inked = (where, pages = false) => where.evaluate((only) => window.__inked.filter((t) => !only || (t.w === 1000 && t.h === 1400)).map((t) => t.text), pages);
/** Are these words all from what visitors wrote? (A line of their words may be written in parts.) */
const theirs = (words, wrote) => words.every((w) => wrote.some((t) => t.includes(w)));

// ── Writing, drawing, and looking at what was written and drawn ──────────────

/** The words of the note being made on "Your page", each where it was begun (null: no note). */
const wordsOf = (page) => page.evaluate(() => window.__journal.words());
/** Which block the keyboard is writing, and where the caret is in it (null: the keyboard is away). */
const typingOf = (page) => page.evaluate(() => window.__journal.typing());
/** The strokes of the note being made on "Your page" (null: no note). */
const inkOf = (page) => page.evaluate(() => window.__journal.ink());
/** Where the pencil is on the screen: {tip, end, width, inHand}. */
const pencilOf = (page) => page.evaluate(() => window.__journal.pencil());
/** What has the keyboard: a field's name, 'stage', or a tag name. */
const focused = (page) => page.evaluate(() => document.activeElement?.dataset?.field ?? (document.activeElement?.hasAttribute('data-stage') ? 'stage' : document.activeElement?.tagName));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
/** A tap at y puts the first line's baseline this far below it (page pixels): the tap is in the middle of the letters (pages.ts). */
const DROP = 14;
/** Where words go that were given no place: the top left of the page (pages.ts, FIRST). */
const FIRST = { x: 92, y: 150 };
/** Is a block of words where a tap at (x, y) begins one (a screen pixel is two or three page pixels here)? */
const begunAt = (b, x, y, slack = 6) => !!b && Math.abs(b.x - x) <= slack && Math.abs(b.y - (y + DROP)) <= slack;

/** Waits until the pencil has stopped moving (`inHand`: and is on the page, or back beside the book). */
async function pencilStill(page, inHand) {
  let last = null;
  for (let i = 0; i < 80; i++) {
    const now = await pencilOf(page);
    if (last && now.inHand === inHand && dist(now.tip, last.tip) < 0.4 && dist(now.end, last.end) < 0.4) return now;
    last = now;
    await page.waitForTimeout(200);
  }
  return last;
}

/**
 * Puts the mouse on a point of "Your page" (page pixels). The book leans a little towards the
 * pointer, so the point moves as the pointer nears it: look again until it is under the pointer.
 */
async function aim(page, x, y) {
  let at = await point(page, x, y);
  for (let i = 0; i < 4; i++) {
    await page.mouse.move(at.x, at.y);
    await settled(page);
    const now = await point(page, x, y);
    if (dist(now, at) < 0.5) break;
    at = now;
  }
  return at;
}

/**
 * A click on a point of "Your page" (page pixels), aimed first. The button is down for `held` seconds by
 * its own clock: a click is a moment, however long this machine takes over a frame of the book, and a
 * press held still is a dot.
 */
async function clickAt(p, x, y, held = 0.05) {
  const at = await aim(p.page, x, y);
  const cdp = await p.cdp();
  const t0 = Date.now() / 1000;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1, timestamp: t0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1, timestamp: t0 + held });
  return at;
}

/**
 * Presses the mouse on the first of some points of "Your page" (page pixels) and drags through the
 * rest. `hold`: the button stays down. (Few points, and two steps between them: the book is drawn in
 * software here, and every move of the pointer waits for a frame.)
 */
async function drawMouse(page, pts, { hold = false } = {}) {
  await aim(page, ...pts[0]);
  await page.mouse.down();
  for (const [x, y] of pts.slice(1)) {
    const at = await point(page, x, y);
    await page.mouse.move(at.x, at.y, { steps: 2 });
  }
  if (!hold) await page.mouse.up();
}

/** The same with a finger: touch events, as a phone sends them (`cdp`: the page's DevTools session). */
async function drawFinger(cdp, page, pts) {
  const first = await point(page, ...pts[0]);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: first.x, y: first.y }] });
  for (const [x, y] of pts.slice(1)) {
    const at = await point(page, x, y);
    // A few steps between the points, as a finger would make.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x, y: at.y }] });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/**
 * A finger straight across "Your page" from one point to another (page pixels), in `steps` moves `ms`
 * apart by the finger's own clock: as quick or as slow as asked, however long this machine takes over
 * each frame of the book (it is drawn in software here, more slowly than any finger moves).
 */
async function swipeFinger(cdp, page, from, to, { steps = 5, ms = 40 } = {}) {
  const a = await point(page, ...from);
  const b = await point(page, ...to);
  const t0 = Date.now() / 1000;
  const at = (k) => t0 + (k * ms) / 1000;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a.x, y: a.y }], timestamp: at(0) });
  for (let k = 1; k <= steps; k++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps }], timestamp: at(k) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], timestamp: at(steps + 1) });
}

/** A tap of a finger on the screen, its touch events stamped with their own times (a tap is a moment, however slow this machine). */
async function tapFinger(cdp, at) {
  const t0 = Date.now() / 1000;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }], timestamp: t0 });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], timestamp: t0 + 0.06 });
}

/** How far a point is from a line through points [[x, y], …]. */
function offLine(line, x, y) {
  let best = Infinity;
  for (let i = 0; i + 1 < line.length; i++) {
    const [ax, ay] = line[i];
    const [bx, by] = line[i + 1];
    const len = (bx - ax) ** 2 + (by - ay) ** 2;
    const t = len ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / len)) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay)));
  }
  return best;
}

/**
 * A kept stroke (flat whole numbers, page pixels) is the line that was drawn: every point of it
 * within `slack` of that line, and it reaches both of its ends. (A screen pixel is two or three
 * page pixels here.)
 */
function follows(stroke, line, slack = 16) {
  if (!Array.isArray(stroke) || stroke.length < 4 || stroke.some((v) => !Number.isInteger(v))) return false;
  for (let i = 0; i < stroke.length; i += 2) if (offLine(line, stroke[i], stroke[i + 1]) > slack) return false;
  const reach = (p, x, y) => Math.hypot(p[0] - x, p[1] - y) <= slack;
  return reach(line[0], stroke[0], stroke[1]) && reach(line.at(-1), stroke.at(-2), stroke.at(-1));
}

/** A screenshot as pixels (CSS pixels, whatever the screen's density). Playwright's PNGs: 8 bits a channel, RGB or RGBA, not interlaced. */
async function pixels(page) {
  const png = await page.screenshot({ scale: 'css' });
  let off = 8;
  let width = 0;
  let height = 0;
  let bpp = 3;
  const idat = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('latin1', off + 4, off + 8);
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || (data[9] !== 2 && data[9] !== 6) || data[12] !== 0) throw new Error('screenshot: a PNG this check cannot read');
      bpp = data[9] === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const data = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? data[y * stride + x - bpp] : 0;
      const b = y ? data[(y - 1) * stride + x] : 0;
      const c = y && x >= bpp ? data[(y - 1) * stride + x - bpp] : 0;
      const pa = Math.abs(b - c);
      const pb = Math.abs(a - c);
      const pc = Math.abs(a + b - 2 * c);
      const predicted = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0;
      data[y * stride + x] = (raw[line + x] + predicted) & 255;
    }
  }
  const at = (x, y) => {
    const i = Math.round(y) * stride + Math.round(x) * bpp;
    return [data[i], data[i + 1], data[i + 2]];
  };
  return {
    width,
    height,
    at,
    /** How many pixels in a box are the green of the pencil's shaft (nothing else in the journal is green). */
    green(box) {
      let n = 0;
      for (let y = Math.max(0, Math.floor(box.y0)); y <= Math.min(height - 1, Math.ceil(box.y1)); y++) {
        for (let x = Math.max(0, Math.floor(box.x0)); x <= Math.min(width - 1, Math.ceil(box.x1)); x++) {
          const [r, g, b] = at(x, y);
          if (g > r + 12 && g > b + 4 && g < 190) n++;
        }
      }
      return n;
    },
    /** How many pixels in a box are the red of a line under words that were turned down (the ribbon, the only other red, is not on the page). */
    red(box) {
      let n = 0;
      for (let y = Math.max(0, Math.floor(box.y0)); y <= Math.min(height - 1, Math.ceil(box.y1)); y++) {
        for (let x = Math.max(0, Math.floor(box.x0)); x <= Math.min(width - 1, Math.ceil(box.x1)); x++) {
          const [r, g, b] = at(x, y);
          if (r > 110 && r > g + 45 && r > b + 50) n++;
        }
      }
      return n;
    },
    /** The darkest a pixel gets within `reach` of a point (0–255): a pencil line through it shows as a dip. */
    darkest(p, reach = 2) {
      let low = 255;
      for (let y = Math.round(p.y) - reach; y <= Math.round(p.y) + reach; y++) {
        for (let x = Math.round(p.x) - reach; x <= Math.round(p.x) + reach; x++) {
          if (x < 0 || y < 0 || x >= width || y >= height) continue;
          const [r, g, b] = at(x, y);
          low = Math.min(low, (r * 299 + g * 587 + b * 114) / 1000);
        }
      }
      return low;
    },
  };
}

/** The part of the screen a box of "Your page" (page pixels) takes up. */
async function screenBox(page, x0, y0, x1, y1) {
  const corners = await Promise.all([point(page, x0, y0), point(page, x1, y0), point(page, x0, y1), point(page, x1, y1)]);
  return { x0: Math.min(...corners.map((c) => c.x)), y0: Math.min(...corners.map((c) => c.y)), x1: Math.max(...corners.map((c) => c.x)), y1: Math.max(...corners.map((c) => c.y)) };
}

const circle = (cx, cy, r, n = 24, from = 0, to = Math.PI * 2) => Array.from({ length: n + 1 }, (_, i) => [cx + Math.cos(from + ((to - from) * i) / n) * r, cy + Math.sin(from + ((to - from) * i) / n) * r]);


// ── Checks ───────────────────────────────────────────────────────────────────

async function book(browser) {
  const p = await open(browser);
  const { page } = p;
  const empty = await publicList();
  check('book: a new journal is empty', empty.entries.length === 0 && empty.total === 0 && empty.next === null, JSON.stringify(empty));
  await p.book();
  const drawn = await page.evaluate(() => {
    const c = document.querySelector('[data-canvas]');
    const gl = c.getContext('webgl2') ?? c.getContext('webgl');
    const h1 = document.querySelector('h1');
    return { w: c.width, h: c.height, lost: gl?.isContextLost() ?? true, hiddenForm: getComputedStyle(document.querySelector('.jr-flat')).opacity, h1: h1.textContent.trim(), h1Size: Math.round(h1.getBoundingClientRect().width), scroll: document.documentElement.scrollHeight > innerHeight + 1 };
  });
  check('book: the 3D journal is up, the plain one out of sight, and nothing scrolls; its title is there for screen readers, not to be seen', drawn.w > 300 && !drawn.lost && drawn.hiddenForm === '0' && drawn.h1 === 'Journal' && drawn.h1Size <= 1 && !drawn.scroll, JSON.stringify(drawn));
  await settled(page);
  const seen = await seenWords(page);
  check('book: nothing is written on the page but the way back: no title, and no line under the book saying what to do', seen.join('|') === WAY_BACK, seen.join(' | '));
  const blank = await inked(page);
  check('book: and nothing is written on its pages: his page, the blank one to write on and the end are drawings and paper, with no page numbers', blank.length === 0, blank.slice(0, 8).join(' | '));
  await p.shot('book-open');

  // On its own page it looks as it does opened from the desk on the home page: the office behind it,
  // pushed in on the journal's place on the desk, blurred and darkened, whatever the theme.
  const look = await page.evaluate(() => {
    const img = document.querySelector('.behind img');
    const back = document.querySelector('a.over-room-back');
    const style = getComputedStyle(img);
    const box = back.getBoundingClientRect();
    const pic = img.getBoundingClientRect();
    return {
      over: document.documentElement.classList.contains('over-room'),
      dark: getComputedStyle(document.documentElement).getPropertyValue('--dark').trim(),
      theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      loaded: img.complete && img.naturalWidth > 0,
      src: new URL(img.currentSrc).pathname,
      filter: style.filter,
      transform: style.transform,
      covers: pic.left <= 0 && pic.top <= 0 && pic.right >= innerWidth && pic.bottom >= innerHeight,
      body: getComputedStyle(document.body).backgroundColor,
      ground: getComputedStyle(document.documentElement).backgroundColor,
      topbar: !!document.querySelector('.topbar'),
      back: { text: back.textContent.trim(), href: back.getAttribute('href'), x: Math.round(box.left), y: Math.round(box.top), shown: box.width > 0 && getComputedStyle(back).display !== 'none' },
    };
  });
  check('book: on its own page the journal lies over the office, pushed in, blurred and darkened as behind a toy on the home page', look.over && look.loaded && /^\/office\/desk-day-\d+\.(avif|webp|jpg)$/.test(look.src) && look.filter === 'blur(9px) brightness(0.5) saturate(0.9)' && /^matrix\(2\.1, 0, 0, 2\.1,/.test(look.transform) && look.covers && /rgba\(0, 0, 0, 0\)|transparent/.test(look.body) && look.ground === 'rgb(42, 29, 20)', JSON.stringify({ ...look, back: undefined }));
  check("book: dark whatever the theme (here the visitor's is light), and no bar across the top", look.theme === 'light' && look.dark === '1' && !look.topbar, JSON.stringify({ dark: look.dark, topbar: look.topbar }));
  check('book: and the same way back, top left: "Back to my desk", a link to the home page', look.back.shown && look.back.text === WAY_BACK && look.back.href === '/' && look.back.x < 60 && look.back.y < 40, JSON.stringify(look.back));

  // Three notes in the journal: one from before notes were written on the page (a line, a name and a place), one
  // written on the page since (its words where they were put, signed by its writer in words, and a drawing), and
  // another from before. The next spread has them.
  const ANA = 'Hello from Lisbon! Building a tiny app that tells you when the surf is good.';
  const SAM = 'Greetings from a very rainy Vancouver.';
  const PRIYA = 'Learning to code at 41. Your story gave me a push. Thank you.';
  await leave({ message: ANA, name: 'Ana', from: 'Lisbon' });
  await leave({ blocks: [{ x: 120, y: 220, text: SAM }, { x: 560, y: 900, text: '— Sam' }], ink: [[200, 500, 400, 700, 600, 500]] });
  await leave({ message: PRIYA, name: 'Priya', from: 'Leeds' });
  await p.book();
  const stage = page.locator('[data-stage]');
  await stage.focus();
  await stage.press('ArrowRight');
  await p.said(/Learning to code at 41/);
  const said = await p.live();
  check('book: the right arrow turns the page, and the new pages are read out, with when each was written', /Priya, Leeds, \d+ \w+ 20\d\d/.test(said) && /Vancouver\.\n— Sam \(with a drawing\), \d+ \w+ 20\d\d/.test(said) && /Ana, Lisbon/.test(said), said.slice(0, 200));
  await page.waitForTimeout(1300);
  await settled(page);
  const words = await inked(page);
  check(
    'book: what is written on those pages is what their writers wrote, and nothing more: their words (a note written on the page, as it was put there), and a signature where they signed (no dates)',
    words.length > 0 && theirs(words, [ANA, '— Ana, Lisbon', SAM, '— Sam', PRIYA, '— Priya, Leeds']) && words.includes('— Ana, Lisbon') && words.includes(SAM) && words.includes('— Sam'),
    words.join(' | ').slice(0, 300),
  );
  check('book: and around the book, still nothing', (await seenWords(page)).join('|') === WAY_BACK);
  await p.shot('book-entries');
  await stage.press('ArrowLeft');
  await p.said(/My journal\./);
  check('book: the left arrow turns back to his page and "Your page", which are read out as what they are', /Your page, blank/.test(await p.live()), await p.live());
  const list = await page.locator('[data-list] li').count();
  check('book: the same notes are in the page as a list, for screen readers', list === 3, `${list} items`);
  await p.clean('book');
  await p.close();
}

async function flat(browser) {
  const p = await open(browser);
  const { page } = p;
  const plain = async () => {
    await page.goto(`${BASE}/fun/journal/?flat`, { waitUntil: 'load' });
    await page.waitForSelector('[data-journal][data-mode="flat"]');
  };
  const words = () => page.inputValue(FIELD);
  await plain();
  const shown = await page.evaluate(() => {
    const field = document.querySelector('[data-field="words"]');
    return {
      form: getComputedStyle(document.querySelector('.jr-flat')).opacity,
      stage: getComputedStyle(document.querySelector('[data-stage]')).display,
      font: getComputedStyle(document.querySelector('.jr-flat')).fontFamily,
      max: field.maxLength,
      placeholder: field.placeholder,
      label: field.labels[0]?.textContent.trim() ?? '',
      fields: document.querySelectorAll('.jr-form [data-field]:not([data-field="website"])').length,
      buttons: document.querySelectorAll('.jr-form button, .jr-form [type="submit"]').length,
    };
  });
  check('flat: the field and the list are the page, in handwriting, and there is no canvas', shown.form === '1' && shown.stage === 'none' && /Caveat|Journal Hand/.test(shown.font) && shown.max === 280, JSON.stringify(shown));
  check('flat: one field for anything at all (no name and place to fill in), nothing to press, and no words of the page\'s own: the label is for screen readers', shown.fields === 1 && shown.buttons === 0 && shown.placeholder === '' && shown.label.length > 0 && (await seenWords(page)).join('|') === WAY_BACK, JSON.stringify({ ...shown, seen: await seenWords(page) }));

  for (const [text, why] of [
    ['Visit my shop at cheapstuff.com', 'No links or web addresses, please.'],
    ['Call me on 07700 900 123', 'No emails, phone numbers or handles, please.'],
  ]) {
    await page.fill(FIELD, text);
    const told = await page.waitForFunction((w) => document.querySelector('[data-note]').textContent === w, why, { timeout: 20_000 }).then(() => true, () => false);
    const red = await page.evaluate(() => {
      const field = document.querySelector('[data-field="words"]');
      return { invalid: field.getAttribute('aria-invalid'), outline: getComputedStyle(field).outlineColor };
    });
    check(`flat: "${text}" is turned down: said to a screen reader, the field turns red, the words stay in it, and nothing of them is kept`, told && red.invalid === 'true' && red.outline === 'rgb(168, 67, 47)' && (await words()) === text && !(await marked(page)) && (await queue()).pending.length === 0 && (await seenWords(page)).join('|') === WAY_BACK, JSON.stringify(red));
  }

  // Anything at all (a name, if they like, as words): it goes on its own.
  const NOTE = 'Hello from the flat page.\n— Flo, Bristol';
  await page.fill(FIELD, NOTE);
  check('flat: words that are being mended are no longer red, and what was wrong with them is no longer said', (await page.getAttribute(FIELD, 'aria-invalid')) === null && (await page.locator('[data-note]').textContent()) === '');
  await kept(page);
  let q = await queue();
  let mine = q.pending[0] ?? {};
  check(
    "flat: a note saves itself: it is in the owner's queue, waiting, and not in the journal",
    q.pending.length === 1 && mine.message === NOTE && mine.name === '' && mine.from === '' && JSON.stringify(mine.blocks) === JSON.stringify([{ ...FIRST, text: NOTE }]) && (await publicList()).entries.length === 0,
    JSON.stringify(q.pending),
  );
  await p.said(/Saved\. It waits to be glued in\./).catch(() => {});
  check('flat: nothing on the page says it is kept (a screen reader is told), and the note stays in the field to be changed', (await marked(page)) && /Saved/.test(await p.live()) && (await seenWords(page)).join('|') === WAY_BACK && (await words()) === NOTE);
  let local = await stored(page);
  check('flat: this browser keeps the note and what the journal knows it by', local.note?.id === mine.id && /^[A-Za-z0-9_-]{16}$/.test(local.note?.key ?? '') && !local.note?.dirty && local.note?.blocks?.[0]?.text === NOTE && !('name' in local) && !('from' in local), JSON.stringify(local));
  check("flat: the key to the note is the page's own: the journal never hands it out, to the owner or anyone", !JSON.stringify(q).includes(local.note?.key) && !JSON.stringify(q).includes('editHash') && !JSON.stringify(await publicList()).includes(local.note?.key));
  await p.shot('flat');

  // Changed: at once it is no longer as the journal has it; a moment later it is again. The same note.
  const CHANGED = 'Hello from the flat page, changed.\n— Flo, Bristol';
  await page.fill(FIELD, CHANGED);
  const stale = !(await marked(page));
  await kept(page);
  q = await queue();
  check('flat: changed, it is saved again as it now is: the same note, not a second one', stale && q.pending.length === 1 && q.pending[0].id === mine.id && q.pending[0].message === CHANGED && p.posts.filter((b) => b.blocks?.[0]?.text.startsWith('Hello')).length === 1 && p.puts.at(-1)?.id === mine.id, JSON.stringify(q.pending.map((e) => e.message)));

  // A reload: the note is in the field as it was left, and is not sent again.
  const sent = p.posts.length + p.puts.length;
  await plain();
  await page.waitForTimeout(3000);
  check('flat: after a reload the note is in the field as it was left, known to be kept, and is not sent again', (await words()) === CHANGED && (await marked(page)) && (await noteOf(page)).saved && p.posts.length + p.puts.length === sent);

  // Emptied: the note is taken out again.
  await page.fill(FIELD, '');
  await quiet(page);
  local = await stored(page);
  check('flat: with the words taken out of the field, the note is taken out of the queue', (await queue()).pending.length === 0 && (await noteOf(page)).id === null && !(await marked(page)) && local.note === undefined, JSON.stringify(local));

  // A note left the old way (handed in with a button, before notes saved themselves) is still on its writer's page, waiting.
  const old = await leave({ message: 'Left the old way.', name: 'Olga', from: 'Oslo' }, false);
  await page.evaluate((id) => localStorage.setItem('journal:v1', JSON.stringify({ mine: [{ id, name: 'Olga', from: 'Oslo', message: 'Left the old way.', date: new Date().toISOString() }] })), old);
  await plain();
  await page.waitForFunction(() => document.querySelectorAll('[data-list] li').length === 1);
  const waiting = await page.locator('[data-list] li[data-pending]').evaluateAll((els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
  const seenOld = await seenWords(page);
  check(
    "flat: a note handed in the old way still shows on its writer's page, its words and signature to be seen, and that it waits said to a screen reader",
    waiting.length === 1 && /Left the old way\.\s*— Olga, Oslo · waiting to be glued in/.test(waiting[0]) && seenOld.join('|') === [WAY_BACK, 'Left the old way.', '— Olga, Oslo'].join('|') && (await stored(page)).mine.length === 1,
    JSON.stringify({ waiting, seenOld }),
  );
  await admin({ method: 'POST', body: JSON.stringify({ id: old, action: 'approve' }) });
  await plain();
  await page.waitForFunction(() => document.querySelectorAll('[data-list] li:not([data-pending])').length === 1);
  check('flat: and once glued in it is in the journal, and no longer waiting there', (await page.locator('[data-list] li[data-pending]').count()) === 0 && (await stored(page)).mine.length === 0);
  await p.clean('flat');
  await p.close();
}

async function write(browser) {
  const p = await open(browser);
  const { page } = p;
  await p.book();
  await settled(page);

  // A click on bare paper: the caret is there, the pencil on it, and the keys are the field's.
  const AT = [300, 400];
  await clickAt(p, ...AT);
  await page.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  let w = await wordsOf(page);
  const t = await typingOf(page);
  check('write: a click on "Your page" puts the caret where it was: words will begin there, and the keys are the field\'s', (await writing(page)) && (await focused(page)) === 'words' && w?.length === 1 && begunAt(w[0], ...AT) && w[0].text === '' && t?.index === 0 && t.caret === 0, JSON.stringify({ w, t }));
  await settled(page);
  let pen = await pencilStill(page, true);
  const caret = await point(page, w[0].x, w[0].y);
  check('write: the pencil is in the hand, with its tip on the caret', pen.inHand && dist(pen.tip, caret) < 6, `tip ${JSON.stringify(pen.tip)}, caret ${JSON.stringify(caret)}`);
  check('write: it is held as a hand holds one, from below and to the right of the caret', pen.end.x > pen.tip.x + 30 && pen.end.y > pen.tip.y + 60, `tip→end ${Math.round(pen.end.x - pen.tip.x)}, ${Math.round(pen.end.y - pen.tip.y)}`);
  const told = { seen: await seenWords(page), inked: await inked(page) };
  check('write: and nothing is written to say what to do: not on the page, not under the book', told.seen.join('|') === WAY_BACK && told.inked.length === 0, JSON.stringify(told).slice(0, 200));
  await p.shot('write-empty');

  // What is typed is written from there, in handwriting; Enter is a new line.
  const LINE = 'Hello from the build machine.';
  const SECOND = 'A second line.';
  await page.keyboard.type(LINE, { delay: 4 });
  await page.keyboard.press('Enter');
  await page.keyboard.type(SECOND, { delay: 4 });
  await page.waitForTimeout(400);
  await settled(page);
  pen = await pencilStill(page, true);
  w = await wordsOf(page);
  const second = await point(page, w[0].x, w[0].y + 55);
  const look = await pixels(page);
  const ink = { words: Math.round(look.darkest(await point(page, w[0].x + 60, w[0].y - DROP), 6)), paper: Math.round(look.darkest(await point(page, w[0].x + 60, w[0].y + 260), 6)) };
  check(
    'write: what is typed is written from where the click was, and Enter is a new line under it, where the pencil now is',
    w[0].text === `${LINE}\n${SECOND}` && begunAt(w[0], ...AT) && ink.words < ink.paper - 40 && Math.abs(pen.tip.y - second.y) < 6 && pen.tip.x > second.x + 40,
    JSON.stringify({ ink, tip: pen.tip, second }),
  );
  const written = await inked(page);
  check('write: the words on the page are the ones typed, and only those', written.length > 0 && theirs(written, [LINE, SECOND]), written.slice(-6).join(' | '));
  await p.shot('write-typing');

  // Esc puts the keyboard away, and that is all it does: the words stay, and are kept without being asked.
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-stage'));
  check('write: Esc puts the keyboard away, and the words stay on the page', (await writing(page)) && (await typingOf(page)) === null && (await wordsOf(page))[0].text === `${LINE}\n${SECOND}` && (await focused(page)) === 'stage');
  await kept(page);
  await p.said(/Saved\. It waits to be glued in\./).catch(() => {});
  let q = await queue();
  const first = q.pending[0] ?? {};
  check(
    "write: nothing is pressed to keep it: it is sent once, on its own, with where its words were, and waits in the owner's queue",
    p.posts.length === 1 && JSON.stringify(p.posts[0].blocks) === JSON.stringify([{ x: w[0].x, y: w[0].y, text: `${LINE}\n${SECOND}` }]) && p.posts[0].website === '' && !('name' in p.posts[0]) && p.puts.length === 0 && q.pending.length === 1 && first.message === `${LINE}\n${SECOND}` && (await publicList()).entries.length === 0,
    JSON.stringify(p.posts),
  );
  check('write: the page knows it is kept, and says so to a screen reader, and to no one else', (await marked(page)) && /Saved\. It waits to be glued in\./.test(await p.live()) && (await seenWords(page)).join('|') === WAY_BACK, await p.live());
  await settled(page);

  // A click on bare paper elsewhere begins words there; a click on words puts the caret among them.
  const ELSEWHERE = [560, 1000];
  await clickAt(p, ...ELSEWHERE);
  await page.waitForFunction(() => window.__journal.typing()?.index === 1, null, { timeout: 8000 }).catch(() => {});
  await page.keyboard.type('— Claude', { delay: 4 });
  w = await wordsOf(page);
  check('write: a click on bare paper elsewhere begins new words there, and the first stay where they were', w?.length === 2 && begunAt(w[1], ...ELSEWHERE) && w[1].text === '— Claude' && w[0].text === `${LINE}\n${SECOND}`, JSON.stringify(w));
  await settled(page);
  // At the very start of the first words: the caret goes before their first letter.
  await clickAt(p, w[0].x + 2, w[0].y - DROP);
  await page.waitForFunction(() => window.__journal.typing()?.index === 0, null, { timeout: 8000 }).catch(() => {});
  const among = await typingOf(page);
  await page.keyboard.type('Oh! ', { delay: 4 });
  w = await wordsOf(page);
  check('write: a click on words already written puts the caret among them, where it was', among?.index === 0 && among.caret === 0 && w[0].text === `Oh! ${LINE}\n${SECOND}` && w.length === 2, JSON.stringify({ among, w }));
  await kept(page);
  q = await queue();
  const NOW = `Oh! ${LINE}\n${SECOND}\n— Claude`;
  check('write: it is saved again as it now is: the same note, its words read down the page', p.posts.length === 1 && p.puts.at(-1)?.id === first.id && q.pending.length === 1 && q.pending[0].id === first.id && q.pending[0].message === NOW && q.pending[0].blocks?.length === 2, JSON.stringify(q.pending.map((e) => e.message)));
  let local = await stored(page);
  check('write: this browser keeps it, with what the journal knows it by', local.note?.id === first.id && local.note?.key === p.posts[0].key && !local.note?.dirty && local.note?.blocks?.length === 2 && local.mine.length === 0, JSON.stringify(local).slice(0, 200));
  await p.shot('write-written');

  // Words the journal would turn down: a red line under them, and they stay to be mended. The note as it was last kept still waits.
  await settled(page);
  const LOW = [140, 1240];
  await clickAt(p, ...LOW);
  await page.waitForFunction(() => window.__journal.typing()?.index === 2, null, { timeout: 8000 }).catch(() => {});
  await settled(page);
  await pencilStill(page, true);
  const area = () => screenBox(page, LOW[0] - 10, LOW[1] - 10, 760, LOW[1] + 40);
  const unmarked = (await pixels(page)).red(await area());
  await page.keyboard.type('See my site at cheapstuff.com', { delay: 4 });
  await p.said(/No links or web addresses/);
  await page.waitForTimeout(400);
  await settled(page);
  const marks = (await pixels(page)).red(await area());
  q = await queue();
  check(
    'write: words with a link are turned down where they are: a red line under them and not a word of why, the words and the cursor still there',
    (await writing(page)) && (await focused(page)) === 'words' && (await wordsOf(page))[2]?.text === 'See my site at cheapstuff.com' && !(await marked(page)) && (await page.locator('[data-note]').textContent()) === 'No links or web addresses, please.' && marks > unmarked + 20 && (await seenWords(page)).join('|') === WAY_BACK,
    `red pixels under them ${marks}, before ${unmarked}`,
  );
  check('write: and the note as it was last kept is the one that waits', q.pending.length === 1 && q.pending[0].message === NOW, JSON.stringify(q.pending.map((e) => e.message)));
  await p.shot('write-refused');
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Mended.', { delay: 4 });
  const unsaid = (await page.locator('[data-note]').textContent()) === '';
  await kept(page);
  q = await queue();
  check('write: mended, it is kept again, and what was wrong with it is no longer said', unsaid && q.pending.length === 1 && q.pending[0].id === first.id && q.pending[0].message === `${NOW}\nMended.`, JSON.stringify(q.pending.map((e) => e.message)));

  // Rubbed out, a piece at a time as with any pencil: with nothing left on the page, the note leaves the queue as well.
  for (const b of await wordsOf(page)) {
    await clickAt(p, b.x + 2, b.y - DROP);
    await page.waitForTimeout(200);
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');
  }
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !('writing' in document.querySelector('[data-journal]').dataset), null, { timeout: 8000 }).catch(() => {});
  await quiet(page);
  local = await stored(page);
  check('write: rubbed out, the page is blank again and the note is out of the queue', !(await writing(page)) && (await queue()).pending.length === 0 && (await noteOf(page)).id === null && !(await marked(page)) && local.note === undefined && p.posts.length === 1, JSON.stringify(local));
  await p.clean('write');
  await p.close();
}

async function keys(browser) {
  // A note in the journal already: a page to turn to, and back from.
  await leave({ message: 'Hello from Lisbon!', name: 'Ana', from: 'Lisbon' });
  const p = await open(browser);
  const { page } = p;
  await p.book();

  // Nothing has been clicked or pressed: the page has the keyboard, not the book. Enter all the same starts
  // writing on "Your page": at its top left, where a page is begun.
  const fresh = await focused(page);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  let w = await wordsOf(page);
  check('keys: as soon as the book is open, Enter starts writing on "Your page", with nothing clicked first, where a page is begun', fresh === 'BODY' && (await writing(page)) && (await focused(page)) === 'words' && w?.length === 1 && w[0].x === FIRST.x && w[0].y === FIRST.y && w[0].text === '', JSON.stringify({ fresh, w }));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-stage'), null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(200);
  check('keys: Esc puts the keyboard away, and words that were never written leave nothing on the page', !(await writing(page)) && (await wordsOf(page)) === null && (await focused(page)) === 'stage');

  // Nothing has the keyboard (a click went to the space around the book): a letter starts writing, and is the first letter written.
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('H');
  await page.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  await page.keyboard.type('ello there.', { delay: 4 });
  w = await wordsOf(page);
  check('keys: with nothing focused, a letter starts writing, and is the first letter written', w?.length === 1 && w[0].text === 'Hello there.' && w[0].x === FIRST.x && w[0].y === FIRST.y, JSON.stringify(w));
  await page.keyboard.press('Escape');

  // Words wrap before the edge of the page: they go on down it, a line under another, and none of them runs into its margin.
  const AT = [700, 800];
  await clickAt(p, ...AT);
  await page.waitForFunction(() => window.__journal.typing()?.index === 1, null, { timeout: 8000 }).catch(() => {});
  const WRAPS = 'Words that wrap before the edge of the page, again and again.';
  await page.keyboard.type(WRAPS, { delay: 4 });
  await page.keyboard.press('Escape');
  await settled(page);
  await pencilStill(page, false);
  const wrapped = await pixels(page);
  w = await wordsOf(page);
  // The darkest a row of the page gets between two places across it: on the rows of the first four lines the words
  // would take, and on a row of bare paper further down, where nothing is written.
  const darkest = async (x0, x1, y) => {
    let low = 255;
    for (let x = x0; x <= x1; x += 6) low = Math.min(low, wrapped.darkest(await point(page, x, y), 1));
    return Math.round(low);
  };
  const rows = [];
  const margin = [];
  for (let k = 0; k < 4; k++) {
    rows.push(await darkest(w[1].x + 4, 940, w[1].y + k * 55 - DROP));
    margin.push(await darkest(962, 992, w[1].y + k * 55 - DROP));
  }
  const paper = { lines: await darkest(w[1].x + 4, 940, 1250), margin: await darkest(962, 992, 1250) };
  check('keys: words wrap before the edge of the page: they go on down it from where they began, and none of them runs into its margin', w?.[1]?.text === WRAPS && rows.every((d) => d < paper.lines - 40) && margin.every((d) => d > paper.margin - 25), JSON.stringify({ rows, margin, paper }));
  await p.shot('keys-wrapped');

  // Enter (the book has the keys) takes up the words written last, at their end. Enter in them is a new line: as many as a note may have, and no more.
  await page.locator('[data-stage]').press('Enter');
  await page.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  const back = await typingOf(page);
  for (let k = 1; k <= 5; k++) {
    await page.keyboard.press('Enter');
    await page.keyboard.type(`Line ${k}.`, { delay: 4 });
  }
  w = await wordsOf(page);
  const lines = w.map((b) => b.text.split('\n'));
  check(
    'keys: Enter takes up the words written last, at their end; in them, Enter is a new line, up to the six lines a note may have, and no more',
    back?.index === 1 && back.caret === WRAPS.length && lines[0].length + lines[1].length === 6 && lines[1].at(-1) === 'Line 4.Line 5.',
    JSON.stringify({ back, lines }),
  );
  // No lines left: a click on bare paper does not begin words there. The caret goes back to the end of the last words, and a screen reader is told why.
  await clickAt(p, 300, 1150);
  await p.said(/No room for more lines/).catch(() => {});
  const stayed = await typingOf(page);
  check('keys: with every line written, a click on bare paper begins no more words: the caret stays at the end of the last', (await wordsOf(page)).length === 2 && stayed?.index === 1 && stayed.caret === w[1].text.length && /No room for more lines/.test(await p.live()), JSON.stringify(stayed));
  await page.keyboard.press('Escape');
  await kept(page).catch(() => {});
  const q = await queue();
  check('keys: the note is kept as it was written: its words, where they were', q.pending.length === 1 && q.pending[0].blocks?.length === 2 && q.pending[0].message === `Hello there.\n${w[1].text}`, JSON.stringify(q.pending.map((e) => e.message)));

  // The book turned away from "Your page", and the keyboard with nothing (a click beside the book): Enter turns
  // back to "Your page" and takes up the words written last.
  await page.locator('[data-stage]').press('ArrowRight');
  await p.said(/Hello from Lisbon/).catch(() => {});
  await page.waitForTimeout(1300);
  await page.evaluate(() => document.activeElement?.blur());
  const away = await focused(page);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  await p.said(/Your page/).catch(() => {});
  const again = await typingOf(page);
  check('keys: turned away from "Your page", with nothing focused, Enter turns back to it and takes up the words written last', away === 'BODY' && (await focused(page)) === 'words' && again?.index === 1 && /Your page: Hello there\./.test(await p.live()), JSON.stringify({ away, again, said: (await p.live()).slice(0, 80) }));
  await page.keyboard.press('Escape');
  await p.clean('keys');
  await p.close();

  // Opened in place on the home page, the journal is handed the keys: Enter starts writing there at once too, and nothing in it is written.
  const home = await open(browser);
  await home.page.goto(`${BASE}/`, { waitUntil: 'load' });
  await home.page.locator('[data-prop="journal"]').click();
  const frameEl = home.page.locator('dialog[data-room] iframe');
  await frameEl.waitFor({ state: 'attached', timeout: 15_000 });
  const frame = await (await frameEl.elementHandle()).contentFrame();
  await frame.waitForSelector('[data-journal][data-mode="3d"]', { timeout: 30_000 });
  await home.page.waitForTimeout(1200);
  const before = await frame.evaluate(() => ({ focus: document.activeElement?.tagName, frame: document.hasFocus() }));
  const inside = { seen: await seenWords(frame), inked: await inked(frame) };
  await home.page.keyboard.press('Enter');
  await frame.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  const after = await frame.evaluate(() => ({ writing: 'writing' in document.querySelector('[data-journal]').dataset, field: document.activeElement?.dataset?.field ?? null }));
  check('keys: opened in place on the home page, nothing in it is written (not even a title), and Enter at once starts writing on "Your page" there as well', inside.seen.length === 0 && theirs(inside.inked, ['Hello from Lisbon!', '— Ana, Lisbon', 'Hello there.', WRAPS]) && before.focus === 'BODY' && after.writing && after.field === 'words', JSON.stringify({ inside, before, after }).slice(0, 300));
  await home.shot('keys-in-place');
  await home.page.keyboard.press('Escape');
  await home.close();
}

async function draw(browser) {
  // Someone else's note is in the journal already, with a drawing of its own.
  const THEIRS = [[200, 300, 400, 500, 600, 300]];
  await leave({ message: 'Hello from Lisbon!', name: 'Ana', from: 'Lisbon', ink: THEIRS });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const cursor = () => page.evaluate(() => document.querySelector('[data-canvas]').style.cursor);

  const p = await open(browser);
  const { page } = p;
  await p.book();
  const stage = page.locator('[data-stage]');
  const box = await stage.boundingBox();

  // The pointer says what a press will do: a cross to write and draw with on "Your page", a hand down the edge that turns it.
  await aim(page, 500, 700);
  const cross = await cursor();
  await aim(page, 950, 700);
  const hand = await cursor();
  check('draw: over "Your page" the pointer is a cross to draw with; down its outer edge, a hand to turn it', cross === 'crosshair' && hand === 'grab', `${cross} / ${hand}`);

  // A drag is a line: at once, with nothing pressed first.
  const LINE = [[260, 520], [420, 640], [560, 560], [700, 700]];
  // (Points of the page on the first two legs of that line, and two that are nowhere near it.)
  const ON = [[300, 550], [340, 580], [380, 610], [460, 617], [500, 594]];
  const OFF = [[300, 760], [620, 440]];
  await aim(page, ...LINE[0]);
  const blank = await pixels(page);
  await drawMouse(page, LINE, { hold: true });
  const pen = await pencilStill(page, true);
  const head = await point(page, ...LINE.at(-1));
  const mid = { writing: await writing(page), ink: await inkOf(page), focus: await focused(page), posts: p.posts.length };
  check('draw: a drag on "Your page" starts a note at once: nothing to press first, and no keyboard asked for', mid.writing && same(mid.ink, []) && mid.focus === 'stage' && mid.posts === 0, JSON.stringify(mid));
  check('draw: the pencil is on the line as it is drawn, its tip where the pointer is', pen.inHand && dist(pen.tip, head) < 6, `tip ${JSON.stringify(pen.tip)}, pointer ${JSON.stringify(head)}`);
  const during = await pixels(page);
  const dips = [];
  for (const [x, y] of [...ON, ...OFF]) {
    const at = await point(page, x, y);
    dips.push(Math.round(blank.darkest(at) - during.darkest(at)));
  }
  check('draw: the line is on the paper, under where the pointer went, and nowhere else', dips.slice(0, ON.length).every((d) => d > 15) && dips.slice(ON.length).every((d) => Math.abs(d) < 8), `darker by ${dips.join(', ')}`);
  await p.shot('draw-midstroke');
  await page.mouse.up();
  await page.waitForFunction(() => window.__journal.ink()?.length === 1);
  const one = await inkOf(page);
  check('draw: lifting the pointer keeps it: one stroke, in whole page pixels, along the line that was drawn', follows(one[0], LINE) && one[0].length <= 16, JSON.stringify(one));

  // It keeps itself: a drawing needs no words, and nothing is pressed.
  await kept(page).catch(() => {});
  let q = await queue();
  check("draw: a drawing saves itself, with no words needed: it waits in the owner's queue as it was drawn", p.posts.length === 1 && same(p.posts[0].blocks, []) && same(p.posts[0].ink, one) && q.pending.length === 1 && q.pending[0].message === '' && same(q.pending[0].ink, one), JSON.stringify(q.pending).slice(0, 160));

  // Esc is not a rubber: the book has the keys now, and the drawing stays.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  check('draw: Esc leaves a drawing alone', same(await inkOf(page), one) && (await writing(page)) && (await focused(page)) === 'stage');

  // Ctrl+Z takes it back; with nothing left, the page is blank again, and the note is out of the queue.
  await page.keyboard.press('Control+z');
  await page.waitForFunction(() => !('writing' in document.querySelector('[data-journal]').dataset), null, { timeout: 8000 }).catch(() => {});
  await quiet(page).catch(() => {});
  check('draw: Ctrl+Z takes the line back: the page is blank again, and nothing of the note waits', (await inkOf(page)) === null && !(await writing(page)) && (await noteOf(page)).id === null && (await queue()).pending.length === 0 && p.posts.length === 1);
  await page.waitForTimeout(1200);
  await settled(page);

  // A face: two lines; a click inside it, which writes there (it is not a dot); and two presses held still, which are dots.
  const FACE = circle(500, 640, 170, 14);
  const SMILE = circle(500, 650, 100, 6, 0.3, Math.PI - 0.3);
  const EYES = [[440, 590], [560, 590]];
  await drawMouse(page, FACE);
  await drawMouse(page, SMILE);
  await page.waitForFunction(() => window.__journal.ink()?.length === 2, null, { timeout: 8000 }).catch(() => {});
  await clickAt(p, 500, 520);
  await page.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  const clicked = { focus: await focused(page), words: await wordsOf(page), ink: (await inkOf(page))?.length };
  check('draw: a click on a page with a drawing on it writes, as anywhere on it: the caret is where it was, and nothing is drawn', clicked.focus === 'words' && begunAt(clicked.words?.[0], 500, 520) && clicked.ink === 2, JSON.stringify(clicked));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  for (const [x, y] of EYES) {
    await clickAt(p, x, y, 0.7);
    await page.waitForTimeout(150);
  }
  await page.waitForFunction(() => window.__journal.ink()?.length === 4, null, { timeout: 8000 }).catch(() => {});
  const face = await inkOf(page);
  const dotted = (s, [x, y]) => s?.length === 2 && Math.hypot(s[0] - x, s[1] - y) < 16;
  check('draw: and a press held still is a dot, with no keyboard asked for, and the words that were never written are not there', face?.length === 4 && follows(face[0], FACE) && follows(face[1], SMILE) && dotted(face[2], EYES[0]) && dotted(face[3], EYES[1]) && (await focused(page)) !== 'words' && same(await wordsOf(page), []), JSON.stringify({ dots: face?.slice(2), strokes: face?.length, focus: await focused(page), words: await wordsOf(page) }));
  const rest = await pencilStill(page, false);
  const outer = await point(page, 1000, 700);
  check('draw: with nothing being drawn, the pencil lies beside the book again', !rest.inHand && rest.tip.x > outer.x && rest.end.x > outer.x, `pencil at ${Math.round(rest.tip.x)}, the page ends at ${Math.round(outer.x)}`);
  await p.shot('draw-drawn');

  // Words with it: a click under the face, and typing. A drag still draws while words are typed; Ctrl+Z takes back whichever came last.
  const WORDS = 'Drawn and typed.';
  await clickAt(p, 300, 1060);
  await page.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  await page.keyboard.type(WORDS, { delay: 4 });
  await settled(page);
  const UNDER = [[300, 900], [500, 930], [700, 900]];
  await drawMouse(page, UNDER);
  await page.waitForFunction(() => window.__journal.ink()?.length === 5, null, { timeout: 8000 }).catch(() => {});
  const five = await inkOf(page);
  check('draw: a drag draws while words are being typed too, and the words keep the cursor', five?.length === 5 && follows(five[4], UNDER) && (await focused(page)) === 'words' && (await wordsOf(page))[0]?.text === WORDS, JSON.stringify(five?.[4]));
  await page.keyboard.press('Control+z');
  await page.waitForFunction(() => window.__journal.ink()?.length === 4, null, { timeout: 8000 }).catch(() => {});
  check('draw: Ctrl+Z then takes back that line, not the words', same(await inkOf(page), face) && (await wordsOf(page))[0]?.text === WORDS);
  await pencilStill(page, true);
  await p.shot('draw-typed');
  // Signed, as anyone may: in words, somewhere on the page.
  await clickAt(p, 560, 1200);
  await page.waitForFunction(() => window.__journal.typing()?.index === 1, null, { timeout: 8000 }).catch(() => {});
  await page.keyboard.type('— Dee, Delft', { delay: 4 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-stage'));
  await kept(page).catch(() => {});
  q = await queue();
  let pub = await publicList();
  const mine = q.pending[0] ?? {};
  const NOTE = `${WORDS}\n— Dee, Delft`;
  check('draw: it keeps itself as one note: the words where they were written, and the drawing as it is on the page', p.posts.length === 2 && q.pending.length === 1 && mine.message === NOTE && mine.blocks?.length === 2 && same(mine.ink, face), JSON.stringify(mine).slice(0, 200));
  check("draw: a note with a drawing waits for approval: it is in the owner's queue, and not in the journal", pub.entries.length === 1 && pub.entries[0].name === 'Ana', JSON.stringify({ pending: q.pending.length, published: pub.entries.map((e) => e.name) }));
  let local = await stored(page);
  check('draw: and it stays on "Your page" of this browser, words, drawing and all', local.note?.id === mine.id && same(local.note?.blocks, mine.blocks) && same(local.note?.ink, face) && same(await inkOf(page), face) && (await writing(page)), JSON.stringify(local).slice(0, 160));
  await settled(page);
  await pencilStill(page, false);
  await p.shot('draw-waiting');

  // A reload: still there, as it was left, and nothing is sent again.
  const sent = p.posts.length + p.puts.length;
  await p.book();
  await stage.focus();
  await stage.press('ArrowRight');
  await p.said(/Hello from Lisbon/);
  await stage.press('ArrowLeft');
  await p.said(/Your page/);
  await page.waitForTimeout(2500);
  const waiting = { ink: await inkOf(page), words: await wordsOf(page), note: await noteOf(page), said: await p.live() };
  check(
    'draw: after a reload it is still on "Your page", its words where they were and its drawing, known to be kept (and said so to a screen reader)',
    same(waiting.ink, face) && same(waiting.words, mine.blocks) && waiting.note.saved && waiting.note.id === mine.id && /Your page: Drawn and typed\.\n— Dee, Delft \(with a drawing\), saved, waiting to be glued in/.test(waiting.said),
    waiting.said.slice(0, 140),
  );
  check('draw: and it is not sent again', p.posts.length + p.puts.length === sent, `${p.posts.length} first saves, ${p.puts.length} later ones`);

  // The plain page has no pencil, but it has the same note: its words in the field, its drawing shown.
  await page.goto(`${BASE}/fun/journal/?flat`, { waitUntil: 'load' });
  await page.waitForSelector('[data-journal][data-mode="flat"]');
  const own = await page.evaluate(() => {
    const box = document.querySelector('[data-drawing]');
    return { d: box.querySelector('svg path')?.getAttribute('d') ?? null, shown: !box.hidden, w: box.querySelector('svg')?.getBoundingClientRect().width ?? 0, words: document.querySelector('[data-field="words"]').value };
  });
  check('draw: on the plain page the same note is in the field, its words read down the page, with its drawing', /^M\d+ \d+L\d+ \d+/.test(own.d ?? '') && own.shown && own.w > 40 && own.words === NOTE, JSON.stringify(own).slice(0, 160));

  // Glued in: now it is in the journal for everyone, as it was on the page, and "Your page" is blank again.
  await admin({ method: 'POST', body: JSON.stringify({ id: mine.id, action: 'approve' }) });
  await p.book();
  pub = await publicList();
  local = await stored(page);
  check('draw: once glued in it is in the journal, with its words where they were and its drawing, and "Your page" is blank for another', pub.entries.length === 2 && pub.entries[0].message === NOTE && same(pub.entries[0].blocks, mine.blocks) && same(pub.entries[0].ink, face) && same(pub.entries[1].ink, THEIRS) && local.note === undefined && (await inkOf(page)) === null && !(await writing(page)), JSON.stringify(pub.entries.map((e) => e.message)));
  await stage.focus();
  await stage.press('ArrowRight');
  await p.said(/Drawn and typed\.\n— Dee, Delft \(with a drawing\)/);
  await page.waitForTimeout(1500);
  await settled(page);
  const glued = await inked(page);
  check('draw: and there it is what its writer wrote, and nothing more', glued.includes(WORDS) && glued.includes('— Dee, Delft') && theirs(glued, [WORDS, '— Dee, Delft', 'Hello from Lisbon!', '— Ana, Lisbon']), glued.join(' | ').slice(0, 200));
  await p.shot('draw-published');

  // Nobody draws on anyone else's notes: there a drag turns the page, as it always has. (The notes are
  // on the left-hand page of this spread; a drag to the right across them turns back.)
  await page.mouse.move(box.x + box.width * 0.37, box.y + box.height * 0.45);
  await page.waitForTimeout(300);
  const reading = await cursor();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.37 + 300, box.y + box.height * 0.45 + 40, { steps: 6 });
  await page.mouse.up();
  await p.said(/My journal\./);
  pub = await publicList();
  check("draw: a drag across someone else's notes turns the page, and draws nothing on them", reading === 'grab' && (await inkOf(page)) === null && !(await writing(page)) && p.posts.length === 2 && /Your page, blank/.test(await p.live()) && same(pub.entries.map((e) => e.ink), [face, THEIRS]), `${reading}; ${(await p.live()).slice(0, 60)}`);

  // "Your page" is still turned from the strip down its outer edge: by a drag from there, or a click on it.
  await page.waitForTimeout(1200);
  await settled(page);
  const strip = await aim(page, 950, 700);
  await page.mouse.down();
  await page.mouse.move(strip.x - 320, strip.y + 20, { steps: 6 });
  await page.mouse.up();
  await p.said(/Drawn and typed/);
  check('draw: a drag from the outer edge of "Your page" turns it, and draws nothing', (await inkOf(page)) === null && !(await writing(page)));
  await page.waitForTimeout(1200);
  await stage.press('ArrowLeft');
  await p.said(/My journal\./);
  await page.waitForTimeout(1200);
  await settled(page);
  await clickAt(p, 950, 420);
  await p.said(/Drawn and typed/).catch(() => {});
  check('draw: and so does a click on that edge: it writes nothing', /Drawn and typed/.test(await p.live()) && (await inkOf(page)) === null && !(await writing(page)), (await p.live()).slice(0, 60));

  // The plain page cannot draw, but it shows what was drawn.
  await page.goto(`${BASE}/fun/journal/?flat`, { waitUntil: 'load' });
  await page.waitForSelector('[data-journal][data-mode="flat"]');
  await page.waitForFunction(() => document.querySelectorAll('[data-list] li').length === 2);
  const flat = await page.locator('[data-list] li').evaluateAll((els) => els.map((e) => ({ words: e.querySelector('.jr-words')?.textContent ?? '', drawing: !!e.querySelector('svg.jr-ink path')?.getAttribute('d'), w: e.querySelector('svg.jr-ink')?.getBoundingClientRect().width ?? 0, label: e.querySelector('svg.jr-ink')?.getAttribute('aria-label') })));
  check('draw: the plain page shows the drawings with their notes', flat.length === 2 && flat.every((e) => e.drawing && e.w > 40 && e.label === 'A drawing') && flat[0].words === NOTE, JSON.stringify(flat));
  await p.shot('draw-flat');
  await p.clean('draw');
  await p.close();
}

async function save(browser) {
  const p = await open(browser, { viewport: { width: 1440, height: 860 } });
  const { page } = p;
  const text = async () => (await wordsOf(page))?.map((b) => b.text) ?? null;
  await p.book();
  // The pencil lies to the right of the book: the rightmost thing along the middle that the pointer takes hold of.
  const stage = await page.locator('[data-stage]').boundingBox();
  let pencil = null;
  for (let fx = 0.97; fx > 0.7 && pencil === null; fx -= 0.004) {
    await page.mouse.move(stage.x + stage.width * fx, stage.y + stage.height * 0.5);
    await page.waitForTimeout(25);
    if ((await page.evaluate(() => document.querySelector('[data-canvas]').style.cursor)) === 'pointer') pencil = fx;
  }
  const edge = await point(page, 1000, 700);
  check('save: the pointer finds the pencil, beside the book', pencil !== null && stage.x + stage.width * pencil > edge.x + 20, `at ${pencil?.toFixed(3)} of the stage; the page ends at ${Math.round(edge.x)}`);
  await page.mouse.click(stage.x + stage.width * (pencil ?? 0.85), stage.y + stage.height * 0.5);
  await page.waitForFunction(() => 'writing' in document.querySelector('[data-journal]').dataset, null, { timeout: 5000 }).catch(() => {});
  const w = await wordsOf(page);
  check('save: a click on the pencil starts writing, at the top of the blank page', (await writing(page)) && (await focused(page)) === 'words' && w?.[0]?.x === FIRST.x && w[0].y === FIRST.y);
  // The view moves in on the page.
  await settled(page);
  const FIRST_WORDS = 'Saved without a word from me.';
  await page.keyboard.type(FIRST_WORDS, { delay: 4 });
  // A click on bare paper elsewhere moves the caret there: the words stay, and the keyboard with them.
  await clickAt(p, 300, 900);
  await page.waitForTimeout(200);
  check('save: a click elsewhere on the page keeps the words, and the keyboard goes on to where the click was', (await writing(page)) && (await focused(page)) === 'words' && (await typingOf(page))?.index === 1 && JSON.stringify(await text()) === JSON.stringify([FIRST_WORDS, '']));

  // Nothing more is done. The keyboard is still out when the note goes to the journal on its own.
  await kept(page).catch(() => {});
  let q = await queue();
  const mine = q.pending[0] ?? {};
  check('save: left alone for a moment, the note is sent on its own, with the keyboard still out', p.posts.length === 1 && p.posts[0].blocks?.[0]?.text === FIRST_WORDS && p.puts.length === 0 && (await focused(page)) === 'words' && q.pending.length === 1 && mine.message === FIRST_WORDS && (await marked(page)), JSON.stringify(q.pending));
  await p.shot('save-kept');

  // Written on: at once it is no longer as the journal has it, and when the writing pauses it is again.
  await page.keyboard.type('And then some more.', { delay: 4 });
  const stale = !(await marked(page));
  await kept(page).catch(() => {});
  q = await queue();
  const MORE = `${FIRST_WORDS}\nAnd then some more.`;
  check('save: written on, it is saved again when the writing pauses: the same note, as it now is', stale && p.posts.length === 1 && p.puts.at(-1)?.id === mine.id && q.pending.length === 1 && q.pending[0].id === mine.id && q.pending[0].message === MORE, JSON.stringify(q.pending.map((e) => e.message)));

  // Written, and the page left at once, before any pause: the note goes as the page goes.
  await page.keyboard.type(' Bye!', { delay: 4 });
  await page.goto(`${BASE}/fun/`, { waitUntil: 'load' });
  const went = await until(async () => (await queue()).pending[0]?.message === `${MORE} Bye!`);
  q = await queue();
  check('save: written and left at once, the note is sent as the page is left', went && q.pending.length === 1 && q.pending[0].id === mine.id, JSON.stringify(q.pending.map((e) => e.message)));
  const seen = q.pending[0]?.seen;

  // Back on the page: the note is there as it was left. The page cannot know its last save arrived, so it sends
  // the note once more; the journal sees nothing new in it, and it is still the note the owner last looked at.
  await p.book();
  await kept(page).catch(() => {});
  q = await queue();
  check('save: back on the page, the note is there as it was left, and still one note', JSON.stringify(await text()) === JSON.stringify([FIRST_WORDS, 'And then some more. Bye!']) && (await writing(page)) && (await noteOf(page)).id === mine.id && p.posts.length === 1 && q.pending.length === 1);
  check('save: sent again unchanged, it is still the note that was last looked at', q.pending[0]?.seen === seen && q.pending[0]?.changed !== undefined, `${seen} → ${q.pending[0]?.seen}`);

  // The journal cannot be reached: the page says so (to a screen reader), keeps the note, and tries again by itself.
  const cut = (route) => (route.request().method() === 'GET' ? route.continue() : route.abort());
  await page.route('**/api/journal/entries/', cut);
  const book = page.locator('[data-stage]');
  await book.focus();
  await book.press('Enter');
  await page.waitForFunction(() => document.activeElement?.dataset.field === 'words');
  await page.keyboard.type(' Still here.', { delay: 4 });
  await p.said(/Couldn't reach the journal/).catch(() => {});
  let local = await stored(page);
  check(
    'save: when the journal cannot be reached a screen reader is told (nothing is written on the page), and the note is kept in this browser as it is',
    (await page.locator('[data-note]').textContent()) === "Couldn't reach the journal. It will try again." && local.note?.blocks?.[1]?.text.endsWith('Bye! Still here.') && local.note?.dirty === true && !(await marked(page)) && (await seenWords(page)).join('|') === WAY_BACK,
    JSON.stringify(local.note),
  );
  await page.unroute('**/api/journal/entries/', cut);
  await kept(page, 40_000).catch(() => {});
  q = await queue();
  local = await stored(page);
  check('save: and it goes by itself once the journal is back, with nothing more said against it', q.pending[0]?.message.endsWith('Bye! Still here.') && (await page.locator('[data-note]').textContent()) === '' && !local.note?.dirty && (await marked(page)), JSON.stringify(q.pending.map((e) => e.message)));

  // Glued in while its writer is still at it: it is in the journal as the owner saw it, and "Your page" is blank for another.
  const glued = q.pending[0];
  await admin({ method: 'POST', body: JSON.stringify({ id: glued.id, action: 'approve', seen: glued.seen }) });
  await page.keyboard.type(' Too late for this.', { delay: 4 });
  await p.said(/It's in the journal now/).catch(() => {});
  await page.waitForFunction(() => !('writing' in document.querySelector('[data-journal]').dataset), null, { timeout: 8000 }).catch(() => {});
  await page.waitForFunction(() => document.querySelectorAll('[data-list] li:not([data-pending])').length === 1, null, { timeout: 8000 }).catch(() => {});
  const pub = await publicList();
  local = await stored(page);
  check('save: a note glued in while it was still being changed is in the journal as the owner saw it', pub.entries.length === 1 && pub.entries[0].id === glued.id && pub.entries[0].message === glued.message && (await queue()).pending.length === 0, JSON.stringify(pub.entries.map((e) => e.message)));
  check('save: its writer is told, and "Your page" is blank for another note', /It's in the journal now/.test(await p.live()) && !(await writing(page)) && (await wordsOf(page)) === null && local.note === undefined && (await noteOf(page)).id === null && (await page.locator('[data-list] li:not([data-pending])').count()) === 1, JSON.stringify(local));
  await p.clean('save', /net::ERR_FAILED/);
  await p.close();

  // The same for a first save: written, and the tab closed before any pause. Its answer is never read, so when
  // the page comes back it sends the note again: with the key it made for it, which makes it the same note.
  const v = await open(browser);
  await v.book();
  const cover = v.page.locator('[data-stage]');
  await cover.focus();
  await cover.press('Enter');
  await v.page.waitForFunction(() => document.activeElement?.dataset.field === 'words');
  await v.page.keyboard.type('Gone in a moment.', { delay: 4 });
  // (A breath, well short of a pause: the view is still moving in on the page, and here, where the book is
  // drawn in software, a page that busy is not given the time to send anything as it is left.)
  await v.page.waitForTimeout(600);
  await v.page.goto(`${BASE}/fun/`, { waitUntil: 'load' });
  // (Playwright does not report what a page sends as it is left: the journal is asked instead.)
  const landed = await until(async () => (await queue()).pending.some((e) => e.message === 'Gone in a moment.'));
  const left = (await queue()).pending.find((e) => e.message === 'Gone in a moment.');
  const before = await stored(v.page);
  check('save: a note written and left before its first save is sent as the page is left: its answer is never read, but its key is kept', landed && before.note?.id === undefined && /^[A-Za-z0-9_-]{16}$/.test(before.note?.key ?? '') && before.note?.dirty === true, JSON.stringify({ landed, id: before.note?.id ?? null, key: typeof before.note?.key, dirty: before.note?.dirty ?? false }));
  await v.book();
  await kept(v.page).catch(() => {});
  q = await queue();
  const twice = q.pending.filter((e) => e.message === 'Gone in a moment.');
  const after = await stored(v.page);
  check('save: back on the page it is one note, not two: sent again with the key the page made for it, the journal knows it', twice.length === 1 && twice[0].id === left?.id && after.note?.id === left?.id && after.note?.key === before.note?.key && !after.note?.dirty && v.posts.at(-1)?.key === before.note?.key && (await noteOf(v.page)).id === left?.id, `${twice.length} in the queue`);
  check('save: and sent again unchanged, it is still the note as it was first kept', twice[0]?.seen === left?.seen, `${left?.seen} → ${twice[0]?.seen}`);
  await v.clean('save (first)');
  await v.close();
}

async function phone(browser) {
  const p = await open(browser, { ...devices['iPhone 13'] });
  const { page } = p;
  await p.book();
  const fits = { scroll: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1 || document.documentElement.scrollHeight > innerHeight + 1), seen: await seenWords(page) };
  check('phone: nothing scrolls, and nothing is written around the book: no hint for fingers', !fits.scroll && fits.seen.join('|') === WAY_BACK, JSON.stringify(fits));
  await p.shot('phone-welcome');
  // One page at a time: a tap on the right of the page goes on to "Your page".
  const stage = await page.locator('[data-stage]').boundingBox();
  await page.touchscreen.tap(stage.x + stage.width * 0.8, stage.y + stage.height * 0.5);
  await p.said(/Your page, blank/).catch(() => {});
  await settled(page);
  await p.shot('phone-yours');
  let yours = await point(page, 500, 760);
  check('phone: a tap on the right of his page moves on to "Your page", which then fills the screen', yours.x > stage.width * 0.3 && yours.x < stage.width * 0.7, JSON.stringify(yours));

  // A swipe on "Your page" draws, so the page is turned from its outer edge: a swipe from there goes on,
  // and a tap on the left of the page that follows comes back.
  const cdp = await p.cdp();
  const swipe = async (from, dx) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] });
    for (let k = 1; k <= 5; k++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + (dx * k) / 5, y: from.y + k }] });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await swipe(await point(page, 950, 700), -280);
  await p.said(/The end, so far/).catch(() => {});
  check('phone: a swipe from the outer edge of "Your page" turns it, and draws nothing', /The end, so far/.test(await p.live()) && (await inkOf(page)) === null && !(await writing(page)), (await p.live()).slice(0, 60));
  await page.waitForTimeout(1200);
  await page.touchscreen.tap(stage.x + stage.width * 0.2, stage.y + stage.height * 0.5);
  await p.said(/Your page, blank/).catch(() => {});
  await page.waitForTimeout(1200);
  await settled(page);
  yours = await point(page, 500, 760);
  check('phone: and a tap on the left of the next page comes back to it', /Your page, blank/.test(await p.live()) && yours.x > stage.width * 0.3 && yours.x < stage.width * 0.7, JSON.stringify(yours));

  // A tap puts the caret where it was, with the cursor in the field, so that the keyboard comes up for it.
  const AT = [500, 760];
  await tapFinger(cdp, yours);
  await page.waitForFunction(() => document.activeElement?.dataset?.field === 'words', null, { timeout: 8000 }).catch(() => {});
  const w = await wordsOf(page);
  check('phone: a tap on "Your page" puts the caret where it was, with the cursor in the field (so the keyboard comes up)', (await writing(page)) && (await focused(page)) === 'words' && begunAt(w?.[0], ...AT, 8) && w[0].text === '', JSON.stringify(w));
  await settled(page);
  const view = page.viewportSize();
  const caret = await point(page, w[0].x, w[0].y);
  check('phone: and the page moves up, so that the caret is above where the keyboard comes up', caret.y > 0 && caret.y < view.height * 0.5, `caret at ${Math.round(caret.y)} of ${view.height}`);
  const TAPPED = 'Tapped in on a phone.';
  await page.keyboard.type(TAPPED, { delay: 4 });
  await page.waitForTimeout(300);
  await p.shot('phone-typing');
  // A tap off the book (below it, on the desk) puts the keyboard away. The words stay.
  await tapFinger(cdp, { x: view.width / 2, y: view.height * 0.95 });
  await page.waitForFunction(() => document.activeElement?.dataset?.field !== 'words', null, { timeout: 8000 }).catch(() => {});
  await kept(page).catch(() => {});
  let q = await queue();
  const ring = await page.evaluate(() => getComputedStyle(document.querySelector('[data-stage]')).outlineStyle);
  check(
    'phone: a tap off the book puts the keyboard away (with no ring drawn round the book: a finger is in use, not the keys); the words stay, and have kept themselves',
    (await focused(page)) !== 'words' && ring === 'none' && (await typingOf(page)) === null && (await writing(page)) && (await wordsOf(page))?.[0]?.text === TAPPED && p.posts.length === 1 && q.pending.length === 1 && q.pending[0].message === TAPPED,
    JSON.stringify({ focus: await focused(page), ring, pending: q.pending.map((e) => e.message) }),
  );

  // A finger draws: down the page, where a swipe would otherwise scroll the window, and across it,
  // where a swipe turns every other page. The page stays where it is, and no keyboard comes up.
  await page.waitForTimeout(1500);
  await settled(page);
  const still = await point(page, 500, 700);
  const DOWN = [[300, 840], [300, 920], [300, 1000], [300, 1080], [300, 1160]];
  const ACROSS = [[420, 960], [520, 950], [620, 970], [720, 960]];
  await drawFinger(cdp, page, DOWN);
  await page.waitForFunction(() => window.__journal.ink()?.length === 1, null, { timeout: 8000 }).catch(() => {});
  await drawFinger(cdp, page, ACROSS);
  await page.waitForFunction(() => window.__journal.ink()?.length === 2, null, { timeout: 8000 }).catch(() => {});
  const fingered = await inkOf(page);
  const after = { writing: await writing(page), focus: await focused(page), moved: dist(await point(page, 500, 700), still), said: await p.live() };
  check('phone: a finger draws on "Your page", down it and across it', fingered?.length === 2 && follows(fingered[0], DOWN) && follows(fingered[1], ACROSS), JSON.stringify(fingered));
  check('phone: the page stays put under the finger, and no keyboard is asked for', after.writing && after.moved < 1 && after.focus !== 'words' && !/The end/.test(after.said), JSON.stringify(after));
  await pencilStill(page, false);
  await p.shot('phone-drawn');
  await kept(page).catch(() => {});
  q = await queue();
  check('phone: the drawing keeps itself too, with the words: one note', p.posts.length === 1 && q.pending.length === 1 && q.pending[0].message === TAPPED && JSON.stringify(q.pending[0].ink) === JSON.stringify(fingered) && JSON.stringify((await stored(page)).note?.ink) === JSON.stringify(fingered), JSON.stringify(q.pending).slice(0, 140));

  // A quick, long, level swipe across "Your page" is for turning it, as it is on every other page: it goes back
  // to his page, draws nothing, and sends nothing.
  await page.waitForTimeout(1500);
  await settled(page);
  const sent = p.posts.length + p.puts.length;
  const LEVEL = [[150, 700], [850, 700]];
  await swipeFinger(cdp, page, ...LEVEL, { steps: 5, ms: 40 });
  await p.said(/My journal\./).catch(() => {});
  await page.waitForTimeout(1500);
  await settled(page);
  const back = await point(page, 500, 760);
  // (Long enough for a save to have gone, were there anything new to save.)
  await page.waitForTimeout(4500);
  const flicked = { ink: await inkOf(page), sent: p.posts.length + p.puts.length - sent, back: Math.round(back.x), said: (await p.live()).slice(0, 40), queued: (await queue()).pending[0]?.ink?.length };
  check("phone: a quick, level swipe across \"Your page\" turns back to his page, as a swipe does any page; it draws nothing, and sends nothing", JSON.stringify(flicked.ink) === JSON.stringify(fingered) && flicked.sent === 0 && back.x > view.width && /^My journal\./.test(flicked.said) && flicked.queued === 2, JSON.stringify(flicked));
  await p.shot('phone-flicked');
  // Back to it, and the same stroke drawn slowly is a line, as any other.
  await page.touchscreen.tap(stage.x + stage.width * 0.8, stage.y + stage.height * 0.5);
  await p.said(/Your page/).catch(() => {});
  await page.waitForTimeout(1500);
  await settled(page);
  const here = await point(page, 500, 760);
  await swipeFinger(cdp, page, ...LEVEL, { steps: 8, ms: 80 });
  await page.waitForFunction(() => window.__journal.ink()?.length === 3, null, { timeout: 8000 }).catch(() => {});
  const slow = await inkOf(page);
  await kept(page).catch(() => {});
  q = await queue();
  check('phone: the same swipe made slowly is a line on "Your page", and keeps itself with the rest', slow?.length === 3 && follows(slow[2], LEVEL) && dist(await point(page, 500, 760), here) < 1 && here.x > stage.width * 0.3 && here.x < stage.width * 0.7 && q.pending[0]?.ink?.length === 3 && p.posts.length === 1, JSON.stringify(slow?.[2]));
  await page.waitForTimeout(1500);
  await p.shot('phone-left');
  await p.clean('phone');
  await p.close();
}

async function limit(browser) {
  // This server is fresh, with three notes a day from one address.
  const p = await open(browser);
  const { page } = p;
  const direct = (message) => fetch(`${BASE}/api/journal/entries/`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ message }) });
  await page.goto(`${BASE}/fun/journal/?flat`, { waitUntil: 'load' });
  await page.waitForSelector('[data-journal][data-mode="flat"]');
  await page.fill(FIELD, 'Note 1 of the day.');
  await kept(page);
  await leave({ message: 'Note 2 of the day.' }, false);
  await leave({ message: 'Note 3 of the day.' }, false);
  const fourth = await direct('Note 4 of the day.');
  check('limit: three notes a day from one address, and no more', fourth.status === 429 && (await fourth.json()).reason === 'ip' && (await queue()).pending.length === 3);

  // Changing a note is not another note: it can be saved again as often as it changes.
  for (const text of ['Note 1 of the day, changed.', 'Note 1 of the day, changed twice.']) {
    await page.fill(FIELD, text);
    await kept(page);
  }
  const q = await queue();
  check('limit: a note that is changed is saved again all the same: that is not a new note', q.pending.length === 3 && q.pending.some((e) => e.message === 'Note 1 of the day, changed twice.') && (await page.locator('[data-note]').textContent()) === '', JSON.stringify(q.pending.map((e) => e.message)));

  // Someone else at the same address (another browser): turned down kindly, and their words stay where they wrote them.
  const other = await open(browser);
  await other.page.goto(`${BASE}/fun/journal/?flat`, { waitUntil: 'load' });
  await other.page.waitForSelector('[data-journal][data-mode="flat"]');
  await other.page.fill(FIELD, 'One too many.');
  await other.page.waitForFunction(() => document.querySelector('[data-note]').textContent !== '', null, { timeout: 20_000 }).catch(() => {});
  const why = await other.page.locator('[data-note]').textContent();
  const theirs = await stored(other.page);
  check('limit: the fourth note in a day is turned down kindly (to a screen reader), and kept in the field (and in this browser, for tomorrow)', why === "That's enough for one day. Come back tomorrow." && (await other.page.inputValue(FIELD)) === 'One too many.' && theirs.note?.blocks?.[0]?.text === 'One too many.' && theirs.note?.id === undefined && (await queue()).pending.length === 3, why);

  // The first visitor takes their note out again: that leaves room for another.
  await page.fill(FIELD, '');
  await quiet(page);
  const room = await direct('Note 4 of the day.');
  check('limit: a note taken out by its writer gives its place in the day back', room.status === 201 && (await queue()).pending.length === 3, String(room.status));
  await p.clean('limit');
  await other.clean('limit (other)');
  await p.close();
  await other.close();
}

async function owner(browser) {
  // Two visitors each write a note (on the plain page: a note saves itself there too), signed in words.
  const plain = async (v) => {
    await v.page.goto(`${BASE}/fun/journal/?flat`, { waitUntil: 'load' });
    await v.page.waitForSelector('[data-journal][data-mode="flat"]');
  };
  const writes = async (text) => {
    const v = await open(browser);
    await plain(v);
    await v.page.fill(FIELD, text);
    await kept(v.page);
    return v;
  };
  const KIND = 'A kind note for the owner.\n— Vi';
  const UNKIND = 'A note he would rather not keep.\n— Mo';
  const visitor = await writes(KIND);
  await new Promise((r) => setTimeout(r, 150));
  const second = await writes(UNKIND);

  const p = await open(browser);
  const { page } = p;
  const res = await page.goto(`${BASE}/fun/journal/admin/`, { waitUntil: 'load' });
  check('owner: the queue page is there, and asks not to be indexed', res.status() === 200 && (await page.locator('meta[name="robots"]').getAttribute('content')) === 'noindex, nofollow');
  check('owner: it is not in the sitemap', !/journal\/admin/.test(await (await fetch(`${BASE}/sitemap-0.xml`)).text()));
  await page.fill('[data-token]', 'not-the-token');
  await page.click('[data-key-form] button');
  await page.waitForFunction(() => /isn't the server's/.test(document.querySelector('[data-status]').textContent));
  check('owner: a wrong token opens nothing', await page.locator('[data-lists]').isHidden());
  await page.fill('[data-token]', TOKEN);
  await page.click('[data-key-form] button');
  await page.waitForSelector('[data-lists]:not([hidden])');
  const waiting = await page.locator('[data-pending] li').evaluateAll((els) => els.map((e) => e.querySelector('.ja-words').textContent));
  check('owner: the right one shows what is waiting, newest first, its words read down the page', waiting.join('|') === `${UNKIND}|${KIND}`, waiting.join('|'));
  check('owner: and says how notes get in', /Every note waits here until you glue it in/.test(await page.locator('[data-mode]').textContent()));
  await p.shot('owner-queue');

  // The first visitor is still at it: the note changes after the owner's page showed it. "Glue it in" then glues
  // nothing in unseen: the page shows the note as it is now, and says so.
  const SECOND_THOUGHT = 'A kind note for the owner, with a second thought.\n— Vi';
  await visitor.page.fill(FIELD, SECOND_THOUGHT);
  await kept(visitor.page);
  await page.locator('[data-pending] li', { hasText: 'A kind note' }).locator('button[data-action="approve"]').click();
  await page.waitForFunction(() => /changed after this page showed it/.test(document.querySelector('[data-status]').textContent), null, { timeout: 8000 }).catch(() => {});
  const again = await page.locator('[data-pending] li', { hasText: 'A kind note' }).evaluate((li) => ({ words: li.querySelector('.ja-words').textContent, by: li.querySelector('.ja-by').textContent }));
  check('owner: a note its writer changed after the page showed it is not glued in unseen: the page shows it as it is now, and says so', /changed after this page showed it/.test(await page.locator('[data-status]').textContent()) && again.words === SECOND_THOUGHT && / · changed /.test(again.by) && (await publicList()).entries.length === 0 && (await queue()).pending.length === 2, JSON.stringify(again));
  const untouched = await page.locator('[data-pending] li', { hasText: 'rather not keep' }).locator('.ja-by').textContent();
  check('owner: a note that has not changed since it was written does not say it has', !/changed/.test(untouched), untouched);
  // Looked at again, it goes in.
  await page.locator('[data-pending] li', { hasText: 'A kind note' }).locator('button[data-action="approve"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-published] li').length === 1);
  await page.locator('[data-pending] li', { hasText: 'rather not keep' }).locator('button[data-action="reject"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-pending] li').length === 0);
  const pub = await publicList();
  check('owner: "Glue it in" puts one in the journal; "Turn it down" removes the other for good', pub.entries.length === 1 && pub.entries[0].message === SECOND_THOUGHT && (await queue()).pending.length === 0, JSON.stringify(pub.entries.map((e) => e.message)));
  check('owner: the token is kept for this tab only', (await page.evaluate(() => sessionStorage.getItem('journal:admin'))) === TOKEN && (await page.evaluate(() => localStorage.getItem('journal:admin'))) === null);

  // A note with a drawing: no filter can judge one, so the queue shows it to him. (Left through the API:
  // the plain page cannot draw.) And one with a drawing and no words at all.
  const BOAT = [[200, 800, 260, 900, 640, 900, 720, 800, 200, 800], [450, 800, 450, 480], [450, 480, 640, 760, 450, 760], [300, 430]];
  await leave({ blocks: [{ x: 120, y: 200, text: 'A boat for the owner.' }, { x: 500, y: 1100, text: '— Kai, Tarifa' }], ink: BOAT }, false);
  await leave({ ink: [[100, 100, 300, 300], [300, 100, 100, 300]] }, false);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('[data-lists]:not([hidden])');
  await page.waitForFunction(() => document.querySelectorAll('[data-pending] li').length === 2);
  const drawn = await page.locator('[data-pending] li').evaluateAll((els) =>
    els.map((e) => {
      const svg = e.querySelector('.ja-ink svg');
      const words = e.querySelector('.ja-words');
      return { words: words.textContent, wordsShown: words.getBoundingClientRect().height > 0, d: svg?.querySelector('path')?.getAttribute('d') ?? null, w: svg?.getBoundingClientRect().width ?? 0, h: svg?.getBoundingClientRect().height ?? 0, paper: svg ? getComputedStyle(svg.parentElement).backgroundColor : null, buttons: [...e.querySelectorAll('button')].map((b) => b.textContent).join('|') };
    }),
  );
  const boat = drawn.find((e) => e.words === 'A boat for the owner.\n— Kai, Tarifa');
  const wordless = drawn.find((e) => e.words === '');
  check(
    'owner: a waiting note with a drawing shows the drawing, to be judged with its words',
    boat?.d === 'M200 800L260 900L640 900L720 800L200 800M450 800L450 480M450 480L640 760L450 760M298.4 430a1.6 1.6 0 1 0 3.2 0a1.6 1.6 0 1 0 -3.2 0' && boat.w > 100 && boat.h > 80 && boat.paper === 'rgb(238, 225, 196)' && boat.buttons === 'Glue it in|Turn it down',
    JSON.stringify(boat),
  );
  check('owner: and so does a drawing left with no words', wordless?.d === 'M100 100L300 300M300 100L100 300' && wordless.w > 60 && !wordless.wordsShown && wordless.buttons === 'Glue it in|Turn it down', JSON.stringify(wordless));
  check('owner: neither is in the journal until he glues it in', (await publicList()).entries.length === 1 && (await queue()).pending.length === 2);
  if (args.shots) await page.screenshot({ path: path.join(OUT, 'owner-drawings.png'), fullPage: true });
  // He turns the wordless one down; the boat stays waiting (the visitor's check below counts what is in the journal).
  await page.locator('[data-pending] li').filter({ hasNotText: 'A boat for the owner.' }).locator('button[data-action="reject"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-pending] li').length === 1);
  check('owner: "Turn it down" removes a drawing for good, like any note', (await queue()).pending.length === 1 && (await queue()).pending[0].message === 'A boat for the owner.\n— Kai, Tarifa');
  await p.clean('owner');
  await p.close();

  // The visitors come back. One finds their note in the journal, and their page blank for another.
  const returns = async (v) => {
    await plain(v);
    await v.page.waitForFunction(() => document.querySelectorAll('[data-list] li').length === 1);
    return {
      list: await v.page.locator('[data-list] li').evaluateAll((els) => els.map((e) => ({ pending: 'pending' in e.dataset, text: e.textContent.replace(/\s+/g, ' ').trim() }))),
      words: await v.page.inputValue(FIELD),
      saved: await marked(v.page),
      local: await stored(v.page),
    };
  };
  const back = await returns(visitor);
  check('owner: the visitor then finds the kind note in the journal, and nothing of it waiting on their page', back.list.length === 1 && !back.list[0].pending && /A kind note for the owner, with a second thought\. — Vi/.test(back.list[0].text) && back.words === '' && !back.saved && back.local.note === undefined, JSON.stringify(back));
  // The other finds theirs gone: it was turned down, and nothing is said about it.
  const gone = await returns(second);
  check('owner: the visitor whose note was turned down finds their page blank again', gone.list.length === 1 && /A kind note/.test(gone.list[0].text) && gone.words === '' && !gone.saved && gone.local.note === undefined && (await second.page.locator('[data-note]').textContent()) === '', JSON.stringify(gone));
  await visitor.clean('visitor');
  await second.clean('visitor (turned down)');
  await visitor.close();
  await second.close();
}

async function fun(browser) {
  const p = await open(browser, { viewport: { width: 1440, height: 860 } });
  const { page } = p;
  await page.goto(`${BASE}/fun/`, { waitUntil: 'load' });
  const card = page.locator('[data-card]', { has: page.locator('canvas[data-preview="journal"]') });
  check('fun: the journal has a card with a link to its page', (await card.count()) === 1 && (await card.locator('a').first().getAttribute('href')) === '/fun/journal/');
  await card.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('canvas[data-preview="journal"]').closest('[data-card]').hasAttribute('data-live'), null, { timeout: 30_000 }).catch(() => {});
  check('fun: its card shows the journal itself, running', await card.evaluate((el) => el.hasAttribute('data-live')));
  // (It turns a page every few seconds of its own time, which in software is longer: the first note's page is waited for.)
  await page.waitForFunction(() => window.__inked.some((t) => t.w === 1000 && t.h === 1400), null, { timeout: 60_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const words = await inked(page, true);
  check('fun: and its pages, turning by themselves, have nothing written on them but what visitors wrote', words.length > 0 && theirs(words, ['Hello from Lisbon!', '— Ana, Lisbon']), words.join(' | ').slice(0, 200));
  await p.shot('fun-card');
  await p.clean('fun');
  await p.close();
}

// ── Run ──────────────────────────────────────────────────────────────────────

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({ env: BROWSER_ENV, ...(args.gl ? { args: ['--use-angle=gl-egl', '--use-gl=angle', '--ignore-gpu-blocklist', '--enable-gpu'] } : {}) });
let server;
/** A fresh server (an empty journal) for each group that counts entries or notes. */
async function fresh(perIp = 50) {
  server?.kill();
  await new Promise((r) => setTimeout(r, 200));
  server = await startServer(perIp);
}
try {
  console.log(`journal e2e against ${BASE}\n`);
  if (want('book')) {
    await fresh();
    await book(browser);
  }
  if (want('flat')) {
    await fresh();
    await flat(browser);
  }
  if (want('write')) {
    await fresh();
    await write(browser);
  }
  if (want('keys')) {
    await fresh();
    await keys(browser);
  }
  if (want('draw')) {
    await fresh();
    await draw(browser);
  }
  if (want('save')) {
    await fresh();
    await save(browser);
  }
  if (want('phone')) {
    await fresh();
    await phone(browser);
  }
  if (want('limit')) {
    await fresh(3);
    await limit(browser);
  }
  if (want('owner')) {
    await fresh();
    await owner(browser);
  }
  if (want('fun')) {
    await fresh();
    await leave({ message: 'Hello from Lisbon!', name: 'Ana', from: 'Lisbon' });
    await fun(browser);
  }
} finally {
  await browser.close();
  server?.kill();
}
console.log(`\n${failed ? `${failed} check(s) failed` : 'all checks passed'}`);
process.exit(failed ? 1 : 0);
