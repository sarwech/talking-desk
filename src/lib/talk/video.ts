/**
 * The photoreal face: every spoken sentence as a lip-synced video of him,
 * made from the home page's own photograph.
 *
 * One rule decides the design: a conversation never changes how he looks or
 * sounds. So there is one renderer and one voice for everything a video
 * conversation hears:
 *
 * - The voice is the one ElevenLabs voice every answer already uses
 *   (ELEVENLABS_VOICE_ID). A cached clip carries the audio it was made from, so
 *   a sentence heard again is the same take, word for word.
 * - The face is one talking-head model (fal: VEED Fabric 1.0) given one still,
 *   the square of the photograph around his head and shoulders, in the light
 *   the page shows. Its "listening" loop, played while nothing is said, is the
 *   same model given silence.
 * - Each sentence is sent with a little silence before and after (mp3.ts), so
 *   the clip starts on his resting face, the one in the photograph and the
 *   loop, and settles back towards it: one clip hands over to the next, and
 *   to the loop, without a jump.
 * - The server decides when a conversation starts whether it has a video face
 *   (switched on, a fal key, budget left for the day); it never changes its
 *   mind in the middle. Without one, the conversation is exactly what it was
 *   before (the frame atlas), from its first word to its last.
 *
 * Making a clip takes time (Fabric 480p: about 7.5 s + 1.8 s per second of
 * speech) and money ($0.08 per second at 480p). So:
 *
 * - Clips are kept on disk, addressed by what makes them (light, words, voice,
 *   model): a sentence said once is free and instant ever after, for anyone.
 *   Fabric is deterministic, so this loses nothing.
 * - The suggested questions (site.yaml → talk.suggestions) keep the first
 *   answer they get as their answer; later visitors hear that same answer at
 *   once, without Claude, TTS or fal.
 * - Every sentence of an answer is made at the same time; the visitor sees
 *   him listen meanwhile.
 * - A visitor's window may hear `liveAnswers` answers that had to be made;
 *   cached ones don't count. The day has a budget, and a conversation is only
 *   started with a video face if what it may spend fits in what is left. What
 *   is put aside for a conversation goes back once it has been quiet for
 *   twenty minutes (a window lasts a day; most visitors ask once and go).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Alignment } from './elevenlabs';
import { falRun, falUpload, type FalOptions } from './fal';
import { padMp3 } from './mp3';

export type Light = 'day' | 'evening';
export const LIGHTS: readonly Light[] = ['day', 'evening'];

export interface VideoConfig {
  /** AVATAR_VIDEO=on: conversations may have a video face. */
  enabled: boolean;
  falKey?: string;
  /** Where clips are kept (AVATAR_DIR). On most hosts: a folder on the persistent volume, beside the journal's. */
  dir: string;
  /** Where the stills are (the squares of the photographs it is given): the built site's /avatar/. */
  stillsDir: string;
  model: string;
  resolution: '480p' | '720p';
  /** US dollars per second of clip, for the budget (fal's price for the model and resolution). */
  pricePerSecond: number;
  /** The most the clips may cost in a day (UTC), in US dollars. */
  dailyBudget: number;
  /** Answers a visitor's window may have made (cached ones are free). */
  liveAnswers: number;
  /** What one made answer is reckoned to cost, when a conversation's share of the budget is put aside. */
  answerEstimate: number;
  /** Seconds of silence before and after each sentence. */
  lead: number;
  tail: number;
  /** Video conversations answer more briefly (characters): every second is paid for, and waited for. */
  maxAnswerChars: number;
  /**
   * The ElevenLabs model the clips' speech is made with. Not the talk's own fast one (eleven_flash_v2_5,
   * chosen for live replies): a clip is made once and kept, so it gets the most faithful model.
   */
  ttsModel: string;
}

const PRICES: Record<string, Record<string, number>> = {
  'veed/fabric-1.0': { '480p': 0.08, '720p': 0.15 },
  'veed/fabric-1.0/fast': { '480p': 0.1, '720p': 0.2 },
};

type Env = Record<string, string | undefined>;
const num = (env: Env, key: string, fallback: number) => {
  const v = Number(env[key]);
  return env[key] !== undefined && Number.isFinite(v) && v >= 0 ? v : fallback;
};

