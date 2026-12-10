/**
 * The face's own life, as pure logic on an injected clock and random source:
 * blinks, where it looks (the pointer while it moves, otherwise idle glances
 * that drift back to the viewer), a little head motion and breathing.
 *
 * The LAM avatar runs `update()` once per rendered frame, turns the pose into
 * ARKit weights with `writeFaceWeights()` and the head angles into bone
 * rotations, so the face is alive before, during and between conversations.
 * Everything is updated in place: no allocation per frame.
 */
import type { AvatarState } from './avatar';
import type { Weights } from './lipsync';

/** Angles are degrees. + yaw turns toward the viewer's right, + pitch looks up, + roll tilts the top of the head to the viewer's left. */
export interface FacePose {
  /** Eyelids, both eyes: 0 open, 1 closed. */
  blink: number;
  /** The eyes, relative to the head. */
  eyeYaw: number;
  eyePitch: number;
  headYaw: number;
  headPitch: number;
  headRoll: number;
  browInner: number;
  browOuterLeft: number;
  browOuterRight: number;
}

export const HEAD_LIMITS = Object.freeze({ yaw: 14, pitch: 9, roll: 4 });
export const EYE_LIMITS = Object.freeze({ yaw: 22, pitch: 15 });
/** Eye angle at which an eyeLook* blendshape reaches 1. */
const EYE_FULL = { yaw: 30, pitch: 26 };
/** Where the eyes point with the pointer at the edge of the viewport. */
const POINTER_GAZE = { yaw: 32, pitch: 20 };
/** How much of the gaze the head takes on when following the pointer (the eyes do the rest). */
const POINTER_HEAD_SHARE = 0.5;
/** The pointer counts as "moving" for this long after its last move. */
export const POINTER_HOLD_MS = 3000;

export const BLINK = Object.freeze({ minGap: 2000, maxGap: 6000, minMs: 120, maxMs: 180, double: 0.15 });

interface GlanceStyle {
  /** Time between glances, ms. */
  gap: readonly [number, number];
  /** Chance of looking back at the viewer when looking away… */
  back: number;
  /** …and of only shifting a little when already looking at them. */
  stay: number;
  yaw: readonly [number, number];
  pitch: readonly [number, number];
  /** Share of the glance the head turns with. */
  head: number;
}

// Talking and listening keep the gaze mostly on the viewer; thinking looks up and away.
const GLANCES: Record<AvatarState, GlanceStyle> = {
  Idle: { gap: [1500, 4000], back: 0.6, stay: 0.2, yaw: [5, 18], pitch: [-7, 8], head: 0.35 },
  Listening: { gap: [1500, 3500], back: 0.8, stay: 0.5, yaw: [3, 9], pitch: [-4, 4], head: 0.3 },
  Thinking: { gap: [1200, 3000], back: 0.3, stay: 0.1, yaw: [6, 15], pitch: [3, 11], head: 0.45 },
  Responding: { gap: [1200, 3000], back: 0.8, stay: 0.55, yaw: [2, 7], pitch: [-4, 3], head: 0.3 },
};

const EYE_TAU_MS = 40; // saccades: most of the way in ~100 ms
const HEAD_OMEGA = 6.5; // rad/s, critically damped: settles in ~0.7 s
const SPRING_STEP_MS = 20;
const TWO_PI = Math.PI * 2;

export const FACE_KEYS: readonly string[] = Object.freeze([
  'eyeBlinkLeft',
  'eyeBlinkRight',
  'eyeLookInLeft',
  'eyeLookOutLeft',
  'eyeLookUpLeft',
  'eyeLookDownLeft',
  'eyeLookInRight',
  'eyeLookOutRight',
  'eyeLookUpRight',
  'eyeLookDownRight',
  'browInnerUp',
  'browOuterUpLeft',
  'browOuterUpRight',
]);

const clamp = (x: number, lo: number, hi: number) => (x > lo ? (x < hi ? x : hi) : lo);
const clamp01 = (x: number) => clamp(x, 0, 1);
const smoothstep = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
/** Frame-rate independent approach of `current` towards `target`. */
const approach = (current: number, target: number, dt: number, tauMs: number) =>
  current + (target - current) * (1 - Math.exp(-dt / tauMs));

