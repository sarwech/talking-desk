/**
 * The live face. It shows the owner's photo at once and, once the page has
 * loaded and gone idle, brings it to life: with the frame atlas when one is
 * configured (avatar-atlas.ts: pre-rendered poses on a 2D canvas, taking over
 * from the photo without a visible change), else with the LAM gaussian-splat
 * head when a zip is configured and the browser has WebGL2 (crossfaded in).
 * Either blinks, glances around and follows the pointer on its own (idle.ts),
 * and lip-syncs from the drivers while talking. If neither can load, the photo
 * stays, breathing gently.
 */
import type { TalkStatus } from './events';
import { FaceMotion } from './idle';
import type { Weights } from './lipsync';
import type { BodyDrift, GazeLimit } from './atlas-core';
import type { AtlasAvatar } from './avatar-atlas';
import type { LamAvatar } from './avatar-lam';

export type AvatarState = 'Idle' | 'Listening' | 'Thinking' | 'Responding';

export interface AvatarDrivers {
  /** Lip-sync weights for this frame (only the mouth keys are used). */
  weights: () => Weights;
  /**
   * The same moment as Oculus viseme weights (VISEMES order, 0..1, silent when
   * the audio is): what the frame atlas picks its mouth shapes from. The array
   * may be reused between calls.
   */
  visemes?: () => ArrayLike<number>;
  /** Output loudness 0..1 (brows and small nods follow it). */
  level: () => number;
}

export type AvatarKind = 'photo' | 'lam' | 'atlas';

export interface AvatarView {
  /** 'photo' until the atlas or the LAM head is on screen, then 'atlas' or 'lam'. */
  readonly kind: AvatarKind;
  /** What the face settled on: 'atlas' or 'lam' once it shows, 'photo' if it won't (nothing configured, no WebGL2, load failure). */
  readonly ready: Promise<AvatarKind>;
  /** Puts the face in `container` (filling it) and resolves with the photo showing; the live face follows later. */
  mount(container: HTMLElement): Promise<void>;
  setState(state: AvatarState): void;
  setDrivers(d: AvatarDrivers | null): void;
  /** A conversation looks likely (the talk button is hovered or focused, or was pressed): fetch what talking needs. */
  prepareTalk?(): void;
  /**
   * Where the pointer is, relative to the face: -1…1 across the viewport
   * (+x right, +y up). The face follows it for a few seconds, then goes back
   * to glancing around. Mouse and pen moves are tracked automatically unless
   * `trackPointer: false`.
   */
  setPointer(x: number, y: number): void;
  clearPointer(): void;
  /** Stop animating, keeping the current frame (the outro). */
  freeze(): void;
  resume(): void;
  dispose(): void;
}

/** Maps the session's status onto the avatar's animation state. */
export function avatarStateFor(status: TalkStatus): AvatarState {
  switch (status) {
    case 'listening':
      return 'Listening';
    case 'thinking':
    case 'connecting':
      return 'Thinking';
    case 'speaking':
      return 'Responding';
    default:
      return 'Idle';
  }
}

