/**
 * Browser check of voice mode: real Chromium with a fake microphone that
 * plays a recorded question, against the production server (server.mjs, so
 * the real CSP) and the mock Claude.
 *
 *   npm run build
 *   node test/e2e/voice.e2e.mjs                 # ElevenLabs mocked in the page: free, no network
 *   node test/e2e/voice.e2e.mjs --real          # real ElevenLabs speech-to-text and TTS
 *
 *   --dir <path>    where server.mjs and dist/ are (default: the project; the
 *                   integration tests' build is node_modules/.cache/talk-integration)
 *   --port <n>      default 4611
 *   --only <list>   talk,barge,silent,denied
 *   --out <path>    screenshots, the fake-microphone files and report.json (default test-results/voice-e2e)
 *
 * --real needs ELEVENLABS_API_KEY (and the proxy variables, where there is a
 * proxy); ELEVENLABS_VOICE_ID picks the voice (default: a stock one). One run
 * costs three transcriptions of about 2 s each and about 1,000 characters of speech.
 *
 * The scenarios:
 *   talk    the greeting plays, a spoken question is transcribed and answered
 *           out loud, the status goes Connecting… → Speaking → Listening →
 *           Hearing you → Thinking… → Speaking → Listening, the microphone is
 *           released on End
 *   barge   a second question spoken over the answer stops it and is answered
 *   silent  a silent microphone never interrupts; a typed question still works
 *   denied  no microphone: a short line, and typing in the prompt box works
 *
 * Exits non-zero if any check fails.
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startMockAnthropic } from '../mocks/anthropic-mock.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const { values: args } = parseArgs({
  options: {
    real: { type: 'boolean', default: false },
    dir: { type: 'string', default: ROOT },
    port: { type: 'string', default: '4611' },
    only: { type: 'string' },
    out: { type: 'string', default: 'test-results/voice-e2e' },
  },
});
const REAL = args.real;
const PORT = Number(args.port);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = path.resolve(args.out);
const want = (name) => !args.only || args.only.split(',').includes(name);

const QUESTION = 'What are you working on right now?';
const GREETING = ["Hey, I'm an AI version of Sarwech.", "Ask me what I'm building, or tell me what you're working on."];
const FIXTURE = await readFile(new URL('../fixtures/talk/text-answer.ndjson', import.meta.url), 'utf8');
const sentencesOf = (ndjson) =>
  ndjson
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((l) => l.type === 'sentence');
/** The mock Claude's answer, as the server splits it. */
const ANSWER_START = REAL ? 'Right now I do growth engineering at VEED' : sentencesOf(FIXTURE)[0].text;
const plain = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
}

// ── Fake-microphone files ────────────────────────────────────────────────────

const RATE = 16_000;
/**
 * The fixture is the question, spoken (16-bit mono PCM at 16 kHz), with a little silence around it,
 * however much: the samples of its data chunk (whatever chunks come before it), from the first 20 ms
 * that are clearly heard to the last.
 */
const fixture = await readFile(new URL('../fixtures/talk/question.wav', import.meta.url));
const spoken = (() => {
  let at = 12;
  while (at + 8 <= fixture.length && fixture.toString('ascii', at, at + 4) !== 'data') at += 8 + fixture.readUInt32LE(at + 4) + (fixture.readUInt32LE(at + 4) & 1);
  const pcm = fixture.subarray(at + 8, Math.min(fixture.length, at + 8 + fixture.readUInt32LE(at + 4)));
  const frame = (RATE / 50) * 2;
  const heard = [];
  for (let i = 0; i + frame <= pcm.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j += 2) sum += (pcm.readInt16LE(j) / 32768) ** 2;
    if (Math.sqrt(sum / (frame / 2)) > 0.01) heard.push(i);
  }
  return pcm.subarray(heard[0], heard.at(-1) + frame);
})();
const SPOKEN_S = spoken.length / 2 / RATE;
const silence = (seconds) => Buffer.alloc(Math.round(seconds * RATE) * 2);

