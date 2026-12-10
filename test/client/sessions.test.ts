import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWav } from '../../src/lib/talk/wav';
import type { TalkEvent } from '../../src/scripts/talk/events';
import type { Mic, MicOptions } from '../../src/scripts/talk/mic';
import { CuratedSession, ONLY_THESE, questionKey } from '../../src/scripts/talk/curated';
import { LAST_WORD_MS, TextSession } from '../../src/scripts/talk/text';
import { VoiceSession } from '../../src/scripts/talk/voice';
import { noise, speech } from './signals';

const FIXTURE = readFileSync(new URL('../fixtures/talk/text-answer.ndjson', import.meta.url), 'utf8');
const SESSION = { mode: 'text', deadline: Date.now() + 300_000, serverNow: Date.now(), sessionId: 's1' };

// ── Fakes ────────────────────────────────────────────────────────────────────

class FakeSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  startedAt: number | undefined;
  stopped = false;
  connect() {}
  start(t: number) {
    this.startedAt = t;
  }
  stop() {
    this.stopped = true;
  }
}

class FakeAudioContext {
  currentTime = 10;
  outputLatency = 0.02;
  state: AudioContextState = 'running';
  destination = {};
  sources: FakeSource[] = [];
  analyserValue = 0;
  gainNode = { connect() {}, gain: { value: 1, setValueAtTime: (v: number) => (this.gainNode.gain.value = v) } };
  createAnalyser() {
    return {
      fftSize: 2048,
      connect() {},
      getFloatTimeDomainData: (a: Float32Array) => a.fill(this.analyserValue),
    };
  }
  createGain() {
    return this.gainNode;
  }
  createBufferSource() {
    const s = new FakeSource();
    this.sources.push(s);
    return s;
  }
  async decodeAudioData(buf: ArrayBuffer) {
    // MP3 frames start with 0xFF 0xFB/F3/E3 or an ID3 tag; enough to tell it's audio.
    const b = new Uint8Array(buf);
    if (b.length < 100) throw new Error('not audio');
    return { duration: b.length / 8000 };
  }
  async resume() {
    this.state = 'running';
  }
  async close() {
    this.state = 'closed';
  }
}

function ndjsonResponse(text: string, chunk = 4096) {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (i >= bytes.length) return c.close();
        c.enqueue(bytes.slice(i, (i += chunk)));
      },
    }),
    { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
  );
}

