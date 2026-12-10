/**
 * The frame atlas's pure logic: which pre-rendered frame shows a gaze, which
 * mouth patches show a sound, what to download first, what to keep decoded.
 * No DOM, no canvas, no clock of its own, so all of it runs in unit tests;
 * avatar-atlas.ts does the drawing.
 *
 * The atlas itself (public/face/) and its manifest are documented in
 * scripts/face/README.md. Angles are degrees as the viewer sees them: + yaw
 * looks toward the viewer's right, + pitch looks up (FacePose's convention).
 */
import type { AvatarState } from './avatar';
import { VISEMES, type Viseme } from './visemes';

// ── The manifest (schema version 1) ──────────────────────────────────────────

export type Tier = 'coarse' | 'fine';
export type MouthFamily = 'plain' | 'spread' | 'round';

export interface Axis {
  min: number;
  max: number;
  step: number;
  coarseStep: number;
}
/** Closed eyes for a frame: draw blinks[strip] at (strip.x + dx, strip.y + dy). */
export interface BlinkRef {
  strip: number;
  dx: number;
  dy: number;
}
export interface Cell {
  yaw: number;
  pitch: number;
  file: string;
  tier: Tier;
  blink: BlinkRef;
  bytes: number;
}
export interface BlinkStrip {
  yaw: number;
  pitch: number;
  reaction?: string;
  file: string;
  x: number;
  y: number;
  w: number;
  h: number;
  bytes: number;
}
/** One of the poses the face may hold while speaking, and where its mouth patches go. */
export interface TalkCell {
  yaw: number;
  pitch: number;
  /** Index into cells. */
  cell: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Shape id → RGBA patch file. */
  mouths: Record<string, string>;
  /** A brow raise for this pose (RGBA, drawn over the frame at x, y), for a stressed word. Optional. */
  brow?: { file: string; x: number; y: number; w: number; h: number };
}
export interface MouthShape {
  id: string;
  family: MouthFamily;
  /** Jaw opening 0..1, comparable across families. */
  open: number;
}
export interface Reaction {
  id: string;
  file: string;
  yaw: number;
  pitch: number;
  blink: BlinkRef;
  bytes: number;
}
export interface FaceManifest {
  version: 1;
  /** Changes when anything in the folder changes: the ?v= cache key. */
  hash: string;
  /** Every full frame is size × size pixels; all rectangles are in those pixels. */
  size: number;
  poster: string;
  /** Midpoint between the eyes in the neutral frame. */
  eyes: { x: number; y: number };
  grid: { yaw: Axis; pitch: Axis };
  cells: Cell[];
  blinks: BlinkStrip[];
  talk: { cells: TalkCell[]; shapes: MouthShape[] };
  reactions: Reaction[];
  bytes?: Record<string, number>;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isAxis = (a: Axis | undefined): a is Axis =>
  !!a && isNum(a.min) && isNum(a.max) && a.step > 0 && a.coarseStep >= a.step && a.max > a.min && Number.isInteger((a.max - a.min) / a.step);

/** Checks what the runtime relies on (the grid is complete and in order, references resolve); throws a readable error otherwise. */
export function checkManifest(json: unknown): FaceManifest {
  const m = json as FaceManifest;
  const fail = (why: string): never => {
    throw new Error(`face manifest: ${why}`);
  };
  if (!m || typeof m !== 'object') fail('not an object');
  if (m.version !== 1) fail(`unsupported version ${String(m.version)}`);
  if (!isNum(m.size) || m.size < 16) fail('bad size');
  if (!isAxis(m.grid?.yaw) || !isAxis(m.grid?.pitch)) fail('bad grid');
  const { yaw, pitch } = m.grid;
  const cols = (yaw.max - yaw.min) / yaw.step + 1;
  const rows = (pitch.max - pitch.min) / pitch.step + 1;
  if (!Array.isArray(m.cells) || m.cells.length !== cols * rows) fail(`expected ${cols * rows} cells`);
  if (!Array.isArray(m.blinks)) fail('no blinks');
  m.cells.forEach((c, i) => {
    const wantYaw = yaw.min + (i % cols) * yaw.step;
    const wantPitch = pitch.min + Math.floor(i / cols) * pitch.step;
    if (c?.yaw !== wantYaw || c.pitch !== wantPitch) fail(`cell ${i} is out of order`);
    if (typeof c.file !== 'string' || !c.file) fail(`cell ${i} has no file`);
    if (c.tier !== 'coarse' && c.tier !== 'fine') fail(`cell ${i} has no tier`);
    const strip = m.blinks[c.blink?.strip];
    if (!strip || !isNum(c.blink.dx) || !isNum(c.blink.dy)) fail(`cell ${i} has no blink strip`);
  });
  for (const b of m.blinks) if (typeof b?.file !== 'string' || !isNum(b.x) || !isNum(b.y)) fail('bad blink strip');
  if (yaw.min > 0 || yaw.max < 0 || pitch.min > 0 || pitch.max < 0) fail('the grid has no neutral cell');
  if (m.cells[neutralIndex(m)].tier !== 'coarse') fail('the neutral cell must be coarse');
  if (!Array.isArray(m.talk?.cells) || !Array.isArray(m.talk?.shapes)) fail('no talk block');
  for (const t of m.talk.cells) {
    if (!m.cells[t.cell] || m.cells[t.cell].yaw !== t.yaw || m.cells[t.cell].pitch !== t.pitch) fail('talk cell points at the wrong frame');
    for (const s of m.talk.shapes) if (typeof t.mouths?.[s.id] !== 'string') fail(`talk cell ${t.yaw} lacks mouth ${s.id}`);
  }
  for (const s of m.talk.shapes) {
    if (!['plain', 'spread', 'round'].includes(s.family) || !isNum(s.open) || s.open <= 0) fail(`bad mouth shape ${s?.id}`);
  }
  if (!Array.isArray(m.reactions)) m.reactions = [];
  if (!m.eyes || !isNum(m.eyes.x) || !isNum(m.eyes.y)) m.eyes = { x: m.size / 2, y: m.size * 0.42 };
  if (typeof m.hash !== 'string') m.hash = '';
  return m;
}

// ── The gaze grid ────────────────────────────────────────────────────────────

const clamp = (x: number, lo: number, hi: number) => (x > lo ? (x < hi ? x : hi) : lo);
const clamp01 = (x: number) => clamp(x, 0, 1);

const snap = (v: number, axis: Axis, step: number) => clamp(Math.round(v / step) * step, axis.min, axis.max);

/** Index of the cell at exactly (yaw, pitch), which must be on the grid. */
export function cellAt(m: FaceManifest, yaw: number, pitch: number): number {
  const { yaw: y, pitch: p } = m.grid;
  const cols = (y.max - y.min) / y.step + 1;
  return ((pitch - p.min) / p.step) * cols + (yaw - y.min) / y.step;
}

export function neutralIndex(m: FaceManifest): number {
  return cellAt(m, 0, 0);
}

/** The cell nearest a gaze, on the full grid or on the coarse one only. */
export function nearestCell(m: FaceManifest, yaw: number, pitch: number, tier: Tier): number {
  const { yaw: y, pitch: p } = m.grid;
  const coarse = tier === 'coarse';
  return cellAt(m, snap(yaw, y, coarse ? y.coarseStep : y.step), snap(pitch, p, coarse ? p.coarseStep : p.step));
}

/** The smallest gap between distinct values, or Infinity when there is only one. */
function talkStep(values: number[]): number {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  let step = Number.POSITIVE_INFINITY;
  for (let i = 1; i < sorted.length; i++) step = Math.min(step, sorted[i] - sorted[i - 1]);
  return step;
}

/** How far a held frame may trail the gaze, in steps of its tier, before the next one takes over. */
export const HYSTERESIS = 0.6;

/**
 * Nearest-frame choice that never flickers between two neighbours: the
 * current cell is kept until the gaze is more than HYSTERESIS of a step from
 * it on either axis. While talking, only the talk cells are offered.
 */
export class CellPicker {
  tier: Tier;
  /** The chosen cell (index into manifest.cells). */
  current: number;
  private readonly talkCells: readonly TalkCell[];
  /** The talk grid's spacing on each axis (Infinity on an axis it doesn't vary along). */
  private readonly talkStep: { yaw: number; pitch: number };

