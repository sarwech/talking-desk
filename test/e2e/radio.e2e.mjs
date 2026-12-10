/**
 * End-to-end check of the radio (/fun/podcasts/) against the production server
 * and the real podcast feeds and audio hosts, in Chromium.
 *
 *   npx astro build --outDir node_modules/.cache/radio/dist && cp server.mjs node_modules/.cache/radio/
 *   node test/e2e/radio.e2e.mjs [--dir node_modules/.cache/radio] [--port 4770] [--out test-results/radio-e2e] [--video]
 *
 * The server needs the network (it reads the feeds); behind a proxy it's started
 * with NODE_USE_ENV_PROXY=1. The browser reaches localhost directly and the
 * podcast hosts through HTTPS_PROXY when one is set.
 *
 * It checks the stations load from real feeds, switching on plays a real
 * episode (currentTime advances, sound comes out), turning the dial (drag and
 * keys) changes station, static plays between stations, a host without CORS
 * still plays, Serial is season 1 episode 1, the station list works on its own
 * (no WebGL), and there are no console errors or CSP violations. Screenshots
 * (desktop and iPhone 13, light and dark) and, with --video, a recording of
 * tuning go to --out.
 *
 * --offline: nothing outside this machine is reached. The server's requests go to a dead proxy and
 * the browser's are refused, so every station is off air: the dial, the static, the keys, the list
 * and the pages are still checked, and each check that needs a real feed or a real episode playing
 * says SKIP. (npm run test:e2e runs it this way; E2E_ONLINE=1 runs it against the real feeds.)
 */
import { spawn } from 'node:child_process';
import { mkdir, readdir, rename } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const { values: args } = parseArgs({
  options: {
    dir: { type: 'string', default: path.join(ROOT, 'node_modules/.cache/radio') },
    port: { type: 'string', default: '4770' },
    base: { type: 'string' },
    out: { type: 'string', default: path.join(ROOT, 'test-results/radio-e2e') },
    video: { type: 'boolean', default: false },
    offline: { type: 'boolean', default: false },
  },
});
const OFFLINE = args.offline;

const BASE = args.base ?? `http://127.0.0.1:${args.port}`;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
/** A check that can't be made here, and why. */
function skip(name, why) {
  console.log(`SKIP  ${name}  (${why})`);
}
const NO_FEEDS = 'offline: no real podcast feed or episode is reached (E2E_ONLINE=1, or run without --offline)';
/** A check that needs the real feeds: made online, skipped offline. */
function online(name, ok, detail = '') {
  if (OFFLINE) skip(name, NO_FEEDS);
  else check(name, typeof ok === 'function' ? ok() : ok, detail);
}

async function startServer() {
  // Something already on the port would answer the health check and be tested instead.
  if (await fetch(`${BASE}/healthz`).then(() => true, () => false)) throw new Error(`port ${args.port} is already in use (pass --base to test a running server)`);
  const scrub = /^(ANTHROPIC_|CLAUDE_|ELEVENLABS_|CUSTOM_LLM_|SESSION_SECRET|SITE_ORIGINS|TALK_|PORT$|HOST$)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !scrub.test(k)));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: path.resolve(args.dir),
    env: {
      ...env,
      NODE_USE_ENV_PROXY: '1',
      // Offline: every request the server makes outside goes to a proxy that isn't there.
      ...(OFFLINE ? { HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } : {}),
      NODE_ENV: 'production',
      ASTRO_NODE_AUTOSTART: 'disabled',
      // The site itself, whatever teaser.json says: these checks are of what is behind the curtain.
      TEASER: 'off',
      PORT: args.port,
      HOST: '127.0.0.1',
      ANTHROPIC_API_KEY: 'test',
      ELEVENLABS_API_KEY: 'placeholder',
      SESSION_SECRET: 'radio-e2e-session-secret-0123456789abcdef',
      SITE_ORIGINS: BASE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Offline every feed fails, as it should: nothing to report then.
  child.stdout.on('data', (d) => !OFFLINE && /feed_failed|artwork_failed/.test(String(d)) && process.stdout.write(`server: ${d}`));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return child;
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error('server did not start');
}

const server = args.base ? null : await startServer();
await mkdir(args.out, { recursive: true });

