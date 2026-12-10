/**
 * The Fun page's carousel: each card shows the toy's real 3D scene, running on
 * its own (no sound, no input), and the card links to the toy. The scenes load
 * as their cards come into view, and stop drawing when they leave it.
 *
 * The opened toy page carries the same view-transition-name as its card, so
 * browsers with cross-document view transitions grow the card into the page.
 */

type Stop = () => void;

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);

function webglOk(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') ?? c.getContext('webgl'));
  } catch {
    return false;
  }
}

const isDark = () => getComputedStyle(document.documentElement).getPropertyValue('--dark').trim() === '1';

async function loops(canvas: HTMLCanvasElement): Promise<Stop> {
  const { LoopScene, demoView } = await import('../loops/scene');
  const scene = new LoopScene(canvas, demoView, null, { interactive: false, reducedMotion: reduced, pixelRatio });
  const ro = new ResizeObserver(() => scene.resize());
  ro.observe(canvas);
  return () => {
    ro.disconnect();
    scene.dispose();
  };
}

async function podcasts(canvas: HTMLCanvasElement): Promise<Stop> {
  const [{ RadioScene }, { STATIONS }, { stationFreqs }] = await Promise.all([
    import('../radio/scene'),
    import('../../lib/radio/stations'),
    import('../radio/dial'),
  ]);
  const freqs = stationFreqs(STATIONS.length);
  const scene = new RadioScene(
    canvas,
    STATIONS.map((s, i) => ({ freq: freqs[i], label: s.dial ?? s.name })),
    { reducedMotion: reduced },
  );
  scene.renderer.setPixelRatio(pixelRatio);
  scene.resize();
  scene.setTheme(isDark());
  scene.setPower(true);
  scene.setVolume(0.7);
  // Drift slowly along the dial, settling on each station for a while.
  let station = 0;
  let freq = freqs[0];
  let since = 0;
  let raf = 0;
  let last = 0;
  let visible = true;
  const io = new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    if (visible && !raf) raf = requestAnimationFrame(tick);
  });
  io.observe(canvas);
  function tick(now: number) {
    raf = 0;
    if (!visible || document.hidden) return;
    const dt = Math.min(0.1, last ? (now - last) / 1000 : 0.016);
    last = now;
    since += dt;
    if (since > 3.2 && !reduced) {
      since = 0;
      station = (station + 1) % freqs.length;
    }
    freq += (freqs[station] - freq) * Math.min(1, dt * 2.5);
    scene.setFreq(freq);
    const s = STATIONS[station];
    const tuned = Math.abs(freq - freqs[station]) < 0.15;
    scene.setDisplay({ freq, title: tuned ? s.name : 'static', sub: tuned ? s.by : '' });
    scene.setLevel(tuned ? 0.25 + 0.2 * Math.abs(Math.sin(now / 160)) : 0.05);
    scene.lean(Math.sin(now / 2400) * 0.8, 0);
    scene.frame(now, dt);
    raf = requestAnimationFrame(tick);
  }
  const vis = () => {
    if (!document.hidden && !raf) raf = requestAnimationFrame(tick);
  };
  document.addEventListener('visibilitychange', vis);
  const ro = new ResizeObserver(() => scene.resize());
  ro.observe(canvas);
  raf = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(raf);
    io.disconnect();
    ro.disconnect();
    document.removeEventListener('visibilitychange', vis);
    scene.dispose();
  };
}

/** The journal, turning its own pages: the welcome page, what visitors have left lately, the end. */
async function journal(canvas: HTMLCanvasElement): Promise<Stop> {
  const [{ JournalScene }, { layoutPages }, { loadHand }] = await Promise.all([import('../journal/scene'), import('../journal/pages'), import('../journal/font')]);
  await loadHand();
  let entries: import('../journal/pages').Entry[] = [];
  try {
    const res = await fetch('/api/journal/entries/?limit=8', { headers: { accept: 'application/json' } });
    if (res.ok) entries = ((await res.json()) as { entries: typeof entries }).entries;
  } catch {
    // The book still opens, on its first and last pages.
  }
  const scene = new JournalScene(canvas, layoutPages(entries), null, { interactive: false, reducedMotion: reduced, pixelRatio, dark: isDark(), shadows: false });
  scene.setTheme(isDark());
  scene.resize();
  const ro = new ResizeObserver(() => scene.resize());
  ro.observe(canvas);
  return () => {
    ro.disconnect();
    scene.dispose();
  };
}

const PREVIEWS: Record<string, (c: HTMLCanvasElement) => Promise<Stop>> = { loops, podcasts, journal };

export function startPreviews(root: HTMLElement) {
  if (!webglOk()) return;
  const started = new Set<string>();
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const canvas = e.target as HTMLCanvasElement;
        const slug = canvas.dataset.preview!;
        if (started.has(slug) || !PREVIEWS[slug]) continue;
        started.add(slug);
        io.unobserve(canvas);
        PREVIEWS[slug](canvas)
          .then(() => canvas.closest('[data-card]')?.setAttribute('data-live', ''))
          .catch((err) => console.warn(`fun: ${slug} preview unavailable`, err));
      }
    },
    { rootMargin: '0px 25% 0px 25%' },
  );
  root.querySelectorAll<HTMLCanvasElement>('canvas[data-preview]').forEach((c) => io.observe(c));
}
