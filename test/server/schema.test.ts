/**
 * The structured data every page carries (src/lib/schema.ts): it says what
 * site.yaml says about him, and nothing a page does not back up.
 */
import { describe, expect, it } from 'vitest';
import { jsonLd, PORTRAIT, siteGraph, snippet, xHandle } from '../../src/lib/schema';
import { rawSite, readSite, site, type SiteData } from '../../src/lib/site';
import { existsSync } from 'node:fs';

const ORIGIN = 'https://sarwech.com';
const home = { url: `${ORIGIN}/`, name: site.profile.title };
type Node = Record<string, any>;
const nodes = (data: SiteData = site, page = home) => (siteGraph(ORIGIN, page, data) as { '@graph': Node[] })['@graph'];
const variant = (edit: (doc: any) => void): SiteData => {
  const doc = structuredClone(rawSite()) as any;
  edit(doc);
  return readSite(doc);
};

describe('structured data', () => {
  it('says who he is: name, job, employer, where else he is', () => {
    const graph = siteGraph(ORIGIN, home) as Node;
    expect(graph['@context']).toBe('https://schema.org');
    const person = nodes().find((n) => n['@type'] === 'Person')!;
    expect(person).toMatchObject({
      '@id': 'https://sarwech.com/#person',
      name: 'Sarwech Shar',
      url: 'https://sarwech.com/',
      jobTitle: 'AI Growth Engineer',
      email: 'hello@sarwech.com',
      mainEntityOfPage: 'https://sarwech.com/about/',
    });
    // No employer now; VEED (and Lightful) as roles he had, with his title and dates there.
    expect(person.worksFor).toBeUndefined();
    expect(person.alumniOf).toEqual([
      {
        '@type': 'OrganizationRole',
        alumniOf: { '@type': 'Organization', name: 'VEED', url: 'https://www.veed.io', description: 'AI video creation platform.' },
        roleName: 'Growth engineer',
        startDate: '2025-03',
        endDate: '2026-12',
      },
      {
        '@type': 'OrganizationRole',
        alumniOf: { '@type': 'Organization', name: 'Lightful', url: 'https://lightful.com', description: 'Taught myself to code and moved from analysis into engineering.' },
        roleName: 'Business analyst, then junior developer',
        startDate: '2017-09',
        endDate: '2020-03',
      },
    ]);
    // His profiles, not a booking page or a mailbox.
    expect(person.sameAs).toEqual(['https://x.com/starwardshar', 'https://www.linkedin.com/in/sarwech', 'https://github.com/sarwech']);
    // In words a tool can quote: by name, leading with VEED and Nocodelytics.
    expect(person.description).toBe(site.profile.about);
    expect(person.description).toMatch(/^Sarwech Shar is an AI Growth Engineer/);
    expect(person.description).toMatch(/was a growth engineer at VEED, an AI video creation platform, from March 2025 to December 2026/);
    expect(person.description).toMatch(/Nocodelytics.*acquired in 2023/);
    // The portrait, once there is one (public/me.jpg), is a file the site serves; without it, none is named.
    const portrait = existsSync(new URL(`../../public${PORTRAIT}`, import.meta.url));
    expect(person.image).toBe(portrait ? `https://sarwech.com${PORTRAIT}` : undefined);
  });

  it('what he founded and sold, and what he makes on the side, point back at him', () => {
    const all = nodes();
    const founded = all.filter((n) => n['@type'] === 'Organization');
    expect(founded).toEqual([
      { '@type': 'Organization', name: 'Nocodelytics', url: 'https://www.nocodelytics.com', description: 'Analytics for Webflow sites, co-founded with Florian Herrengt.', foundingDate: '2020-06', founder: { '@id': 'https://sarwech.com/#person' } },
    ]);
    const made = all.filter((n) => n['@type'] === 'WebSite' && n.creator);
    expect(made.map((n) => n.name)).toEqual(['Space Bandits', 'Supareels', 'imagetogif', 'MacGamesList', 'Birdbanner']);
    expect(made.at(-1)).toMatchObject({
      name: 'Birdbanner',
      url: 'https://www.producthunt.com/products/birdbanner',
      description: 'Make a Twitter banner in seconds. #3 Day Rank on Product Hunt, launched February 2nd, 2024.',
      creator: { '@id': 'https://sarwech.com/#person' },
    });
    expect(made.every((n) => n.creator['@id'] === 'https://sarwech.com/#person' && /^https:\/\//.test(n.url))).toBe(true);
    // Lightful and VEED were jobs, not things he founded: they are roles he had (alumniOf), never organisations of his.
    expect(founded.map((n) => n.name)).not.toContain('Lightful');
    expect(founded.map((n) => n.name)).not.toContain('VEED');
  });

  it('each page is about him, and the About page is his profile', () => {
    const page = nodes().at(-1)!;
    expect(page).toEqual({ '@type': 'WebPage', '@id': 'https://sarwech.com/#page', url: 'https://sarwech.com/', name: site.profile.title, isPartOf: { '@id': 'https://sarwech.com/#website' }, about: { '@id': 'https://sarwech.com/#person' } });
    const about = nodes(site, { url: `${ORIGIN}/about/`, name: 'About · Sarwech Shar', about: true } as any).at(-1)!;
    expect(about).toMatchObject({ '@type': 'ProfilePage', url: 'https://sarwech.com/about/', mainEntity: { '@id': 'https://sarwech.com/#person' } });
  });

  it('says nothing it has no fact for', () => {
    // No money, no numbers of anyone's, no address.
    const text = JSON.stringify(siteGraph(ORIGIN, home));
    expect(text).not.toMatch(/revenue|salary|\$|£|address|telephone/i);
    // Hidden and placeholder items, TODO links and dates stay out.
    const sparse = variant((d) => {
      d.now = [];
      d.past.find((i: { title: string }) => i.title === 'Nocodelytics').hidden = true;
      d.side[0].url = 'TODO';
      d.profile.links = d.profile.links.filter((l: any) => l.label === 'Calendly');
      d.talk.outro.links = ['Calendly'];
    });
    const person = nodes(sparse)[0]!;
    expect(person.worksFor).toBeUndefined();
    expect(person.sameAs).toBeUndefined();
    expect(person.email).toBeUndefined();
    expect(nodes(sparse).some((n) => n['@type'] === 'Organization')).toBe(false);
    expect(nodes(sparse).filter((n) => n.creator).map((n) => n.name)).toEqual(['Supareels', 'imagetogif', 'MacGamesList', 'Birdbanner']);
  });

  it('is safe to put in a page', () => {
    expect(jsonLd({ name: 'a </script><script>alert(1)</script>' })).toBe('{"name":"a \\u003c/script>\\u003cscript>alert(1)\\u003c/script>"}');
    expect(JSON.parse(jsonLd(siteGraph(ORIGIN, home)))).toEqual(siteGraph(ORIGIN, home));
  });

  it('reads the X handle from the link, and cuts a description to what a search result shows', () => {
    expect(xHandle()).toBe('@starwardshar');
    expect(xHandle(variant((d) => (d.profile.links = d.profile.links.filter((l: any) => l.label !== 'X')) && (d.talk.outro.links = ['LinkedIn'])))).toBe('');
    const short = snippet(site.profile.about);
    expect(short).toBe('Sarwech Shar is an AI Growth Engineer in London who builds and grows AI products.');
    expect(short.length).toBeLessThanOrEqual(165);
    expect(snippet('One long sentence that goes on and on. Two.', 10)).toBe('One long sentence that goes on and on.');
  });
});

describe('site.yaml: the words search engines and AI tools get', () => {
  it('the title is AI Growth Engineer wherever it is written, and the description leads with AI products, VEED and Nocodelytics', () => {
    expect(site.profile.title).toBe('Sarwech Shar · AI Growth Engineer');
    expect(site.profile.role).toBe('AI Growth Engineer');
    // VEED is a past job now: nothing under Now, and his role there as he gave it.
    expect(site.now).toEqual([]);
    expect(site.past[0]).toMatchObject({ title: 'VEED', role: 'Growth engineer', start: '2025-03', end: '2026-12' });
    // His own title never in another case, in anything a visitor or a crawler reads ("growth engineer" is only the job at VEED).
    for (const text of [site.profile.title, site.profile.description, site.profile.about, site.profile.bio]) {
      expect(text).toMatch(/AI Growth Engineer/);
      expect(text.replace(/growth engineer at VEED/g, '')).not.toMatch(/growth engineer/);
      expect(text).not.toMatch(/\b(I'm|I am|He is|he's) (an? )?(AI )?growth engineer at VEED|at VEED, the AI video creation platform\. Co-founded/i);
    }
    expect(site.profile.description).toMatch(/^AI Growth Engineer in London\. I build and grow AI products: growth engineer at VEED until December 2026/);
    expect(site.profile.description).toMatch(/Nocodelytics, acquired in 2023/);
    expect(site.profile.description).toMatch(/AI products/);
    expect(site.profile.description).not.toMatch(/self-taught/i);
    expect(site.profile.description.length).toBeLessThanOrEqual(160);
  });

  it('the bio says only what the About page backs up', () => {
    const { about, bio } = site.profile;
    for (const text of [about, bio]) {
      expect(text).toMatch(/VEED/);
      expect(text).toMatch(/Nocodelytics/);
      expect(text.split(/(?<=[.!?])\s+/).length).toBeLessThanOrEqual(3);
      // Nothing about money or numbers of an employer's, and nothing about how a job ended.
      expect(text).not.toMatch(/\$|£|revenue|users|customers|ARR|MRR|conversion/i);
      expect(text).not.toMatch(/redundan|reorg|laid off|restructur/i);
    }
    // What it names is on the About page: where he worked, what he sold, a side project.
    expect(site.past.map((i) => i.title)).toContain('VEED');
    expect(site.past.find((i) => i.title === 'Nocodelytics')).toMatchObject({ tag: 'Sold', end: '2023-05' });
    expect(site.side.map((i) => i.title)).toContain('Space Bandits');
  });
});
