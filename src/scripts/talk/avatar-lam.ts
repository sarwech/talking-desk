/**
 * LAM gaussian-splat head, via gaussian-splat-renderer-for-lam@0.0.9-alpha.2.
 *
 * Gotchas this works around (see docs/talk-to-me.md):
 * - The renderer shares one static canvas and caches animation state globally,
 *   so only one may ever be created per page. A second attempt throws (and
 *   the avatar stays on the photo); reload the page instead.
 * - It polls getExpressionData() every frame and scales the returned values in
 *   place by its own gain table, so we rewrite every key we drive each frame,
 *   pre-divided by those gains (missing keys would keep stale values).
 * - It never rejects: failures resolve to undefined, and a broken splat file
 *   just never reports progress 1, hence the timeout.
 * - Its built-in orbit controls would let a drag, the wheel or the arrow keys
 *   (on window!) move the camera; they're switched off.
 * - Freezing for the modal is viewer.stop(), which cancels its rAF loop.
 *
 * The head turns by rotating the neck and head bones right after the
 * renderer's animation mixer has posed them, so its own Idle/Listening/
 * Thinking/Responding clips keep playing underneath.
 */
import type { AnimationMixer, Bone, GaussianSplatRenderer, Quaternion } from 'gaussian-splat-renderer-for-lam';
import type { AvatarDrivers, AvatarState } from './avatar';
import { FACE_KEYS, FaceMotion, writeFaceWeights, type FacePose } from './idle';
import { DRIVEN_KEYS, type Weights } from './lipsync';

/**
 * The renderer's bundled motionConfig.scale entries that aren't 1 (all offsets
 * are 0). It applies `value * scale` to whatever getExpressionData returns.
 */
export const LAM_GAINS: Readonly<Record<string, number>> = Object.freeze({
  jawOpen: 1.2,
  mouthClose: 0.2,
  mouthDimpleLeft: 1.3,
  mouthDimpleRight: 1.3,
  mouthFrownLeft: 1.3,
  mouthFrownRight: 1.3,
  mouthFunnel: 1.3,
  mouthLeft: 1.3,
  mouthLowerDownLeft: 0.7,
  mouthLowerDownRight: 0.7,
  mouthPressLeft: 1.3,
  mouthPressRight: 1.3,
  mouthRight: 1.3,
  mouthRollLower: 1.3,
  mouthRollUpper: 1.3,
  mouthShrugLower: 1.3,
  mouthShrugUpper: 0.1,
  mouthStretchLeft: 1.3,
  mouthStretchRight: 1.3,
  mouthUpperUpLeft: 1.3,
  mouthUpperUpRight: 1.3,
});

/** A new object whose values, once the renderer applies LAM_GAINS, come out as `w`. */
export function compensate(w: Weights): Weights {
  const out: Weights = {};
  for (const k in w) {
    const gain = LAM_GAINS[k];
    out[k] = gain ? w[k] / gain : w[k];
  }
  return out;
}

/** Every key the LAM avatar writes each frame: the lip-sync's mouth, then the idle face. */
export const LAM_KEYS: readonly string[] = Object.freeze([...DRIVEN_KEYS, ...FACE_KEYS]);
const MOUTH_COUNT = DRIVEN_KEYS.length;
const INVERSE_GAIN = Float64Array.from(LAM_KEYS, (k) => 1 / (LAM_GAINS[k] ?? 1));

/**
 * Fills `out` with this frame's expression: mouth keys from the lip-sync's
 * weights (missing → 0), eyes and brows from the pose, all clamped to 0..1 and
 * pre-divided by LAM_GAINS. Allocation-free; returns `out`.
 */
export function composeExpression(pose: FacePose, mouth: Weights | undefined, out: Weights): Weights {
  for (let i = 0; i < MOUTH_COUNT; i++) {
    const v = mouth ? mouth[LAM_KEYS[i]] : 0;
    out[LAM_KEYS[i]] = v > 0 ? (v < 1 ? v : 1) : 0;
  }
  writeFaceWeights(pose, out);
  for (let i = 0; i < LAM_KEYS.length; i++) out[LAM_KEYS[i]] *= INVERSE_GAIN[i];
  return out;
}

/** How the head turn is spread down the neck. */
const HEAD_BONES: readonly (readonly [string, number])[] = [
  ['neckLower', 0.2],
  ['neckUpper', 0.3],
  ['head', 0.5],
];
const DEG = Math.PI / 180;
/** SceneRevealMode.Instant in the renderer. */
const SCENE_REVEAL_INSTANT = 2;
const X_AXIS = Object.freeze({ x: 1, y: 0, z: 0 });
const Y_AXIS = Object.freeze({ x: 0, y: 1, z: 0 });
const Z_AXIS = Object.freeze({ x: 0, y: 0, z: 1 });

