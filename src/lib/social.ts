/**
 * Which logo a profile link gets (src/components/SocialIcon.astro), from its
 * URL's host or, failing that, its label. Anything unknown gets a plain link
 * icon, so a new entry in site.yaml just works.
 */

export type SocialKind = 'email' | 'x' | 'linkedin' | 'github' | 'rss' | 'calendar' | 'link';

const HOSTS: Record<string, SocialKind> = {
  'x.com': 'x',
  'twitter.com': 'x',
  'linkedin.com': 'linkedin',
  'github.com': 'github',
  'calendly.com': 'calendar',
  'cal.com': 'calendar',
};

const LABELS: Record<string, SocialKind> = {
  email: 'email',
  'e-mail': 'email',
  mail: 'email',
  x: 'x',
  twitter: 'x',
  linkedin: 'linkedin',
  github: 'github',
  rss: 'rss',
  feed: 'rss',
  calendly: 'calendar',
  calendar: 'calendar',
  'book a call': 'calendar',
};

function host(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^(www|mobile|m)\./, '');
  } catch {
    return undefined;
  }
}

export function socialKind(url: string, label = ''): SocialKind {
  if (/^mailto:/i.test(url)) return 'email';
  const h = host(url);
  if (h) {
    for (const [domain, kind] of Object.entries(HOSTS)) if (h === domain || h.endsWith(`.${domain}`)) return kind;
  }
  if (/\/(rss|feed|atom)(\.xml)?\/?$/i.test(url)) return 'rss';
  return LABELS[label.trim().toLowerCase()] ?? 'link';
}