export function getVideoConfig(env: Env = process.env): VideoConfig {
  const model = env.AVATAR_MODEL?.trim() || 'veed/fabric-1.0';
  const resolution = env.AVATAR_RESOLUTION === '720p' ? '720p' : '480p';
  return {
    enabled: /^(on|1|true|yes)$/i.test(env.AVATAR_VIDEO?.trim() ?? ''),
    falKey: env.FAL_KEY?.trim() || undefined,
    dir: env.AVATAR_DIR?.trim() || path.resolve('data/avatar'),
    stillsDir: env.AVATAR_STILLS_DIR?.trim() || path.resolve(existsSync('dist/client/avatar') ? 'dist/client/avatar' : 'public/avatar'),
    model,
    resolution,
    pricePerSecond: num(env, 'AVATAR_PRICE_PER_SECOND', PRICES[model]?.[resolution] ?? 0.08),
    dailyBudget: num(env, 'AVATAR_DAILY_BUDGET_USD', 10),
    liveAnswers: Math.floor(num(env, 'AVATAR_LIVE_ANSWERS', 3)),
    answerEstimate: num(env, 'AVATAR_ANSWER_ESTIMATE_USD', 1.2),
    lead: num(env, 'AVATAR_LEAD_SECONDS', 0.35),
    tail: num(env, 'AVATAR_TAIL_SECONDS', 0.6),
    maxAnswerChars: Math.floor(num(env, 'AVATAR_MAX_ANSWER_CHARS', 300)),
    ttsModel: env.AVATAR_TTS_MODEL?.trim() || 'eleven_multilingual_v2',
  };
}

/** The address a clip is served at. */
export const clipUrl = (id: string) => `/api/talk/clip/${id}`;
export const CLIP_ID = /^[A-Za-z0-9_-]{22}$/;

/** What is kept with each clip: enough to send its sentence again without making anything. */
export interface ClipMeta {
  id: string;
  light: Light;
  text: string;
  /** The padded MP3 the clip was made from (base64): what the visitor hears while the clip plays. */
  audio: string;
  /** Character timings within that audio (the lead included). */
  alignment: Alignment;
  lead: number;
  seconds: number;
  model: string;
  resolution: string;
  cost: number;
  /** How long making it took (ms). */
  renderMs: number;
  createdAt: number;
}

/** Same words, light, voice (and its model) and video model: same clip. Spaces in the words don't matter. */
export function clipId(parts: { light: Light; text: string; voice: string; tts: string; model: string; resolution: string; lead: number; tail: number }): string {
  const words = parts.text.normalize('NFC').replace(/\s+/g, ' ').trim();
  return createHash('sha256')
    .update(JSON.stringify([parts.light, words, parts.voice, parts.tts, parts.model, parts.resolution, parts.lead, parts.tail]))
    .digest('base64url')
    .slice(0, 22);
}

/** A question as a key: case, spacing and closing punctuation don't matter. */
export const questionKey = (q: string) =>
  q
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const today = (now: number) => new Date(now).toISOString().slice(0, 10);

/** A conversation quiet for this long gives back what was put aside for it. */
export const RESERVE_IDLE_MS = 20 * 60 * 1000;

/** Clips on disk, their metadata, the day's spend and the suggested questions' answers. */
export class ClipStore {
  private readonly metas = new Map<string, ClipMeta>();
  private ledger: { day: string; spent: number; clips: number } = { day: '', spent: 0, clips: 0 };
  private answers: Record<string, string[]> = {};

  constructor(readonly dir: string) {
    mkdirSync(path.join(dir, 'clips'), { recursive: true });
    try {
      this.ledger = JSON.parse(readFileSync(path.join(dir, 'ledger.json'), 'utf8'));
    } catch {
      // A new folder: nothing spent yet.
    }
    try {
      this.answers = JSON.parse(readFileSync(path.join(dir, 'answers.json'), 'utf8'));
    } catch {
      // No answers kept yet.
    }
  }

  clipPath(id: string): string {
    return path.join(this.dir, 'clips', `${id}.mp4`);
  }

  async get(id: string): Promise<ClipMeta | undefined> {
    const known = this.metas.get(id);
    if (known) return known;
    try {
      const meta = JSON.parse(await fs.readFile(path.join(this.dir, 'clips', `${id}.json`), 'utf8')) as ClipMeta;
      await fs.access(this.clipPath(id));
      this.metas.set(id, meta);
      return meta;
    } catch {
      return undefined;
    }
  }

