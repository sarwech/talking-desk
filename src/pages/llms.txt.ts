/**
 * /llms.txt, prerendered with the rest of the site. The Node server
 * (server.mjs, via the static handler) serves the file as text/plain.
 */
import type { APIRoute } from 'astro';
import { llmsTxt } from '../lib/llms';
import { site } from '../lib/site';

export const prerender = true;

export const GET: APIRoute = ({ site: origin }) => {
  const root = new URL(origin ?? site.profile.url).origin;
  return new Response(llmsTxt(site, root), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
