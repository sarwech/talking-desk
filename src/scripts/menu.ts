/**
 * The site shell's client script: the ⌘K quick menu and the theme toggle.
 * The markup is server-rendered (CommandMenu.astro, Base.astro); this only
 * adds behaviour. Pure helpers are exported for tests.
 *
 * Events on `window`:
 * - `talk:start` {mode: 'voice' | 'text'}: "Talk to me" / "Type a question" on
 *   the home page. Elsewhere those options link to `/?talk=<mode>` instead.
 * - `theme:change` {theme: 'light' | 'dark'}: after the effective theme changes.
 * - `about:open`: "About" on a page that shows it in place (the home page:
 *   src/scripts/office/about.ts). Elsewhere the option is a link to /about/.
 *
 * A page embedded in the home page (a toy opened in place) has no shell: it
 * only tells the page around it when Esc is pressed (`room:close`).
 */
import { track, trackView } from './stats';

export type Theme = 'light' | 'dark';
export type TalkMode = 'voice' | 'text';

export const THEME_KEY = 'theme';

export interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
}

export interface EditableLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
}

const TEXT_INPUTS = /^(?:text|search|email|url|tel|password|number|date|datetime-local|month|week|time)$/i;

/** Whether keystrokes on this element are typing (so "/" shouldn't open the menu). */
export function isTyping(el: EditableLike | null | undefined): boolean {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return tag === 'INPUT' && TEXT_INPUTS.test(el.type || 'text');
}

/** ⌘K or Ctrl+K anywhere; "/" when not typing. */
export function isMenuShortcut(e: KeyLike, typing: boolean): boolean {
  if (e.isComposing || e.altKey) return false;
  if (e.key.toLowerCase() === 'k') return (e.metaKey || e.ctrlKey) && !e.shiftKey;
  return e.key === '/' && !e.metaKey && !e.ctrlKey && !typing;
}

/** "⌘K" on Apple platforms, "Ctrl K" elsewhere. */
/**
 * What the menu's keycap says: ⌘K on Apple machines and on anything worked by touch (where it is
 * a button to press, not a key to find), Ctrl K on other keyboards.
 */
export function shortcutLabel(platform: string, touch = false): string {
  return touch || /mac|iphone|ipad|ipod/i.test(platform) ? '⌘K' : 'Ctrl K';
}

/** Lowercase, accents stripped, whitespace collapsed. */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export interface Searchable {
  /** The option's title. */
  title: string;
  /** Everything else to match: description, meta, keywords. */
  text: string;
}

/**
 * Every query word must start a word somewhere in the option, or (3+ letters)
 * appear anywhere in its title, so "gif" finds "imagetogif" but "ai" doesn't
 * find "Email".
 */
export function matches(query: string, item: Searchable): boolean {
  const words = normalize(query).split(' ').filter(Boolean);
  if (!words.length) return true;
  const title = normalize(item.title);
  const starts = normalize(`${item.title} ${item.text}`).split(/[^\p{L}\p{N}]+/u);
  return words.every((w) => starts.some((s) => s.startsWith(w)) || (w.length >= 3 && title.includes(w)));
}

/** Moves the active index by `delta`, wrapping; -1 when there's nothing to select. */
export function step(index: number, count: number, delta: number): number {
  if (count <= 0) return -1;
  if (index < 0 || index >= count) return delta > 0 ? 0 : count - 1;
  return (((index + delta) % count) + count) % count;
}

export function talkHref(mode: TalkMode): string {
  return `/?talk=${mode}`;
}

export function otherTheme(theme: Theme): Theme {
  return theme === 'dark' ? 'light' : 'dark';
}

// ── Theme ────────────────────────────────────────────────────────────────────

const darkQuery = () => matchMedia('(prefers-color-scheme: dark)');

export function currentTheme(): Theme {
  const set = document.documentElement.dataset.theme;
  if (set === 'light' || set === 'dark') return set;
  return darkQuery().matches ? 'dark' : 'light';
}

export function setTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage blocked: the choice lasts for this page only.
  }
  syncTheme();
  dispatchEvent(new CustomEvent('theme:change', { detail: { theme } }));
}

export function toggleTheme(): void {
  setTheme(otherTheme(currentTheme()));
}