async function micFile(name, parts) {
  const data = Buffer.concat(parts);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  const file = path.join(OUT, `${name}.wav`);
  await writeFile(file, Buffer.concat([head, data]));
  return file;
}

// ── Server ───────────────────────────────────────────────────────────────────

async function startServer(mock) {
  // Variables that must not leak in from the shell; ElevenLabs goes nowhere unless --real.
  const scrub = /^(ANTHROPIC_|CLAUDE_|ELEVENLABS_|CUSTOM_LLM_|SESSION_SECRET|SITE_ORIGINS|TALK_|TRUST_PROXY|PORT$|HOST$)/;
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !scrub.test(k)));
  const dead = { HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' };
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: path.resolve(args.dir),
    env: {
      ...base,
      NODE_ENV: 'production',
      // The site itself, whatever teaser.json says: these checks are of what is behind the curtain.
      TEASER: 'off',
      PORT: String(PORT),
      HOST: '127.0.0.1',
      ANTHROPIC_BASE_URL: mock.url,
      ANTHROPIC_API_KEY: 'test',
      ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY || 'placeholder',
      ELEVENLABS_VOICE_ID: process.env.ELEVENLABS_VOICE_ID || 'CwhRBWXzGAHq8TQ4Fs17',
      SESSION_SECRET: 'voice-e2e-session-secret-0123456789abcdef',
      SITE_ORIGINS: BASE,
      TALK_MAX_WINDOWS_PER_IP: '100',
      // Voice mode is live answers: on here (the site ships with them off).
      TALK_LIVE: 'on',
      NODE_USE_ENV_PROXY: '1',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      ...(REAL ? {} : dead),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  const collect = (chunk) => logs.push(...chunk.toString('utf8').split('\n').filter(Boolean));
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited:\n${logs.join('\n')}\n(did you run \`npm run build\`?)`);
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() - started > 15_000) throw new Error(`server didn't start:\n${logs.join('\n')}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const events = () =>
    logs.flatMap((l) => {
      try {
        const e = JSON.parse(l);
        return e?.scope === 'talk' ? [e] : [];
      } catch {
        return [];
      }
    });
  return { logs, events, stop: () => new Promise((r) => (child.once('exit', r), child.kill('SIGTERM'))) };
}

// ── The page ─────────────────────────────────────────────────────────────────

/** Runs in the page before anything else: records what the stage shows and what the audio does. */
function instrument() {
  const t = (window.__t = { marks: [], starts: 0, stops: 0, ended: 0, playedS: 0, streams: [], contexts: [], csp: [], constraints: null, worklets: [] });
  const mark = (kind, text = '') => t.marks.push({ kind, text, at: Math.round(performance.now()) });

  const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    t.constraints = constraints;
    const stream = await getUserMedia(constraints);
    t.streams.push(stream);
    mark('mic');
    return stream;
  };
  // Worklet module fetches don't show up as page requests.
  const addModule = AudioWorklet.prototype.addModule;
  AudioWorklet.prototype.addModule = function (url, ...a) {
    t.worklets.push(new URL(url, location.href).href);
    return addModule.call(this, url, ...a);
  };
  const Source = AudioBufferSourceNode.prototype;
  const start = Source.start;
  Source.start = function (...a) {
    t.starts++;
    t.playedS += this.buffer?.duration ?? 0;
    this.addEventListener('ended', () => t.ended++);
    return start.apply(this, a);
  };
  const stop = Source.stop;
  Source.stop = function (...a) {
    t.stops++;
    mark('stopped');
    return stop.apply(this, a);
  };
  const Context = window.AudioContext;
  window.AudioContext = class extends Context {
    constructor(...a) {
      super(...a);
      t.contexts.push(this);
    }
  };
  document.addEventListener('securitypolicyviolation', (e) => t.csp.push(`${e.violatedDirective} ${e.blockedURI}`));

  document.addEventListener('DOMContentLoaded', () => {
    const watch = (selector, kind) => {
      const el = document.querySelector(selector);
      let last = '';
      new MutationObserver(() => {
        const text = el.textContent.trim();
        // The same question asked twice is two captions.
        if (text !== last || kind === 'user') mark(kind, (last = text));
      }).observe(el, { childList: true, characterData: true, subtree: true });
    };
    watch('[data-talk-status]', 'status');
    watch('[data-talk-cap-user]', 'user');
    watch('[data-talk-cap-ai]', 'ai');
    watch('[data-talk-hint]', 'hint');
  });
}

const BROWSER_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k)));

/** A fresh browser whose microphone plays `mic` once (then silence). */
async function open(mic) {
  const browser = await chromium.launch({
    env: BROWSER_ENV,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      ...(mic ? [`--use-file-for-fake-audio-capture=${mic}%noloop`] : []),
      '--disable-3d-apis',
    ],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('request', (r) => requests.push(`${r.method()} ${r.url()}`));
  await page.addInitScript(instrument);

  if (!REAL) {
    const ndjson = (body) => ({ status: 200, contentType: 'application/x-ndjson; charset=utf-8', body });
    const greeting = sentencesOf(FIXTURE)
      .map((s, i) => JSON.stringify({ ...s, text: GREETING[i] }))
      .join('\n');
    await page.route('**/api/talk/greeting', (route) => route.fulfill(ndjson(`${greeting}\n{"type":"done"}\n`)));
    await page.route('**/api/talk/voice', (route) => route.fulfill(ndjson(`${JSON.stringify({ type: 'heard', text: QUESTION })}\n${FIXTURE}`)));
    await page.route('**/api/talk/text', (route) => route.fulfill(ndjson(FIXTURE)));
  }
  // The page as with talk.live: true (a field and the mic); the site ships with answers made ahead of time.
  await page.route((url) => url.href.startsWith(`${BASE}/`) && url.pathname === '/', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace(/(<section[^>]*?) data-curated(?:="")?/, '$1') });
  });
  await page.goto(`${BASE}/`, { waitUntil: 'load' });
  const state = () => page.evaluate(() => ({ ...window.__t, streams: undefined, contexts: undefined }));
  const marks = async (kind) => (await state()).marks.filter((m) => !kind || m.kind === kind);
  /** Waits until a mark of `kind` whose text matches has appeared after the first `skip` of them. */
  const until = (kind, pattern, { skip = 0, timeout = 30_000 } = {}) =>
    page.waitForFunction(
      ([k, source, n]) => window.__t.marks.filter((m) => m.kind === k && new RegExp(source, 'i').test(m.text)).length > n,
      [kind, pattern.source ?? pattern, skip],
      { timeout },
    );
  const close = () => browser.close();
  return { page, errors, requests, state, marks, until, close };
}

const statusTrail = (marks) => marks.filter((m) => m.kind === 'status' && m.text).map((m) => m.text);
const micState = (page) =>
  page.evaluate(() => ({
    tracks: window.__t.streams.flatMap((s) => s.getTracks().map((tr) => tr.readyState)),
    contexts: window.__t.contexts.map((c) => c.state),
  }));

function commonChecks(tag, s, { errors, requests }) {
  check(`${tag}: no page errors, no CSP violations`, errors.length === 0 && s.csp.length === 0, [...errors, ...s.csp].join(' | '));
  const outside = requests.filter((r) => !r.includes(BASE) && !/^GET (data|blob):/.test(r));
  check(`${tag}: the browser talks to this server only`, outside.length === 0, outside.join(' | '));
}

// ── Scenarios ────────────────────────────────────────────────────────────────

/** The greeting, one spoken question, its answer, End. */
async function talk(server) {
  const tag = 'talk';
  // Quiet while the greeting plays (about 5 s), then the question.
  const mic = await micFile(tag, [silence(8), spoken, silence(40)]);
  const p = await open(mic);
  const { page } = p;
  const uploadsBefore = server.events().filter((e) => e.event === 'stt').length;
  await page.getByRole('button', { name: 'Talk to me' }).click();

  await p.until('ai', /AI version of Sarwech/);
  await p.until('ai', /tell me what you're working on/);
  check(`${tag}: the greeting is spoken first, with the AI disclosure`, true, GREETING.join(' '));
  await p.until('status', /^Listening$/);
  const afterGreeting = await p.state();
  check(`${tag}: greeting audio played to the end`, afterGreeting.starts === 2 && afterGreeting.ended === 2 && afterGreeting.stops === 0 && afterGreeting.playedS > 3, `${afterGreeting.starts} clips, ${afterGreeting.playedS.toFixed(1)} s`);
  check(`${tag}: nothing was uploaded during the greeting`, !p.requests.some((r) => r.includes('/api/talk/voice')));
  await page.screenshot({ path: path.join(OUT, `${tag}-listening.png`) });

  await p.until('status', /^Hearing you$/);
  await page.screenshot({ path: path.join(OUT, `${tag}-hearing.png`) });
  await p.until('user', /./);
  const heard = (await p.marks('user')).at(-1);
  check(`${tag}: the question is transcribed and shown as the visitor's caption`, plain(heard.text) === plain(QUESTION), heard.text);
  await p.until('ai', new RegExp(ANSWER_START.slice(0, 30)));
  await page.screenshot({ path: path.join(OUT, `${tag}-speaking.png`) });
  await p.until('status', /^Listening$/, { skip: 1, timeout: 45_000 });

  const s = await p.state();
  const trail = statusTrail(s.marks);
  check(`${tag}: status sequence`, trail.join(' → ') === 'Connecting… → Speaking → Listening → Hearing you → Thinking… → Speaking → Listening', trail.join(' → '));
  const answerClips = s.starts - 2;
  check(`${tag}: the answer is spoken to the end`, answerClips >= 2 && s.ended === s.starts && s.stops === 0, `${answerClips} clips, ${(s.playedS - afterGreeting.playedS).toFixed(1)} s`);
  check(`${tag}: one upload`, p.requests.filter((r) => r.includes('/api/talk/voice')).length === 1);
  check(`${tag}: the microphone was asked for with echo cancellation`, s.constraints?.audio?.echoCancellation === true && s.constraints.audio.noiseSuppression === true && s.constraints.audio.autoGainControl === true, JSON.stringify(s.constraints));
  check(`${tag}: the worklet came from this origin`, s.worklets.length === 1 && s.worklets[0] === `${BASE}/talk/mic-worklet.js`, s.worklets.join());

  // Latency: from the moment the detector decides they've stopped (700 ms after the last word).
  const at = (kind, text) => s.marks.find((m) => m.kind === kind && (text instanceof RegExp ? text.test(m.text) : m.text === text))?.at;
  const thinking = at('status', 'Thinking…');
  const latency = {
    hearingToThinkingMs: thinking - at('status', 'Hearing you'),
    endOfSpeechToHeardMs: at('user', /./) - thinking + 700,
    endOfSpeechToFirstAudioMs: s.marks.find((m) => m.kind === 'status' && m.text === 'Speaking' && m.at > thinking).at - thinking + 700,
    uploadToHeardMs: at('user', /./) - thinking,
    uploadToFirstAudioMs: s.marks.find((m) => m.kind === 'status' && m.text === 'Speaking' && m.at > thinking).at - thinking,
  };
  console.log(`     latency ${JSON.stringify(latency)}`);
  const stt = server.events().filter((e) => e.event === 'stt').slice(uploadsBefore);
  if (REAL) {
    check(`${tag}: the upload is the utterance, not the silence around it`, stt.length === 1 && stt[0].seconds > SPOKEN_S && stt[0].seconds < SPOKEN_S + 1.2, `${stt[0]?.seconds} s for ${SPOKEN_S.toFixed(2)} s of speech; stt ${stt[0]?.ms} ms`);
    check(`${tag}: first audio within 3 s of the end of speech`, latency.endOfSpeechToFirstAudioMs < 3000, `${latency.endOfSpeechToFirstAudioMs} ms`);
  }

  const live = await micState(page);
  check(`${tag}: the microphone is live while talking`, live.tracks.length === 1 && live.tracks[0] === 'live', live.tracks.join());
  await page.getByRole('button', { name: 'End', exact: true }).click();
  await page.waitForSelector('[data-stage][data-phase="idle"]', { state: 'attached' });
  const after = await micState(page);
  check(`${tag}: End releases the microphone and closes audio`, after.tracks.every((x) => x === 'ended') && after.contexts.every((x) => x === 'closed'), `tracks ${after.tracks.join()}; contexts ${after.contexts.join()}`);
  commonChecks(tag, s, p);
  await p.close();
  return latency;
}

/** A second question, spoken over the answer to the first. */
async function barge(server) {
  const tag = 'barge';
  // The answer starts about 2 s after the first question ends and runs for several seconds.
  const mic = await micFile(tag, [silence(8), spoken, silence(REAL ? 4.5 : 3.2), spoken, silence(40)]);
  const p = await open(mic);
  const { page } = p;
  const turnsBefore = server.events().filter((e) => e.event === 'voice_done').length;
  await page.getByRole('button', { name: 'Talk to me' }).click();
  await p.until('status', /^Listening$/);
  await p.until('ai', new RegExp(ANSWER_START.slice(0, 30)));
  const before = await p.state();
  check(`${tag}: the first answer is playing`, before.stops === 0 && statusTrail(before.marks).at(-1) === 'Speaking', statusTrail(before.marks).join(' → '));

  await p.until('status', /^Hearing you$/, { skip: 1 });
  const cut = await p.state();
  const stopped = cut.marks.find((m) => m.kind === 'stopped');
  const hearing = cut.marks.filter((m) => m.kind === 'status' && m.text === 'Hearing you').at(-1);
  check(`${tag}: speaking over the answer stops it at once`, cut.stops > 0 && Math.abs(stopped.at - hearing.at) < 100, `${cut.stops} clip(s) stopped ${stopped.at - hearing.at} ms from "Hearing you"`);
  await page.screenshot({ path: path.join(OUT, `${tag}-interrupted.png`) });

  await p.until('user', /./, { skip: 1 });
  await p.until('status', /^Speaking$/, { skip: 2 });
  await p.until('status', /^Listening$/, { skip: 1, timeout: 45_000 });
  const s = await p.state();
  const trail = statusTrail(s.marks);
  check(
    `${tag}: what they said becomes the next question, and is answered`,
    trail.join(' → ') === 'Connecting… → Speaking → Listening → Hearing you → Thinking… → Speaking → Hearing you → Thinking… → Speaking → Listening',
    trail.join(' → '),
  );
  const users = s.marks.filter((m) => m.kind === 'user' && m.text);
  check(`${tag}: both questions were transcribed`, users.length >= 1 && users.every((u) => plain(u.text) === plain(QUESTION)), users.map((u) => u.text).join(' | '));
  check(`${tag}: two uploads`, p.requests.filter((r) => r.includes('/api/talk/voice')).length === 2);
  if (REAL) {
    // The mock Claude answers at once, so the first answer has usually been sent in full before it is talked over.
    const done = server.events().filter((e) => e.event === 'voice_done').slice(turnsBefore);
    check(`${tag}: the server answered both as turns of one conversation`, done.length === 2 && done[1].turn === 2, JSON.stringify(done.map((e) => ({ turn: e.turn, aborted: e.aborted, sentences: e.sentences }))));
  }
  commonChecks(tag, s, p);
  await p.close();
}

/** Nobody speaks: the AI is never interrupted, by silence or by itself, and typing works. */
async function silent() {
  const tag = 'silent';
  const mic = await micFile(tag, [silence(60)]);
  const p = await open(mic);
  const { page } = p;
  await page.getByRole('button', { name: 'Talk to me' }).click();
  await p.until('status', /^Listening$/);
  await page.locator('#talk-input').fill('What are you working on?');
  await page.locator('#talk-input').press('Enter');
  await p.until('ai', new RegExp(ANSWER_START.slice(0, 30)));
  await p.until('status', /^Listening$/, { skip: 1, timeout: 45_000 });
  await page.waitForTimeout(1500);
  const s = await p.state();
  const trail = statusTrail(s.marks);
  check(`${tag}: greeting and a typed answer play through`, trail.join(' → ') === 'Connecting… → Speaking → Listening → Thinking… → Speaking → Listening', trail.join(' → '));
  check(`${tag}: nothing interrupted the AI`, s.stops === 0 && s.ended === s.starts && s.starts >= 4, `${s.starts} clips, ${s.stops} stopped`);
  check(`${tag}: nothing was uploaded`, !p.requests.some((r) => r.includes('/api/talk/voice')));
  check(`${tag}: typed questions use the voice conversation`, p.requests.filter((r) => r.includes('/api/talk/session')).length === 1 && p.requests.some((r) => r.includes('/api/talk/text')));

  // Mute silences the output; the microphone stays on.
  await page.getByRole('button', { name: 'Mute' }).click();
  const muted = await micState(page);
  check(`${tag}: Mute leaves the microphone on`, muted.tracks[0] === 'live', muted.tracks.join());
  // Leaving the page releases it.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  const after = await micState(page);
  check(`${tag}: leaving the page releases the microphone`, after.tracks.every((x) => x === 'ended') && after.contexts.every((x) => x === 'closed'), `tracks ${after.tracks.join()}; contexts ${after.contexts.join()}`);
  commonChecks(tag, s, p);
  await p.close();
}

/** No microphone: a short line, the window isn't used, typing works. */
async function denied() {
  const tag = 'denied';
  const p = await open();
  const { page } = p;
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  await page.reload({ waitUntil: 'load' });
  await page.getByRole('button', { name: 'Talk to me' }).click();
  await p.until('hint', /microphone/);
  const hint = (await p.marks('hint')).at(-1).text;
  check(`${tag}: a friendly line`, hint === 'No microphone access. You can type instead.', hint);
  check(`${tag}: no talk window was used`, !p.requests.some((r) => r.includes('/api/talk/session')));
  await page.screenshot({ path: path.join(OUT, `${tag}.png`) });
  await page.locator('#talk-prompt').fill('What are you working on?');
  await page.locator('#talk-prompt').press('Enter');
  await page.waitForSelector('[data-stage][data-phase="live"][data-mode="text"]', { state: 'attached' });
  await p.until('ai', new RegExp(ANSWER_START.slice(0, 30)));
  check(`${tag}: typing in the prompt box still works`, true);
  const s = await p.state();
  check(`${tag}: no page errors`, p.errors.length === 0 && s.csp.length === 0, [...p.errors, ...s.csp].join(' | '));
  await p.close();
}

// ── Run ──────────────────────────────────────────────────────────────────────

await mkdir(OUT, { recursive: true });
const mock = await startMockAnthropic();
const server = await startServer(mock);
let latency;
try {
  console.log(`voice e2e against ${BASE} (${REAL ? 'real ElevenLabs' : 'ElevenLabs mocked in the page'}); question clip ${SPOKEN_S.toFixed(2)} s`);
  if (want('talk')) latency = await talk(server);
  if (want('barge')) await barge(server);
  if (want('silent')) await silent();
  if (want('denied')) await denied();
} catch (err) {
  check('run completed', false, String(err?.stack ?? err).slice(0, 600));
} finally {
  const events = server.events();
  await server.stop();
  await mock.close();
  await writeFile(path.join(OUT, 'report.json'), JSON.stringify({ real: REAL, results, latency, server: events.filter((e) => ['stt', 'greeting', 'voice_done', 'text_done', 'error'].includes(e.event)) }, null, 2));
  await writeFile(path.join(OUT, 'server.log'), server.logs.join('\n'));
}
console.log(`\n${results.length - failed}/${results.length} checks passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
