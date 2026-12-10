/**
 * The office's own behaviour (the home page, src/components/Office.astro):
 * the hint that the props can be pressed, the "ask" state the dot on him
 * brings (prompt.ts), the evening photograph and the lamp that switches to it, the clock on
 * the wall, the row of chips for props the window has cropped away, and
 * opening a prop in place (rooms.ts; what is inside each loads when it is
 * first opened). Talking is src/scripts/talk/.
 */
import { initAbout } from './about';
import { startClock } from './clock';
import { startHints } from './hints';
import { initPrompt } from './prompt';
import { initRooms } from './rooms';
import { isEvening } from './time';

/** Dispatched on the stage when the lamp changes the light. Whoever draws his face swaps its frames, then calls `done`. */
export interface LightChange {
  evening: boolean;
  done(): void;
}

/** His face is out of sight this long before its frames are swapped (the fade in office.css). */
const FACE_OUT_MS = 320;
/** The photographs cross over this long after the lamp is pressed (office.css, [data-switched]). */
const SWITCH_MS = 1300;
/** How long to wait for the face before showing its place again anyway (nothing may be drawing one). */
const FACE_WAIT_MS = 4000;

export function initOffice(root: HTMLElement): void {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const props = [...root.querySelectorAll<HTMLElement>('[data-prop]')];

  startHints(root, props, reducedMotion);
  watchCrop(root, props);
  initPrompt(root);
  initAbout(root);
  followTheClock(root);
  followTheLightInTheBar(root);
  initLamp(root);
  const clock = root.querySelector<HTMLElement>('[data-clock]');
  if (clock) startClock(clock);
  initRooms(root, async (kind) => {
    if (kind === 'toy') return (await import('./toy')).toyRoom;
    if (kind === 'tv') return (await import('./tv')).tvRoom;
    return (await import('./shelf')).shelfRoom;
  });
}

/**
 * The photograph covers the window, so a very wide or very tall window crops
 * it, and a prop's dot can end up outside (or under the top bar). When a prop
 * that does something can't be reached, data-cropped shows the row of chips
 * that stands in for the dots. (Upright windows show that row anyway.)
 */
function watchCrop(root: HTMLElement, props: HTMLElement[]) {
  const pressable = props.filter((p) => !p.classList.contains('is-soon'));
  if (!pressable.length) return;
  const check = () => {
    const cropped = pressable.some((p) => {
      const r = p.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      return x < 12 || y < 12 || x > innerWidth - 12 || y > innerHeight - 12;
    });
    root.toggleAttribute('data-cropped', cropped);
  };
  let frame = 0;
  addEventListener('resize', () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(check);
  });
  check();
}

/**
 * With an evening photograph (site.yaml → office.plates.evening): when the
 * visitor's clock says evening as the page loads, the evening picture is
 * fetched and faded in over the day one, and the words turn cream (data-time
 * on the stage). The light is chosen once, here: data-light says which, at
 * once, so that his face (the talk controller) uses the frames that match.
 */
/** The browser's bar (theme-color) takes the colour of the photograph in the light the room shows. */
function followTheLightInTheBar(root: HTMLElement) {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"][data-fixed]');
  if (!meta || !root.dataset.barEvening) return;
  const sync = () => {
    // While he talks, the talk view has the bar (and puts back what it found).
    if (document.documentElement.classList.contains('talking')) return;
    const colour = root.dataset.light === 'evening' ? root.dataset.barEvening : root.dataset.barDay;
    if (colour) meta.setAttribute('content', colour);
  };
  new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ['data-light'] });
  sync();
}

function followTheClock(root: HTMLElement) {
  const picture = root.querySelector<HTMLElement>('[data-evening]');
  const evening = !!picture && isEvening();
  root.dataset.light = evening ? 'evening' : 'day';
  if (!picture || !evening) return;
  root.querySelector('[data-lamp]')?.setAttribute('aria-pressed', 'true');
  // Fade once it can be drawn, so the day never gives way to a blank.
  void fetchEvening(picture).then(() => {
    // Unless the lamp has been pressed meanwhile: then the light is its business.
    if (!root.hasAttribute('data-switched')) root.dataset.time = 'evening';
  });
}

/** Fetches the evening photograph (its addresses wait in data-srcset); resolves once it can be drawn. */
function fetchEvening(picture: HTMLElement): Promise<void> {
  const img = picture.querySelector('img');
  for (const source of picture.querySelectorAll('source')) {
    if (source.dataset.srcset && !source.srcset) source.srcset = source.dataset.srcset;
  }
  if (img?.dataset.src && !img.getAttribute('src')) img.src = img.dataset.src;
  return img?.decode?.().catch(() => {}) ?? Promise.resolve();
}

/**
 * The lamp: pressing it switches the room between day and evening, whatever
 * the clock says. His face goes out of sight first, because its frames belong
 * to one light: whoever draws it (the talk controller) hears `office:light`,
 * swaps them and says when it has. It comes back once the photographs have
 * crossed over.
 */
function initLamp(root: HTMLElement) {
  const lamp = root.querySelector<HTMLElement>('[data-lamp]');
  const picture = root.querySelector<HTMLElement>('[data-evening]');
  if (!lamp || !picture) return;
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  let presses = 0;

  lamp.addEventListener('click', () => {
    const press = ++presses;
    const evening = root.dataset.light !== 'evening';
    root.setAttribute('data-switched', '');
    root.dataset.light = evening ? 'evening' : 'day';
    root.dataset.face = 'away';
    lamp.setAttribute('aria-pressed', String(evening));

    const swapped = wait(FACE_OUT_MS).then(
      () =>
        new Promise<void>((done) => {
          if (press !== presses) return done();
          root.dispatchEvent(new CustomEvent<LightChange>('office:light', { detail: { evening, done } }));
          setTimeout(done, FACE_WAIT_MS);
        }),
    );
    const crossed = (evening ? fetchEvening(picture) : Promise.resolve()).then(() => {
      if (press !== presses) return;
      if (evening) root.dataset.time = 'evening';
      else delete root.dataset.time;
      return wait(SWITCH_MS);
    });
    void Promise.all([swapped, crossed]).then(() => {
      if (press === presses) delete root.dataset.face;
    });
  });
}