export function hasWebGL2(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export interface CreateAvatarOptions {
  /** The frame atlas's manifest (public/face/manifest.json). Takes precedence over `assetUrl`. */
  atlasUrl?: string;
  /** 'fine' or 'coarse' atlas poses; by default fine for a mouse or trackpad without Save-Data. */
  atlasTier?: 'coarse' | 'fine';
  /** LAM avatar zip (one folder: offset.ply, skin.glb, animation.glb, vertex_order.json). */
  assetUrl?: string;
  /** Shown until the live face is ready, and instead of it when it can't load. With an atlas, pass its poster. */
  photoUrl?: string;
  /** Alt text for the photo; empty (decorative) by default, since the page names the person. */
  alt?: string;
  /** LAM camera zoom; 1 is the renderer's head-and-shoulders framing. */
  zoom?: number;
  /** Follow mouse/pen moves across the window (default true). Touch never steers the gaze. */
  trackPointer?: boolean;
  /** When to start loading the head: once the page has loaded and gone idle (default), or right away. */
  load?: 'idle' | 'now';
  /**
   * The face lies on a picture of him (the home page's photograph), exactly over his head: the
   * canvas fills its box with no circle, no shadow and no movement of its own (no breathing,
   * roll or nod), no photo is shown first (the picture is already there), and the canvas fades
   * in once its first frame is drawn. Only with an atlas.
   */
  onPicture?: boolean;
  /** The furthest the gaze goes, in degrees either way (the atlas only): small where the body can't follow. */
  gazeLimit?: GazeLimit;
  /** How far the atlas's frames move his shoulders with his head; they are drawn back by it (atlas-core's BodyDrift). */
  bodyDrift?: BodyDrift;
  /** Blinks only, no gaze or head motion. Defaults to the visitor's prefers-reduced-motion. */
  reducedMotion?: boolean;
  /** Injectable for tests and the lab (ms). */
  clock?: () => number;
  random?: () => number;
}

export const DEFAULT_PHOTO = '/me.jpg';
/** The LAM framing that fills a square stage with the face. */
export const DEFAULT_ZOOM = 2;
/** Where the eyes sit in the stage, as a fraction of its height (for pointer gaze). */
const EYE_LINE = 0.4;
/** The face's on-screen box is re-measured at most this often while the pointer moves (and after resize/scroll). */
const RECT_TTL_MS = 1000;

/** Always resolves: the photo face at once, upgrading itself to the atlas or the LAM head when it can. */
export async function createAvatar(opts: CreateAvatarOptions = {}): Promise<AvatarView> {
  return new Face(opts);
}

class Face implements AvatarView {
  kind: AvatarKind = 'photo';
  readonly ready: Promise<AvatarKind>;
  readonly motion: FaceMotion;
  /** The atlas renderer, once it is loading (the lab reaches in for its sliders). */
  atlas: AtlasAvatar | undefined;

  private settle!: (kind: AvatarKind) => void;
  private root: HTMLElement | undefined;
  private photo: HTMLImageElement | undefined;
  private lam: LamAvatar | undefined;
  private wantsTalk = false;
  private state: AvatarState = 'Idle';
  private drivers: AvatarDrivers | null = null;
  private frozen = false;
  private disposed = false;
  private rect: DOMRect | undefined;
  private rectAt = Number.NEGATIVE_INFINITY;
  private reducedQuery: MediaQueryList | undefined;
  private readonly clock: () => number;

  constructor(private readonly opts: CreateAvatarOptions) {
    this.clock = opts.clock ?? (() => performance.now());
    this.ready = new Promise((resolve) => (this.settle = resolve));
    this.motion = new FaceMotion({ random: opts.random, reducedMotion: opts.reducedMotion });
  }

  async mount(container: HTMLElement): Promise<void> {
    if (this.root || this.disposed) return;
    addStyles();
    const root = document.createElement('div');
    root.className = 'face';
    root.dataset.face = 'photo';
    const atlas = !!this.opts.atlasUrl;
    // On a picture of him there is nothing to show until the live face is ready: the picture is the poster.
    const onPicture = atlas && !!this.opts.onPicture;
    if (onPicture) {
      root.dataset.fit = 'picture';
    } else {
      const photo = document.createElement('div');
      photo.className = 'face-photo';
      const img = document.createElement('img');
      img.src = this.opts.photoUrl ?? DEFAULT_PHOTO;
      img.alt = this.opts.alt ?? '';
      img.decoding = 'async';
      img.draggable = false;
      img.addEventListener('error', () => (photo.hidden = true), { once: true });
      photo.append(img);
      root.append(photo);
      this.photo = img;
    }
    // Still until the atlas takes over, so the canvas can pick up exactly where the photo is.
    if (atlas) root.dataset.atlas = 'pending';
    container.append(root);
    this.root = root;
    if (this.frozen) root.dataset.frozen = '';
    // The caller drops its own placeholder once this resolves: have the photo painted by then.
    await this.photo?.decode?.().catch(() => {});
    if (this.disposed) return;

    if (this.opts.reducedMotion === undefined && typeof matchMedia === 'function') {
      this.reducedQuery = matchMedia('(prefers-reduced-motion: reduce)');
      this.motion.reducedMotion = this.reducedQuery.matches;
      this.reducedQuery.addEventListener('change', this.onReducedMotion);
    }
    if (this.opts.trackPointer !== false) {
      addEventListener('pointermove', this.onPointerMove, { passive: true });
      addEventListener('mouseout', this.onMouseOut, { passive: true });
      addEventListener('blur', this.onLeave);
      addEventListener('resize', this.onLayout, { passive: true });
      addEventListener('scroll', this.onLayout, { passive: true, capture: true });
    }

    const lam = !atlas && this.wantsLam();
    if (!atlas && !lam) {
      this.settle('photo');
      return;
    }
    const layer = document.createElement('div');
    layer.className = atlas ? 'face-atlas' : 'face-lam';
    layer.setAttribute('aria-hidden', 'true');
    root.append(layer);
    void (this.opts.load === 'now' ? Promise.resolve() : afterPageIsIdle()).then(() => (atlas ? this.loadAtlas(layer) : this.loadLam(layer)));
  }

  setState(state: AvatarState): void {
    this.state = state;
    this.motion.state = state;
    this.lam?.setState(state);
    this.atlas?.setState(state);
  }

  setDrivers(d: AvatarDrivers | null): void {
    this.drivers = d;
    this.lam?.setDrivers(d);
    this.atlas?.setDrivers(d);
  }

  prepareTalk(): void {
    this.wantsTalk = true;
    this.atlas?.prepareTalk();
  }

  setPointer(x: number, y: number): void {
    this.motion.setPointer(x, y, this.clock());
  }

  clearPointer(): void {
    this.motion.clearPointer();
  }

  freeze(): void {
    this.frozen = true;
    if (this.root) this.root.dataset.frozen = '';
    this.lam?.freeze();
    this.atlas?.freeze();
  }

  resume(): void {
    this.frozen = false;
    if (this.root) delete this.root.dataset.frozen;
    this.lam?.resume();
    this.atlas?.resume();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    removeEventListener('pointermove', this.onPointerMove);
    removeEventListener('mouseout', this.onMouseOut);
    removeEventListener('blur', this.onLeave);
    removeEventListener('resize', this.onLayout);
    removeEventListener('scroll', this.onLayout, { capture: true });
    this.reducedQuery?.removeEventListener('change', this.onReducedMotion);
    this.lam?.dispose();
    this.lam = undefined;
    this.atlas?.dispose();
    this.atlas = undefined;
    this.root?.remove();
    this.root = undefined;
    this.settle(this.kind);
  }

  private wantsLam(): boolean {
    if (!this.opts.assetUrl || !hasWebGL2()) return false;
    // A ~4 MB head isn't worth it on a metered connection; the photo is fine.
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    return !connection?.saveData;
  }

  private async loadAtlas(layer: HTMLElement) {
    if (this.disposed) return;
    let atlas: AtlasAvatar | undefined;
    try {
      const { AtlasAvatar } = await import('./avatar-atlas');
      if (this.disposed) return;
      atlas = new AtlasAvatar(this.opts.atlasUrl!, {
        motion: this.motion,
        clock: this.clock,
        tier: this.opts.atlasTier,
        poster: this.photo,
        still: !!this.opts.onPicture,
        gazeLimit: this.opts.gazeLimit,
        drift: this.opts.bodyDrift,
      });
      this.atlas = atlas;
      atlas.setState(this.state);
      atlas.setDrivers(this.drivers);
      if (this.frozen) atlas.freeze();
      await atlas.mount(layer);
      if (this.disposed) return;
      if (this.wantsTalk) atlas.prepareTalk();
      this.kind = 'atlas';
      this.rect = undefined;
      if (this.root) {
        this.root.dataset.face = 'atlas';
        delete this.root.dataset.atlas;
      }
      this.settle('atlas');
    } catch (err) {
      if (this.disposed) return;
      console.warn('[talk] face atlas unavailable, keeping the photo.', err);
      atlas?.dispose();
      if (this.atlas === atlas) this.atlas = undefined;
      layer.remove();
      // The photo breathes on its own from here.
      if (this.root) delete this.root.dataset.atlas;
      this.settle('photo');
    }
  }

  private async loadLam(layer: HTMLElement) {
    if (this.disposed) return;
    let lam: LamAvatar | undefined;
    try {
      const { LamAvatar } = await import('./avatar-lam');
      if (this.disposed) return;
      lam = new LamAvatar(this.opts.assetUrl!, {
        zoom: this.opts.zoom ?? DEFAULT_ZOOM,
        motion: this.motion,
        clock: this.clock,
      });
      this.lam = lam;
      lam.setState(this.state);
      lam.setDrivers(this.drivers);
      if (this.frozen) lam.freeze();
      await lam.mount(layer);
      if (this.disposed) return;
      this.kind = 'lam';
      if (this.root) this.root.dataset.face = 'lam';
      this.settle('lam');
    } catch (err) {
      console.warn('[talk] LAM avatar unavailable, keeping the photo.', err);
      lam?.dispose();
      if (this.lam === lam) this.lam = undefined;
      layer.remove();
      this.settle('photo');
    }
  }

  private readonly onPointerMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch' || !this.root) return;
    const now = this.clock();
    // With the atlas, the gaze starts from where the eyes really are in its frames.
    const canvas = this.kind === 'atlas' ? this.atlas?.canvas : undefined;
    const manifest = canvas ? this.atlas?.manifest : undefined;
    if (!this.rect || now - this.rectAt > RECT_TTL_MS) {
      this.rect = (canvas ?? this.root).getBoundingClientRect();
      this.rectAt = now;
    }
    const r = this.rect;
    const eyeX = manifest ? manifest.eyes.x / manifest.size : 0.5;
    const eyeY = manifest ? manifest.eyes.y / manifest.size : EYE_LINE;
    const x = (e.clientX - (r.left + r.width * eyeX)) / (innerWidth / 2);
    const y = (r.top + r.height * eyeY - e.clientY) / (innerHeight / 2);
    this.motion.setPointer(x, y, now);
  };

  private readonly onMouseOut = (e: MouseEvent) => {
    if (!e.relatedTarget) this.motion.clearPointer();
  };

  private readonly onLeave = () => this.motion.clearPointer();

  private readonly onLayout = () => {
    this.rect = undefined;
  };

  private readonly onReducedMotion = (e: MediaQueryListEvent) => {
    this.motion.reducedMotion = e.matches;
  };
}

