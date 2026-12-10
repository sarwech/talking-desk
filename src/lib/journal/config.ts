/**
 * Settings for the travel journal guestbook (/fun/journal/), read from
 * environment variables. See .env.example → "Journal".
 */
import path from 'node:path';

export type Moderation = 'open' | 'queue' | 'auto';

export interface JournalConfig {
  /** Where journal.json lives. On a host whose disk is wiped on every deploy, this must be on a persistent volume. */
  dir: string;
  /** JOURNAL_DIR is set (rather than the default folder, which a deploy wipes). */
  dirSet: boolean;
  /**
   * open (the default): every note that passed the filter goes up once it has been left alone for
   * five minutes, drawings too; the owner reviews them afterwards. queue: every note waits for
   * approval. auto: notes Claude says are fine go up, the rest wait.
   */
  moderation: Moderation;
  /** Admin bearer token; the admin routes answer 503 without one. */
  adminToken?: string;
  /** New entries per IP per 24 h. */
  perIpDaily: number;
  /** New entries per server per 24 h. */
  dailyCap: number;
  /** Entries kept in the file, pending and published together. */
  maxStored: number;
}

type Env = Record<string, string | undefined>;

export const DEFAULT_DIR = './data/journal';

function str(env: Env, key: string): string | undefined {
  const v = env[key]?.trim();
  return v ? v : undefined;
}

function count(env: Env, key: string, fallback: number): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function moderation(raw: string | undefined): Moderation {
  const v = raw?.toLowerCase();
  return v === 'queue' || v === 'auto' ? v : 'open';
}

export function getJournalConfig(env: Env = process.env, cwd = process.cwd()): JournalConfig {
  return {
    dir: path.resolve(cwd, str(env, 'JOURNAL_DIR') ?? DEFAULT_DIR),
    dirSet: !!str(env, 'JOURNAL_DIR'),
    moderation: moderation(str(env, 'JOURNAL_MODERATION')),
    adminToken: str(env, 'JOURNAL_ADMIN_TOKEN'),
    perIpDaily: count(env, 'JOURNAL_PER_IP_DAILY', 3),
    dailyCap: count(env, 'JOURNAL_DAILY_CAP', 200),
    maxStored: count(env, 'JOURNAL_MAX_ENTRIES', 5000),
  };
}
