/**
 * Production entry point: serves the built Astro site (prerendered pages plus
 * the on-demand talk API routes) through the Node adapter's handler, adding
 * compression, security headers, a fast /healthz, a graceful shutdown and,
 * while the site is not ready to be seen, the curtain (teaser.mjs).
 *
 *   npm run build && node server.mjs      # PORT / HOST, default 8080 / 0.0.0.0
 *   TEASER=off node server.mjs            # the site itself, whatever teaser.json says
 */
import fs from 'node:fs';
import http from 'node:http';
import compression from 'compression';
import { COOKIE, COOKIE_MAX_AGE, RETRY_AFTER, decide, readTeaser } from './teaser.mjs';

// Stop the adapter from starting its own server when the entry is imported.
process.env.ASTRO_NODE_AUTOSTART = 'disabled';
const { handler } = await import('./dist/server/entry.mjs');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const SHUTDOWN_GRACE_MS = 10_000;

const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self' blob:",
    // The browser only ever talks to this server; ElevenLabs and Claude are called from here.
    "connect-src 'self' blob: data:",
    // Podcast artwork for /minis/radio/ comes from Apple's image CDN.
    "img-src 'self' data: blob: https://*.mzstatic.com",
    // The radio plays episodes straight from their podcast hosts, which reach the audio through
    // ad-tracking redirect chains (podtrac, chartable, megaphone…) that no fixed list covers.
    "media-src 'self' blob: data: https:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    // Frames: this site's own pages (the home page opens a toy in place, in a frame), and
    // YouTube's no-cookie player for the trailers on the home page's TV. Nothing else.
    "frame-src 'self' https://www.youtube-nocookie.com",
    // And only this site may frame its pages.
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '),
  // The same as frame-ancestors, for browsers that only know this one.
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

// Streams must reach the client as they're written; gzip would buffer them.
const STREAMING = /^\s*(?:text\/event-stream|application\/x-ndjson)\b/i;
const compress = compression({
  filter: (req, res) => !STREAMING.test(String(res.getHeader('content-type') ?? '')) && compression.filter(req, res),
});

// The curtain: is it down, and what is shown in front of it (the page the build made at /soon/).
const TEASER = readTeaser();
const TEASER_PAGE = (() => {
  try {
    return fs.readFileSync(new URL('./dist/client/soon/index.html', import.meta.url));
  } catch {
    return Buffer.from('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Still cooking</title><p>Still cooking. Come back soon.</p>');
  }
})();

/**
 * Answers a request the curtain did not let through (teaser.mjs, `decide`): the teaser page, a
 * plain no, or the cookie being left or taken away on the way to where the request was going.
 */
