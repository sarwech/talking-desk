/**
 * About, over the home page. The name plate on the desk is a link to /about/,
 * and that is all it is without this script. With it, the plate opens About in
 * place: a pane of dark glass over the room (the dialog in Office.astro; the
 * look is src/styles/global.css). "About" in the quick menu does the same
 * (the `about:open` event from src/scripts/menu.ts), and so does the address
 * /#about.
 *
 * Esc, the close button, a press beside the pane and the browser's Back button
 * take it away again.
 *
 * The address carries #about while it is open, as it carries #radio for a toy
 * (rooms.ts): a reload or a shared link shows the same thing, and Back closes it.
 */
import { track } from '../stats';
import { withoutHash } from './rooms';

export const ABOUT_HASH = '#about';
/** How long the pane takes to fade (the transition in global.css). */
export const ABOUT_CLOSE_MS = 180;

/** Whether an address fragment asks for About. */
export function wantsAbout(hash: string): boolean {
  return hash === ABOUT_HASH;
}

export interface About {
  open(): void;
  close(): void;
  readonly isOpen: boolean;
}

export function initAbout(root: HTMLElement, doc: Document = document): About | undefined {
  const dialog = doc.querySelector<HTMLDialogElement>('dialog[data-about-dialog]');
  if (!dialog) return undefined;
  const body = dialog.querySelector<HTMLElement>('[data-about-body]');
  const openers = [...root.querySelectorAll<HTMLElement>('[data-about-open]')];
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** Our own history entry is the newest one: Back removes it. */
  let pushed = false;
  let closing: ReturnType<typeof setTimeout> | undefined;

  const isOpen = () => dialog.open && !dialog.classList.contains('is-closing');
  const mark = (on: boolean) => {
    for (const el of openers) el.setAttribute('aria-expanded', String(on));
  };

  const show = (push: boolean) => {
    if (isOpen()) return;
    clearTimeout(closing);
    dialog.classList.remove('is-closing');
    if (!dialog.open) dialog.showModal();
    mark(true);
    track('open', 'about');
    if (body) {
      body.scrollTop = 0;
      // The text itself has the keyboard, so the arrow keys and Space read down it.
      body.focus({ preventScroll: true });
    }
    if (push) {
      history.pushState({ about: true }, '', ABOUT_HASH);
      pushed = true;
    }
  };

  /** Takes the pane away. The address is the caller's business. */
  const hide = () => {
    if (!isOpen()) return;
    pushed = false;
    mark(false);
    // It fades first: a closed dialog can't. Closing gives focus back to whatever opened it.
    dialog.classList.add('is-closing');
    clearTimeout(closing);
    closing = setTimeout(
      () => {
        dialog.classList.remove('is-closing');
        if (dialog.open) dialog.close();
      },
      reducedMotion() ? 0 : ABOUT_CLOSE_MS,
    );
  };

  /** Esc, the button, a press beside the pane: close, and take #about out of the address. */
  const requestClose = () => {
    if (!isOpen()) return;
    if (pushed && (history.state as { about?: boolean } | null)?.about) {
      // Our own entry: going back removes it, and popstate closes the pane.
      history.back();
      return;
    }
    if (wantsAbout(location.hash)) history.replaceState(null, '', withoutHash(location));
    hide();
  };

  /** The address decides: opened by a link or a reload, closed by the Back button. */
  const sync = () => {
    const wanted = wantsAbout(location.hash);
    if (wanted === isOpen()) return;
    if (wanted) show(false);
    else hide();
  };

  for (const el of openers) {
    el.addEventListener('click', (e) => {
      // Asked for a new tab or window: that is the page at /about/, as the link says.
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      show(true);
    });
  }
  addEventListener('about:open', () => show(true));

  dialog.addEventListener('click', (e) => {
    const target = e.target as Element;
    // The dialog's own box is the whole window: it is only hit beside the pane.
    if (target === dialog || target.closest('[data-about-close]')) requestClose();
  });
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    requestClose();
  });
  // Closed by anything else (a form, another script): keep the marks and the address in step.
  dialog.addEventListener('close', () => {
    mark(false);
    pushed = false;
    if (wantsAbout(location.hash)) history.replaceState(null, '', withoutHash(location));
  });
  addEventListener('popstate', sync);
  addEventListener('hashchange', sync);
  sync();

  return {
    open: () => show(true),
    close: requestClose,
    get isOpen() {
      return isOpen();
    },
  };
}