/** Toggle state and the browser chrome colour follow the effective theme. */
function syncTheme(): void {
  const dark = currentTheme() === 'dark';
  for (const button of document.querySelectorAll('[data-theme-toggle]')) {
    button.setAttribute('aria-pressed', String(dark));
  }
  // The theme-color metas are per system scheme; an explicit choice overrides both.
  // (Not a fixed one: the home page's follows its photograph, whatever the theme.)
  if (!document.documentElement.dataset.theme) return;
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  for (const meta of document.querySelectorAll('meta[name="theme-color"]:not([data-fixed])')) meta.setAttribute('content', bg);
}

// ── Menu ─────────────────────────────────────────────────────────────────────

export class CommandMenu {
  readonly dialog: HTMLDialogElement;
  private input: HTMLInputElement;
  private options: HTMLElement[];
  private searchable: Searchable[];
  private groups: HTMLElement[];
  private empty: HTMLElement | null;
  private visible: HTMLElement[] = [];
  private active = -1;
  private returnTo: HTMLElement | null = null;

  constructor(dialog: HTMLDialogElement) {
    this.dialog = dialog;
    this.input = dialog.querySelector<HTMLInputElement>('[data-menu-input]')!;
    this.options = [...dialog.querySelectorAll<HTMLElement>('[role="option"]')];
    this.searchable = this.options.map((o) => ({
      title: o.querySelector('.cmdk-title')?.textContent ?? '',
      text: `${o.textContent ?? ''} ${o.dataset.keywords ?? ''}`,
    }));
    this.groups = [...dialog.querySelectorAll<HTMLElement>('[role="group"]')];
    this.empty = dialog.querySelector<HTMLElement>('[data-menu-empty]');

    this.input.addEventListener('input', () => this.filter());
    dialog.addEventListener('keydown', (e) => this.onKey(e));
    dialog.addEventListener('click', (e) => this.onClick(e));
    dialog.addEventListener('pointermove', (e) => {
      const option = (e.target as Element).closest<HTMLElement>('[role="option"]');
      const i = option ? this.visible.indexOf(option) : -1;
      if (i >= 0 && i !== this.active) this.setActive(i, false);
    });
    // Escape (and any other native close) goes through close(), which restores focus.
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      this.close();
    });
    dialog.addEventListener('close', () => document.documentElement.classList.remove('menu-open'));
    this.filter();
  }

  get isOpen(): boolean {
    return this.dialog.open;
  }

  open(): void {
    if (this.dialog.open) return;
    const focused = document.activeElement;
    this.returnTo = focused instanceof HTMLElement && focused !== document.body ? focused : null;
    this.input.value = '';
    this.filter();
    document.documentElement.classList.add('menu-open');
    this.dialog.showModal();
    track('menu');
    this.input.focus();
  }

  /** Closes the menu; `refocus` false when something else is about to take the keyboard. */
  close(refocus = true): void {
    if (!this.dialog.open) return;
    this.dialog.close();
    const target = this.returnTo;
    this.returnTo = null;
    if (target?.isConnected && refocus) target.focus({ preventScroll: true });
    // Otherwise the hidden search field keeps focus until the next frame and swallows a quick "/".
    else if (this.dialog.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  }

  toggle(): void {
    if (this.dialog.open) this.close();
    else this.open();
  }

  private filter(): void {
    const query = this.input.value;
    this.visible = [];
    // The home page is a photograph with its own light (the lamp): the theme switch would change nothing there.
    const home = location.pathname === '/';
    this.options.forEach((option, i) => {
      const show = matches(query, this.searchable[i]!) && !(home && option.dataset.action === 'theme');
      option.hidden = !show;
      if (show) this.visible.push(option);
    });
    for (const group of this.groups) group.hidden = !group.querySelector('[role="option"]:not([hidden])');
    if (this.empty) this.empty.hidden = this.visible.length > 0;
    this.setActive(this.visible.length ? 0 : -1);
  }

  private setActive(index: number, scroll = true): void {
    this.options.forEach((o) => o.setAttribute('aria-selected', 'false'));
    this.active = index;
    const option = this.visible[index];
    if (!option) {
      this.input.removeAttribute('aria-activedescendant');
      return;
    }
    option.setAttribute('aria-selected', 'true');
    this.input.setAttribute('aria-activedescendant', option.id);
    if (scroll) option.scrollIntoView({ block: 'nearest' });
  }

  private onKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        e.preventDefault();
        this.setActive(step(this.active, this.visible.length, e.key === 'ArrowDown' ? 1 : -1));
        break;
      case 'Enter':
        if (e.target !== this.input) return;
        e.preventDefault();
        this.visible[this.active]?.click();
        break;
      case 'Escape':
        e.preventDefault();
        this.close();
        break;
      case 'Tab': {
        // Keep focus inside the panel: the search field and the close button.
        const stops = [...this.dialog.querySelectorAll<HTMLElement>('[data-menu-input], [data-menu-close]')].filter(
          (el) => el.offsetParent !== null,
        );
        if (!stops.length) return;
        const i = stops.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        stops[step(i, stops.length, e.shiftKey ? -1 : 1)]!.focus();
        break;
      }
    }
  }

  private onClick(e: MouseEvent): void {
    const target = e.target as Element;
    // The dialog box itself is only hit outside the panel, i.e. on the backdrop.
    if (target === this.dialog || target.closest('[data-menu-close]')) {
      this.close();
      return;
    }
    const option = target.closest<HTMLElement>('[role="option"]');
    if (!option) return;
    // Modified clicks (new tab, download) are the browser's business.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

    const talk = option.dataset.talk as TalkMode | undefined;
    if (talk && location.pathname === '/') {
      e.preventDefault();
      this.close();
      // Dispatched inside the click so the stage still has the user activation it needs for audio.
      dispatchEvent(new CustomEvent('talk:start', { detail: { mode: talk } }));
      return;
    }
    if (option.dataset.action === 'theme') {
      this.close();
      toggleTheme();
      return;
    }
    if (option.dataset.action === 'about' && document.querySelector('dialog[data-about-dialog]')) {
      e.preventDefault();
      // Without handing focus back: About takes it, and gives it to whatever had it before the menu.
      this.close(false);
      dispatchEvent(new CustomEvent('about:open'));
      return;
    }
    // A toy on the desk, on the page that has the desk: it opens there, in place (src/scripts/office/rooms.ts).
    const room = option.dataset.room;
    if (room && document.querySelector(`[data-room-id="${CSS.escape(room)}"]`)) {
      e.preventDefault();
      // The room takes the keyboard, and gives it back to its prop when it closes.
      this.close(false);
      dispatchEvent(new CustomEvent('room:open', { detail: { id: room } }));
      return;
    }
    // Plain links navigate as usual; close first so mailto: and same-page links don't leave it open.
    this.close();
  }
}