function fakeFetch(textResponse: () => Response | Promise<Response>, session: object = SESSION) {
  const calls: { url: string; body: any; signal?: AbortSignal | null; headers?: Record<string, string> }[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ url: String(url), body, signal: init?.signal, headers: init?.headers as Record<string, string> | undefined });
    if (String(url) === '/api/talk/session') return Response.json(session);
    return textResponse();
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function record(s: { on(l: (e: TalkEvent) => void): () => void }) {
  const events: TalkEvent[] = [];
  s.on((e) => events.push(e));
  return events;
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

// ── Type mode ────────────────────────────────────────────────────────────────

describe('TextSession', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => vi.useRealTimers());

  async function started(textResponse: () => Response | Promise<Response> = () => ndjsonResponse(FIXTURE)) {
    const ctx = new FakeAudioContext();
    const { fn, calls } = fakeFetch(textResponse);
    const onWindow = vi.fn();
    const s = new TextSession({ fetch: fn, onWindow, audioContext: ctx as unknown as AudioContext });
    const events = record(s);
    await s.start();
    return { s, ctx, calls, events, onWindow };
  }

  it('starts: creates audio in the gesture, asks for a text window', async () => {
    const { calls, events, onWindow, s } = await started();
    expect(calls[0]).toMatchObject({ url: '/api/talk/session', body: { mode: 'text' } });
    expect(onWindow).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1' }));
    expect(s.window?.sessionId).toBe('s1');
    expect(events.map((e) => e.type === 'status' && e.status)).toEqual(['connecting', 'listening']);
  });

  it('schedules sentences back to back and emits each caption as it starts playing', async () => {
    const { s, ctx, calls, events } = await started();
    events.length = 0;
    const t0 = performance.now();
    s.sendText('What are you working on right now?');
    expect(events.slice(0, 2)).toEqual([
      { type: 'caption', who: 'user', text: 'What are you working on right now?' },
      { type: 'status', status: 'thinking' },
    ]);
    await flush();
    expect(calls[1]).toMatchObject({ url: '/api/talk/text', body: { sessionId: 's1', message: 'What are you working on right now?' } });

    const [a, b] = ctx.sources;
    expect(a.startedAt).toBeCloseTo(10.06, 5); // lead
    expect(b.startedAt).toBeCloseTo(a.startedAt! + a.buffer!.duration, 5); // back to back

    const aligns = events.filter((e) => e.type === 'alignment');
    expect(aligns).toHaveLength(2);
    if (aligns[0].type !== 'alignment' || aligns[1].type !== 'alignment') throw new Error();
    // atMs = now + time until the scheduled start + output latency, on the performance clock.
    expect(aligns[0].atMs).toBeCloseTo(t0 + 60 + 20, 3);
    expect(aligns[1].atMs).toBeCloseTo(t0 + (b.startedAt! - 10) * 1000 + 20, 3);
    expect(aligns[0].chars.join('').trim()).toBe('Right now I work on growth at VEED.');
    expect(aligns[0].startsMs.length).toBe(aligns[0].chars.length);
    expect(aligns[0].durationsMs.every((d) => d >= 0)).toBe(true);

    // Captions wait for playback.
    expect(events.some((e) => e.type === 'caption' && e.who === 'ai')).toBe(false);
    vi.advanceTimersByTime(60);
    expect(events.filter((e) => e.type === 'caption' && e.who === 'ai').map((e) => e.type === 'caption' && e.text)).toEqual([
      'Right now I work on growth at VEED.',
    ]);
    expect(events.at(-1)).toEqual({ type: 'status', status: 'speaking' });
    vi.advanceTimersByTime((b.startedAt! - a.startedAt!) * 1000);
    expect(events.filter((e) => e.type === 'caption' && e.who === 'ai')).toHaveLength(2);

    // Level comes from the analyser while the answer is heard (before the mute gain).
    ctx.analyserValue = 0.05;
    expect(s.getLevel()).toBeCloseTo(0.15, 5);
    s.setMuted(true);
    expect(ctx.gainNode.gain.value).toBe(0);
    expect(s.getLevel()).toBeCloseTo(0.15, 5);

    const count = events.length;
    a.onended!();
    expect(events.length).toBe(count); // still speaking: the second sentence is playing
    b.onended!();
    expect(events.at(-1)).toEqual({ type: 'status', status: 'listening' });
    expect(s.getLevel()).toBe(0);
  });

  it('a new question interrupts the answer that is playing', async () => {
    const { s, ctx, calls, events } = await started();
    s.sendText('First?');
    await flush();
    vi.advanceTimersByTime(100);
    const firstSignal = calls[1].signal!;
    events.length = 0;
    s.sendText('Second?');
    expect(firstSignal.aborted).toBe(true);
    expect(ctx.sources.slice(0, 2).every((x) => x.stopped)).toBe(true);
    expect(events[0]).toEqual({ type: 'interrupted' });
    await flush();
    expect(ctx.sources).toHaveLength(4);
    expect(ctx.sources[2].startedAt).toBeCloseTo(10.06, 5); // starts afresh, not after the stopped ones
  });

  it('server says the time is up → ended(time)', async () => {
    const { s, events } = await started(() => ndjsonResponse('{"type":"error","code":"expired"}\n'));
    s.sendText('Hi?');
    await flush();
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'time' });
  });

  it('the answer to the last prompt is heard to the end; a beat later the conversation closes: ended(spent)', async () => {
    // The server says with each answer how many prompts are left.
    const last = FIXTURE.replace('{"type":"done"}', '{"type":"done","left":0}');
    expect(last).not.toBe(FIXTURE);
    const { s, ctx, calls, events } = await started(() => ndjsonResponse(last));
    s.sendText('One last thing?');
    await flush();
    const [a, b] = ctx.sources;
    vi.advanceTimersByTime(5000);
    expect(events.filter((e) => e.type === 'caption' && e.who === 'ai')).toHaveLength(2);
    a.onended!();
    expect(events.some((e) => e.type === 'ended')).toBe(false);
    b.onended!();
    // Heard to the end. Not over yet, and not the visitor's turn either.
    expect(events.at(-1)).toEqual({ type: 'status', status: 'idle' });
    // Nothing more is asked in that beat: it would only be turned down.
    s.sendText('And another?');
    await flush();
    expect(calls.filter((c) => c.url === '/api/talk/text')).toHaveLength(1);
    expect(events.some((e) => e.type === 'caption' && e.who === 'user' && e.text === 'And another?')).toBe(false);
    vi.advanceTimersByTime(LAST_WORD_MS - 1);
    expect(events.some((e) => e.type === 'ended')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(events.slice(-2)).toEqual([
      { type: 'status', status: 'ended' },
      { type: 'ended', reason: 'spent' },
    ]);
    expect(ctx.state).toBe('closed');
  });

  it('with prompts left, the conversation carries on after an answer', async () => {
    const { s, ctx, events } = await started(() => ndjsonResponse(FIXTURE.replace('{"type":"done"}', '{"type":"done","left":3}')));
    s.sendText('What are you working on?');
    await flush();
    vi.advanceTimersByTime(5000);
    for (const source of ctx.sources) source.onended!();
    expect(events.at(-1)).toEqual({ type: 'status', status: 'listening' });
    vi.advanceTimersByTime(LAST_WORD_MS * 3);
    expect(events.some((e) => e.type === 'ended')).toBe(false);
  });

  it('ending it oneself during that last beat is just the end, once', async () => {
    const { s, ctx, events } = await started(() => ndjsonResponse(FIXTURE.replace('{"type":"done"}', '{"type":"done","left":0}')));
    s.sendText('One last thing?');
    await flush();
    vi.advanceTimersByTime(5000);
    for (const source of ctx.sources) source.onended!();
    await s.end();
    vi.advanceTimersByTime(LAST_WORD_MS * 2);
    expect(events.filter((e) => e.type === 'ended')).toEqual([{ type: 'ended', reason: 'user' }]);
  });

  it('a message the server turns down for want of prompts → ended(remote)', async () => {
    const { s, events } = await started(() => ndjsonResponse('{"type":"error","code":"turns"}\n'));
    s.sendText('One more?');
    await flush();
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'remote' });
  });

  it('410 → ended(time), 404 → ended(error)', async () => {
    let r = await started(() => new Response('{}', { status: 410 }));
    r.s.sendText('Hi?');
    await flush();
    expect(r.events.at(-1)).toEqual({ type: 'ended', reason: 'time' });
    r = await started(() => new Response('{}', { status: 404 }));
    r.s.sendText('Hi?');
    await flush();
    expect(r.events.at(-1)).toEqual({ type: 'ended', reason: 'error' });
  });

  it('a failed turn reports an error and goes back to listening', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { s, events } = await started(() => Promise.reject(new TypeError('offline')));
    s.sendText('Hi?');
    await flush();
    expect(events.slice(-2)).toEqual([
      { type: 'status', status: 'error', detail: 'network' },
      { type: 'status', status: 'listening' },
    ]);
  });

  it('an undecodable sentence still shows its caption', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const line = JSON.stringify({ type: 'sentence', text: 'Hello.', audio: btoa('x'), alignment: { chars: [], starts: [], ends: [] } });
    const { s, events } = await started(() => ndjsonResponse(`${line}\n{"type":"done"}\n`));
    s.sendText('Hi?');
    await flush();
    expect(events).toContainEqual({ type: 'caption', who: 'ai', text: 'Hello.' });
    expect(events.at(-1)).toEqual({ type: 'status', status: 'listening' });
  });

  it('end() stops playback, closes audio and emits ended(user) once', async () => {
    const { s, ctx, events } = await started();
    s.sendText('Hi?');
    await flush();
    await s.end();
    await s.end();
    expect(ctx.sources.every((x) => x.stopped)).toBe(true);
    expect(ctx.state).toBe('closed');
    expect(events.filter((e) => e.type === 'ended')).toEqual([{ type: 'ended', reason: 'user' }]);
    s.sendText('ignored');
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'user' });
  });

  it('a refused window rejects start() with the reason', async () => {
    const { fn } = fakeFetch(() => ndjsonResponse(''), {});
    const used = vi.fn(async () => Response.json({ reason: 'used', retryAt: 5 }, { status: 429 }));
    const s = new TextSession({ fetch: used as unknown as typeof fetch, audioContext: new FakeAudioContext() as unknown as AudioContext });
    await expect(s.start()).rejects.toMatchObject({ kind: 'used', retryAt: 5 });
    const s2 = new TextSession({ fetch: fn, audioContext: new FakeAudioContext() as unknown as AudioContext });
    await expect(s2.start()).rejects.toMatchObject({ kind: 'failed' }); // 200 without a sessionId
  });
});

