/**
 * Browser check of the video face on the home page (src/scripts/talk/video-face.ts and its part of
 * text.ts and index.ts), against the production server (server.mjs, so the real CSP), in Chromium.
 * The talk API is mocked in the page: a conversation the "server" gives a video face, sentences that
 * come with clips (a synthetic test pattern, test/fixtures/talk/clip.mp4: nothing of him), and one
 * whose clip could not be made. No keys, no network, no fal.
 *
 *   npm run build
 *   node test/e2e/video.e2e.mjs [--dir .] [--port 4775] [--out test-results/video-e2e] [--shots]
 *
 * What it checks:
 *   - the page asks for a video face, in the light it shows, and sends that light with each question
 *   - granted: the listening loop goes on over his head and shoulders, the frame atlas out of sight
 *   - each sentence's clip is laid over the loop as its audio starts, in order, and goes when it ends
 *   - a sentence without a clip is shown as words alone: no clip, and his voice never without his face
 *   - the conversation ends: the video face goes, the frame atlas is his face again
 *   - not granted: the frame atlas, as ever, and no video is fetched
 *   - nothing is logged, nothing breaks the content security policy
 *
 * The video face takes the place of his face's frames (the frame atlas, public/face/), so the page only
 * asks for one where it has them: without them (the template ships none) the checks of a granted video
 * face say SKIP, and the rest are made as ever.
 *
 * Exits non-zero if any check fails.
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
    dir: { type: 'string', default: ROOT },
    port: { type: 'string', default: '4775' },
    out: { type: 'string', default: path.join(ROOT, 'test-results/video-e2e') },
    shots: { type: 'boolean', default: false },
  },
});
const BASE = `http://127.0.0.1:${args.port}`;
const OUT = path.resolve(args.out);
const CLIP = await readFile(path.join(ROOT, 'test/fixtures/talk/clip.mp4'));
const TONE = (await readFile(path.join(ROOT, 'test/fixtures/talk/tone.mp3'))).toString('base64');

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
/** A check that can't be made with this build, and why. */
function skip(name, why) {
  console.log(`SKIP  ${name}  (${why})`);
}
/** Whether the server under test has this file. */
const served = async (file) => (await fetch(`${BASE}${file}`, { method: 'HEAD' })).ok;

async function startServer() {
  const scrub = /^(ANTHROPIC_|CLAUDE_|ELEVENLABS_|CUSTOM_LLM_|SESSION_SECRET|SITE_ORIGINS|TALK_|JOURNAL_|TEASER|AVATAR_|FAL_|PORT$|HOST$)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !scrub.test(k)));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: path.resolve(args.dir),
    env: { ...env, NODE_ENV: 'production', ASTRO_NODE_AUTOSTART: 'disabled', TEASER: 'off', PORT: args.port, HOST: '127.0.0.1', JOURNAL_DIR: path.join(OUT, 'journal-data') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(`server exited:\n${logs.join('')}`);
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error('server did not start');
}

const BROWSER_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k)));

/** A page whose talk API is a stand-in. `grant`: the session gives a video face. */
async function open(browser, grant) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, timezoneId: 'Europe/London' });
  await context.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  const page = await context.newPage();
  // A live conversation's video face: the page as with talk.live: true (it ships with answers made ahead of time).
  await page.route((url) => url.href.startsWith(`${BASE}/`) && url.pathname === '/', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace(/(<section[^>]*?) data-curated(?:="")?/, '$1') });
  });
  await page.clock.install({ time: new Date('2026-11-14T13:00:00Z') });
  await page.clock.resume();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => (m.type() === 'error' || /Content Security Policy/i.test(m.text())) && errors.push(`console: ${m.text()}`));
  const asked = { session: [], text: [], clips: [], idle: [] };
  const now = Date.now();
  await context.route('**/api/talk/session', async (route) => {
    asked.session.push(route.request().postDataJSON());
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ mode: 'text', deadline: now + 86_400_000, windowStart: now, nextWindowAt: now + 86_400_000, serverNow: now, sessionId: 'sess_video', ...(grant ? { video: { idle: { day: '/avatar/idle-day.mp4', evening: '/avatar/idle-evening.mp4' } } } : {}) }),
    });
  });
  await context.route('**/avatar/idle-*.mp4', async (route) => {
    asked.idle.push(new URL(route.request().url()).pathname);
    await route.fulfill({ contentType: 'video/mp4', body: CLIP });
  });
  await context.route('**/api/talk/clip/**', async (route) => {
    asked.clips.push(new URL(route.request().url()).pathname);
    await route.fulfill({ contentType: 'video/mp4', body: CLIP });
  });
  await context.route('**/api/talk/text', async (route) => {
    asked.text.push(route.request().postDataJSON());
    const al = (text) => ({ chars: [...text], starts: [...text].map((_, i) => i * 0.02), ends: [...text].map((_, i) => i * 0.02 + 0.02) });
    const s = (text, clip) => JSON.stringify({ type: 'sentence', text, audio: TONE, alignment: al(text), ...(grant ? { clip } : {}) });
    await route.fulfill({
      contentType: 'application/x-ndjson',
      body: [s('First line, with a face.', '/api/talk/clip/AAAAAAAAAAAAAAAAAAAAAA'), s('Second line, with a face.', '/api/talk/clip/BBBBBBBBBBBBBBBBBBBBBB'), s('A line that could not be made.', null), '{"type":"done","left":9}', ''].join('\n'),
    });
  });
  return { context, page, errors, asked };
}

