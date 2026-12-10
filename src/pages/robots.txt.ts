/**
 * /robots.txt, prerendered: everything may be crawled, and the sitemap is at the site's own address
 * (persona/site.yaml → profile.url, or SITE_URL).
 */
import type { APIRoute } from 'astro';
import { site } from '../lib/site';

export const prerender = true;

export const GET: APIRoute = ({ site: origin }) => {
  const root = new URL(origin ?? site.profile.url).origin;
  return new Response(`User-agent: *\nAllow: /\n\nSitemap: ${root}/sitemap-index.xml\n`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
