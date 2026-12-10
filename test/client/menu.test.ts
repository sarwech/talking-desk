import { describe, expect, it } from 'vitest';
import {
  isMenuShortcut,
  isTyping,
  matches,
  normalize,
  otherTheme,
  shortcutLabel,
  step,
  talkHref,
  type KeyLike,
} from '../../src/scripts/menu';

const key = (k: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe('isMenuShortcut', () => {
  it('opens on ⌘K and Ctrl+K, even while typing', () => {
    expect(isMenuShortcut(key('k', { metaKey: true }), false)).toBe(true);
    expect(isMenuShortcut(key('k', { ctrlKey: true }), false)).toBe(true);
    expect(isMenuShortcut(key('K', { metaKey: true }), true)).toBe(true);
  });

  it('opens on "/" only when not typing', () => {
    expect(isMenuShortcut(key('/'), false)).toBe(true);
    expect(isMenuShortcut(key('/'), true)).toBe(false);
  });

  it('ignores plain k, other modifiers and IME composition', () => {
    expect(isMenuShortcut(key('k'), false)).toBe(false);
    expect(isMenuShortcut(key('k', { metaKey: true, shiftKey: true }), false)).toBe(false);
    expect(isMenuShortcut(key('k', { ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(isMenuShortcut(key('/', { ctrlKey: true }), false)).toBe(false);
    expect(isMenuShortcut(key('k', { metaKey: true, isComposing: true }), false)).toBe(false);
    expect(isMenuShortcut(key('j', { metaKey: true }), false)).toBe(false);
  });
});

describe('isTyping', () => {
  it('is true for text fields and editable content', () => {
    expect(isTyping({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTyping({ tagName: 'input', type: 'search' })).toBe(true);
    expect(isTyping({ tagName: 'INPUT', type: '' })).toBe(true);
    expect(isTyping({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTyping({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it('is false for buttons, checkboxes, links and nothing', () => {
    expect(isTyping({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isTyping({ tagName: 'INPUT', type: 'button' })).toBe(false);
    expect(isTyping({ tagName: 'BUTTON' })).toBe(false);
    expect(isTyping({ tagName: 'A' })).toBe(false);
    expect(isTyping(null)).toBe(false);
  });
});

describe('matches', () => {
  const veed = { title: 'VEED', text: 'Growth engineering veed.io Day job AI video creation platform.' };
  const gif = { title: 'imagetogif', text: 'Private, in-browser image tools. imagetogif.com' };
  const email = { title: 'Email', text: 'someone@example.com contact mail' };
  const theme = { title: 'Toggle theme', text: 'dark light mode appearance' };

  it('matches everything on an empty query', () => {
    expect(matches('', veed)).toBe(true);
    expect(matches('   ', email)).toBe(true);
  });

  it('matches word starts anywhere, case- and accent-insensitively', () => {
    expect(matches('ve', veed)).toBe(true);
    expect(matches('GROWTH eng', veed)).toBe(true);
    expect(matches('vidéo', veed)).toBe(true);
    expect(matches('dark', theme)).toBe(true);
  });

  it('needs every word to match', () => {
    expect(matches('growth podcast', veed)).toBe(false);
  });

  it('finds 3+ letters inside a title, but not shorter fragments', () => {
    expect(matches('gif', gif)).toBe(true);
    expect(matches('ai', veed)).toBe(true);
    expect(matches('ai', email)).toBe(false);
    expect(matches('mai', email)).toBe(true);
  });
});

describe('step', () => {
  it('wraps both ways', () => {
    expect(step(0, 3, 1)).toBe(1);
    expect(step(2, 3, 1)).toBe(0);
    expect(step(0, 3, -1)).toBe(2);
  });

  it('starts at the ends when nothing is active, and is -1 for an empty list', () => {
    expect(step(-1, 3, 1)).toBe(0);
    expect(step(-1, 3, -1)).toBe(2);
    expect(step(5, 3, 1)).toBe(0);
    expect(step(0, 0, 1)).toBe(-1);
  });
});

describe('small helpers', () => {
  it('labels the shortcut per platform', () => {
    expect(shortcutLabel('MacIntel')).toBe('⌘K');
    expect(shortcutLabel('macOS')).toBe('⌘K');
    expect(shortcutLabel('iPhone')).toBe('⌘K');
    expect(shortcutLabel('Win32')).toBe('Ctrl K');
    expect(shortcutLabel('Linux x86_64')).toBe('Ctrl K');
    expect(shortcutLabel('')).toBe('Ctrl K');
  });

  it('normalises text', () => {
    expect(normalize('  Café\n Crème ')).toBe('cafe creme');
  });

  it('links talk actions to the home page', () => {
    expect(talkHref('voice')).toBe('/?talk=voice');
    expect(talkHref('text')).toBe('/?talk=text');
  });

  it('flips the theme', () => {
    expect(otherTheme('light')).toBe('dark');
    expect(otherTheme('dark')).toBe('light');
  });
});