  constructor(
    private readonly m: FaceManifest,
    tier: Tier = 'fine',
  ) {
    this.tier = tier;
    this.current = neutralIndex(m);
    this.talkCells = [...m.talk.cells].sort((a, b) => a.yaw - b.yaw);
    this.talkStep = { yaw: talkStep(this.talkCells.map((t) => t.yaw)), pitch: talkStep(this.talkCells.map((t) => t.pitch)) };
  }

  /** The cell for this gaze. */
  pick(yaw: number, pitch: number): number {
    const m = this.m;
    const cur = m.cells[this.current];
    const coarse = this.tier === 'coarse';
    const stepYaw = coarse ? m.grid.yaw.coarseStep : m.grid.yaw.step;
    const stepPitch = coarse ? m.grid.pitch.coarseStep : m.grid.pitch.step;
    const offGrid = coarse && cur.tier !== 'coarse';
    if (offGrid || Math.abs(yaw - cur.yaw) > HYSTERESIS * stepYaw || Math.abs(pitch - cur.pitch) > HYSTERESIS * stepPitch) {
      this.current = nearestCell(m, yaw, pitch, this.tier);
    }
    return this.current;
  }

  /**
   * The talk cell for this gaze, with the same hysteresis between neighbours.
   * Distances are counted in steps of the talk grid on each axis; an atlas whose
   * talk cells all share one pitch picks by yaw alone.
   */
  pickTalk(yaw: number, pitch = 0): number {
    const cells = this.talkCells;
    if (cells.length === 0) return this.pick(yaw, 0);
    const sy = this.talkStep.yaw;
    const sp = this.talkStep.pitch;
    const far = (c: TalkCell) => ((c.yaw - yaw) / sy) ** 2 + ((c.pitch - pitch) / sp) ** 2;
    let held = -1;
    let best = 0;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i].cell === this.current) held = i;
      if (far(cells[i]) < far(cells[best])) best = i;
    }
    if (held >= 0 && best !== held) {
      // Keep the held pose until the gaze is clearly nearer another, on either axis.
      const h = cells[held];
      if (Math.abs(yaw - h.yaw) <= HYSTERESIS * sy && Math.abs(pitch - h.pitch) <= HYSTERESIS * sp) best = held;
    }
    this.current = cells[best].cell;
    return this.current;
  }

  /** Which talk cell `cell` is (index into manifest.talk.cells), or -1. */
  talkIndex(cell: number): number {
    const cells = this.m.talk.cells;
    for (let i = 0; i < cells.length; i++) if (cells[i].cell === cell) return i;
    return -1;
  }
}

