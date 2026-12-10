/**
 * The video face (src/lib/talk/video.ts, mp3.ts, fal.ts) and its routes:
 * padding speech with silence, the clip store and the day's budget, making a
 * clip on fal, and video conversations end to end through /api/talk/session,
 * /api/talk/text, /api/talk/greeting and /api/talk/clip. fal and ElevenLabs
 * are fake fetches; Claude is the local mock.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import type { APIContext } from 'astro';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMockAnthropic } from '../mocks/anthropic-mock.mjs';
import { mp3Frames, padMp3, silentFrame } from '../../src/lib/talk/mp3';
import { createRuntime, setRuntime, type TalkRuntime } from '../../src/lib/talk/runtime';
import { ClipStore, clipId, getVideoConfig, questionKey, VideoFaces, type Synthesise } from '../../src/lib/talk/video';
import { GET as clipGet } from '../../src/pages/api/talk/clip/[id]';
import { POST as greetingPost } from '../../src/pages/api/talk/greeting';
import { POST as sessionPost } from '../../src/pages/api/talk/session';
import { POST as textPost } from '../../src/pages/api/talk/text';

const TONE = new Uint8Array(readFileSync(new URL('../fixtures/talk/tone.mp3', import.meta.url)));
const MP4 = new Uint8Array(Buffer.from('not really an mp4, but bytes all the same'));

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'video-test-'));
/** A folder with the two stills the server uploads. */
function stills(): string {
  const dir = tmp();
  for (const l of ['day', 'evening']) writeFileSync(path.join(dir, `still-${l}.jpg`), `jpeg ${l}`);
  return dir;
}

// ── mp3.ts ───────────────────────────────────────────────────────────────────

describe('padding speech with silence (mp3.ts)', () => {
  it('reads the frames of a real MP3, past its ID3 tag, and knows its Xing frame for what it is', () => {
    const frames = mp3Frames(TONE);
    expect(frames.length).toBeGreaterThan(15);
    expect(frames[0].offset).toBeGreaterThan(10); // after the tag
    expect(frames.filter((f) => f.info)).toHaveLength(1);
    expect(frames[0].info).toBe(true);
    expect(new Set(frames.map((f) => f.sampleRate))).toEqual(new Set([44100]));
  });

  it('a silent frame has the same shape as the speech, and no audio data', () => {
    const frame = silentFrame(mp3Frames(TONE)[1].header);
    expect(frame.length).toBe(208); // 64 kbps at 44.1 kHz, no padding
    expect([...frame.subarray(4)].every((b) => b === 0)).toBe(true);
    const again = mp3Frames(frame);
    expect(again).toHaveLength(1);
    expect(again[0].info).toBe(false);
  });

  it('puts whole frames of silence either side and leaves out the tag and the Xing frame', () => {
    const audio = mp3Frames(TONE).filter((f) => !f.info);
    const padded = padMp3(TONE, 0.35, 0.6);
    const frameS = 1152 / 44100;
    expect(padded.lead).toBeCloseTo(13 * frameS, 6);
    expect(padded.tail).toBeCloseTo(23 * frameS, 6);
    const frames = mp3Frames(padded.bytes);
    expect(frames).toHaveLength(13 + audio.length + 23);
    expect(frames.some((f) => f.info)).toBe(false);
    expect(padded.bytes[0]).toBe(0xff); // no ID3 tag
    expect(padded.seconds).toBeCloseTo(frames.length * frameS, 6);
    // The speech is there, byte for byte, after the lead.
    const first = audio[0];
    expect([...padded.bytes.subarray(13 * 208, 13 * 208 + first.length)]).toEqual([...TONE.subarray(first.offset, first.offset + first.length)]);
  });

  it('refuses what has no MP3 frames in it', () => {
    expect(() => padMp3(new TextEncoder().encode('mp3:not one'), 0.3, 0.3)).toThrow(/no audio frames/);
  });
});

// ── video.ts: addresses, the store, the budget ───────────────────────────────

