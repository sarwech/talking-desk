/**
 * End-to-end check of the loop station (/fun/loops/) against the production
 * server, in Chromium with a fake microphone playing a WAV on repeat.
 *
 *   npx astro build --outDir node_modules/.cache/minis/dist && cp server.mjs node_modules/.cache/minis/
 *   node test/e2e/loops.e2e.mjs [--dir node_modules/.cache/minis] [--port 4760] [--out test-results/loops-e2e]
 *
 * It starts `node server.mjs` in --dir (unless --base points at a running one),
 * records a loop, proves it plays (the slot's live level and the downloaded
 * WAV), mutes, unmutes, clears (✕ and long-press), plays/stops, and fails on
 * any console error or CSP violation.
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const { values: args } = parseArgs({
  options: {
    dir: { type: 'string', default: path.join(ROOT, 'node_modules/.cache/minis') },
    port: { type: 'string', default: '4760' },
    base: { type: 'string' },
    mic: { type: 'string', default: path.join(ROOT, 'test/fixtures/talk/question.wav') },
    out: { type: 'string', default: path.join(ROOT, 'test-results/loops-e2e') },
  },
});

const BASE = args.base ?? `http://127.0.0.1:${args.port}`;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function startServer() {
  const scrub = /^(ANTHROPIC_|CLAUDE_|ELEVENLABS_|CUSTOM_LLM_|SESSION_SECRET|SITE_ORIGINS|TALK_|PORT$|HOST$)/;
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
      ANTHROPIC_API_KEY: 'test',
      ELEVENLABS_API_KEY: 'placeholder',
      SESSION_SECRET: 'loops-e2e-session-secret-0123456789abcdef',
      SITE_ORIGINS: BASE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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

/** RMS of a 16-bit PCM WAV, plus its length in seconds. */
function wavStats(buf) {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const ch = v.getUint16(22, true);
  const sr = v.getUint32(24, true);
  const size = v.getUint32(40, true);
  let sum = 0;
  const n = size / 2;
  for (let i = 0; i < n; i++) {
    const s = v.getInt16(44 + i * 2, true) / 32768;
    sum += s * s;
  }
  return { sampleRate: sr, channels: ch, seconds: n / ch / sr, rms: Math.sqrt(sum / n) };
}

/**
 * The take's end: the new loop must already be playing the instant the take ends, so its first beat
 * is never lost, and the click must stop there. A steady tone into the mic makes every moment of the
 * take audible; the station's output is measured from inside the page.
 */
async function seam() {
  const b = await chromium.launch({
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k))),
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${path.join(ROOT, 'test/fixtures/loops/tone.wav')}`, '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const p = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await p.addInitScript(() => {
      const W = window;
      W.__out = { bars: [], rms: [] };
      const connect = AudioNode.prototype.connect;
      let meter = null;
      AudioNode.prototype.connect = function (dest, ...rest) {
        const r = connect.call(this, dest, ...rest);
        if (dest instanceof AudioDestinationNode) {
          const ctx = this.context;
          if (!meter) {
            meter = ctx.createAnalyser();
            meter.fftSize = 256;
            const buf = new Float32Array(meter.fftSize);
            setInterval(() => {
              meter.getFloatTimeDomainData(buf);
              let s = 0;
              for (const v of buf) s += v * v;
              W.__out.rms.push([ctx.currentTime, Math.sqrt(s / buf.length)]);
            }, 5);
          }
          connect.call(this, meter);
        }
        return r;
      };
      // The click on each bar line (a 1320 Hz triangle).
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (when = 0, ...rest) {
        if (this.type === 'triangle' && this.frequency.value === 1320) W.__out.bars.push(when);
        return start.call(this, when, ...rest);
      };
    });
    await p.goto(`${BASE}/fun/loops/?flat`);
    await p.waitForSelector('[data-loops][data-ready]');
    // Headphones: the raw mic (echo cancellation would fight the tone).
    await p.locator('[data-headphones]').click();
    await p.locator('[data-slot]').first().locator('[data-pad]').click();
    await p.waitForFunction(() => document.querySelector('[data-slot]').dataset.state === 'loop', null, { timeout: 15000 });
    await p.waitForTimeout(3500);
    const out = await p.evaluate(() => window.__out);
    // From a stop: a bar of count-in, then two bars of take.
    const bar = (60 / 90) * 4;
    const end = out.bars[0] + bar + 2 * bar;
    const mean = (a, z) => {
      const xs = out.rms.filter(([t]) => t >= end + a && t < end + z).map(([, r]) => r);
      return xs.reduce((s, v) => s + v, 0) / Math.max(1, xs.length);
    };
    const steady = mean(1, 3);
    const first = mean(0.03, 0.3);
    check('the loop plays from the instant the take ends', steady > 0.05 && first > 0.6 * steady, `first 0.3 s ${first.toFixed(3)} vs ${steady.toFixed(3)} after`);
    const late = out.bars.filter((t) => t > end - 1e-3);
    check('the click stops when the take ends', late.length === 0, late.length ? `${late.length} bar clicks after it` : '');
  } finally {
    await b.close();
  }
}

const server = args.base ? null : await startServer();
await mkdir(args.out, { recursive: true });

const browser = await chromium.launch({
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k))),
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${args.mic}`, '--autoplay-policy=no-user-gesture-required'],
});
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) errors.push(m.text());
});
await page.addInitScript(() => {
  window.__csp = [];
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
});

