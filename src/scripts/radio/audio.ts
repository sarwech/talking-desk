/**
 * The radio's sound: procedural static (with a faint tuning whistle) that
 * crossfades into the station as the needle comes in, a volume control, and a
 * level for the speaker to pulse with.
 *
 * The show plays from its podcast host's URL in an <audio> element. Most hosts
 * send CORS headers, so the element is routed through Web Audio: the signal
 * can be muffled while half-tuned, faded on iOS (which ignores element.volume)
 * and measured for the speaker. Some hosts' redirect chains don't send them;
 * those stations play from a second, plain element (faded with .volume) and the
 * speaker follows a made-up talking envelope instead.
 */
import { mix } from './dial';

type AC = typeof AudioContext;
const FADE = 400;

// 0.1 s of silence: lets iOS unlock an element inside the first tap.
const SILENCE =
  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

export interface Track {
  id: string;
  url: string;
  /** Where to start, seconds. */
  at?: number;
  /** false: the host doesn't allow cross-origin reads, so skip Web Audio for it. */
  cors?: boolean;
}

export type AudioEvent =
  | { type: 'playing'; id: string }
  | { type: 'waiting'; id: string }
  | { type: 'failed'; id: string }
  | { type: 'time'; id: string; time: number };

export class RadioAudio {
  readonly ctx: AudioContext;
  private master: GainNode;
  private analyser: AnalyserNode;
  private noiseGain: GainNode;
  private whistle: OscillatorNode;
  private whistleGain: GainNode;
  private showGain: GainNode;
  private tone: BiquadFilterNode;
  private corsEl: HTMLAudioElement;
  private plainEl: HTMLAudioElement;
  private noCors = new Set<string>();
  private track: Track | null = null;
  private el: HTMLAudioElement | null = null;
  private level = new Uint8Array(512);
  private volume = 0.8;
  private show = 0;
  private on = false;
  private listeners: ((e: AudioEvent) => void)[] = [];

  constructor() {
    const Ctor: AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: AC }).webkitAudioContext;
    const ctx = (this.ctx = new Ctor({ latencyHint: 'playback' }));
    this.master = ctx.createGain();
    this.master.gain.value = 0;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.5;
    this.master.connect(ctx.destination);

    // Static: two seconds of shaped noise with crackles, looped.
    const noise = ctx.createBufferSource();
    noise.buffer = staticBuffer(ctx);
    noise.loop = true;
    // The buffer's last FADE samples are blended into its start: loop short of them.
    noise.loopEnd = noise.buffer.duration - FADE / ctx.sampleRate;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 2200;
    band.Q.value = 0.45;
    this.noiseGain = ctx.createGain();
    this.noiseGain.gain.value = 0;
    noise.connect(band).connect(this.noiseGain).connect(this.master);
    noise.start();

    this.whistle = ctx.createOscillator();
    this.whistle.type = 'sine';
    this.whistleGain = ctx.createGain();
    this.whistleGain.gain.value = 0;
    this.whistle.connect(this.whistleGain).connect(this.master);
    this.whistle.start();

    // The show, through a low-pass that opens up as it tunes in.
    this.corsEl = makeAudio(true);
    this.plainEl = makeAudio(false);
    this.tone = ctx.createBiquadFilter();
    this.tone.type = 'lowpass';
    this.tone.Q.value = 0.9;
    this.showGain = ctx.createGain();
    this.showGain.gain.value = 0;
    ctx.createMediaElementSource(this.corsEl).connect(this.tone).connect(this.showGain);
    this.showGain.connect(this.master);
    this.showGain.connect(this.analyser);

    for (const el of [this.corsEl, this.plainEl]) this.watch(el);
  }

  subscribe(fn: (e: AudioEvent) => void) {
    this.listeners.push(fn);
  }
  private emit(e: AudioEvent) {
    for (const fn of this.listeners) fn(e);
  }

  private watch(el: HTMLAudioElement) {
    const current = () => (this.el === el && this.track ? this.track.id : null);
    el.addEventListener('playing', () => {
      const id = current();
      if (id) this.emit({ type: 'playing', id });
    });
    el.addEventListener('waiting', () => {
      const id = current();
      if (id) this.emit({ type: 'waiting', id });
    });
    el.addEventListener('timeupdate', () => {
      const id = current();
      if (id) this.emit({ type: 'time', id, time: el.currentTime });
    });
    el.addEventListener('error', () => {
      const id = current();
      if (!id || !this.track || el.src === SILENCE || !el.src) return;
      if (el === this.corsEl && !this.noCors.has(id)) {
        // Probably a host without CORS headers: try again without Web Audio.
        this.noCors.add(id);
        this.load(this.track);
      } else {
        this.emit({ type: 'failed', id });
      }
    });
  }

  /** Call inside the tap that switches the radio on: iOS only allows sound to start from one. */
  unlock() {
    if (this.ctx.state !== 'running') void this.ctx.resume();
    for (const el of [this.corsEl, this.plainEl]) {
      if (!el.src) {
        el.src = SILENCE;
        el.play().catch(() => {});
      }
    }
  }

  /** Switched on: sound fades in. Off: everything stops. */
  setPower(on: boolean) {
    this.on = on;
    const t = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setTargetAtTime(on ? this.volume : 0, t, on ? 0.08 : 0.05);
    if (on) {
      if (this.ctx.state !== 'running') void this.ctx.resume();
      if (this.el && this.track) this.el.play().catch(() => {});
    } else {
      this.el?.pause();
    }
  }

  setVolume(v: number) {
    this.volume = Math.min(1, Math.max(0, v));
    if (this.on) this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.05);
    this.applyPlainVolume();
  }

  /** Tunes to a track (or none). Keeps playing the same one if it's already loaded. */
  load(track: Track | null) {
    if (track?.cors === false) this.noCors.add(track.id);
    if (track && this.track && this.el && track.id === this.track.id && track.url === this.track.url && this.el === this.elementFor(track)) return;
    const prev = this.el;
    this.track = track;
    if (!track) {
      prev?.pause();
      this.el = null;
      return;
    }
    if (track.cors === false) this.noCors.add(track.id);
    const el = this.elementFor(track);
    if (prev && prev !== el) prev.pause();
    this.el = el;
    el.src = track.url;
    const at = track.at ?? 0;
    if (at > 0) {
      const seek = () => {
        if (this.el === el && el.duration > at) el.currentTime = at;
      };
      el.addEventListener('loadedmetadata', seek, { once: true });
    }
    this.applyPlainVolume();
    if (this.on) el.play().catch(() => {});
  }

  private elementFor(track: Track): HTMLAudioElement {
    return this.noCors.has(track.id) ? this.plainEl : this.corsEl;
  }

  /** Where the playing episode is, seconds. */
  get time(): number {
    return this.el?.currentTime ?? 0;
  }
  get playing(): boolean {
    return !!this.el && !this.el.paused && this.el.readyState >= 2;
  }
  /** The element in use (for tests and the page). */
  get element(): HTMLAudioElement | null {
    return this.el;
  }
  /** Whether the current station is measured (CORS) or faked. */
  get measured(): boolean {
    return this.el === this.corsEl;
  }

  /**
   * Tuning, 0 (only static) to 1 (clear), and how far off the needle is (MHz),
   * which pitches the whistle.
   */
  setSignal(s: number, offset: number) {
    const { show, noise } = mix(s);
    this.show = show;
    const t = this.ctx.currentTime;
    this.showGain.gain.setTargetAtTime(show, t, 0.04);
    this.noiseGain.gain.setTargetAtTime(noise * 0.32, t, 0.04);
    this.tone.frequency.setTargetAtTime(700 + Math.pow(s, 2) * 19000, t, 0.05);
    // The whistle sings only while half-tuned.
    const w = Math.max(0, Math.sin(Math.PI * Math.min(1, s * 1.15))) * 0.018;
    this.whistleGain.gain.setTargetAtTime(w, t, 0.05);
    this.whistle.frequency.setTargetAtTime(220 + Math.abs(offset) * 2600, t, 0.03);
    this.applyPlainVolume();
  }

  private applyPlainVolume() {
    // Desktop browsers honour .volume; iOS plays it at full volume.
    this.plainEl.volume = Math.min(1, Math.max(0, this.show * this.volume));
  }

  /** How loud the show is right now, 0–1: measured when possible, else a convincing guess. */
  showLevel(now = performance.now()): number {
    if (!this.on || !this.playing) return 0;
    if (this.el === this.corsEl) {
      this.analyser.getByteTimeDomainData(this.level);
      let sum = 0;
      for (let i = 0; i < this.level.length; i++) {
        const v = (this.level[i] - 128) / 128;
        sum += v * v;
      }
      return Math.min(1, Math.sqrt(sum / this.level.length) * 4);
    }
    return fakeEnvelope(now / 1000) * this.show;
  }
}