const proxy = OFFLINE ? undefined : process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch({
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k))),
  ...(proxy ? { proxy: { server: proxy, bypass: '127.0.0.1,localhost' } } : {}),
  args: ['--autoplay-policy=no-user-gesture-required', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

/** Taps everything that reaches the speakers, so the test can hear it. */
function tapAudio() {
  window.__csp = [];
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    if (dest instanceof AudioDestinationNode) {
      const ctx = dest.context;
      if (!ctx.__tap) {
        ctx.__tap = ctx.createAnalyser();
        ctx.__tap.fftSize = 2048;
        window.__tap = ctx.__tap;
      }
      connect.call(this, ctx.__tap);
    }
    return connect.call(this, dest, ...rest);
  };
}

async function newPage(opts = {}, { webgl = true } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, ...opts });
  const errors = [];
  // Offline: the browser reaches nothing outside this server (and anything it asks for is a failure).
  if (OFFLINE) {
    await context.route(
      (url) => !url.href.startsWith(BASE) && /^https?:$/.test(url.protocol),
      (route) => {
        errors.push(`asked for ${route.request().url()} offline`);
        return route.abort();
      },
    );
  }
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) errors.push(m.text());
  });
  await page.addInitScript(tapAudio);
  if (!webgl) {
    await page.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        return /webgl/i.test(type) ? null : get.call(this, type, ...rest);
      };
    });
  }
  return { context, page, errors };
}

/** RMS of what's reaching the speakers, averaged over `ms`. */
const loudness = (page, ms = 600) =>
  page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        const a = window.__tap;
        if (!a) return resolve(0);
        const buf = new Float32Array(a.fftSize);
        let sum = 0;
        let n = 0;
        const end = performance.now() + ms;
        (function loop() {
          a.getFloatTimeDomainData(buf);
          for (const v of buf) sum += v * v;
          n += buf.length;
          if (performance.now() < end) requestAnimationFrame(loop);
          else resolve(Math.sqrt(sum / n));
        })();
      }),
    ms,
  );

const radio = (page) =>
  page.evaluate(() => {
    const r = document.querySelector('[data-radio]').dataset;
    const els = [...document.querySelectorAll('[data-radio-audio]')];
    const el = els.find((a) => a.src && !a.src.startsWith('data:') && !a.paused) ?? els.find((a) => a.src && !a.src.startsWith('data:'));
    return { mode: r.mode, station: r.station, freq: Number(r.freq), signal: Number(r.signal), power: r.power, src: el?.src ?? '', kind: el?.dataset.radioAudio, time: el?.currentTime ?? 0, paused: el?.paused ?? true };
  });

/** Waits until the playing element's currentTime has moved on by `by` seconds. */
async function advances(page, by = 1.5, timeout = 25_000) {
  const start = (await radio(page)).time;
  try {
    await page.waitForFunction(
      ([start, by]) => [...document.querySelectorAll('[data-radio-audio]')].some((a) => !a.paused && a.currentTime > start + by),
      [start, by],
      { timeout, polling: 250 },
    );
    return true;
  } catch {
    return false;
  }
}

