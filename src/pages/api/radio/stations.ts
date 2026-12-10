/**
 * GET /api/radio/stations: the radio's stations (/fun/podcasts/), each with its
 * artwork and the episode it plays, read from the shows' RSS feeds here on the
 * server and cached in memory (src/lib/radio/feeds.ts).
 */
import type { APIRoute } from 'astro';
import { json, methodNotAllowed } from '../../../lib/talk/http';
import { createRadio } from '../../../lib/radio/feeds';
import { STATIONS } from '../../../lib/radio/stations';

export const prerender = false;

const radio = createRadio(STATIONS, {
  log: (event, detail) => console.log(JSON.stringify({ scope: 'radio', event, ...detail })),
});

export const GET: APIRoute = async () => {
  const stations = await radio.list();
  const ready = stations.every((s) => s.episode);
  // Browsers and the CDN may keep a full answer a few minutes; a partial one (feeds still loading) not at all.
  const res = json(200, { stations });
  if (ready) res.headers.set('cache-control', 'public, max-age=300, stale-while-revalidate=3600');
  return res;
};

export const HEAD: APIRoute = (context) => GET(context);

export const ALL: APIRoute = () => methodNotAllowed(['GET', 'HEAD']);
