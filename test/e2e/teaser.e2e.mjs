/**
 * Browser check of the curtain (teaser.mjs) against the production server
 * (server.mjs, so the real headers and CSP), in Chromium. While the site is not
 * ready to be seen, everyone gets the teaser page whatever they ask for; the
 * owner gets past it with a key in the address, which leaves a cookie.
 *
 *   npm run build
 *   node test/e2e/teaser.e2e.mjs [--dir .] [--port 4795] [--out test-results/teaser-e2e] [--only door,...] [--shots]
 *
 *   --dir <path>   where server.mjs and dist/ are (default: the project)
 *   --only <list>  door,page,key,up
 *   --shots        also save screenshots to --out
 *
 * What it checks:
 *   door   over HTTP, with no key: the teaser at the front door (200) and at every other page
 *          ("not now", 503, told when to look again); no picture, feed, script or API of the site
 *          is given out; the few things anyone may have still are (health checks, the icon,
 *          robots.txt, what the teaser needs, ElevenLabs' door); nothing is kept by a cache
 *   page   in a browser, at a laptop's size and a phone's: only the teaser's words, in a pane of
 *          the same glass as About; nothing of the site is in the page or is fetched by it; no
 *          links, no menu, no script; it fits the window; its lights stand still for those who
 *          ask for less motion
 *   key    the right key in the address leaves a cookie no script can read and goes on to the
 *          site itself, all of it (pages, pictures, the API); the teaser is still at /soon/, kept
 *          out of search results; ?preview=off shuts the door again; a wrong key opens nothing
 *   up     with the curtain up (TEASER=off) the site is served to everyone, as before
 *
 * Exits non-zero if any check fails.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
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
    port: { type: 'string', default: '4795' },
    out: { type: 'string', default: path.join(ROOT, 'test-results/teaser-e2e') },
    only: { type: 'string' },
    shots: { type: 'boolean', default: false },
  },
});
const BASE = `http://127.0.0.1:${args.port}`;
const OUT = path.resolve(args.out);
const DIR = path.resolve(args.dir);
// A key made up here: the real one is nowhere in the project (teaser.json holds only its hash).
const KEY = 'teaser-e2e-key-0123456789';
const WORDS = 'Still cooking. Come back soon.';
const want = (name) => !args.only || args.only.split(',').includes(name);

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
/** A check that can't be made with this build, and why. */
function skip(name, why) {
  console.log(`SKIP  ${name}  (${why})`);
}
/** His portrait (public/me.jpg): the template doesn't ship one. */
const PORTRAIT = existsSync(path.join(DIR, 'dist/client/me.jpg'));

// ── Server ───────────────────────────────────────────────────────────────────

/** Starts the site with the curtain down (`teaser`: 'on') or up ('off'). */
async function startServer(teaser) {
  const scrub = /^(ANTHROPIC_|CLAUDE_|ELEVENLABS_|CUSTOM_LLM_|SESSION_SECRET|SITE_ORIGINS|TALK_|JOURNAL_|TEASER|PORT$|HOST$)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !scrub.test(k)));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: DIR,
    env: {
      ...env,
      NODE_ENV: 'production',
      ASTRO_NODE_AUTOSTART: 'disabled',
      PORT: args.port,
      HOST: '127.0.0.1',
      SESSION_SECRET: 'teaser-e2e-session-secret-0123456789abcdef',
      SITE_ORIGINS: BASE,
      JOURNAL_DIR: path.join(OUT, 'journal-data'),
      TEASER: teaser,
      TEASER_KEY: KEY,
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

/** A request as a stranger makes it: no cookie, and redirects are looked at, not followed. */
const ask = (url, init = {}) => fetch(`${BASE}${url}`, { redirect: 'manual', ...init });
/** Marks of the site itself: none of these may be in anything a stranger is given. */
const OF_THE_SITE = /data-stage|data-prop|data-menu-open|cmdk|office-plate|\/office\/|\/face\/|theme\.js|data-journal/;

// ── Pages ────────────────────────────────────────────────────────────────────

const BROWSER_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k)));