/**
 * The decoded cell to show for `want`: itself when it is ready, else the
 * nearest one that is (keeping `shown` on a tie, so nothing flickers while a
 * frame decodes). -1 when nothing is ready. `ready[i]` is truthy for decoded cells.
 */
export function nearestReady(m: FaceManifest, want: number, ready: ArrayLike<number>, shown = -1): number {
  if (ready[want]) return want;
  const cells = m.cells;
  const w = cells[want];
  const sy = m.grid.yaw.step;
  const sp = m.grid.pitch.step;
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < cells.length; i++) {
    if (!ready[i]) continue;
    const dy = (cells[i].yaw - w.yaw) / sy;
    const dp = (cells[i].pitch - w.pitch) / sp;
    const d = dy * dy + dp * dp;
    if (d < bestD || (d === bestD && i === shown)) {
      best = i;
      bestD = d;
    }
  }
  return best;
}

/**
 * Download order for a tier: the cells of that tier, nearest the neutral pose
 * first (ties: the eye line before up and down), so the first glances are
 * covered before the far corners. 'fine' lists only the cells the coarse tier lacks.
 * With a `limit` on the gaze, the poses beyond it are left out: they would
 * never be shown, and they are most of the atlas.
 */
export function loadOrder(m: FaceManifest, tier: Tier, limit?: GazeLimit): number[] {
  const sy = m.grid.yaw.step;
  const sp = m.grid.pitch.step;
  const dist = (i: number) => Math.hypot(m.cells[i].yaw / sy, m.cells[i].pitch / sp);
  const within = (i: number) => !limit || (Math.abs(m.cells[i].yaw) <= limit.yaw && Math.abs(m.cells[i].pitch) <= limit.pitch);
  return m.cells
    .map((_, i) => i)
    .filter((i) => m.cells[i].tier === tier && within(i))
    .sort((a, b) => dist(a) - dist(b) || Math.abs(m.cells[a].pitch) - Math.abs(m.cells[b].pitch) || a - b);
}