  async put(meta: ClipMeta, mp4: Uint8Array): Promise<void> {
    // The video first, then what points at it: a crash in between leaves a clip that is simply made again.
    await atomicWrite(this.clipPath(meta.id), mp4);
    await atomicWrite(path.join(this.dir, 'clips', `${meta.id}.json`), JSON.stringify(meta));
    this.metas.set(meta.id, meta);
  }

  /** What has been spent today (UTC). */
  spent(now = Date.now()): number {
    return this.ledger.day === today(now) ? this.ledger.spent : 0;
  }

  spend(usd: number, now = Date.now()): void {
    const day = today(now);
    if (this.ledger.day !== day) this.ledger = { day, spent: 0, clips: 0 };
    this.ledger.spent = Math.round((this.ledger.spent + usd) * 10_000) / 10_000;
    this.ledger.clips += 1;
    writeFileSync(path.join(this.dir, 'ledger.json'), JSON.stringify(this.ledger));
  }

  answer(question: string): string[] | undefined {
    return this.answers[questionKey(question)];
  }

  keepAnswer(question: string, sentences: string[]): void {
    this.answers[questionKey(question)] = sentences;
    writeFileSync(path.join(this.dir, 'answers.json'), JSON.stringify(this.answers, null, 2));
  }
}

async function atomicWrite(file: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

/** One sentence's TTS: base64 MP3 and its timings (elevenlabs.ts → tts, via turns.ts → synthesise). */
export type Synthesise = (text: string, previousText: string, signal?: AbortSignal) => Promise<{ audio: string; alignment: Alignment }>;

/** A sentence as a video conversation sends it. `clip` null: it could not be made (the page shows the words only). */
export interface VideoSentence {
  text: string;
  audio: string;
  alignment: Alignment;
  clip: string | null;
  /** Taken from the store (nothing was made). */
  cached: boolean;
}

export interface VideoDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (e: Record<string, unknown>) => void;
}

/** The video face of the whole server: one per process (runtime.ts). */
export class VideoFaces {
  readonly store: ClipStore;
  /** Clips being made, so two visitors asking for the same one share the work. */
  private readonly making = new Map<string, Promise<ClipMeta>>();
  /** The stills on fal's storage, uploaded once per process per light. */
  private readonly stills = new Map<Light, Promise<string>>();
  /** What open conversations may still spend, put aside from the day's budget, and when each last made something. */
  private readonly reserved = new Map<object, { usd: number; touched: number }>();

  constructor(
    readonly config: VideoConfig,
    private readonly voice: string,
    private readonly deps: VideoDeps = {},
  ) {
    this.store = new ClipStore(config.dir);
  }

  private now = () => (this.deps.now ?? Date.now)();
  private log = (e: Record<string, unknown>) => (this.deps.log ?? ((x) => console.log(JSON.stringify({ scope: 'talk', ...x }))))(e);

  /** The idle loop's address for a light (a static file made once: scripts/avatar/README.md). */
  idleUrl(light: Light): string {
    return `/avatar/idle-${light}.mp4`;
  }

  /**
   * Whether a new conversation may have a video face. If so, `owner`'s share
   * of the budget (liveAnswers × answerEstimate) is put aside until `release`.
   */
  grant(owner: object): { ok: true } | { ok: false; reason: 'off' | 'not_configured' | 'budget' } {
    const c = this.config;
    if (!c.enabled) return { ok: false, reason: 'off' };
    if (!c.falKey || !LIGHTS.every((l) => existsSync(path.join(c.stillsDir, `still-${l}.jpg`)))) return { ok: false, reason: 'not_configured' };
    const now = this.now();
    for (const [o, r] of this.reserved) if (r.touched < now - RESERVE_IDLE_MS) this.reserved.delete(o);
    const held = this.reserved.get(owner);
    if (held) {
      // The same window again (a reload, voice ↔ type): it keeps what it has.
      held.touched = now;
      return { ok: true };
    }
    const share = Math.max(0, c.liveAnswers - ((owner as { madeAnswers?: number }).madeAnswers ?? 0)) * c.answerEstimate;
    const out = [...this.reserved.values()].reduce((a, r) => a + r.usd, 0);
    if (this.store.spent(now) + out + share > c.dailyBudget) return { ok: false, reason: 'budget' };
    this.reserved.set(owner, { usd: share, touched: now });
    return { ok: true };
  }

  /** The window is over: what it didn't spend goes back to the day. */
  release(owner: object): void {
    this.reserved.delete(owner);
  }