// ── Answers made ahead of time ───────────────────────────────────────────────

describe('CuratedSession', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => vi.useRealTimers());

  const ANSWERS = { 'What are you building at the moment?': '/talk/answers/what-are-you-building-at-the-moment.ndjson?v=abc' };

  async function started(answer: () => Response | Promise<Response> = () => ndjsonResponse(FIXTURE)) {
    const ctx = new FakeAudioContext();
    const { fn, calls } = fakeFetch(answer);
    const onWindow = vi.fn();
    const s = new CuratedSession(ANSWERS, { fetch: fn, onWindow, audioContext: ctx as unknown as AudioContext });
    const events = record(s);
    await s.start();
    return { s, ctx, calls, events, onWindow };
  }

  it('starts without asking the server for anything: no window, nothing to count', async () => {
    const { calls, events, onWindow, s } = await started();
    expect(calls).toHaveLength(0);
    expect(onWindow).not.toHaveBeenCalled();
    expect(s.window).toBeUndefined();
    expect(events.map((e) => e.type === 'status' && e.status)).toEqual(['connecting', 'listening']);
  });

  it("plays a question's answer from its file, as a typed question's answer plays", async () => {
    const { s, ctx, calls, events } = await started();
    events.length = 0;
    s.sendText('  What are you building at the moment? ');
    expect(events.slice(0, 2)).toEqual([
      { type: 'caption', who: 'user', text: 'What are you building at the moment?' },
      { type: 'status', status: 'thinking' },
    ]);
    await flush();
    expect(calls).toEqual([expect.objectContaining({ url: ANSWERS['What are you building at the moment?'], body: undefined })]);
    expect(ctx.sources).toHaveLength(2);
    vi.advanceTimersByTime(60);
    expect(events.filter((e) => e.type === 'caption' && e.who === 'ai').map((e) => e.type === 'caption' && e.text)).toEqual(['Right now I work on growth at VEED.']);
    ctx.sources.forEach((src) => src.onended!());
    expect(events.at(-1)).toEqual({ type: 'status', status: 'listening' });
  });

  it('plays the same answer when the typed question only differs in case or punctuation', async () => {
    const { s, calls, events } = await started();
    events.length = 0;
    s.sendText('what are you building at the moment??');
    await flush();
    expect(calls).toEqual([expect.objectContaining({ url: ANSWERS['What are you building at the moment?'] })]);
    expect(events.slice(0, 2)).toEqual([
      { type: 'caption', who: 'user', text: 'What are you building at the moment?' },
      { type: 'status', status: 'thinking' },
    ]);
  });

  it('a question with no ready-made answer is said back in the chat, and nothing is fetched', async () => {
    const { s, calls, events } = await started();
    events.length = 0;
    s.sendText('  Tell me a secret  ');
    await flush();
    expect(calls).toHaveLength(0);
    // Already the visitor's turn: no extra status, just the two lines. Nothing was fetched.
    expect(events).toEqual([
      { type: 'caption', who: 'user', text: 'Tell me a secret' },
      { type: 'caption', who: 'ai', text: ONLY_THESE },
    ]);
    expect(questionKey('What are you building at the moment?')).toBe(questionKey('  what are you building at the moment?? '));
  });

  it("with the video face up: each sentence plays with its clip for the page's light, timed with its audio", async () => {
    const ctx = new FakeAudioContext();
    const clipLine = (text: string, i: number) =>
      JSON.stringify({ type: 'sentence', text, audio: btoa('x'.repeat(8000)), alignment: { chars: [...text], starts: [...text].map(() => 0.35), ends: [...text].map(() => 0.5) }, clips: { day: `/c/${i}-day.mp4`, evening: `/c/${i}-evening.mp4` } });
    const body = `${clipLine('No, I am an AI version.', 0)}\n${clipLine('The real one reads his email.', 1)}\n{"type":"done"}\n`;
    const urls: string[] = [];
    const fn = vi.fn(async (url: string | URL | Request) => {
      urls.push(String(url));
      return String(url).endsWith('.mp4') ? new Response(new Blob([new Uint8Array(100)], { type: 'video/mp4' })) : ndjsonResponse(body);
    }) as unknown as typeof fetch;
    let light: 'day' | 'evening' = 'evening';
    const beforeLive = vi.fn(async () => true);
    const blobs: string[] = [];
    vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: () => (blobs.push(`blob:${blobs.length}`), `blob:${blobs.length - 1}`), revokeObjectURL: () => {} }));
    try {
      const s = new CuratedSession({ 'Are you really Sarwech?': '/talk/answers/a.ndjson' }, { fetch: fn, audioContext: ctx as unknown as AudioContext, light: () => light, beforeLive });
      const events = record(s);
      await s.start();
      expect(beforeLive).toHaveBeenCalledOnce();
      s.sendText('Are you really Sarwech?');
      await flush();
      expect(urls).toEqual(['/talk/answers/a.ndjson', '/c/0-evening.mp4', '/c/1-evening.mp4']);
      const clips = events.filter((e) => e.type === 'clip');
      const aligns = events.filter((e) => e.type === 'alignment');
      expect(clips.map((e) => e.type === 'clip' && e.url)).toEqual(['blob:0', 'blob:1']);
      // Each clip starts with its sentence's audio.
      expect(clips.map((e) => e.type === 'clip' && e.atMs)).toEqual(aligns.map((e) => e.type === 'alignment' && e.atMs));
      light = 'day';
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('without the video face (none on the page, or it could not start), the same answers play without clips', async () => {
    const ctx = new FakeAudioContext();
    const body = `${JSON.stringify({ type: 'sentence', text: 'Hi.', audio: btoa('x'.repeat(8000)), alignment: { chars: ['H'], starts: [0], ends: [0.1] }, clips: { day: '/c/0-day.mp4', evening: '/c/0-evening.mp4' } })}\n{"type":"done"}\n`;
    const urls: string[] = [];
    const fn = vi.fn(async (url: string | URL | Request) => (urls.push(String(url)), ndjsonResponse(body))) as unknown as typeof fetch;
    const s = new CuratedSession({ 'Hi?': '/a.ndjson' }, { fetch: fn, audioContext: ctx as unknown as AudioContext, light: () => 'day', beforeLive: async () => false });
    const events = record(s);
    await s.start();
    s.sendText('Hi?');
    await flush();
    expect(urls).toEqual(['/a.ndjson']);
    expect(ctx.sources).toHaveLength(1);
    expect(events.some((e) => e.type === 'clip')).toBe(false);
  });

  // Once the persona's answers are made (scripts/talk/answers.ts).
  it.skipIf(!existsSync(new URL('../../public/talk/answers/index.json', import.meta.url)))('plays the answers made for the site, every sentence', async () => {
    const index = JSON.parse(readFileSync(new URL('../../public/talk/answers/index.json', import.meta.url), 'utf8'));
    for (const [slug, made] of Object.entries(index.answers) as [string, { q: string; sentences: number }][]) {
      const body = readFileSync(new URL(`../../public/talk/answers/${slug}.ndjson`, import.meta.url), 'utf8');
      const ctx = new FakeAudioContext();
      const { fn } = fakeFetch(() => ndjsonResponse(body));
      const s = new CuratedSession({ [made.q]: `/talk/answers/${slug}.ndjson` }, { fetch: fn, audioContext: ctx as unknown as AudioContext });
      const events = record(s);
      await s.start();
      s.sendText(made.q);
      await flush();
      expect(ctx.sources, slug).toHaveLength(made.sentences);
      vi.advanceTimersByTime(120_000);
      expect(events.filter((e) => e.type === 'caption' && e.who === 'ai'), slug).toHaveLength(made.sentences);
    }
  });
});