/** The cell's neighbours on its tier's grid (up to 8), for decoding ahead of the gaze. Appends to `out`, returns the count added. */
export function neighbours(m: FaceManifest, cell: number, tier: Tier, out: number[]): number {
  const { yaw: y, pitch: p } = m.grid;
  const c = m.cells[cell];
  const stepYaw = tier === 'coarse' ? y.coarseStep : y.step;
  const stepPitch = tier === 'coarse' ? p.coarseStep : p.step;
  let n = 0;
  for (let dp = -1; dp <= 1; dp++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (!dp && !dy) continue;
      const yaw = c.yaw + dy * stepYaw;
      const pitch = c.pitch + dp * stepPitch;
      if (yaw < y.min || yaw > y.max || pitch < p.min || pitch > p.max) continue;
      out.push(cellAt(m, yaw, pitch));
      n++;
    }
  }
  return n;
}

// ── Decoded frames ───────────────────────────────────────────────────────────

/**
 * A small least-recently-used store for decoded frames (each is size² × 4 bytes, 2.4 MB at 768 px):
 * `set` beyond the capacity evicts the entry used longest ago, skipping pinned
 * keys, and hands it to `onEvict` (to close the bitmap).
 */
export class Lru<V> {
  private readonly map = new Map<number, V>();
  private readonly pinned = new Set<number>();

  constructor(
    readonly capacity: number,
    private readonly onEvict?: (key: number, value: V) => void,
  ) {}

  get size(): number {
    return this.map.size;
  }

  has(key: number): boolean {
    return this.map.has(key);
  }

  /** The value, without counting as a use. */
  peek(key: number): V | undefined {
    return this.map.get(key);
  }

  /** The value, marked as the most recently used. */
  get(key: number): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: number, value: V): void {
    const old = this.map.get(key);
    if (old !== undefined && old !== value) this.onEvict?.(key, old);
    this.map.delete(key);
    this.map.set(key, value);
    this.trim();
  }

  /** Pinned keys are never evicted (the neutral frame, the one on screen). */
  pin(key: number, pinned = true): void {
    if (pinned) this.pinned.add(key);
    else if (this.pinned.delete(key)) this.trim();
  }

  clear(): void {
    for (const [k, v] of this.map) this.onEvict?.(k, v);
    this.map.clear();
    this.pinned.clear();
  }

  private trim() {
    if (this.map.size <= this.capacity) return;
    for (const [k, v] of this.map) {
      if (this.pinned.has(k)) continue;
      this.map.delete(k);
      this.onEvict?.(k, v);
      if (this.map.size <= this.capacity) return;
    }
  }
}

// ── Gaze ─────────────────────────────────────────────────────────────────────

const SPRING_STEP_MS = 8;

/** A critically damped spring on the gaze: frames follow a glance through the poses in between rather than jumping to its end. */
export class GazeSpring {
  yaw = 0;
  pitch = 0;
  private vy = 0;
  private vp = 0;

  /** `omega` in rad/s: the gaze covers most of a jump in about 3/omega seconds. */
  constructor(public omega = 24) {}

  step(dtMs: number, targetYaw: number, targetPitch: number): void {
    const w = this.omega;
    for (let left = Math.min(dtMs, 250); left > 0; left -= SPRING_STEP_MS) {
      const h = Math.min(left, SPRING_STEP_MS) / 1000;
      this.vy += (w * w * (targetYaw - this.yaw) - 2 * w * this.vy) * h;
      this.yaw += this.vy * h;
      this.vp += (w * w * (targetPitch - this.pitch) - 2 * w * this.vp) * h;
      this.pitch += this.vp * h;
    }
  }

  jump(yaw: number, pitch: number): void {
    this.yaw = yaw;
    this.pitch = pitch;
    this.vy = this.vp = 0;
  }
}

/** Thinking: one look up and to the side, then back to the viewer. */
export const THINK_GLANCE = Object.freeze({ yaw: 11, pitch: 7, holdMs: 650 });
/** How much of the face's own wandering shows while it listens or thinks: it mostly looks at the viewer. */
const ATTENTIVE = 0.45;

/** How far the face may turn, in degrees either way, where the rest of him can't follow (he is part of a photograph). */
export interface GazeLimit {
  yaw: number;
  pitch: number;
}

/** `angle` kept within `limit` degrees either way; unchanged without a limit. */
export function withinLimit(angle: number, limit: number | undefined): number {
  if (limit === undefined || !(limit >= 0)) return angle;
  return angle > limit ? limit : angle < -limit ? -limit : angle;
}

/**
 * How far the frames carry the rest of him along with his head: frame pixels per degree of a
 * pose's yaw (to the right) and pitch (down). LivePortrait moves the shoulders and collar a
 * little whenever the head turns or nods; where the face lies on a picture of him, each frame
 * is drawn back by this much, so they stay where the picture has them.
 */
