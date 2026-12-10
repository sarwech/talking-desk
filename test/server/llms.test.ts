/**
 * /llms.txt (src/lib/llms.ts): the llms.txt convention, filled from site.yaml
 * and the public routes. Nothing here is a fact the pages do not already state.
 */
import { describe, expect, it } from 'vitest';
import { llmsTxt } from '../../src/lib/llms';
import { href, miniHref, site, visible, visibleMinis } from '../../src/lib/site';

const text = llmsTxt();
const lines = text.split('\n');

describe('llms.txt', () => {
  it('is an H1, a summary, then lists of links', () => {
    expect(lines[0]).toBe('# Sarwech Shar');
    expect(lines[1]).toBe('');
    expect(lines[2]?.startsWith('> ')).toBe(true);
    expect(text.indexOf('## Pages')).toBeLessThan(text.indexOf('## Projects'));
    expect(text.endsWith('\n')).toBe(true);
    // No heading between the summary and the first list.
    expect(text.split('\n').filter((l) => l.startsWith('#')).map((l) => l.replace(/:.*$/, ''))).toEqual(['# Sarwech Shar', '## Pages', '## Projects']);
  });

  it('summarises him as an AI Growth Engineer in London, once at VEED, and the company he co-founded', () => {
    const summary = lines[2] ?? '';
    expect(summary).toBe(`> ${site.profile.about}`);
    expect(summary).toMatch(/^> Sarwech Shar is an AI Growth Engineer/);
    expect(summary).toMatch(/was a growth engineer at VEED, an AI video creation platform, from March 2025 to December 2026/);
    expect(summary).toMatch(/London/);
    expect(summary).toMatch(/co-founded Nocodelytics/);
    expect(summary).toMatch(/acquired in 2023/);
    expect(text).toMatch(/AI Growth Engineer/);
    // His own title is always "AI Growth Engineer"; "growth engineer" only for the job at VEED.
    expect(text.replace(/growth engineer at VEED/g, '')).not.toMatch(/growth engineer/);
    expect(text).not.toMatch(/redundan|reorg|laid off/i);
    expect(text).not.toMatch(/SEO|search engine optimi/i);
  });

  it('links the public pages, and not the lab, the teaser, the queue or the API', () => {
    for (const path of ['/', '/about/', '/fun/', '/fun/loops/', '/fun/podcasts/', '/fun/journal/']) {
      expect(text, path).toContain(`](https://sarwech.com${path})`);
    }
    // No old posts in this persona: no archive. With some, it is listed under its own name.
    expect(text).not.toContain('/archive/');
    expect(llmsTxt(site, 'https://sarwech.com', true)).toContain('- [Archive](https://sarwech.com/archive/)');
    expect(text).toContain(`Small 3D toys by ${site.profile.name}. Tap one to play.`);
    for (const mini of visibleMinis().filter((m) => miniHref(m))) {
      expect(text).toContain(`- [${mini.title}](https://sarwech.com${miniHref(mini)}): ${mini.description}`);
    }
    expect(text).not.toMatch(/\/lab\/|\/soon\/|\/api\/|\/llm\/|journal\/admin/);
  });

  it('lists every side project from the site data, Birdbanner included, and no other', () => {
    const listed = [...text.slice(text.indexOf('## Projects')).matchAll(/^- \[([^\]]+)\]\(([^)]+)\): (.+)$/gm)].map((m) => ({ title: m[1], url: m[2], description: m[3] }));
    const projects = visible(site.side).flatMap((item) => {
      const url = href(item);
      return url ? [{ title: item.title, url, description: item.description }] : [];
    });
    expect(listed).toEqual(projects);
    expect(listed.at(-1)).toEqual({
      title: 'Birdbanner',
      url: 'https://www.producthunt.com/products/birdbanner',
      description: 'Make a Twitter banner in seconds. #3 Day Rank on Product Hunt, launched February 2nd, 2024.',
    });
  });
});
