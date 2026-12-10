/**
 * Structured data (schema.org, as JSON-LD) for every page: who he is, where he
 * works (if anywhere) and has worked, what he founded and makes, and where else he is. Search engines and
 * AI tools read it; nothing of it is drawn. All of it comes from
 * persona/site.yaml, so it says what the pages say and no more.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isTodo, site, type SiteData } from './site';

type Node = Record<string, unknown>;

/** A photograph of you (public/me.jpg), named in the data once it is there. */
export const PORTRAIT = '/me.jpg';
const hasPortrait = () => fs.existsSync(path.join(process.cwd(), 'public', PORTRAIT));

/** The profiles that are him elsewhere: not a mailbox, not a booking page. */
function sameAs(data: SiteData): string[] {
  return data.profile.links.map((l) => l.url).filter((url) => /^https:\/\/((www\.)?(x|twitter|linkedin|github)\.com)\//.test(url));
}

/** "2020-06" stays; "TODO" and nothing are left out. */
const when = (value: string | undefined) => (value && !isTodo(value) ? value : undefined);
const link = (url: string | undefined) => (url && !isTodo(url) ? url : undefined);
/** Without the keys that have nothing to say. */
const tidy = (node: Node): Node => Object.fromEntries(Object.entries(node).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)));

/**
 * The graph for a page of the site at `origin` (no trailing slash). `page`:
 * the page's own address and name; the About page is marked as his profile.
 */
export function siteGraph(origin: string, page: { url: string; name: string; about?: boolean }, data: SiteData = site): Node {
  const { profile } = data;
  const person = { '@id': `${origin}/#person` };
  const email = profile.links.find((l) => l.url.startsWith('mailto:'))?.url.slice(7);
  const job = data.now.find((i) => !i.hidden && !i.placeholder);
  // Where he worked: each past job with a role and a real link (not a company he founded and sold),
  // as a role he had there (schema.org's Role: the organisation, his title and the dates).
  const jobs = data.past
    .filter((i) => !i.hidden && !i.placeholder && i.role && link(i.url) && i.tag !== 'Sold')
    .map((i) =>
      tidy({
        '@type': 'OrganizationRole',
        alumniOf: tidy({ '@type': 'Organization', name: i.title, url: link(i.url), description: i.description }),
        roleName: i.role,
        startDate: when(i.start),
        endDate: when(i.end),
      }),
    );

  const nodes: Node[] = [
    tidy({
      '@type': 'Person',
      ...person,
      name: profile.name,
      url: `${origin}/`,
      image: hasPortrait() ? `${origin}${PORTRAIT}` : undefined,
      description: profile.about || profile.description,
      jobTitle: profile.role,
      // Where he works now: the first thing under "Now" (nothing there: no employer).
      worksFor: job ? tidy({ '@type': 'Organization', name: job.title, url: link(job.url), description: job.description }) : undefined,
      alumniOf: jobs,
      email,
      sameAs: sameAs(data),
      mainEntityOfPage: `${origin}/about/`,
    }),
    tidy({
      '@type': 'WebSite',
      '@id': `${origin}/#website`,
      url: `${origin}/`,
      name: profile.name,
      description: profile.description,
      author: person,
      inLanguage: 'en',
    }),
    // What he founded and has since left or sold: an organisation with him as its founder.
    ...data.past
      .filter((i) => !i.hidden && !i.placeholder && i.tag === 'Sold')
      .map((i) => tidy({ '@type': 'Organization', name: i.title, url: link(i.url), description: i.description, foundingDate: when(i.start), founder: person })),
    // What he makes on the side.
    ...data.side
      .filter((i) => !i.hidden && !isTodo(i.title) && link(i.url))
      .map((i) => tidy({ '@type': 'WebSite', name: i.title, url: i.url, description: i.description, creator: person })),
    tidy({
      '@type': page.about ? 'ProfilePage' : 'WebPage',
      '@id': `${page.url}#page`,
      url: page.url,
      name: page.name,
      isPartOf: { '@id': `${origin}/#website` },
      about: person,
      ...(page.about ? { mainEntity: person } : {}),
    }),
  ];
  return { '@context': 'https://schema.org', '@graph': nodes };
}

/** For a <script type="application/ld+json">: no "<" that could end the element early. */
export function jsonLd(graph: Node): string {
  return JSON.stringify(graph).replace(/</g, '\\u003c');
}

/** The first sentences of `text` that fit in a search result (about 160 characters); at least the first. */
export function snippet(text: string, max = 165): string {
  const sentences = text.split(/(?<=[.!?])\s+/);
  let out = sentences[0] ?? '';
  for (const s of sentences.slice(1)) {
    if (out.length + 1 + s.length > max) break;
    out += ` ${s}`;
  }
  return out;
}

/** "@yourhandle", from the link to X ('' without one). */
export function xHandle(data: SiteData = site): string {
  const url = data.profile.links.find((l) => /^https:\/\/(www\.)?(x|twitter)\.com\//.test(l.url))?.url;
  const handle = url?.split('/').filter(Boolean).at(-1);
  return handle ? `@${handle}` : '';
}