export interface BodyDrift {
  yaw: number;
  pitch: number;
}

/**
 * Where to draw the frame of a pose so that the body in it stays put: the offset in frame
 * pixels, a whole number of device pixels (`scale` = device pixels per frame pixel), so the
 * frame is not resampled on its way. (0, 0) without a drift, and always for the neutral pose.
 * Pass `out` to have it filled instead of a new object made.
 */
export function drawOffset(
  pose: { yaw: number; pitch: number },
  drift: BodyDrift | undefined,
  scale: number,
  out: { x: number; y: number } = { x: 0, y: 0 },
): { x: number; y: number } {
  const on = !!drift && scale > 0;
  // "|| 0": never -0 or NaN.
  out.x = on ? Math.round(-drift!.yaw * pose.yaw * scale) / scale || 0 : 0;
  out.y = on ? Math.round(-drift!.pitch * pose.pitch * scale) / scale || 0 : 0;
  return out;
}

/**
 * Where the atlas should look, from the face's pose (idle.ts) and what the
 * conversation is doing. Idle: the pose's whole gaze (glances, the pointer).
 * Listening: mostly the viewer. Thinking: a brief glance away, then back.
 * Speaking: the pose's gaze, within the talk cells' reach (yaw, and pitch where the atlas has it).
 */
export class GazeDirector {
  /** The gaze to aim for, before the spring and the grid. */
  yaw = 0;
  pitch = 0;
  private state: AvatarState = 'Idle';
  private thinkUntil = Number.NEGATIVE_INFINITY;
  private thinkSide = 1;

  constructor(
    /** The widest yaw a talking pose has. */
    readonly talkReach: number,
    private readonly random: () => number = Math.random,
    /** The widest pitch a talking pose has (0: speaking always faces level). */
    readonly talkPitchReach = 0,
  ) {}

  setState(state: AvatarState, nowMs: number): void {
    if (state === 'Thinking' && this.state !== 'Thinking') {
      this.thinkUntil = nowMs + THINK_GLANCE.holdMs;
      this.thinkSide = this.random() < 0.5 ? -1 : 1;
    }
    this.state = state;
  }

  /** `gazeYaw`/`gazePitch`: the pose's head + eye angles. */
  update(nowMs: number, gazeYaw: number, gazePitch: number, reducedMotion = false): void {
    if (reducedMotion) {
      this.yaw = this.pitch = 0;
      return;
    }
    switch (this.state) {
      case 'Responding':
        this.yaw = clamp(gazeYaw, -this.talkReach, this.talkReach);
        this.pitch = this.talkPitchReach > 0 ? clamp(gazePitch, -this.talkPitchReach, this.talkPitchReach) : 0;
        return;
      case 'Thinking': {
        const away = nowMs < this.thinkUntil ? 1 : 0;
        this.yaw = gazeYaw * ATTENTIVE * (1 - away) + this.thinkSide * THINK_GLANCE.yaw * away;
        this.pitch = gazePitch * ATTENTIVE * (1 - away) + THINK_GLANCE.pitch * away;
        return;
      }
      case 'Listening':
        this.yaw = gazeYaw * ATTENTIVE;
        this.pitch = gazePitch * ATTENTIVE;
        return;
      default:
        this.yaw = gazeYaw;
        this.pitch = gazePitch;
    }
  }
}

// ── The mouth ────────────────────────────────────────────────────────────────

/** What each Oculus viseme asks of the mouth: which family of shapes, and how far the jaw opens (0..1, i.e. LivePortrait's `aaa` / 85). */
export const VISEME_MOUTH: Readonly<Record<Viseme, { family: MouthFamily | 'closed'; open: number }>> = Object.freeze({
  sil: { family: 'closed', open: 0 },
  PP: { family: 'closed', open: 0 },
  FF: { family: 'spread', open: 15 / 85 },
  SS: { family: 'spread', open: 15 / 85 },
  TH: { family: 'spread', open: 20 / 85 },
  I: { family: 'spread', open: 25 / 85 },
  E: { family: 'spread', open: 40 / 85 },
  nn: { family: 'plain', open: 20 / 85 },
  DD: { family: 'plain', open: 25 / 85 },
  kk: { family: 'plain', open: 30 / 85 },
  aa: { family: 'plain', open: 70 / 85 },
  CH: { family: 'round', open: 20 / 85 },
  RR: { family: 'round', open: 20 / 85 },
  U: { family: 'round', open: 25 / 85 },
  O: { family: 'round', open: 45 / 85 },
});