// ── Voice mode ───────────────────────────────────────────────────────────────

const VOICE_SESSION = { mode: 'voice', deadline: Date.now() + 300_000, serverNow: Date.now(), sessionId: 'v1' };
const sentence = (text: string) => JSON.stringify({ type: 'sentence', text, audio: btoa('x'.repeat(8000)), alignment: { chars: [...text], starts: [...text].map((_, i) => i * 0.05), ends: [...text].map((_, i) => i * 0.05 + 0.05) } });
const GREETING = `${sentence("Hey, I'm an AI version of Sarwech.")}\n${sentence('Ask me about my work.')}\n{"type":"done"}\n`;
const heard = (text: string) => `${JSON.stringify({ type: 'heard', text })}\n`;

interface VoiceSetup {
  /** Responses by path; defaults answer everything. */
  routes?: Partial<Record<'session' | 'greeting' | 'voice' | 'text', () => Response | Promise<Response>>>;
  openMic?: (opts: MicOptions) => Promise<Mic>;
}

function voiceSetup(setup: VoiceSetup = {}) {
  const ctx = new FakeAudioContext();
  const mic = { opts: undefined as MicOptions | undefined, closed: 0, openedBeforeFetch: false };
  const calls: { url: string; body: any; signal?: AbortSignal | null; headers?: Record<string, string> }[] = [];
  const routes = {
    session: () => Response.json(VOICE_SESSION),
    greeting: () => ndjsonResponse(GREETING),
    voice: () => ndjsonResponse(`${heard('What are you working on right now?')}${FIXTURE}`),
    text: () => ndjsonResponse(FIXTURE),
    ...setup.routes,
  };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ url: String(url), body, signal: init?.signal, headers: init?.headers as Record<string, string> | undefined });
    const name = String(url).split('/').at(-1) as keyof typeof routes;
    return routes[name]();
  }) as unknown as typeof fetch;
  const openMic =
    setup.openMic ??
    (async (opts: MicOptions) => {
      mic.opts = opts;
      mic.openedBeforeFetch = calls.length === 0;
      return { close: () => void mic.closed++ };
    });
  const onWindow = vi.fn();
  const s = new VoiceSession({ fetch: fetchImpl, onWindow, audioContext: ctx as unknown as AudioContext, openMic });
  const events = record(s);
  /** The microphone "hears" a signal, in the worklet's block size. Returns the loudest input level shown meanwhile. */
  const hear = (signal: Float32Array) => {
    let loudest = 0;
    for (let i = 0; i < signal.length; i += 341) {
      mic.opts!.onSamples(signal.subarray(i, i + 341));
      loudest = Math.max(loudest, s.getInputLevel());
    }
    return loudest;
  };
  const statuses = () => events.flatMap((e) => (e.type === 'status' ? [e.detail ? `${e.status}:${e.detail}` : e.status] : []));
  /** Lets the greeting play out. */
  const afterGreeting = async () => {
    await flush();
    vi.advanceTimersByTime(3000);
    for (const src of ctx.sources) src.onended?.();
    events.length = 0;
  };
  return { s, ctx, mic, calls, events, onWindow, hear, statuses, afterGreeting };
}

