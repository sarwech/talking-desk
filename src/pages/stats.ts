/**
 * GET /stats/?key=…: the visits, for the owner only (the key's hash is in src/data/stats.json, or
 * STATS_KEY_HASH). Anyone else gets a plain 404. ?days= 1 to 90 (14 by default).
 */
import type { APIRoute } from 'astro';
import { summarise, type Summary } from '../lib/stats/store';
import { statsKeyOpens, statsStore } from '../lib/stats/runtime';

export const prerender = false;

const PRIVATE = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' };

const THINGS: Record<string, string> = { books: 'Books', radio: 'Radio', tv: 'TV', loops: 'Loop station', journal: 'Journal', about: 'About', laptop: 'Laptop' };
const ACTIONS: Record<string, string> = {
  ask: 'Opened the questions',
  question: 'Asked a question',
  heard: 'Heard an answer to the end',
  cut: 'Left during an answer',
  open: 'Opened something on the desk',
  station: 'Played a radio station',
  book: 'Opened a book on Goodreads',
  note: 'Wrote in the journal',
  unavailable: "Met a trailer that wouldn't play",
  menu: 'Opened the menu (⌘K)',
};

const esc = (s: string | number) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function table(head: string[], rows: (string | number)[][], empty = 'Nothing yet.'): string {
  if (!rows.length) return `<p class="empty">${empty}</p>`;
  return `<table><thead><tr>${head.map((h, i) => `<th${i ? ' class="n"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c, i) => `<td${i ? ' class="n"' : ''}>${esc(c)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

function page(s: Summary, days: number, key: string): string {
  const max = Math.max(1, ...s.days.map((d) => d.views));
  const range = [1, 7, 14, 30, 90]
    .map((d) => (d === days ? `<b>${d === 1 ? 'Today' : `${d} days`}</b>` : `<a href="/stats/?key=${encodeURIComponent(key)}&amp;days=${d}">${d === 1 ? 'Today' : `${d} days`}</a>`))
    .join(' · ');
  const bars = s.days
    .map((d) => `<tr><td>${esc(d.day)}</td><td class="n">${d.views}</td><td class="n">${d.visitors}</td><td class="bar"><i style="width:${Math.round((d.views / max) * 100)}%"></i></td></tr>`)
    .join('');
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Visits</title>
<style>
:root { color-scheme: light dark; --bg: #faf7f2; --fg: #1d1b26; --muted: #6d6874; --line: #e6e0d6; --bar: #e4572e; }
@media (prefers-color-scheme: dark) { :root { --bg: #16141c; --fg: #f3eee6; --muted: #a39dab; --line: #2c2834; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.45 system-ui, sans-serif; }
main { max-width: 56rem; margin: 0 auto; padding: 2rem 1rem 4rem; }
h1 { margin: 0 0 0.25rem; font-size: 1.5rem; } h2 { margin: 2.2rem 0 0.6rem; font-size: 1rem; }
.sub { margin: 0 0 1.5rem; color: var(--muted); } .sub a { color: inherit; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 0.75rem; }
.tile { padding: 0.9rem 1rem; border: 1px solid var(--line); border-radius: 12px; } .tile b { display: block; font-size: 1.8rem; } .tile span { color: var(--muted); }
.cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); gap: 0 2rem; }
table { width: 100%; border-collapse: collapse; } th, td { padding: 0.35rem 0.4rem; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
th { color: var(--muted); font-weight: 500; } .n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
td.bar { width: 40%; } td.bar i { display: block; height: 0.6rem; border-radius: 3px; background: var(--bar); min-width: 1px; }
.empty { color: var(--muted); }
</style></head><body><main>
<h1>Visits</h1>
<p class="sub">${range}. No cookies, no addresses: a visitor is counted once a day.</p>
<div class="tiles"><div class="tile"><b>${s.visitors}</b><span>visitors</span></div><div class="tile"><b>${s.views}</b><span>page views</span></div>${s.actions
    .filter((a) => a.name === 'question' || a.name === 'open')
    .map((a) => `<div class="tile"><b>${a.visitors}</b><span>${a.name === 'question' ? 'asked you something' : 'opened something on the desk'}</span></div>`)
    .join('')}</div>
<h2>By day</h2>
<table><thead><tr><th>Day</th><th class="n">Views</th><th class="n">Visitors</th><th></th></tr></thead><tbody>${bars}</tbody></table>
<div class="cols">
<section><h2>Where they came from</h2>${table(['Source', 'Views'], s.sources)}</section>
<section><h2>Devices</h2>${table(['Device', 'Visitors'], s.devices)}</section>
</div>
<h2>On the desk</h2>
${table(['', 'Times', 'Visitors'], s.actions.map((a) => [ACTIONS[a.name] ?? a.name, a.times, a.visitors]))}
<div class="cols">
<section><h2>What they opened</h2>${table(['', 'Times', 'Visitors'], s.opened.map(([k, t, v]) => [THINGS[k] ?? k, t, v]))}</section>
<section><h2>Pages</h2>${table(['Page', 'Views'], s.pages)}</section>
</div>
<h2>Questions</h2>
${table(['Question', 'Asked', 'Heard to the end', 'Left early'], s.questions.map((q) => [q.q, q.asked, q.heard, q.cut]))}
<div class="cols">
<section><h2>Radio stations played</h2>${table(['Station', 'Times'], s.stations)}</section>
<section><h2>Books opened on Goodreads</h2>${table(['Book', 'Times'], s.books)}</section>
</div>
<h2>Trailers that wouldn't play</h2>
${table(['Trailer', 'Times'], s.unavailable, 'None: every trailer played.')}
</main></body></html>`;
}

export const GET: APIRoute = async ({ url }) => {
  const key = url.searchParams.get('key');
  if (!statsKeyOpens(key)) return new Response('Not found', { status: 404, headers: { ...PRIVATE, 'content-type': 'text/plain; charset=utf-8' } });
  const days = Math.min(90, Math.max(1, Math.round(Number(url.searchParams.get('days')) || 14)));
  const s = summarise(await statsStore().read(days), days);
  return new Response(page(s, days, key!), { headers: { ...PRIVATE, 'content-type': 'text/html; charset=utf-8' } });
};