const slot = (i) => page.locator('[data-slot]').nth(i);
const state = (i) => slot(i).getAttribute('data-state');
/** Highest live level of slot i over `ms`. */
async function maxLevel(i, ms = 1500) {
  return page.evaluate(
    ([i, ms]) =>
      new Promise((resolve) => {
        const el = document.querySelectorAll('[data-slot]')[i];
        let max = 0;
        const end = performance.now() + ms;
        (function loop() {
          max = Math.max(max, Number(getComputedStyle(el).getPropertyValue('--level')) || 0);
          if (performance.now() < end) requestAnimationFrame(loop);
          else resolve(max);
        })();
      }),
    [i, ms],
  );
}

try {
  // Index.
  await page.goto(`${BASE}/fun/`);
  check('Fun lists the loop station', (await page.locator('a[href="/fun/loops/"]').count()) > 0);
  check('Fun shows the card for what is still to come', (await page.locator('.fun-card.is-soon').count()) === 1);
  check('no links hang in the top bar: Fun is in the quick menu', (await page.locator('.topbar a:not(.brand)').count()) === 0 && (await page.locator('#cmdk a[href="/fun/"]').count()) === 1);

  await page.goto(`${BASE}/fun/loops/?flat`);
  await page.waitForSelector('[data-loops][data-ready]');

  // Record loop 1.
  const t0 = Date.now();
  await slot(0).locator('[data-pad]').click();
  await page.waitForFunction(() => document.querySelector('[data-slot]').dataset.state === 'waiting', null, { timeout: 5000 });
  check('tap starts a count-in', true);
  await page.waitForFunction(() => document.querySelector('[data-slot]').dataset.state === 'recording', null, { timeout: 8000 });
  check('then records', true, `${((Date.now() - t0) / 1000).toFixed(1)} s after the tap`);
  await page.waitForFunction(() => document.querySelector('[data-slot]').dataset.state === 'loop', null, { timeout: 12000 });
  check('then loops', true, `${((Date.now() - t0) / 1000).toFixed(1)} s after the tap`);
  check('transport is playing', (await page.locator('[data-loops][data-playing]').count()) === 1);
  // Over a whole loop (5.3 s): a take of speech has quiet gaps.
  const level = await maxLevel(0, 5500);
  check('the loop is audible', level > 0.02, `peak level ${level.toFixed(3)}`);

  // Mute / unmute.
  await slot(0).locator('[data-pad]').click();
  await page.waitForTimeout(250);
  const muted = await maxLevel(0, 1000);
  check('tap mutes it', (await slot(0).getAttribute('data-muted')) !== null && muted < 0.005, `level ${muted.toFixed(4)}`);
  await slot(0).locator('[data-pad]').click();
  const back = await maxLevel(0, 5500);
  check('tap again unmutes it', back > 0.02, `level ${back.toFixed(3)}`);

  // Download.
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-download]').click()]);
  const file = path.join(args.out, download.suggestedFilename());
  await download.saveAs(file);
  const wav = wavStats(await readFile(file));
  check(
    'download is a WAV of the mix',
    /^loops-90bpm-.*\.wav$/.test(download.suggestedFilename()) && wav.rms > 0.01 && Math.abs(wav.seconds - 4 * (16 / 3)) < 0.05,
    `${download.suggestedFilename()}: ${wav.seconds.toFixed(2)} s, ${wav.channels} ch, rms ${wav.rms.toFixed(3)}`,
  );

  // Loop 2 from the keyboard while playing, over a beat.
  await page.locator('.ls-chip', { hasText: 'Boom bap' }).click();
  await page.keyboard.press('2');
  await page.waitForFunction(() => document.querySelectorAll('[data-slot]')[1].dataset.state === 'recording', null, { timeout: 6000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-slot]')[1].dataset.state === 'loop', null, { timeout: 10000 });
  check('key 2 records loop 2 on the next bar', true);

  // Clear with ✕, and with a long press.
  await slot(1).locator('[data-clear]').click();
  check('✕ clears a loop', (await state(1)) === 'empty');
  const box = await slot(0).locator('[data-pad]').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(800);
  await page.mouse.up();
  await page.waitForTimeout(100);
  check('long-press clears a loop', (await state(0)) === 'empty');

  // Play / stop.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Space');
  check('Space stops', (await page.locator('[data-loops][data-playing]').count()) === 0);
  await page.locator('[data-play]').click();
  check('Play starts', (await page.locator('[data-loops][data-playing]').count()) === 1);
  await page.locator('[data-play]').click();
  check('Stop stops', (await page.locator('[data-loops][data-playing]').count()) === 0);

  // Cancel a recording mid-count-in.
  await page.keyboard.press('3');
  await page.waitForFunction(() => document.querySelectorAll('[data-slot]')[2].dataset.state === 'waiting', null, { timeout: 4000 });
  await page.keyboard.press('3');
  check('tapping during the count-in cancels', (await state(2)) === 'empty');

  const csp = await page.evaluate(() => window.__csp);
  check('no CSP violations', csp.length === 0, csp.join('; '));
  check('no console errors', errors.length === 0, errors.join(' | '));

  await seam();
} catch (err) {
  check('run', false, String(err));
} finally {
  await browser.close();
  server?.kill();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