async function open(browser, options = { viewport: { width: 1280, height: 800 } }) {
  const context = await browser.newContext(options);
  await context.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  const page = await context.newPage();
  const errors = [];
  const fetched = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  page.on('request', (r) => fetched.push(new URL(r.url()).pathname));
  return {
    context,
    page,
    fetched,
    shot: async (name) => {
      if (args.shots) await page.screenshot({ path: path.join(OUT, `${name}.png`) });
    },
    clean: async (tag) => {
      const csp = await page.evaluate(() => window.__csp ?? []);
      // "Not now" (503) at a page other than the front door is what the check asked for; the browser logs it.
      const real = errors.filter((e) => !/Failed to load resource: the server responded with a status of 503/.test(e));
      check(`${tag}: no console errors, no policy violations`, real.length === 0 && csp.length === 0, [...real, ...csp].slice(0, 4).join(' | '));
    },
    close: () => context.close(),
  };
}

/** What the page shows, and what it is made of. */
const seen = (page) =>
  page.evaluate(() => {
    const pane = document.querySelector('.soon-pane');
    const style = pane ? getComputedStyle(pane) : null;
    const box = pane?.getBoundingClientRect();
    return {
      words: document.body.innerText.replace(/\s+/g, ' ').trim(),
      title: document.title,
      h1: document.querySelector('h1')?.textContent.trim() ?? null,
      ways: document.querySelectorAll('a, button, input, dialog, form, iframe, script:not([type="application/ld+json"])').length,
      scroll: document.documentElement.scrollHeight > innerHeight + 1 || document.documentElement.scrollWidth > innerWidth + 1,
      glass: !!pane?.classList.contains('glass'),
      blur: style ? style.backdropFilter || style.webkitBackdropFilter : null,
      radius: style?.borderTopLeftRadius ?? null,
      colour: style?.color ?? null,
      box: box ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height), vw: innerWidth, vh: innerHeight } : null,
      lights: [...document.querySelectorAll('.soon-light')].map((l) => getComputedStyle(l).animationName),
      site: !!document.querySelector('[data-stage], [data-prop], [data-menu-open], .cmdk, [data-journal]'),
    };
  });

// ── Checks ───────────────────────────────────────────────────────────────────