const state = (page) =>
  page.evaluate(() => {
    const host = document.querySelector('[data-talk-video]');
    const idle = host?.querySelector('.office-video-idle');
    return {
      stageVideo: document.querySelector('[data-stage]').hasAttribute('data-face-video'),
      on: host?.hasAttribute('data-on') ?? false,
      opacity: host ? getComputedStyle(host).opacity : null,
      idle: idle ? { src: new URL(idle.currentSrc || idle.src, location.href).pathname, paused: idle.paused, muted: idle.muted, inline: idle.playsInline } : null,
      clips: [...(host?.querySelectorAll('.office-video-clip') ?? [])].map((v) => ({ on: v.hasAttribute('data-on'), src: v.src.slice(0, 5), muted: v.muted, paused: v.paused })),
      atlas: getComputedStyle(document.querySelector('.office-face')).opacity,
      csp: window.__csp,
    };
  });

async function ask(page, question) {
  await page.locator('[data-prop="me"]').click();
  await page.waitForTimeout(900);
  const input = page.locator('[data-talk-prompt-input]').first();
  await input.fill(question);
  await input.press('Enter');
}

await mkdir(OUT, { recursive: true });
const server = await startServer();
const browser = await chromium.launch({ env: BROWSER_ENV, args: ['--autoplay-policy=no-user-gesture-required'] });
try {
  console.log(`video face e2e against ${BASE}\n`);
  // His face's frames (public/face/): the video face takes their place, so without them the page asks for none.
  const atlas = await served('/face/manifest.json');
  const NO_ATLAS = 'no frame atlas in this build (public/face/manifest.json): the video face takes its place, so the page asks for none';
  {
    const p = await open(browser, true);
    await p.page.goto(`${BASE}/`, { waitUntil: 'load' });
    await p.page.waitForTimeout(1500);
    const before = await state(p.page);
    check('at rest: the video square is there, empty and out of sight; nothing of it is fetched', before.on === false && before.opacity === '0' && before.idle === null && p.asked.idle.length === 0, JSON.stringify(before));

    if (!atlas) {
      for (const name of [
        'the page asks for a video face, in the light it shows',
        'granted: the listening loop is on his head and shoulders (muted, inline, playing), the frame atlas out of sight',
        'it sends the light with the question',
        'each sentence with a clip is laid over the loop when its audio starts, one after the other',
        'both clips were fetched, once each',
        'a sentence without a clip is shown as words alone, in its turn; no third clip was made or fetched',
        'when the clips have played they are gone, and he is listening again',
        'the conversation ends: the video face goes, and the frame atlas is his face again',
      ])
        skip(name, NO_ATLAS);
      check('nothing logged, no policy violations', p.errors.length === 0 && before.csp.length === 0, [...p.errors, ...before.csp].slice(0, 3).join(' | '));
    } else {
      // Watch the clips come and go.
      await p.page.evaluate(() => {
        window.__seen = [];
        new MutationObserver((ms) => {
          for (const m of ms) if (m.type === 'attributes' && m.target.matches?.('.office-video-clip[data-on]')) window.__seen.push({ at: performance.now(), n: document.querySelectorAll('.office-video-clip').length });
        }).observe(document.querySelector('[data-talk-video]'), { subtree: true, attributes: true, attributeFilter: ['data-on'], childList: true });
      });
      await ask(p.page, 'What are you building at the moment?');
      check('the page asks for a video face, in the light it shows', p.asked.session[0]?.video?.light === 'day', JSON.stringify(p.asked.session[0]));
      await p.page.waitForFunction(() => document.querySelector('[data-stage]').hasAttribute('data-face-video'), null, { timeout: 10_000 }).catch(() => {});
      await p.page.waitForTimeout(400);
      const granted = await state(p.page);
      check('granted: the listening loop is on his head and shoulders (muted, inline, playing), the frame atlas out of sight', granted.stageVideo && granted.on && granted.idle?.src === '/avatar/idle-day.mp4' && granted.idle.muted && granted.idle.inline && !granted.idle.paused && Number(granted.atlas) < 0.05, JSON.stringify(granted));
      check('it sends the light with the question', p.asked.text[0]?.light === 'day', JSON.stringify(p.asked.text[0]));
      await p.page.waitForFunction(() => window.__seen.length >= 2, null, { timeout: 15_000 }).catch(() => {});
      const seen = await p.page.evaluate(() => window.__seen);
      check('each sentence with a clip is laid over the loop when its audio starts, one after the other', seen.length === 2 && seen[1].at - seen[0].at > 300, JSON.stringify(seen));
      check('both clips were fetched, once each', p.asked.clips.length === 2 && new Set(p.asked.clips).size === 2, JSON.stringify(p.asked.clips));
      if (args.shots) await p.page.screenshot({ path: path.join(OUT, 'speaking.png') });
      await p.page.waitForFunction(() => [...document.querySelectorAll('[data-talk-log] *')].some((e) => e.textContent.includes('could not be made')), null, { timeout: 15_000 }).catch(() => {});
      await p.page.waitForTimeout(1200);
      const after = await state(p.page);
      const log = await p.page.locator('[data-talk-log]').textContent();
      check('a sentence without a clip is shown as words alone, in its turn; no third clip was made or fetched', /First line, with a face\.\s*Second line, with a face\.\s*A line that could not be made\./.test(log) && p.asked.clips.length === 2 && (await p.page.evaluate(() => window.__seen.length)) === 2, log.slice(-120));
      check('when the clips have played they are gone, and he is listening again', after.clips.length === 0 && after.on && !after.idle.paused, JSON.stringify(after));

      await p.page.locator('[data-talk-end]').first().click();
      await p.page.waitForFunction(() => !document.querySelector('[data-stage]').hasAttribute('data-face-video'), null, { timeout: 5000 }).catch(() => {});
      await p.page.waitForTimeout(800);
      const ended = await state(p.page);
      check('the conversation ends: the video face goes, and the frame atlas is his face again', !ended.stageVideo && !ended.on && ended.idle === null && Number(ended.atlas) > 0.95, JSON.stringify(ended));
      check('nothing logged, no policy violations', p.errors.length === 0 && ended.csp.length === 0, [...p.errors, ...ended.csp].slice(0, 3).join(' | '));
    }
    await p.context.close();
  }

  // Not granted: as ever.
  const q = await open(browser, false);
  await q.page.goto(`${BASE}/`, { waitUntil: 'load' });
  await ask(q.page, 'What are you building at the moment?');
  await q.page.waitForFunction(() => [...document.querySelectorAll('[data-talk-log] *')].some((e) => e.textContent.includes('Second line')), null, { timeout: 15_000 }).catch(() => {});
  const plain = await state(q.page);
  // (Without a frame atlas his face is the photograph's: its square is empty, and stays in sight.)
  check(`not granted: ${atlas ? 'the frame atlas is his face' : 'his face is the photograph'}, no video is fetched, and the answer plays as ever`, !plain.stageVideo && !plain.on && plain.idle === null && q.asked.idle.length === 0 && q.asked.clips.length === 0 && Number(plain.atlas) > 0.95, JSON.stringify(plain));
  check('nothing logged, no policy violations (not granted)', q.errors.length === 0 && plain.csp.length === 0, [...q.errors, ...plain.csp].slice(0, 3).join(' | '));
  await q.context.close();
} finally {
  await browser.close();
  server.kill();
}
console.log(`\n${failed ? `${failed} check(s) failed` : 'all checks passed'}`);
process.exit(failed ? 1 : 0);
