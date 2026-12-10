/**
 * The clock on the wall (src/components/Office.astro): its hands show the
 * time where he is (site.yaml → office.clock.zone), whatever the visitor's own
 * clock says.
 */

export interface WallTime {
  hours: number;
  minutes: number;
  seconds: number;
}

/** The time of day in `zone` (an IANA name such as "Europe/London") at `date`. */
export function timeIn(zone: string, date: Date = new Date()): WallTime {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' }).formatToParts(date);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  // Some engines write midnight as 24 with hourCycle h23 in older ICU data.
  return { hours: part('hour') % 24, minutes: part('minute'), seconds: part('second') };
}

/** How far each hand has turned, in degrees clockwise from twelve. The hour and minute hands creep, as on a real clock. */
export function handAngles(t: WallTime): { hour: number; minute: number; second: number } {
  return {
    hour: ((t.hours % 12) + t.minutes / 60 + t.seconds / 3600) * 30,
    minute: (t.minutes + t.seconds / 60) * 6,
    second: t.seconds * 6,
  };
}

/** "14:05" */
export function digits(t: WallTime): string {
  return `${String(t.hours).padStart(2, '0')}:${String(t.minutes).padStart(2, '0')}`;
}

/** Starts the clock; returns a function that stops it. */
export function startClock(el: HTMLElement): () => void {
  const zone = el.dataset.zone;
  if (!zone) return () => {};
  const label = el.dataset.label || zone;
  const hands = {
    hour: el.querySelector<SVGElement>('[data-clock-hour]'),
    minute: el.querySelector<SVGElement>('[data-clock-minute]'),
    second: el.querySelector<SVGElement>('[data-clock-second]'),
  };
  /** Each hand's angle so far: it only ever grows, so that 59 → 0 goes on round and not back. */
  const turned = { hour: 0, minute: 0, second: 0 };
  let first = true;
  let spoken = '';
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = () => {
    let now: WallTime;
    try {
      now = timeIn(zone);
    } catch {
      // A browser that doesn't know the zone: a clock that says nothing beats one that is wrong.
      el.hidden = true;
      return;
    }
    const angles = handAngles(now);
    for (const name of ['hour', 'minute', 'second'] as const) {
      const hand = hands[name];
      if (!hand) continue;
      let next = angles[name];
      if (!first) while (next < turned[name] - 0.001) next += 360;
      turned[name] = next;
      hand.style.transform = `rotate(${next.toFixed(2)}deg)`;
    }
    if (first) {
      first = false;
      // The hands were drawn at twelve: from here on they move like hands.
      requestAnimationFrame(() => el.setAttribute('data-running', ''));
    }
    const said = `The time in ${label}: ${digits(now)}`;
    if (said !== spoken) el.setAttribute('aria-label', (spoken = said));
    // On the second, each second.
    timer = setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
  };
  tick();
  return () => clearTimeout(timer);
}
