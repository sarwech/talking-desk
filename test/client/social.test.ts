import { describe, expect, it } from 'vitest';
import { socialKind } from '../../src/lib/social';

describe('socialKind', () => {
  it('knows the profile links by host', () => {
    expect(socialKind('mailto:someone@example.com', 'Email')).toBe('email');
    expect(socialKind('https://x.com/someone', 'X')).toBe('x');
    expect(socialKind('https://twitter.com/someone', 'Twitter')).toBe('x');
    expect(socialKind('https://www.linkedin.com/in/someone', 'LinkedIn')).toBe('linkedin');
    expect(socialKind('https://uk.linkedin.com/in/someone', 'Profile')).toBe('linkedin');
    expect(socialKind('https://github.com/someone', 'Code')).toBe('github');
    expect(socialKind('/rss.xml', 'RSS')).toBe('rss');
  });

  it('falls back to the label, then a plain link', () => {
    expect(socialKind('https://gh.example.com/me', 'GitHub')).toBe('github');
    expect(socialKind('https://notx.com/me', 'Blog')).toBe('link');
    expect(socialKind('https://bsky.app/profile/me', 'Bluesky')).toBe('link');
    expect(socialKind('not a url', '')).toBe('link');
  });
});
