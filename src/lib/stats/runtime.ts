/** The stats store for this process (src/lib/stats/store.ts), and the key to the stats page. */
import { createHash, timingSafeEqual } from 'node:crypto';
import saved from '../../data/stats.json';
import { StatsStore, statsDir } from './store';

let store: StatsStore | undefined;
export const statsStore = (): StatsStore => (store ??= new StatsStore(statsDir(process.env)));

const HASH = /^[0-9a-f]{64}$/;

/** Whether `key` opens /stats: its SHA-256 is STATS_KEY_HASH, or else the hash in src/data/stats.json. */
export function statsKeyOpens(key: string | null): boolean {
  const env = process.env.STATS_KEY_HASH?.trim().toLowerCase();
  const hash = env && HASH.test(env) ? env : HASH.test(saved.keyHash) ? saved.keyHash : '';
  if (!hash || !key || key.length < 16 || key.length > 128) return false;
  return timingSafeEqual(Buffer.from(createHash('sha256').update(key).digest('hex'), 'hex'), Buffer.from(hash, 'hex'));
}
