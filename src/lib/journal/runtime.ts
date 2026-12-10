/**
 * Process-wide journal state: config, the store and the write limits. Lives on
 * globalThis, like the talk runtime, so every route chunk shares one store and
 * one write queue.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { runtime as talkRuntime } from '../talk/runtime';
import { getJournalConfig, type JournalConfig } from './config';
import { Pace, WriteLimits } from './limits';
import { JournalStore } from './store';

export interface JournalRuntime {
  config: JournalConfig;
  store: JournalStore;
  limits: WriteLimits;
  /** How fast one visitor may save (a note saves itself as it is written). */
  pace: Pace;
  /** Auto mode: the pass that has Claude read the notes that have been left alone long enough, while one is running. */
  settling?: Promise<void>;
  /** Resolves once the limits have been seeded from the file. */
  ready: Promise<void>;
  /** The Anthropic client (shared with Talk), undefined without ANTHROPIC_API_KEY. */
  client: () => Anthropic | undefined;
  model: () => string;
  allowedOrigins: () => string[];
  trustProxyHops: () => number;
  clientIpHeader: () => string | undefined;
  /** What the per-IP tags are keyed with: the server's session secret, so only this server can make them. */
  ipKey: () => string;
}

const KEY = Symbol.for('site.journal.runtime');
type Holder = { [KEY]?: JournalRuntime };

export const journalLog = (e: object) => console.log(JSON.stringify({ scope: 'journal', ...e }));

export function createJournalRuntime(env: Record<string, string | undefined> = process.env, overrides: Partial<Pick<JournalRuntime, 'client'>> = {}): JournalRuntime {
  const config = getJournalConfig(env);
  const store = new JournalStore(config.dir, { maxEntries: config.maxStored, log: journalLog });
  const limits = new WriteLimits(config);
  const ready = store
    .all()
    .then((entries) => limits.seed(entries))
    .catch(() => {});
  return {
    config,
    store,
    limits,
    // The page saves a few times a minute at most; three times that is still nobody's file filling up.
    pace: new Pace({ max: 40, windowMs: 60_000 }),
    ready,
    client: overrides.client ?? (() => talkRuntime().client),
    model: () => talkRuntime().config.claudeModel,
    allowedOrigins: () => talkRuntime().config.allowedOrigins,
    trustProxyHops: () => talkRuntime().config.trustProxyHops,
    clientIpHeader: () => talkRuntime().config.clientIpHeader,
    ipKey: () => talkRuntime().config.sessionSecret ?? 'journal',
  };
}

export function journalRuntime(): JournalRuntime {
  const holder = globalThis as Holder;
  return (holder[KEY] ??= createJournalRuntime());
}

/** Replaces (or clears) the shared runtime. For tests. */
export function setJournalRuntime(rt?: JournalRuntime): void {
  const holder = globalThis as Holder;
  if (rt) holder[KEY] = rt;
  else delete holder[KEY];
}