export interface FaceMotionOptions {
  /** Injectable for tests. */
  random?: () => number;
  /** Blinks only: no gaze, head or brow movement. */
  reducedMotion?: boolean;
}

export class FaceMotion {
  readonly pose: FacePose = {
    blink: 0,
    eyeYaw: 0,
    eyePitch: 0,
    headYaw: 0,
    headPitch: 0,
    headRoll: 0,
    browInner: 0,
    browOuterLeft: 0,
    browOuterRight: 0,
  };
  state: AvatarState = 'Idle';
  reducedMotion: boolean;

  private readonly random: () => number;
  private last = Number.NaN;

  private nextBlink = Number.NaN;
  private blinkStart = Number.NEGATIVE_INFINITY;
  private blinkMs: number = BLINK.minMs;
  private secondOfDouble = false;
  /** A rendered frame has shown the current blink at least half closed. */
  private blinkShown = true;

  private pointerX = 0;
  private pointerY = 0;
  private pointerAt = Number.NEGATIVE_INFINITY;

  private nextGlance = Number.NaN;
  private glanceYaw = 0;
  private glancePitch = 0;

  // Where the eyes point (head + eyes), and the head's springs.
  private gazeYaw = 0;
  private gazePitch = 0;
  private yaw = 0;
  private yawV = 0;
  private pitch = 0;
  private pitchV = 0;
  private roll = 0;
  private rollV = 0;

  private levelFast = 0;
  private levelSlow = 0;
  private readonly phase: Float64Array;

  constructor(opts: FaceMotionOptions = {}) {
    this.random = opts.random ?? Math.random;
    this.reducedMotion = opts.reducedMotion ?? false;
    this.phase = Float64Array.from({ length: 9 }, () => this.random() * TWO_PI);
  }

  /** Pointer position relative to the face, -1…1 across the viewport (+x right, +y up). */
  setPointer(x: number, y: number, nowMs: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    this.pointerX = clamp(x, -1, 1);
    this.pointerY = clamp(y, -1, 1);
    this.pointerAt = nowMs;
  }

  /** The pointer left (the window, or it was a touch): back to idle glances. */
  clearPointer(): void {
    this.pointerAt = Number.NEGATIVE_INFINITY;
  }

  /** Is the face following the pointer right now? */
  following(nowMs: number): boolean {
    return nowMs - this.pointerAt < POINTER_HOLD_MS;
  }

