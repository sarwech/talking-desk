/**
 * Process-wide state for the talk routes: config, quota, conversations, the
 * cached greeting, the Anthropic client, and turn counts for the legacy
 * /llm endpoint.
 *
 * Astro may bundle each route into its own chunk, so the singletons live on
 * globalThis to be shared by every route (and to survive dev-server reloads).
 */
import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { getConfig, type TalkConfig } from './config';
import { GreetingCache } from './greeting';
import { QuotaStore } from './quota';
import { TextSessions } from './text-sessions';
import { getVideoConfig, VideoFaces } from './video';
import { site } from '../site';

const HOUR_MS = 60 * 60 * 1000;

interface Conversation {
  turns: number;
  last: string; // signature of the last counted request
  seen: number;
  deadline?: number;
}

/**
 * Turn counts for conversations on /llm, keyed by ElevenLabs' X-Conversation-Id.
 * ElevenLabs re-sends the same request when we're slower than its cascade
 * timeout; a request whose history is unchanged isn't counted twice.
 */
export class ConversationTurns {
  private readonly map = new Map<string, Conversation>();

  constructor(private readonly opts: { ttlMs?: number; max?: number } = {}) {}

  /** Counts this request's turn and returns the conversation's total so far. */
  count(id: string, userTurns: number, lastUserText: string, now: number): number {
    const sig = `${userTurns}:${createHash('sha256').update(lastUserText).digest('base64url')}`;
    const c = this.touch(id, now);
    if (c.last !== sig) {
      c.turns += 1;
      c.last = sig;
    }
    return c.turns;
  }

  /** Remembers a conversation's talk deadline, when the signed URL tells us its id up front. */
  setDeadline(id: string, deadline: number, now: number): void {
    this.touch(id, now).deadline = deadline;
  }

  deadline(id: string): number | undefined {
    return this.map.get(id)?.deadline;
  }

  prune(now: number): void {
    const ttl = this.opts.ttlMs ?? HOUR_MS;
    for (const [id, c] of this.map) if (c.seen + ttl < now) this.map.delete(id);
  }

  get size(): number {
    return this.map.size;
  }

  private touch(id: string, now: number): Conversation {
    let c = this.map.get(id);
    if (c) {
      // Re-insert so the Map's order stays least-recently-seen first.
      this.map.delete(id);
    } else {
      c = { turns: 0, last: '', seen: now };
    }
    c.seen = now;
    this.map.set(id, c);
    const max = this.opts.max ?? 5000;
    while (this.map.size > max) this.map.delete(this.map.keys().next().value!);
    return c;
  }
}

export interface TalkRuntime {
  config: TalkConfig;
  quota: QuotaStore;
  textSessions: TextSessions;
  conversations: ConversationTurns;
  greeting: GreetingCache;
  /** Undefined without ANTHROPIC_API_KEY; answer() then speaks CANNED.error. */
  client?: Anthropic;
  /** The video face (video.ts): off unless AVATAR_VIDEO=on and FAL_KEY are set. */
  video: VideoFaces;
  /** The suggested questions (site.yaml → talk.suggestions): a video conversation keeps the first answer each gets. */
  suggestions: string[];
}

const KEY = Symbol.for('site.talk.runtime');
type Holder = { [KEY]?: TalkRuntime };

export function createRuntime(env: Record<string, string | undefined> = process.env): TalkRuntime {
  const config = getConfig(env);
  const video = new VideoFaces(getVideoConfig(env), config.voiceId ?? '');
  return {
    config,
    quota: new QuotaStore(config),
    textSessions: new TextSessions({ onForget: (win) => video.release(win) }),
    video,
    suggestions: site.talk.suggestions ?? [],
    conversations: new ConversationTurns(),
    greeting: new GreetingCache(),
    // ANTHROPIC_BASE_URL (e.g. the local mock) is read by the SDK itself.
    client: config.anthropicApiKey ? new Anthropic({ apiKey: config.anthropicApiKey, maxRetries: 1, timeout: 30_000 }) : undefined,
  };
}

/** The shared runtime, created from process.env on first use. */
export function runtime(): TalkRuntime {
  const holder = globalThis as Holder;
  return (holder[KEY] ??= createRuntime());
}

/** Replaces (or, with no argument, clears) the shared runtime. For tests. */
export function setRuntime(rt?: TalkRuntime): void {
  const holder = globalThis as Holder;
  if (rt) holder[KEY] = rt;
  else delete holder[KEY];
}
