/**
 * POST /api/hit: one thing a visitor did (src/scripts/stats.ts). Kept as a line of the day's stats
 * (src/lib/stats/store.ts): no cookie, no address. Always 204, whatever happens to it.
 */
import type { APIRoute } from 'astro';
import { BOT_UA, dayOf, parseHit } from '../../lib/stats/store';
import { statsStore } from '../../lib/stats/runtime';
import { originAllowed } from '../../lib/talk/http';
import { runtime } from '../../lib/talk/runtime';

export const prerender = false;

const MAX_BODY = 2048;
/** No visitor does this much in a day: past it, a script is at work. */
const PER_DAY = 400;
const counts = new Map<string, number>();
let countsDay = '';

export const POST: APIRoute = async (context) => {
  const { request } = context;
  const done = new Response(null, { status: 204 });
  const store = statsStore();
  if (!store.enabled) return done;
  const agent = request.headers.get('user-agent') ?? '';
  if (!agent || BOT_UA.test(agent)) return done;
  // Only from this site's own pages.
  const from = request.headers.get('sec-fetch-site');
  if (from && from !== 'same-origin') return done;
  if (!originAllowed(request, runtime().config.allowedOrigins, { optional: true })) return done;
  const text = await request.text().catch(() => '');
  if (!text || text.length > MAX_BODY) return done;
  let hit: ReturnType<typeof parseHit> = null;
  try {
    hit = parseHit(JSON.parse(text));
  } catch {
    return done;
  }
  if (!hit) return done;

  const ts = Date.now();
  let address = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? '';
  if (!address) {
    try {
      address = context.clientAddress;
    } catch {
      address = '';
    }
  }
  const v = await store.visitor(address, agent, ts);
  const day = dayOf(ts);
  if (day !== countsDay) {
    counts.clear();
    countsDay = day;
  }
  const n = (counts.get(v) ?? 0) + 1;
  counts.set(v, n);
  if (n > PER_DAY) return done;
  await store.record({ ts, v, ...hit }).catch((err: Error) => console.warn(JSON.stringify({ scope: 'stats', event: 'write-failed', message: err.message })));
  return done;
};