/**
 * Turns the head by the pose's angles (world axes: Y up, Z toward the camera)
 * after each mixer update. The mixer only writes a bone when its animated
 * value changed since the last frame, so the animated rotation is restored
 * before every update; otherwise our offsets would pile up on still clips.
 */
class HeadRig {
  private readonly base: Quaternion[];
  private readonly pw: Quaternion;
  private readonly turn: Quaternion;
  private readonly q: Quaternion;
  private readonly original: AnimationMixer['update'];

  constructor(
    private readonly mixer: AnimationMixer,
    private readonly bones: Bone[],
    private readonly pose: FacePose,
  ) {
    const Q = bones[0].quaternion.constructor as new () => Quaternion;
    this.base = bones.map((b) => new Q().copy(b.quaternion));
    this.pw = new Q();
    this.turn = new Q();
    this.q = new Q();
    this.original = mixer.update;
    mixer.update = this.update;
  }

  /** Neck and head bones by name, or undefined when this avatar's skeleton lacks them. */
  static bonesOf(renderer: GaussianSplatRenderer): Bone[] | undefined {
    const all = renderer.viewer?.skinModel?.skeleton?.bones;
    if (!all) return undefined;
    const found = HEAD_BONES.map(([name]) => all.find((b) => b.name === name));
    return found.every((b): b is Bone => !!b?.parent) ? found : undefined;
  }

  private readonly update = (dt: number): AnimationMixer => {
    const { bones, base, pose } = this;
    for (let i = 0; i < bones.length; i++) bones[i].quaternion.copy(base[i]);
    this.original.call(this.mixer, dt);
    for (let i = 0; i < bones.length; i++) base[i].copy(bones[i].quaternion);
    if (pose.headYaw === 0 && pose.headPitch === 0 && pose.headRoll === 0) return this.mixer;
    for (let i = 0; i < bones.length; i++) {
      const share = HEAD_BONES[i][1] * DEG;
      const turn = this.turn
        .setFromAxisAngle(Y_AXIS, pose.headYaw * share)
        .multiply(this.q.setFromAxisAngle(X_AXIS, -pose.headPitch * share))
        .multiply(this.q.setFromAxisAngle(Z_AXIS, pose.headRoll * share));
      // World-space turn → the bone's local space: parent⁻¹ · turn · parent.
      bones[i].parent!.getWorldQuaternion(this.pw);
      this.q.copy(this.pw).invert().multiply(turn).multiply(this.pw);
      bones[i].quaternion.premultiply(this.q);
    }
    return this.mixer;
  };

  uninstall() {
    if (this.mixer.update === this.update) this.mixer.update = this.original;
  }
}

let created = false;

export interface LamAvatarOptions {
  /** Give up (and let the photo stay) if the head isn't on screen by then. */
  timeoutMs?: number;
  /** Narrows the renderer's fixed camera; 1 is its default head-and-shoulders framing. */
  zoom?: number;
  /** Blinks, gaze and head motion; run once per rendered frame. */
  motion?: FaceMotion;
  /** ms; performance.now by default. */
  clock?: () => number;
  /** Splat fill rate grows with the square of the pixel ratio. */
  maxPixelRatio?: number;
}

export class LamAvatar {
  readonly kind = 'lam' as const;
  readonly motion: FaceMotion;
  /** False when the skeleton has no neck/head bones to turn (the eyes still move). */
  headMotion = false;

  private renderer: GaussianSplatRenderer | undefined;
  private rig: HeadRig | undefined;
  private added: Element[] = [];
  private state: AvatarState = 'Idle';
  private drivers: AvatarDrivers | null = null;
  private frozen = false;
  private disposed = false;
  private revealed: (() => void) | undefined;
  /** Frames rendered since the splats finished loading (-1 before). */
  private framesLoaded = -1;
  private readonly out: Weights = Object.fromEntries(LAM_KEYS.map((k) => [k, 0]));
  private readonly timeoutMs: number;
  private readonly zoom: number;
  private readonly clock: () => number;
  private readonly maxPixelRatio: number;

  constructor(
    private readonly assetUrl: string,
    opts: LamAvatarOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.zoom = opts.zoom && opts.zoom > 0 ? opts.zoom : 1;
    this.motion = opts.motion ?? new FaceMotion();
    this.clock = opts.clock ?? (() => performance.now());
    this.maxPixelRatio = opts.maxPixelRatio ?? 2;
  }