/** After the load event, once the browser is idle: the head never competes with the page's first paint. */
function afterPageIsIdle(): Promise<void> {
  return new Promise((resolve) => {
    const idle = () => {
      if ('requestIdleCallback' in window) requestIdleCallback(() => resolve(), { timeout: 2000 });
      else setTimeout(resolve, 200);
    };
    if (document.readyState === 'complete') idle();
    else addEventListener('load', idle, { once: true });
  });
}

// The atlas canvas sits exactly where the photo does (same box, same circle, same shadow) and
// replaces it in one frame: its first frame is the photo's own image, so nothing is seen to change.
// On a picture of him (data-fit=picture) there is no photo, circle or shadow: the canvas fills
// the box, is never transformed, and fades in once its first frame is drawn.
// No will-change on either: Chrome snaps a promoted element to a whole device pixel (the canvas
// would jump a fraction of a pixel off the photo) and rasters promoted content at a whole-number
// scale (the photo would blur on 125% and 150% displays).
const CSS = `
.face{position:relative;width:100%;height:100%}
.face-photo,.face-lam,.face-atlas{position:absolute;inset:0;display:grid;place-items:center}
.face-photo,.face-lam{transition:opacity .8s ease,visibility 0s linear 0s}
.face-photo img,.face-atlas canvas{display:block;width:min(56%,22rem);aspect-ratio:1;height:auto;border-radius:50%;user-select:none;
  box-shadow:0 22px 60px -30px rgb(60 25 10 / .45);transform-origin:50% 62%}
.face-photo img{object-fit:cover;animation:face-breathe 5.6s ease-in-out infinite alternate}
.face-lam{opacity:0;pointer-events:none;-webkit-mask-image:linear-gradient(#000 68%,transparent 96%);mask-image:linear-gradient(#000 68%,transparent 96%)}
.face-lam canvas{display:block;width:100%!important;height:100%!important}
.face-atlas{visibility:hidden;pointer-events:none}
.face[data-face=lam] .face-lam{opacity:1}
.face[data-face=lam] .face-photo{opacity:0;visibility:hidden;transition:opacity .8s ease,visibility 0s linear .8s}
.face[data-face=atlas] .face-atlas{visibility:visible}
.face[data-face=atlas] .face-photo{visibility:hidden;transition:none}
.face[data-frozen] .face-photo img,.face:not([data-face=photo]) .face-photo img{animation-play-state:paused}
.face[data-atlas] .face-photo img{animation:none}
.face[data-fit=picture] .face-atlas{opacity:0;transition:opacity .3s ease}
.face[data-fit=picture][data-face=atlas] .face-atlas{opacity:1}
.face[data-fit=picture] .face-atlas canvas{width:100%;height:100%;aspect-ratio:auto;border-radius:0;box-shadow:none;transform:none!important}
@keyframes face-breathe{from{transform:scale(1)}to{transform:scale(1.022)}}
@media (prefers-reduced-motion:reduce){.face-photo img{animation:none}.face-photo,.face-lam{transition:none}}
`;

function addStyles() {
  if (document.querySelector('style[data-face]')) return;
  const style = document.createElement('style');
  style.dataset.face = '';
  style.textContent = CSS;
  document.head.append(style);
}