const ROOM = 0.001;
const say = (seconds = 1) => [noise(0.4, ROOM), speech(seconds, 0.1), noise(1, ROOM, 2)] as const;

describe('VoiceSession', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('asks for the microphone first, then a voice window, then greets', async () => {
    const { s, ctx, mic, calls, onWindow, statuses } = voiceSetup();
    await s.start();
    expect(mic.openedBeforeFetch).toBe(true); // no window is used up by a refused microphone
    expect(mic.opts!.audioContext).toBe(ctx);
    expect(calls[0]).toMatchObject({ url: '/api/talk/session', body: { mode: 'voice' } });
    expect(onWindow).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'v1' }));
    await flush();
    expect(calls[1]).toMatchObject({ url: '/api/talk/greeting', body: { sessionId: 'v1' } });
    // No "thinking" for the greeting: connecting, then it speaks.
    expect(statuses()).toEqual(['connecting']);
    vi.advanceTimersByTime(60);
    expect(statuses()).toEqual(['connecting', 'speaking']);
    vi.advanceTimersByTime(3000);
    for (const src of ctx.sources) src.onended!();
    expect(statuses()).toEqual(['connecting', 'speaking', 'listening']);
  });

  it('a greeting that fails is skipped without a word', async () => {
    const { s, statuses, events } = voiceSetup({ routes: { greeting: () => new Response('{}', { status: 502 }) } });
    await s.start();
    await flush();
    expect(statuses()).toEqual(['connecting', 'listening']);
    expect(events.some((e) => e.type === 'caption')).toBe(false);
  });

  it('a refused microphone rejects with kind "mic" before any window is asked for', async () => {
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    const { s, ctx, calls, events } = voiceSetup({ openMic: () => Promise.reject(denied) });
    await expect(s.start()).rejects.toMatchObject({ kind: 'mic', cause: denied });
    expect(calls).toHaveLength(0);
    expect(ctx.state).toBe('closed');
    expect(events.at(-1)).toEqual({ type: 'status', status: 'error' });
  });

  it('a refused window releases the microphone', async () => {
    const { s, mic } = voiceSetup({ routes: { session: () => Response.json({ reason: 'used', retryAt: 5 }, { status: 429 }) } });
    await expect(s.start()).rejects.toMatchObject({ kind: 'used' });
    expect(mic.closed).toBe(1);
  });

  it('an utterance is uploaded as WAV and answered like a typed question', async () => {
    const { s, ctx, calls, events, hear, statuses, afterGreeting } = voiceSetup();
    await s.start();
    await afterGreeting();

    const [before, words, after] = say(1);
    expect(hear(before)).toBeLessThan(0.02);
    expect(statuses()).toEqual([]);
    expect(hear(words)).toBeGreaterThan(0.3); // the voice line shows the visitor
    expect(statuses()).toEqual(['listening:hearing']);
    hear(after);
    expect(statuses()).toEqual(['listening:hearing', 'thinking']);

    const upload = calls.at(-1)!;
    expect(upload.url).toBe('/api/talk/voice');
    expect(upload.headers).toEqual({ 'content-type': 'audio/wav', 'x-talk-session': 'v1' });
    const wav = readWav(upload.body as Uint8Array, { minSeconds: 0.25, maxSeconds: 21 });
    if (!wav.ok) throw new Error(wav.reason);
    // The pre-roll, the second of speech and a short tail.
    expect(wav.seconds).toBeGreaterThan(1.3);
    expect(wav.seconds).toBeLessThan(1.8);

    await flush();
    // What the server heard is the visitor's caption; the answer plays as in type mode.
    expect(events).toContainEqual({ type: 'caption', who: 'user', text: 'What are you working on right now?' });
    vi.advanceTimersByTime(60);
    expect(events).toContainEqual({ type: 'caption', who: 'ai', text: 'Right now I work on growth at VEED.' });
    expect(events.filter((e) => e.type === 'alignment')).toHaveLength(2);
    expect(statuses()).toEqual(['listening:hearing', 'thinking', 'speaking']);
    expect(s.getInputLevel()).toBe(0); // the line shows the AI while it speaks
    vi.advanceTimersByTime(5000);
    for (const src of ctx.sources) src.onended?.();
    expect(statuses().at(-1)).toBe('listening');
  });

  it('noise the server heard nothing in goes back to listening quietly', async () => {
    const { s, events, hear, statuses, afterGreeting } = voiceSetup({ routes: { voice: () => ndjsonResponse(`${heard('')}{"type":"done"}\n`) } });
    await s.start();
    await afterGreeting();
    say().forEach(hear);
    await flush();
    expect(statuses()).toEqual(['listening:hearing', 'thinking', 'listening']);
    expect(events.some((e) => e.type === 'caption')).toBe(false);
  });

  it('too many uploads in a minute (429) are dropped without an error', async () => {
    const { s, hear, statuses, afterGreeting } = voiceSetup({ routes: { voice: () => Response.json({ reason: 'rate' }, { status: 429 }) } });
    await s.start();
    await afterGreeting();
    say().forEach(hear);
    await flush();
    expect(statuses()).toEqual(['listening:hearing', 'thinking', 'listening']);
  });

  it('a blip shows as hearing, then nothing happens', async () => {
    const { s, calls, hear, statuses, afterGreeting } = voiceSetup();
    await s.start();
    await afterGreeting();
    const n = calls.length;
    [noise(0.4, ROOM), noise(0.24, 0.2, 7), noise(1.2, ROOM, 2)].forEach(hear);
    expect(statuses()).toEqual(['listening:hearing', 'listening']);
    expect(calls).toHaveLength(n);
  });

  it('speaking over the AI stops it, and what was said becomes the next question', async () => {
    const { s, ctx, calls, events, hear, statuses } = voiceSetup();
    await s.start();
    await flush();
    vi.advanceTimersByTime(60); // the greeting is playing
    expect(statuses().at(-1)).toBe('speaking');
    events.length = 0;

    hear(noise(0.3, ROOM));
    hear(speech(0.2, 0.2)); // not long enough yet
    expect(ctx.sources.some((x) => x.stopped)).toBe(false);
    hear(speech(0.6, 0.2));
    expect(ctx.sources.every((x) => x.stopped)).toBe(true);
    expect(events).toContainEqual({ type: 'interrupted' });
    expect(statuses()).toEqual(['listening:hearing']);
    expect(calls.some((c) => c.url === '/api/talk/voice')).toBe(false);

    hear(noise(1, ROOM, 3));
    expect(calls.at(-1)!.url).toBe('/api/talk/voice');
    expect(statuses()).toEqual(['listening:hearing', 'thinking']);
  });

  it('a silent microphone never interrupts the AI', async () => {
    const { s, ctx, events, hear } = voiceSetup();
    await s.start();
    await flush();
    vi.advanceTimersByTime(60);
    ctx.analyserValue = 0.1; // the greeting is loud in the speakers
    hear(noise(5, ROOM));
    hear(noise(3, 0.004, 9)); // even in a room with some hiss
    expect(ctx.sources.some((x) => x.stopped)).toBe(false);
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
  });

  it('an answer that arrives while they are still talking is not played over them', async () => {
    const { s, ctx, calls, events, hear, afterGreeting } = voiceSetup();
    await s.start();
    await afterGreeting();
    say(0.6).forEach(hear); // first utterance → upload → the answer comes back…
    hear(speech(0.5, 0.1)); // …but they've started talking again
    const first = calls.at(-1)!;
    await flush(); // the answer's sentences are scheduled
    const scheduled = ctx.sources.length;
    hear(speech(0.1, 0.1));
    expect(ctx.sources.slice(2, scheduled).every((x) => x.stopped)).toBe(true);
    expect(first.signal!.aborted).toBe(true);
    expect(events).toContainEqual({ type: 'interrupted' });
    hear(noise(1, ROOM, 5));
    expect(calls.filter((c) => c.url === '/api/talk/voice')).toHaveLength(2);
  });

  it('a short noise while it is thinking does not throw the answer away', async () => {
    let respond!: (r: Response) => void;
    const { s, ctx, calls, events, hear, statuses, afterGreeting } = voiceSetup({ routes: { voice: () => new Promise<Response>((r) => (respond = r)) } });
    await s.start();
    await afterGreeting();
    say().forEach(hear);
    expect(statuses()).toEqual(['listening:hearing', 'thinking']);
    const upload = calls.at(-1)!;
    const before = ctx.sources.length;

    hear(noise(0.24, 0.2, 7)); // a cough, a door: 240 ms
    expect(statuses()).toEqual(['listening:hearing', 'thinking', 'listening:hearing']);
    respond(ndjsonResponse(`${heard('What are you working on right now?')}${FIXTURE}`));
    await flush(); // the answer arrives and is scheduled while the noise is still being weighed
    expect(ctx.sources.length).toBe(before + 2);
    hear(noise(1.2, ROOM, 2)); // …and it turns out not to be speech

    expect(upload.signal!.aborted).toBe(false);
    expect(ctx.sources.some((x, i) => i >= before && x.stopped)).toBe(false);
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
    expect(calls.filter((c) => c.url === '/api/talk/voice')).toHaveLength(1);
    vi.advanceTimersByTime(60);
    expect(events).toContainEqual({ type: 'caption', who: 'ai', text: 'Right now I work on growth at VEED.' });
    expect(statuses()).toEqual(['listening:hearing', 'thinking', 'listening:hearing', 'speaking']);
    vi.advanceTimersByTime(5000);
    for (const src of ctx.sources) src.onended?.();
    expect(statuses().at(-1)).toBe('listening');
  });

  it('nor does one that is over before the answer arrives: back to thinking, then it speaks', async () => {
    let respond!: (r: Response) => void;
    const { s, events, hear, statuses, afterGreeting } = voiceSetup({ routes: { voice: () => new Promise<Response>((r) => (respond = r)) } });
    await s.start();
    await afterGreeting();
    say().forEach(hear);
    [noise(0.24, 0.2, 7), noise(1.2, ROOM, 2)].forEach(hear);
    expect(statuses()).toEqual(['listening:hearing', 'thinking', 'listening:hearing', 'thinking']);
    respond(ndjsonResponse(`${heard('What are you working on right now?')}${FIXTURE}`));
    await flush();
    vi.advanceTimersByTime(60);
    expect(statuses().at(-1)).toBe('speaking');
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
  });

  it('speech that began while it was thinking interrupts the answer once it is clearly speech', async () => {
    let respond!: (r: Response) => void;
    const { s, ctx, calls, events, hear, afterGreeting } = voiceSetup({ routes: { voice: () => new Promise<Response>((r) => (respond = r)) } });
    await s.start();
    await afterGreeting();
    say().forEach(hear);
    const first = calls.at(-1)!;
    const before = ctx.sources.length;
    hear(speech(0.22, 0.1)); // they start again: noticed, but only just
    respond(ndjsonResponse(`${heard('What are you working on right now?')}${FIXTURE}`));
    await flush();
    expect(ctx.sources.length).toBe(before + 2);
    hear(speech(0.02, 0.1));
    expect(events.some((e) => e.type === 'interrupted')).toBe(false); // not yet
    hear(speech(0.5, 0.1)); // they keep talking over the answer
    expect(ctx.sources.slice(before).every((x) => x.stopped)).toBe(true);
    expect(first.signal!.aborted).toBe(true);
    expect(events).toContainEqual({ type: 'interrupted' });
    hear(noise(1, ROOM, 5));
    expect(calls.filter((c) => c.url === '/api/talk/voice')).toHaveLength(2);
  });

  it("the answer's own sound in the microphone does not turn a short noise into an interruption", async () => {
    let respond!: (r: Response) => void;
    const { s, ctx, calls, events, hear, afterGreeting } = voiceSetup({ routes: { voice: () => new Promise<Response>((r) => (respond = r)) } });
    await s.start();
    await afterGreeting();
    say().forEach(hear);
    const before = ctx.sources.length;
    hear(noise(0.24, 0.2, 7));
    respond(ndjsonResponse(`${heard('What are you working on right now?')}${FIXTURE}`));
    await flush();
    // The answer leaks back at a level that would pass for quiet speech while listening.
    hear(speech(2, 0.012));
    hear(noise(1, ROOM, 3));
    expect(ctx.sources.some((x, i) => i >= before && x.stopped)).toBe(false);
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
    expect(calls.filter((c) => c.url === '/api/talk/voice')).toHaveLength(1);
  });

  it('typing still works, on the same conversation', async () => {
    const { s, calls, events, afterGreeting } = voiceSetup();
    await s.start();
    await afterGreeting();
    s.sendText(' How could we work together? ');
    expect(events.slice(0, 2)).toEqual([
      { type: 'caption', who: 'user', text: 'How could we work together?' },
      { type: 'status', status: 'thinking' },
    ]);
    await flush();
    expect(calls.at(-1)).toMatchObject({ url: '/api/talk/text', body: { sessionId: 'v1', message: 'How could we work together?' } });
  });

  it('when the server cannot transcribe, it stops listening and says so; typing carries on', async () => {
    const { s, mic, calls, hear, statuses, afterGreeting } = voiceSetup({ routes: { voice: () => ndjsonResponse('{"type":"error","code":"stt"}\n') } });
    await s.start();
    await afterGreeting();
    say().forEach(hear);
    await flush();
    expect(statuses()).toEqual(['listening:hearing', 'thinking', 'error:stt', 'listening:typing']);
    expect(mic.closed).toBe(1);
    expect(s.getInputLevel()).toBe(0);
    s.sendText('Typed instead');
    await flush();
    expect(calls.at(-1)!.url).toBe('/api/talk/text');
  });

  it('a microphone that goes away mid-conversation leaves a typed one', async () => {
    const { s, mic, statuses, afterGreeting } = voiceSetup();
    await s.start();
    await afterGreeting();
    mic.opts!.onEnded!();
    expect(statuses()).toEqual(['error:mic', 'listening:typing']);
    expect(mic.closed).toBe(1);
  });

  it('end() releases the microphone and closes audio, once', async () => {
    const { s, ctx, mic, events, hear } = voiceSetup();
    await s.start();
    await flush();
    await s.end();
    await s.end();
    expect(mic.closed).toBe(1);
    expect(ctx.state).toBe('closed');
    expect(ctx.sources.every((x) => x.stopped)).toBe(true);
    expect(events.filter((e) => e.type === 'ended')).toEqual([{ type: 'ended', reason: 'user' }]);
    const n = events.length;
    say().forEach(hear); // a late block from the worklet
    expect(events).toHaveLength(n);
  });

  it('end() while the microphone prompt is up: the microphone is released and no window is used', async () => {
    let grant!: (m: Mic) => void;
    const closed = vi.fn();
    const { s, calls, events } = voiceSetup({ openMic: () => new Promise<Mic>((r) => (grant = r)) });
    const starting = s.start();
    await s.end();
    grant({ close: closed });
    await starting;
    expect(closed).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
    expect(events.filter((e) => e.type === 'ended')).toEqual([{ type: 'ended', reason: 'user' }]);
  });

  it('leaving the page ends the conversation and releases the microphone', async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('addEventListener', (type: string, l: () => void) => listeners.set(type, l));
    const removed = vi.fn();
    vi.stubGlobal('removeEventListener', removed);
    const { s, mic, events } = voiceSetup();
    await s.start();
    listeners.get('pagehide')!();
    expect(mic.closed).toBe(1);
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'user' });
    expect(removed).toHaveBeenCalledWith('pagehide', expect.any(Function));
  });

  it('the server ending the window (410, expired) ends the session and releases the microphone', async () => {
    const { s, mic, events, hear, afterGreeting } = voiceSetup({ routes: { voice: () => new Response('{}', { status: 410 }) } });
    await s.start();
    await afterGreeting();
    say().forEach(hear);
    await flush();
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'time' });
    expect(mic.closed).toBe(1);
  });
});
