// @ts-check
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { parse } from 'yaml';

/** Where your content is: persona/, or PERSONA_DIR (the tests build with test/fixtures/persona). */
const PERSONA = new URL(`${(process.env.PERSONA_DIR ?? 'persona').replace(/\/$/, '')}/`, new URL('./', import.meta.url));
import node from '@astrojs/node';
import sitemap from '@astrojs/sitemap';

/**
 * Old blog posts (persona/posts/<slug>/index.md) can keep their old addresses: a post's
 * `legacyPath` in its frontmatter becomes a redirect to /archive/<slug>/. Add any other
 * redirects you need to `redirects` below.
 */
function legacyRedirects() {
  const dir = new URL('posts/', PERSONA);
  /** @type {Record<string, string>} */
  const redirects = {};
  if (!fs.existsSync(dir)) return redirects;
  for (const slug of fs.readdirSync(dir)) {
    const file = new URL(`${slug}/index.md`, dir);
    if (!fs.existsSync(file)) continue;
    const match = fs.readFileSync(file, 'utf8').match(/^legacyPath:\s*(\S+)\s*$/m);
    if (match) redirects[match[1].replace(/\/$/, '')] = `/archive/${slug}/`;
  }
  return redirects;
}

/**
 * `trailingSlash: 'always'` makes "/api/talk/session" a redirect (prod) or a 404
 * (dev), but ElevenLabs posts to "/llm/v1/chat/completions" with no slash. API
 * paths get the slash added internally instead. Same rule as server.mjs, which
 * does this in production; this is the `astro dev` half.
 */
function apiTrailingSlash() {
  /** @param {string} url */
  const withSlash = (url) => {
    const cut = url.search(/[?#]/);
    const path = cut < 0 ? url : url.slice(0, cut);
    if (!/^\/(?:api|llm)\//.test(path) || path.endsWith('/') || /\.[^/]+$/.test(path)) return url;
    return `${path}/${cut < 0 ? '' : url.slice(cut)}`;
  };
  return {
    name: 'api-trailing-slash',
    /** @param {import('vite').ViteDevServer} server */
    configureServer(server) {
      // A request listener ahead of Vite's own, because Astro puts its trailing-slash middleware first.
      server.httpServer?.prependListener('request', (req) => {
        if (req.url) req.url = withSlash(req.url);
      });
    },
  };
}

/** Whether there are old posts (persona/posts/<slug>/index.md). */
function hasPosts() {
  const dir = new URL('posts/', PERSONA);
  return fs.existsSync(dir) && fs.readdirSync(dir).some((slug) => fs.existsSync(new URL(`${slug}/index.md`, dir)));
}

/** Where the site lives: SITE_URL, or persona/site.yaml → profile.url. */
function siteUrl() {
  if (process.env.SITE_URL) return process.env.SITE_URL;
  const persona = parse(fs.readFileSync(new URL('site.yaml', PERSONA), 'utf8'));
  return persona?.profile?.url ?? 'https://example.com';
}

export default defineConfig({
  site: siteUrl(),
  trailingSlash: 'always',
  redirects: legacyRedirects(),
  // /lab/ pages are dev-only (they 404 in production builds); the journal's queue is the owner's alone;
  // /soon/ is the teaser, which is not a page of the site.
  // With no old posts there is no archive either.
  integrations: [sitemap({ filter: (page) => !/^\/lab\/|^\/fun\/journal\/admin\/|^\/soon\//.test(new URL(page).pathname) && (hasPosts() || !/^\/archive\//.test(new URL(page).pathname)) })],
  // Pages stay prerendered; only the talk API routes (`prerender = false`)
  // run on the server. server.mjs wraps the adapter's handler.
  adapter: node({
    mode: 'standalone',
    // Routes enforce their own, much smaller limits; this is the backstop.
    bodySizeLimit: 1024 * 1024,
  }),
  // The adapter would otherwise enable file-backed sessions; nothing uses them.
  session: false,
  security: {
    // The talk routes check Origin against SITE_ORIGINS themselves, for every
    // content type. Astro's check only covers form-style bodies and, behind
    // a host's proxy, compares against the wrong origin (it doesn't trust Host).
    checkOrigin: false,
  },
  build: {
    // The stylesheet is small; inlining it saves a render-blocking request.
    inlineStylesheets: 'always',
  },
  vite: {
    plugins: [apiTrailingSlash()],
    // `@persona/site.yaml` and the like: your content, wherever PERSONA_DIR puts it.
    resolve: { alias: { '@persona': fileURLToPath(PERSONA).replace(/\/$/, '') } },
    build: {
      // The site's security policy (server.mjs) only runs scripts from its own files, so a small
      // page script must never be folded into the HTML, where the browser would refuse it.
      // Everything else keeps Vite's usual limit.
      assetsInlineLimit: (file) => (/\.[cm]?js$/.test(file) ? false : undefined),
    },
  },
});
