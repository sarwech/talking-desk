/**
 * Browser check of the home page ("/": the office) against the production
 * server (server.mjs, so the real CSP), in Chromium. The talk API is mocked in
 * the page, and nothing outside this server is reached: YouTube, Goodreads and
 * the radio's feeds are answered with stand-ins. No keys, no network.
 *
 *   npm run build
 *   node test/e2e/office.e2e.mjs [--dir .] [--port 4780] [--out test-results/office-e2e] [--only idle,ask,...] [--shots]
 *
 *   --dir <path>   where server.mjs and dist/ are (default: the project)
 *   --base <url>   test a server that is already running instead of starting one
 *   --only <list>  idle,light,lamp,face,answers,ask,voice,outro,url,menu,props,toys,tv,shelf,pages
 *   --shots        also save screenshots of every state to --out
 *
 * The page decides day or evening by the visitor's clock, so every page here
 * has its clock set (and running): 13:00 unless a check is about the evening.
 *
 * What it checks:
 *   idle   at six window sizes: no scrolling, the photograph covers the window, one
 *          headline with one slim prompt box under it (clear of him) and no other
 *          words, the top bar with only the menu key, the clock at London time, his
 *          name on the desk, what is the largest paint
 *   light  the day picture and face by day, the evening ones from 19:00
 *   lamp   pressing the lamp switches between them, and his face with it; the clock
 *          is London's wherever the visitor is
 *   face   his face lies on the picture, looks no further than it may, holds his
 *          shoulders still, keeps still for reduced motion, and can be left out
 *   answers  as the site ships (site.yaml → talk.live: false): a field beside the questions,
 *          no mic, each ready-made answer played from its file (public/talk/answers/), a typed
 *          question that isn't one of them answered in the chat, nothing asked of the talk API;
 *          ⌘K "Type a question" and /?talk=voice open talk mode with the field focused
 *   ask    a question through the prompt box: the chat, two exchanges, the picture dims
 *          (this and every other scenario see live answers: the page is rewritten without
 *          data-curated, as with talk.live: true)
 *   voice  the mic button starts voice mode
 *   outro  the day's prompts run out: the card with how to reach him, Back, and
 *          asking again bringing the card up again (also after a reload); a time
 *          limit, when the server sets one, still counts down
 *   url    /?talk=text and /?talk=voice
 *   menu   the quick menu's two talk entries, with About right under them
 *   props  the dot on him moves in on him and opens the prompt box up, the keyboard
 *          opens the menu, the laptop leads to About
 *   toys   the radio, the loop station and the journal open in place and close every way there is
 *   tv     the TV: the camera moves in on the real set, a trailer on its own glass, its dials, static, closing
 *   shelf  the bookshelf: the close-up and the covers only once it is open, cards, links, and
 *          the radio on its top shelf, which goes straight to the radio
 *   pages  /about/, /fun/, /fun/loops/ and /fun/podcasts/ still work, with no links
 *          hanging in the top bar
 *
 * What the template doesn't ship is checked only where the build has it: his face's frames
 * (public/face/, public/face-evening/), the ready-made answers (public/talk/answers/) and their video
 * face (their clips and public/avatar/idle-*.mp4), the book covers (public/office/books/), his portrait
 * (public/me.jpg), and the archive (only there when the persona has posts). Without one, each check
 * of it (or the part of a check about it) says SKIP and why; everything else is checked as ever.
 *
 * Exits non-zero if any check fails.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const { values: args } = parseArgs({
  options: {
    dir: { type: 'string', default: ROOT },
    port: { type: 'string', default: '4780' },
    base: { type: 'string' },
    out: { type: 'string', default: path.join(ROOT, 'test-results/office-e2e') },
    only: { type: 'string' },
    shots: { type: 'boolean', default: false },
  },
});
const BASE = (args.base ?? `http://127.0.0.1:${args.port}`).replace(/\/$/, '');
const OUT = path.resolve(args.out);
const want = (name) => !args.only || args.only.split(',').includes(name);

const DAY = '2026-11-11T13:00:00';
const EVENING = '2026-11-11T21:30:00';
const FIXTURE = await readFile(new URL('../fixtures/talk/text-answer.ndjson', import.meta.url), 'utf8');
const SENTENCES = FIXTURE.trim()
  .split('\n')
  .map((l) => JSON.parse(l))
  .filter((l) => l.type === 'sentence');
const GREETING = ["Hey, I'm an AI version of Sarwech.", "Ask me what I'm building, or tell me what you're working on."];
const GREETING_NDJSON = `${SENTENCES.slice(0, 2)
  .map((l, i) => JSON.stringify({ ...l, text: GREETING[i] }))
  .join('\n')}\n{"type":"done"}\n`;
/** A 1 x 1 transparent PNG, for pictures that would come from somewhere else. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const SIZES = {
  'laptop-1280': { viewport: { width: 1280, height: 720 } },
  'laptop-1440': { viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 },
  'laptop-1920': { viewport: { width: 1920, height: 1080 } },
  'iphone-13': { ...devices['iPhone 13'] },
  'phone-360': { viewport: { width: 360, height: 740 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  'ipad-portrait': { viewport: { width: 768, height: 1024 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};
const NARROW = new Set(['iphone-13', 'phone-360', 'ipad-portrait']);

const results = [];
let failed = 0;
let skipped = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
/** A check that can't be made with this build, and why. */
function skip(name, why) {
  skipped++;
  console.log(`SKIP  ${name}  (${why})`);
}

/** What this build has of what the template doesn't ship (found out once the server is up: see the end). */
const HAVE = { face: false, faceEvening: false, answers: false, video: false, covers: false, portrait: false, archive: false };
const WHY = {
  face: "no frame atlas in this build (public/face/): his face is the photograph's",
  faceEvening: 'no evening frame atlas in this build (public/face-evening/, beside public/face/)',
  answers: 'no answers made ahead of time in this build (public/talk/answers/): the prompt bar offers no question',
  video: "no video face for the ready-made answers in this build (each answer's clips, public/avatar/idle-*.mp4, and his face's frames)",
  covers: "no book covers in this build (public/office/books/, named by each book's cover in site.yaml)",
  portrait: 'no portrait in this build (public/me.jpg)',
  archive: 'no archive in this build: the persona has no posts',
};
/** `ok` as it is, or the answer of the function it is (called only when the check is made). */
const value = (ok) => (typeof ok === 'function' ? ok() : ok);
/** A check of something this build may not have (`what`, a key of HAVE): made where it has it, skipped where not. */
function needs(what, name, ok, detail = '') {
  if (HAVE[what]) check(name, value(ok), detail);
  else skip(name, WHY[what]);
}
/**
 * A check part of which is about something this build may not have (`what`): where it has it, the check as
 * ever (`full`: [name, ok]); where not, the rest of it (`rest`: [name, ok]) is checked, and the part about
 * that (`part`, its name) says SKIP.
 */
function partly(what, full, rest, part, detail = '') {
  if (HAVE[what]) return check(full[0], value(full[1]), detail);
  check(rest[0], value(rest[1]), detail);
  skip(part, WHY[what]);
}

// ── Server ───────────────────────────────────────────────────────────────────

const JOURNAL_DATA = path.join(OUT, 'journal-data');
/** What this check's own server has in its journal (every note, waiting or not). */
async function journalNotes() {
  try {
    return JSON.parse(await readFile(path.join(JOURNAL_DATA, 'journal.json'), 'utf8')).entries;
  } catch {
    return [];
  }
}

async function startServer() {
  if (await fetch(`${BASE}/healthz`).then(() => true, () => false)) throw new Error(`port ${args.port} is already in use (pass --base to test a running server)`);
  const scrub = /^(ANTHROPIC_|CLAUDE_|ELEVENLABS_|CUSTOM_LLM_|SESSION_SECRET|SITE_ORIGINS|TALK_|JOURNAL_|PORT$|HOST$)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !scrub.test(k)));
  // The journal (opened in place on the home page) keeps its file with the test's other output: an empty one each run.
  await rm(JOURNAL_DATA, { recursive: true, force: true });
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
      ANTHROPIC_API_KEY: 'test',
      ELEVENLABS_API_KEY: 'placeholder',
      SESSION_SECRET: 'office-e2e-session-secret-0123456789abcdef',
      SITE_ORIGINS: BASE,
      JOURNAL_DIR: JOURNAL_DATA,
      JOURNAL_PER_IP_DAILY: '50',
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

// ── The page ─────────────────────────────────────────────────────────────────

const BROWSER_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k)));
const BROWSER_ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];

/** Runs in every frame before anything else: remembers what the security policy refused. */
function instrument() {
  window.__csp = [];
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
}

/**
 * Runs in every frame before anything else: the page's clock starts at `start`
 * (a local time, as the page reads it) and runs on from there. Only Date is
 * moved: timers, animation and performance.now() are the browser's own.
 */
function setClock(start) {
  const Real = Date;
  const shift = new Real(start).getTime() - Real.now();
  window.Date = class extends Real {
    constructor(...a) {
      if (a.length) super(...a);
      else super(Real.now() + shift);
    }
    static now() {
      return Real.now() + shift;
    }
  };
}

/**
 * A page of the given size whose clock is set, with the talk API mocked and
 * everything outside this server answered by stand-ins.
 * `prompts`: how many questions the mocked server answers before the visitor's are used.
 * `used`: the server says they were used already (an earlier visit).
 * `limit`: a time limit as well, as a server with a short TALK_SECONDS sets: `{ window, left }` in ms.
 * `timezoneId`: where the visitor is.
 */
async function open(browser, size, { clock = DAY, prompts = 10, used = false, limit, reducedMotion = 'no-preference', colorScheme = 'light', rewrite, timezoneId, live = true } = {}) {
  // A size of our own, or one of Playwright's devices by name ("iPhone 13 landscape").
  const context = await browser.newContext({ ...(SIZES[size] ?? devices[size]), reducedMotion, colorScheme, ...(timezoneId ? { timezoneId } : {}) });
  await context.addInitScript(instrument);
  await context.addInitScript(setClock, clock);
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  const outside = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  page.on('request', (r) => requests.push(r.url().replace(BASE, '')));

  const DAY_MS = 24 * 3600_000;
  const talk = { modes: [], questions: [], uploads: 0, refused: 0 };
  await context.route('**/api/talk/session', async (route) => {
    const mode = JSON.parse(route.request().postData() || '{}').mode;
    talk.modes.push(mode);
    // The page's own idea of now (its clock is set).
    const now = await page.evaluate(() => Date.now());
    if (used || talk.questions.length >= prompts) {
      talk.refused++;
      return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ reason: 'used', retryAt: now + 20 * 3600_000 }) });
    }
    // A window is the day the prompts are for, unless the server sets a time limit too.
    const windowStart = limit ? now + limit.left - limit.window : now - 5000;
    const deadline = limit ? now + limit.left : windowStart + DAY_MS;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mode, deadline, windowStart, nextWindowAt: windowStart + DAY_MS, serverNow: now, sessionId: 'sess_office_e2e' }) });
  });
  const ndjson = (body) => ({ status: 200, contentType: 'application/x-ndjson; charset=utf-8', body });
  await context.route('**/api/talk/text', async (route) => {
    if (talk.questions.length >= prompts) return route.fulfill(ndjson('{"type":"error","code":"turns"}\n'));
    talk.questions.push(JSON.parse(route.request().postData() || '{}').message);
    // With each answer the server says how many prompts are left.
    await route.fulfill(ndjson(FIXTURE.replace('{"type":"done"}', JSON.stringify({ type: 'done', left: prompts - talk.questions.length }))));
  });
  await context.route('**/api/talk/greeting', (route) => route.fulfill(ndjson(GREETING_NDJSON)));
  await context.route('**/api/talk/voice', async (route) => {
    talk.uploads++;
    await route.fulfill(ndjson(`{"type":"heard","text":""}\n{"type":"done"}\n`));
  });
  // The radio reads real podcast feeds on the server: here its stations are simply off air.
  await context.route('**/api/radio/stations/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stations: [] }) }));
  // Anything outside this server: a stand-in page or picture, and a note that it was asked for.
  await context.route(
    (url) => !url.href.startsWith(BASE) && /^https?:$/.test(url.protocol),
    async (route) => {
      const req = route.request();
      outside.push(req.url());
      if (req.resourceType() === 'image') return route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL });
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stand-in</title><body style="margin:0;background:#111">' });
    },
  );
  // Live answers (a field, the mic): the page as with talk.live: true. The site ships without them.
  const asLive = (html) => (live ? html.replace(/(<section[^>]*?) data-curated(?:="")?/, '$1') : html);
  if (rewrite || live) {
    await page.route((url) => url.href.startsWith(`${BASE}/`) && url.pathname === '/', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, body: asLive(rewrite ? rewrite(await res.text()) : await res.text()) });
    });
  }

  const stage = page.locator('[data-stage]');
  const helpers = {
    context,
    page,
    errors,
    requests,
    outside,
    talk,
    stage,
    async goto(pathname = '/') {
      await page.goto(`${BASE}${pathname}`, { waitUntil: 'load' });
    },
    /** His face has taken its place on the picture (without his face's frames: the page has settled). */
    faceLive: () => (HAVE.face ? page.waitForSelector('.office-face .face[data-face="atlas"] canvas', { timeout: 20_000 }) : page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {})),
    cell: () => page.evaluate(() => document.querySelector('.office-face canvas')?.dataset.cell ?? ''),
    phase: () => stage.getAttribute('data-phase'),
    waitPhase: (phase, timeout = 15_000) => page.waitForSelector(`[data-stage][data-phase="${phase}"]`, { state: 'attached', timeout }),
    async shot(name) {
      if (args.shots) await page.screenshot({ path: path.join(OUT, `${name}.png`) });
    },
    /** Console errors, page errors and policy violations so far, in every frame. */
    async problems() {
      const csp = [];
      for (const frame of page.frames()) {
        try {
          csp.push(...((await frame.evaluate(() => window.__csp ?? [])) ?? []));
        } catch {
          // A frame that went away.
        }
      }
      return [...errors, ...csp.map((c) => `csp: ${c}`)];
    },
    async clean(tag) {
      const found = await helpers.problems();
      check(`${tag}: no console errors, no policy violations`, found.length === 0, found.join(' | ').slice(0, 600));
    },
    close: () => context.close(),
  };
  return helpers;
}

const shown = (locator) => locator.evaluate((el) => {
  const s = getComputedStyle(el);
  return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.5 && el.getBoundingClientRect().width > 0;
});
/** The field is on screen, inside its pane, and no chip paints over it. */
const fieldBesideChips = (page, fieldSel, chipSel) =>
  page.evaluate(({ fieldSel, chipSel }) => {
    const field = document.querySelector(fieldSel);
    if (!field) return { shown: false, overlap: true, inside: false, chips: 0, focus: '' };
    const b = field.getBoundingClientRect();
    const s = getComputedStyle(field);
    const shown = s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0.5 && b.width > 40 && b.height > 16;
    const chips = [...document.querySelectorAll(chipSel)].filter((c) => {
      const cs = getComputedStyle(c);
      return c.getClientRects().length > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    });
    const overlap = chips.some((c) => {
      const r = c.getBoundingClientRect();
      return b.left < r.right - 1 && b.right > r.left + 1 && b.top < r.bottom - 1 && b.bottom > r.top + 1;
    });
    const pane = field.closest('[data-talk-live], .office-box')?.getBoundingClientRect();
    const inside = !pane || (b.top >= pane.top - 1 && b.bottom <= pane.bottom + 1 && b.left >= pane.left - 1 && b.right <= pane.right + 1);
    return { shown, overlap, inside, chips: chips.length, focus: document.activeElement?.id ?? '' };
  }, { fieldSel, chipSel });
const round = (n) => Math.round(n * 10) / 10;

// ── Scenarios ────────────────────────────────────────────────────────────────

/** The answers made ahead of time, as the site ships them: the questions are the only way to ask (none: this build has none). */
const ANSWERS_INDEX = new URL('../../public/talk/answers/index.json', import.meta.url);
const ANSWERS = existsSync(ANSWERS_INDEX) ? JSON.parse(await readFile(ANSWERS_INDEX, 'utf8')).answers : null;
/** Each question's answer's first sentence, as its file says it. */
const FIRST = Object.fromEntries(
  await Promise.all(
    Object.entries(ANSWERS ?? {}).map(async ([slug, a]) => [a.q, JSON.parse((await readFile(new URL(`../../public/talk/answers/${slug}.ndjson`, import.meta.url), 'utf8')).split('\n')[0]).text]),
  ),
);