const shots = [];
try {
  // ── The API, from real feeds ───────────────────────────────────────────────
  const apiStart = Date.now();
  const res = await fetch(`${BASE}/api/radio/stations/`);
  const { stations } = await res.json();
  const withEp = stations.filter((s) => s.episode);
  check('API lists 14 stations', res.ok && stations.length === 14, `${Date.now() - apiStart} ms`);
  if (OFFLINE) check('offline, every station is off air (no feed was reached)', withEp.length === 0 && stations.every((s) => !s.artwork), `${withEp.length} with an episode`);
  online('feeds give real episodes', withEp.length >= 12, `${withEp.length}/14: missing ${stations.filter((s) => !s.episode).map((s) => s.id).join(', ') || 'none'}`);
  online('every audio URL is https', withEp.every((s) => s.episode.audio.startsWith('https://')));
  online('artwork from Apple', stations.filter((s) => s.artwork?.includes('mzstatic.com')).length >= 12);
  const serial = stations.find((s) => s.id === 'serial');
  online('Serial plays season 1, episode 1', /S01\b.*Ep\. ?1:/.test(serial?.episode?.title ?? ''), serial?.episode?.title);
  const byId = Object.fromEntries(stations.map((s) => [s.id, s]));

  // ── Desktop, 3D ────────────────────────────────────────────────────────────
  const { context, page, errors } = await newPage({ colorScheme: 'light', ...(args.video ? { recordVideo: { dir: args.out, size: { width: 1280, height: 860 } } } : {}) });
  await page.goto(`${BASE}/fun/podcasts/`);
  await page.waitForSelector('[data-radio][data-mode="3d"]', { timeout: 20_000 });
  await page.waitForSelector('[data-radio][data-loaded]', { timeout: 20_000 });
  check('3D radio loads', true);
  shots.push(['desktop-light-off', page]);
  await page.screenshot({ path: path.join(args.out, 'desktop-light-off.png') });

  await page.locator('[data-power-btn]').evaluate((el) => el.click()); // hidden behind the 3D set
  let r = await radio(page);
  check('switching on tunes to the first station', r.power === 'on' && r.station === 'napkin-math', r.station);
  if (!OFFLINE) {
    await page.waitForFunction(() => [...document.querySelectorAll('[data-radio-audio]')].some((a) => a.src.startsWith('https:')), null, { timeout: 5000 });
    r = await radio(page);
  }
  online('audio gets the real episode URL', () => r.src === byId['napkin-math'].episode.audio, r.src);
  online('the episode plays (currentTime advances)', !OFFLINE && (await advances(page)));
  const onStation = OFFLINE ? 0 : await loudness(page, 1500);
  online('sound comes out on a station', onStation > 0.005, onStation.toFixed(4));
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(args.out, 'desktop-light-on.png') });

  // Keyboard: next station.
  await page.locator('[data-stage]').focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.querySelector('[data-radio]').dataset.station === 'startalk', null, { timeout: 5000 });
  check('ArrowRight tunes to the next station', true);
  if (!OFFLINE) await page.waitForFunction((u) => [...document.querySelectorAll('[data-radio-audio]')].some((a) => a.src === u), byId.startalk.episode.audio, { timeout: 8000 }).catch(() => {});
  r = await radio(page);
  online('…and loads its episode', () => r.src === byId.startalk.episode.audio, r.src.slice(0, 80));
  online('a host without CORS headers still plays', !OFFLINE && (await advances(page, 1.5)), `element: ${(await radio(page)).kind}`);
  check('the stage reports the station to screen readers', /StarTalk/.test((await page.locator('[data-stage]').getAttribute('aria-valuetext')) ?? ''));

  // Between stations: static.
  for (let i = 0; i < 7; i++) await page.keyboard.press('Shift+ArrowRight');
  await page.waitForFunction(() => Number(document.querySelector('[data-radio]').dataset.signal) === 0, null, { timeout: 5000 });
  r = await radio(page);
  check('fine-tuning leaves the station', r.station === '' && r.signal === 0, `${r.freq} MHz`);
  await page.waitForTimeout(300);
  const staticLevel = await loudness(page, 800);
  check('static plays between stations', staticLevel > 0.01, staticLevel.toFixed(4));
  await page.screenshot({ path: path.join(args.out, 'desktop-light-static.png') });

  // Drag the dial: from between stations, a slow drag rightwards, let go near a station.
  const box = await page.locator('[data-stage]').boundingBox();
  const before = (await radio(page)).freq;
  const y = box.y + box.height * 0.32; // the dial window
  const x0 = box.x + box.width * 0.5;
  await page.mouse.move(x0, y);
  await page.mouse.down();
  const seen = new Set();
  for (let i = 1; i <= 40; i++) {
    await page.mouse.move(x0 + i * 4, y);
    await page.waitForTimeout(30);
    if (i % 5 === 0) seen.add((await radio(page)).station);
  }
  await page.mouse.up();
  await page.waitForTimeout(1500);
  r = await radio(page);
  seen.delete('');
  check('dragging the dial moves the needle', r.freq > before + 1, `${before} → ${r.freq} MHz, passed ${[...seen].join(', ')}`);
  check('letting go settles on a station', !!r.station, r.station);
  if (r.station && byId[r.station].episode) {
    await page.waitForFunction((u) => [...document.querySelectorAll('[data-radio-audio]')].some((a) => a.src === u && !a.paused), byId[r.station].episode.audio, { timeout: 8000 }).catch(() => {});
    check('…and plays that station', (await radio(page)).src === byId[r.station].episode.audio && (await advances(page, 1)));
  } else if (OFFLINE) skip('…and plays that station', NO_FEEDS);

  // Scroll wheel tunes too.
  const wheelFrom = (await radio(page)).freq;
  await page.mouse.move(x0, y);
  await page.mouse.wheel(0, 250);
  await page.waitForTimeout(1200);
  check('the scroll wheel tunes', Math.abs((await radio(page)).freq - wheelFrom) > 0.5, `${wheelFrom} → ${(await radio(page)).freq}`);

  // Tapping a station in the list.
  await page.locator('[data-id="serial"]').evaluate((el) => el.click());
  await page.waitForFunction(() => document.querySelector('[data-radio]').dataset.station === 'serial', null, { timeout: 8000 });
  if (!OFFLINE) await page.waitForFunction((u) => [...document.querySelectorAll('[data-radio-audio]')].some((a) => a.src === u), serial.episode.audio, { timeout: 8000 }).catch(() => {});
  // Offline the station is tuned (just waited for) but has nothing to play.
  online('the station list tunes the radio', !OFFLINE && (await radio(page)).src === serial.episode.audio);
  online('Serial S1E1 plays', !OFFLINE && (await advances(page, 1)));
  check('the chip shows it is current', (await page.locator('[data-id="serial"]').getAttribute('aria-current')) === 'true');
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(args.out, 'desktop-light-serial.png') });

  // Space switches off.
  await page.locator('[data-stage]').focus();
  await page.keyboard.press('Space');
  await page.waitForTimeout(400);
  r = await radio(page);
  check('Space switches it off', r.power === 'off' && r.paused);
  const off = await loudness(page, 500);
  check('…and it goes quiet', off < 0.002, off.toFixed(4));

  // Dark theme.
  await page.locator('[data-stage]').focus();
  await page.keyboard.press('Space');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(args.out, 'desktop-dark-on.png') });

  const csp = await page.evaluate(() => window.__csp);
  check('no CSP violations (desktop)', csp.length === 0, csp.join('; '));
  check('no console errors (desktop)', errors.length === 0, errors.join(' | '));
  const video = page.video();
  await context.close();
  if (video) await rename(await video.path(), path.join(args.out, 'desktop-session.webm'));

  // ── iPhone 13 ─────────────────────────────────────────────────────────────
  for (const scheme of ['light', 'dark']) {
    const p = await newPage({ ...devices['iPhone 13'], colorScheme: scheme });
    await p.page.goto(`${BASE}/fun/podcasts/`);
    await p.page.waitForSelector('[data-radio][data-mode="3d"][data-loaded]', { timeout: 20_000 });
    await p.page.locator('[data-id="acquired"]').evaluate((el) => el.click()); // the list is hidden behind the 3D set
    await p.page.waitForFunction(() => document.querySelector('[data-radio]').dataset.station === 'acquired', null, { timeout: 8000 });
    online(`iPhone (${scheme}): a tap switches on and plays`, !OFFLINE && (await advances(p.page, 1)));
    const fits = await p.page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1);
    check(`iPhone (${scheme}): the radio fits one screen, no scrolling`, fits);
    await p.page.waitForTimeout(800);
    await p.page.screenshot({ path: path.join(args.out, `iphone-${scheme}-on.png`) });
    const csp = await p.page.evaluate(() => window.__csp);
    check(`iPhone (${scheme}): no CSP violations or console errors`, csp.length === 0 && p.errors.length === 0, [...csp, ...p.errors].join(' | '));
    await p.context.close();
  }

  // ── No WebGL: the list is the radio ───────────────────────────────────────
  {
    const p = await newPage({ colorScheme: 'light' }, { webgl: false });
    await p.page.goto(`${BASE}/fun/podcasts/`);
    await p.page.waitForSelector('[data-radio][data-mode="list"][data-loaded]', { timeout: 20_000 });
    check('without WebGL the station list takes over', !(await p.page.locator('[data-stage]').isVisible()));
    await p.page.locator('[data-id="founders"]').evaluate((el) => el.click());
    if (!OFFLINE) await p.page.waitForFunction((u) => [...document.querySelectorAll('[data-radio-audio]')].some((a) => a.src === u), byId.founders.episode.audio, { timeout: 8000 }).catch(() => {});
    online('a list button plays its station', !OFFLINE && (await radio(p.page)).src === byId.founders.episode.audio && (await advances(p.page, 1)));
    online('the episode title is listed', !OFFLINE && ((await p.page.locator('[data-id="founders"] [data-ep]').textContent()) ?? '').includes(byId.founders.episode.title.slice(0, 20)));
    await p.page.screenshot({ path: path.join(args.out, 'desktop-light-list.png'), fullPage: true });
    check('no console errors (list)', p.errors.length === 0, p.errors.join(' | '));
    await p.context.close();
  }
} catch (err) {
  check('run', false, String(err?.stack ?? err));
} finally {
  await browser.close();
  server?.kill();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
console.log(`screenshots: ${args.out} (${(await readdir(args.out).catch(() => [])).join(', ')})`);
process.exit(failed ? 1 : 0);