function curtain(req, res, verdict) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Cookie');
  const head = req.method === 'HEAD';
  if (verdict.action === 'unlock' || verdict.action === 'lock') {
    // Behind the host's proxy the visitor's connection is always https; plain http is this machine, testing.
    const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
    const cookie = verdict.action === 'unlock' ? `${COOKIE}=${verdict.key}; Max-Age=${COOKIE_MAX_AGE}` : `${COOKIE}=; Max-Age=0`;
    res.writeHead(302, { Location: verdict.location, 'Set-Cookie': `${cookie}; Path=/; HttpOnly; SameSite=Lax${secure}` });
    res.end();
    return;
  }
  if (verdict.action === 'deny') {
    const api = verdict.status === 403;
    res.writeHead(verdict.status, { 'Content-Type': api ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' });
    res.end(head ? undefined : api ? '{"reason":"soon"}' : 'Not found');
    return;
  }
  res.statusCode = verdict.status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Anywhere but the front door it is "not now": machines are told when to look again.
  if (verdict.status === 503) res.setHeader('Retry-After', String(RETRY_AFTER));
  compress(req, res, () => res.end(head ? undefined : TEASER_PAGE));
}

const API = /^\/(?:api|llm)\//;
// The home page's photographs and the book covers carry a hash of their source in their address
// (?v=…, src/lib/site.ts): a new picture has a new address, so browsers may keep these for good.
const VERSIONED = /^\/office\/(?:books\/)?[\w.-]+\?v=[0-9a-f]{8}$/;

/**
 * With `trailingSlash: 'always'` Astro redirects "/llm/v1/chat/completions" to
 * ".../completions/" (301, or 308 for POST). ElevenLabs posts to the bare path
 * and doesn't follow redirects, so API paths get the slash added internally.
 */
function withApiSlash(url) {
  const cut = url.search(/[?#]/);
  const path = cut < 0 ? url : url.slice(0, cut);
  if (!API.test(path) || path.endsWith('/') || /\.[^/]+$/.test(path)) return url;
  return `${path}/${cut < 0 ? '' : url.slice(cut)}`;
}

/**
 * Node holds the status line and headers back until the first body write. A
 * type-mode answer's first line waits for Claude and TTS, so send the headers
 * of a stream at once: the browser's fetch() resolves and can show "thinking".
 */
function flushStreamingHeaders(res) {
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    const result = writeHead.apply(this, args);
    if (STREAMING.test(String(this.getHeader('content-type') ?? ''))) this.flushHeaders();
    return result;
  };
}

let draining = false;
/** Responses in flight per socket, so a shutdown can close every socket with none. */
const inFlight = new Map();

// Stalled requests are looked for this often (Node's default is every 30 s).
const server = http.createServer({ connectionsCheckingInterval: 10_000 }, (req, res) => {
  const socket = req.socket;
  inFlight.set(socket, (inFlight.get(socket) ?? 0) + 1);
  res.once('close', () => {
    const left = (inFlight.get(socket) ?? 1) - 1;
    inFlight.set(socket, left);
    if (draining && left === 0) socket.destroy();
  });

  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  if (draining) res.setHeader('Connection', 'close');

  const url = req.url ?? '/';
  if (url === '/healthz' || url.startsWith('/healthz?')) {
    res.writeHead(draining ? 503 : 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(draining ? 'draining' : 'ok');
    return;
  }

  const verdict = decide({ method: req.method, url, cookie: req.headers.cookie }, TEASER);
  if (verdict.action !== 'pass') {
    curtain(req, res, verdict);
    return;
  }
  // While the curtain is down, what a page is depends on who asks. (Said of pages and the API only:
  // on a file it would make the owner's browser fetch every photograph again whenever a cookie changed.)
  if (TEASER.on && !/\.[A-Za-z0-9]+$/.test(url.split(/[?#]/)[0])) res.setHeader('Vary', 'Cookie');
  // The teaser at its own address is nobody's search result.
  if (/^\/soon\/?(?:[?#]|$)/.test(url)) res.setHeader('X-Robots-Tag', 'noindex');

  req.url = withApiSlash(url);
  // Routes set their own Cache-Control; this is the default for everything else.
  // (The adapter marks /_astro/* immutable; HTML revalidates so deploys show up at once;
  // the home page's photographs are versioned by their own hash.)
  res.setHeader('Cache-Control', API.test(req.url) ? 'no-store' : VERSIONED.test(req.url) ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate');
  flushStreamingHeaders(res);

  compress(req, res, (err) => {
    if (err) {
      res.statusCode = 500;
      res.end('Internal Server Error');
      return;
    }
    handler(req, res);
  });
});

// Hosts' proxies (Railway's, for one) keep idle connections open longer than Node's 5 s default;
// closing first can turn a reused connection into a 502.
server.keepAliveTimeout = 65_000;
// A request must arrive in this long: its headers, then all of its body (the largest is one
// spoken utterance, 800 KB). Node's default lets a stalled upload hold its connection, and what
// was buffered of it, for five minutes. The talk routes give up on a body sooner still (http.ts).
// Both clocks run only while a request is being received: an idle keep-alive connection and a
// long NDJSON or SSE response are not affected.
server.headersTimeout = 20_000;
server.requestTimeout = 40_000;

server.on('connection', (socket) => {
  inFlight.set(socket, 0);
  socket.once('close', () => inFlight.delete(socket));
});

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({ scope: 'server', event: 'listening', host: HOST, port: PORT, teaser: TEASER.on, teaserKey: !!TEASER.keyHash }));
});

function shutdown(signal) {
  if (draining) return;
  draining = true;
  console.log(JSON.stringify({ scope: 'server', event: 'shutdown', signal }));
  // Stop accepting; let in-flight responses (talk streams included) finish, up to the grace period.
  // Every other socket closes now: idle keep-alives, and preconnected ones that never sent a
  // request (Node's closeIdleConnections() leaves those open). Busy ones close as they finish.
  server.close(() => process.exit(0));
  for (const [socket, busy] of inFlight) if (busy === 0) socket.destroy();
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, SHUTDOWN_GRACE_MS).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