async function answers(browser) {
  if (!HAVE.answers) {
    for (const tag of ['answers laptop-1440', 'answers iphone-13', 'answers menu', 'answers url', 'answers exits', 'answers landscape']) skip(`${tag}: every check of it`, WHY.answers);
    return;
  }
  const qs = Object.values(ANSWERS).map((a) => a.q);
  for (const size of ['laptop-1440', 'iphone-13']) {
    const tag = `answers ${size}`;
    const p = await open(browser, size, { live: false });
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    const rest = await page.evaluate(() => {
      const seen = (sel) => [...document.querySelectorAll(sel)].some((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
      return { field: seen('#talk-prompt'), mic: seen('.office-mic'), send: seen('.office-send'), pick: !!document.querySelector('[data-talk-pick]') };
    });
    check(`${tag}: a field to type in, no mic and no send arrow until there is something to send`, rest.field && !rest.mic && !rest.send && !rest.pick, JSON.stringify(rest));
    await page.locator('#talk-prompt').click();
    await page.waitForTimeout(1300);
    const offered = await page.locator('.office-box .office-chip').evaluateAll((cs) => cs.filter((c) => c.getClientRects().length && getComputedStyle(c).visibility !== 'hidden').map((c) => c.textContent.trim()));
    const asking = await page.evaluate(() => document.querySelector('[data-stage]').hasAttribute('data-ask'));
    const beside = await fieldBesideChips(page, '#talk-prompt', '.office-box .office-chip');
    check(`${tag}: the field opens the questions under it, and they don't cover the field`, asking && offered.join('|') === qs.join('|') && beside.shown && beside.inside && !beside.overlap && beside.focus === 'talk-prompt', JSON.stringify({ offered, beside }));
    await p.shot(`answers-ask-${size}`);
    await page.locator('.office-box .office-chip').first().click();
    await p.waitPhase('live');
    await page.waitForFunction((t) => document.querySelector('.talk-msg-ai')?.textContent.startsWith(t), FIRST[qs[0]], { timeout: 15_000 });
    if (HAVE.video) {
      // The video face (its clips made with the answers): up for the whole conversation, the frame atlas out of sight
      // (once it has faded, in a third of a second).
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.office-face')).opacity) < 0.05, null, { timeout: 3000 }).catch(() => {});
      const video = await page.evaluate(() => ({
        on: document.querySelector('[data-stage]').hasAttribute('data-face-video'),
        loop: document.querySelector('.office-video-idle')?.currentSrc.replace(location.origin, ''),
        atlas: getComputedStyle(document.querySelector('.office-face')).opacity,
      }));
      await page.waitForSelector('.office-video-clip[data-on]', { state: 'attached', timeout: 10_000 });
      check(`${tag}: his face is the video face, the clip with each sentence over its listening loop`, video.on && video.loop === '/avatar/idle-day.mp4' && Number(video.atlas) < 0.05, JSON.stringify(video));
    } else skip(`${tag}: his face is the video face, the clip with each sentence over its listening loop`, WHY.video);
    // The recording may open with a breath of silence: his face, over the next two seconds.
    const poses = [];
    for (let i = 0; i < 20; i++) {
      poses.push(await p.cell());
      await page.waitForTimeout(100);
    }
    needs('face', `${tag}: its answer plays, from a talking pose`, poses.some((c) => ['-8,0', '0,0', '8,0'].includes(c)), [...new Set(poses)].join(' '));
    const chat = await page.evaluate(() => ({
      log: [...document.querySelectorAll('.talk-msg')].map((m) => m.textContent.trim()),
      chips: [...document.querySelectorAll('[data-talk-chips] .office-chip')].filter((c) => c.getClientRects().length).length,
      asked: [...document.querySelectorAll('[data-talk-chips] .office-chip[data-asked]')].filter((c) => c.getClientRects().length).map((c) => c.textContent.trim()),
      form: document.querySelector('[data-talk-form]').getClientRects().length > 0,
      head: document.querySelector('.chat-head').textContent.replace(/\s+/g, ' ').trim(),
    }));
    const besideChat = await fieldBesideChips(page, '#talk-input', '[data-talk-chips] .office-chip');
    check(`${tag}: the chat has the question and its answer, and the questions stay beside the field (the first marked asked)`, chat.log[0] === qs[0] && chat.chips === qs.length && chat.asked.join() === qs[0] && chat.form && besideChat.shown && besideChat.inside && !besideChat.overlap, JSON.stringify({ ...chat, besideChat }).slice(0, 500));
    await page.locator('#talk-input').fill('Tell me a secret');
    await page.locator('#talk-input').press('Enter');
    await page.waitForFunction((line) => [...document.querySelectorAll('.talk-msg-ai')].some((m) => m.textContent.includes(line)), 'I can only answer these for now.', { timeout: 10_000 });
    check(`${tag}: a question that isn't ready-made is answered in the chat, and nothing is asked of the server`, p.requests.filter((r) => r.startsWith('/api/talk')).length === 0 && (await page.locator('.talk-msg-user').nth(1).textContent()) === 'Tell me a secret');
    check(`${tag}: nothing counts down`, !/\d/.test(chat.head), chat.head);
    // A finger: the chat has no header ("Your turn", the line, Mute, End); the sound is in the top left corner,
    // level with the menu key. Elsewhere the header is there and the corner is empty.
    const corner = await page.evaluate(() => {
      const box = (el) => {
        const b = el?.getBoundingClientRect();
        return b && b.width > 1 && getComputedStyle(el).display !== 'none' ? { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) } : null;
      };
      return { head: box(document.querySelector('.chat-head')), volume: box(document.querySelector('[data-talk-volume] .office-volume-key')), key: box(document.querySelector('.menu-btn-key')) };
    });
    if (NARROW.has(size)) {
      const level = corner.volume && corner.key && Math.abs(corner.volume.y + corner.volume.h / 2 - (corner.key.y + corner.key.h / 2)) <= 2;
      check(`${tag}: on a phone the chat has no header, and the sound is in the top left, level with the menu key`, !corner.head && corner.volume && corner.volume.x < 40 && level, JSON.stringify(corner));
      await page.locator('[data-talk-volume]').tap();
      const muted = await page.evaluate(() => [document.querySelector('[data-talk-volume]').getAttribute('aria-pressed'), document.querySelector('[data-talk-mute]').getAttribute('aria-pressed')].join());
      await page.locator('[data-talk-volume]').tap();
      const unmuted = await page.evaluate(() => document.querySelector('[data-talk-volume]').getAttribute('aria-pressed'));
      check(`${tag}: a tap there mutes him, another brings him back, and the chat stays`, muted === 'true,true' && unmuted === 'false' && (await page.evaluate(() => document.querySelector('[data-stage]').dataset.phase)) === 'live', `${muted} / ${unmuted}`);
    } else {
      check(`${tag}: on a wide window the chat keeps its header, and no sound button in the corner`, !!corner.head && !corner.volume, JSON.stringify(corner));
    }
    await p.shot(`answers-chat-${size}`);
    await page.locator('[data-talk-chips] .office-chip').nth(qs.length - 1).click();
    await page.waitForFunction((t) => [...document.querySelectorAll('.talk-msg-ai')].at(-1)?.textContent.startsWith(t), FIRST[qs.at(-1)], { timeout: 15_000 });
    check(`${tag}: another question from the chat plays its answer`, (await page.locator('.talk-msg-user').count()) === 3);
    const api = p.requests.filter((r) => r.startsWith('/api/talk'));
    const files = p.requests.filter((r) => r.startsWith('/talk/answers/') && r.includes('.ndjson'));
    const clips = p.requests.filter((r) => r.startsWith('/talk/answers/clips/'));
    const sentences = ANSWERS[Object.keys(ANSWERS)[0]].sentences + ANSWERS[Object.keys(ANSWERS).at(-1)].sentences;
    partly(
      'video',
      [`${tag}: nothing asked of the talk API; the answers and their clips (the day's) come from their files`, api.length === 0 && p.talk.modes.length === 0 && files.length === 2 && clips.length === sentences && clips.every((c) => c.includes('-day.mp4'))],
      [`${tag}: nothing asked of the talk API; the answers come from their files`, api.length === 0 && p.talk.modes.length === 0 && files.length === 2],
      `${tag}: and their clips (the day's) come from theirs`,
      `api: ${api.join()} files: ${files.join()} clips: ${clips.length}/${sentences}`,
    );
    if (NARROW.has(size)) {
      // No End on a phone: a tap off the chat (on his face) puts it away, and the desk is back.
      const pane = await page.locator('[data-talk-live]').boundingBox();
      await page.touchscreen.tap(pane.x + pane.width / 2, pane.y / 2);
      await p.waitPhase('idle');
      await page.waitForTimeout(800);
      check(`${tag}: a tap off the chat ends it, back to the desk`, !(await page.evaluate(() => document.querySelector('[data-stage]').hasAttribute('data-ask'))) && new URL(page.url()).pathname === '/');
    } else {
      await page.locator('[data-talk-end]').click();
      await p.waitPhase('idle');
    }
    await page.waitForTimeout(500);
    check(`${tag}: when it ends, the frame atlas is his face again`, !(await page.evaluate(() => document.querySelector('[data-stage]').hasAttribute('data-face-video'))) && (await page.locator('.office-video video').count()) === 0);
    await p.clean(tag);
    await p.close();
  }
  // ⌘K "Type a question", and /?talk=voice: talk mode, the field focused, the questions beside it. Never a microphone.
  for (const how of ['menu', 'url']) {
    const tag = `answers ${how}`;
    const p = await open(browser, 'laptop-1440', { live: false });
    const { page } = p;
    await page.addInitScript(() => {
      window.__mic = 0;
      const md = navigator.mediaDevices;
      if (md?.getUserMedia) {
        const gum = md.getUserMedia.bind(md);
        md.getUserMedia = (c) => {
          window.__mic++;
          return gum(c);
        };
      }
    });
    if (how === 'url') {
      await p.goto('/?talk=voice');
      await p.faceLive();
    } else {
      await p.goto('/');
      await p.faceLive();
      await page.keyboard.press('Control+k');
      await page.waitForSelector('dialog#cmdk[open]');
      const menu = await page.evaluate(() => ({
        talk: [...document.querySelectorAll('#cmdk .cmdk-option[data-talk]')].map((o) => o.querySelector('.cmdk-title')?.textContent.trim() ?? o.textContent.trim()),
        theme: [...document.querySelectorAll('#cmdk .cmdk-option[data-action="theme"]')].some((o) => !o.hidden),
      }));
      check(`${tag}: one way to ask in the menu, "Type a question", and no theme switch on the home page (it would change nothing)`, menu.talk.join() === 'Type a question' && !menu.theme, JSON.stringify(menu));
      await page.locator('#cmdk .cmdk-option[data-talk]').click();
    }
    await p.waitPhase('live');
    const beside = await fieldBesideChips(page, '#talk-input', '[data-talk-chips] .office-chip');
    const state = await page.evaluate(() => ({
      phase: document.querySelector('[data-stage]').dataset.phase,
      mode: document.querySelector('[data-stage]').dataset.mode,
      status: document.querySelector('[data-talk-status]')?.textContent.trim(),
      mic: window.__mic,
    }));
    check(`${tag}: opens talk mode with the field focused, the questions beside it, and no microphone`, state.phase === 'live' && state.mode === 'text' && beside.shown && beside.inside && !beside.overlap && beside.chips === qs.length && beside.focus === 'talk-input' && state.mic === 0, JSON.stringify({ ...state, beside }));
    await p.clean(tag);
    await p.close();
  }
  // Ways out of a conversation: Escape and the Back button end it (staying on the page); focus goes back to the field, questions folded.
  {
    const tag = 'answers exits';
    const p = await open(browser, 'laptop-1440', { live: false });
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.locator('#talk-prompt').focus();
    await page.waitForTimeout(400);
    const opened = await fieldBesideChips(page, '#talk-prompt', '.office-box .office-chip');
    const asking = await page.evaluate(() => document.querySelector('[data-stage]').hasAttribute('data-ask'));
    check(`${tag}: focusing the field opens the questions under it, without covering the field`, asking && opened.shown && !opened.overlap && opened.focus === 'talk-prompt', JSON.stringify({ asking, opened }));
    await page.keyboard.press('Shift+Tab');
    await page.waitForTimeout(400);
    const left = await page.evaluate(() => document.querySelector('[data-stage]').hasAttribute('data-ask'));
    check(`${tag}: leaving the field folds the questions again`, !left);
    const fieldFocused = () => page.evaluate(() => document.activeElement?.id === 'talk-prompt');
    const ask = async () => {
      await page.locator('#talk-prompt').click();
      await page.waitForTimeout(200);
      await page.locator('.office-box .office-chip').first().click();
      await p.waitPhase('live');
      await page.waitForTimeout(600);
    };
    await ask();
    await page.keyboard.press('Escape');
    await p.waitPhase('idle');
    await page.waitForTimeout(500);
    check(`${tag}: Escape ends the conversation, folds the questions, and the keyboard is on the field`, (await fieldFocused()) && !(await page.evaluate(() => document.querySelector('[data-stage]').hasAttribute('data-ask'))));
    await ask();
    await page.goBack();
    await p.waitPhase('idle');
    await page.waitForTimeout(500);
    check(`${tag}: so does the Back button, without leaving the page`, new URL(page.url()).pathname === '/' && (await page.locator('[data-stage]').count()) === 1, page.url());
    await ask();
    await page.locator('[data-talk-end]').click();
    await p.waitPhase('idle');
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => ({ status: document.querySelector('[data-stage]').dataset.status ?? '', mute: document.querySelector('[data-talk-mute]').textContent.trim() }));
    check(`${tag}: End too; then nothing says he's still speaking`, (await fieldFocused()) && after.status === '', JSON.stringify(after));
    // A click off the chat (on the photograph) puts it away as well; one in it doesn't.
    await ask();
    const pane = await page.locator('[data-talk-live]').boundingBox();
    await page.mouse.click(pane.x + pane.width / 2, pane.y + pane.height / 2);
    await page.waitForTimeout(400);
    const stays = await page.evaluate(() => document.querySelector('[data-stage]').dataset.phase);
    await page.mouse.click(pane.x + pane.width + 120, pane.y + pane.height / 2);
    await p.waitPhase('idle');
    check(`${tag}: and a click off the chat, not one in it`, stays === 'live', stays);
    await p.clean(tag);
    await p.close();
  }
  // A phone on its side: every question can be reached, and in the chat they are one sideways row.
  {
    const tag = 'answers landscape';
    const p = await open(browser, 'iPhone 13 landscape', { live: false });
    const { page } = p;
    await p.goto('/');
    await page.waitForTimeout(2500);
    await page.locator('#talk-prompt').tap();
    await page.waitForTimeout(1200);
    const last = page.locator('.office-box .office-chip:visible').last();
    await last.scrollIntoViewIfNeeded();
    const reach = await last.evaluate((el) => {
      const b = el.getBoundingClientRect();
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), ih: innerHeight, scroll: document.scrollingElement.scrollTop };
    });
    check(`${tag}: the last question can be brought into the window (the questions scroll inside the box) and the page itself doesn't`, reach.top >= 0 && reach.bottom <= reach.ih && reach.scroll === 0, JSON.stringify(reach));
    await last.tap();
    await p.waitPhase('live');
    await page.waitForTimeout(800);
    const row = await page.evaluate(() => {
      const chips = [...document.querySelectorAll('[data-talk-chips] .office-chip')].filter((c) => c.getClientRects().length);
      const pane = document.querySelector('[data-talk-live]').getBoundingClientRect();
      const tops = new Set(chips.map((c) => Math.round(c.getBoundingClientRect().top)));
      return { rows: tops.size, inPane: chips.every((c) => c.getBoundingClientRect().bottom <= pane.bottom + 1) };
    });
    check(`${tag}: in the chat the questions are one row, inside the chat`, row.rows === 1 && row.inPane, JSON.stringify(row));
    await p.clean(tag);
    await p.close();
  }
}