describe('the clip store and its addresses', () => {
  const base = { light: 'day' as const, text: 'Hello there.', voice: 'v1', tts: 'eleven_multilingual_v2', model: 'veed/fabric-1.0', resolution: '480p', lead: 0.35, tail: 0.6 };

  it('same words, light, voice and model: same clip; spacing does not matter, anything else does', () => {
    const id = clipId(base);
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(clipId({ ...base, text: '  Hello   there. ' })).toBe(id);
    for (const other of [{ text: 'Hello there!' }, { light: 'evening' as const }, { voice: 'v2' }, { tts: 'eleven_flash_v2_5' }, { model: 'veed/fabric-1.0/fast' }, { resolution: '720p' }, { lead: 0.4 }]) {
      expect(clipId({ ...base, ...other })).not.toBe(id);
    }
  });

  it('a question is the same question whatever its case, spaces and closing punctuation', () => {
    expect(questionKey('What are you building at the moment?')).toBe(questionKey('  what are you BUILDING at the moment '));
    expect(questionKey("I'm working on something. Can I tell you about it?")).toBe("i'm working on something can i tell you about it");
  });

  it('keeps clips, the day spend and kept answers on disk, for the next process', async () => {
    const dir = tmp();
    const store = new ClipStore(dir);
    const meta = { id: 'A'.repeat(22), light: 'day' as const, text: 'Hi.', audio: 'AAAA', alignment: { chars: ['H'], starts: [0.35], ends: [0.4] }, lead: 0.35, seconds: 1.2, model: 'm', resolution: '480p', cost: 0.096, renderMs: 9000, createdAt: 1 };
    await store.put(meta, MP4);
    const day = Date.UTC(2026, 10, 14, 12);
    store.spend(0.5, day);
    store.spend(0.25, day);
    store.keepAnswer('What are you building?', ['One.', 'Two.']);
    const again = new ClipStore(dir);
    expect(await again.get(meta.id)).toEqual(meta);
    expect(readFileSync(again.clipPath(meta.id))).toEqual(Buffer.from(MP4));
    expect(again.spent(day)).toBe(0.75);
    expect(again.spent(day + 24 * 3600 * 1000)).toBe(0); // a new day
    expect(again.answer('what are you building')).toEqual(['One.', 'Two.']);
    expect(await again.get('B'.repeat(22))).toBeUndefined();
  });
});

describe('who gets a video face (grant)', () => {
  const config = (env: Record<string, string> = {}) => getVideoConfig({ AVATAR_VIDEO: 'on', FAL_KEY: 'k', AVATAR_DIR: tmp(), AVATAR_STILLS_DIR: stills(), ...env });

  it('nobody, unless it is switched on, has a key and has its stills', () => {
    expect(new VideoFaces(getVideoConfig({}), 'v').grant({})).toEqual({ ok: false, reason: 'off' });
    expect(new VideoFaces(config({ FAL_KEY: '' }), 'v').grant({})).toEqual({ ok: false, reason: 'not_configured' });
    expect(new VideoFaces(config({ AVATAR_STILLS_DIR: tmp() }), 'v').grant({})).toEqual({ ok: false, reason: 'not_configured' });
    expect(new VideoFaces(config(), 'v').grant({})).toEqual({ ok: true });
  });

  it("a conversation's share of the day is put aside when it starts; when the day can't hold another, the next is refused", () => {
    // $5 a day, three made answers at $1 each per window: one window fits, a second doesn't.
    const faces = new VideoFaces(config({ AVATAR_DAILY_BUDGET_USD: '5', AVATAR_LIVE_ANSWERS: '3', AVATAR_ANSWER_ESTIMATE_USD: '1' }), 'v');
    const a = {};
    const b = {};
    expect(faces.grant(a)).toEqual({ ok: true });
    expect(faces.grant(a)).toEqual({ ok: true }); // the same window again keeps its share
    expect(faces.grant(b)).toEqual({ ok: false, reason: 'budget' });
    faces.release(a);
    expect(faces.grant(b)).toEqual({ ok: true });
  });

  it('a conversation quiet for twenty minutes gives its share back', () => {
    let now = Date.UTC(2026, 10, 14, 12);
    const faces = new VideoFaces(config({ AVATAR_DAILY_BUDGET_USD: '5', AVATAR_LIVE_ANSWERS: '3', AVATAR_ANSWER_ESTIMATE_USD: '1' }), 'v', { now: () => now });
    expect(faces.grant({})).toEqual({ ok: true });
    expect(faces.grant({})).toEqual({ ok: false, reason: 'budget' });
    now += 21 * 60 * 1000;
    expect(faces.grant({})).toEqual({ ok: true });
  });

  it('a window that has had answers made needs less put aside', () => {
    const faces = new VideoFaces(config({ AVATAR_DAILY_BUDGET_USD: '5', AVATAR_LIVE_ANSWERS: '3', AVATAR_ANSWER_ESTIMATE_USD: '1' }), 'v');
    expect(faces.grant({})).toEqual({ ok: true }); // $3 put aside
    expect(faces.grant({ madeAnswers: 2 })).toEqual({ ok: true }); // $1 more
    expect(faces.grant({ madeAnswers: 1 })).toEqual({ ok: false, reason: 'budget' }); // $2 doesn't fit
  });

  it('what was spent today counts against it', () => {
    const faces = new VideoFaces(config({ AVATAR_DAILY_BUDGET_USD: '2', AVATAR_LIVE_ANSWERS: '1', AVATAR_ANSWER_ESTIMATE_USD: '1' }), 'v');
    faces.store.spend(1.5);
    expect(faces.grant({})).toEqual({ ok: false, reason: 'budget' });
  });
});

