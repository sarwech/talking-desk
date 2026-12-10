/**
 * The loop station's page. The buttons are in the HTML; this wires them up,
 * then swaps in the 3D looper and keyboard (scene.ts) where WebGL works. The
 * buttons stay for screen readers and as the fallback. The audio engine loads
 * on idle (or the first tap), and the AudioContext is created inside the first
 * tap so iOS lets it make sound.
 */
import { playThroughSilentSwitch } from '../audio-session';
import { BPM, beatDur, LOOP_BARS, BEATS_PER_BAR, mixFileName, phase } from './core';
import type { LoopStation, StationEvent } from './engine';
import type { LoopScene, LoopView } from './scene';
import { BEATS } from './sounds';

type EngineModule = typeof import('./engine');

const LONG_PRESS_MS = 550;
const MESSAGE_MS = 4000;

const root = document.querySelector<HTMLElement>('[data-loops]');
if (root) init(root);

function init(root: HTMLElement) {
  const $ = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const slotEls = [...root.querySelectorAll<HTMLElement>('[data-slot]')];
  const pads = slotEls.map((el) => el.querySelector<HTMLButtonElement>('[data-pad]')!);
  const clears = slotEls.map((el) => el.querySelector<HTMLButtonElement>('[data-clear]')!);
  const rings = slotEls.map((el) => el.querySelector<SVGCircleElement>('[data-ring]')!);
  const nums = slotEls.map((el) => el.querySelector<HTMLElement>('[data-num]')!);
  const labels = slotEls.map((el) => el.querySelector<HTMLElement>('[data-label]')!);
  const playBtn = $<HTMLButtonElement>('[data-play]');
  const playLabel = $('[data-play-label]');
  const beatInputs = [...root.querySelectorAll<HTMLInputElement>('input[name="beat"]')];
  const phonesBtn = $<HTMLButtonElement>('[data-headphones]');
  const downloadBtn = $<HTMLButtonElement>('[data-download]');
  const msg = $('[data-msg]');
  const live = $('[data-live]');
  const dots = [...root.querySelectorAll<HTMLElement>('[data-dot]')];

  let ctx: AudioContext | null = null;
  let station: LoopStation | null = null;
  let engine: Promise<EngineModule> | null = null;
  const loadEngine = () => (engine ??= import('./engine'));

  // Fetch the engine once the page is idle, so the first tap doesn't wait for it.
  if ('requestIdleCallback' in window) requestIdleCallback(() => void loadEngine(), { timeout: 3000 });
  else setTimeout(() => void loadEngine(), 1500);

  /** Must run inside a tap: browsers only let audio start from one. */
  function unlockAudio(): AudioContext {
    // The keys, the beats and the loops are heard on a phone on silent too (the mic, when it opens, keeps it so).
    playThroughSilentSwitch();
    if (!ctx) {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AC({ latencyHint: 'interactive' });
    }
    if (ctx.state !== 'running') void ctx.resume();
    return ctx;
  }

  async function withStation(fn: (s: LoopStation) => unknown) {
    const audio = unlockAudio();
    if (!station) {
      const { LoopStation } = await loadEngine();
      if (!station) {
        station = new LoopStation(audio);
        station.on(onEvent);
      }
    }
    await fn(station);
  }

  // ── Messages ───────────────────────────────────────────────────────────────

  let msgTimer: ReturnType<typeof setTimeout> | undefined;
  let msgActive = false;

  function defaultMessage(): string {
    if (!station || station.mic === 'idle' || station.mic === 'asking') {
      return 'Your browser will ask for the mic. Nothing leaves this page.';
    }
    if (station.hasLoops) return 'Tap a loop to mute it. Hold it (or ✕) to clear.';
    return root.dataset.mode === '3d' ? 'Tap a pad to record. Play the keys too.' : 'Tap a circle to record.';
  }

  function show(text: string, tone: 'info' | 'warn' = 'info', ms = MESSAGE_MS) {
    msg.textContent = text;
    msg.dataset.tone = tone;
    live.textContent = text;
    msgActive = true;
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => {
      msgActive = false;
      msg.textContent = defaultMessage();
      msg.dataset.tone = 'info';
    }, ms);
  }

  function onEvent(e: StationEvent) {
    if (e.type === 'say') show(e.text, e.tone);
    else if (e.type === 'tip') show('On speakers? Headphones stop loops recording each other.', 'info', 7000);
    render();
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  const STATE_TEXT: Record<string, string> = {
    empty: 'Tap to record',
    waiting: 'Count-in',
    recording: 'Recording',
    processing: 'Saving',
    loop: 'Looping',
  };

  function render() {
    const s = station;
    slotEls.forEach((el, i) => {
      const slot = s?.slots[i];
      const state = slot?.state ?? 'empty';
      const muted = !!slot?.muted;
      el.dataset.state = state;
      el.toggleAttribute('data-muted', muted);
      const text = state === 'loop' && muted ? 'Muted' : STATE_TEXT[state];
      if (state !== 'waiting') nums[i].textContent = String(i + 1);
      labels[i].textContent = text;
      const action =
        state === 'empty' ? 'record' : state === 'loop' ? (muted ? 'unmute' : 'mute') : state === 'processing' ? '' : 'cancel';
      pads[i].setAttribute('aria-label', `Loop ${i + 1}: ${text.toLowerCase()}${action ? `. Tap to ${action}` : ''}`);
      pads[i].setAttribute('aria-pressed', state === 'loop' ? String(!muted) : 'false');
      clears[i].hidden = state !== 'loop';
      if (state === 'empty' || state === 'processing') rings[i].style.strokeDashoffset = '1';
    });
    const playing = !!s?.playing;
    root.toggleAttribute('data-playing', playing);
    playBtn.setAttribute('aria-pressed', String(playing));
    playLabel.textContent = playing ? 'Stop' : 'Play';
    for (const input of beatInputs) input.checked = input.value === (s?.beat ?? '');
    phonesBtn.setAttribute('aria-checked', String(!!s?.headphones));
    downloadBtn.disabled = !s?.canExport;
    if (!msgActive) msg.textContent = defaultMessage();
    if (playing || s?.rec) startFrames();
  }

  let raf = 0;
  function startFrames() {
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function frame() {
    raf = 0;
    const s = station;
    if (!s) return;
    const now = s.ctx.currentTime;
    const beat = beatDur(s.bpm);
    const loopPhase = s.playing ? phase(now, s.origin, s.loopDur) : 0;
    const beats = LOOP_BARS * BEATS_PER_BAR;
    const current = s.playing && now >= s.origin ? Math.floor(loopPhase * beats) : -1;
    dots.forEach((d, k) => d.toggleAttribute('data-on', k === current));

    s.slots.forEach((slot, i) => {
      const el = slotEls[i];
      let progress = 0;
      if (slot.state === 'loop' && s.playing) progress = loopPhase;
      if (s.rec?.slot === i && s.rec.start !== Infinity) {
        if (slot.state === 'recording') progress = Math.min(1, (now - s.rec.start) / (s.rec.end - s.rec.start));
        if (slot.state === 'waiting') nums[i].textContent = String(Math.max(1, Math.ceil((s.rec.start - now) / beat - 1e-6)));
      }
      rings[i].style.strokeDashoffset = String(1 - progress);
      const level = slot.state === 'loop' && s.playing ? Math.min(1, s.level(i) * 3) : 0;
      el.style.setProperty('--level', level.toFixed(3));
    });

    if (s.playing || s.rec) startFrames();
    else slotEls.forEach((el) => el.style.setProperty('--level', '0'));
  }

  // ── Input ──────────────────────────────────────────────────────────────────

  const tap = (i: number) => void withStation((s) => s.tap(i));
  const clear = (i: number) => void withStation((s) => s.clear(i));

  pads.forEach((pad, i) => {
    let hold: ReturnType<typeof setTimeout> | undefined;
    let held = false;
    const cancelHold = () => {
      clearTimeout(hold);
      slotEls[i].removeAttribute('data-holding');
    };
    pad.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || station?.slots[i].state !== 'loop') return;
      held = false;
      slotEls[i].setAttribute('data-holding', '');
      hold = setTimeout(() => {
        held = true;
        cancelHold();
        navigator.vibrate?.(12);
        clear(i);
      }, LONG_PRESS_MS);
    });
    for (const type of ['pointerup', 'pointerleave', 'pointercancel'] as const) pad.addEventListener(type, cancelHold);
    pad.addEventListener('contextmenu', (e) => e.preventDefault());
    pad.addEventListener('click', () => {
      if (held) {
        held = false;
        return;
      }
      tap(i);
    });
    pad.addEventListener('keydown', (e) => {
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        clear(i);
      }
    });
  });

  clears.forEach((btn, i) =>
    btn.addEventListener('click', () => {
      clear(i);
      pads[i].focus();
    }),
  );

  playBtn.addEventListener('click', () => void withStation((s) => s.toggle()));

  for (const input of beatInputs) {
    input.addEventListener('change', () => {
      if (input.checked) void withStation((s) => s.setBeat(input.value || null));
    });
  }

  phonesBtn.addEventListener('click', () =>
    void withStation(async (s) => {
      await s.setHeadphones(!s.headphones);
      show(s.headphones ? 'Headphones: the cleanest sound.' : 'Speakers: echo cancelling is on.');
    }),
  );

  downloadBtn.addEventListener('click', () =>
    void withStation(async (s) => {
      downloadBtn.setAttribute('aria-busy', 'true');
      try {
        const wav = await s.exportMix();
        if (!wav) {
          show('Nothing to download yet.');
          return;
        }
        const url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = mixFileName();
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        show('Saved your mix as a WAV.');
      } catch {
        show('This browser couldn’t make the file.', 'warn');
      } finally {
        downloadBtn.removeAttribute('aria-busy');
      }
    }),
  );

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (document.documentElement.classList.contains('menu-open')) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest('input[type="text"], textarea, select, [contenteditable], dialog')) return;
    if (/^[1-4]$/.test(e.key)) {
      e.preventDefault();
      tap(Number(e.key) - 1);
      pads[Number(e.key) - 1].focus({ preventScroll: true });
    } else if (e.key === ' ' && !(t?.matches('button, input, a') && t !== playBtn)) {
      e.preventDefault();
      void withStation((s) => s.toggle());
    }
  });

  // ── Keys ──────────────────────────────────────────────────────────────────

  // Two rows of the computer keyboard: Z… is the low octave, A… the high one.
  const NOTE_KEYS: Record<string, number> = {};
  'zsxdcvgbhnjm'.split('').forEach((k, i) => (NOTE_KEYS[k] = 48 + i));
  'awsedftgyhujk'.split('').forEach((k, i) => (NOTE_KEYS[k] = 60 + i));
  const held = new Set<number>();
  const noteOn = (m: number) => {
    held.add(m);
    void withStation((s) => {
      if (held.has(m)) s.noteOn(m);
    });
  };
  const noteOff = (m: number) => {
    held.delete(m);
    station?.noteOff(m);
  };
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || root.dataset.mode !== '3d') return;
    if (document.documentElement.classList.contains('menu-open')) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest('input[type="text"], textarea, select, [contenteditable], dialog')) return;
    const m = NOTE_KEYS[e.key.toLowerCase()];
    if (m === undefined) return;
    e.preventDefault();
    noteOn(m);
    scene?.press(`key:${m}`, true);
  });
  document.addEventListener('keyup', (e) => {
    const m = NOTE_KEYS[e.key.toLowerCase()];
    if (m === undefined || !held.has(m)) return;
    noteOff(m);
    scene?.press(`key:${m}`, false);
  });
  window.addEventListener('blur', () => {
    for (const m of [...held]) {
      noteOff(m);
      scene?.press(`key:${m}`, false);
    }
  });

  // ── 3D ────────────────────────────────────────────────────────────────────

  let scene: LoopScene | null = null;
  const BEAT_IDS = [null, ...BEATS.map((b) => b.id)];

  function view(): LoopView {
    const s = station;
    const now = s?.ctx.currentTime ?? 0;
    const loopPhase = s?.playing ? phase(now, s.origin, s.loopDur) : 0;
    const beats = LOOP_BARS * BEATS_PER_BAR;
    let count = 0;
    if (s?.rec && s.rec.start !== Infinity && now < s.rec.start) count = Math.max(1, Math.ceil((s.rec.start - now) / beatDur(s.bpm) - 1e-6));
    return {
      slots: [0, 1, 2, 3].map((i) => {
        const slot = s?.slots[i];
        let progress = slot?.state === 'loop' ? loopPhase : 0;
        if (s?.rec?.slot === i && slot?.state === 'recording') progress = Math.min(1, (now - s.rec.start) / (s.rec.end - s.rec.start));
        return {
          state: slot?.state ?? 'empty',
          muted: !!slot?.muted,
          progress,
          level: slot?.state === 'loop' && s?.playing ? s.level(i) : 0,
        };
      }),
      playing: !!s?.playing,
      bpm: s?.bpm ?? BPM,
      beatLabel: BEATS.find((b) => b.id === s?.beat)?.label ?? 'No beat',
      beatStep: s?.playing && now >= s.origin ? Math.floor(loopPhase * beats) : -1,
      count,
      headphones: !!s?.headphones,
      canSave: !!s?.canExport,
      message: msg.textContent ?? '',
    };
  }

  function webglOk(): boolean {
    try {
      const c = document.createElement('canvas');
      return !!(c.getContext('webgl2') ?? c.getContext('webgl'));
    } catch {
      return false;
    }
  }

  async function loadScene() {
    const canvas = root.querySelector<HTMLCanvasElement>('[data-canvas]');
    const stage = root.querySelector<HTMLElement>('[data-stage]');
    // ?flat keeps the plain buttons (and the end-to-end test uses it).
    if (!canvas || !stage || new URLSearchParams(location.search).has('flat') || !webglOk()) {
      root.dataset.mode = 'flat';
      return;
    }
    try {
      const { LoopScene } = await import('./scene');
      scene = new LoopScene(
        canvas,
        view,
        {
          pad: tap,
          clear,
          play: () => void withStation((s) => s.toggle()),
          beat: () =>
            void withStation((s) => {
              const next = BEAT_IDS[(BEAT_IDS.indexOf(s.beat) + 1) % BEAT_IDS.length];
              s.setBeat(next);
              show(next ? `Beat: ${BEATS.find((b) => b.id === next)!.label}.` : 'Beat off.');
            }),
          phones: () => phonesBtn.click(),
          save: () => downloadBtn.click(),
          noteOn,
          noteOff,
        },
        { reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches },
      );
      root.dataset.mode = '3d';
      if (!msgActive) msg.textContent = defaultMessage();
      new ResizeObserver(() => scene?.resize()).observe(stage);
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        scene?.dispose();
        scene = null;
        root.dataset.mode = 'flat';
      });
    } catch (err) {
      console.warn('loops: 3D unavailable', err);
      scene = null;
      root.dataset.mode = 'flat';
    }
  }
  void loadScene();

  root.dataset.ready = '';
  render();
}