async function door() {
  const front = await ask('/');
  const html = await front.text();
  check('door: the front door is the teaser, as a page of its own', front.status === 200 && /text\/html/.test(front.headers.get('content-type')) && html.includes('Still cooking.') && html.includes('Come back soon.'), `${front.status} ${front.headers.get('content-type')}`);
  check('door: nothing of the site is in it: no menu, no room, no script but the data about whose site it is', !OF_THE_SITE.test(html) && !/<script(?![^>]*application\/ld\+json)/.test(html) && !/<a\s/.test(html), (html.match(OF_THE_SITE) ?? [''])[0]);
  check('door: it still says whose site this is, for a search: his name in the title, and the schema', /<title>Sarwech Shar[^<]*<\/title>/.test(html) && /"@type":"Person"/.test(html) && /<link rel="canonical" href="https:\/\/sarwech\.com\/"/.test(html));
  check('door: it is never kept by a cache, and says the answer depends on who asks', front.headers.get('cache-control') === 'no-store' && /cookie/i.test(front.headers.get('vary') ?? ''), `${front.headers.get('cache-control')} / ${front.headers.get('vary')}`);
  check("door: it carries the site's security headers", /default-src 'self'/.test(front.headers.get('content-security-policy') ?? '') && front.headers.get('x-content-type-options') === 'nosniff');

  const pages = ['/about/', '/about', '/fun/', '/fun/journal/', '/fun/journal/?embed', '/fun/journal/admin/', '/fun/loops/', '/fun/podcasts/', '/archive/', '/soon/', '/work', '/no/such/page'];
  const elsewhere = [];
  for (const url of pages) {
    const res = await ask(url);
    const body = await res.text();
    elsewhere.push({ url, status: res.status, retry: res.headers.get('retry-after'), same: body === html, cache: res.headers.get('cache-control') });
  }
  const wrong = elsewhere.filter((e) => e.status !== 503 || e.retry !== '3600' || !e.same || e.cache !== 'no-store');
  check(`door: every other page (${pages.length} of them, real or not) is the same teaser, as "not now": 503, and when to look again`, wrong.length === 0, JSON.stringify(wrong).slice(0, 300));
  const head = await ask('/about/', { method: 'HEAD' });
  check('door: asked only for the headers, it gives only those', head.status === 503 && (await head.text()) === '');

  // Real files of the build, by their own names.
  const client = path.join(DIR, 'dist/client');
  const plates = (await readdir(path.join(client, 'office'))).filter((f) => /\.(avif|webp|jpg)$/.test(f));
  const bundles = await readdir(path.join(client, '_astro'));
  const script = bundles.find((f) => f.endsWith('.js'));
  const files = [`/office/${plates[0]}`, `/office/${plates.at(-1)}?v=0dc8e4fc`, '/me.jpg', '/rss.xml', '/sitemap-index.xml', '/sitemap-0.xml', '/theme.js', '/404.html', `/_astro/${script}`, `/_astro/${bundles[0]}`];
  const given = [];
  for (const url of files) {
    const res = await ask(url);
    given.push({ url, status: res.status, bytes: (await res.arrayBuffer()).byteLength });
  }
  check(`door: no file of the site is given out (${files.length} asked for: photographs, his portrait, the feed, the sitemap, its scripts)`, given.every((g) => g.status === 404 && g.bytes < 20), JSON.stringify(given.filter((g) => g.status !== 404 || g.bytes >= 20)));

  const api = [];
  for (const [method, url] of [['POST', '/api/talk/session/'], ['POST', '/api/talk/text'], ['GET', '/api/journal/entries/'], ['POST', '/api/journal/entries/'], ['GET', '/api/journal/admin/entries/'], ['GET', '/api/radio/stations/']]) {
    const res = await ask(url, { method, headers: { 'content-type': 'application/json', origin: BASE }, ...(method === 'POST' ? { body: '{"message":"hello"}' } : {}) });
    api.push({ url: `${method} ${url}`, status: res.status, body: await res.text() });
  }
  check('door: the API answers nobody outside: not the AI, not the journal, not the radio', api.every((a) => a.status === 403 && a.body === '{"reason":"soon"}'), JSON.stringify(api.filter((a) => a.status !== 403)));
  const write = await ask('/', { method: 'POST', body: 'x' });
  check('door: a page cannot be written to', write.status === 404);

  // What anyone may still have.
  const open = [];
  for (const url of ['/healthz', '/api/health', '/favicon.svg', '/robots.txt']) open.push({ url, status: (await ask(url)).status });
  check('door: the health checks, the icon and robots.txt are still there for anyone', open.every((o) => o.status === 200), JSON.stringify(open));
  const llm = await ask('/llm/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const said = await llm.text();
  check("door: ElevenLabs' door is not behind the curtain: it answers for itself (and still wants its own secret)", llm.status !== 404 && llm.status !== 403 && !/"soon"/.test(said) && llm.status >= 400, `${llm.status} ${said.slice(0, 80)}`);

  // A key that is not the key.
  for (const wrong of ['nope', `${KEY}x`, 'off%20', '']) {
    const res = await ask(`/?preview=${wrong}`);
    check(`door: "?preview=${wrong}" opens nothing`, res.status === 200 && !res.headers.get('set-cookie') && (await res.text()) === html);
  }
  const forged = await ask('/', { headers: { cookie: 'preview=not-the-key-0123456789' } });
  check('door: nor does a cookie with the wrong key in it', forged.status === 200 && (await forged.text()) === html);
}

async function page(browser) {
  for (const [tag, options] of [
    ['laptop', { viewport: { width: 1280, height: 800 } }],
    ['phone', { ...devices['iPhone 13'] }],
  ]) {
    const p = await open(browser, options);
    const res = await p.page.goto(`${BASE}/`, { waitUntil: 'load' });
    await p.page.waitForTimeout(900);
    const s = await seen(p.page);
    check(`page (${tag}): only the teaser's words, under his name in the tab`, res.status() === 200 && s.words === WORDS && s.h1 === 'Still cooking.' && /^Sarwech Shar/.test(s.title), JSON.stringify({ words: s.words, title: s.title }));
    check(`page (${tag}): no way further in: no link, button, menu, frame or script, and nothing of the site`, s.ways === 0 && !s.site, JSON.stringify({ ways: s.ways, site: s.site }));
    check(`page (${tag}): the words are on a pane of the same glass as About: see-through, blurring what is behind, with its cream on dark`, s.glass && /blur\(28px\)/.test(s.blur ?? '') && s.radius === '22px' && s.colour === 'rgb(248, 241, 234)', JSON.stringify({ blur: s.blur, radius: s.radius, colour: s.colour }));
    const b = s.box;
    const middle = b && Math.abs(b.x + b.w / 2 - b.vw / 2) < 2 && Math.abs(b.y + b.h / 2 - b.vh / 2) < b.vh * 0.06;
    check(`page (${tag}): the pane is in the middle of the window, inside it, and nothing scrolls`, !!middle && b.x >= 12 && b.x + b.w <= b.vw - 12 && !s.scroll, JSON.stringify(b));
    check(`page (${tag}): two lights move slowly behind it`, s.lights.length === 2 && s.lights.every((n) => /^soon-drift-/.test(n)), s.lights.join(', '));
    const beyond = p.fetched.filter((f) => f !== '/' && f !== '/favicon.svg');
    check(`page (${tag}): it fetches nothing but itself and the icon: no photograph, no script, no style sheet, no API`, beyond.length === 0, JSON.stringify(p.fetched));
    await p.shot(`teaser-${tag}`);

    // A link to a page deep in the site lands on the same thing, at the address that was asked for.
    const deep = await p.page.goto(`${BASE}/fun/journal/`, { waitUntil: 'load' });
    const d = await seen(p.page);
    check(`page (${tag}): a link deep into the site shows the teaser too, at the address it was for`, deep.status() === 503 && d.words === WORDS && !d.site && new URL(p.page.url()).pathname === '/fun/journal/');
    await p.clean(`page (${tag})`);
    await p.close();
  }

  // Asked for less motion: the lights stand still, and the pane does not slide in.
  const still = await open(browser, { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  await still.page.goto(`${BASE}/`, { waitUntil: 'load' });
  const s = await seen(still.page);
  const paneAnimation = await still.page.evaluate(() => getComputedStyle(document.querySelector('.soon-pane')).animationName);
  check('page: for those who ask for less motion, nothing moves', s.lights.every((n) => n === 'none') && paneAnimation === 'none' && s.words === WORDS, `${s.lights.join(', ')} / ${paneAnimation}`);
  await still.close();
}

async function key(browser) {
  const p = await open(browser);
  const { page: tab, context } = p;
  await tab.goto(`${BASE}/`, { waitUntil: 'load' });
  check('key: before it, this browser gets the teaser', (await seen(tab)).words === WORDS);

  // The link the owner keeps.
  const first = await ask(`/?preview=${KEY}`);
  const cookie = first.headers.get('set-cookie') ?? '';
  check('key: the right key in the address leaves a cookie no script can read, for a year, and goes on without the key', first.status === 302 && first.headers.get('location') === '/' && cookie.startsWith(`preview=${KEY};`) && /HttpOnly/i.test(cookie) && /SameSite=Lax/i.test(cookie) && /Max-Age=31536000/.test(cookie) && /Path=\//.test(cookie) && first.headers.get('cache-control') === 'no-store', cookie.replace(KEY, '<key>'));
  const overHttps = await ask(`/?preview=${KEY}`, { headers: { 'x-forwarded-proto': 'https' } });
  check('key: behind the https proxy, that cookie is only ever sent over https', /;\s*Secure/i.test(overHttps.headers.get('set-cookie') ?? ''));

  await tab.goto(`${BASE}/?preview=${KEY}`, { waitUntil: 'load' });
  await tab.waitForSelector('[data-stage]', { state: 'attached', timeout: 20_000 });
  const cookies = await context.cookies(BASE);
  const kept = cookies.find((c) => c.name === 'preview');
  const home = await tab.evaluate(() => ({ url: location.pathname + location.search, stage: !!document.querySelector('[data-stage]'), props: document.querySelectorAll('[data-prop]').length, soon: !!document.querySelector('.soon-pane'), readable: document.cookie.includes('preview') }));
  check('key: opened in the browser, it lands on the site itself, with the key gone from the address', home.url === '/' && home.stage && home.props > 0 && !home.soon, JSON.stringify(home));
  check('key: the browser keeps the cookie, out of reach of scripts', kept?.value === KEY && kept.httpOnly && kept.sameSite === 'Lax' && !home.readable);
  await p.shot('key-home');

  // All of it: another page, a photograph, the API.
  const more = await tab.evaluate(async () => {
    const plate = document.querySelector('[data-plate] img, .office-plate img')?.currentSrc ?? null;
    const [about, health, journal, picture] = await Promise.all([fetch('/about/'), fetch('/api/health'), fetch('/api/journal/entries/'), plate ? fetch(plate) : Promise.resolve({ status: 0 })]);
    return { about: about.status, health: health.status, journal: journal.status, picture: picture.status, plate, vary: about.headers.get('vary') };
  });
  check('key: and from then on all of the site is served to it: pages, photographs, the API', more.about === 200 && more.health === 200 && more.journal === 200 && more.picture === 200, JSON.stringify(more));
  check('key: a page served to it still says the answer depends on who asks', /cookie/i.test(more.vary ?? ''), more.vary);
  await tab.goto(`${BASE}/fun/journal/`, { waitUntil: 'load' });
  await tab.waitForSelector('[data-journal]', { state: 'attached', timeout: 20_000 });
  check('key: a page deep in the site is the page itself', (await tab.locator('h1').textContent()).trim() === 'Journal');

  // A walk round the site as its owner, with the curtain down for everyone else: nothing of it may be
  // held back from this browser (a script, a worker, a font, a frame, a picture drawn into a 3D scene).
  const refused = [];
  tab.on('response', (r) => {
    const at = new URL(r.url());
    if (at.origin === BASE && r.status() >= 400) refused.push(`${r.status()} ${at.pathname}`);
  });
  await tab.waitForSelector('[data-journal][data-mode="3d"]', { timeout: 30_000 }).catch(() => {});
  const walk = { journal: await tab.evaluate(() => document.querySelector('[data-journal]').dataset.mode) };
  await tab.goto(`${BASE}/`, { waitUntil: 'load' });
  await tab.waitForSelector('[data-stage]', { state: 'attached', timeout: 20_000 });
  await tab.waitForTimeout(2500);
  // A toy opened in place is a frame of its own page: the frame is this browser's too.
  await tab.locator('[data-prop="loops"]').click();
  const frameEl = tab.locator('dialog[data-room] iframe');
  await frameEl.waitFor({ state: 'attached', timeout: 15_000 });
  const frame = await (await frameEl.elementHandle()).contentFrame();
  await frame.waitForLoadState('load');
  await frame.waitForSelector('[data-loops]', { state: 'attached', timeout: 20_000 }).catch(() => {});
  walk.frame = await frame.evaluate(() => ({ loops: !!document.querySelector('[data-loops]'), soon: !!document.querySelector('.soon-pane') }));
  await tab.waitForTimeout(1500);
  for (const url of ['/fun/', '/about/', '/archive/']) {
    const res = await tab.goto(`${BASE}${url}`, { waitUntil: 'load' });
    walk[url] = res.status();
    await tab.waitForTimeout(800);
  }
  check('key: on a walk round the site (the journal in 3D, a toy opened in place, Fun, About, the archive) nothing is held back from this browser', refused.length === 0 && walk.journal === '3d' && walk.frame.loops && !walk.frame.soon && walk['/fun/'] === 200 && walk['/about/'] === 200 && walk['/archive/'] === 200, JSON.stringify({ refused: refused.slice(0, 6), walk }));

  // The teaser is still there to be looked at, at its own address, and is nobody's search result.
  const own = await tab.goto(`${BASE}/soon/`, { waitUntil: 'load' });
  check('key: the teaser is still at /soon/ for the owner to look at, kept out of search results', own.status() === 200 && (await seen(tab)).words === WORDS && own.headers()['x-robots-tag'] === 'noindex');

  // Shut again.
  await tab.goto(`${BASE}/about/?preview=off`, { waitUntil: 'load' });
  const shut = await seen(tab);
  const left = (await context.cookies(BASE)).find((c) => c.name === 'preview');
  check('key: ?preview=off drops the cookie, and this browser gets the teaser again', shut.words === WORDS && !shut.site && !left && new URL(tab.url()).pathname === '/about/' && new URL(tab.url()).search === '');
  await tab.goto(`${BASE}/?preview=${KEY}wrong`, { waitUntil: 'load' });
  check('key: a wrong key in the address opens nothing, and leaves no cookie', (await seen(tab)).words === WORDS && !(await context.cookies(BASE)).some((c) => c.name === 'preview'));
  await p.clean('key');
  await p.close();
}

async function up(browser) {
  const front = await ask('/');
  const html = await front.text();
  check('up: with the curtain up, the front door is the site itself, for anyone', front.status === 200 && /data-stage/.test(html) && !html.includes('soon-pane'), String(front.status));
  const others = [];
  for (const url of ['/about/', '/fun/journal/', '/rss.xml', ...(PORTRAIT ? ['/me.jpg'] : []), '/api/journal/entries/']) others.push({ url, status: (await ask(url)).status });
  check('up: and so is everything else: pages, files, the API', others.every((o) => o.status === 200), JSON.stringify(others));
  if (!PORTRAIT) skip('up: his portrait (/me.jpg) is served too', 'no public/me.jpg in this build');
  const keyed = await ask(`/?preview=${KEY}`);
  check('up: a key in the address is nothing then: no cookie, no detour', keyed.status === 200 && !keyed.headers.get('set-cookie'));
  const soon = await ask('/soon/');
  check('up: the teaser page stays out of search results, and out of the sitemap', soon.status === 200 && soon.headers.get('x-robots-tag') === 'noindex' && !/\/soon\//.test(await (await ask('/sitemap-0.xml')).text()));
  const p = await open(browser);
  await p.page.goto(`${BASE}/`, { waitUntil: 'load' });
  await p.page.waitForSelector('[data-stage]', { state: 'attached', timeout: 20_000 });
  check('up: in a browser, the home page is there', (await p.page.locator('[data-prop]').count()) > 0);
  await p.close();
}

// ── Run ──────────────────────────────────────────────────────────────────────

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({ env: BROWSER_ENV });
let server;
try {
  console.log(`teaser e2e against ${BASE}\n`);
  if (want('door') || want('page') || want('key')) {
    server = await startServer('on');
    if (want('door')) await door();
    if (want('page')) await page(browser);
    if (want('key')) await key(browser);
    server.kill();
    await new Promise((r) => setTimeout(r, 300));
  }
  if (want('up')) {
    server = await startServer('off');
    await up(browser);
  }
} finally {
  await browser.close();
  server?.kill();
}
console.log(`\n${failed ? `${failed} check(s) failed` : 'all checks passed'}`);
process.exit(failed ? 1 : 0);