const FAMILIES: readonly MouthFamily[] = ['plain', 'spread', 'round'];
const FAMILY_OF = VISEMES.map((v) => FAMILIES.indexOf(VISEME_MOUTH[v].family as MouthFamily)); // -1: closed
const OPEN_OF = VISEMES.map((v) => VISEME_MOUTH[v].open);

/** The widest the jaw goes: a stressed "aa" at full voice reaches the widest frame (a85); a weightless one stops short of it. */
export const MAX_OPEN = 1;
/**
 * The jaw is a critically damped spring on the opening (no overshoot, no
 * teleporting): it opens briskly and closes more lazily, the way a real jaw
 * does, so syllables read as one movement each rather than a flutter of
 * letters. ω in rad/s: 10–90 % of a step takes about 3.4/ω.
 */
const OPEN_OMEGA = 48; // ≈ 70 ms to open
const CLOSE_OMEGA = 22; // ≈ 150 ms to close
const SPRING_DT_MS = 4;
/**
 * The viseme table's openings are for a weight-1 sound; speech rarely reaches
 * that, and a frame atlas seen at phone size needs bigger movements than a 3D
 * head to read as talking. Stress (how loud this moment is next to the loudest
 * recent one) scales the opening between STRESS_MIN and STRESS_MAX.
 */
const OPEN_GAIN = 1.5;
const STRESS_MIN = 0.45;
const STRESS_MAX = 1.35;
/** Share of the opening that follows the voice's loudness rather than the sound's table opening, and how wide full voice opens. */
const VOICE_MIX = 0.45;
const VOICE_OPEN = 1.1;
/** Above this opening the plain family is favoured, by WIDE_PULL per unit of opening beyond it. */
const WIDE_OPEN = 0.75;
const WIDE_PULL = 3;
/** How fast the loudest recent level forgets (ms), and its floor. */
const LOUD_DECAY_MS = 1500;
const LOUD_FLOOR = 0.05;
/** The stress assumed when there is no level to measure it by (no voice mix then either). */
const UNKNOWN_STRESS = 0.6;
/** A family, once shown, stays at least this long (unless the mouth shuts): no flicker between shapes. */
const FAMILY_HOLD_MS = 130;
/** A change of family crossfades over this long. */
const FAMILY_FADE_MS = 90;
/** Another family takes over once its share beats the current one by this much (smoothed over FAMILY_SMOOTH_MS). */
const FAMILY_MARGIN = { ratio: 1.3, bias: 0.06 };
const FAMILY_SMOOTH_MS = 60;
/** A lip closure (P, B, M) at this weight shuts the mouth completely. */
const CLOSURE_FULL = 0.7;
const MIN_WEIGHT = 0.004;

export interface MouthTarget {
  /** Index into FAMILIES of the strongest family, -1 when nothing is voiced. */
  family: number;
  /** Share of each family, in FAMILIES order. */
  scores: Float32Array;
  open: number;
  /** How free the lips are to part, 0 (a full P/B/M closure, or nothing voiced) … 1. */
  free: number;
}

/**
 * Reads this frame's viseme weights (VISEMES order, 0..1, already gated by the
 * audio level) as a jaw opening and a share per mouth family. Closure visemes
 * shut the mouth however open their neighbours are. Writes into `out`.
 */
export function mouthTarget(vis: ArrayLike<number>, out: MouthTarget): MouthTarget {
  const scores = out.scores;
  scores[0] = scores[1] = scores[2] = 0;
  let open = 0;
  let total = 0;
  let closure = 0;
  for (let i = 0; i < FAMILY_OF.length; i++) {
    const w = vis[i];
    if (!(w > 0)) continue;
    const f = FAMILY_OF[i];
    if (f < 0) {
      if (w > closure) closure = w;
      continue;
    }
    scores[f] += w;
    open += w * OPEN_OF[i];
    total += w;
  }
  // Overlapping sounds blend; they don't add up to a wider mouth than either.
  if (total > 1) open /= total;
  const free = total > 0 ? 1 - clamp01(closure / CLOSURE_FULL) : 0;
  open *= free;
  out.free = free;
  let best = -1;
  let bestScore = 0;
  for (let f = 0; f < 3; f++) {
    if (scores[f] > bestScore) {
      best = f;
      bestScore = scores[f];
    }
  }
  out.family = best;
  out.open = open < MAX_OPEN ? open : MAX_OPEN;
  return out;
}

