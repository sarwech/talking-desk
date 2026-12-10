/**
 * The voice line under the face in talk mode: one thin soft-white line that
 * ripples with how loud the AI is speaking, breathes while it listens and
 * drifts slowly while it thinks.
 *
 * Drawn on a canvas on requestAnimationFrame while talk mode is on. Each frame
 * reuses the same buffers and paint objects, so nothing is allocated per
 * frame. With reduced motion the ripple holds still and only its height
 * follows the voice, slowly.
 */

export type LineMode = 'idle' | 'listening' | 'thinking' | 'speaking';

interface ModeStyle {
  /** Resting height, 0..1 of the half-height. */
  base: number;
  /** How fast the ripple travels at rest (rad/s); loudness adds to it. */
  speed: number;
}

const MODES: Record<LineMode, ModeStyle> = {
  idle: { base: 0.04, speed: 0.5 },
  listening: { base: 0.07, speed: 0.8 },
  thinking: { base: 0.16, speed: 1.6 },
  speaking: { base: 0.1, speed: 1.6 },
};

/**
 * Loudness is measured against the loudest recent level (never below this), so
 * the voice SDK's levels and type mode's both fill the line.
 */
const PEAK_FLOOR = 0.12;
const PEAK_FALL_MS = 2500;
/** How much of the height the voice takes at its loudest (the rest is the resting height). */
const VOICE_SHARE = 0.9;
const SPEED_PER_AMP = 5;
const ATTACK_MS = 55;
const RELEASE_MS = 200;
const REDUCED_ATTACK_MS = 260;
const REDUCED_RELEASE_MS = 520;
const REDUCED_MAX = 0.45;
/** A frame gap longer than this (tab switch, breakpoint) is treated as this. */
const MAX_DT_MS = 100;
const TAU = Math.PI * 2;

/** The line's motion as plain numbers: smoothed height and the ripple's phase. */
export class LineMotion {
  mode: LineMode = 'idle';
  reducedMotion = false;
  /** Current height, 0..1 of the half-height. */
  amp = 0;
  /** Where the ripple is (radians). */
  phase = 0;
  /** Seconds since start, for the resting breath. */
  t = 0;
  /** The loudest recent level. */
  peak = PEAK_FLOOR;

  update(dtMs: number, level: number): void {
    const dt = Math.min(Math.max(dtMs, 0), MAX_DT_MS);
    const style = MODES[this.mode];
    const reduced = this.reducedMotion;
    this.t += dt / 1000;
    // At rest it breathes a little (not with reduced motion).
    const breath = reduced ? 1 : 0.75 + 0.25 * Math.sin(this.t * 1.5);
    const loud = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
    this.peak = Math.max(PEAK_FLOOR, loud, this.peak * Math.exp(-dt / PEAK_FALL_MS));
    let target = style.base * breath + (loud / this.peak) * VOICE_SHARE;
    if (target > 1) target = 1;
    if (reduced && target > REDUCED_MAX) target = REDUCED_MAX;
    const rising = target > this.amp;
    const tau = reduced ? (rising ? REDUCED_ATTACK_MS : REDUCED_RELEASE_MS) : rising ? ATTACK_MS : RELEASE_MS;
    this.amp += (target - this.amp) * (1 - Math.exp(-dt / tau));
    // Wrapped at 1000 turns, where all three waves (×1, ×1.7, ×2.3) are back in step.
    if (!reduced) this.phase = (this.phase + (dt / 1000) * (style.speed + this.amp * SPEED_PER_AMP)) % (TAU * 1000);
  }
}

/**
 * Writes the line's shape into `out`: one y offset per point, -amp…amp, as a
 * fraction of the half-height. Three travelling waves under a window that
 * rests both ends on the centre line. Allocation-free; returns `out`.
 */
export function shapeLine(out: Float32Array, phase: number, amp: number): Float32Array {
  const last = out.length - 1;
  for (let i = 0; i <= last; i++) {
    const x = last > 0 ? i / last : 0.5;
    const w = Math.sin(Math.PI * x);
    const s =
      0.6 * Math.sin(TAU * 1.6 * x + phase) +
      0.3 * Math.sin(TAU * 3.1 * x - phase * 1.7) +
      0.1 * Math.sin(TAU * 5.3 * x + phase * 2.3);
    out[i] = amp * w * w * s;
  }
  return out;
}

export interface VoiceLineOptions {
  /** Output loudness 0..1 right now. */
  level: () => number;
  /** Defaults to the visitor's prefers-reduced-motion (and follows changes). */
  reducedMotion?: boolean;
  /** Points across the line (default 72). */
  points?: number;
}