function makeAudio(cors: boolean): HTMLAudioElement {
  const el = new Audio();
  if (cors) el.crossOrigin = 'anonymous';
  el.preload = 'auto';
  el.setAttribute('playsinline', '');
  el.dataset.radioAudio = cors ? 'cors' : 'plain';
  // Kept in the DOM so tests (and devtools) can find it.
  el.hidden = true;
  document.body.append(el);
  return el;
}

/** Syllable-ish bursts: what speech looks like on a VU meter. */
export function fakeEnvelope(t: number): number {
  const syllable = Math.max(0, Math.sin(t * 2 * Math.PI * 3.7) * 0.6 + Math.sin(t * 2 * Math.PI * 5.3 + 1.3) * 0.4);
  const phrase = 0.55 + 0.45 * Math.sin(t * 2 * Math.PI * 0.31) * Math.sin(t * 2 * Math.PI * 0.13 + 0.7);
  return Math.min(1, syllable * Math.max(0, phrase) * 0.55);
}

/** Two seconds of radio static: pinkish noise, slow flutter and the odd crackle. */
function staticBuffer(ctx: BaseAudioContext): AudioBuffer {
  const rate = ctx.sampleRate;
  const n = rate * 2;
  const buf = ctx.createBuffer(1, n, rate);
  const d = buf.getChannelData(0);
  let seed = 0x2f6b1d;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < n; i++) {
    const w = rand();
    // Paul Kellet's cheap pink filter.
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    const pink = (b0 + b1 + b2 + w * 0.1848) * 0.2;
    const flutter = 0.75 + 0.25 * Math.sin((i / rate) * 2 * Math.PI * 3) * Math.sin((i / rate) * 2 * Math.PI * 0.5);
    d[i] = pink * flutter * 0.7 + w * 0.12;
  }
  // Crackles: short decaying clicks.
  for (let k = 0; k < 26; k++) {
    const at = Math.floor(((rand() + 1) / 2) * (n - 400));
    const amp = 0.3 + ((rand() + 1) / 2) * 0.5;
    for (let j = 0; j < 300; j++) d[at + j] += rand() * amp * Math.exp(-j / 40);
  }
  // Fade the loop's ends together so it doesn't tick.
  const fade = FADE;
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    d[i] = d[i] * g + d[n - fade + i] * (1 - g);
  }
  return buf;
}