  /** Whether the store holds every sentence already (an answer that costs nothing and needs no waiting). */
  async cached(light: Light, sentences: string[]): Promise<boolean> {
    for (const text of sentences) if (!(await this.store.get(this.id(light, text)))) return false;
    return true;
  }

  private id(light: Light, text: string): string {
    const c = this.config;
    return clipId({ light, text, voice: this.voice, tts: c.ttsModel, model: c.model, resolution: c.resolution, lead: c.lead, tail: c.tail });
  }

  /**
   * A sentence with its clip: from the store, or made now (TTS, silence either
   * side, fal). `owner`: the window it is spent for. A clip that can't be made
   * (twice) comes back with `clip: null`.
   */
  async sentence(light: Light, text: string, previousText: string, synth: Synthesise, owner: object | undefined, signal?: AbortSignal): Promise<VideoSentence> {
    const id = this.id(light, text);
    const kept = await this.store.get(id);
    if (kept) return { text, audio: kept.audio, alignment: kept.alignment, clip: clipUrl(id), cached: true };

    const tts = await synth(text, previousText, signal);
    const padded = padMp3(Buffer.from(tts.audio, 'base64'), this.config.lead, this.config.tail);
    const alignment: Alignment = {
      chars: tts.alignment.chars,
      starts: tts.alignment.starts.map((s) => s + padded.lead),
      ends: tts.alignment.ends.map((e) => e + padded.lead),
    };
    const audio = Buffer.from(padded.bytes).toString('base64');
    let making = this.making.get(id);
    if (!making) {
      making = this.make(id, light, text, padded.bytes, audio, alignment, padded.lead, padded.seconds, owner).finally(() => this.making.delete(id));
      this.making.set(id, making);
    }
    try {
      const meta = await making;
      return { text, audio: meta.audio, alignment: meta.alignment, clip: clipUrl(id), cached: false };
    } catch (err) {
      if (signal?.aborted) throw err;
      this.log({ event: 'error', where: 'video', error: err instanceof Error ? err.message.slice(0, 160) : String(err) });
      return { text, audio, alignment, clip: null, cached: false };
    }
  }

  private async make(id: string, light: Light, text: string, mp3: Uint8Array, audio: string, alignment: Alignment, lead: number, seconds: number, owner: object | undefined): Promise<ClipMeta> {
    const c = this.config;
    const fal: FalOptions = { key: c.falKey!, fetchImpl: this.deps.fetchImpl, timeoutMs: 120_000 };
    const started = this.now();
    let lastErr: unknown;
    // Made once more if it fails: a clip that is not made leaves a sentence without a face.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const [imageUrl, audioUrl] = await Promise.all([this.still(light, fal), falUpload(fal, mp3, 'audio/mpeg', `${id}.mp3`)]);
        const run = await falRun<{ video?: { url?: string } }>(c.model, { image_url: imageUrl, audio_url: audioUrl, resolution: c.resolution }, fal);
        const url = run.result.video?.url;
        if (!url) throw new Error('fal: no video in the result');
        const res = await (this.deps.fetchImpl ?? fetch)(url);
        if (!res.ok) throw new Error(`fal: video download ${res.status}`);
        const mp4 = new Uint8Array(await res.arrayBuffer());
        const cost = Math.round(seconds * c.pricePerSecond * 10_000) / 10_000;
        const meta: ClipMeta = { id, light, text, audio, alignment, lead, seconds, model: c.model, resolution: c.resolution, cost, renderMs: this.now() - started, createdAt: this.now() };
        await this.store.put(meta, mp4);
        this.store.spend(cost, this.now());
        const held = owner && this.reserved.get(owner);
        if (held) {
          held.usd = Math.max(0, held.usd - cost);
          held.touched = this.now();
        }
        this.log({ event: 'clip', light, seconds: Math.round(seconds * 100) / 100, cost, queueMs: run.queueMs, runMs: run.runMs, ms: meta.renderMs, bytes: mp4.length });
        return meta;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }

  private still(light: Light, fal: FalOptions): Promise<string> {
    let url = this.stills.get(light);
    if (!url) {
      url = (async () => falUpload(fal, new Uint8Array(await fs.readFile(path.join(this.config.stillsDir, `still-${light}.jpg`))), 'image/jpeg', `still-${light}.jpg`))();
      url.catch(() => this.stills.delete(light));
      this.stills.set(light, url);
    }
    return url;
  }
}
