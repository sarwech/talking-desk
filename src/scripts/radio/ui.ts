/**
 * The radio's page (/fun/podcasts/). The station buttons are in the HTML; this
 * fetches what each station is playing, lazy-loads the 3D set, and runs the
 * dial: drag it, scroll it, use the arrow keys, or tap a station. Between
 * stations there's static; it crossfades into the show as the needle comes
 * in, and the needle settles gently on a station when let go nearby.
 */
import { track } from '../stats';
import { RadioAudio, type AudioEvent } from './audio';
import {
  MAX_FREQ,
  MIN_FREQ,
  REACH,
  clamp,
  formatDuration,
  formatFreq,
  friction,
  nearest,
  snapTarget,
  springStep,
  stationFreqs,
  stepStation,
  strength,
  unitToFreq,
} from './dial';
import type { RadioScene } from './scene';

interface Episode {
  title: string;
  audio: string;
  duration: number | null;
  published: string | null;
  cors?: boolean;
}
interface ApiStation {
  id: string;
  name: string;
  by: string;
  artwork: string | null;
  episode: Episode | null;
}
interface Station {
  id: string;
  name: string;
  dial: string;
  by: string;
  freq: number;
  chip: HTMLButtonElement;
  artwork: string | null;
  episode: Episode | null;
  offAir: boolean;
}

const API = '/api/radio/stations/';
const STORE = 'radio:v1';

const root = document.querySelector<HTMLElement>('[data-radio]');
if (root) init(root);

function readStore(): { freq?: number; volume?: number; pos?: Record<string, { url: string; t: number }> } {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? '{}') ?? {};
  } catch {
    return {};
  }
}
function writeStore(v: ReturnType<typeof readStore>) {
  try {
    localStorage.setItem(STORE, JSON.stringify(v));
  } catch {
    // Private mode, or storage off: nothing to remember then.
  }
}