// ── Making a clip on fal ─────────────────────────────────────────────────────

/** A fake fal: uploads, one job per request (done after `polls` checks), a video to download. */
function fakeFal(opts: { fail?: number; polls?: number } = {}) {
  const log = { uploads: [] as string[], jobs: [] as Record<string, unknown>[], downloads: 0, puts: 0 };
  let fails = opts.fail ?? 0;
  const statuses = new Map<string, number>();
  const handle = async (u: string, init: RequestInit = {}): Promise<Response | undefined> => {
    if (u.startsWith('https://rest.alpha.fal.ai/storage/upload/initiate')) {
      const { file_name } = JSON.parse(String(init.body)) as { file_name: string };
      log.uploads.push(file_name);
      return Response.json({ upload_url: `https://upload.fal.test/${file_name}`, file_url: `https://cdn.fal.test/${file_name}` });
    }
    if (u.startsWith('https://upload.fal.test/')) {
      log.puts++;
      return new Response(null, { status: 200 });
    }
    if (u === 'https://queue.fal.run/veed/fabric-1.0') {
      expect(new Headers(init.headers).get('authorization')).toBe('Key fal-test-key');
      const input = JSON.parse(String(init.body)) as Record<string, unknown>;
      log.jobs.push(input);
      const id = `job${log.jobs.length}`;
      if (fails > 0) {
        fails--;
        return Response.json({ detail: 'busy' }, { status: 503 });
      }
      return Response.json({ status_url: `https://queue.fal.run/status/${id}`, response_url: `https://queue.fal.run/result/${id}` });
    }
    if (u.startsWith('https://queue.fal.run/status/')) {
      const n = (statuses.get(u) ?? 0) + 1;
      statuses.set(u, n);
      return Response.json({ status: n <= (opts.polls ?? 1) ? 'IN_PROGRESS' : 'COMPLETED' });
    }
    if (u.startsWith('https://queue.fal.run/result/')) return Response.json({ video: { url: 'https://cdn.fal.test/out.mp4' } });
    if (u === 'https://cdn.fal.test/out.mp4') {
      log.downloads++;
      return new Response(MP4 as Uint8Array<ArrayBuffer>, { headers: { 'content-type': 'video/mp4' } });
    }
    return undefined;
  };
  return { log, handle };
}

