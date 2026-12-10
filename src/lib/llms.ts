/**
 * /llms.txt (https://llmstxt.org): an H1, a short summary, then lists of links.
 * Everything in it is already on the site: the summary and the projects come
 * from persona/site.yaml, and the pages are the public routes.
 */
import { snippet } from './schema';
import { hasArchive, href, miniHref, site as live, visible, visibleMinis, type SiteData } from './site';

const line = (title: string, url: string, note?: string) => {
  const text = note?.replace(/\s+/g, ' ').trim();
  return text ? `- [${title}](${url}): ${text}` : `- [${title}](${url})`;
};

/** The file served at /llms.txt for the site at `origin` (no trailing slash). */
export function llmsTxt(data: SiteData = live, origin = data.profile.url, archive = hasArchive): string {
  const root = origin.replace(/\/$/, '');
  const summary = (data.profile.about || data.profile.description).replace(/\s+/g, ' ').trim();
  const pages = [
    line('Home', `${root}/`, data.profile.description),
    line('About', `${root}/about/`, data.profile.about ? snippet(data.profile.about) : data.profile.bio),
    ...(archive ? [line(data.archive.label, `${root}/archive/`, data.archive.description)] : []),
    line('Fun', `${root}/fun/`, `Small 3D toys by ${data.profile.name}. Tap one to play.`),
    ...visibleMinis(data.fun).flatMap((mini) => {
      const path = miniHref(mini);
      return path ? [line(mini.title, `${root}${path}`, mini.description)] : [];
    }),
  ];
  // Same projects as the About page and the structured data: a real link, or it is left out.
  const projects = visible(data.side).flatMap((item) => {
    const url = href(item);
    return url ? [line(item.title, url, item.description)] : [];
  });
  return [`# ${data.profile.name}`, '', `> ${summary}`, '', '## Pages', '', ...pages, '', '## Projects', '', ...projects, ''].join('\n');
}