/** The page at rest, at each size. */
async function idle(browser) {
  for (const size of Object.keys(SIZES)) {
    const tag = `idle ${size}`;
    const p = await open(browser, size);
    const { page } = p;
    await page.addInitScript(() => {
      const seen = (window.__perf = { lcp: [], paint: {}, resources: [], loaded: -1 });
      const watch = (type, each) => new PerformanceObserver((list) => list.getEntries().forEach(each)).observe({ type, buffered: true });
      watch('largest-contentful-paint', (e) => seen.lcp.push({ tag: e.element?.tagName ?? '', cls: e.element?.className ?? '', url: e.url ?? '', size: e.size, at: Math.round(e.startTime) }));
      watch('paint', (e) => (seen.paint[e.name] = Math.round(e.startTime)));
      watch('resource', (e) => seen.resources.push({ name: e.name, start: Math.round(e.startTime), end: Math.round(e.responseEnd), transfer: e.transferSize }));
      watch('navigation', (e) => (seen.loaded = Math.round(e.loadEventEnd)));
    });
    await p.goto('/');
    await page.waitForFunction(() => document.querySelector('.office-shot')?.complete);
    await p.faceLive();
    await page.waitForFunction(() => window.__perf.loaded > 0);
    await page.waitForTimeout(400);

    const info = await page.evaluate(() => {
      const r = (el) => {
        // (No canvas when there are no frames of his face.)
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
      };
      const stage = document.querySelector('[data-stage]');
      const img = document.querySelector('.office-shot');
      const style = getComputedStyle(stage);
      const { resources, lcp, paint, loaded } = window.__perf;
      const res = resources.find((e) => e.name === img.currentSrc);
      const firstScript = Math.min(...resources.filter((e) => /\.js(\?|$)/.test(e.name)).map((e) => e.start));
      const faceAt = resources.find((e) => /\/face(-evening)?\/manifest\.json/.test(e.name))?.start ?? -1;
      return {
        scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerWidth, innerHeight],
        h1: [...document.querySelectorAll('h1')].map((h) => h.textContent.trim().replace(/\s+/g, ' ')),
        italic: document.querySelector('h1 i')?.textContent.trim(),
        // The top bar: nothing but the menu key.
        bar: [...document.querySelectorAll('.topbar a, .topbar button')].map((el) => (el.matches('[data-menu-open]') ? `menu:${el.textContent.trim()}` : `${el.tagName.toLowerCase()}:${el.textContent.trim()}`)),
        barText: document.querySelector('.topbar').textContent.trim(),
        toggle: !!document.querySelector('[data-theme-toggle]'),
        src: img.currentSrc.replace(location.origin, ''),
        priority: img.getAttribute('fetchpriority'),
        preload: document.querySelector('link[rel="preload"][as="image"]')?.getAttribute('imagesrcset')?.split(',').length ?? 0,
        transfer: res ? res.transfer : -1,
        photoAt: res ? [res.start, res.end] : [-1, -1],
        firstScript,
        faceAt,
        loaded,
        fcp: paint['first-contentful-paint'] ?? -1,
        plate: r(document.querySelector('[data-plate]')),
        face: r(document.querySelector('.office-face')),
        canvas: r(document.querySelector('.office-face canvas')),
        canvasTransform: document.querySelector('.office-face canvas')?.style.transform,
        fit: document.querySelector('.office-face .face')?.dataset.fit,
        line: r(document.querySelector('.office-line')),
        // Under the headline: one slim prompt box, and no other words.
        prompt: r(document.querySelector('.office-box')),
        mic: r(document.querySelector('.office-mic')),
        field: document.querySelector('#talk-prompt').tagName,
        placeholder: document.querySelector('#talk-prompt').getAttribute('placeholder'),
        // The suggestions are in the box, folded away until asked for.
        boxChips: [...document.querySelectorAll('.office-box .office-chip')].filter((c) => getComputedStyle(c).visibility !== 'hidden' && c.getBoundingClientRect().height > 2).length,
        moreHeight: document.querySelector('.office-more').getBoundingClientRect().height,
        ask: stage.hasAttribute('data-ask'),
        plateTransform: getComputedStyle(document.querySelector('[data-plate]')).transform,
        sendShown: getComputedStyle(document.querySelector('.office-box .office-send')).display !== 'none',
        note: document.querySelector('.office-note').textContent.trim(),
        hintLine: document.querySelector('.office-hint')?.textContent.trim() ?? null,
        // The clock, and the laptop (its dot opens About).
        clock: r(document.querySelector('.office-clock')),
        clockSays: document.querySelector('.office-clock').getAttribute('aria-label'),
        clockWord: document.querySelector('.clock-label')?.textContent.trim(),
        london: new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()),
        hands: ['hour', 'minute', 'second'].map((h) => document.querySelector(`[data-clock-${h}]`).style.transform),
        nameplate: !!document.querySelector('.office-nameplate'),
        laptop: (() => {
          const dot = document.querySelector('.office-props [data-prop="laptop"]');
          const chip = document.querySelector('[data-shortcut="laptop"]');
          const shown = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
          return { dot: shown(dot) ? r(dot) : null, chip: shown(chip), href: dot?.getAttribute('href'), about: dot?.hasAttribute('data-about-open') };
        })(),
        keyboardDot: (() => {
          const k = document.querySelector('[data-prop="keyboard"]');
          return k.getClientRects().length ? r(k) : null;
        })(),
        wall: [Number(style.getPropertyValue('--wall-head')), Number(style.getPropertyValue('--wall-arm'))],
        props: [...document.querySelectorAll('[data-prop]')].map((el) => `${el.dataset.prop}:${el.tagName.toLowerCase()}`),
        shortcuts: [...document.querySelectorAll('.office-shortcut')].filter((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0).map((el) => el.textContent.trim()),
        lcp: lcp.at(-1),
      };
    });
    const [sw, sh, iw, ih] = info.scroll;
    check(`${tag}: nothing scrolls`, sw <= iw && sh <= ih, `page ${sw}x${sh} in a window of ${iw}x${ih}`);
    check(`${tag}: the photograph covers the window`, info.plate.left <= 0.5 && info.plate.top <= 0.5 && info.plate.right >= iw - 0.5 && info.plate.bottom >= ih - 0.5, `picture ${round(info.plate.left)},${round(info.plate.top)} to ${round(info.plate.right)},${round(info.plate.bottom)}`);
    check(`${tag}: it is served as AVIF, asked for first`, /^\/office\/desk-day-\d+\.avif\?v=[0-9a-f]{8}$/.test(info.src) && info.priority === 'high' && info.preload === 3, `${info.src}, fetchpriority ${info.priority}, ${info.preload} sizes preloaded`);
    check(`${tag}: one headline, its last two words in italics`, info.h1.length === 1 && info.h1[0] === 'Sarwech Shar. I build and grow AI products.' && info.italic === 'AI products.', info.h1.join(' | '));
    // A finger gets the Mac's sign whatever the device; a pointer gets its own platform's.
    const key = NARROW.has(size) ? '⌘K' : 'Ctrl K';
    check(`${tag}: the top bar holds nothing but the menu key: no name, no About, no Fun, no theme switch`, info.bar.join() === `menu:${key}` && info.barText === key && !info.toggle, `${info.bar.join(', ')}; text "${info.barText}"`);
    check(`${tag}: one slim prompt box, a single line with the mic in it and no suggestions`, info.field === 'INPUT' && info.placeholder === 'Ask me anything…' && info.prompt.height >= 48 && info.prompt.height <= 60 && info.mic.left >= info.prompt.left && info.mic.right <= info.prompt.right && info.boxChips === 0 && info.moreHeight < 1 && !info.ask && info.plateTransform === 'none' && !info.sendShown, `${info.field} "${info.placeholder}", box ${round(info.prompt.width)}x${round(info.prompt.height)}, ${info.boxChips} chips showing`);
    check(`${tag}: no other words: nothing under the box, no line at the bottom left`, info.note === '' && info.hintLine === null, `note "${info.note}", hint ${JSON.stringify(info.hintLine)}`);
    check(`${tag}: eight things around the desk, each of them something to press`, info.props.join() === 'me:button,keyboard:button,laptop:a,radio:a,books:button,tv:button,loops:a,journal:a', info.props.join());
    // The clock: on the wall, inside the window, at London's time whatever the visitor's.
    const inWindow = (b, slack = 0.5) => b.left >= -slack && b.top >= -slack && b.right <= iw + slack && b.bottom <= ih + slack;
    const hand = (i) => Number(/rotate\(([\d.]+)deg\)/.exec(info.hands[i])?.[1] ?? NaN);
    const [hh, mm] = info.london.split(':').map(Number);
    const hourAngle = ((hh % 12) + mm / 60) * 30;
    check(`${tag}: a clock on the wall says London, and shows London's time`, info.clockWord === 'LONDON' && info.clockSays === `The time in London: ${info.london}` && inWindow(info.clock) && info.clock.width > 40 && Math.abs(info.clock.width - info.clock.height) < 0.5 && Math.abs((hand(0) % 360) - hourAngle) < 1 && Math.abs((hand(1) % 360) - mm * 6) < 6.5, `${info.clockSays}; ${round(info.clock.width)} px at ${round(info.clock.left)},${round(info.clock.top)}; hands ${info.hands.join(' ')}`);
    // No name plate: the laptop leads to About (a dot on its screen, or its chip in the row).
    check(`${tag}: no name plate; the laptop leads to About`, !info.nameplate && info.laptop.href === '/about/' && info.laptop.about && (NARROW.has(size) ? info.laptop.chip : !!info.laptop.dot && inWindow(info.laptop.dot)), JSON.stringify(info.laptop));
    // His face: the canvas lies exactly on its square of the picture.
    const dx = info.canvas ? Math.abs(info.canvas.left - info.face.left) + Math.abs(info.canvas.top - info.face.top) + Math.abs(info.canvas.width - info.face.width) + Math.abs(info.canvas.height - info.face.height) : NaN;
    const expected = { left: info.plate.left + 0.4531 * info.plate.width, top: info.plate.top + 0.1389 * info.plate.height, side: 0.2292 * info.plate.width };
    needs('face', `${tag}: his face lies exactly on its square of the picture, untransformed`, dx < 0.5 && info.fit === 'picture' && info.canvasTransform === '' && Math.abs(info.face.left - expected.left) < 1 && Math.abs(info.face.top - expected.top) < 1 && Math.abs(info.face.width - expected.side) < 1, `canvas off by ${round(dx)} px; square at ${round(info.face.left)},${round(info.face.top)} side ${round(info.face.width)}`);

    // His hair: its left edge is about a quarter into his face's square, its top a fifth down.
    const hairLeft = info.face.left + info.face.width * 0.24;
    const hairTop = info.face.top + info.face.height * 0.2;
    if (NARROW.has(size)) {
      const faceMid = (info.face.left + info.face.right) / 2;
      check(`${tag}: his face is in the middle of the window`, Math.abs(faceMid - iw / 2) < iw * 0.12, `face centre at ${round(faceMid)} of ${iw}`);
      check(`${tag}: the headline is at the top, and ends above his hair`, info.line.top < ih * 0.3 && info.line.bottom <= hairTop + 2, `headline ${round(info.line.top)} to ${round(info.line.bottom)}; his hair from ${round(hairTop)}`);
      check(`${tag}: chips for the things that open (the prompt box needs none)`, info.shortcuts.join() === 'Laptop,Radio,Books,TV,Loop station,Journal', info.shortcuts.join());
      check(`${tag}: the clock hangs beside his head, under the headline`, info.clock.top >= info.line.bottom && info.clock.right <= hairLeft, `clock ${round(info.clock.left)}-${round(info.clock.right)} x ${round(info.clock.top)}-${round(info.clock.bottom)}; headline ends ${round(info.line.bottom)}, his hair from ${round(hairLeft)}`);
      // Along the bottom: the row of chips, then the prompt box. The keyboard's dot is not drawn (they lie over it).
      const row = await page.locator('.office-shortcuts').boundingBox();
      check(`${tag}: the prompt box lies across the bottom, under the row of chips and off his face`, row.y + row.height <= info.prompt.top + 1 && info.prompt.top >= info.face.top + info.face.height * 0.86 && info.prompt.width > iw * 0.8, `chips end ${round(row.y + row.height)}, box ${round(info.prompt.top)} to ${round(info.prompt.bottom)}; face ${round(info.face.top)} to ${round(info.face.bottom)}`);
      check(`${tag}: the keyboard's dot is not drawn under the row of chips`, info.keyboardDot === null);
    } else {
      // The wall's limits in the picture: beside his head, and beside his arm.
      const headX = info.plate.left + info.wall[0] * info.plate.width;
      check(`${tag}: the headline stops before his head`, info.line.right <= headX + 1, `headline ends ${round(info.line.right)}, his head starts ${round(headX)}`);
      check(`${tag}: the clock hangs clear of the headline and of his hair`, info.clock.left >= info.line.right + 8 && info.clock.bottom <= hairTop && info.clock.top >= 0, `clock ${round(info.clock.left)}-${round(info.clock.right)} x ${round(info.clock.top)}-${round(info.clock.bottom)}; headline ends ${round(info.line.right)}, his hair from ${round(hairTop)}`);
      const armX = info.plate.left + info.wall[1] * info.plate.width;
      check(`${tag}: the prompt box sits right under the headline, and stops before his arm`, info.prompt.top >= info.line.bottom && info.prompt.top - info.line.bottom < 48 && Math.abs(info.prompt.left - info.line.left) < 2 && info.prompt.right <= armX + 1, `headline ends ${round(info.line.bottom)}, box ${round(info.prompt.left)}-${round(info.prompt.right)} from ${round(info.prompt.top)}; his arm starts ${round(armX)}`);
      check(`${tag}: no row of chips: every dot is in the window`, info.shortcuts.length === 0, info.shortcuts.join());
    }
    // Chrome leaves a picture that fills the window out of "largest contentful paint" (it counts as a
    // background), so the candidate is the headline. What matters is that neither waits for anything:
    // the photograph is asked for at once (its preload sits beside the tiny theme script in the head),
    // and his face's frames only after the page has loaded.
    const photoFirst = info.photoAt[0] >= 0 && info.photoAt[0] <= info.firstScript + 10;
    partly(
      'face',
      [`${tag}: the photograph is asked for with the first script, and his face only once the page has loaded`, photoFirst && info.faceAt > info.loaded],
      [`${tag}: the photograph is asked for with the first script`, photoFirst],
      `${tag}: and his face only once the page has loaded`,
      `photograph at ${info.photoAt[0]} ms, first script ${info.firstScript} ms, loaded ${info.loaded} ms, face ${info.faceAt} ms`,
    );
    check(`${tag}: the largest paint is the headline, on the first paint`, info.lcp?.tag === 'H1' && info.lcp.at <= info.fcp + 50, `${JSON.stringify(info.lcp)}, first paint ${info.fcp} ms`);
    console.log(`      largest contentful paint: <${info.lcp?.tag.toLowerCase()}> at ${info.lcp?.at} ms; photograph ${info.src} ${(info.transfer / 1024).toFixed(0)} KB, in by ${info.photoAt[1]} ms`);
    await p.shot(`idle-${size}`);

    // Something typed shows the arrow to send it.
    await page.locator('#talk-prompt').fill('What are you building?');
    await page.waitForTimeout(200);
    const typed = await page.evaluate(() => {
      // The line the field is on (the box around it has opened up by now: going to the field is asking).
      const row = document.querySelector('.office-row').getBoundingClientRect();
      const send = document.querySelector('.office-box .office-send');
      const b = send.getBoundingClientRect();
      return { shown: getComputedStyle(send).display !== 'none', inside: b.left >= row.left && b.right <= row.right && b.top >= row.top && b.bottom <= row.bottom, height: row.height, scroll: document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight };
    });
    check(`${tag}: typing in it shows the arrow, on the same slim line as the field`, typed.shown && typed.inside && typed.height <= 60 && typed.scroll, JSON.stringify(typed));
    await p.shot(`prompt-${size}`);
    await page.locator('#talk-prompt').fill('');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-stage]').hasAttribute('data-ask'));
    await page.waitForTimeout(1300);

    // Asking: the dot on him moves the picture in on him and opens the box up, with questions to start from.
    const dot = page.locator('[data-prop="me"]');
    const rest = await page.evaluate(() => {
      const r = (el) => {
        const b = el.getBoundingClientRect();
        return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
      };
      return { face: r(document.querySelector('.office-face')), box: r(document.querySelector('.office-box')), dot: r(document.querySelector('[data-prop="me"]')), expanded: document.querySelector('[data-prop="me"]').getAttribute('aria-expanded') };
    });
    // The dot is on him: under his chin, inside his shoulders.
    check(`${tag}: the dot that asks is on him`, rest.expanded === 'false' && rest.dot.top > rest.face.top + rest.face.height * 0.86 && rest.dot.left > rest.face.left && rest.dot.right < rest.face.right, `dot at ${round(rest.dot.left)},${round(rest.dot.top)}; his face's square ${round(rest.face.left)}-${round(rest.face.right)} x ${round(rest.face.top)}-${round(rest.face.bottom)}`);
    await dot.click();
    await page.waitForSelector('[data-stage][data-ask]', { state: 'attached', timeout: 5000 });
    await page.waitForTimeout(1500);
    const asking = await page.evaluate(() => {
      const r = (el) => {
        const b = el.getBoundingClientRect();
        return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
      };
      const vis = (sel) => {
        const st = getComputedStyle(document.querySelector(sel));
        return st.visibility !== 'hidden' && Number(st.opacity) > 0.5;
      };
      const box = document.querySelector('.office-box');
      return {
        focus: document.activeElement?.id,
        box: r(box),
        chips: [...box.querySelectorAll('.office-chip')].filter((c) => getComputedStyle(c).visibility !== 'hidden' && c.getBoundingClientRect().height > 2).map((c) => {
          const b = c.getBoundingClientRect();
          const o = box.getBoundingClientRect();
          return { text: c.textContent.trim(), inside: b.left >= o.left && b.right <= o.right && b.top >= o.top && b.bottom <= o.bottom, whole: c.scrollWidth <= c.clientWidth + 1 };
        }),
        face: r(document.querySelector('.office-face')),
        scale: new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-plate]')).transform).a,
        props: vis('.office-props'),
        spots: vis('.office-spots'),
        shortcuts: [...document.querySelectorAll('.office-shortcut')].filter((c) => c.getClientRects().length && getComputedStyle(c).visibility !== 'hidden').length,
        expanded: document.querySelector('[data-prop="me"]').getAttribute('aria-expanded'),
        scroll: document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight,
      };
    });
    check(`${tag}: pressing it opens the prompt box up, with three questions to start from inside it, and the cursor in the field`, asking.focus === 'talk-prompt' && asking.expanded === 'true' && asking.box.height > rest.box.height + 80 && asking.chips.length === 3 && asking.chips[0].text === 'What are you building at the moment?' && asking.chips.every((c) => c.inside && c.whole) && asking.scroll, `box ${round(rest.box.height)} → ${round(asking.box.height)} high; ${asking.chips.map((c) => `${c.inside}/${c.whole}`).join()}`);
    if (NARROW.has(size)) {
      // He fills an upright window already: the picture stays, and the chips for the other things step back.
      check(`${tag}: in an upright window the picture stays as it is, and the other things' chips step back`, Math.abs(asking.scale - 1) < 0.001 && asking.shortcuts === 0 && Math.abs(asking.face.left - rest.face.left) < 1, `scale ${asking.scale}, ${asking.shortcuts} chips`);
    } else {
      // The picture has moved in: he is bigger, further right, still whole in the window; the dots have left with the things.
      const head = { left: asking.face.left + asking.face.width * 0.21, right: asking.face.left + asking.face.width * 0.8, top: asking.face.top + asking.face.height * 0.18, bottom: asking.face.top + asking.face.height * 0.91 };
      check(`${tag}: and the picture moves in on him: bigger, to the right, his whole head in the window`, Math.abs(asking.scale - 1.4) < 0.01 && asking.face.width > rest.face.width * 1.39 && asking.face.left > rest.face.left && head.left > 0 && head.right <= iw && head.top >= 0 && head.bottom <= ih, `scale ${round(asking.scale)}; head ${round(head.left)}-${round(head.right)} x ${round(head.top)}-${round(head.bottom)} of ${iw}x${ih}`);
      check(`${tag}: the opened box stays clear of him, and the dots have left with the things`, asking.box.right <= head.left && !asking.props && !asking.spots, `box ends ${round(asking.box.right)}, his head starts ${round(head.left)}; dots ${asking.props}, spots ${asking.spots}`);
    }
    await p.shot(`ask-${size}`);
    // Escape goes back: the picture as it was, the box slim, the dots there.
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-stage]').hasAttribute('data-ask'));
    await page.waitForTimeout(1400);
    const backToRest = await page.evaluate(() => ({
      transform: getComputedStyle(document.querySelector('[data-plate]')).transform,
      box: document.querySelector('.office-box').getBoundingClientRect().height,
      props: getComputedStyle(document.querySelector('.office-props')).visibility,
      onDot: document.activeElement?.dataset.prop ?? document.activeElement?.tagName,
    }));
    check(`${tag}: Escape goes back to the desk as it was`, /^(none|matrix\(1, 0, 0, 1, 0, 0\))$/.test(backToRest.transform) && backToRest.box < 62 && backToRest.props === 'visible' && (NARROW.has(size) || backToRest.onDot === 'me'), JSON.stringify(backToRest));
    // A press on the picture does the same.
    await page.locator('#talk-prompt').click();
    await page.waitForSelector('[data-stage][data-ask]', { state: 'attached', timeout: 5000 });
    check(`${tag}: going to the box itself is asking too`, true);
    await page.mouse.click(iw - 30, Math.round(ih * 0.3));
    await page.waitForFunction(() => !document.querySelector('[data-stage]').hasAttribute('data-ask'), null, { timeout: 5000 });
    check(`${tag}: and a press on the picture goes back`, true);
    await page.waitForTimeout(1300);
    await p.clean(tag);
    await p.close();
  }
}

/** Day and evening: which picture, which face. */
async function light(browser) {
  {
    const tag = 'light day';
    const p = await open(browser, 'laptop-1440');
    await p.goto('/');
    await p.faceLive();
    await p.page.waitForTimeout(600);
    const s = await p.stage.evaluate((el) => ({ light: el.dataset.light ?? 'day', time: el.dataset.time ?? 'day' }));
    check(`${tag}: at 13:00 the page shows the day picture`, s.light === 'day' && s.time === 'day', JSON.stringify(s));
    check(`${tag}: the evening picture is not fetched`, !p.requests.some((r) => /desk-evening/.test(r)), p.requests.filter((r) => /desk-evening/.test(r)).join());
    needs('face', `${tag}: his face is the day one`, p.requests.some((r) => r.startsWith('/face/manifest.json')) && !p.requests.some((r) => r.startsWith('/face-evening/')));
    await p.clean(tag);
    await p.close();
  }
  for (const size of ['laptop-1440', 'iphone-13']) {
    const tag = `light evening ${size}`;
    const p = await open(browser, size, { clock: EVENING });
    await p.goto('/');
    const at = await p.stage.getAttribute('data-light');
    check(`${tag}: at 21:30 the page asks for the evening picture`, at === 'evening', `data-light ${at}`);
    await p.page.waitForSelector('[data-stage][data-time="evening"]', { state: 'attached', timeout: 15_000 });
    await p.faceLive();
    await p.page.waitForTimeout(2800);
    const info = await p.page.evaluate(() => {
      const img = document.querySelector('[data-evening] img');
      return { src: img.currentSrc.replace(location.origin, ''), opacity: getComputedStyle(img).opacity, face: getComputedStyle(document.querySelector('.office-face')).opacity, bar: document.querySelector('[data-stage]').dataset.time };
    });
    check(`${tag}: the evening picture has faded in over the day one`, /^\/office\/desk-evening-\d+\.avif\?v=/.test(info.src) && info.opacity === '1', JSON.stringify(info));
    needs('faceEvening', `${tag}: his face is the evening one, shown with it`, p.requests.some((r) => r.startsWith('/face-evening/manifest.json')) && !p.requests.some((r) => r.startsWith('/face/manifest.json')) && info.face === '1', `face opacity ${info.face}`);
    await p.shot(`evening-${size}`);
    await p.clean(tag);
    await p.close();
  }
}

/** The lamp: pressing it changes the time of day, whatever the clock says. */
async function lamp(browser) {
  {
    const tag = 'lamp';
    const p = await open(browser, 'laptop-1440');
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.waitForTimeout(500);
    const lamp = page.locator('[data-lamp]');
    const at = await lamp.evaluate((el) => {
      const b = el.getBoundingClientRect();
      // Nothing marks it: no dot, no label. Just the lamp in the picture.
      return { tag: el.tagName, pressed: el.getAttribute('aria-pressed'), name: el.textContent.trim(), dot: !!el.querySelector('.prop-dot') || el.classList.contains('prop'), inWindow: b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight, w: Math.round(b.width), h: Math.round(b.height) };
    });
    check(`${tag}: the lamp is something to press, with no dot on it`, at.tag === 'BUTTON' && at.pressed === 'false' && !at.dot && at.inWindow && at.w > 60 && /lamp/i.test(at.name), JSON.stringify(at));
    await lamp.click();
    const asked = await p.stage.evaluate((el) => ({ light: el.dataset.light, face: el.dataset.face, switched: el.hasAttribute('data-switched') }));
    check(`${tag}: pressing it at 13:00 asks for the evening at once, and takes his face out of sight for the change`, asked.light === 'evening' && asked.face === 'away' && asked.switched, JSON.stringify(asked));
    await page.waitForSelector('[data-stage][data-time="evening"]', { state: 'attached', timeout: 15_000 });
    await page.waitForFunction(() => !document.querySelector('[data-stage]').hasAttribute('data-face'), null, { timeout: 15_000 });
    await page.waitForTimeout(900);
    const evening = await page.evaluate(() => {
      const img = document.querySelector('[data-evening] img');
      return {
        src: img.currentSrc.replace(location.origin, ''),
        opacity: getComputedStyle(img).opacity,
        face: getComputedStyle(document.querySelector('.office-face')).opacity,
        canvas: !!document.querySelector('.office-face canvas'),
        pressed: document.querySelector('[data-lamp]').getAttribute('aria-pressed'),
        ink: getComputedStyle(document.querySelector('.office-line')).color,
      };
    });
    check(`${tag}: the evening picture has come in, and the words have turned cream`, /^\/office\/desk-evening-\d+\.avif\?v=/.test(evening.src) && evening.opacity === '1' && evening.pressed === 'true' && evening.ink === 'rgb(255, 241, 214)', JSON.stringify(evening));
    needs('faceEvening', `${tag}: his face is back, in the evening's frames`, evening.face === '1' && evening.canvas && p.requests.some((r) => r.startsWith('/face-evening/manifest.json')), `face opacity ${evening.face}`);
    await p.shot('lamp-evening');
    // And back.
    await lamp.click();
    await page.waitForFunction(() => document.querySelector('[data-stage]').dataset.time !== 'evening' && !document.querySelector('[data-stage]').hasAttribute('data-face'), null, { timeout: 15_000 });
    await page.waitForTimeout(1500);
    const day = await page.evaluate(() => ({
      light: document.querySelector('[data-stage]').dataset.light,
      opacity: getComputedStyle(document.querySelector('[data-evening] img')).opacity,
      face: getComputedStyle(document.querySelector('.office-face')).opacity,
      canvases: document.querySelectorAll('.office-face canvas').length,
      pressed: document.querySelector('[data-lamp]').getAttribute('aria-pressed'),
    }));
    partly(
      'face',
      [`${tag}: pressing it again brings the day back, with one face on the picture`, day.light === 'day' && day.opacity === '0' && day.face === '1' && day.canvases === 1 && day.pressed === 'false'],
      [`${tag}: pressing it again brings the day back`, day.light === 'day' && day.opacity === '0' && day.face === '1' && day.pressed === 'false'],
      `${tag}: with one face on the picture`,
      JSON.stringify(day),
    );
    // He still talks after the change, in the light the page is in.
    await page.locator('#talk-prompt').fill('What are you building at the moment?');
    await page.locator('#talk-prompt').press('Enter');
    await p.waitPhase('live');
    await page.waitForFunction(() => (document.querySelector('.talk-msg-ai')?.textContent.length ?? 0) > 40, null, { timeout: 15_000 });
    check(`${tag}: and he answers as before`, p.talk.questions.length === 1);
    await p.clean(tag);
    await p.close();
  }
  {
    const tag = 'lamp in the evening';
    const p = await open(browser, 'laptop-1440', { clock: EVENING });
    const { page } = p;
    await p.goto('/');
    await page.waitForSelector('[data-stage][data-time="evening"]', { state: 'attached', timeout: 15_000 });
    await p.faceLive();
    const pressed = await page.locator('[data-lamp]').getAttribute('aria-pressed');
    await page.locator('[data-lamp]').click();
    await page.waitForFunction(() => document.querySelector('[data-stage]').dataset.time !== 'evening' && !document.querySelector('[data-stage]').hasAttribute('data-face'), null, { timeout: 15_000 });
    await page.waitForTimeout(1500);
    const day = await page.evaluate(() => ({ light: document.querySelector('[data-stage]').dataset.light, opacity: getComputedStyle(document.querySelector('[data-evening] img')).opacity, face: getComputedStyle(document.querySelector('.office-face')).opacity }));
    partly(
      'face',
      [`${tag}: at 21:30 the lamp is on, and pressing it brings the day`, pressed === 'true' && day.light === 'day' && day.opacity === '0' && day.face === '1' && p.requests.some((r) => r.startsWith('/face/manifest.json'))],
      [`${tag}: at 21:30 the lamp is on, and pressing it brings the day`, pressed === 'true' && day.light === 'day' && day.opacity === '0' && day.face === '1'],
      `${tag}: and his face in the day's frames`,
      `pressed ${pressed}; ${JSON.stringify(day)}`,
    );
    await p.clean(tag);
    await p.close();
  }
  {
    // The clock on the wall is his, not the visitor's.
    const tag = 'clock from Los Angeles';
    const p = await open(browser, 'laptop-1440', { timezoneId: 'America/Los_Angeles' });
    await p.goto('/');
    await p.page.waitForSelector('.office-clock[data-running]', { state: 'attached' });
    const says = await p.page.evaluate(() => ({
      clock: document.querySelector('.office-clock').getAttribute('aria-label'),
      here: new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()),
      london: new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()),
    }));
    check(`${tag}: it shows London's time, eight hours on from the visitor's`, says.clock === `The time in London: ${says.london}` && says.here !== says.london, JSON.stringify(says));
    // Its second hand ticks.
    const before = await p.page.locator('[data-clock-second]').evaluate((el) => el.style.transform);
    await p.page.waitForTimeout(1300);
    const after = await p.page.locator('[data-clock-second]').evaluate((el) => el.style.transform);
    check(`${tag}: the second hand moves on`, before !== after, `${before} then ${after}`);
    await p.clean(tag);
    await p.close();
  }
}

