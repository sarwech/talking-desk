/**
 * Asking. At rest the prompt box is one slim line under the headline. Pressing
 * the dot on him, or going to the box itself, puts the page in its "ask"
 * state (data-ask on the stage; the look is src/styles/office.css):
 *
 * - the photograph moves in on him, so he is what the page is about and the
 *   things around the desk leave the frame;
 * - the prompt box opens up, with a few questions to start from under the field
 *   (the field stays; the questions sit under it).
 *
 * Escape, or a press on the picture, goes back. A conversation keeps the
 * closer view, however it was started, and gives it up when it ends.
 *
 * Once a visitor has used the day's prompts the stage carries data-spent (the
 * talk controller sets it): the dot then brings up the card that says how to
 * reach him, as asking anything would.
 */
import { track } from '../stats';

/** Where the picture moves in from, in the window: near its top left, so the wall and its words stay and he grows into the right. */
export const ASK_ORIGIN = { x: '2vw', y: 'calc(var(--vh) * 0.1)' } as const;

export function initPrompt(root: HTMLElement): void {
  const box = root.querySelector<HTMLElement>('[data-ask-box]');
  const curated = root.hasAttribute('data-curated');
  const field = root.querySelector<HTMLElement>('[data-talk-prompt-input]');
  if (!box || !field) return;
  const dots = [...root.querySelectorAll<HTMLElement>('[data-ask-open]')];
  const idle = () => root.dataset.phase === 'idle';
  const asking = () => root.hasAttribute('data-ask');
  // Set while a conversation is closing, so the focus handed back to the field doesn't open the questions again.
  let hold = false;

  const set = (on: boolean) => {
    if (on === asking()) return;
    if (on) {
      track('ask');
      // The point the photograph grows from, in its own box (which is offset from the window by --px / --py).
      root.style.setProperty('--ox', `calc(${ASK_ORIGIN.x} - var(--px))`);
      root.style.setProperty('--oy', `calc(${ASK_ORIGIN.y} - var(--py))`);
    }
    root.toggleAttribute('data-ask', on);
    for (const dot of dots) dot.setAttribute('aria-expanded', String(on));
    fit();
  };

  /**
   * In a short window (a phone on its side), the questions take the room left below them and scroll
   * inside it, so none is ever out of reach. Measured once the box has moved to where asking puts it.
   * (Taller windows have room for them all; an upright phone's box grows up from the bottom.)
   */
  const more = box.querySelector<HTMLElement>('[data-ask-more]');
  const short = matchMedia('(max-height: 34rem)');
  function fit() {
    if (!more) return;
    if (!asking() || !short.matches) {
      more.style.removeProperty('max-height');
      return;
    }
    const measure = () => {
      if (!asking()) return;
      const top = more.getBoundingClientRect().top;
      more.style.maxHeight = `${Math.max(96, Math.floor(innerHeight - top - 12))}px`;
    };
    requestAnimationFrame(measure);
    setTimeout(measure, 750);
  }
  addEventListener('resize', fit);

  for (const dot of dots) {
    dot.addEventListener('click', () => {
      if (root.hasAttribute('data-spent')) {
        // The loader (Office.astro) passes this to the talk controller, which shows its card.
        dispatchEvent(new CustomEvent('talk:start', { detail: { mode: 'text' } }));
        return;
      }
      set(true);
      // Inside the press, so a phone brings its keyboard up.
      field.focus({ preventScroll: true });
    });
  }
  // Going to the field is asking too. (Not the mic beside it: focus is handed back there when a
  // live conversation ends, and that is no request to ask again.)
  const open = () => {
    if (hold) return;
    if (idle() && !root.hasAttribute('data-open') && !root.hasAttribute('data-spent')) set(true);
  };
  field.addEventListener('focus', open);
  // A press too: Safari doesn't focus a button it presses.
  field.addEventListener('click', open);
  if (curated) {
    // Moving on past the questions (Tab beyond them, or back up the page) puts them away again.
    box.addEventListener('focusout', (e) => {
      const next = e.relatedTarget as Node | null;
      if (next && !box.contains(next) && idle() && asking()) set(false);
    });
  }

  /*
   * A conversation is a place of its own, like About and the rooms: the Back button and Escape end it
   * (End too), rather than leaving the site. It gets a history entry while it lasts.
   */
  const end = () => root.querySelector<HTMLElement>('[data-talk-end]')?.click();
  let pushed = false;
  const talking = () => root.dataset.phase === 'connecting' || root.dataset.phase === 'live';
  new MutationObserver(() => {
    if (talking() && !pushed) {
      history.pushState({ ...(history.state ?? {}), talk: true }, '', location.href);
      pushed = true;
    } else if (!talking() && pushed) {
      pushed = false;
      if (history.state?.talk) history.back();
    }
  }).observe(root, { attributes: true, attributeFilter: ['data-phase'] });
  addEventListener('popstate', () => {
    if (pushed && !history.state?.talk) {
      pushed = false;
      end();
    }
  });
  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !talking() || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    end();
  });
  // Escape goes back, and hands focus to the dot (which is in sight again).
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !asking() || !idle()) return;
    e.preventDefault();
    set(false);
    (document.activeElement as HTMLElement | null)?.blur();
    dots.find((d) => d.getClientRects().length > 0)?.focus({ preventScroll: true });
  });
  // So does a press on the picture: anywhere that is not the words on the wall.
  root.addEventListener('pointerdown', (e) => {
    if (!asking() || !idle()) return;
    if ((e.target as Element).closest('.office-copy, dialog')) return;
    set(false);
    (document.activeElement as HTMLElement | null)?.blur();
  });
  // A conversation, however it began, has the closer view; when it is over the desk is back.
  // (Only when it really changes: the talk controller writes "idle" again as it loads, which must not fold the box.)
  let phase = root.dataset.phase;
  new MutationObserver(() => {
    if (root.dataset.phase === phase) return;
    const was = phase;
    phase = root.dataset.phase;
    // The chat has just closed and focus is about to land on the field: leave the questions folded.
    if ((was === 'connecting' || was === 'live' || was === 'ended') && idle()) {
      hold = true;
      requestAnimationFrame(() => requestAnimationFrame(() => (hold = false)));
    }
    set(!idle());
  }).observe(root, { attributes: true, attributeFilter: ['data-phase'] });
}