/**
 * For patches drawn one after another with source-over, the globalAlpha each
 * needs so that patch i ends up with weight w[i] in the result and the frame
 * underneath (the closed mouth) keeps 1 − Σw: alpha = w / (what is on the
 * canvas so far + w). Writes `count` alphas into `out`.
 */
export function sequentialAlphas(weights: ArrayLike<number>, count: number, out: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < count; i++) sum += weights[i];
  let under = sum < 1 ? 1 - sum : 0;
  for (let i = 0; i < count; i++) {
    const w = weights[i];
    under += w;
    out[i] = under > 1e-6 ? w / under : 0;
  }
  return out;
}

interface Level {
  /** Index into manifest.talk.shapes, -1 for the closed mouth. */
  shape: number;
  open: number;
}

/**
 * Viseme weights → which mouth patches to draw and how strongly. The jaw
 * opening follows a spring (quick to open, slower to close) scaled by how
 * stressed the moment is; within a family the two neighbouring openness levels
 * are blended (the closed mouth is level 0); a change of family waits for a
 * clear winner and for the current one to have been held a while, then
 * crossfades. Everything is updated in place.
 */
export class MouthMixer {
  /** Patches to draw this frame, in order: indices into manifest.talk.shapes… */
  readonly shapes = new Int8Array(4);
  /** …the weight each should have in the result (the rest is the closed mouth)… */
  readonly weights = new Float32Array(4);
  /** …and the globalAlpha to draw each with. */
  readonly alphas = new Float32Array(4);
  count = 0;
  /** Smoothed jaw opening, 0..MAX_OPEN. */
  open = 0;
  /** Current family (index into FAMILIES). */
  family = 0;
  /** How stressed this moment is, 0..1 (the level against the loudest recent one): for a nod. */
  stress = 0;

  private velocity = 0;
  private previous = 0;
  private fade = 1;
  private held = 0; // ms the current family has been shown
  private loudest = LOUD_FLOOR;
  private readonly share = new Float32Array(3); // smoothed family scores
  private readonly levels: Level[][];
  private readonly target: MouthTarget = { family: -1, scores: new Float32Array(3), open: 0, free: 0 };

  constructor(shapes: readonly MouthShape[]) {
    this.levels = FAMILIES.map((family) => [
      { shape: -1, open: 0 },
      ...shapes
        .map((s, shape) => ({ shape, open: s.open, family: s.family }))
        .filter((s) => s.family === family)
        .sort((a, b) => a.open - b.open),
    ]);
  }

  get familyName(): MouthFamily {
    return FAMILIES[this.family];
  }

  /** Shuts the mouth at once (the speech was cut off). */
  reset(): void {
    this.open = this.velocity = this.stress = 0;
    this.fade = 1;
    this.count = 0;
    this.share.fill(0);
  }