  /** Advances to `nowMs` (ms, any monotonic clock) with the voice's output `level` (0..1). Returns `pose`, updated in place. */
  update(nowMs: number, level = 0): FacePose {
    const dt = Number.isFinite(this.last) ? clamp(nowMs - this.last, 0, 250) : 16;
    this.last = nowMs;
    const pose = this.pose;

    const lv = Number.isFinite(level) ? clamp01(level) : 0;
    this.levelFast = approach(this.levelFast, lv, dt, lv > this.levelFast ? 40 : 140);
    this.levelSlow = approach(this.levelSlow, lv, dt, 600);

    pose.blink = this.blinkAt(nowMs);

    if (this.reducedMotion) {
      pose.eyeYaw = pose.eyePitch = pose.headYaw = pose.headPitch = pose.headRoll = 0;
      pose.browInner = pose.browOuterLeft = pose.browOuterRight = 0;
      return pose;
    }

    const style = GLANCES[this.state] ?? GLANCES.Idle;
    if (!(nowMs < this.nextGlance)) this.glance(nowMs, style);

    // Where to look, and how much of that the head turns with.
    let targetYaw = this.glanceYaw;
    let targetPitch = this.glancePitch;
    let headShare = style.head;
    if (this.following(nowMs)) {
      const idle = this.state === 'Idle';
      // While talking the gaze stays mostly on the viewer; the pointer only pulls a little.
      const pull = idle ? 1 : 0.3;
      targetYaw = this.pointerX * POINTER_GAZE.yaw * pull + (idle ? 0 : this.glanceYaw);
      targetPitch = this.pointerY * POINTER_GAZE.pitch * pull + (idle ? 0 : this.glancePitch);
      headShare = POINTER_HEAD_SHARE;
    }
    targetYaw = clamp(targetYaw, -(HEAD_LIMITS.yaw + EYE_LIMITS.yaw), HEAD_LIMITS.yaw + EYE_LIMITS.yaw);
    targetPitch = clamp(targetPitch, -(HEAD_LIMITS.pitch + EYE_LIMITS.pitch), HEAD_LIMITS.pitch + EYE_LIMITS.pitch);

    // Eyes lead: they jump to the target; the head follows on a slower spring.
    this.gazeYaw = approach(this.gazeYaw, targetYaw, dt, EYE_TAU_MS);
    this.gazePitch = approach(this.gazePitch, targetPitch, dt, EYE_TAU_MS);

    const s = nowMs / 1000;
    const p = this.phase;
    const talking = this.state === 'Responding';
    // Slow incommensurate sines read as natural sway; breathing is a ~4.8 s cycle.
    const swayYaw =
      1.3 * (0.6 * Math.sin(s * 0.23 + p[0]) + 0.4 * Math.sin(s * 0.41 + p[1])) + (talking ? 1.6 * Math.sin(s * 0.9 + p[2]) : 0);
    const swayPitch = 0.6 * Math.sin(s * 0.31 + p[3]) + 0.45 * Math.sin((s * TWO_PI) / 4.8 + p[4]);
    const swayRoll = 0.9 * Math.sin(s * 0.19 + p[5]);
    // A small nod on the onsets of stressed syllables.
    const nod = 2.2 * clamp((this.levelFast - this.levelSlow) * 8, -1, 1);

    const headYaw = clamp(targetYaw * headShare + swayYaw, -HEAD_LIMITS.yaw, HEAD_LIMITS.yaw);
    const headPitch = clamp(targetPitch * headShare + swayPitch - nod, -HEAD_LIMITS.pitch, HEAD_LIMITS.pitch);
    const headRoll = clamp(swayRoll - 0.12 * headYaw, -HEAD_LIMITS.roll, HEAD_LIMITS.roll);
    this.springs(dt, headYaw, headPitch, headRoll);

    pose.headYaw = clamp(this.yaw, -HEAD_LIMITS.yaw, HEAD_LIMITS.yaw);
    pose.headPitch = clamp(this.pitch, -HEAD_LIMITS.pitch, HEAD_LIMITS.pitch);
    pose.headRoll = clamp(this.roll, -HEAD_LIMITS.roll, HEAD_LIMITS.roll);
    pose.eyeYaw = clamp(this.gazeYaw - pose.headYaw, -EYE_LIMITS.yaw, EYE_LIMITS.yaw);
    pose.eyePitch = clamp(this.gazePitch - pose.headPitch, -EYE_LIMITS.pitch, EYE_LIMITS.pitch);

    // Brows drift a little, lift with speech and when looking up.
    const speech = 0.12 * smoothstep((this.levelSlow - 0.03) / 0.15);
    const up = 0.2 * Math.max(0, pose.eyePitch / EYE_LIMITS.pitch);
    const thinking = this.state === 'Thinking' ? 0.06 : 0;
    const drift = 0.03 * Math.sin(s * 0.71 + p[6]) * Math.sin(s * 0.29 + p[7]);
    const outer = 0.025 * Math.sin(s * 0.53 + p[8]);
    pose.browInner = clamp01(0.04 + drift + speech + up + thinking);
    pose.browOuterLeft = clamp01(0.025 + outer + 0.6 * speech + 0.8 * up);
    pose.browOuterRight = clamp01(0.025 + 0.8 * outer + 0.6 * speech + 0.8 * up);
    return pose;
  }

  private between(lo: number, hi: number) {
    return lo + (hi - lo) * this.random();
  }

