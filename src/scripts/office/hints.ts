/**
 * A gentle hint that the things around the desk can be pressed: until the
 * visitor first does something, the props' labels show one at a time, a few
 * seconds each. Skipped for anyone who prefers reduced motion, and for props
 * whose dot isn't in view.
 */
const FIRST_MS = 2200;
const SHOW_MS = 2600;
const GAP_MS = 700;
/** Times round all the props before it gives up. */
const ROUNDS = 3;

/**
 * The order the hint visits `count` props: from the last (the loop station end
 * of the desk) backwards feels less like a list being read out. `first` (the
 * dot on him, which is how to ask) is shown before the rest.
 */
export function hintOrder(count: number, first = -1): number[] {
  const order = Array.from({ length: count }, (_, i) => count - 1 - i);
  return first >= 0 && first < count ? [first, ...order.filter((i) => i !== first)] : order;
}

export function startHints(root: HTMLElement, props: HTMLElement[], reducedMotion: boolean): () => void {
  const targets = props.filter((p) => !p.classList.contains('is-soon'));
  if (reducedMotion || !targets.length) return () => {};
  const order = hintOrder(
    targets.length,
    targets.findIndex((p) => p.hasAttribute('data-ask-open')),
  );
  let step = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown: HTMLElement | undefined;
  let stopped = false;

  const inView = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    return x > 16 && y > 56 && x < innerWidth - 16 && y < innerHeight - 16 && getComputedStyle(el).visibility !== 'hidden';
  };
  const hide = () => {
    shown?.classList.remove('is-hint');
    shown = undefined;
  };
  const next = () => {
    hide();
    if (stopped || step >= order.length * ROUNDS) return;
    const el = targets[order[step % order.length]!]!;
    step++;
    // Nothing to point at while talking, with something open, or in a hidden tab.
    const busy = root.dataset.phase !== 'idle' || root.hasAttribute('data-open') || document.hidden;
    if (busy || !inView(el)) {
      timer = setTimeout(next, busy ? SHOW_MS : 0);
      return;
    }
    shown = el;
    el.classList.add('is-hint');
    timer = setTimeout(() => {
      hide();
      timer = setTimeout(next, GAP_MS);
    }, SHOW_MS);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    hide();
    for (const type of EVENTS) removeEventListener(type, stop, true);
  };
  // The first thing the visitor does ends it for good.
  const EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
  for (const type of EVENTS) addEventListener(type, stop, { capture: true, passive: true });
  for (const p of props) p.addEventListener('pointerenter', stop, { once: true });
  timer = setTimeout(next, FIRST_MS);
  return stop;
}