function init(root: HTMLElement) {
  const $ = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const stage = $('[data-stage]');
  const canvas = $<HTMLCanvasElement>('[data-canvas]');
  const powerBtn = $<HTMLButtonElement>('[data-power-btn]');
  const powerLabel = $('[data-power-label]');
  const volumeInput = $<HTMLInputElement>('[data-volume]');
  const nowName = $('[data-now-name]');
  const nowEp = $('[data-now-ep]');
  const art = $<HTMLImageElement>('[data-art]');
  const live = $('[data-live]');
  const chips = [...root.querySelectorAll<HTMLButtonElement>('[data-station]')];

  const stations: Station[] = chips.map((chip) => ({
    id: chip.dataset.id!,
    name: chip.dataset.name!,
    dial: chip.dataset.dial!,
    by: chip.dataset.by!,
    freq: Number(chip.dataset.freq),
    chip,
    artwork: null,
    episode: null,
    offAir: false,
  }));
  const freqs = stationFreqs(stations.length);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const store = readStore();
  let pos = typeof store.freq === 'number' ? clamp(store.freq, MIN_FREQ, MAX_FREQ) : freqs[0];
  let vel = 0;
  let target: number | null = null;
  let dragging = false;
  let volume = typeof store.volume === 'number' ? clamp(store.volume, 0, 1) : 0.8;
  volumeInput.value = String(Math.round(volume * 100));
  let on = false;
  let loaded = false; // episodes fetched
  let audio: RadioAudio | null = null;
  let scene: RadioScene | null = null;
  let tuned = -1; // station whose show is loaded
  let lastAnnounced = '';
  let lastSaved = 0;

  // ── Episodes ──────────────────────────────────────────────────────────────

  async function loadStations(attempt = 0): Promise<void> {
    try {
      const res = await fetch(API, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { stations: ApiStation[] };
      const byId = new Map(data.stations.map((s) => [s.id, s]));
      let missing = false;
      for (const s of stations) {
        const d = byId.get(s.id);
        s.artwork = d?.artwork ?? s.artwork;
        s.episode = d?.episode ?? s.episode;
        if (!s.episode) missing = true;
        const ep = s.chip.querySelector<HTMLElement>('[data-ep]');
        if (ep) ep.textContent = s.episode ? `${s.episode.title}${s.episode.duration ? ` · ${formatDuration(s.episode.duration)}` : ''}` : 'Off air right now';
      }
      loaded = true;
      root.dataset.loaded = 'true';
      // Feeds still warming up on the server: ask again shortly.
      if (missing && attempt < 3) setTimeout(() => void loadStations(attempt + 1), 4000 * (attempt + 1));
      tuned = -1; // re-evaluate what's playing
      render(true);
    } catch {
      if (attempt < 3) setTimeout(() => void loadStations(attempt + 1), 3000 * (attempt + 1));
      else nowEp.textContent = "Couldn't reach the stations. Try again in a bit.";
    }
  }
  void loadStations();

  // ── Audio ─────────────────────────────────────────────────────────────────

  function ensureAudio(): RadioAudio {
    if (!audio) {
      audio = new RadioAudio();
      audio.setVolume(volume);
      audio.subscribe(onAudio);
    }
    audio.unlock();
    return audio;
  }

  const played = new Set<string>();
  function onAudio(e: AudioEvent) {
    const s = stations.find((x) => x.id === e.id);
    if (!s) return;
    if (e.type === 'failed') {
      s.offAir = true;
      render(true);
    } else if (e.type === 'playing') {
      if (!played.has(e.id)) {
        played.add(e.id);
        track('station', s.name);
      }
      root.dataset.playing = e.id;
      render(true);
    } else if (e.type === 'time' && s.episode && performance.now() - lastSaved > 5000) {
      lastSaved = performance.now();
      const pos = store.pos ?? (store.pos = {});
      pos[s.id] = { url: s.episode.audio, t: Math.floor(e.time) };
      writeStore(store);
    }
  }

  /** Must run inside a tap or key press: browsers only start sound from one. */
  function setPower(next: boolean) {
    if (next) ensureAudio();
    on = next;
    audio?.setPower(on);
    scene?.setPower(on);
    root.dataset.power = on ? 'on' : 'off';
    powerBtn.setAttribute('aria-pressed', String(on));
    powerLabel.textContent = on ? 'Switch off' : 'Switch on';
    tuned = -1;
    render(true);
  }

  function setVolume(v: number) {
    volume = clamp(v, 0, 1);
    volumeInput.value = String(Math.round(volume * 100));
    audio?.setVolume(volume);
    scene?.setVolume(volume);
    store.volume = volume;
    writeStore(store);
  }

  // ── Dial ──────────────────────────────────────────────────────────────────

  function tuneTo(f: number) {
    target = clamp(f, MIN_FREQ, MAX_FREQ);
    vel = 0;
    if (reduced) {
      pos = target;
      target = null;
    }
  }

  function settle() {
    target = snapTarget(freqs, pos);
  }

  /** Everything that follows the needle: the sound, the display, the labels. */
  function render(force = false) {
    const { index, distance } = nearest(freqs, pos);
    const s = stations[index];
    const sig = strength(distance);
    const inRange = distance < REACH;

    // Audio: load the nearest station's show once it's within reach.
    if (audio) {
      audio.setSignal(on ? sig : 0, pos - freqs[index]);
      if (on && inRange && s.episode && !s.offAir && tuned !== index) {
        tuned = index;
        const saved = store.pos?.[s.id];
        audio.load({ id: s.id, url: s.episode.audio, cors: s.episode.cors, at: saved && saved.url === s.episode.audio ? saved.t : 0 });
      }
    }

    const clear = sig > 0.5;
    root.dataset.freq = formatFreq(pos);
    root.dataset.signal = sig.toFixed(2);
    root.dataset.station = clear ? s.id : '';

    for (const st of stations) st.chip.setAttribute('aria-current', String(clear && st === s));

    const valueText = clear ? `${formatFreq(pos)} FM, ${s.name}` : `${formatFreq(pos)} FM, static`;
    stage.setAttribute('aria-valuenow', formatFreq(pos));
    stage.setAttribute('aria-valuetext', valueText);

    let title: string;
    let sub: string;
    if (!clear) {
      title = sig > 0.05 ? `${s.dial}…` : 'Static';
      sub = sig > 0.05 ? 'Almost… keep turning' : 'Turn the dial to find a station';
    } else if (s.offAir) {
      title = s.name;
      sub = 'Off air right now';
    } else if (!loaded) {
      title = s.name;
      sub = 'Tuning in…';
    } else if (!s.episode) {
      title = s.name;
      sub = 'Off air right now';
    } else {
      title = s.name;
      sub = s.episode.title;
    }
    scene?.setDisplay({ freq: pos, title, sub });

    // Between stations the card shows the frequency as it moves.
    if (!clear && nowName.textContent !== `${formatFreq(pos)} FM`) nowName.textContent = `${formatFreq(pos)} FM`;
    if (force || root.dataset.shown !== `${clear}${s.id}${on}${loaded}`) {
      root.dataset.shown = `${clear}${s.id}${on}${loaded}`;
      nowName.textContent = clear ? s.name : `${formatFreq(pos)} FM`;
      if (!on) nowEp.textContent = clear ? `${s.by} · switch it on to listen.` : 'Switch it on and turn the dial.';
      else if (!clear) nowEp.textContent = 'Static. Keep turning…';
      else nowEp.textContent = s.episode && !s.offAir ? `${s.episode.title}${s.episode.duration ? ` · ${formatDuration(s.episode.duration)}` : ''}` : sub;
      const artUrl = clear ? s.artwork : null;
      if (artUrl) {
        if (art.getAttribute('src') !== artUrl) art.src = artUrl;
        art.hidden = false;
      } else {
        art.hidden = true;
      }
      const announce = clear && on ? `${s.name}${s.episode ? `: ${s.episode.title}` : ''}` : '';
      if (announce && announce !== lastAnnounced) live.textContent = announce;
      lastAnnounced = announce;
    }
  }

  // ── Animation loop ────────────────────────────────────────────────────────

  let last = performance.now();
  let idleSince = 0;
  function frame(now: number) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!dragging) {
      if (target !== null) {
        const s = springStep(pos, vel, target, dt, 8);
        pos = s.x;
        vel = s.v;
        if (Math.abs(pos - target) < 0.002 && Math.abs(vel) < 0.01) {
          pos = target;
          vel = 0;
          target = null;
          store.freq = pos;
          writeStore(store);
        }
      } else if (Math.abs(vel) > 0.02) {
        pos += vel * dt;
        vel = friction(vel, dt, 4);
        if (pos <= MIN_FREQ || pos >= MAX_FREQ) {
          pos = clamp(pos, MIN_FREQ, MAX_FREQ);
          vel = 0;
        }
        if (Math.abs(vel) <= 0.6) settle();
      }
    }
    render();
    if (scene) {
      scene.setFreq(pos);
      scene.setLevel(audio ? audio.showLevel(now) : 0);
      scene.frame(now, dt);
    }
    // The 3D set idles (sways, glows) only while it's on screen and the tab is visible.
    const busy = dragging || target !== null || Math.abs(vel) > 0.02 || on || (scene && stageVisible && !document.hidden);
    if (busy) idleSince = now;
    if (busy || now - idleSince < 500) requestAnimationFrame(frame);
    else running = false;
  }
  let running = false;
  let stageVisible = true;
  new IntersectionObserver(([e]) => {
    stageVisible = e.isIntersecting;
    if (stageVisible) kick();
  }).observe(stage);
  function kick() {
    if (running) return;
    running = true;
    last = performance.now();
    requestAnimationFrame(frame);
  }
  kick();

  // ── Input ─────────────────────────────────────────────────────────────────

  powerBtn.addEventListener('click', () => {
    setPower(!on);
    kick();
  });
  volumeInput.addEventListener('input', () => setVolume(Number(volumeInput.value) / 100));

  for (const [i, s] of stations.entries()) {
    s.chip.addEventListener('click', () => {
      if (!on) setPower(true);
      tuneTo(freqs[i]);
      kick();
    });
  }

  stage.addEventListener('keydown', (e) => {
    const fine = e.shiftKey;
    let handled = true;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') tuneTo(fine ? (target ?? pos) + 0.1 : stepStation(freqs, target ?? pos, 1));
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') tuneTo(fine ? (target ?? pos) - 0.1 : stepStation(freqs, target ?? pos, -1));
    else if (e.key === 'PageUp') tuneTo(stepStation(freqs, stepStation(freqs, target ?? pos, 1), 1));
    else if (e.key === 'PageDown') tuneTo(stepStation(freqs, stepStation(freqs, target ?? pos, -1), -1));
    else if (e.key === 'Home') tuneTo(freqs[0]);
    else if (e.key === 'End') tuneTo(freqs[freqs.length - 1]);
    else if (e.key === ' ' || e.key === 'Enter') setPower(!on);
    else handled = false;
    if (handled) {
      e.preventDefault();
      kick();
    }
  });

  // Drag: anywhere on the set tunes (sideways); the volume knob turns the volume; the lamp is the power switch.
  type Drag = { id: number; x: number; y: number; pos0: number; vol0: number; mode: 'tune' | 'volume'; moved: boolean; part: string | null; unit?: number; samples: { t: number; f: number }[] };
  let drag: Drag | null = null;
  const sweepPx = () => Math.max(120, scene?.scaleWidthPx() ?? stage.clientWidth * 0.7);

  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const hit = scene?.pick(e.clientX, e.clientY) ?? null;
    drag = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      pos0: pos,
      vol0: volume,
      mode: hit?.part === 'volume' ? 'volume' : 'tune',
      moved: false,
      part: hit?.part ?? null,
      unit: hit?.unit,
      samples: [{ t: performance.now(), f: pos }],
    };
    stage.setPointerCapture(e.pointerId);
    kick();
  });
  stage.addEventListener('pointermove', (e) => {
    if (scene && e.pointerType === 'mouse') {
      const r = stage.getBoundingClientRect();
      scene.lean(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1);
    }
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.hypot(dx, e.clientY - drag.y) < 6) return;
    if (!drag.moved) {
      drag.moved = true;
      if (drag.mode === 'tune') {
        dragging = true;
        target = null;
        vel = 0;
      }
    }
    if (drag.mode === 'volume') {
      setVolume(drag.vol0 + (dx - (e.clientY - drag.y)) / 160);
    } else {
      pos = clamp(drag.pos0 + (dx / sweepPx()) * (MAX_FREQ - MIN_FREQ), MIN_FREQ, MAX_FREQ);
      const now = performance.now();
      drag.samples.push({ t: now, f: pos });
      while (drag.samples.length > 2 && now - drag.samples[0].t > 100) drag.samples.shift();
    }
  });
  const endDrag = (e: PointerEvent, cancelled = false) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    dragging = false;
    if (!d.moved && !cancelled) {
      // A tap.
      if (d.part === 'power') setPower(!on);
      else if (d.part === 'scale' && d.unit !== undefined) {
        if (!on) setPower(true);
        tuneTo(snapTarget(freqs, unitToFreq(d.unit), 0.8));
      } else if (!on && d.part) setPower(true);
    } else if (d.mode === 'tune') {
      const first = d.samples[0];
      const lastS = d.samples[d.samples.length - 1];
      const span = (lastS.t - first.t) / 1000;
      vel = span > 0.01 ? clamp((lastS.f - first.f) / span, -25, 25) : 0;
      if (reduced || Math.abs(vel) <= 0.6) settle();
    }
    kick();
  };
  stage.addEventListener('pointerup', (e) => endDrag(e));
  stage.addEventListener('pointercancel', (e) => endDrag(e, true));
  stage.addEventListener('pointerleave', () => scene?.lean(0, 0));

  let wheelTimer: ReturnType<typeof setTimeout> | undefined;
  stage.addEventListener(
    'wheel',
    (e) => {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!delta) return;
      e.preventDefault();
      const px = e.deltaMode === 1 ? delta * 16 : delta;
      target = null;
      vel = 0;
      pos = clamp(pos + px * 0.006, MIN_FREQ, MAX_FREQ);
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        settle();
        kick();
      }, 220);
      kick();
    },
    { passive: false },
  );

  // ── 3D set ────────────────────────────────────────────────────────────────

  function webglOk(): boolean {
    try {
      const c = document.createElement('canvas');
      return !!(c.getContext('webgl2') ?? c.getContext('webgl'));
    } catch {
      return false;
    }
  }

  const isDark = () => getComputedStyle(document.documentElement).getPropertyValue('--dark').trim() === '1';

  async function loadScene() {
    if (!webglOk()) {
      root.dataset.mode = 'list';
      return;
    }
    try {
      const { RadioScene } = await import('./scene');
      scene = new RadioScene(
        canvas,
        stations.map((s, i) => ({ freq: freqs[i], label: s.dial })),
        { reducedMotion: reduced },
      );
      scene.setTheme(isDark());
      scene.setVolume(volume);
      scene.setPower(on);
      scene.setFreq(pos);
      root.dataset.mode = '3d';
      new ResizeObserver(() => scene?.resize()).observe(stage);
      new MutationObserver(() => scene?.setTheme(isDark())).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => scene?.setTheme(isDark()));
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        scene = null;
        root.dataset.mode = 'list';
      });
      render(true);
      kick();
    } catch (err) {
      console.warn('radio: 3D unavailable', err);
      scene = null;
      root.dataset.mode = 'list';
    }
  }
  void loadScene();

  // Pause the drawing (not the sound) while the tab is hidden.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) kick();
  });

  render(true);
}