  /** Resolves once the head is on the canvas. */
  async mount(container: HTMLElement): Promise<void> {
    if (created) throw new Error('The LAM renderer can only be created once per page; reload to start again.');
    // The renderer takes the avatar's folder name from "<name>.zip" in the path.
    if (!/\/[^/]+\.zip$/i.test(new URL(this.assetUrl, location.href).pathname)) {
      throw new Error(`LAM asset must be a .zip URL: ${this.assetUrl}`);
    }
    created = true;
    const before = new Set(container.children);
    try {
      const { GaussianSplatRenderer } = await import('gaussian-splat-renderer-for-lam');
      if (this.disposed) return;
      const shown = new Promise<void>((resolve) => (this.revealed = resolve));
      const renderer = await GaussianSplatRenderer.getInstance(container, this.assetUrl, {
        getChatState: this.chatState,
        getExpressionData: this.expression,
        loadProgress: (p) => {
          if (p >= 1 && this.framesLoaded < 0) this.framesLoaded = 0;
        },
        // Transparent: the page's background (cream, dark, the talk gradient) shows through.
        alpha: 0,
      });
      this.added = [...container.children].filter((c) => !before.has(c));
      if (!renderer) throw new Error(`LAM renderer could not load ${this.assetUrl}`);
      this.renderer = renderer;
      if (this.disposed) return this.teardown();
      const viewer = renderer.viewer;
      // In FLAME mode the renderer plays a recorded sequence and ignores our weights.
      if (viewer?.useFlame) throw new Error('LAM avatar is in FLAME playback mode; lip-sync would be ignored.');
      // Its own fade-in is per frame (seconds on a slow GPU); the photo crossfade covers the loading instead.
      if (viewer) viewer.sceneRevealMode = SCENE_REVEAL_INSTANT;
      for (const controls of [viewer?.perspectiveControls, viewer?.orthographicControls]) {
        if (!controls) continue;
        controls.enabled = false;
        try {
          controls.stopListenToKeyEvents?.();
        } catch {
          // Wasn't listening.
        }
      }
      const gl = viewer?.renderer;
      if (gl && gl.getPixelRatio() > this.maxPixelRatio) {
        gl.setPixelRatio(this.maxPixelRatio);
        gl.setSize(container.offsetWidth, container.offsetHeight);
      }
      const camera = renderer.getCamera() as { fov?: number; updateProjectionMatrix?: () => void } | undefined;
      if (camera?.fov && this.zoom !== 1) {
        camera.fov /= this.zoom;
        camera.updateProjectionMatrix?.();
      }
      const bones = HeadRig.bonesOf(renderer);
      if (renderer.mixer && bones) {
        this.rig = new HeadRig(renderer.mixer, bones, this.motion.pose);
        this.headMotion = true;
      }
      await timeout(shown, this.timeoutMs, `LAM avatar did not finish loading within ${this.timeoutMs} ms`);
      if (this.disposed) return this.teardown();
      if (this.frozen) this.freeze();
    } catch (err) {
      this.added = [...container.children].filter((c) => !before.has(c));
      this.teardown();
      throw err;
    }
  }

  setState(state: AvatarState): void {
    this.state = state;
  }

  setDrivers(d: AvatarDrivers | null): void {
    this.drivers = d;
  }

  freeze(): void {
    this.frozen = true;
    try {
      this.renderer?.viewer?.stop();
    } catch {
      // Already stopped or torn down.
    }
  }

  resume(): void {
    this.frozen = false;
    const renderer = this.renderer;
    if (renderer && !this.disposed && renderer.viewer && !renderer.viewer.selfDrivenModeRunning) renderer.render();
  }

  dispose(): void {
    this.disposed = true;
    this.teardown();
  }

  // Called by the renderer every frame. The render loop starts only after the
  // splats load, so a freeze() that came earlier is applied from here.
  private readonly chatState = () => {
    if (this.frozen) this.freeze();
    return this.state;
  };

  private readonly expression = () => {
    const motion = this.motion;
    let level = 0;
    let mouth: Weights | undefined;
    const d = this.drivers;
    if (d) {
      try {
        level = d.level();
        mouth = d.weights();
      } catch {
        mouth = undefined;
      }
    }
    motion.state = this.state;
    const pose = motion.update(this.clock(), level);
    const mixer = this.renderer?.mixer;
    // Reduced motion: no body/head clips either, just blinks (and the mouth).
    if (mixer) mixer.timeScale = motion.reducedMotion ? 0 : 1;
    // A couple of frames after loading, the head is on the canvas.
    if (this.revealed && this.framesLoaded >= 0 && ++this.framesLoaded > 2) {
      this.revealed();
      this.revealed = undefined;
    }
    return composeExpression(pose, mouth, this.out);
  };

  private teardown() {
    this.frozen = true;
    this.rig?.uninstall();
    this.rig = undefined;
    const renderer = this.renderer;
    this.renderer = undefined;
    try {
      renderer?.viewer?.stop();
      renderer?.dispose();
    } catch (err) {
      console.warn('[talk] LAM dispose failed', err);
    }
    // The shared canvas would otherwise linger in the container (viewer.dispose removes it later, if at all).
    for (const node of this.added) node.remove();
    this.added = [];
  }
}

async function timeout(p: Promise<void>, ms: number, message: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