const tts: Synthesise = async (text) => {
  const chars = [...text];
  return { audio: Buffer.from(TONE).toString('base64'), alignment: { chars, starts: chars.map((_, i) => i * 0.02), ends: chars.map((_, i) => i * 0.02 + 0.02) } };
};

describe('making a clip (VideoFaces.sentence)', () => {
  const setup = (fal: ReturnType<typeof fakeFal>, env: Record<string, string> = {}) => {
    const logs: Record<string, unknown>[] = [];
    const config = getVideoConfig({ AVATAR_VIDEO: 'on', FAL_KEY: 'fal-test-key', AVATAR_DIR: tmp(), AVATAR_STILLS_DIR: stills(), ...env });
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => (await fal.handle(String(url), init)) ?? new Response('unexpected', { status: 599 })) as typeof fetch;
    const faces = new VideoFaces(config, 'voice_1', { fetchImpl, log: (e) => logs.push(e) });
    return { faces, logs, config };
  };

  it('pads the speech, uploads it and the still, runs the model, keeps the clip, and counts what it cost', async () => {
    const fal = fakeFal({ polls: 2 });
    const { faces, logs } = setup(fal);
    const owner = {};
    faces.grant(owner);
    const s = await faces.sentence('day', 'Hello from the desk.', '', tts, owner);
    expect(s.clip).toMatch(/^\/api\/talk\/clip\/[A-Za-z0-9_-]{22}$/);
    expect(s.cached).toBe(false);
    expect(fal.log.uploads.sort()).toEqual([`${s.clip!.split('/').pop()}.mp3`, 'still-day.jpg'].sort());
    expect(fal.log.jobs).toEqual([{ image_url: 'https://cdn.fal.test/still-day.jpg', audio_url: expect.stringMatching(/\.mp3$/), resolution: '480p' }]);
    // What the visitor hears is the padded speech the clip was made from; the timings moved by the lead.
    const padded = padMp3(TONE, 0.35, 0.6);
    expect(Buffer.from(s.audio, 'base64')).toEqual(Buffer.from(padded.bytes));
    expect(s.alignment.starts[0]).toBeCloseTo(padded.lead, 6);
    const meta = (await faces.store.get(s.clip!.split('/').pop()!))!;
    expect(meta).toMatchObject({ light: 'day', text: 'Hello from the desk.', seconds: padded.seconds, cost: Math.round(padded.seconds * 0.08 * 10_000) / 10_000 });
    expect(faces.store.spent()).toBe(meta.cost);
    expect(logs.find((e) => e.event === 'clip')).toMatchObject({ light: 'day', cost: meta.cost, bytes: MP4.length });
  });

  it('a sentence said before is taken from the store: no TTS, no fal, at once', async () => {
    const fal = fakeFal();
    const { faces } = setup(fal);
    const first = await faces.sentence('day', 'Same again.', '', tts, undefined);
    const synth = vi.fn(tts);
    const second = await faces.sentence('day', 'Same   again.', 'something before', synth, undefined);
    expect(second).toEqual({ ...first, text: 'Same   again.', cached: true });
    expect(synth).not.toHaveBeenCalled();
    expect(fal.log.jobs).toHaveLength(1);
    // In the other light it is another clip.
    await faces.sentence('evening', 'Same again.', '', tts, undefined);
    expect(fal.log.jobs).toHaveLength(2);
    expect(fal.log.uploads.filter((u) => u.startsWith('still-'))).toEqual(['still-day.jpg', 'still-evening.jpg']); // each still once
  });

  it('two visitors asking for the same sentence at once share one clip', async () => {
    const fal = fakeFal({ polls: 3 });
    const { faces } = setup(fal);
    const [a, b] = await Promise.all([faces.sentence('day', 'Together.', '', tts, undefined), faces.sentence('day', 'Together.', '', tts, undefined)]);
    expect(a.clip).toBe(b.clip);
    expect(fal.log.jobs).toHaveLength(1);
  });

  it('tries once more when fal fails; if it fails again, the sentence comes back without a clip, and nothing is kept or spent', async () => {
    const once = fakeFal({ fail: 1 });
    const { faces } = setup(once);
    expect((await faces.sentence('day', 'Second time lucky.', '', tts, undefined)).clip).not.toBeNull();
    expect(once.log.jobs).toHaveLength(2);

    const twice = fakeFal({ fail: 2 });
    const broken = setup(twice);
    const s = await broken.faces.sentence('day', 'Never made.', '', tts, undefined);
    expect(s.clip).toBeNull();
    expect(Buffer.from(s.audio, 'base64').length).toBeGreaterThan(TONE.length); // the words and speech are still there
    expect(broken.faces.store.spent()).toBe(0);
    expect(broken.logs.find((e) => e.event === 'error')).toMatchObject({ where: 'video' });
  });

  it('what a window spends comes out of what was put aside for it', async () => {
    const fal = fakeFal();
    const { faces } = setup(fal, { AVATAR_DAILY_BUDGET_USD: '1.2', AVATAR_LIVE_ANSWERS: '1', AVATAR_ANSWER_ESTIMATE_USD: '1' });
    const a = {};
    expect(faces.grant(a)).toEqual({ ok: true });
    await faces.sentence('day', 'Spend a little.', '', tts, a);
    faces.release(a);
    // $1.2 a day, about $0.13 spent: room for another window's $1.
    expect(faces.grant({})).toEqual({ ok: true });
  });
});