  private blinkAt(now: number): number {
    if (!Number.isFinite(this.nextBlink)) this.nextBlink = now + this.between(BLINK.minGap, BLINK.maxGap);
    // On a slow device a whole blink can fall between two frames: show it closed on this one rather than drop it.
    if (!this.blinkShown && now - this.blinkStart >= this.blinkMs) {
      this.blinkShown = true;
      return 1;
    }
    if (now >= this.nextBlink) this.startBlink(now);
    const t = now - this.blinkStart;
    const d = this.blinkMs;
    if (t < 0 || t >= d) return 0;
    // Lids close faster than they open.
    const close = d * 0.4;
    const v = t < close ? smoothstep(t / close) : 1 - smoothstep((t - close) / (d - close));
    if (v >= 0.5) this.blinkShown = true;
    return v;
  }

  private startBlink(now: number) {
    this.blinkStart = now;
    this.blinkShown = false;
    this.blinkMs = this.between(BLINK.minMs, BLINK.maxMs);
    const double = !this.secondOfDouble && this.random() < BLINK.double;
    this.secondOfDouble = double;
    this.nextBlink = now + this.blinkMs + (double ? this.between(60, 140) : this.between(BLINK.minGap, BLINK.maxGap));
  }

  private glance(now: number, style: GlanceStyle) {
    this.nextGlance = now + this.between(style.gap[0], style.gap[1]);
    const away = Math.abs(this.glanceYaw) > 2.5 || Math.abs(this.glancePitch) > 2.5;
    const prevYaw = this.glanceYaw;
    const prevPitch = this.glancePitch;
    if (this.random() < (away ? style.back : style.stay)) {
      this.glanceYaw = (this.random() - 0.5) * 3;
      this.glancePitch = (this.random() - 0.5) * 2;
    } else {
      const side = this.random() < 0.5 ? -1 : 1;
      this.glanceYaw = side * this.between(style.yaw[0], style.yaw[1]);
      this.glancePitch = this.between(style.pitch[0], style.pitch[1]);
    }
    // Big gaze shifts often come with a blink.
    const jump = Math.abs(this.glanceYaw - prevYaw) + Math.abs(this.glancePitch - prevPitch);
    if (jump > 14 && this.nextBlink - now > 600 && now - this.blinkStart > 800 && this.random() < 0.35) this.startBlink(now);
  }

  private springs(dtMs: number, yaw: number, pitch: number, roll: number) {
    const w = HEAD_OMEGA;
    for (let left = dtMs; left > 0; left -= SPRING_STEP_MS) {
      const h = Math.min(left, SPRING_STEP_MS) / 1000;
      this.yawV += (w * w * (yaw - this.yaw) - 2 * w * this.yawV) * h;
      this.yaw += this.yawV * h;
      this.pitchV += (w * w * (pitch - this.pitch) - 2 * w * this.pitchV) * h;
      this.pitch += this.pitchV * h;
      this.rollV += (w * w * (roll - this.roll) - 2 * w * this.rollV) * h;
      this.roll += this.rollV * h;
    }
  }
}

/**
 * Writes the pose's FACE_KEYS into `out` (ARKit names, 0..1). ARKit's "left"
 * is the face's own left, which the viewer sees on the right: looking toward
 * the viewer's right turns the left eye out and the right eye in.
 */
export function writeFaceWeights(pose: FacePose, out: Weights): Weights {
  out.eyeBlinkLeft = out.eyeBlinkRight = clamp01(pose.blink);
  const yaw = clamp(pose.eyeYaw / EYE_FULL.yaw, -1, 1);
  const pitch = clamp(pose.eyePitch / EYE_FULL.pitch, -1, 1);
  const right = yaw > 0 ? yaw : 0;
  const left = yaw < 0 ? -yaw : 0;
  out.eyeLookOutLeft = right;
  out.eyeLookInRight = right;
  out.eyeLookInLeft = left;
  out.eyeLookOutRight = left;
  out.eyeLookUpLeft = out.eyeLookUpRight = pitch > 0 ? pitch : 0;
  out.eyeLookDownLeft = out.eyeLookDownRight = pitch < 0 ? -pitch : 0;
  out.browInnerUp = clamp01(pose.browInner);
  out.browOuterUpLeft = clamp01(pose.browOuterLeft);
  out.browOuterUpRight = clamp01(pose.browOuterRight);
  return out;
}
