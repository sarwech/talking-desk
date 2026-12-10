/**
 * What a visitor does, counted (src/pages/api/hit.ts, src/lib/stats/store.ts): page views, and on the
 * desk what is opened, which questions are asked and whether their answers are heard to the end.
 * No cookie and nothing kept in the browser. Automated browsers (tests, recordings) and a local
 * run send nothing.
 */
const ENDPOINT = '/api/hit';

type Name = 'view' | 'open' | 'ask' | 'question' | 'heard' | 'cut' | 'menu' | 'station' | 'book' | 'note' | 'unavailable';

function off(): boolean {
  return navigator.webdriver || /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(location.hostname);
}

function device(): 'phone' | 'tablet' | 'desktop' {
  const touch = matchMedia('(hover: none) and (pointer: coarse)').matches;
  if (!touch) return 'desktop';
  return Math.min(screen.width, screen.height) >= 600 ? 'tablet' : 'phone';
}

/** Where the visit came from: a ?ref= or ?utm_source= tag, else the referring site. */
function source(): string {
  const q = new URLSearchParams(location.search);
  const tag = (q.get('ref') || q.get('utm_source') || '').trim();
  if (tag) return tag.slice(0, 40);
  try {
    const r = document.referrer ? new URL(document.referrer) : null;
    if (r && r.host !== location.host) return r.host.replace(/^www\./, '');
  } catch {
    // No referrer.
  }
  return '';
}

export function track(n: Name, x?: string): void {
  try {
    if (off()) return;
    const body = JSON.stringify({ n, p: location.pathname, d: device(), ...(x ? { x: x.slice(0, 120) } : {}), ...(n === 'view' ? { r: source() } : {}) });
    if (!navigator.sendBeacon?.(ENDPOINT, body)) void fetch(ENDPOINT, { method: 'POST', body, keepalive: true }).catch(() => {});
  } catch {
    // Counting never gets in the way.
  }
}

let viewed = false;
/** Once a page; not for a page shown in a frame on the home page (a toy opened in place). */
export function trackView(): void {
  if (viewed || document.documentElement.classList.contains('embed')) return;
  viewed = true;
  track('view');
}