  /**
   * Advances by `dtMs` towards what `vis` asks for (null: silence). `level` is
   * the voice's loudness (0..1) when known: louder moments open wider. Returns
   * how many patches to draw.
   */
  update(vis: ArrayLike<number> | null, dtMs: number, level = Number.NaN): number {
    const dt = dtMs > 0 ? (dtMs < 250 ? dtMs : 250) : 0;
    let wantOpen = 0;
    const share = this.share;
    const k = 1 - Math.exp(-dt / FAMILY_SMOOTH_MS);

    // Stress: this moment's loudness against the loudest recent one.
    if (Number.isFinite(level)) {
      const lv = clamp01(level);
      this.loudest = Math.max(LOUD_FLOOR, lv, this.loudest * Math.exp(-dt / LOUD_DECAY_MS));
      this.stress = lv / this.loudest;
    } else {
      this.stress = UNKNOWN_STRESS;
    }
    const voiceMix = Number.isFinite(level) ? VOICE_MIX : 0;

    if (vis) {
      const t = mouthTarget(vis, this.target);
      // What the sound asks for, scaled by stress, mixed with the voice's own loudness (the syllables' rhythm).
      const fromSound = t.open * OPEN_GAIN * (STRESS_MIN + (STRESS_MAX - STRESS_MIN) * this.stress);
      const fromVoice = VOICE_OPEN * this.stress * t.free;
      wantOpen = Math.min(MAX_OPEN, fromSound * (1 - voiceMix) + fromVoice * voiceMix);
      for (let f = 0; f < 3; f++) share[f] += (t.scores[f] - share[f]) * k;
      // A wide-open jaw reads as an open vowel whatever the lips are doing: past what spread and round can show, plain takes over.
      const wide = wantOpen > WIDE_OPEN ? (wantOpen - WIDE_OPEN) * WIDE_PULL : 0;
      let best = this.family;
      const score = (f: number) => share[f] + (f === 0 ? wide : 0);
      for (let f = 0; f < 3; f++) if (score(f) > score(best)) best = f;
      if (t.family >= 0 && best !== this.family && this.levels[best].length > 1) {
        const shut = this.open < 0.02;
        // A shut mouth has no family to hold on to; otherwise the current one is kept for a while, and against near ties.
        if (shut || (this.held >= FAMILY_HOLD_MS && score(best) > score(this.family) * FAMILY_MARGIN.ratio + FAMILY_MARGIN.bias)) {
          this.previous = this.family;
          this.family = best;
          this.fade = shut ? 1 : 0;
          this.held = 0;
        }
      }
    } else {
      for (let f = 0; f < 3; f++) share[f] -= share[f] * k;
    }
    this.held += dt;
    if (this.fade < 1) this.fade = Math.min(1, this.fade + dt / FAMILY_FADE_MS);

    // The jaw: a critically damped spring, stiffer while opening.
    for (let left = dt; left > 0; left -= SPRING_DT_MS) {
      const h = (left < SPRING_DT_MS ? left : SPRING_DT_MS) / 1000;
      const w = wantOpen > this.open ? OPEN_OMEGA : CLOSE_OMEGA;
      this.velocity += (w * w * (wantOpen - this.open) - 2 * w * this.velocity) * h;
      this.open += this.velocity * h;
    }
    if (this.open > MAX_OPEN) {
      this.open = MAX_OPEN;
      if (this.velocity > 0) this.velocity = 0;
    }
    if (this.open < 1e-3 && wantOpen === 0) this.open = this.velocity = 0;
    else if (this.open < 0) {
      this.open = 0;
      if (this.velocity < 0) this.velocity = 0;
    }

    this.count = 0;
    if (this.fade < 1) this.add(this.previous, 1 - this.fade);
    this.add(this.family, this.fade);
    sequentialAlphas(this.weights, this.count, this.alphas);
    return this.count;
  }

  /** The two openness levels around the current opening, sharing `weight`. */
  private add(family: number, weight: number) {
    const levels = this.levels[family];
    const top = levels.length - 1;
    if (top < 1 || weight <= 0) return;
    const o = this.open < levels[top].open ? this.open : levels[top].open;
    let hi = 1;
    while (hi < top && levels[hi].open < o) hi++;
    const lo = hi - 1;
    const t = clamp01((o - levels[lo].open) / (levels[hi].open - levels[lo].open));
    this.push(levels[lo].shape, (1 - t) * weight);
    this.push(levels[hi].shape, t * weight);
  }

  private push(shape: number, weight: number) {
    if (shape < 0 || weight < MIN_WEIGHT || this.count >= this.shapes.length) return;
    this.shapes[this.count] = shape;
    this.weights[this.count] = weight;
    this.count++;
  }
}

/** Fallback for a driver without visemes: ARKit mouth weights → the viseme-like target the mixer reads. Writes into `out` (VISEMES order). */
export function visemesFromArkit(w: Readonly<Record<string, number>>, out: Float32Array): Float32Array {
  out.fill(0);
  const jaw = w.jawOpen ?? 0;
  const spread = ((w.mouthDimpleLeft ?? 0) + (w.mouthDimpleRight ?? 0)) / 2;
  const round = Math.max(w.mouthFunnel ?? 0, w.mouthPucker ?? 0);
  const closed = Math.min(w.mouthRollLower ?? 0, w.mouthRollUpper ?? 0);
  const AA = VISEMES.indexOf('aa');
  if (closed > 0.4) out[VISEMES.indexOf('PP')] = closed;
  else if (round > 0.3 && round >= spread) out[VISEMES.indexOf('O')] = clamp01(Math.max(round * 0.8, jaw * 2));
  else if (spread > 0.3) out[VISEMES.indexOf('E')] = clamp01(Math.max(spread * 0.7, jaw * 2));
  else out[AA] = clamp01(jaw * 1.7);
  return out;
}