/** A page shown in a frame on the home page (a toy opened in place; public/theme.js marks it). */
export function isEmbedded(doc: Document = document): boolean {
  return doc.documentElement.classList.contains('embed');
}

/** Wires the top bar, the menu and the theme toggle. Safe to call once per page. */
export function initShell(doc: Document = document): CommandMenu | undefined {
  if (isEmbedded(doc)) {
    // No shell in there: the page that holds the frame has it. Esc is passed up, to close the frame.
    doc.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) parent.postMessage({ type: 'room:close' }, location.origin);
    });
    return undefined;
  }
  syncTheme();
  trackView();
  darkQuery().addEventListener('change', () => {
    syncTheme();
    if (!doc.documentElement.dataset.theme) {
      dispatchEvent(new CustomEvent('theme:change', { detail: { theme: currentTheme() } }));
    }
  });
  for (const button of doc.querySelectorAll('[data-theme-toggle]')) button.addEventListener('click', toggleTheme);

  const dialog = doc.querySelector<HTMLDialogElement>('dialog[data-menu]');
  if (!dialog) return undefined;
  const menu = new CommandMenu(dialog);

  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '';
  const label = shortcutLabel(platform, matchMedia('(hover: none), (pointer: coarse)').matches);
  for (const key of doc.querySelectorAll('[data-menu-key]')) key.textContent = label;

  for (const button of doc.querySelectorAll<HTMLElement>('[data-menu-open]')) {
    button.addEventListener('click', () => menu.open());
  }

  doc.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || !isMenuShortcut(e, isTyping(e.target as EditableLike | null))) return;
    // Another modal (the talk outro) owns the keyboard while it's open.
    const otherModal = [...doc.querySelectorAll('dialog[open]')].some((d) => d !== dialog);
    if (otherModal && !menu.isOpen) return;
    e.preventDefault();
    menu.toggle();
  });
  return menu;
}