// ── The routes, with a video face ────────────────────────────────────────────

const ORIGIN = 'https://sarwech.com';
let mock: Awaited<ReturnType<typeof startMockAnthropic>>;
let rt: TalkRuntime;
let fal: ReturnType<typeof fakeFal>;
let ttsCalls: string[];
let ttsModels: string[];
const realFetch = globalThis.fetch;

const ENV = (dir: string, more: Record<string, string> = {}) => ({
  ANTHROPIC_API_KEY: 'test',
  ELEVENLABS_API_KEY: 'xi-test',
  ELEVENLABS_VOICE_ID: 'voice_1',
  SESSION_SECRET: 'test-session-secret-0123456789abcdef',
  // Video conversations are live ones (the site ships with answers made ahead of time instead).
  TALK_LIVE: 'on',
  AVATAR_VIDEO: 'on',
  FAL_KEY: 'fal-test-key',
  AVATAR_DIR: dir,
  AVATAR_STILLS_DIR: stills(),
  AVATAR_DAILY_BUDGET_USD: '100',
  ...more,
});

const ctx = (request: Request, params: Record<string, string> = {}) => ({ request, params, cookies: { get: () => undefined, set: () => {} }, clientAddress: '203.0.113.9' }) as unknown as APIContext;
const post = (handler: typeof textPost, p: string, body: unknown) =>
  handler(ctx(new Request(`https://sarwech.com${p}`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) })));
const lines = async (res: Response) => {
  expect(res.status).toBe(200);
  return (await res.text())
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, any>);
};