/** His face on the picture. */
async function face(browser) {
  {
    const tag = 'face';
    const p = await open(browser, 'laptop-1440');
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    if (HAVE.face) {
      await page.waitForFunction(() => /fine/.test(document.querySelector('.office-face canvas').dataset.tiers ?? ''), null, { timeout: 30_000 });
      const seen = {};
      for (const [name, x, y] of [
        ['left', 2, 344],
        ['right', 1438, 344],
        ['up', 815, 2],
        ['down', 815, 858],
        ['up-left', 2, 2],
        ['down-right', 1438, 858],
      ]) {
        await page.mouse.move(x, y, { steps: 5 });
        await page.waitForTimeout(1000);
        seen[name] = await p.cell();
      }
      check(`${tag}: it follows the pointer, and looks no further than 12 by 8 degrees`, seen.left === '-12,0' && seen.right === '12,0' && seen.up === '0,8' && seen.down === '0,-8' && seen['up-left'] === '-12,8' && seen['down-right'] === '12,-8', JSON.stringify(seen));
      // Looking down (pitch -8) the frame is drawn 10 frame pixels lower (1.25 a degree), so its top rows are left clear for the photograph.
      const strip = await page.evaluate(() => {
        const c = document.querySelector('.office-face canvas');
        const ctx = c.getContext('2d');
        const alpha = (y) => ctx.getImageData(Math.floor(c.width / 2), y, 1, 1).data[3];
        return { cell: c.dataset.cell, top: alpha(1), below: alpha(Math.round(c.height * 0.03)), bottom: alpha(c.height - 2), transform: c.style.transform };
      });
      check(`${tag}: a pose is drawn back to hold his shoulders still, leaving the bare strip clear`, strip.cell === '12,-8' && strip.top === 0 && strip.below === 255 && strip.bottom === 255 && strip.transform === '', JSON.stringify(strip));
      // Only the poses it may show were downloaded: 35 of the 117 (the neutral one is its own file).
      const poses = [...new Set(p.requests.filter((r) => r.startsWith('/face/gaze/')).map((r) => /y(-?\d+)_p(-?\d+)/.exec(r).slice(1, 3).map(Number).join()))];
      check(`${tag}: it downloads only the poses within that limit`, poses.length === 34 && poses.every((c) => Math.abs(c.split(',')[0]) <= 12 && Math.abs(c.split(',')[1]) <= 8), `${poses.length} poses`);
    } else {
      for (const name of ['it follows the pointer, and looks no further than 12 by 8 degrees', 'a pose is drawn back to hold his shoulders still, leaving the bare strip clear', 'it downloads only the poses within that limit']) skip(`${tag}: ${name}`, WHY.face);
    }
    const mask = await page.evaluate(() => getComputedStyle(document.querySelector('.office-face')).maskImage);
    check(`${tag}: what is taken from the frames is cut out by the outline mask`, /^url\("data:image\/svg\+xml,/.test(mask) && /polygon/.test(decodeURIComponent(mask)), mask.slice(0, 60));
    // His head, neck and collar come from the same frame; his shoulders and the wall are the photograph's own.
    // Painted a flat colour, the masked square shows where: opaque over his chin, neck and collar, clear beside his head and over each shoulder.
    const cut = await page.evaluate(async () => {
      const el = document.querySelector('.office-face');
      const b = el.getBoundingClientRect();
      const svg = decodeURIComponent(getComputedStyle(el).maskImage.replace(/^url\("data:image\/svg\+xml,/, '').replace(/"\)$/, ''));
      const img = new Image();
      img.src = `data:image/svg+xml,${encodeURIComponent(svg.replace('<svg ', '<svg width="200" height="200" '))}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = c.height = 200;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, 200, 200);
      const alpha = (x, y) => ctx.getImageData(Math.round(x * 2), Math.round(y * 2), 1, 1).data[3];
      return { side: Math.round(b.width), chin: alpha(50, 86), neck: alpha(50, 91), collar: alpha(50, 95), jawLeft: alpha(33, 80), jawRight: alpha(66, 80), wallLeft: alpha(8, 60), slatsRight: alpha(92, 60), shoulderLeft: alpha(8, 88), shoulderRight: alpha(92, 88), foot: alpha(50, 99.5) };
    });
    check(
      `${tag}: his head, neck and collar are taken together, his shoulders and the wall left to the photograph`,
      [cut.chin, cut.neck, cut.collar, cut.jawLeft, cut.jawRight].every((a) => a > 240) && [cut.wallLeft, cut.slatsRight, cut.shoulderLeft, cut.shoulderRight].every((a) => a < 8) && cut.foot < 40,
      JSON.stringify(cut),
    );
    await p.clean(tag);
    await p.close();
  }
  {
    const tag = 'face, reduced motion';
    const p = await open(browser, 'laptop-1440', { reducedMotion: 'reduce' });
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    const cells = new Set();
    for (const [x, y] of [
      [2, 2],
      [1438, 2],
      [1438, 858],
      [2, 858],
    ]) {
      await page.mouse.move(x, y, { steps: 4 });
      await page.waitForTimeout(700);
      cells.add(await p.cell());
    }
    needs('face', `${tag}: it keeps looking at the visitor (blinks only)`, cells.size === 1 && cells.has('0,0'), [...cells].join(' | '));
    await page.waitForTimeout(3200);
    check(`${tag}: no label is shown as a hint`, (await page.locator('.prop.is-hint').count()) === 0);
    await p.clean(tag);
    await p.close();
  }
  {
    const tag = 'face, none';
    const p = await open(browser, 'laptop-1280', { rewrite: (html) => html.replace(/data-talk="\{[^"]*\}"/, `data-talk="{&quot;face&quot;:false}"`) });
    const { page } = p;
    await p.goto('/');
    await page.waitForTimeout(2500);
    const told = await p.stage.getAttribute('data-talk');
    check(`${tag}: a page that asks for no face gets none, and fetches no frames`, told === '{"face":false}' && (await page.locator('.office-face .face').count()) === 0 && !p.requests.some((r) => r.startsWith('/face')), `data-talk ${told}`);
    await page.locator('#talk-prompt').fill('What are you building at the moment?');
    await page.locator('#talk-prompt').press('Enter');
    await p.waitPhase('live');
    await page.waitForFunction(() => (document.querySelector('.talk-msg-ai')?.textContent.length ?? 0) > 40, null, { timeout: 15_000 });
    check(`${tag}: talking works all the same`, true);
    await p.clean(tag);
    await p.close();
  }
}

/** A question through the prompt box, and a second one in the chat. */
async function ask(browser) {
  for (const size of ['laptop-1440', 'iphone-13']) {
    const tag = `ask ${size}`;
    const p = await open(browser, size);
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    const send = page.locator('.office-box .office-send');
    const before = await shown(send);
    await page.locator('#talk-prompt').fill('What are you building at the moment?');
    await page.waitForTimeout(250);
    check(`${tag}: the send arrow appears once there is something to send`, !before && (await shown(send)));
    await page.locator('#talk-prompt').press('Enter');
    await p.waitPhase('live');
    await page.waitForFunction(() => (document.querySelector('.talk-msg-ai')?.textContent.length ?? 0) > 40, null, { timeout: 15_000 });
    check(`${tag}: the question went to the talk API as typed, in text mode`, p.talk.modes.join() === 'text' && p.talk.questions[0] === 'What are you building at the moment?', `${p.talk.modes.join()} / ${p.talk.questions[0]}`);
    // While he speaks: one of the three talking poses.
    const pose = await p.cell();
    needs('face', `${tag}: he speaks from a talking pose`, ['-8,0', '0,0', '8,0'].includes(pose), pose);
    await page.waitForTimeout(700);
    const live = await page.evaluate(() => {
      const r = (el) => {
        const b = el.getBoundingClientRect();
        return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
      };
      const vis = (sel) => {
        const s = getComputedStyle(document.querySelector(sel));
        return s.visibility !== 'hidden' && Number(s.opacity) > 0.5;
      };
      return {
        talking: document.documentElement.classList.contains('talking'),
        chat: r(document.querySelector('[data-talk-live]')),
        face: r(document.querySelector('.office-face')),
        filter: getComputedStyle(document.querySelector('[data-plate]')).filter,
        props: vis('.office-props'),
        copy: vis('.office-copy'),
        log: [...document.querySelectorAll('.talk-msg')].map((m) => `${m.className.replace('talk-msg ', '')}: ${m.textContent.trim().slice(0, 36)}`),
        status: document.querySelector('[data-talk-status]').textContent.trim(),
        // The closer view holds while he talks.
        ask: document.querySelector('[data-stage]').hasAttribute('data-ask'),
        scale: new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-plate]')).transform).a,
        // Nothing counts down: no time, no line that empties, no number of prompts.
        clockShown: !document.querySelector('[data-talk-time]').hidden || !document.querySelector('[data-talk-bar]').hidden,
        head: document.querySelector('.chat-head').textContent.replace(/\s+/g, ' ').trim(),
        scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerWidth, innerHeight],
      };
    });
    check(`${tag}: the chat is up, with the question and his answer`, live.talking && live.log.length === 2 && live.log[0].startsWith('talk-msg-user: What are you building') && live.log[1].startsWith(`talk-msg-ai: ${SENTENCES[0].text.slice(0, 20)}`), live.log.join(' | '));
    check(`${tag}: nothing counts down: no time left, no number of prompts`, !live.clockShown && !/\d/.test(live.head), live.head);
    check(`${tag}: he keeps the closer view while he talks`, live.ask && Math.abs(live.scale - (NARROW.has(size) ? 1 : 1.4)) < 0.01, `data-ask ${live.ask}, scale ${round(live.scale)}`);
    check(`${tag}: the photograph stays, a little dimmed`, /brightness\(0\.6\)/.test(live.filter), live.filter);
    check(`${tag}: the headline, the prompt and the dots are gone`, !live.props && !live.copy);
    // His chin is about 86% of the way down his face's square.
    if (NARROW.has(size)) check(`${tag}: the chat rises from the bottom, under his chin`, live.chat.bottom >= live.scroll[3] - 16 && live.chat.top >= live.face.top + live.face.height * 0.86, `chat ${round(live.chat.top)} to ${round(live.chat.bottom)} of ${live.scroll[3]}; his chin at ${round(live.face.top + live.face.height * 0.86)}`);
    else check(`${tag}: the chat is at the left, clear of his face`, live.chat.left < 80 && live.chat.right <= live.face.left + live.face.width * 0.2, `chat ${round(live.chat.left)} to ${round(live.chat.right)}; face from ${round(live.face.left)}`);
    check(`${tag}: nothing scrolls while talking`, live.scroll[0] <= live.scroll[2] && live.scroll[1] <= live.scroll[3], live.scroll.join());

    await page.waitForFunction(() => document.querySelector('[data-talk-status]').textContent.trim() === 'Your turn', null, { timeout: 30_000 });
    await page.locator('#talk-input').fill('And before that?');
    await page.locator('#talk-input').press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.talk-msg-ai').length >= 2 && document.querySelectorAll('.talk-msg-ai')[1].textContent.length > 40, null, { timeout: 15_000 });
    const count = await page.locator('.talk-msg').count();
    check(`${tag}: a second question is answered in the same chat`, count === 4 && p.talk.questions[1] === 'And before that?' && p.talk.modes.length === 1, `${count} messages, ${p.talk.modes.length} session(s)`);
    await p.shot(`chat-${size}`);

    if (NARROW.has(size)) {
      // A phone has no End: a tap off the chat (above it, on his face) ends it.
      const pane = await page.locator('[data-talk-live]').boundingBox();
      await page.touchscreen.tap(pane.x + pane.width / 2, pane.y / 2);
    } else {
      await page.locator('[data-talk-end]').click();
    }
    await p.waitPhase('idle');
    // While the photograph zooms back out, the dots stay away; they come once it has (1.1 s).
    await page.waitForTimeout(300);
    const early = await page.locator('.office-props').evaluate((el) => Number(getComputedStyle(el).opacity));
    check(`${tag}: the dots wait for the photograph to finish zooming out`, early < 0.1, String(early));
    await page.waitForTimeout(1300);
    const back = await page.evaluate(() => ({ talking: document.documentElement.classList.contains('talking'), note: document.querySelector('.office-note').textContent.trim(), ask: document.querySelector('[data-stage]').hasAttribute('data-ask') }));
    check(`${tag}: End (on a phone, a tap off the chat) brings the desk back as it was, with the slim prompt box and nothing said about what is left`, !back.talking && !back.ask && (await shown(page.locator('.office-copy'))) && (await shown(page.locator('.office-box'))) && (await shown(page.locator('.office-props'))) && back.note === '', JSON.stringify(back));
    await p.clean(tag);
    await p.close();
  }
}

/** The mic button. */
async function voice(browser) {
  const tag = 'voice';
  const p = await open(browser, 'laptop-1440');
  const { page } = p;
  await page.addInitScript(() => {
    window.__streams = [];
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      const s = await getUserMedia(c);
      window.__streams.push(s);
      return s;
    };
  });
  await p.goto('/');
  await p.faceLive();
  await page.getByRole('button', { name: 'Talk to me' }).click();
  await p.waitPhase('live');
  await page.waitForFunction(() => /tell me what you're working on/.test(document.querySelector('[data-talk-cap-ai]').textContent), null, { timeout: 20_000 });
  check(`${tag}: the mic button starts voice mode, and the greeting says it is an AI`, p.talk.modes.join() === 'voice' && (await p.stage.getAttribute('data-mode')) === 'voice');
  await page.waitForFunction(() => document.querySelector('[data-talk-status]').textContent.trim() === 'Listening', null, { timeout: 30_000 });
  const tracks = await page.evaluate(() => window.__streams.flatMap((s) => s.getTracks().map((t) => t.readyState)));
  check(`${tag}: then it listens, with the microphone on`, tracks.join() === 'live', tracks.join());
  await p.shot('voice-listening');
  await page.getByRole('button', { name: 'End', exact: true }).click();
  await p.waitPhase('idle');
  const after = await page.evaluate(() => window.__streams.flatMap((s) => s.getTracks().map((t) => t.readyState)));
  check(`${tag}: End releases the microphone`, after.every((t) => t === 'ended'), after.join());
  await p.clean(tag);
  await p.close();
}

/** The day's prompts run out. */
async function outro(browser) {
  const CARD = { title: "That's all I can answer here today.", links: ['X', 'LinkedIn', 'Calendly', 'Email'] };
  const HREFS = ['https://x.com/starwardshar', 'https://www.linkedin.com/in/sarwech', 'https://calendly.com/sarwech/30min', 'mailto:hello@sarwech.com'];
  const card = (page) =>
    page.evaluate(() => {
      const d = document.querySelector('dialog.outro');
      const c = d.querySelector('.outro-card').getBoundingClientRect();
      const rows = [...d.querySelectorAll('.outro-link')];
      return {
        open: d.open,
        // As shown: the title carries each wording, and the card's variant shows one.
        title: d.querySelector('[data-talk-modal-title]').innerText.trim(),
        text: d.textContent.replace(/\s+/g, ' ').trim(),
        links: rows.map((a) => a.querySelector('.outro-link-label').textContent.trim()),
        hrefs: rows.map((a) => a.getAttribute('href')),
        where: rows.map((a) => a.querySelector('.outro-link-where').textContent.trim()),
        icons: rows.map((a) => a.querySelector('svg')?.dataset.social),
        // Each row is a row: one under the other, all of it inside the card.
        stacked: rows.every((a, i) => i === 0 || a.getBoundingClientRect().top >= rows[i - 1].getBoundingClientRect().bottom),
        fits: rows.every((a) => a.scrollWidth <= a.clientWidth + 1 && a.querySelector('.outro-link-where').scrollWidth <= a.querySelector('.outro-link-where').clientWidth + 1),
        inside: c.left >= 0 && c.top >= 0 && c.right <= innerWidth && c.bottom <= innerHeight,
        phase: document.querySelector('[data-stage]').dataset.phase,
        frozen: document.querySelector('.office-face .face')?.hasAttribute('data-frozen'),
      };
    });

  for (const [size, scheme] of [
    ['laptop-1440', 'light'],
    ['laptop-1440', 'dark'],
    ['iphone-13', 'light'],
  ]) {
    const tag = `outro ${size} ${scheme}`;
    // Two prompts, to get to the end quickly (the server gives ten).
    const p = await open(browser, size, { prompts: 2, colorScheme: scheme });
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.locator('#talk-prompt').fill('What are you building at the moment?');
    await page.locator('#talk-prompt').press('Enter');
    await p.waitPhase('live');
    await page.waitForFunction(() => document.querySelector('[data-talk-status]').textContent.trim() === 'Your turn', null, { timeout: 30_000 });
    check(`${tag}: after the first of two prompts the conversation carries on, and nothing warns of the end`, !(await page.evaluate(() => document.querySelector('dialog.outro').open)) && !/\d|left|last/i.test(await page.locator('.chat-head').textContent()));
    await page.locator('#talk-input').fill('And before that?');
    await page.locator('#talk-input').press('Enter');
    // The answer to the last prompt is heard to the end first.
    await page.waitForFunction(() => document.querySelectorAll('.talk-msg-ai').length >= 2 && document.querySelectorAll('.talk-msg-ai')[1].textContent.length > 60, null, { timeout: 20_000 });
    const heard = await page.evaluate(() => document.querySelectorAll('.talk-msg-ai')[1].textContent.trim());
    await page.waitForSelector('dialog.outro[open]', { timeout: 30_000 });
    await page.waitForTimeout(900);
    const c = await card(page);
    check(`${tag}: the last answer was heard in full before the card came`, heard === SENTENCES.map((l) => l.text).join(' '), heard.slice(0, 80));
    check(
      `${tag}: the card says that is all for today, then how to reach him: X, LinkedIn, Calendly, email`,
      c.title === CARD.title && c.links.join() === CARD.links.join() && c.hrefs.join() === HREFS.join() && c.where.join() === 'x.com/starwardshar,linkedin.com/in/sarwech,calendly.com/sarwech/30min,hello@sarwech.com' && c.icons.join() === 'x,linkedin,calendar,email',
      JSON.stringify({ title: c.title, links: c.links, where: c.where, icons: c.icons }),
    );
    check(`${tag}: nothing on it counts minutes or prompts`, !/\d+ ?(minute|prompt|question)|five|ten\b/i.test(c.text), c.text);
    check(`${tag}: its rows are one under the other, whole, inside the window`, c.stacked && c.fits && c.inside, JSON.stringify({ stacked: c.stacked, fits: c.fits, inside: c.inside }));
    partly(
      'face',
      [`${tag}: the conversation has ended and his face holds still under the card`, c.phase === 'ended' && c.frozen === true],
      [`${tag}: the conversation has ended`, c.phase === 'ended'],
      `${tag}: and his face holds still under the card`,
      `phase ${c.phase}, frozen ${c.frozen}`,
    );
    await p.shot(`outro-${size}-${scheme}`);
    await page.getByRole('button', { name: 'Back' }).click();
    await page.waitForFunction(() => !document.querySelector('dialog.outro').open);
    await p.waitPhase('idle');
    await page.waitForTimeout(1600);
    const back = await page.evaluate(() => ({
      frozen: document.querySelector('.office-face .face')?.hasAttribute('data-frozen'),
      talking: document.documentElement.classList.contains('talking'),
      spent: document.querySelector('[data-stage]').hasAttribute('data-spent'),
      note: document.querySelector('.office-note').textContent.trim(),
      focus: document.activeElement?.hasAttribute('data-talk-voice'),
      active: `${document.activeElement?.tagName.toLowerCase()}.${document.activeElement?.className}`,
    }));
    const desk = !back.talking && (await shown(page.locator('.office-copy'))) && (await shown(page.locator('.office-box'))) && (await shown(page.locator('.office-props'))) && back.spent && back.note === '' && back.focus;
    partly(
      'face',
      [`${tag}: Back returns to the desk as it was: the headline, the prompt box, the dots, his face alive`, back.frozen === false && desk],
      [`${tag}: Back returns to the desk as it was: the headline, the prompt box, the dots`, desk],
      `${tag}: and his face alive`,
      JSON.stringify(back),
    );
    // The toys still work.
    await page.locator(NARROW.has(size) ? '[data-shortcut="radio"]' : '[data-prop="radio"]').click();
    await page.waitForSelector('.room[open]', { timeout: 10_000 });
    check(`${tag}: the things around the desk still open`, true);
    await page.locator('[data-room-close]').click();
    await page.waitForFunction(() => !document.querySelector('.room').open);
    await page.waitForTimeout(900);
    // Asking again brings the card, and asks the server nothing: through the prompt box...
    const sessions = p.talk.modes.length;
    await page.locator('#talk-prompt').fill('One more?');
    await page.locator('#talk-prompt').press('Enter');
    await page.waitForSelector('dialog.outro[open]', { timeout: 10_000 });
    const again = await card(page);
    check(`${tag}: asking again brings the card up again, and asks the server nothing`, again.title === CARD.title && again.phase === 'idle' && p.talk.modes.length === sessions && p.talk.questions.length === 2, `phase ${again.phase}, ${p.talk.modes.length - sessions} new session(s), ${p.talk.questions.length} questions`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog.outro').open);
    // ...and through the dot on him.
    {
      await page.locator('[data-prop="me"]').click();
      await page.waitForSelector('dialog.outro[open]', { timeout: 10_000 });
      check(`${tag}: so does the dot on him, without moving the picture`, p.talk.modes.length === sessions && !(await page.evaluate(() => document.querySelector('[data-stage]').hasAttribute('data-ask'))));
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog.outro').open);
    }
    // The same after a reload: this browser remembers until tomorrow.
    await p.goto('/');
    await p.faceLive();
    await page.waitForSelector('[data-stage][data-spent]', { state: 'attached', timeout: 10_000 });
    await page.locator('.office-mic').click();
    await page.waitForSelector('dialog.outro[open]', { timeout: 10_000 });
    check(`${tag}: and after a reload too (the mic this time), still without asking`, p.talk.modes.length === sessions, `${p.talk.modes.length - sessions} new session(s)`);
    await p.clean(tag);
    await p.close();
  }

  {
    // An earlier visit used them (this browser has forgotten; the server has not).
    const tag = 'outro used earlier';
    const p = await open(browser, 'laptop-1280', { used: true });
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.locator('#talk-prompt').fill('What are you building at the moment?');
    await page.locator('#talk-prompt').press('Enter');
    await page.waitForSelector('dialog.outro[open]', { timeout: 15_000 });
    const c = await card(page);
    check(`${tag}: the server says they are used, and the card comes at once`, c.title === CARD.title && c.links.join() === CARD.links.join() && p.talk.refused === 1 && p.talk.questions.length === 0, JSON.stringify({ title: c.title, refused: p.talk.refused }));
    await page.getByRole('button', { name: 'Back' }).click();
    await p.waitPhase('idle');
    await page.waitForTimeout(700);
    check(`${tag}: Back leaves the desk, with nothing said under the headline`, (await page.locator('.office-note').textContent()).trim() === '' && (await shown(page.locator('.office-copy'))));
    // (The browser itself notes the refusal in its console: that one is expected here.)
    p.errors.splice(0, p.errors.length, ...p.errors.filter((e) => !/status of 429/.test(e)));
    await p.clean(tag);
    await p.close();
  }

  {
    // A message that gets in after the last prompt (another tab used it) is turned down by the server.
    const tag = 'outro turned down';
    const p = await open(browser, 'laptop-1280', { prompts: 0 });
    const { page } = p;
    // The session starts (the page asks before the first question), then the question is refused.
    await page.route('**/api/talk/session', async (route) => {
      const now = await page.evaluate(() => Date.now());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mode: 'text', deadline: now + 86_400_000, windowStart: now, nextWindowAt: now + 86_400_000, serverNow: now, sessionId: 'sess_office_e2e' }) });
    });
    await p.goto('/');
    await p.faceLive();
    await page.locator('#talk-prompt').fill('One more?');
    await page.locator('#talk-prompt').press('Enter');
    await page.waitForSelector('dialog.outro[open]', { timeout: 15_000 });
    check(`${tag}: the card, and no answer`, (await card(page)).title === CARD.title && p.talk.questions.length === 0);
    await p.clean(tag);
    await p.close();
  }

  {
    // A server set up with a time limit as well (a short TALK_SECONDS) still counts down, and ends in the same card.
    const tag = 'outro time limit';
    const p = await open(browser, 'laptop-1440', { limit: { window: 300_000, left: 9000 } });
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.locator('#talk-prompt').fill('What are you building at the moment?');
    await page.locator('#talk-prompt').press('Enter');
    await p.waitPhase('live');
    await page.waitForFunction(() => !document.querySelector('[data-talk-time]').hidden, null, { timeout: 5000 });
    const time = (await page.locator('[data-talk-time]').textContent()).trim();
    check(`${tag}: the time left shows`, /^0:0\d left$/.test(time), time);
    await page.waitForSelector('dialog.outro[open]', { timeout: 30_000 });
    const c = await card(page);
    check(`${tag}: when it runs out, the same card`, c.title === CARD.title && c.links.join() === CARD.links.join() && c.phase === 'ended', JSON.stringify({ title: c.title, phase: c.phase }));
    await p.clean(tag);
    await p.close();
  }
}

/** Links that start a conversation. */
async function url(browser) {
  {
    const tag = 'url ?talk=text';
    const p = await open(browser, 'laptop-1280');
    await p.goto('/?talk=text');
    await p.waitPhase('live');
    const info = await p.page.evaluate(() => ({ mode: document.querySelector('[data-stage]').dataset.mode, focus: document.activeElement?.id, search: location.search }));
    check(`${tag}: opens the chat, ready to type, and tidies the address`, info.mode === 'text' && info.focus === 'talk-input' && info.search === '', JSON.stringify(info));
    await p.clean(tag);
    await p.close();
  }
  {
    const tag = 'url ?talk=voice';
    const p = await open(browser, 'laptop-1280');
    await p.goto('/?talk=voice');
    await p.waitPhase('live');
    await p.page.waitForFunction(() => document.querySelector('[data-talk-status]').textContent.trim() === 'Listening', null, { timeout: 30_000 });
    check(`${tag}: starts voice mode`, p.talk.modes.join() === 'voice' && (await p.stage.getAttribute('data-mode')) === 'voice', p.talk.modes.join());
    await p.clean(tag);
    await p.close();
  }
}

/** The quick menu. */
async function menu(browser) {
  const tag = 'menu';
  const p = await open(browser, 'laptop-1280');
  const { page } = p;
  await p.goto('/');
  await p.faceLive();
  await page.keyboard.press('Control+k');
  await page.waitForSelector('dialog#cmdk[open]');
  // The ways to talk, as the site was built: both with live answers (talk.live), one with ready-made ones.
  const options = await page.evaluate(() => [...document.querySelectorAll('#cmdk .cmdk-option')].filter((a) => a.dataset.talk).map((a) => `${a.textContent.trim()}=${a.dataset.talk}`));
  check(`${tag}: Ctrl+K opens it, with the ways to talk first`, ['Talk to me=voice,Type a question=text', 'Type a question=text'].includes(options.join()) && (await page.evaluate((n) => [...document.querySelectorAll('#cmdk .cmdk-option')].slice(0, n).every((a) => a.dataset.talk), options.length)), options.join());
  const third = await page.evaluate((n) => {
    const a = [...document.querySelectorAll('#cmdk .cmdk-option')][n];
    return { text: a.querySelector('.cmdk-title')?.textContent.trim() ?? a.textContent.trim(), href: a.getAttribute('href') };
  }, options.length);
  check(`${tag}: About sits right under them`, third.text === 'About' && third.href === '/about/', JSON.stringify(third));
  const key = await page.evaluate(() => ({ text: document.querySelector('.menu-btn').textContent.trim(), name: document.querySelector('.menu-btn').getAttribute('aria-label'), search: /search/i.test(document.querySelector('.menu-btn').textContent) }));
  check(`${tag}: the button that opens it is just the key, with no "Search"`, key.text === 'Ctrl K' && key.name === 'Quick menu' && !key.search, JSON.stringify(key));
  const glass = await page.evaluate(() => {
    const pane = document.querySelector('#cmdk .cmdk-panel');
    const style = getComputedStyle(pane);
    const rgb = (c) => (c.match(/[\d.]+/g) ?? []).map(Number);
    return { blur: /blur\(/.test(style.backdropFilter || style.webkitBackdropFilter || ''), tint: rgb(style.backgroundColor), ink: rgb(style.color), option: rgb(getComputedStyle(pane.querySelector('.cmdk-option')).color), field: rgb(getComputedStyle(pane.querySelector('.cmdk-input')).color) };
  });
  check(`${tag}: it is a pane of dark glass: see-through, blurring the room, with light words`, glass.blur && glass.tint[3] > 0.4 && glass.tint[3] < 0.85 && Math.max(...glass.tint.slice(0, 3)) < 70 && [glass.ink, glass.option, glass.field].every((c) => Math.min(...c.slice(0, 3)) > 200), JSON.stringify(glass));
  await p.shot('menu');
  // About, from the menu: the pane over the room, not another page.
  await page.keyboard.type('about');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  const about = await page.evaluate(() => ({ open: document.querySelector('dialog[data-about-dialog]').open, menu: document.querySelector('#cmdk').open, path: `${location.pathname}${location.hash}`, focus: document.activeElement?.className ?? '' }));
  check(`${tag}: "About" opens About over the room, with the keyboard on its text`, about.open && !about.menu && about.path === '/#about' && /sheet-body/.test(about.focus), JSON.stringify(about));
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(300);
  check(`${tag}: while it is open the menu's shortcut is its to ignore`, !(await page.evaluate(() => document.querySelector('#cmdk').open)));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  const closed = await page.evaluate(() => ({ open: document.querySelector('dialog[data-about-dialog]').open, path: `${location.pathname}${location.hash}` }));
  check(`${tag}: Esc hides it`, !closed.open && closed.path === '/', JSON.stringify(closed));
  // A toy that sits on the desk opens there, in place, as its dot opens it: not its own page.
  await page.keyboard.press('Control+k');
  await page.waitForSelector('dialog#cmdk[open]');
  const toys = await page.evaluate(() => [...document.querySelectorAll('#cmdk .cmdk-option[data-room]')].map((o) => `${o.dataset.room}=${o.getAttribute('href')}`));
  await page.locator('#cmdk .cmdk-option[data-room="loops"]').click();
  await page.waitForSelector('.room[open]', { timeout: 10_000 });
  const inPlace = await page.evaluate(() => ({ path: `${location.pathname}${location.hash}`, menu: document.querySelector('#cmdk').open, back: document.querySelector('.room[open] [data-room-close]')?.textContent.trim() }));
  check(`${tag}: its toys open on the desk, in place, with "Back to my desk" (Loop station)`, toys.includes('loops=/#loops') && inPlace.path === '/#loops' && !inPlace.menu && inPlace.back === 'Back to my desk', JSON.stringify({ toys, inPlace }));
  await page.locator('[data-room-close]').click();
  await page.waitForFunction(() => !document.querySelector('.room').open);
  await page.waitForTimeout(900);
  // From another page, the desk with the toy open. (The archive, where the site has one.)
  await p.goto(HAVE.archive ? '/archive/' : '/fun/');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('dialog#cmdk[open]');
  await page.locator('#cmdk .cmdk-option[data-room="radio"]').click();
  await page.waitForURL(/\/#radio$/, { timeout: 10_000 });
  await page.waitForSelector('.room[open]', { timeout: 15_000 });
  check(`${tag}: from another page, the same toy opens on the desk (the radio)`, (await page.evaluate(() => document.querySelector('.room[open]')?.dataset.kind)) === 'toy');
  await page.locator('[data-room-close]').click();
  await page.waitForFunction(() => !document.querySelector('.room').open);
  await page.waitForTimeout(900);
  await page.keyboard.press('Control+k');
  await page.waitForSelector('dialog#cmdk[open]');
  await page.locator('#cmdk .cmdk-option[data-talk="text"]').click();
  await p.waitPhase('live');
  check(`${tag}: its way to type a question opens the chat on this page`, (await p.stage.getAttribute('data-mode')) === 'text' && page.url() === `${BASE}/` && !(await page.evaluate(() => document.querySelector('#cmdk').open)));
  await p.clean(tag);
  await p.close();
}

/** The dots that are not rooms. */
async function props(browser) {
  const tag = 'props';
  {
    const p = await open(browser, 'laptop-1440');
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    // Left alone, the labels show one at a time.
    await page.waitForSelector('.prop.is-hint', { timeout: 6000 });
    const first = await page.locator('.prop.is-hint').getAttribute('data-prop');
    check(`${tag}: left alone, a label shows as a hint, first the one on him`, (await page.locator('.prop.is-hint').count()) === 1 && first === 'me', `first: ${first}`);
    const me = page.locator('[data-prop="me"]');
    await me.hover();
    await page.waitForTimeout(400);
    const label = await me.evaluate((el) => {
      const l = el.querySelector('.prop-label');
      const s = getComputedStyle(l);
      return { text: l.textContent.trim().replace(/\s+/g, ' '), opacity: s.opacity, hint: document.querySelectorAll('.prop.is-hint').length };
    });
    check(`${tag}: pointing at a dot shows its label, and ends the hints`, label.text === 'Me · ask me a question' && label.opacity === '1' && label.hint === 0, JSON.stringify(label));
    await p.shot('prop-label');
    check(`${tag}: asking is on him; the laptop's dot leads to About`, (await page.locator('.office-props [data-prop="laptop"]').getAttribute('href')) === '/about/' && (await page.locator('[data-prop="me"]').count()) === 1);
    const journal = await page.locator('[data-prop="journal"]').evaluate((el) => ({ tag: el.tagName, text: el.textContent.trim().replace(/\s+/g, ' '), href: el.getAttribute('href') }));
    check(`${tag}: the journal is one of them now: a link to its page, with its label`, journal.tag === 'A' && journal.text === 'Journal · leave a note' && journal.href === '/fun/journal/', JSON.stringify(journal));
    await page.locator('[data-prop="keyboard"]').click();
    await page.waitForSelector('dialog#cmdk[open]');
    check(`${tag}: the keyboard opens the quick menu`, true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#cmdk').open);
    // The dot on him: the closer view and the opened box. It asks nothing by itself.
    await me.click();
    await page.waitForSelector('[data-stage][data-ask]', { state: 'attached' });
    await page.waitForTimeout(1300);
    const up = await page.evaluate(() => ({ focus: document.activeElement?.id, controls: document.querySelector('[data-prop="me"]').getAttribute('aria-controls'), phase: document.querySelector('[data-stage]').dataset.phase }));
    check(`${tag}: the dot on him opens the prompt box, with the cursor in it, and asks nothing by itself`, up.focus === 'talk-prompt' && up.controls === 'talk-prompt-box' && up.phase === 'idle' && p.talk.modes.length === 0, JSON.stringify(up));
    await p.shot('ask');
    // A suggestion in the opened box asks its question.
    await page.locator('.office-box .office-chip:visible').nth(1).click();
    await p.waitPhase('live');
    await page.waitForFunction(() => (document.querySelector('.talk-msg-ai')?.textContent.length ?? 0) > 40, null, { timeout: 15_000 });
    check(`${tag}: a suggestion in the opened box asks its question`, p.talk.questions[0] === 'What have you learned growing AI products?' && p.talk.modes.join() === 'text', p.talk.questions.join());
    await p.clean(tag);
    await p.close();
  }
  {
    // The laptop: its dot opens About (where the name plate used to lead).
    const p = await open(browser, 'laptop-1440');
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    const plate = page.locator('.office-props [data-prop="laptop"]');
    await plate.hover();
    await page.waitForTimeout(400);
    const note = await plate.evaluate((el) => ({ label: el.querySelector('.prop-label').textContent.replace(/\s+/g, ' ').trim(), shown: getComputedStyle(el.querySelector('.prop-label')).opacity, dot: !!el.querySelector('.prop-dot') }));
    check(`${tag}: pointing at the laptop's dot says where it leads`, note.label === 'Laptop · about me' && Number(note.shown) > 0.9 && note.dot, JSON.stringify(note));
    const about = () =>
      page.evaluate(() => {
        const dialog = document.querySelector('dialog[data-about-dialog]');
        const pane = dialog.querySelector('.sheet-panel');
        const b = pane.getBoundingClientRect();
        const style = getComputedStyle(pane);
        const rgb = (c) => (c.match(/[\d.]+/g) ?? []).map(Number);
        return {
          open: dialog.open && !dialog.classList.contains('is-closing'),
          modal: dialog.matches(':modal'),
          path: `${location.pathname}${location.hash}`,
          expanded: document.querySelector('[data-about-open]').getAttribute('aria-expanded'),
          pane: { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom) },
          // Dark glass: it blurs what is behind it, its own colour is dark and see-through, its words are light.
          blur: /blur\(/.test(style.backdropFilter || style.webkitBackdropFilter || ''),
          tint: rgb(style.backgroundColor),
          ink: rgb(style.color),
          title: dialog.querySelector('h2')?.textContent.trim(),
          heads: [...dialog.querySelectorAll('h3')].map((h) => h.textContent.trim()),
          lede: dialog.querySelector('.lede')?.textContent.trim().slice(0, 40),
          focus: document.activeElement?.className ?? '',
          h1s: document.querySelectorAll('h1').length,
        };
      });
    await plate.click();
    await page.waitForTimeout(600);
    const up = await about();
    const [iw, ih] = await page.evaluate(() => [innerWidth, innerHeight]);
    check(`${tag}: pressing it opens About over the room, without leaving the page`, up.open && up.modal && up.path === '/#about' && up.expanded === 'true' && up.pane.left > 0 && up.pane.right < iw && up.pane.top > 0 && up.pane.bottom < ih, JSON.stringify({ open: up.open, modal: up.modal, path: up.path, expanded: up.expanded, pane: up.pane, window: [iw, ih] }));
    check(`${tag}: it says who he is, then Side projects, Past, Judging & community and Mentions, under the page's one main heading`, up.title === 'About' && /^I'm an AI Growth Engineer in London/.test(up.lede) && up.heads.join() === 'Side projects,Past,Judging & community,Mentions' && up.h1s === 1, `${up.title}: ${up.lede} | ${up.heads.join()} | h1 ${up.h1s}`);
    check(`${tag}: the pane is dark glass: see-through, blurring the room, with light words`, up.blur && up.tint.length === 4 && up.tint[3] > 0.4 && up.tint[3] < 0.85 && Math.max(...up.tint.slice(0, 3)) < 70 && Math.min(...up.ink.slice(0, 3)) > 200, JSON.stringify({ blur: up.blur, tint: up.tint, ink: up.ink }));
    check(`${tag}: the keyboard is on its text, so the arrow keys read down it`, /sheet-body/.test(up.focus), up.focus);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(400);
    check(`${tag}: and they do`, (await page.evaluate(() => document.querySelector('[data-about-body]').scrollTop)) > 20);
    await p.shot('about');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
    const gone = await about();
    const backTo = await page.evaluate(() => document.activeElement?.dataset.prop ?? '');
    check(`${tag}: Esc hides it: the room is back, the address is clean and focus is on the laptop's dot`, !gone.open && gone.path === '/' && gone.expanded === 'false' && backTo === 'laptop', JSON.stringify({ open: gone.open, path: gone.path, focus: backTo }));
    // A press beside the pane closes it too; so does the browser's Back button.
    await plate.click();
    await page.waitForTimeout(500);
    await page.mouse.click(40, ih - 40);
    await page.waitForTimeout(600);
    const beside = await about();
    await plate.click();
    await page.waitForTimeout(500);
    await page.goBack();
    await page.waitForTimeout(600);
    const back = await about();
    check(`${tag}: so does a press beside the pane, and the Back button`, !beside.open && beside.path === '/' && !back.open && back.path === '/', JSON.stringify({ beside: [beside.open, beside.path], back: [back.open, back.path] }));
    // The close button, and no leftovers in the history: Back now would leave the site, not reopen it.
    await plate.click();
    await page.waitForTimeout(500);
    await page.locator('[data-about-close]').click();
    await page.waitForTimeout(600);
    check(`${tag}: and its close button`, !(await about()).open);
    // A new tab is still the page at /about/.
    check(`${tag}: the laptop's dot is still a link to /about/, for a new tab and for browsers without scripts`, (await plate.getAttribute('href')) === '/about/');
    await p.clean(tag);
    await p.close();
  }
  {
    // The address /#about shows it at once (a shared link, a reload).
    const p = await open(browser, 'laptop-1440');
    const { page } = p;
    await p.goto('/#about');
    await page.waitForTimeout(900);
    const linked = await page.evaluate(() => ({ open: document.querySelector('dialog[data-about-dialog]').open, path: `${location.pathname}${location.hash}` }));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
    const after = await page.evaluate(() => ({ open: document.querySelector('dialog[data-about-dialog]').open, path: `${location.pathname}${location.hash}` }));
    check(`${tag}: /#about opens About straight away, and Esc leaves the plain home page`, linked.open && linked.path === '/#about' && !after.open && after.path === '/', JSON.stringify({ linked, after }));
    await p.clean(tag);
    await p.close();
  }
  {
    // On a phone: the pane fills most of the window and has a cross to press.
    const p = await open(browser, 'iphone-13');
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.locator('[data-shortcut="laptop"]').tap();
    await page.waitForTimeout(700);
    const info = await page.evaluate(() => {
      const r = (el) => {
        const b = el.getBoundingClientRect();
        return { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom), width: Math.round(b.width), height: Math.round(b.height) };
      };
      const dialog = document.querySelector('dialog[data-about-dialog]');
      const close = dialog.querySelector('[data-about-close]');
      return { open: dialog.open, pane: r(dialog.querySelector('.sheet-panel')), close: r(close), cross: getComputedStyle(close.querySelector('svg')).display, key: getComputedStyle(close.querySelector('.sheet-close-key')).display, window: [innerWidth, innerHeight], scroll: document.documentElement.scrollWidth <= innerWidth };
    });
    const [pw, ph] = info.window;
    check(`${tag}: on a phone the pane fills the window, edge to edge but for a margin`, info.open && info.pane.left >= 8 && info.pane.right <= pw - 8 && info.pane.width > pw * 0.9 && info.pane.top >= 8 && info.pane.bottom <= ph - 8 && info.scroll, JSON.stringify(info));
    check(`${tag}: with a cross a finger can hit, not the name of a key`, info.close.width >= 44 && info.close.height >= 44 && info.cross !== 'none' && info.key === 'none', JSON.stringify(info.close));
    await p.shot('about-phone');
    await page.locator('[data-about-close]').tap();
    await page.waitForTimeout(600);
    check(`${tag}: which puts it away`, !(await page.evaluate(() => document.querySelector('dialog[data-about-dialog]').open)));
    await p.clean(tag);
    await p.close();
  }
}

/** The radio, the loop station and the journal, opened in place. */
async function toys(browser) {
  for (const [id, slug, title] of [
    ['loops', 'loops', 'Loop station'],
    ['radio', 'podcasts', 'My Favourite Podcasts'],
    ['journal', 'journal', 'Journal'],
  ]) {
    const tag = `toy ${id}`;
    // A plain 1280 window: the toys' 3D scenes are drawn in software here.
    const p = await open(browser, 'laptop-1280');
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    check(`${tag}: nothing of it is fetched before it is opened`, !p.requests.some((r) => r.startsWith(`/fun/${slug}/`)) && (await page.locator('dialog[data-room] iframe').count()) === 0);
    const prop = page.locator(`[data-prop="${id}"]`);
    check(`${tag}: its dot is a link to its own page`, (await prop.getAttribute('href')) === `/fun/${slug}/`);
    await prop.click();
    await page.waitForSelector(`[data-stage][data-open="${id}"]`, { state: 'attached' });
    const frameEl = page.locator('dialog[data-room] iframe');
    await frameEl.waitFor({ state: 'attached' });
    const frame = await (await frameEl.elementHandle()).contentFrame();
    await frame.waitForLoadState('load');
    // The push-in takes a little over a second to land.
    await page.waitForFunction(() => /matrix\(2\.1,/.test(getComputedStyle(document.querySelector('[data-plate]')).transform), null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    const opened = await page.evaluate(() => {
      const d = document.querySelector('dialog[data-room]');
      const f = d.querySelector('iframe');
      const plate = getComputedStyle(document.querySelector('[data-plate]'));
      return {
        open: d.open,
        modal: d.matches(':modal'),
        hash: location.hash,
        state: history.state,
        src: f.getAttribute('src'),
        allow: f.getAttribute('allow'),
        title: f.getAttribute('title'),
        label: d.getAttribute('aria-label'),
        transform: plate.transform,
        filter: plate.filter,
        topbar: getComputedStyle(document.querySelector('.topbar')).visibility,
        back: document.querySelector('[data-room-close]').textContent.trim(),
        frozen: document.querySelector('.office-face .face')?.hasAttribute('data-frozen'),
        focusInDialog: d.contains(document.activeElement),
      };
    });
    check(`${tag}: it opens in a modal dialog, in a frame of its own page`, opened.open && opened.modal && opened.src === `/fun/${slug}/?embed` && /microphone/.test(opened.allow) && /autoplay/.test(opened.allow) && opened.label === title, JSON.stringify({ src: opened.src, allow: opened.allow, label: opened.label }));
    check(`${tag}: the address says so, as a history entry`, opened.hash === `#${id}` && opened.state?.room === id, `${opened.hash} ${JSON.stringify(opened.state)}`);
    check(`${tag}: the photograph pushes in, blurred and darkened`, /matrix\(2\.1/.test(opened.transform) && /blur\(9px\)/.test(opened.filter) && /brightness\(0\.5\)/.test(opened.filter), `${opened.transform} ${opened.filter}`);
    partly(
      'face',
      [`${tag}: "Back to my desk" is there, focus is inside, and his face holds still`, opened.back === 'Back to my desk' && opened.focusInDialog && opened.frozen === true],
      [`${tag}: "Back to my desk" is there, focus is inside`, opened.back === 'Back to my desk' && opened.focusInDialog],
      `${tag}: and his face holds still`,
      JSON.stringify({ back: opened.back, focus: opened.focusInDialog, frozen: opened.frozen }),
    );
    const inside = await frame.evaluate(() => ({
      embed: document.documentElement.classList.contains('embed'),
      // (A toy that lies over the room on its own page has no top bar there either, and its own
      // room and way back, which are not shown here: the home page's are.)
      topbar: document.querySelector('.topbar') ? getComputedStyle(document.querySelector('.topbar')).display : 'none',
      own: [...document.querySelectorAll('.behind, .over-room-back')].map((el) => getComputedStyle(el).display),
      footer: document.querySelector('body > footer') ? getComputedStyle(document.querySelector('body > footer')).display : 'none',
      background: getComputedStyle(document.body).backgroundColor,
      rootBackground: getComputedStyle(document.documentElement).backgroundColor,
      h1: document.querySelector('h1')?.textContent.trim(),
      h1Font: getComputedStyle(document.querySelector('h1')).fontFamily,
      h1Shown: document.querySelector('h1').getBoundingClientRect().width > 1,
      canvas: !!document.querySelector('canvas'),
    }));
    // (The journal shows nothing but what visitors wrote in it: its title is there for screen readers, and not to be seen.)
    const titled = id === 'journal' ? inside.h1 === title && !inside.h1Shown : inside.h1 === title && /Fraunces/.test(inside.h1Font) && inside.h1Shown;
    check(`${tag}: inside, its page has no top bar or footer and a clear background, and keeps its title and scene`, inside.embed && inside.topbar === 'none' && inside.own.every((d) => d === 'none') && inside.footer === 'none' && /rgba\(0, 0, 0, 0\)|transparent/.test(inside.background) && /rgba\(0, 0, 0, 0\)|transparent/.test(inside.rootBackground) && titled && inside.canvas, JSON.stringify(inside));
    await p.shot(`room-${id}`);

    if (id === 'loops') {
      // It works in there: a pad records the (fake) microphone into a loop.
      // It works in there. The pads are drawn in 3D, so the first loop is recorded with its key.
      await frame.waitForSelector('[data-loops][data-ready]', { timeout: 15_000 });
      await frame.locator('body').press('1');
      await frame.waitForFunction(() => document.querySelector('[data-slot]').dataset.state === 'recording', null, { timeout: 25_000 });
      await frame.waitForFunction(() => document.querySelector('[data-slot]').dataset.state === 'loop', null, { timeout: 25_000 });
      check(`${tag}: key 1 records a loop from the microphone, inside the frame`, (await frame.locator('[data-loops][data-playing]').count()) === 1);
    } else if (id === 'journal') {
      // It works in there: Enter starts writing on "Your page", and Esc puts the keyboard away without closing the journal.
      await frame.waitForSelector('[data-journal][data-mode="3d"]', { timeout: 20_000 });
      const stage = frame.locator('[data-journal] [data-stage]');
      const line = frame.locator('[data-field="words"]');
      await stage.focus();
      await stage.press('Enter');
      await frame.waitForSelector('[data-journal][data-writing]', { timeout: 10_000 });
      // Words written there keep themselves in the journal, so nothing is written on a server that is not this check's own.
      const words = args.base ? '' : 'Hello from the desk';
      if (words) await line.pressSequentially(words, { delay: 5 });
      await line.press('Escape');
      await frame.waitForFunction(() => document.activeElement?.hasAttribute('data-stage'));
      await page.waitForTimeout(300);
      const open = await page.evaluate(() => document.querySelector('dialog[data-room]').open);
      const left = await frame.evaluate(() => (window.__journal.words() ?? []).map((b) => b.text).join('\n'));
      check(`${tag}: words can be written in there, and Esc puts the keyboard away without closing the journal or losing them`, open && left === words, JSON.stringify({ open, left }));
      if (!args.base) {
        // The words keep themselves in there as they do on the journal's own page; rubbed out, they are out of the journal again.
        await frame.waitForFunction(() => window.__journal.note().saved, null, { timeout: 25_000 }).catch(() => {});
        const waiting = await journalNotes();
        check(`${tag}: the words keep themselves, with nothing pressed: they wait in the journal`, waiting.length === 1 && waiting[0].message === words && waiting[0].status === 'pending', JSON.stringify(waiting.map((e) => [e.message, e.status])));
        // Enter takes the words up again, at their end.
        await stage.press('Enter');
        await frame.waitForFunction(() => document.activeElement?.dataset.field === 'words');
        await line.press('Control+a');
        await line.press('Backspace');
        await line.press('Escape');
        await frame.waitForFunction(() => ((n) => n.settled && n.id === null)(window.__journal.note()), null, { timeout: 25_000 }).catch(() => {});
        check(`${tag}: rubbed out, it is out of the journal again`, (await journalNotes()).length === 0 && !(await frame.evaluate(() => 'writing' in document.querySelector('[data-journal]').dataset)));

        // A line of pencil, and the journal closed at once (below): the drawing must keep itself as the frame goes.
        const box = await frameEl.boundingBox();
        const at = async (x, y) => {
          const pt = await frame.evaluate(([px, py]) => ({ ...window.__journal.point(px, py), w: innerWidth }), [x, y]);
          return { x: box.x + (pt.x * box.width) / pt.w, y: box.y + (pt.y * box.width) / pt.w };
        };
        const from = await at(300, 620);
        await page.mouse.move(from.x, from.y);
        await page.waitForTimeout(400);
        const start = await at(300, 620);
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        for (const [x, y] of [[380, 660], [460, 640], [540, 700]]) {
          const to = await at(x, y);
          await page.mouse.move(to.x, to.y, { steps: 2 });
        }
        await page.mouse.up();
        await frame.waitForFunction(() => window.__journal.ink()?.length === 1, null, { timeout: 8000 }).catch(() => {});
        check(`${tag}: a drag on "Your page" in there is a line of pencil`, (await frame.evaluate(() => window.__journal.ink()?.length)) === 1);
      }
      await stage.focus();
    } else {
      // The dial (drawn in 3D, so by its keys): the right arrow tunes to the next station.
      const dial = frame.locator('[data-radio] [data-stage]');
      const before = (await frame.locator('[data-now-name]').textContent()).trim();
      await dial.focus();
      await dial.press('ArrowRight');
      // Between two stations the name is the frequency passing by ("89.2 FM"): wait for a station's.
      await frame.waitForFunction((was) => ((name) => name !== was && !/\bFM$/.test(name))(document.querySelector('[data-now-name]').textContent.trim()), before, { timeout: 10_000 });
      const now = (await frame.locator('[data-now-name]').textContent()).trim();
      check(`${tag}: the dial tunes to the next station, inside the frame`, before === 'Napkin Math' && now === 'StarTalk', `${before} → ${now}`);
    }

    // Esc, pressed inside the frame.
    await frame.locator('body').press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-stage]').hasAttribute('data-open'));
    await page.waitForFunction(() => !document.querySelector('dialog[data-room]').open);
    const closed = await page.evaluate(() => ({ frames: document.querySelectorAll('dialog[data-room] iframe').length, hash: location.hash, focus: document.activeElement?.dataset?.prop ?? document.activeElement?.tagName, frozen: document.querySelector('.office-face .face')?.hasAttribute('data-frozen') }));
    partly(
      'face',
      [`${tag}: Esc inside the frame closes it: the frame is gone, the address is clean, focus is back on its dot`, closed.frames === 0 && closed.hash === '' && closed.focus === id && closed.frozen === false],
      [`${tag}: Esc inside the frame closes it: the frame is gone, the address is clean, focus is back on its dot`, closed.frames === 0 && closed.hash === '' && closed.focus === id],
      `${tag}: and his face moves again`,
      JSON.stringify(closed),
    );
    if (id === 'journal' && !args.base) {
      // (The line of pencil drawn just before it was closed.)
      let drawn = [];
      for (let i = 0; i < 60 && drawn.length === 0; i++) {
        drawn = (await journalNotes()).filter((e) => e.ink?.length === 1);
        if (!drawn.length) await page.waitForTimeout(150);
      }
      check(`${tag}: closed at once after a line of pencil, the drawing has kept itself all the same`, drawn.length === 1 && drawn[0].message === '' && drawn[0].status === 'pending', JSON.stringify((await journalNotes()).map((e) => [e.message, e.ink?.length ?? 0, e.status])));
    }

    // The Back button.
    await prop.click();
    await page.waitForSelector(`[data-stage][data-open="${id}"]`, { state: 'attached' });
    await page.locator('[data-room-close]').click();
    await page.waitForFunction(() => !document.querySelector('dialog[data-room]').open);
    check(`${tag}: "Back to my desk" closes it`, (await page.locator('dialog[data-room] iframe').count()) === 0 && (await page.evaluate(() => location.hash)) === '');

    // The browser's Back.
    await prop.click();
    await page.waitForSelector(`[data-stage][data-open="${id}"]`, { state: 'attached' });
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('dialog[data-room]').open);
    check(`${tag}: the browser's Back closes it, and stays on the page`, (await page.locator('dialog[data-room] iframe').count()) === 0 && page.url() === `${BASE}/`, page.url());

    // A link straight to it.
    await p.goto(`/#${id}`);
    await page.waitForSelector(`[data-stage][data-open="${id}"]`, { state: 'attached' });
    check(`${tag}: /#${id} opens it`, (await page.locator('dialog[data-room] iframe').getAttribute('src')) === `/fun/${slug}/?embed`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[data-room]').open);
    check(`${tag}: and Esc on the page closes it`, (await page.evaluate(() => location.hash)) === '');
    await p.clean(tag);
    await p.close();
  }
  {
    const tag = 'toy on a phone';
    const p = await open(browser, 'iphone-13');
    const { page } = p;
    await p.goto('/');
    await page.locator('[data-shortcut="loops"]').tap();
    await page.waitForSelector('[data-stage][data-open="loops"]', { state: 'attached' });
    await page.locator('dialog[data-room] iframe').waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    const fit = await page.evaluate(() => {
      const f = document.querySelector('dialog[data-room] iframe').getBoundingClientRect();
      return { frame: [Math.round(f.left), Math.round(f.top), Math.round(f.right), Math.round(f.bottom)], win: [innerWidth, innerHeight], scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight] };
    });
    check(`${tag}: its chip opens the loop station to fill the window, nothing scrolling`, fit.frame[0] >= 0 && fit.frame[2] <= fit.win[0] && fit.frame[3] <= fit.win[1] && fit.scroll[0] <= fit.win[0] && fit.scroll[1] <= fit.win[1], JSON.stringify(fit));
    await p.shot('room-loops-iphone-13');
    await p.clean(tag);
    await p.close();
  }
}

/** The TV. */
async function tv(browser) {
  /** What the opened TV looks like, measured: the camera, the close-up, the frame on the glass, the dials. */
  const look = (page) =>
    page.evaluate(() => {
      const r = (el) => {
        const b = el.getBoundingClientRect();
        return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
      };
      const stage = document.querySelector('[data-stage]');
      const panel = document.querySelector('[data-room-panel="tv"]');
      const plate = document.querySelector('[data-plate]');
      const view = panel.querySelector('[data-tv-view]');
      const screen = panel.querySelector('[data-tv-screen]');
      const frame = panel.querySelector('[data-tv-frame] iframe');
      const shot = panel.querySelector('picture:not([hidden]) img');
      const v = r(view);
      const pct = (box) => ({ left: v.left + (box.x / 100) * v.width, top: v.top + (box.y / 100) * v.height, right: v.left + ((box.x + box.w) / 100) * v.width, bottom: v.top + ((box.y + box.h) / 100) * v.height });
      // Where the frame's corners really are: its box, through its transform.
      const m = new DOMMatrix(getComputedStyle(screen).transform);
      const corner = (x, y) => {
        const p = m.transformPoint(new DOMPoint(x, y));
        return [v.left + p.x / p.w, v.top + p.y / p.w];
      };
      const w = screen.offsetWidth;
      const h = screen.offsetHeight;
      const corners = [corner(0, 0), corner(w, 0), corner(w, h), corner(0, h)];
      const glass = JSON.parse(panel.dataset.screen).map(([x, y]) => [v.left + (x / 100) * v.width, v.top + (y / 100) * v.height]);
      const off = Math.max(...corners.map((c, i) => Math.hypot(c[0] - glass[i][0], c[1] - glass[i][1])));
      const u = frame ? new URL(frame.src) : null;
      const list = panel.querySelector('ol');
      return {
        kind: stage.dataset.openKind,
        hash: location.hash,
        host: u?.origin,
        path: u?.pathname,
        autoplay: u?.searchParams.get('autoplay'),
        frames: panel.querySelectorAll('iframe').length,
        scale: new DOMMatrix(getComputedStyle(plate).transform).a,
        filter: getComputedStyle(plate).filter,
        set: pct(JSON.parse(panel.dataset.set)),
        tube: pct(JSON.parse(panel.dataset.tube)),
        sharp: 'sharp' in panel.dataset && getComputedStyle(shot).opacity === '1',
        shot: { src: (shot.currentSrc || '').replace(location.origin, '').replace(/\?.*$/, ''), loaded: shot.complete && shot.naturalWidth > 0 },
        off,
        frame: frame ? { width: frame.offsetWidth, height: frame.offsetHeight, box: [w, h] } : null,
        glassShape: (glass[1][1] - glass[0][1]).toFixed(1),
        knobs: [...panel.querySelectorAll('.tv-knob')].map((k) => ({ ...r(k), name: k.textContent.trim(), shown: getComputedStyle(k).visibility === 'visible' })),
        number: panel.querySelector('[data-tv-number]').textContent.trim(),
        numberShown: getComputedStyle(panel.querySelector('.tv-number')).opacity,
        live: panel.querySelector('[data-tv-live]').textContent.trim(),
        // Nothing drawn, and no list on show: the channels' names are in the page's text, out of sight.
        drawn: !!panel.querySelector('.tv-set, .tv-body, .tv-guide, .tv-knobs, button[data-tv-channel]'),
        list: { items: list.querySelectorAll('li').length, first: list.querySelector('li').textContent.trim(), size: `${Math.round(list.getBoundingClientRect().width)}x${Math.round(list.getBoundingClientRect().height)}` },
        title: { text: document.querySelector('[data-room-title]').textContent.trim(), size: `${Math.round(document.querySelector('[data-room-title]').getBoundingClientRect().width)}x${Math.round(document.querySelector('[data-room-title]').getBoundingClientRect().height)}` },
        window: [innerWidth, innerHeight],
      };
    });
  const on = (page, id) => page.waitForFunction((want) => new RegExp(want).test(document.querySelector('[data-tv-frame] iframe')?.src ?? ''), id, { timeout: 5000 });

  for (const size of ['laptop-1440', 'iphone-13']) {
    const tag = `tv ${size}`;
    const narrow = NARROW.has(size);
    const p = await open(browser, size);
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.waitForTimeout(500);
    check(`${tag}: nothing is asked of YouTube, and no close-up is fetched, before the TV is opened`, p.outside.length === 0 && (await page.locator('iframe').count()) === 0 && !p.requests.some((u) => u.startsWith('/office/tv-')), [...p.outside, ...p.requests.filter((u) => u.startsWith('/office/tv-'))].join());
    if (narrow) await page.locator('[data-shortcut="tv"]').tap();
    else await page.locator('[data-prop="tv"]').click();
    await page.waitForSelector('[data-stage][data-open="tv"]', { state: 'attached' });
    // The set comes on when the camera arrives.
    const early = await page.evaluate(() => ({ frames: document.querySelectorAll('iframe').length, on: 'on' in document.querySelector('[data-room-panel="tv"]').dataset }));
    await page.locator('[data-tv-frame] iframe').waitFor({ state: 'attached' });
    await page.waitForFunction(() => 'sharp' in document.querySelector('[data-room-panel="tv"]').dataset, null, { timeout: 15_000 });
    // ...and has finished fading in.
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-room-panel="tv"] picture:not([hidden]) img')).opacity === '1', null, { timeout: 8000 });
    await page.waitForTimeout(300);
    const first = await look(page);
    const [iw, ih] = first.window;
    check(`${tag}: it opens on the first trailer, from YouTube's no-cookie address, once the camera has arrived`, !early.on && early.frames === 0 && first.frames === 1 && first.host === 'https://www.youtube-nocookie.com' && first.path === '/embed/fVQUcaO4AvE' && first.autoplay === '1' && first.hash === '#tv', `${first.host}${first.path}; early ${JSON.stringify(early)}`);
    // The photograph itself, moved in: not blurred, not darkened, and far enough for the set to fill the window.
    const box = narrow ? first.tube : first.set;
    const fills = Math.max((box.right - box.left) / iw, (box.bottom - box.top) / ih);
    check(
      `${tag}: the camera has moved in on the real set: the photograph, sharp, with the ${narrow ? 'screen and its dials' : 'whole set'} filling the window`,
      first.kind === 'tv' && first.scale > (narrow ? 2.2 : 3.5) && first.filter === 'none' && box.left >= -1 && box.right <= iw + 1 && box.top >= 0 && box.bottom <= ih + 1 && fills > 0.8,
      JSON.stringify({ scale: +first.scale.toFixed(2), filter: first.filter, box: Object.fromEntries(Object.entries(box).map(([k, v]) => [k, Math.round(v)])), window: first.window }),
    );
    check(`${tag}: a sharp close-up of the set has come in over it`, first.sharp && first.shot.loaded && /^\/office\/tv-day-\d+\.(avif|webp)$/.test(first.shot.src), JSON.stringify(first.shot));
    check(`${tag}: the trailer lies on the set's own glass, corner for corner (it stands at an angle)`, first.off < 1.5 && Number(first.glassShape) > 3 && first.frame.width === first.frame.box[0] && first.frame.height === first.frame.box[1], `off by ${first.off.toFixed(2)}px; the glass's top edge falls ${first.glassShape}px; frame ${first.frame.width}x${first.frame.height}`);
    check(`${tag}: nothing is drawn and no list is on show: the channels' names are only in the page's text`, !first.drawn && first.list.items === 11 && first.list.first === 'True Detective' && first.list.size === '1x1' && first.title.text === 'Things I love to watch or play' && first.title.size === '1x1', JSON.stringify({ drawn: first.drawn, list: first.list, title: first.title }));
    const [next, back] = first.knobs;
    check(
      `${tag}: its two dials are the controls, big enough to press, beside the screen`,
      first.knobs.length === 2 && next.name === 'Next channel' && back.name === 'Previous channel' && first.knobs.every((k) => k.shown && k.width >= 44 && k.height >= 44 && k.left > box.left && k.right <= iw && k.top > 0 && k.bottom < ih) && next.bottom <= back.top + 12,
      JSON.stringify(first.knobs.map((k) => [Math.round(k.left), Math.round(k.top), Math.round(k.width)])),
    );
    await p.shot(`room-tv-${size}`);

    if (narrow) await page.locator('[data-tv-next]').tap();
    else await page.locator('[data-tv-next]').click();
    const burst = await page.evaluate(() => document.querySelector('.tv').hasAttribute('data-static'));
    await on(page, 'c8aFcHFu8QM');
    await page.waitForTimeout(150);
    const second = await look(page);
    check(`${tag}: the upper dial goes on a channel, with a burst of static and its number on the screen; one trailer is on at a time`, burst && second.frames === 1 && second.number === '02' && second.numberShown === '1' && /^Channel 2: Planet Earth$/.test(second.live), JSON.stringify({ burst, frames: second.frames, number: second.number, shown: second.numberShown, live: second.live }));
    if (!narrow) {
      await page.keyboard.press('ArrowRight');
      await on(page, 'Fm4UV5_HsPA');
      const third = await look(page);
      await page.keyboard.press('ArrowLeft');
      await on(page, 'c8aFcHFu8QM');
      check(`${tag}: the arrow keys turn the dial too`, third.number === '03' && (await look(page)).number === '02', third.number);
    }
    if (narrow) await page.locator('[data-tv-prev]').tap();
    else await page.locator('[data-tv-prev]').click();
    await on(page, 'fVQUcaO4AvE');
    if (narrow) await page.locator('[data-tv-prev]').tap();
    else await page.locator('[data-tv-prev]').click();
    await page.waitForFunction(() => document.querySelector('[data-tv-number]').textContent.trim() === '11', null, { timeout: 5000 });
    check(`${tag}: the lower dial goes back, and round from the first channel to the last`, (await look(page)).frames === 1);
    await page.waitForTimeout(2400);
    check(`${tag}: the number leaves the screen again`, Number((await look(page)).numberShown) < 0.05);
    check(`${tag}: only YouTube's no-cookie host was asked for anything`, p.outside.length > 0 && p.outside.every((u) => u.startsWith('https://www.youtube-nocookie.com/embed/')), [...new Set(p.outside.map((u) => new URL(u).origin))].join());

    // A trailer YouTube won't play here (gone, or not shown in this country): the player says so, and the set goes on.
    if (!narrow) {
      await page.route('**/embed/c8aFcHFu8QM**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><script>addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.event === 'listening') parent.postMessage(JSON.stringify({ event: 'onError', info: 150, id: m.id, channel: 'widget' }), '*'); });</script>`,
        }),
      );
      // From the last channel round to the first, then on to the second, which can't play.
      await page.keyboard.press('ArrowRight');
      await on(page, 'fVQUcaO4AvE');
      await page.keyboard.press('ArrowRight');
      await on(page, 'Fm4UV5_HsPA');
      const skipped = await look(page);
      await page.keyboard.press('ArrowLeft');
      await on(page, 'fVQUcaO4AvE');
      check(`${tag}: a trailer that can't play here is passed over, as if the dial had turned again, and from then on`, skipped.number === '03' && (await look(page)).number === '01', skipped.number);
      await page.unroute('**/embed/c8aFcHFu8QM**');
    }

    await page.locator('[data-room-close]').click();
    await page.waitForFunction(() => !document.querySelector('dialog[data-room]').open);
    await page.waitForTimeout(1300);
    const closed = await page.evaluate(() => ({ frames: document.querySelectorAll('iframe').length, hash: location.hash, scale: new DOMMatrix(getComputedStyle(document.querySelector('[data-plate]')).transform).a, kind: document.querySelector('[data-stage]').dataset.openKind ?? null }));
    check(`${tag}: closing takes the trailer away and the camera back out`, closed.frames === 0 && closed.hash === '' && Math.abs(closed.scale - 1) < 0.01 && closed.kind === null, JSON.stringify(closed));
    await p.clean(tag);
    await p.close();
  }
  {
    // The evening has its own close-up.
    const tag = 'tv, evening';
    const p = await open(browser, 'laptop-1440', { clock: EVENING });
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.locator('[data-prop="tv"]').click();
    await page.waitForFunction(() => 'sharp' in document.querySelector('[data-room-panel="tv"]').dataset, null, { timeout: 15_000 });
    // ...and has finished fading in.
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-room-panel="tv"] picture:not([hidden]) img')).opacity === '1', null, { timeout: 8000 });
    await page.waitForTimeout(300);
    const info = await look(page);
    const dayToo = p.requests.filter((u) => u.startsWith('/office/tv-day'));
    check(`${tag}: the close-up is the evening's (the day's is not fetched), and the trailer lies on the same glass`, info.sharp && /^\/office\/tv-evening-\d+\.(avif|webp)$/.test(info.shot.src) && info.off < 1.5 && dayToo.length === 0, JSON.stringify({ sharp: info.sharp, shot: info.shot, off: +info.off.toFixed(2), dayToo }));
    await p.shot('room-tv-evening');
    await p.clean(tag);
    await p.close();
  }
  {
    const tag = 'tv, reduced motion';
    const p = await open(browser, 'laptop-1280', { reducedMotion: 'reduce' });
    const { page } = p;
    await p.goto('/#tv');
    await page.locator('[data-tv-frame] iframe').waitFor({ state: 'attached' });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-room-panel="tv"] picture:not([hidden]) img')).opacity === '1', null, { timeout: 8000 });
    await page.waitForTimeout(300);
    const info = await look(page);
    await page.locator('[data-tv-next]').click();
    const burst = await page.evaluate(() => document.querySelector('.tv').hasAttribute('data-static'));
    await on(page, 'c8aFcHFu8QM');
    const src = await page.locator('[data-tv-frame] iframe').getAttribute('src');
    check(`${tag}: opened by its address it does not start playing, and channels change without static or a start by themselves`, info.autoplay === null && !burst && !/autoplay=1/.test(src), `${info.path} autoplay ${info.autoplay}; then ${src}`);
    check(`${tag}: the set is there all the same: moved in on, sharp, the trailer on its glass`, info.kind === 'tv' && info.scale > 3 && info.sharp && info.off < 1.5, JSON.stringify({ scale: +info.scale.toFixed(2), sharp: info.sharp, off: +info.off.toFixed(2) }));
    await p.clean(tag);
    await p.close();
  }
}

/** The bookshelf. */
async function shelf(browser) {
  {
    const tag = 'shelf laptop';
    const p = await open(browser, 'laptop-1440');
    const { page } = p;
    await p.goto('/');
    await p.faceLive();
    await page.waitForTimeout(500);
    check(`${tag}: the close-up and the covers are not fetched before it is opened`, !p.requests.some((r) => /\/office\/(shelf-|books\/)/.test(r)));
    const prop = page.locator('[data-prop="books"]');
    await prop.click();
    await page.waitForSelector('[data-stage][data-open="books"]', { state: 'attached' });
    const moving = await page.evaluate(() => getComputedStyle(document.querySelector('[data-plate]')).filter);
    await page.waitForSelector('.shelf[data-sharp]', { timeout: 10_000 });
    await page.waitForTimeout(1200);
    const closeUps = p.requests.filter((r) => /\/office\/shelf-/.test(r));
    const covers = p.requests.filter((r) => /\/office\/books\//.test(r));
    const closeUp = closeUps.length === 1 && /^\/office\/shelf-day-\d+\.avif\?v=/.test(closeUps[0]);
    partly(
      'covers',
      [`${tag}: opening fetches one close-up (the day one) and the fourteen covers`, closeUp && covers.length === 14 && covers.every((c) => /^\/office\/books\/[a-z0-9-]+\.webp\?v=[0-9a-f]{8}$/.test(c))],
      [`${tag}: opening fetches one close-up (the day one)`, closeUp],
      `${tag}: and the fourteen covers`,
      `${closeUps.join()} + ${covers.length} covers`,
    );
    const view = await page.evaluate(() => {
      const v = document.querySelector('[data-shelf-view]').getBoundingClientRect();
      const s = getComputedStyle(document.querySelector('.shelf-shot'));
      return { rect: [Math.round(v.left), Math.round(v.top), Math.round(v.width), Math.round(v.height)], opacity: s.opacity, win: [innerWidth, innerHeight], hash: location.hash };
    });
    check(`${tag}: the photograph is pushed in without blur, and the sharp shelf fills the window under the Back button`, !/blur/.test(moving) && view.opacity === '1' && view.rect[3] >= view.win[1] - 68 - 48 - 2 && view.rect[0] >= 0 && view.rect[0] + view.rect[2] <= view.win[0] && view.hash === '#books', `${moving}; shelf ${view.rect.join()}`);

    const books = page.locator('[data-book]');
    check(`${tag}: fourteen books, each a link to Goodreads in a new tab`, (await books.count()) === 14 && (await books.evaluateAll((els) => els.every((a) => /^https:\/\/www\.goodreads\.com\/(book\/show|series)\//.test(a.href) && a.target === '_blank' && a.rel === 'noopener'))));
    const names = await books.evaluateAll((els) => els.map((a) => a.textContent.trim().replace(/\s+/g, ' ')));
    check(`${tag}: each is named for a screen reader`, names[0] === 'Zero to One, by Peter Thiel: on Goodreads, in a new tab' && names[11] === 'The Expanse, the series by James S. A. Corey: on Goodreads, in a new tab', `${names[0]} | ${names[11]}`);

    // Nothing shows until a book is pointed at.
    const rest = await books.evaluateAll((els) => els.filter((a) => getComputedStyle(a.querySelector('[data-book-card]')).visibility !== 'hidden' || getComputedStyle(a, '::before').opacity !== '0').length);
    check(`${tag}: at rest no halo and no card shows`, rest === 0);
    const cards = [];
    for (const i of [0, 6, 13]) {
      await books.nth(i).hover();
      // The card fades in over a fifth of a second.
      await page.waitForFunction((n) => getComputedStyle(document.querySelectorAll('[data-book]')[n].querySelector('[data-book-card]')).opacity === '1', i, { timeout: 4000 }).catch(() => {});
      cards.push(
        await books.nth(i).evaluate((a) => {
          const card = a.querySelector('[data-book-card]');
          const c = card.getBoundingClientRect();
          const b = a.getBoundingClientRect();
          const img = card.querySelector('img');
          const tip = c.left + parseFloat(card.style.getPropertyValue('--arrow'));
          const under = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
          return {
            hovered: a.matches(':hover'),
            under: under?.closest?.('[data-book]')?.querySelector('b')?.textContent ?? under?.className ?? under?.tagName,
            title: card.querySelector('b').textContent,
            author: card.querySelector('em').textContent,
            visible: getComputedStyle(card).opacity === '1' && getComputedStyle(card).visibility === 'visible',
            halo: getComputedStyle(a, '::before').opacity,
            side: card.dataset.side,
            inside: c.left >= 0 && c.top >= 0 && c.right <= innerWidth && c.bottom <= innerHeight,
            above: c.bottom <= b.top,
            aims: tip >= b.left - 0.5 && tip <= b.right + 0.5,
            // (No picture in the card where the book has no cover.)
            cover: !!img && img.complete && img.naturalWidth > 0 && Math.abs(img.naturalWidth / img.naturalHeight - Number(img.getAttribute('width')) / Number(img.getAttribute('height'))) < 0.01,
            coverWidth: img ? Math.round(img.getBoundingClientRect().width) : 0,
          };
        }),
      );
    }
    const named = cards[0].title === 'Zero to One' && cards[1].title === 'The Autobiography of Malcolm X' && cards[1].author === 'Malcolm X, as told to Alex Haley' && cards[2].title === 'Dungeon Crawler Carl';
    partly(
      'covers',
      [`${tag}: pointing at a book lights it and shows its card: its real cover, title and author`, cards.every((c) => c.visible && c.halo === '1' && c.cover) && named],
      [`${tag}: pointing at a book lights it and shows its card: its title and author`, cards.every((c) => c.visible && c.halo === '1') && named],
      `${tag}: and its real cover`,
      JSON.stringify(cards.map((c) => [c.title, c.visible, c.halo, c.cover, c.coverWidth, c.hovered, c.under])),
    );
    check(`${tag}: the card stands over its book, points at it and stays inside the window`, cards.every((c) => c.side === 'above' && c.above && c.inside && c.aims), JSON.stringify(cards.map((c) => [c.side, c.above, c.inside, c.aims])));
    await p.shot('room-books-card');

    // The keyboard: from the Back button, Tab walks the shelf in order.
    await page.mouse.move(4, 500);
    await page.locator('[data-room-close]').focus();
    const order = [];
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press('Tab');
      order.push(await page.evaluate(() => document.activeElement?.querySelector?.('.book-name b')?.textContent ?? '?'));
    }
    const focused = await page
      .waitForFunction(() => {
        const card = document.activeElement?.querySelector?.('[data-book-card]');
        return !!card && getComputedStyle(card).visibility === 'visible' && getComputedStyle(card).opacity === '1';
      }, null, { timeout: 4000 })
      .then(() => true, () => false);
    check(`${tag}: Tab walks the shelf from left to right, showing each card`, order[0] === 'Zero to One' && order[10] === "Man's Search for Meaning" && order[13] === 'Dungeon Crawler Carl' && new Set(order).size === 14 && focused, order.join(' | '));

    const [popup] = await Promise.all([p.context.waitForEvent('page', { timeout: 5000 }).catch(() => null), page.keyboard.press('Enter')]);
    check(`${tag}: Enter opens the book's Goodreads page in a new tab`, popup?.url() === 'https://www.goodreads.com/series/309211-dungeon-crawler-carl', popup?.url() ?? 'no new tab');
    await popup?.close();

    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[data-room]').open);
    const closed = await page.evaluate(() => ({ focus: document.activeElement?.dataset?.prop, hash: location.hash, open: document.querySelector('[data-stage]').hasAttribute('data-open') }));
    check(`${tag}: Esc closes it and gives focus back to the Books dot`, closed.focus === 'books' && closed.hash === '' && !closed.open, JSON.stringify(closed));
    await p.clean(tag);
    await p.close();
  }
  for (const size of ['iphone-13', 'phone-360']) {
    const tag = `shelf ${size}`;
    const p = await open(browser, size);
    const { page } = p;
    await p.goto('/');
    await page.locator('[data-shortcut="books"]').tap();
    await page.waitForSelector('.shelf[data-sharp]', { timeout: 10_000 });
    await page.waitForTimeout(1000);
    const geometry = await page.evaluate(() => {
      const plate = document.querySelector('[data-plate]').getBoundingClientRect();
      const widths = [...document.querySelectorAll('[data-book]')].map((a) => a.getBoundingClientRect().width);
      return { covers: plate.left <= 0.5 && plate.top <= 0.5 && plate.right >= innerWidth - 0.5 && plate.bottom >= innerHeight - 0.5, narrowest: Math.min(...widths), scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerWidth, innerHeight] };
    });
    check(`${tag}: the row of books is framed, the photograph still covering the window`, geometry.covers && geometry.narrowest >= 13 && geometry.scroll[0] <= geometry.scroll[2] && geometry.scroll[1] <= geometry.scroll[3], JSON.stringify(geometry));
    const book = page.locator('[data-book]').nth(4);
    const pagesBefore = p.context.pages().length;
    await book.tap();
    await page.waitForTimeout(450);
    const picked = await page.evaluate(() => {
      const a = document.querySelector('[data-book].is-picked');
      if (!a) return null;
      const c = a.querySelector('[data-book-card]').getBoundingClientRect();
      const back = document.querySelector('[data-room-close]').getBoundingClientRect();
      return { title: a.querySelector('b').textContent, inside: c.left >= 0 && c.top >= 0 && c.right <= innerWidth && c.bottom <= innerHeight, clearOfBack: c.top >= back.bottom || c.left >= back.right, above: c.bottom <= a.getBoundingClientRect().top };
    });
    check(`${tag}: the first tap shows the book's card, over the book and inside the window, and opens nothing`, picked?.title === 'Project Hail Mary' && picked.inside && picked.clearOfBack && picked.above && p.context.pages().length === pagesBefore, JSON.stringify(picked));
    await p.shot(`room-books-${size}`);
    const [popup] = await Promise.all([p.context.waitForEvent('page', { timeout: 5000 }).catch(() => null), book.tap()]);
    check(`${tag}: the second tap opens Goodreads in a new tab`, popup?.url() === 'https://www.goodreads.com/book/show/54493401-project-hail-mary', popup?.url() ?? 'no new tab');
    await p.clean(tag);
    await p.close();
  }
  // The radio stands on the top shelf: in the close-up it can be pressed too, and goes straight there.
  for (const size of ['laptop-1280', 'iphone-13']) {
    const tag = `shelf to radio, ${size}`;
    const phone = size !== 'laptop-1280';
    const p = await open(browser, size);
    const { page } = p;
    await p.goto('/');
    if (!phone) await p.faceLive();
    const before = await page.evaluate(() => history.length);
    if (phone) await page.locator('[data-shortcut="books"]').tap();
    else await page.locator('[data-prop="books"]').click();
    await page.waitForSelector('.shelf[data-sharp]', { timeout: 10_000 });
    await page.waitForTimeout(900);
    const spot = page.locator('[data-shelf-go="radio"]');
    const seen = await spot.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const v = document.querySelector('[data-shelf-view]').getBoundingClientRect();
      const back = document.querySelector('[data-room-close]').getBoundingClientRect();
      // The part of it in the window, and what is on top in the middle of that part.
      const box = { left: Math.max(0, r.left), top: Math.max(0, r.top), right: Math.min(innerWidth, r.right), bottom: Math.min(innerHeight, r.bottom) };
      const top = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
      return {
        tag: el.tagName,
        name: el.textContent.trim().replace(/\s+/g, ' '),
        // Where its middle is in the close-up: on the radio (the picture's own measure).
        at: [(((r.left + r.right) / 2 - v.left) / v.width) * 100, (((r.top + r.bottom) / 2 - v.top) / v.height) * 100].map((n) => Math.round(n * 10) / 10),
        inWindow: [Math.round(box.right - box.left), Math.round(box.bottom - box.top)],
        onTop: top === el || el.contains(top),
        clearOfBack: box.top >= back.bottom || box.left >= back.right,
        opacity: getComputedStyle(el).opacity,
        dot: el.querySelector('.prop-dot')?.getBoundingClientRect().width,
        booksAfter: [...document.querySelectorAll('[data-book], [data-shelf-go]')].findIndex((x) => x === el),
      };
    });
    check(`${tag}: the radio in the close-up is a button, named as its dot on the desk, with a dot of its own`, seen.tag === 'BUTTON' && seen.name === 'Radio · my favourite podcasts' && seen.opacity === '1' && seen.dot >= 12 && Math.abs(seen.at[0] - 43.5) < 1 && Math.abs(seen.at[1] - 17.75) < 1, JSON.stringify(seen));
    check(`${tag}: enough of it is in the window to press, nothing lies over it, and the books come first for the keyboard`, seen.inWindow[0] >= 44 && seen.inWindow[1] >= 44 && seen.onTop && seen.booksAfter === 14, JSON.stringify(seen));
    if (!phone) {
      await spot.hover();
      await page.waitForTimeout(350);
      const label = await spot.evaluate((el) => {
        const l = el.querySelector('.prop-label');
        const r = l.getBoundingClientRect();
        return { opacity: getComputedStyle(l).opacity, inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight };
      });
      check(`${tag}: pointing at it shows its label`, label.opacity === '1' && label.inside, JSON.stringify(label));
    }
    await p.shot(`room-books-radio-${size}`);

    // A book's card may lie over the radio on a phone: the tap that puts the card away opens nothing.
    if (phone) {
      await page.locator('[data-book]').nth(4).tap();
      await page.waitForTimeout(300);
      await spot.dispatchEvent('click');
      await page.waitForTimeout(300);
      const still = await page.evaluate(() => ({ open: document.querySelector('[data-stage]').dataset.open, picked: document.querySelectorAll('[data-book].is-picked').length }));
      check(`${tag}: with a book's card up, the first tap there only puts the card away`, still.open === 'books' && still.picked === 0, JSON.stringify(still));
    }

    if (phone) await spot.tap({ position: { x: seen.inWindow[0] / 2, y: Math.max(8, (await spot.boundingBox()).height - seen.inWindow[1] / 2) } });
    else await spot.click();
    await page.waitForSelector('[data-stage][data-open="radio"]', { state: 'attached' });
    const frameEl = page.locator('dialog[data-room] iframe');
    await frameEl.waitFor({ state: 'attached' });
    // Straight from the one to the other: the photograph never goes back to the desk on the way.
    const path = [];
    for (let i = 0; i < 14; i++) {
      path.push(await page.evaluate(() => new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-plate]')).transform).a));
      await page.waitForTimeout(90);
    }
    await page.waitForTimeout(700);
    const there = await page.evaluate(() => {
      const d = document.querySelector('dialog[data-room]');
      const plate = getComputedStyle(document.querySelector('[data-plate]'));
      return {
        hash: location.hash,
        state: history.state,
        length: history.length,
        kind: document.querySelector('[data-stage]').dataset.openKind,
        open: d.open,
        label: d.getAttribute('aria-label'),
        opacity: getComputedStyle(d).opacity,
        src: d.querySelector('iframe')?.getAttribute('src'),
        shelf: document.querySelector('.shelf').hidden,
        sharp: document.querySelector('.shelf').hasAttribute('data-sharp'),
        transform: plate.transform,
        filter: plate.filter,
      };
    });
    check(`${tag}: pressing it opens the radio in the shelf's place`, there.open && there.kind === 'toy' && there.src === '/fun/podcasts/?embed' && there.label === 'My Favourite Podcasts' && there.shelf && !there.sharp && there.opacity === '1', JSON.stringify(there));
    check(`${tag}: the photograph goes straight from the shelf to the radio, blurred`, Math.min(...path) > 1.5 && /matrix\(2\.1,/.test(there.transform) && /blur\(9px\)/.test(there.filter), `${path.map((n) => n.toFixed(2)).join(' ')} → ${there.transform}`);
    check(`${tag}: the address is the radio's, in the shelf's history entry`, there.hash === '#radio' && there.state?.room === 'radio' && there.length === before + 1, JSON.stringify({ hash: there.hash, state: there.state, length: there.length, before }));
    await p.shot(`room-books-to-radio-${size}`);

    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('dialog[data-room]').open);
    const closed = await page.evaluate(() => ({ focus: document.activeElement?.dataset?.prop, hash: location.hash, open: document.querySelector('[data-stage]').hasAttribute('data-open'), frames: document.querySelectorAll('dialog[data-room] iframe').length }));
    check(`${tag}: Back goes to the desk, not to the books`, closed.hash === '' && !closed.open && closed.frames === 0 && (phone || closed.focus === 'radio'), JSON.stringify(closed));
    await p.clean(tag);
    await p.close();
  }
  {
    const tag = 'shelf, evening and reduced motion';
    const p = await open(browser, 'laptop-1280', { clock: EVENING, reducedMotion: 'reduce' });
    const { page } = p;
    await p.goto('/');
    await page.waitForSelector('[data-stage][data-time="evening"]', { state: 'attached', timeout: 15_000 });
    await page.locator('[data-prop="books"]').click();
    await page.waitForSelector('[data-stage][data-open="books"]', { state: 'attached' });
    // Until the close-up is ready the photograph stays where it is: nothing pushes in.
    const transforms = new Set();
    while (!(await page.locator('.shelf[data-sharp]').count()) && transforms.size < 400) {
      transforms.add(await page.evaluate(() => (document.querySelector('.shelf').hasAttribute('data-sharp') ? 'sharp' : getComputedStyle(document.querySelector('[data-plate]')).transform)));
      await page.waitForTimeout(40);
    }
    transforms.delete('sharp');
    await page.waitForSelector('.shelf[data-sharp]', { timeout: 10_000 });
    await page.waitForTimeout(700);
    const landed = await page.evaluate(() => getComputedStyle(document.querySelector('[data-plate]')).transform);
    const closeUps = p.requests.filter((r) => /\/office\/shelf-/.test(r));
    check(`${tag}: in the evening it is the evening close-up`, closeUps.length === 1 && /^\/office\/shelf-evening-/.test(closeUps[0]), closeUps.join());
    check(`${tag}: no push-in: the photograph stays put, then the shelf is simply there`, [...transforms].every((t) => t === 'none' || t === 'matrix(1, 0, 0, 1, 0, 0)') && /^matrix\((?!1, 0, 0, 1, 0, 0)/.test(landed), `before: ${[...transforms].join(' | ') || 'not seen'}; after: ${landed}`);
    await p.clean(tag);
    await p.close();
  }
}

/** The rest of the site still works. */
async function pages(browser) {
  /** Every page a keystroke away in the menu: the archive too, where the site has one (and only then). */
  const MENU = HAVE.archive ? ['/about/', '/fun/', '/archive/'] : ['/about/', '/fun/'];
  for (const [pathname, title] of [
    ['/archive/', /Archive/],
    ['/fun/', /Fun/],
    ['/fun/loops/', /Loop station/],
    ['/fun/podcasts/', /My Favourite Podcasts/],
  ]) {
    const tag = `page ${pathname}`;
    if (pathname === '/archive/' && !HAVE.archive) {
      skip(`${tag}: loads, with his name, the menu key and the theme switch at the top, and no Fun or About hanging there`, WHY.archive);
      continue;
    }
    const p = await open(browser, 'laptop-1280');
    const { page } = p;
    const res = await page.goto(`${BASE}${pathname}`, { waitUntil: 'load' });
    await page.waitForTimeout(1500);
    const info = await page.evaluate((MENU) => ({
      title: document.title,
      embed: document.documentElement.classList.contains('embed'),
      // The top bar: his name (the way home), the menu key and the theme switch. No links hang there.
      bar: [...document.querySelectorAll('.topbar a')].map((a) => `${a.textContent.trim()}=${a.getAttribute('href')}`),
      key: document.querySelector('.menu-btn').textContent.trim(),
      toggle: !!document.querySelector('[data-theme-toggle]'),
      topbar: getComputedStyle(document.querySelector('.topbar')).display,
      scroll: document.documentElement.scrollWidth <= innerWidth,
      // Every page is still a keystroke away (and no link to an archive the site hasn't got).
      menu: MENU.every((href) => document.querySelector(`#cmdk a[href="${href}"]`)) && (MENU.includes('/archive/') || !document.querySelector('#cmdk a[href="/archive/"]')),
    }), MENU);
    check(`${tag}: loads, with his name, the menu key and the theme switch at the top, and no Fun or About hanging there`, res.status() === 200 && title.test(info.title) && info.bar.join() === 'Sarwech Shar=/' && info.key === 'Ctrl K' && info.toggle && info.menu && info.topbar !== 'none' && !info.embed && info.scroll, JSON.stringify(info));
    await p.clean(tag);
    await p.close();
  }
  for (const size of ['laptop-1280', 'iphone-13']) {
    // About at its own address: the same pane as over the home page, here over a still of the photograph.
    const tag = `page /about/, ${size}`;
    const p = await open(browser, size);
    const { page } = p;
    const res = await page.goto(`${BASE}/about/`, { waitUntil: 'load' });
    await page.waitForTimeout(1200);
    const info = await page.evaluate((MENU) => {
      const r = (el) => {
        const b = el.getBoundingClientRect();
        return { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom), width: Math.round(b.width), height: Math.round(b.height) };
      };
      const pane = document.querySelector('.about-page .sheet-panel');
      const style = getComputedStyle(pane);
      const rgb = (c) => (c.match(/[\d.]+/g) ?? []).map(Number);
      const shot = document.querySelector('.about-room img');
      return {
        title: document.title,
        h1: [...document.querySelectorAll('h1')].map((h) => h.textContent.trim()),
        heads: [...document.querySelectorAll('.about-page h2')].map((h) => h.textContent.trim()),
        ids: ['side', 'past', 'community', 'mentions'].every((id) => document.getElementById(id)),
        topbar: !!document.querySelector('.topbar'),
        pane: r(pane),
        blur: /blur\(/.test(style.backdropFilter || style.webkitBackdropFilter || ''),
        tint: rgb(style.backgroundColor),
        ink: rgb(style.color),
        shot: { ...r(shot), loaded: shot.complete && shot.naturalWidth > 0, src: (shot.currentSrc || shot.src).replace(location.origin, '') },
        close: document.querySelector('[data-about-home]')?.getAttribute('href'),
        focus: document.activeElement?.className ?? '',
        window: [innerWidth, innerHeight],
        scroll: document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight + 1,
        body: { scrolls: document.querySelector('[data-about-body]').scrollHeight > document.querySelector('[data-about-body]').clientHeight },
        menu: MENU.every((href) => document.querySelector(`#cmdk a[href="${href}"]`)) && (MENU.includes('/archive/') || !document.querySelector('#cmdk a[href="/archive/"]')),
      };
    }, MENU);
    const [aw, ah] = info.window;
    check(`${tag}: loads as About, with its sections under one main heading`, res.status() === 200 && /^About · Sarwech Shar$/.test(info.title) && info.h1.join() === 'About' && info.heads.join() === 'Side projects,Past,Judging & community,Mentions' && info.ids, JSON.stringify({ title: info.title, h1: info.h1, heads: info.heads }));
    check(`${tag}: it is the same pane of dark glass, over the photograph, with nothing hanging at the top`, !info.topbar && info.blur && info.tint[3] > 0.4 && info.tint[3] < 0.85 && Math.min(...info.ink.slice(0, 3)) > 200 && info.shot.loaded && info.shot.width >= aw && info.shot.height >= ah && /^\/office\//.test(info.shot.src), JSON.stringify({ topbar: info.topbar, blur: info.blur, tint: info.tint, shot: info.shot }));
    check(`${tag}: the pane is inside the window and scrolls inside itself; the page does not`, info.pane.left >= 8 && info.pane.right <= aw - 8 && info.pane.top >= 8 && info.pane.bottom <= ah - 8 && info.scroll && info.body.scrolls && /sheet-body/.test(info.focus), JSON.stringify({ pane: info.pane, window: info.window, scroll: info.scroll, focus: info.focus }));
    check(`${tag}: every page is still a keystroke away`, info.menu);
    await p.shot(`about-page-${size}`);
    if (size === 'laptop-1280') {
      // The menu's Esc is its own; without the menu, Esc goes to the room.
      await page.keyboard.press('Control+k');
      await page.waitForSelector('dialog#cmdk[open]');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      const stayed = page.url() === `${BASE}/about/`;
      await page.keyboard.press('Escape');
      await page.waitForURL(`${BASE}/`, { timeout: 8000 }).catch(() => {});
      check(`${tag}: Esc closes the menu first, and then puts the pane away: that is the home page`, stayed && info.close === '/' && page.url() === `${BASE}/`, `${stayed} ${page.url()}`);
    } else {
      await page.locator('[data-about-home]').tap();
      await page.waitForURL(`${BASE}/`, { timeout: 8000 }).catch(() => {});
      check(`${tag}: its cross goes to the home page`, page.url() === `${BASE}/`, page.url());
    }
    await p.clean(tag);
    await p.close();
  }
  {
    // What a search engine or an AI tool gets: the pages as served, with no script run.
    const tag = 'crawler';
    const p = await open(browser, 'laptop-1280');
    const read = async (pathname) => {
      const html = await (await p.context.request.get(`${BASE}${pathname}`)).text();
      const meta = (name) => (html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) ?? [])[1]?.replace(/&#39;/g, "'").replace(/&amp;/g, '&');
      const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
      // The words in the page, without scripts, styles and tags.
      const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
      return { html, title: (html.match(/<title>([^<]*)<\/title>/) ?? [])[1], description: meta('description'), creator: meta('twitter:creator'), blocks, text };
    };
    const home = await read('/');
    const person = home.blocks[0]?.['@graph']?.find((n) => n['@type'] === 'Person');
    check(`${tag}: the home page's title and description lead with AI Growth Engineer, VEED (past) and Nocodelytics`, home.title === 'Sarwech Shar · AI Growth Engineer' && /^AI Growth Engineer in London\. I build and grow AI products: growth engineer at VEED until December 2026/.test(home.description) && /Nocodelytics, acquired in 2023/.test(home.description) && !/self-taught/i.test(home.description), `${home.title} | ${home.description}`);
    check(
      `${tag}: it carries structured data that says who he is, where he worked (no employer now) and where else he is`,
      home.blocks.length === 1 && home.blocks[0]['@context'] === 'https://schema.org' && person?.name === 'Sarwech Shar' && person.jobTitle === 'AI Growth Engineer' && !person.worksFor && person.alumniOf?.[0]?.alumniOf?.name === 'VEED' && person.alumniOf[0].endDate === '2026-12' && person.sameAs?.join() === 'https://x.com/starwardshar,https://www.linkedin.com/in/sarwech,https://github.com/sarwech' && (HAVE.portrait ? /\/me\.jpg$/.test(person.image) : person.image === undefined),
      JSON.stringify(person)?.slice(0, 300),
    );
    const founded = home.blocks[0]['@graph'].filter((n) => n['@type'] === 'Organization').map((n) => `${n.name}:${n.founder?.['@id']?.endsWith('#person')}`);
    const made = home.blocks[0]['@graph'].filter((n) => n.creator).map((n) => n.name);
    check(`${tag}: and what he founded and makes`, founded.join() === 'Nocodelytics:true' && made.join() === 'Space Bandits,Supareels,imagetogif,MacGamesList,Birdbanner', `${founded.join()} | ${made.join()}`);
    check(`${tag}: a bio a tool can quote is in the page's own text, by name`, /Sarwech Shar is an AI Growth Engineer in London who builds and grows AI products\. He was a growth engineer at VEED/.test(home.text) && /co-founded Nocodelytics, analytics for Webflow sites, which was acquired in 2023/.test(home.text), home.text.slice(0, 260));
    check(`${tag}: X is @starwardshar everywhere, the old handle nowhere`, home.creator === '@starwardshar' && home.html.includes('https://x.com/starwardshar') && !/sarwechs/.test(home.html), home.creator);
    // The portrait the data names is served. (Without one, the data names none: just checked.)
    if (HAVE.portrait) {
      const portrait = await p.context.request.get(`${BASE}/me.jpg`);
      check(`${tag}: the portrait it names is there`, portrait.status() === 200 && /image\/jpeg/.test(portrait.headers()['content-type'] ?? ''), `${portrait.status()} ${portrait.headers()['content-type']}`);
    } else skip(`${tag}: the portrait it names is there`, WHY.portrait);
    const about = await read('/about/');
    const profile = about.blocks[0]?.['@graph']?.find((n) => n['@type'] === 'ProfilePage');
    check(`${tag}: the About page is marked as his profile, and opens with who he is`, profile?.mainEntity?.['@id']?.endsWith('#person') && /I'm an AI Growth Engineer in London\. I build and grow AI products\. Until December 2026 I was a growth engineer at VEED/.test(about.text) && about.description.length <= 165 && /^Sarwech Shar is an AI Growth Engineer/.test(about.description), `${about.description}`);
    // Everything About says is in that page's own text: what he does now, the side projects, what came before, the mentions.
    const says = ['VEED', 'AI Playground', 'Space Bandits', 'Supareels', 'imagetogif', 'MacGamesList', 'Birdbanner', 'Freelance', 'Nocodelytics', 'Lightful', 'Judging & community', 'GTM Sprint 2026', 'Build Circuit hackathon', 'Mentions'].filter((word) => !about.text.includes(word));
    check(`${tag}: and it holds all of it as plain text, with one main heading`, says.length === 0 && (about.html.match(/<h1[ >]/g) ?? []).length === 1 && /<h1[^>]*>\s*About\s*<\/h1>/.test(about.html), `missing: ${says.join() || 'nothing'}`);
    // The same words are in the home page too (the pane the laptop opens), without a second main heading.
    check(`${tag}: the home page holds the same words for its pane, under its own one main heading`, /I'm an AI Growth Engineer in London/.test(home.text) && home.text.includes('Space Bandits') && (home.html.match(/<h1[ >]/g) ?? []).length === 1, `h1 ${(home.html.match(/<h1[ >]/g) ?? []).length}`);
    // In a browser: the data block is not a script the page's rules would refuse, and the bio is not drawn on the picture.
    await p.goto('/');
    await p.page.waitForTimeout(800);
    const seen = await p.page.evaluate(() => {
      const el = document.querySelector('[data-about]');
      const b = el.getBoundingClientRect();
      return { size: `${Math.round(b.width)}x${Math.round(b.height)}`, read: el.textContent.trim().slice(0, 40) };
    });
    check(`${tag}: on the page itself the bio is for screen readers and tools: it takes no room on the picture`, seen.size === '1x1' && /^Sarwech Shar is an AI Growth Engineer/.test(seen.read), JSON.stringify(seen));
    await p.goto('/about/');
    await p.page.waitForTimeout(500);
    check(`${tag}: on the About page it is the opening paragraph, there to read`, await shown(p.page.locator('.page-head .lede')));
    await p.clean(tag);
    await p.close();
  }
  {
    const tag = 'page /fun/loops/?embed, opened on its own';
    const p = await open(browser, 'laptop-1280');
    await p.page.goto(`${BASE}/fun/loops/?embed`, { waitUntil: 'load' });
    const info = await p.page.evaluate(() => ({ embed: document.documentElement.classList.contains('embed'), topbar: getComputedStyle(document.querySelector('.topbar')).display }));
    check(`${tag}: is the ordinary page (only a frame of this site gets the bare one)`, !info.embed && info.topbar !== 'none', JSON.stringify(info));
    const headers = (await p.context.request.get(`${BASE}/fun/loops/?embed`)).headers();
    check(`${tag}: may be framed by this site only`, /frame-ancestors 'self'/.test(headers['content-security-policy'] ?? '') && headers['x-frame-options'] === 'SAMEORIGIN', headers['x-frame-options']);
    await p.clean(tag);
    await p.close();
  }
}

// ── Run ──────────────────────────────────────────────────────────────────────

await mkdir(OUT, { recursive: true });
const server = args.base ? null : await startServer();
const browser = await chromium.launch({ env: BROWSER_ENV, args: BROWSER_ARGS });
const SCENARIOS = { idle, light, lamp, face, answers, ask, voice, outro, url, menu, props, toys, tv, shelf, pages };

/** What the server under test has of what the template doesn't ship. */
async function inventory() {
  const served = async (file) => (await fetch(`${BASE}${file}`, { method: 'HEAD' })).ok;
  const home = await (await fetch(`${BASE}/`)).text();
  const config = JSON.parse((home.match(/data-talk="(\{[^"]*\})"/)?.[1] ?? '{}').replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  HAVE.face = await served('/face/manifest.json');
  HAVE.faceEvening = HAVE.face && (await served('/face-evening/manifest.json'));
  HAVE.answers = !!ANSWERS && (await served('/talk/answers/index.json'));
  HAVE.video = HAVE.answers && !!config.answersVideo && (await served('/avatar/idle-day.mp4'));
  HAVE.covers = /class="book-cover"/.test(home);
  HAVE.portrait = await served('/me.jpg');
  HAVE.archive = /\/archive\//.test(await (await fetch(`${BASE}/sitemap-0.xml`)).text());
  const without = Object.keys(HAVE).filter((k) => !HAVE[k]);
  if (without.length) console.log(`this build has no ${without.join(', ')}: what needs them says SKIP\n`);
}

try {
  console.log(`office e2e against ${BASE}`);
  await inventory();
  for (const [name, run] of Object.entries(SCENARIOS)) {
    if (!want(name)) continue;
    try {
      await run(browser);
    } catch (err) {
      check(`${name}: ran to the end`, false, String(err?.stack ?? err).slice(0, 700));
    }
  }
} finally {
  await browser.close();
  server?.kill();
}
console.log(`\n${results.length - failed}/${results.length} checks passed${failed ? `, ${failed} FAILED` : ''}${skipped ? `, ${skipped} skipped` : ''}`);
process.exit(failed ? 1 : 0);