/** The fainter second line: behind in phase, lower. */
const ECHO_LAG = 0.9;
const ECHO_SCALE = 0.55;
const ECHO_ALPHA = 0.35;
const LINE_WIDTH = 1.6;

export class VoiceLine {
  readonly motion = new LineMotion();

  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly main: Float32Array;
  private readonly echo: Float32Array;
  private readonly resize: ResizeObserver | undefined;
  private readonly reducedQuery: MediaQueryList | undefined;
  private width = 0;
  private height = 0;
  private stroke: CanvasGradient | string = '#fff';
  private raf = 0;
  private last = 0;
  private running = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly opts: VoiceLineOptions,
  ) {
    this.ctx = canvas.getContext('2d');
    const n = Math.max(8, opts.points ?? 72);
    this.main = new Float32Array(n);
    this.echo = new Float32Array(n);
    if (opts.reducedMotion !== undefined) this.motion.reducedMotion = opts.reducedMotion;
    else if (typeof matchMedia === 'function') {
      this.reducedQuery = matchMedia('(prefers-reduced-motion: reduce)');
      this.motion.reducedMotion = this.reducedQuery.matches;
      this.reducedQuery.addEventListener('change', this.onReducedMotion);
    }
    if (typeof ResizeObserver === 'function') {
      this.resize = new ResizeObserver(() => this.measure());
      this.resize.observe(canvas);
    }
  }

  setMode(mode: LineMode): void {
    this.motion.mode = mode;
  }

  start(): void {
    if (this.running || !this.ctx) return;
    this.running = true;
    this.measure();
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  /** Stops drawing and clears the line. */
  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.motion.amp = 0;
    this.ctx?.clearRect(0, 0, this.width, this.height);
  }

  dispose(): void {
    this.stop();
    this.resize?.disconnect();
    this.reducedQuery?.removeEventListener('change', this.onReducedMotion);
  }

  private readonly frame = (now: number) => {
    if (!this.running) return;
    let level = 0;
    try {
      level = this.opts.level();
    } catch {
      level = 0;
    }
    const motion = this.motion;
    motion.update(now - this.last, level);
    this.last = now;
    shapeLine(this.main, motion.phase, motion.amp);
    shapeLine(this.echo, motion.phase - ECHO_LAG, motion.amp * ECHO_SCALE);
    this.draw();
    this.raf = requestAnimationFrame(this.frame);
  };

  /** Sizes the backing store to the element (crisp at any pixel ratio) and rebuilds the paint. */
  private measure() {
    const ctx = this.ctx;
    if (!ctx) return;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(devicePixelRatio || 1, 3);
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (this.canvas.width !== bw) this.canvas.width = bw;
    if (this.canvas.height !== bh) this.canvas.height = bh;
    this.width = w;
    this.height = h;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // The colour comes from CSS (`color` on the canvas); the ends fade out.
    const color = getComputedStyle(this.canvas).color || '#fff';
    const g = ctx.createLinearGradient(0, 0, w, 0);
    g.addColorStop(0, 'transparent');
    g.addColorStop(0.18, color);
    g.addColorStop(0.82, color);
    g.addColorStop(1, 'transparent');
    this.stroke = g;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }

  private draw() {
    const ctx = this.ctx!;
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.strokeStyle = this.stroke;
    ctx.globalAlpha = ECHO_ALPHA;
    ctx.lineWidth = LINE_WIDTH * 0.75;
    this.trace(this.echo);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = LINE_WIDTH;
    this.trace(this.main);
    ctx.stroke();
  }

  /** A smooth path through the points (quadratic curves via the midpoints). */
  private trace(ys: Float32Array) {
    const ctx = this.ctx!;
    const n = ys.length;
    const mid = this.height / 2;
    const half = mid - LINE_WIDTH;
    const dx = this.width / (n - 1);
    ctx.beginPath();
    ctx.moveTo(0, mid + ys[0] * half);
    for (let i = 1; i < n - 1; i++) {
      const x = i * dx;
      const y = mid + ys[i] * half;
      const nextY = mid + ys[i + 1] * half;
      ctx.quadraticCurveTo(x, y, x + dx / 2, (y + nextY) / 2);
    }
    ctx.lineTo(this.width, mid + ys[n - 1] * half);
  }

  private readonly onReducedMotion = (e: MediaQueryListEvent) => {
    this.motion.reducedMotion = e.matches;
  };
}