describe('video conversations, through the routes', () => {
  beforeAll(async () => {
    mock = await startMockAnthropic();
  });
  afterAll(() => mock.close());

  beforeEach(() => {
    mock.requests.length = 0;
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    rt = createRuntime(ENV(dir));
    rt.client = new Anthropic({ apiKey: 'test', baseURL: mock.url, maxRetries: 0 });
    setRuntime(rt);
    fal = fakeFal();
    ttsCalls = [];
    ttsModels = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request, init: RequestInit = {}) => {
      const u = String(url);
      if (u.startsWith('https://api.elevenlabs.io/v1/text-to-speech/')) {
        const { text, model_id } = JSON.parse(String(init.body)) as { text: string; model_id: string };
        ttsCalls.push(text);
        ttsModels.push(model_id);
        const chars = [...text];
        return Response.json({
          audio_base64: Buffer.from(TONE).toString('base64'),
          normalized_alignment: { characters: chars, character_start_times_seconds: chars.map((_, i) => i * 0.05), character_end_times_seconds: chars.map((_, i) => i * 0.05 + 0.05) },
        });
      }
      return (await fal.handle(u, init)) ?? realFetch(url, init);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    setRuntime();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const start = async (body: unknown) => {
    const res = await post(sessionPost, '/api/talk/session/', body);
    expect(res.status).toBe(200);
    return (await res.json()) as { sessionId: string; video?: { idle: { day: string; evening: string } } };
  };

  it('a page that asks for one gets a video face, with the listening loops; a page that does not, does not', async () => {
    const plain = await start({ mode: 'text' });
    expect(plain.video).toBeUndefined();
    expect(rt.textSessions.get(plain.sessionId)!.video).toBeUndefined();
    const withFace = await start({ mode: 'text', video: { light: 'evening' } });
    expect(withFace.video).toEqual({ idle: { day: '/avatar/idle-day.mp4', evening: '/avatar/idle-evening.mp4' } });
    expect(rt.textSessions.get(withFace.sessionId)!.video).toEqual({ light: 'evening' });
  });

  it('switched off, or out of budget, the conversation is the frame atlas from start to end', async () => {
    setRuntime((rt = createRuntime(ENV(tmp(), { AVATAR_VIDEO: 'off' }))));
    expect((await start({ mode: 'text', video: { light: 'day' } })).video).toBeUndefined();
    setRuntime((rt = createRuntime(ENV(tmp(), { AVATAR_DAILY_BUDGET_USD: '0.5' }))));
    expect((await start({ mode: 'text', video: { light: 'day' } })).video).toBeUndefined();
  });

  it('every sentence of an answer comes with its clip, made at once, in the light the page shows now; the clips are served', async () => {
    const { sessionId } = await start({ mode: 'text', video: { light: 'day' } });
    const out = await lines(await post(textPost, '/api/talk/text/', { sessionId, message: 'What do you do?', light: 'evening' }));
    const sentences = out.filter((l) => l.type === 'sentence');
    expect(sentences.length).toBeGreaterThan(1);
    for (const s of sentences) expect(s.clip).toMatch(/^\/api\/talk\/clip\//);
    expect(fal.log.jobs.length).toBe(sentences.length);
    expect(fal.log.uploads).toContain('still-evening.jpg');
    // The clips' speech is made with the most faithful model, not the talk's fast one: it is made once and kept.
    expect(new Set(ttsModels)).toEqual(new Set(['eleven_multilingual_v2']));
    expect(out.at(-1)).toMatchObject({ type: 'done' });
    expect(rt.textSessions.get(sessionId)!.window.madeAnswers).toBe(1);
    // A video answer is kept short.
    expect(sentences.map((s) => s.text).join(' ').length).toBeLessThanOrEqual(rt.video.config.maxAnswerChars + 1);

    const id = sentences[0].clip.split('/').pop();
    const res = await clipGet(ctx(new Request(`https://sarwech.com/api/talk/clip/${id}`), { id }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(MP4);
    const part = await clipGet(ctx(new Request(`https://sarwech.com/api/talk/clip/${id}`, { headers: { range: 'bytes=4-9' } }), { id }));
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 4-9/${MP4.length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(MP4.subarray(4, 10));
    for (const bad of ['../../etc/passwd', 'A'.repeat(22)]) expect((await clipGet(ctx(new Request('https://sarwech.com/api/talk/clip/x'), { id: bad }))).status).toBe(404);
  });

  it("a suggested question keeps its first answer: the next visitor hears it at once, without Claude, TTS or fal, and it isn't a made answer", async () => {
    const q = rt.suggestions[0];
    expect(q).toBeTruthy();
    const first = await start({ mode: 'text', video: { light: 'day' } });
    const a = (await lines(await post(textPost, '/api/talk/text/', { sessionId: first.sessionId, message: q }))).filter((l) => l.type === 'sentence');
    const asked = mock.requests.filter((r) => r.kind === 'answer').length;
    const jobs = fal.log.jobs.length;
    const spoken = ttsCalls.length;

    rt.textSessions.create(Date.now() + 60_000, {}); // someone else
    const later = await start({ mode: 'text', video: { light: 'day' } });
    const b = (await lines(await post(textPost, '/api/talk/text/', { sessionId: later.sessionId, message: q.toUpperCase() }))).filter((l) => l.type === 'sentence');
    expect(b).toEqual(a);
    expect(mock.requests.filter((r) => r.kind === 'answer').length).toBe(asked);
    expect(fal.log.jobs.length).toBe(jobs);
    expect(ttsCalls.length).toBe(spoken);
    expect(rt.textSessions.get(later.sessionId)!.window.madeAnswers ?? 0).toBe(0);
    expect(rt.textSessions.get(later.sessionId)!.window.history.at(-1)).toEqual({ role: 'assistant', text: a.map((l) => l.text).join(' ') });
  });

  it('a kept answer asked in the other light is the same words, with the clips that light needs made then', async () => {
    const q = rt.suggestions[0];
    const day = await start({ mode: 'text', video: { light: 'day' } });
    const a = (await lines(await post(textPost, '/api/talk/text/', { sessionId: day.sessionId, message: q }))).filter((l) => l.type === 'sentence');
    const asked = mock.requests.filter((r) => r.kind === 'answer').length;
    rt.textSessions.create(Date.now() + 60_000, {});
    const evening = await start({ mode: 'text', video: { light: 'evening' } });
    const b = (await lines(await post(textPost, '/api/talk/text/', { sessionId: evening.sessionId, message: q }))).filter((l) => l.type === 'sentence');
    expect(b.map((l) => l.text)).toEqual(a.map((l) => l.text));
    expect(b.map((l) => l.clip)).not.toEqual(a.map((l) => l.clip));
    expect(mock.requests.filter((r) => r.kind === 'answer').length).toBe(asked); // Claude wasn't asked again
    expect(rt.video.store.answer(q)).toEqual(a.map((l) => l.text)); // and the kept answer is unchanged
    expect(rt.textSessions.get(evening.sessionId)!.window.madeAnswers).toBe(1);
  });

  it('a window may have so many answers made; then the page shows its closing card', async () => {
    setRuntime((rt = createRuntime(ENV(tmp(), { AVATAR_LIVE_ANSWERS: '1' }))));
    rt.client = new Anthropic({ apiKey: 'test', baseURL: mock.url, maxRetries: 0 });
    const { sessionId } = await start({ mode: 'text', video: { light: 'day' } });
    await lines(await post(textPost, '/api/talk/text/', { sessionId, message: 'What do you do?' }));
    const next = await lines(await post(textPost, '/api/talk/text/', { sessionId, message: 'And what else?' }));
    expect(next).toEqual([{ type: 'error', code: 'turns' }]);
  });

  it('a sentence whose clip could not be made is sent without one (the page shows the words alone)', async () => {
    const { sessionId } = await start({ mode: 'text', video: { light: 'day' } });
    fal = fakeFal({ fail: 100 });
    const out = (await lines(await post(textPost, '/api/talk/text/', { sessionId, message: 'What do you do?' }))).filter((l) => l.type === 'sentence');
    expect(out.length).toBeGreaterThan(0);
    for (const s of out) expect(s.clip).toBeNull();
  });

  it('the spoken greeting of a video conversation comes with its clips, made once', async () => {
    const one = await start({ mode: 'voice', video: { light: 'day' } });
    const a = (await lines(await post(greetingPost, '/api/talk/greeting/', { sessionId: one.sessionId }))).filter((l) => l.type === 'sentence');
    expect(a).toHaveLength(2);
    for (const s of a) expect(s.clip).toMatch(/^\/api\/talk\/clip\//);
    const jobs = fal.log.jobs.length;
    rt.textSessions.create(Date.now() + 60_000, {});
    const two = await start({ mode: 'voice', video: { light: 'day' } });
    const b = (await lines(await post(greetingPost, '/api/talk/greeting/', { sessionId: two.sessionId }))).filter((l) => l.type === 'sentence');
    expect(b).toEqual(a);
    expect(fal.log.jobs.length).toBe(jobs);
  });
});
