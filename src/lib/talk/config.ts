/**
 * Runtime configuration for the "Talk to me" agent, read from environment
 * variables (see docs/talk-to-me.md). Missing keys are left undefined so the
 * routes can answer 503 instead of crashing the site.
 */

import { site } from '../site';

export type Effort = 'low' | 'medium' | 'high';

/** ElevenLabs voice settings, as the API names them. */
export interface VoiceSettings {
  stability: number;
  similarity_boost: number;
  style: number;
  use_speaker_boost: boolean;
}

export interface TalkConfig {
  anthropicApiKey?: string;
  claudeModel: string;
  claudeEffort: Effort;
  elevenLabsApiKey?: string;
  /** Legacy: voice mode no longer uses an ElevenLabs agent. */
  agentId?: string;
  voiceId?: string;
  /**
   * The speech model. Multilingual v2 holds an instant clone's accent: the faster Flash v2.5 let his
   * British accent drift (it sounded South African or Australian). About 0.25 s slower per sentence and
   * twice the credits per character.
   */
  ttsModel: string;
  /**
   * Sent with every sentence, so the voice doesn't depend on its defaults in ElevenLabs (similarity
   * 0.75 there). Closer to the clone's recording than the defaults: chosen by ear (owner, Nov 2026).
   */
  voiceSettings: VoiceSettings;
  sttModel: string;
  /** Names speech-to-text should favour (projects, employers). */
  sttKeyterms: string[];
  /** Only for the legacy ElevenLabs agent (scripts/setup-agent.mjs) and /llm. */
  customLlmSecret?: string;
  sessionSecret?: string;
  allowedOrigins: string[];
  /**
   * How long a visitor's window stays open, in seconds. What a visitor can
   * spend is counted in prompts (`maxTurns`), so the window is a day: the
   * prompts are "today's". A short window (half an hour or less) is a time
   * limit as well, and the page then shows the time left.
   */
  talkSeconds: number;
  cooldownHours: number;
  maxWindowsPerIp: number;
  dailySessionCap: number;
  /** Prompts a visitor gets in one window: questions asked, typed or spoken. */
  maxTurns: number;
  /**
   * Live answers (typed or spoken questions, answered by Claude and spoken as they're made). Off
   * unless TALK_LIVE=on: the home page then only plays answers made ahead of time (site.yaml →
   * talk.answers, public/talk/answers/), and the server turns live conversations down, so nothing a
   * visitor does costs anything.
   */
  live: boolean;
  gate: boolean;
  trustProxyHops: number;
  /** The header your host sets to the visitor's IP (lower case), if it has one: see clientIp(). */
  clientIpHeader: string | undefined;
}

type Env = Record<string, string | undefined>;

const DAY_SECONDS = 24 * 60 * 60;
/** Words speech-to-text should expect: your name and your projects' (persona/site.yaml). ELEVENLABS_STT_KEYTERMS overrides. */
const DEFAULT_KEYTERMS = [...new Set([site.profile.name.split(/\s+/)[0]!, ...site.now.map((i) => i.title), ...site.past.filter((i) => i.url).map((i) => i.title), ...site.side.map((i) => i.title)])]
  .filter((t) => t.length <= 50 && t.split(/\s+/).length <= 5)
  .slice(0, 5);
/** Where the site is (persona/site.yaml → profile.url), with and without "www.". SITE_ORIGINS overrides. */
const DEFAULT_ORIGINS = ((url) => {
  const { protocol, host } = new URL(url);
  const bare = host.replace(/^www\./, '');
  return [`${protocol}//${bare}`, `${protocol}//www.${bare}`];
})(site.profile.url);

function str(env: Env, key: string): string | undefined {
  const v = env[key]?.trim();
  return v ? v : undefined;
}

function positive(env: Env, key: string, fallback: number): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** A number from 0 to 1. */
function fraction(env: Env, key: string, fallback: number): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

function wholeNumber(env: Env, key: string, fallback: number): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function effort(raw: string | undefined): Effort {
  const v = raw?.toLowerCase();
  return v === 'medium' || v === 'high' ? v : 'low';
}

/** "https://a.com, https://b.com/" → ["https://a.com", "https://b.com"] */
function origins(raw: string | undefined): string[] {
  if (!raw) return DEFAULT_ORIGINS;
  const list = raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
  return list.length ? list : DEFAULT_ORIGINS;
}

/**
 * "VEED, Space Bandits" → ["VEED", "Space Bandits"]; "off" → none. ElevenLabs
 * allows 50 characters and 5 words per term, and bills 20% more with any set.
 */
function keyterms(raw: string | undefined): string[] {
  if (raw === undefined) return DEFAULT_KEYTERMS;
  if (raw.toLowerCase() === 'off') return [];
  return raw
    .split(',')
    .map((t) => t.replace(/[<>{}[\]\\]/g, '').trim())
    .filter((t) => t && t.length <= 50 && t.split(/\s+/).length <= 5)
    .slice(0, 100);
}

export function getConfig(env: Env = process.env): TalkConfig {
  return {
    anthropicApiKey: str(env, 'ANTHROPIC_API_KEY'),
    claudeModel: str(env, 'CLAUDE_MODEL') ?? 'claude-opus-5-5',
    claudeEffort: effort(str(env, 'CLAUDE_EFFORT')),
    elevenLabsApiKey: str(env, 'ELEVENLABS_API_KEY'),
    agentId: str(env, 'ELEVENLABS_AGENT_ID'),
    voiceId: str(env, 'ELEVENLABS_VOICE_ID'),
    ttsModel: str(env, 'ELEVENLABS_TTS_MODEL') ?? 'eleven_multilingual_v2',
    voiceSettings: {
      stability: fraction(env, 'ELEVENLABS_STABILITY', 0.6),
      similarity_boost: fraction(env, 'ELEVENLABS_SIMILARITY', 0.95),
      style: fraction(env, 'ELEVENLABS_STYLE', 0),
      use_speaker_boost: str(env, 'ELEVENLABS_SPEAKER_BOOST')?.toLowerCase() !== 'off',
    },
    sttModel: str(env, 'ELEVENLABS_STT_MODEL') ?? 'scribe_v2',
    sttKeyterms: keyterms(str(env, 'ELEVENLABS_STT_KEYTERMS')),
    customLlmSecret: str(env, 'CUSTOM_LLM_SECRET'),
    sessionSecret: str(env, 'SESSION_SECRET'),
    allowedOrigins: origins(str(env, 'SITE_ORIGINS')),
    talkSeconds: Math.round(positive(env, 'TALK_SECONDS', DAY_SECONDS)),
    cooldownHours: positive(env, 'TALK_COOLDOWN_HOURS', 24),
    maxWindowsPerIp: Math.round(positive(env, 'TALK_MAX_WINDOWS_PER_IP', 3)),
    dailySessionCap: Math.round(positive(env, 'TALK_DAILY_SESSION_CAP', 150)),
    maxTurns: Math.max(1, Math.round(positive(env, 'TALK_MAX_TURNS', 10))),
    live: str(env, 'TALK_LIVE')?.toLowerCase() === 'on',
    gate: str(env, 'TALK_GATE')?.toLowerCase() !== 'off',
    trustProxyHops: wholeNumber(env, 'TRUST_PROXY_HOPS', 1),
    clientIpHeader: str(env, 'CLIENT_IP_HEADER')?.toLowerCase(),
  };
}
