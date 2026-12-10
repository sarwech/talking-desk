/**
 * The journal as a 3D object: a worn leather travel journal lying open, with
 * a pencil, a brass compass and a map scrap beside it. It has no desk of its
 * own, only the shadows it throws, so it lies on whatever is behind the canvas.
 * Built from primitives and canvas textures (pages.ts draws the pages); no
 * models, no image files.
 *
 * Every page is a strip of paper bent along its width: a leaf's shape is the
 * angle of the paper at each point from the spine out, so a turn is the angle
 * sweeping from 0 (lying right) to π (lying left), the outer edge leading.
 *
 * The scene owns its animation loop and input; ui.ts gives it pages and is
 * told where someone wants to write. `interactive: false` makes the Fun
 * carousel's preview: no input, pages turning on their own.
 *
 * A drag turns a page, except on the visitor's own page ("Your page"), where
 * it draws: the pencil comes to the pointer and leaves a line on the paper,
 * in that page's own pixels. A tap there is where they want to write (ui.ts
 * puts the caret there). That page is still turned from a strip down its
 * outer edge (pages.ts, `zoneAt`), and by a quick, long, level swipe of a
 * finger anywhere on it (`isFlick`). Every other page is only ever read.
 */
import {
  ACESFilmicToneMapping,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  ExtrudeGeometry,
  FrontSide,
  BackSide,
  Group,
  HemisphereLight,
  LinearFilter,
  LinearMipmapLinearFilter,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  type Object3D,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Quaternion,
  Raycaster,
  RepeatWrapping,
  Scene,
  Shape,
  ShadowMaterial,
  SRGBColorSpace,
  type Texture,
  TorusGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
  Euler,
} from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { canWrite, drawLiveStroke, drawPage, FLICK, isFlick, pageKey, PAGE_H, PAGE_W, rng, zoneAt, type Page, type PenPoint, type Zone } from './pages';

export interface JournalHandlers {
  /** Someone tapped the pencil: they want to write, where they last did. */
  write(): void;
  /** The book now lies open at `spread` (0-based). */
  turned(spread: number, focus: Focus): void;
  /**
   * A tap on the visitor's page, where it may be written on, in page pixels
   * (pages.ts, PAGE_W × PAGE_H). `held`: how long the press lasted, ms.
   */
  tap?(x: number, y: number, held: number): void;
  /** While they type: a tap anywhere but their page (on the desk, the other page, the compass). The keyboard is put away. */
  away?(): void;
  /** The pencil is coming down on the visitor's page to draw. False: nothing (more) may be drawn there now. */
  inkStart?(): boolean;
  /**
   * A stroke has been drawn on the visitor's page: its points in page pixels,
   * flat ([x0, y0, x1, y1, …]), as the pointer made them. The page is drawn
   * again by whoever takes it (`refresh`). Fewer than two points: nothing was
   * drawn after all.
   */
  ink?(points: number[]): void;
}

export type Focus = 'spread' | 'left' | 'right';

// Book (scene units). A page is 1 × 1.4, like the canvases.
const PW = 1;
const PH = (PW * PAGE_H) / PAGE_W;
const NS = 40; // segments across a page
const NZ = 10; // segments down a page
const COVER_T = 0.035;
const COVER_PAD = 0.06;
const PAPER_T = 0.11; // all the pages together
const SPINE_Y = COVER_T + 0.006;
const GUTTER = 0.07; // how quickly a page flattens out of the gutter
const TURN_S = 0.95; // seconds for one page turn
const FAST_TURN_S = 0.32;
const PEEK = 0.07;

// Pencil. Its tip is its origin; it runs along +x to the end of the eraser.
const PENCIL_R = 0.026;
const PENCIL_BODY = 0.72;
const PENCIL_LEN = 0.09 + PENCIL_BODY + 0.11;
/**
 * How the pencil is held on the page, at the caret or on the line being drawn:
 * as a writing hand holds one, its tip down and the rest of it coming back
 * towards the writer, below and to the right of the tip.
 *
 * It is set against the line of sight, not the page: it points at the eye,
 * leaning away from that by `lean` in the direction `heading` on the screen
 * (from rightwards, anticlockwise: negative is downwards). So wherever its tip
 * is, it looks the same, a pencil seen from behind its eraser, steep enough to
 * be short. What has just been written is above the tip or to its left, and
 * the pencil is not over it: only over the paper where the words go on. (Held
 * up and to the right instead, it hid the ends of the lines already written.)
 */
const HOLD = { lean: (31 * Math.PI) / 180, heading: (-58 * Math.PI) / 180 };
const X_AXIS = new Vector3(1, 0, 0);
/** How long (ms) the pencil waits just off the paper after a stroke, for the next one. */
const POISED_MS = 900;
/** A stroke is cut (and carried on as the next) after this many points: one endless scribble must not slow the page. */
const STROKE_MAX = 2500;

/** Writing on a phone: how far down the page (page pixels) the caret may be before the view moves down the page with it. */
const CARET_LOW = 480;

const DESK_W = 9;
const DESK_D = 6;

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')!];
}

function texture(c: HTMLCanvasElement, anisotropy = 8): CanvasTexture {
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = anisotropy;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  return t;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function roundedRect(w: number, h: number, r: number): Shape {
  const s = new Shape();
  const x = -w / 2;
  const y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r);
  s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h);
  s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

// ── Textures for the things around the pages ────────────────────────────────

function drawLeather(w: number, h: number): HTMLCanvasElement {
  const S = 512; // px per unit
  const [c, g] = canvas(Math.round(w * S), Math.round(h * S));
  const r = rng(11);
  g.fillStyle = '#5e3b27';
  g.fillRect(0, 0, c.width, c.height);
  // Mottling.
  for (let i = 0; i < 260; i++) {
    const x = r() * c.width;
    const y = r() * c.height;
    const rad = 20 + r() * 160;
    const grad = g.createRadialGradient(x, y, 0, x, y, rad);
    const light = r() > 0.55;
    grad.addColorStop(0, light ? 'rgba(150,100,62,0.16)' : 'rgba(30,16,8,0.18)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  // Grain.
  for (let i = 0; i < 26000; i++) {
    g.fillStyle = r() > 0.5 ? `rgba(20,10,5,${r() * 0.18})` : `rgba(200,150,105,${r() * 0.07})`;
    g.fillRect(r() * c.width, r() * c.height, 1 + r() * 2, 1 + r() * 2);
  }
  // Scratches.
  for (let i = 0; i < 70; i++) {
    const x = r() * c.width;
    const y = r() * c.height;
    const a = r() * Math.PI;
    const len = 20 + r() * 120;
    g.strokeStyle = `rgba(210,165,120,${0.08 + r() * 0.14})`;
    g.lineWidth = 1 + r() * 1.5;
    g.beginPath();
    g.moveTo(x, y);
    g.quadraticCurveTo(x + Math.cos(a) * len * 0.5 + (r() - 0.5) * 20, y + Math.sin(a) * len * 0.5, x + Math.cos(a) * len, y + Math.sin(a) * len);
    g.stroke();
  }
  // Worn, lighter edges.
  const edge = 70;
  for (const [x0, y0, x1, y1] of [
    [0, 0, edge, 0],
    [c.width, 0, c.width - edge, 0],
    [0, 0, 0, edge],
    [0, c.height, 0, c.height - edge],
  ]) {
    const grad = g.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, 'rgba(180,130,85,0.4)');
    grad.addColorStop(1, 'rgba(180,130,85,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, c.width, c.height);
  }
  // The spine: a darker crease down the middle.
  const mid = c.width / 2;
  const grad = g.createLinearGradient(mid - 60, 0, mid + 60, 0);
  grad.addColorStop(0, 'rgba(20,10,5,0)');
  grad.addColorStop(0.5, 'rgba(20,10,5,0.45)');
  grad.addColorStop(1, 'rgba(20,10,5,0)');
  g.fillStyle = grad;
  g.fillRect(mid - 60, 0, 120, c.height);
  // Stitching around the edge.
  const inset = 18;
  g.strokeStyle = 'rgba(214,180,130,0.75)';
  g.lineWidth = 3;
  g.setLineDash([14, 10]);
  g.strokeRect(inset, inset, c.width - inset * 2, c.height - inset * 2);
  g.setLineDash([]);
  return c;
}

/** Fine lines of page edges, running across (`across`) or down the texture. */
function drawPaperEdge(across: boolean): HTMLCanvasElement {
  const [c, g] = canvas(64, 64);
  g.fillStyle = '#e9dbbb';
  g.fillRect(0, 0, 64, 64);
  for (let i = 0; i < 8; i++) {
    g.fillStyle = i % 2 ? 'rgba(120,90,50,0.22)' : 'rgba(120,90,50,0.1)';
    if (across) g.fillRect(0, i * 8 + 6, 64, 2);
    else g.fillRect(i * 8 + 6, 0, 2, 64);
  }
  return c;
}

function drawCompassFace(): HTMLCanvasElement {
  const [c, g] = canvas(512, 512);
  const cx = 256;
  g.fillStyle = '#efe4c9';
  g.beginPath();
  g.arc(cx, cx, 256, 0, Math.PI * 2);
  g.fill();
  const grad = g.createRadialGradient(cx, cx, 120, cx, cx, 256);
  grad.addColorStop(0, 'rgba(0,0,0,0)');
  grad.addColorStop(1, 'rgba(110,75,30,0.35)');
  g.fillStyle = grad;
  g.fill();
  g.strokeStyle = '#3b2a1e';
  for (let k = 0; k < 72; k++) {
    const a = (k / 72) * Math.PI * 2;
    const long = k % 9 === 0;
    g.lineWidth = long ? 4 : 2;
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * 236, cx + Math.sin(a) * 236);
    g.lineTo(cx + Math.cos(a) * (long ? 200 : 218), cx + Math.sin(a) * (long ? 200 : 218));
    g.stroke();
  }
  // No letters: the red mark is north.
  g.fillStyle = '#a8432f';
  g.beginPath();
  g.moveTo(cx, 186);
  g.lineTo(cx - 10, 205);
  g.lineTo(cx + 10, 205);
  g.fill();
  return c;
}

function drawMapScrap(): HTMLCanvasElement {
  const [c, g] = canvas(700, 520);
  const r = rng(3);
  g.fillStyle = '#e2cf9f';
  g.beginPath();
  g.moveTo(10, 14);
  for (let k = 0; k <= 12; k++) g.lineTo(10 + (k / 12) * 680, 10 + r() * 10);
  for (let k = 0; k <= 10; k++) g.lineTo(690 - r() * 12, 10 + (k / 10) * 500);
  for (let k = 12; k >= 0; k--) g.lineTo(10 + (k / 12) * 680, 510 - r() * 10);
  g.closePath();
  g.fill();
  g.save();
  g.clip();
  g.strokeStyle = 'rgba(110,80,40,0.28)';
  g.lineWidth = 3;
  g.beginPath();
  g.moveTo(350, 0);
  g.lineTo(350, 520);
  g.moveTo(0, 260);
  g.lineTo(700, 260);
  g.stroke();
  // Sea.
  g.fillStyle = 'rgba(90,140,150,0.28)';
  g.beginPath();
  g.moveTo(0, 0);
  for (let y = 0; y <= 520; y += 20) g.lineTo(150 + Math.sin(y * 0.03) * 40 + Math.sin(y * 0.11) * 12, y);
  g.lineTo(0, 520);
  g.fill();
  g.strokeStyle = '#4a3420';
  g.lineWidth = 3;
  g.beginPath();
  for (let y = 0; y <= 520; y += 20) g[y ? 'lineTo' : 'moveTo'](150 + Math.sin(y * 0.03) * 40 + Math.sin(y * 0.11) * 12, y);
  g.stroke();
  // Contours and a road.
  g.strokeStyle = 'rgba(120,80,40,0.45)';
  g.lineWidth = 2;
  for (const [x, y, rx, ry] of [
    [470, 170, 90, 60],
    [470, 170, 55, 34],
    [470, 170, 24, 14],
    [560, 400, 70, 40],
  ]) {
    g.beginPath();
    g.ellipse(x, y, rx, ry, 0.3, 0, Math.PI * 2);
    g.stroke();
  }
  g.strokeStyle = '#a8432f';
  g.lineWidth = 4;
  g.setLineDash([8, 10]);
  g.beginPath();
  g.moveTo(230, 470);
  g.bezierCurveTo(300, 330, 420, 420, 520, 300);
  g.stroke();
  g.setLineDash([]);
  g.restore();
  return c;
}

function drawShadow(): HTMLCanvasElement {
  const [c, g] = canvas(256, 256);
  const r = g.createRadialGradient(128, 128, 10, 128, 128, 128);
  r.addColorStop(0, 'rgba(25,12,5,0.55)');
  r.addColorStop(0.6, 'rgba(25,12,5,0.2)');
  r.addColorStop(1, 'rgba(25,12,5,0)');
  g.fillStyle = r;
  g.fillRect(0, 0, 256, 256);
  return c;
}

// ── A bendable page ─────────────────────────────────────────────────────────

/** Angle of the paper at distance s from the spine, for a page lying on a stack whose top is `rise` above the spine. */
interface Rest {
  alpha: number;
}

/** How high a page with gutter angle `alpha` ends up above the spine. */
function riseOf(alpha: number): number {
  let y = 0;
  const ds = PW / 200;
  for (let i = 0; i < 200; i++) y += Math.sin(alpha * Math.exp(-((i + 0.5) * ds) / GUTTER)) * ds;
  return y;
}

function restFor(rise: number): Rest {
  let lo = 0;
  let hi = 1.5;
  for (let k = 0; k < 30; k++) {
    const mid = (lo + hi) / 2;
    if (riseOf(mid) < rise) lo = mid;
    else hi = mid;
  }
  return { alpha: (lo + hi) / 2 };
}

class Leaf {
  readonly geo = new BufferGeometry();
  readonly backGeo = new BufferGeometry();
  readonly front: Mesh;
  readonly back: Mesh;
  readonly group = new Group();
  private pos: Float32Array;

  constructor(frontMat: MeshStandardMaterial, backMat: MeshStandardMaterial) {
    const n = (NS + 1) * (NZ + 1);
    this.pos = new Float32Array(n * 3);
    const uv = new Float32Array(n * 2);
    const uvBack = new Float32Array(n * 2);
    const index: number[] = [];
    for (let j = 0; j <= NZ; j++) {
      for (let i = 0; i <= NS; i++) {
        const k = j * (NS + 1) + i;
        uv[k * 2] = i / NS;
        uv[k * 2 + 1] = 1 - j / NZ;
        uvBack[k * 2] = 1 - i / NS;
        uvBack[k * 2 + 1] = 1 - j / NZ;
      }
    }
    for (let j = 0; j < NZ; j++) {
      for (let i = 0; i < NS; i++) {
        const a = j * (NS + 1) + i;
        const b = a + 1;
        const c = a + NS + 1;
        const d = c + 1;
        index.push(a, c, b, b, c, d);
      }
    }
    const position = new BufferAttribute(this.pos, 3);
    this.geo.setAttribute('position', position);
    this.geo.setAttribute('uv', new BufferAttribute(uv, 2));
    this.geo.setIndex(index);
    this.backGeo.setAttribute('position', position);
    this.backGeo.setAttribute('uv', new BufferAttribute(uvBack, 2));
    this.backGeo.setIndex(index);
    this.front = new Mesh(this.geo, frontMat);
    this.back = new Mesh(this.backGeo, backMat);
    this.front.castShadow = this.back.castShadow = true;
    this.front.receiveShadow = this.back.receiveShadow = true;
    this.group.add(this.front, this.back);
  }

  /**
   * Bends the page: `p` 0 lies on the right stack, 1 on the left. `dir` is
   * which way it's moving (+1 to the left), so the outer edge leads; `corner`
   * lifts the near corner first (a page turned from the bottom).
   */
  shape(p: number, dir: 1 | -1, right: Rest, left: Rest, lift = 0, corner = 0.5) {
    const lead = (q: number) => smooth(0, 0.78, q);
    const lag = (q: number) => smooth(0.12, 1, q);
    const wIn = dir > 0 ? lag(p) : 1 - lag(1 - p);
    const wOut = dir > 0 ? lead(p) : 1 - lead(1 - p);
    const ds = PW / NS;
    const swing = Math.sin(Math.PI * Math.max(0, Math.min(1, p)));
    for (let j = 0; j <= NZ; j++) {
      const zn = j / NZ - 0.5; // -0.5 far … +0.5 near
      const z = zn * PH;
      let x = 0;
      let y = SPINE_Y + lift;
      for (let i = 0; i <= NS; i++) {
        const k = (j * (NS + 1) + i) * 3;
        this.pos[k] = x;
        this.pos[k + 1] = y;
        this.pos[k + 2] = z;
        const s = (i + 0.5) * ds;
        const t = Math.pow(s / PW, 0.85);
        // The near corner runs a little ahead of the far one.
        const w = Math.max(0, Math.min(1, wIn + (wOut - wIn) * t + dir * corner * zn * swing * t * 0.22));
        const g = Math.exp(-s / GUTTER);
        const phiR = right.alpha * g;
        const phiL = Math.PI - left.alpha * g;
        const phi = phiR + (phiL - phiR) * w;
        x += Math.cos(phi) * ds;
        y += Math.sin(phi) * ds;
      }
    }
    (this.geo.attributes.position as BufferAttribute).needsUpdate = true;
    this.geo.computeVertexNormals();
    this.backGeo.setAttribute('normal', this.geo.attributes.normal);
    this.geo.computeBoundingSphere();
    this.backGeo.boundingSphere = this.geo.boundingSphere;
  }
}

// ── The scene ───────────────────────────────────────────────────────────────

interface Turn {
  dir: 1 | -1;
  p: number;
  target: number;
  /** Seconds per full turn. */
  speed: number;
  dragging: boolean;
  corner: number;
}

interface PageTex {
  key: string;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  tex: CanvasTexture;
}

/** What a ray from the eye met. */
interface Hit {
  part: string;
  /** Where, in the book's space. */
  point: Vector3;
  /** On a page: where on its paper (texture coordinates). */
  uv: Vector2 | null;
}

/** A pointer that is down. */
interface Press {
  id: number;
  x: number;
  y: number;
  t: number;
  /** When it came down by the event's own clock: how long it is held must not count the time a slow frame kept the event waiting. */
  stamp: number;
  part: string | null;
  px: number;
  side: number;
  drag: 'turn' | 'pan' | 'draw' | null;
  /** On the visitor's own page: what the place it came down on is for. */
  own: Zone | null;
  /** How far it has gone since (screen pixels, every wiggle counted). */
  travel: number;
  lastX: number;
  lastY: number;
  /** It moved, to no effect: not a tap when it lifts. */
  spent: boolean;
}

export class JournalScene {
  readonly renderer: WebGLRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(30, 1, 0.1, 100);
  private rig = new Group();
  private book = new Group();
  private pages: Page[] = [];
  private spreadIdx = 0;
  private focus: Focus = 'spread';
  private portrait = false;
  private turn: Turn | null = null;
  private queued = 0; // further turns to make, signed
  private texCache = new Map<number, PageTex>();
  private blankTex: CanvasTexture;
  private leftStatic: Leaf;
  private rightStatic: Leaf;
  private leaf: Leaf;
  private leftStack: Mesh;
  private rightStack: Mesh;
  private stackMats: Material[];
  private restL: Rest = { alpha: 0 };
  private restR: Rest = { alpha: 0 };
  private pencil = new Group();
  /** All of the pencil but its point: the part whose shadow is not thrown while it is held over the page. */
  private pencilShaft: Mesh[] = [];
  private pencilRest = { pos: new Vector3(), quat: new Quaternion() };
  private pencilLift = 0;
  private needle: Group;
  private needleAngle = 0;
  private needleVel = 0;
  private parts: Object3D[] = [];
  /** The pages alone, for what is under the pencil when the pencil is in the way. */
  private pageParts: Object3D[] = [];
  private raycaster = new Raycaster();
  private pointer = new Vector2();
  private tilt = new Vector2();
  private tiltTarget = new Vector2();
  private camPos = new Vector3();
  private camLook = new Vector3();
  private camReady = false;
  /** The page the visitor is typing on: the pencil keeps to the caret and the pages don't turn. */
  private typing: number | null = null;
  private penPoint: PenPoint | null = null;
  /**
   * A line being drawn on the visitor's page: its points so far (page pixels,
   * flat), where the pencil's tip is in the book's space, which stroke of the
   * drawing it will be, and whether the page's canvas is behind.
   */
  private stroke: { page: number; pts: number[]; tip: Vector3; index: number; dirty: boolean; at: number; away?: boolean } | null = null;
  /** The visitor's page as it was when the pencil came down: each frame of a stroke is drawn over a copy of this. */
  private inkBase: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null = null;
  /** After a stroke: where the pencil waits just off the paper, and until when (ms). */
  private poised: { pos: Vector3; until: number } | null = null;
  /** The corner of the page is due to lift once, though pages have been turned already (after a note's first line). */
  private nudge = false;
  private hoverPencil = false;
  private peekTimer: ReturnType<typeof setTimeout> | undefined;
  private turnedOnce = false;
  private autoTimer = 0;
  private raf = 0;
  private last = 0;
  private visible = true;
  private disposed = false;
  private reduced: boolean;
  private interactive: boolean;
  private canvasEl: HTMLCanvasElement;
  private cleanup: (() => void)[] = [];
  private key: DirectionalLight;
  private hemi: HemisphereLight;

  constructor(
    canvasEl: HTMLCanvasElement,
    pages: Page[],
    private handlers: JournalHandlers | null,
    opts: { reducedMotion?: boolean; interactive?: boolean; pixelRatio?: number; dark?: boolean; shadows?: boolean } = {},
  ) {
    this.canvasEl = canvasEl;
    this.reduced = !!opts.reducedMotion;
    this.interactive = opts.interactive ?? true;
    const renderer = (this.renderer = new WebGLRenderer({ canvas: canvasEl, antialias: true, alpha: true, powerPreference: 'low-power' }));
    renderer.setPixelRatio(opts.pixelRatio ?? Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.setClearColor(0x000000, 0);
    const shadows = opts.shadows ?? true;
    renderer.shadowMap.enabled = shadows;
    renderer.shadowMap.type = PCFSoftShadowMap;
    const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

    const pmrem = new PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.35;
    pmrem.dispose();
    this.hemi = new HemisphereLight(0xfff2e0, 0x4a3020, 0.9);
    this.key = new DirectionalLight(0xffecd2, 2.3);
    this.key.position.set(-2.4, 5, 1.6);
    this.key.castShadow = shadows;
    this.key.shadow.mapSize.set(2048, 2048);
    const sc = this.key.shadow.camera;
    sc.left = -2.6;
    sc.right = 2.6;
    sc.top = 2;
    sc.bottom = -2;
    sc.near = 1;
    sc.far = 12;
    this.key.shadow.bias = -0.0004;
    this.key.shadow.normalBias = 0.015;
    this.key.shadow.radius = 4;
    this.scene.add(this.hemi, this.key);

    // ── Desk ──
    // No desk of its own: only the shadows that fall on it. The page (or, opened in place on the
    // home page, the blurred office with its real desk) is what the journal lies on.
    const desk = new Mesh(new PlaneGeometry(DESK_W, DESK_D), new ShadowMaterial({ opacity: 0.3, depthWrite: false }));
    desk.rotation.x = -Math.PI / 2;
    desk.receiveShadow = true;
    desk.renderOrder = -2;
    this.rig.add(desk);
    const shadowTex = texture(drawShadow(), 1);
    const blob = new Mesh(new PlaneGeometry(2 * PW + 0.9, PH + 0.7), new MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false, toneMapped: false }));
    blob.rotation.x = -Math.PI / 2;
    blob.position.y = 0.002;
    blob.renderOrder = -1;
    this.rig.add(blob);

    // ── Book ──
    const coverW = 2 * PW + COVER_PAD * 2;
    const coverD = PH + COVER_PAD * 2;
    const leatherTex = texture(drawLeather(coverW, coverD), aniso);
    leatherTex.repeat.set(1 / coverW, 1 / coverD);
    leatherTex.offset.set(0.5, 0.5);
    const leather = new MeshStandardMaterial({ map: leatherTex, roughness: 0.72, bumpMap: leatherTex, bumpScale: 0.6 });
    const coverGeo = new ExtrudeGeometry(roundedRect(coverW, coverD, 0.05), {
      depth: COVER_T - 0.016,
      bevelEnabled: true,
      bevelThickness: 0.008,
      bevelSize: 0.008,
      bevelSegments: 3,
      curveSegments: 8,
    });
    coverGeo.rotateX(-Math.PI / 2);
    coverGeo.translate(0, 0.008, 0);
    const cover = new Mesh(coverGeo, leather);
    cover.castShadow = cover.receiveShadow = true;
    this.book.add(cover);
    // A rounded spine under the gutter, seen at the head and foot.
    const spine = new Mesh(new CylinderGeometry(0.05, 0.05, coverD - 0.01, 20, 1, false, Math.PI / 2, Math.PI), leather);
    spine.rotation.x = Math.PI / 2;
    spine.position.y = 0.02;
    this.book.add(spine);

    // Page stacks: extruded along z from a profile that follows the top page.
    // Extrude UVs are in scene units: v is height on the caps (head and foot), u on the side walls.
    const capTex = texture(drawPaperEdge(true), aniso);
    capTex.wrapS = capTex.wrapT = RepeatWrapping;
    capTex.repeat.set(1, 40);
    const edgeTex = texture(drawPaperEdge(false), aniso);
    edgeTex.wrapS = edgeTex.wrapT = RepeatWrapping;
    edgeTex.repeat.set(40, 1);
    const capMat = new MeshStandardMaterial({ map: capTex, roughness: 0.9 });
    const sideMat = new MeshStandardMaterial({ map: edgeTex, roughness: 0.9 });
    this.stackMats = [capMat, sideMat];
    this.leftStack = new Mesh(new BufferGeometry(), this.stackMats);
    this.rightStack = new Mesh(new BufferGeometry(), this.stackMats);
    for (const m of [this.leftStack, this.rightStack]) {
      m.castShadow = m.receiveShadow = true;
      this.book.add(m);
    }

    // Three bendable pages: the two lying open, and the one being turned.
    const pageMat = () => new MeshStandardMaterial({ roughness: 0.92, side: FrontSide });
    const backMat = () => new MeshStandardMaterial({ roughness: 0.92, side: BackSide });
    const [blankC] = canvas(4, 4);
    blankC.getContext('2d')!.fillStyle = '#eee1c4';
    blankC.getContext('2d')!.fillRect(0, 0, 4, 4);
    this.blankTex = texture(blankC, 1);
    this.leftStatic = new Leaf(pageMat(), backMat());
    this.rightStatic = new Leaf(pageMat(), backMat());
    this.leaf = new Leaf(pageMat(), backMat());
    this.leaf.group.visible = false;
    for (const l of [this.leftStatic, this.rightStatic, this.leaf]) {
      this.book.add(l.group);
      this.tagPart(l.front, 'page');
      this.tagPart(l.back, 'page');
    }

    // A coral ribbon bookmark, from the foot of the spine across the desk.
    const ribbonShape = new Shape();
    ribbonShape.moveTo(-0.022, 0);
    ribbonShape.lineTo(0.022, 0);
    ribbonShape.lineTo(0.022, 0.42);
    ribbonShape.lineTo(0, 0.39);
    ribbonShape.lineTo(-0.022, 0.42);
    ribbonShape.closePath();
    const ribbonGeo = new ExtrudeGeometry(ribbonShape, { depth: 0.002, bevelEnabled: false });
    ribbonGeo.rotateX(Math.PI / 2);
    const ribbon = new Mesh(ribbonGeo, new MeshStandardMaterial({ color: 0xc8462f, roughness: 0.55, side: DoubleSide }));
    ribbon.position.set(0.04, 0.006, PH / 2 - 0.02);
    ribbon.rotation.y = -0.28;
    ribbon.castShadow = true;
    this.book.add(ribbon);
    this.rig.add(this.book);

    // ── Pencil ──
    this.buildPencil();
    // ── Compass on a map scrap ──
    this.needle = this.buildCompass(aniso);

    this.scene.add(this.rig);
    this.setPages(pages);
    this.resize();
    if (this.interactive && handlers) this.listen();
    this.start();
  }

  private tagPart(m: Mesh, part: string) {
    m.userData.part = part;
    this.parts.push(m);
    if (part === 'page') this.pageParts.push(m);
  }

  private buildPencil() {
    const R = PENCIL_R;
    const L = PENCIL_BODY;
    const g = this.pencil;
    const body = new Mesh(new CylinderGeometry(R, R, L, 6), new MeshStandardMaterial({ color: 0x2f5446, roughness: 0.45 }));
    body.rotation.z = -Math.PI / 2;
    body.position.x = 0.09 + L / 2;
    const wood = new Mesh(new ConeGeometry(R, 0.09, 6, 1, true), new MeshStandardMaterial({ color: 0xd6ad7c, roughness: 0.8, side: DoubleSide }));
    wood.rotation.z = Math.PI / 2;
    wood.position.x = 0.045;
    const lead = new Mesh(new ConeGeometry(R * 0.36, 0.032, 12), new MeshStandardMaterial({ color: 0x2b2b2b, roughness: 0.35, metalness: 0.3 }));
    lead.rotation.z = Math.PI / 2;
    lead.position.x = 0.016;
    const ferrule = new Mesh(new CylinderGeometry(R * 1.04, R * 1.04, 0.06, 16), new MeshStandardMaterial({ color: 0xb48a3c, roughness: 0.3, metalness: 1 }));
    ferrule.rotation.z = -Math.PI / 2;
    ferrule.position.x = 0.09 + L + 0.03;
    const eraser = new Mesh(new CylinderGeometry(R * 0.98, R * 0.98, 0.05, 16), new MeshStandardMaterial({ color: 0xd98a7a, roughness: 0.85 }));
    eraser.rotation.z = -Math.PI / 2;
    eraser.position.x = 0.09 + L + 0.085;
    for (const m of [body, wood, lead, ferrule, eraser]) {
      m.castShadow = true;
      g.add(m);
      this.tagPart(m, 'pencil');
    }
    this.pencilShaft = [body, ferrule, eraser];
    // Lying on the desk to the right of the book, slanted, tip towards the pages.
    this.pencilRest.pos.set(PW + COVER_PAD + 0.16, R, 0.5);
    this.pencilRest.quat.setFromEuler(new Euler(0, 1.35, 0));
    g.position.copy(this.pencilRest.pos);
    g.quaternion.copy(this.pencilRest.quat);
    this.rig.add(g);
  }

  private buildCompass(aniso: number): Group {
    const map = new Mesh(new PlaneGeometry(0.8, 0.6), new MeshStandardMaterial({ map: texture(drawMapScrap(), aniso), transparent: true, roughness: 0.9 }));
    map.rotation.x = -Math.PI / 2;
    map.rotation.z = 0.32;
    map.position.set(-PW - COVER_PAD - 0.42, 0.003, -0.32);
    map.receiveShadow = true;
    this.rig.add(map);

    const brass = new MeshStandardMaterial({ color: 0xb98d45, roughness: 0.3, metalness: 1 });
    const c = new Group();
    const caseMesh = new Mesh(new CylinderGeometry(0.2, 0.21, 0.07, 48), brass);
    caseMesh.position.y = 0.035;
    const rim = new Mesh(new TorusGeometry(0.195, 0.014, 12, 48), brass);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 0.07;
    const face = new Mesh(new CylinderGeometry(0.182, 0.182, 0.004, 48), new MeshStandardMaterial({ map: texture(drawCompassFace(), aniso), roughness: 0.6 }));
    face.position.y = 0.064;
    const bow = new Mesh(new TorusGeometry(0.045, 0.011, 10, 24), brass);
    bow.position.set(0, 0.035, -0.235);
    const stem = new Mesh(new CylinderGeometry(0.02, 0.02, 0.04, 16), brass);
    stem.rotation.x = Math.PI / 2;
    stem.position.set(0, 0.035, -0.205);
    const needle = new Group();
    const north = new Mesh(new ConeGeometry(0.022, 0.15, 4), new MeshStandardMaterial({ color: 0xb23a2a, roughness: 0.4 }));
    north.rotation.x = -Math.PI / 2;
    north.scale.y = 1;
    north.scale.z = 0.25;
    north.position.z = -0.075;
    const south = new Mesh(new ConeGeometry(0.022, 0.15, 4), new MeshStandardMaterial({ color: 0x2d2a28, roughness: 0.4 }));
    south.rotation.x = Math.PI / 2;
    south.scale.z = 0.25;
    south.position.z = 0.075;
    const pin = new Mesh(new CylinderGeometry(0.012, 0.012, 0.012, 16), brass);
    needle.add(north, south, pin);
    needle.position.y = 0.072;
    const glass = new Mesh(
      new CylinderGeometry(0.184, 0.184, 0.002, 48),
      new MeshStandardMaterial({ color: 0xffffff, transparent: true, opacity: 0.12, roughness: 0.05, metalness: 0.2 }),
    );
    glass.position.y = 0.082;
    c.add(caseMesh, rim, face, bow, stem, needle, glass);
    c.traverse((o) => {
      if ((o as Mesh).isMesh) {
        (o as Mesh).castShadow = true;
        this.tagPart(o as Mesh, 'compass');
      }
    });
    c.position.set(-PW - COVER_PAD - 0.4, 0.004, -0.3);
    c.rotation.y = 0.5;
    this.rig.add(c);
    return needle;
  }

  // ── Pages ──────────────────────────────────────────────────────────────────

  get spread(): number {
    return this.spreadIdx;
  }

  get spreads(): number {
    return Math.max(1, Math.ceil(this.pages.length / 2));
  }

  get pageFocus(): Focus {
    return this.focus;
  }

  /** Replaces the pages (new entries, the visitor's own); keeps the place. */
  setPages(pages: Page[]) {
    this.pages = pages;
    for (const [i, t] of this.texCache) {
      if (i >= pages.length || t.key !== pageKey(pages[i], i + 1)) {
        t.tex.dispose();
        this.texCache.delete(i);
      }
    }
    this.spreadIdx = Math.min(this.spreadIdx, this.spreads - 1);
    if (!this.turn) this.settle();
    this.wake();
  }

  private texFor(i: number): Texture {
    const page = this.pages[i];
    if (!page) return this.blankTex;
    const key = pageKey(page, i + 1);
    let t = this.texCache.get(i);
    if (!t || t.key !== key) {
      if (!t) {
        const [c, g] = canvas(PAGE_W, PAGE_H);
        t = { key, canvas: c, ctx: g, tex: texture(c, Math.min(8, this.renderer.capabilities.getMaxAnisotropy())) };
        this.texCache.set(i, t);
      }
      t.key = key;
      const pen = drawPage(t.ctx, page, { side: i % 2 ? 'right' : 'left', number: i + 1 });
      if (this.typing === i) this.penPoint = pen;
      t.tex.needsUpdate = true;
    }
    return t.tex;
  }

  /**
   * The visitor starts (a page index) or stops (null) writing on a page: the
   * book turns to it, the view moves in on it, and the pencil follows the caret.
   */
  setTyping(index: number | null) {
    if (index === this.typing) return;
    this.typing = index;
    if (index === null) this.penPoint = null;
    else this.goTo(Math.floor(index / 2), index % 2 ? 'right' : 'left');
    this.wake();
  }

  /** Draws one page again in place, with what it now holds (every keystroke while writing). */
  refresh(index: number, page: Page) {
    this.pages[index] = page;
    const t = this.texCache.get(index);
    if (!t) {
      if (!this.turn) this.settle();
      this.wake();
      return;
    }
    t.key = pageKey(page, index + 1);
    const pen = drawPage(t.ctx, page, { side: index % 2 ? 'right' : 'left', number: index + 1 });
    if (this.typing === index) this.penPoint = pen;
    // A line being drawn on this page stays on it: the page as just drawn is what it is now drawn over.
    if (this.stroke?.page === index) {
      this.keepBase(t);
      this.stroke.dirty = true;
    }
    t.tex.needsUpdate = true;
    this.wake();
  }

  /** Copies a page's canvas, to draw a growing stroke over each frame. */
  private keepBase(t: PageTex) {
    if (!this.inkBase) {
      const [c, g] = canvas(PAGE_W, PAGE_H);
      this.inkBase = { canvas: c, ctx: g };
    }
    this.inkBase.ctx.drawImage(t.canvas, 0, 0);
  }

  private setMaps(l: Leaf, front: Texture | null, back: Texture | null) {
    const fm = l.front.material as MeshStandardMaterial;
    const bm = l.back.material as MeshStandardMaterial;
    if (fm.map !== front) {
      fm.map = front;
      fm.needsUpdate = true;
    }
    if (bm.map !== back) {
      bm.map = back;
      bm.needsUpdate = true;
    }
    l.front.visible = !!front;
    l.back.visible = !!back;
  }

  /** Stack heights for a place in the book (0 = first spread, 1 = last). */
  private heights(f: number): { left: number; right: number } {
    const k = Math.max(0, Math.min(1, f));
    return { left: 0.012 + PAPER_T * (0.08 + 0.84 * k), right: 0.012 + PAPER_T * (0.92 - 0.84 * k) };
  }

  private buildStack(mesh: Mesh, rest: Rest, side: -1 | 1) {
    // Profile in x/y following the page, then down to the cover and back to the spine.
    const pts: [number, number][] = [];
    let x = 0;
    let y = SPINE_Y - 0.004;
    const ds = PW / NS;
    for (let i = 0; i <= NS; i++) {
      pts.push([x * side, y]);
      const s = (i + 0.5) * ds;
      const phi = rest.alpha * Math.exp(-s / GUTTER);
      x += Math.cos(phi) * ds;
      y += Math.sin(phi) * ds;
    }
    const shape = new Shape();
    shape.moveTo(0, COVER_T);
    for (const [px, py] of pts) shape.lineTo(px, py - 0.003);
    shape.lineTo(pts[pts.length - 1][0] - side * 0.004, COVER_T);
    shape.closePath();
    const geo = new ExtrudeGeometry(shape, { depth: PH - 0.012, bevelEnabled: false, curveSegments: 4 });
    geo.translate(0, 0, -(PH - 0.012) / 2);
    mesh.geometry.dispose();
    mesh.geometry = geo;
  }

  /** Lays the open pages and stacks for the current spread. */
  private settle() {
    const n = this.spreads;
    const h = this.heights(n > 1 ? this.spreadIdx / (n - 1) : 0);
    this.restL = restFor(h.left);
    this.restR = restFor(h.right);
    this.buildStack(this.leftStack, this.restL, -1);
    this.buildStack(this.rightStack, this.restR, 1);
    const L = 2 * this.spreadIdx;
    this.setMaps(this.leftStatic, null, this.texFor(L));
    this.setMaps(this.rightStatic, this.texFor(L + 1), null);
    this.leftStatic.shape(1, 1, this.restR, this.restL);
    this.rightStatic.shape(0, 1, this.restR, this.restL);
    this.leaf.group.visible = false;
    // Free textures far from here.
    for (const [i, t] of this.texCache) {
      if (Math.abs(i - L) > 7) {
        t.tex.dispose();
        this.texCache.delete(i);
      }
    }
  }

  /** Starts a turn in `dir`, setting up what's under the turning page. */
  private beginTurn(dir: 1 | -1, target: number, speed: number, dragging = false, corner = 0.5): boolean {
    const s = this.spreadIdx;
    if (dir > 0 && s >= this.spreads - 1) return false;
    if (dir < 0 && s <= 0) return false;
    const L = 2 * s;
    if (dir > 0) {
      this.setMaps(this.leaf, this.texFor(L + 1), this.texFor(L + 2));
      this.setMaps(this.rightStatic, this.texFor(L + 3), null);
    } else {
      this.setMaps(this.leaf, this.texFor(L - 1), this.texFor(L));
      this.setMaps(this.leftStatic, null, this.texFor(L - 2));
    }
    this.leaf.group.visible = true;
    this.turn = { dir, p: 0, target, speed, dragging, corner };
    this.applyTurn();
    return true;
  }

  private applyTurn() {
    const t = this.turn;
    if (!t) return;
    const leafP = t.dir > 0 ? t.p : 1 - t.p;
    this.leaf.shape(leafP, t.dir, this.restR, this.restL, 0.002 + Math.sin(Math.PI * leafP) * 0.01, t.corner);
  }

  private endTurn(committed: boolean) {
    const t = this.turn!;
    this.turn = null;
    if (committed) {
      this.spreadIdx += t.dir;
      this.turnedOnce = true;
    }
    this.settle();
    if (committed) {
      if (this.portrait) this.focus = t.dir > 0 ? 'left' : 'right';
      this.handlers?.turned(this.spreadIdx, this.focus);
    }
    if (this.queued) {
      const d = Math.sign(this.queued) as 1 | -1;
      this.queued -= d;
      if (!this.beginTurn(d, 1, this.queued ? FAST_TURN_S : this.turnSeconds())) this.queued = 0;
    }
  }

  private turnSeconds() {
    return this.reduced ? 0.2 : TURN_S;
  }

  /** Next: in single-page view, the right page first; otherwise turn. */
  /** A corner lifted to show that pages turn (or a drag let go early): on its way back, not a turn. */
  private get peeking(): boolean {
    return !!this.turn && !this.turn.dragging && this.turn.target < 1;
  }

  next(): boolean {
    if (this.typing !== null || this.stroke) return false;
    // One page at a time: from the left page, "next" is the right page of the same spread. A corner
    // that happens to be lifting just then lies back down; it must not become a turn past that page.
    if (this.portrait && this.focus === 'left' && (!this.turn || this.peeking) && !this.queued) {
      if (this.turn) this.turn.target = 0;
      this.focus = 'right';
      this.handlers?.turned(this.spreadIdx, this.focus);
      this.wake();
      return true;
    }
    if (this.turn) {
      if (this.turn.dir > 0 && this.turn.target < 1) this.turn.target = 1;
      else this.queued = Math.min(this.queued + 1, 20);
      return true;
    }
    const ok = this.beginTurn(1, 1, this.turnSeconds());
    this.wake();
    return ok;
  }

  prev(): boolean {
    if (this.typing !== null || this.stroke) return false;
    if (this.portrait && this.focus === 'right' && (!this.turn || this.peeking) && !this.queued) {
      if (this.turn) this.turn.target = 0;
      this.focus = 'left';
      this.handlers?.turned(this.spreadIdx, this.focus);
      this.wake();
      return true;
    }
    if (this.turn) {
      if (this.turn.dir < 0 && this.turn.target < 1) this.turn.target = 1;
      // A corner lifting on its own is nothing to go back from.
      else if (!this.peeking) this.queued = Math.max(this.queued - 1, -20);
      else this.turn.target = 0;
      return true;
    }
    const ok = this.beginTurn(-1, 1, this.turnSeconds());
    this.wake();
    return ok;
  }

  /** Turns (quickly) to spread `s`, then shows `focus` in single-page view. */
  goTo(s: number, focus: 'left' | 'right' = 'left') {
    const target = Math.max(0, Math.min(this.spreads - 1, s));
    if (this.portrait) this.focus = focus;
    const diff = target - this.spreadIdx - (this.turn ? (this.turn.target >= 1 ? this.turn.dir : 0) : 0) - this.queued;
    if (diff === 0) {
      this.wake();
      return;
    }
    this.queued += diff;
    if (!this.turn) {
      const d = Math.sign(this.queued) as 1 | -1;
      this.queued -= d;
      this.beginTurn(d, 1, Math.abs(diff) > 1 ? FAST_TURN_S : this.turnSeconds());
    }
    this.wake();
  }

  // ── Camera ─────────────────────────────────────────────────────────────────

  /** Match the canvas size and frame the book (or one page of it on a tall screen). */
  resize() {
    const w = this.canvasEl.clientWidth || 1;
    const h = this.canvasEl.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    const wasPortrait = this.portrait;
    // One page at a time wherever a spread would be too small to read: an upright window, or a narrow one.
    this.portrait = this.interactive && (w / h < 1 || w < 520);
    if (this.portrait && !wasPortrait) this.focus = 'left';
    if (!this.portrait) this.focus = 'spread';
    this.wake();
  }

  private cameraGoal(): { pos: Vector3; look: Vector3 } {
    const t = Math.tan(((this.camera.fov / 2) * Math.PI) / 180);
    const aspect = this.camera.aspect;
    if (this.portrait) {
      // One page, seen nearly from above, filling the width.
      const x = this.focus === 'right' ? PW / 2 : -PW / 2;
      const dist = Math.max((PH + 0.12) / 2 / t, (PW + 0.1) / 2 / t / aspect) + 0.15;
      const dir = new Vector3(0, 0.94, 0.34).normalize();
      // Writing on a phone: the keyboard covers the lower part of the window, so the page sits higher;
      // and when the caret is low on the page, higher still, so that it stays above the keyboard.
      const caret = this.typing !== null && this.penPoint ? Math.max(0, this.penPoint.y - CARET_LOW) * (PH / PAGE_H) : 0;
      const look = new Vector3(x, 0.08, this.typing !== null ? PH * 0.26 + caret : 0.02);
      return { pos: look.clone().add(dir.multiplyScalar(dist)), look };
    }
    if (this.typing !== null) {
      // Writing: in on that page, with a little of its neighbour.
      const x = this.typing % 2 ? PW * 0.42 : -PW * 0.42;
      const dist = Math.max((PH + 0.14) / 2 / t, (PW * 1.7) / 2 / t / aspect) + 0.12;
      const dir = new Vector3(0, 0.95, 0.31).normalize();
      const look = new Vector3(x, 0.06, 0.03);
      return { pos: look.clone().add(dir.multiplyScalar(dist)), look };
    }
    // The whole desk scene: book, pencil and compass.
    const wide = this.interactive ? 3.3 : 2.75;
    const tall = this.interactive ? 1.72 : 1.75;
    const dist = Math.max(tall / 2 / t, wide / 2 / t / aspect) + 0.4;
    const dir = new Vector3(0, 0.9, 0.44).normalize();
    const look = new Vector3(0, 0, 0.06);
    return { pos: look.clone().add(dir.multiplyScalar(dist)), look };
  }

  // ── Input ──────────────────────────────────────────────────────────────────

  /** What is under a point of the screen: the first of the journal's things (or, with `pagesOnly`, of its pages) a ray from the eye meets. */
  private pick(clientX: number, clientY: number, pagesOnly = false): Hit | null {
    const r = this.canvasEl.getBoundingClientRect();
    this.pointer.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObjects(pagesOnly ? this.pageParts : this.parts, false).find((h) => h.object.visible && (h.object.parent?.visible ?? true));
    if (!hit) return null;
    return { part: hit.object.userData.part as string, point: this.book.worldToLocal(hit.point.clone()), uv: hit.uv ?? null };
  }

  /** The pencil is on the page (at the caret, on a line, or just lifted from one), not lying beside the book. */
  private get inHand(): boolean {
    return !!this.stroke || !!this.poised || (this.typing !== null && !!this.penPoint);
  }

  /** What a press lands on. A pencil held over the page is not in the way of the page: the press is for the paper under it. */
  private pickPress(clientX: number, clientY: number): Hit | null {
    const hit = this.pick(clientX, clientY);
    return hit?.part === 'pencil' && this.inHand ? this.pick(clientX, clientY, true) : hit;
  }

  /** Which page is under a point on the book (by side of the spine). */
  private pageAt(x: number): number {
    return 2 * this.spreadIdx + (x >= 0 ? 1 : 0);
  }

  /**
   * A hit on a page, in that page's pixels. From the paper's own texture
   * coordinates where there are any, so the curve of the page into the gutter
   * is in it: a line is drawn exactly under the pointer.
   */
  private pagePoint(hit: Hit): { x: number; y: number } {
    if (hit.uv) return { x: hit.uv.x * PAGE_W, y: (1 - hit.uv.y) * PAGE_H };
    const right = hit.point.x >= 0;
    return { x: ((right ? hit.point.x : hit.point.x + PW) / PW) * PAGE_W, y: ((hit.point.z + PH / 2) / PH) * PAGE_H };
  }

  /**
   * What a hit is for when it is on the visitor's own page and that page may
   * be written on (pages.ts, `zoneAt`): to draw, or to turn the page from its
   * edge. Null anywhere else: every other page is only read.
   */
  private own(hit: Hit | null): { index: number; page: Extract<Page, { kind: 'yours' }>; zone: Zone; x: number; y: number } | null {
    if (hit?.part !== 'page') return null;
    const index = this.pageAt(hit.point.x);
    const page = this.pages[index];
    // (The visitor's page is a right-hand page: its zones are laid out from the spine.)
    if (!canWrite(page) || index % 2 === 0) return null;
    const p = this.pagePoint(hit);
    return { index, page, zone: zoneAt(page, p.x, p.y, { single: this.portrait, typing: this.typing !== null }), ...p };
  }

  /** A note is being made on the visitor's page (typed, drawn or both). */
  private get noteOpen(): boolean {
    return !!this.stroke || this.pages.some((p) => p.kind === 'yours' && !!p.draft);
  }

  /** On-screen width of a page, for dragging. */
  private pagePx(): number {
    const r = this.canvasEl.getBoundingClientRect();
    const a = new Vector3(0, 0.1, 0).applyMatrix4(this.book.matrixWorld).project(this.camera);
    const b = new Vector3(PW, 0.1, 0).applyMatrix4(this.book.matrixWorld).project(this.camera);
    return Math.max(80, (Math.abs(b.x - a.x) / 2) * r.width);
  }

  /**
   * A point of an open page (page pixels) on the paper itself, in the book's
   * space: out of the gutter along the page's own curve, as `Leaf.shape` lays a
   * page at rest. The inverse of `pagePoint`.
   */
  private surface(index: number, x: number, y: number): Vector3 {
    const right = index % 2 === 1;
    const rest = right ? this.restR : this.restL;
    const s = Math.max(0, Math.min(1, right ? x / PAGE_W : 1 - x / PAGE_W)) * PW;
    const ds = PW / NS;
    let px = 0;
    let py = SPINE_Y;
    for (let i = 0; i < NS && i * ds < s; i++) {
      const step = Math.min(ds, s - i * ds);
      const phi = rest.alpha * Math.exp(-((i + 0.5) * ds) / GUTTER);
      px += Math.cos(phi) * step;
      py += Math.sin(phi) * step;
    }
    return new Vector3(right ? px : -px, py, -PH / 2 + (y / PAGE_H) * PH);
  }

  private toScreen(world: Vector3): { x: number; y: number } {
    const p = world.project(this.camera);
    const r = this.canvasEl.getBoundingClientRect();
    return { x: r.left + ((p.x + 1) / 2) * r.width, y: r.top + ((1 - p.y) / 2) * r.height };
  }

  /** Where a point of an open page (page pixels) is on the screen, in client pixels. The inverse of a tap. */
  clientPoint(index: number, x: number, y: number): { x: number; y: number } {
    this.book.updateWorldMatrix(true, false);
    return this.toScreen(this.surface(index, x, y).applyMatrix4(this.book.matrixWorld));
  }

  /** Where the pencil is on the screen (client pixels): its tip, the end of its eraser, and how thick it looks there. For the browser tests. */
  pencilOnScreen(): { tip: { x: number; y: number }; end: { x: number; y: number }; width: number; inHand: boolean } {
    this.pencil.updateWorldMatrix(true, false);
    const tip = this.toScreen(this.pencil.localToWorld(new Vector3(0, 0, 0)));
    const far = this.pencil.localToWorld(new Vector3(PENCIL_LEN, 0, 0));
    // Its thickness as seen: its radius, set off sideways to the eye.
    const side = this.toScreen(far.clone().addScaledVector(new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0), PENCIL_R));
    const end = this.toScreen(far);
    return { tip, end, width: 2 * Math.hypot(side.x - end.x, side.y - end.y), inHand: this.inHand };
  }

  // ── Drawing on the visitor's page ───────────────────────────────────────────

  /** The visitor's page under a point of the screen, if it is lying open: the point on its paper, in page pixels and in the book's space. */
  private pickYours(clientX: number, clientY: number): { index: number; x: number; y: number; point: Vector3 } | null {
    const index = this.pages.findIndex((p) => p.kind === 'yours');
    if (index < 0 || Math.floor(index / 2) !== this.spreadIdx || this.turn) return null;
    const mesh = index % 2 ? this.rightStatic.front : this.leftStatic.back;
    const r = this.canvasEl.getBoundingClientRect();
    this.pointer.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObject(mesh, false)[0];
    if (!hit?.uv) return null;
    const x = Math.max(0, Math.min(PAGE_W, hit.uv.x * PAGE_W));
    const y = Math.max(0, Math.min(PAGE_H, (1 - hit.uv.y) * PAGE_H));
    return { index, x, y, point: this.book.worldToLocal(hit.point.clone()) };
  }

  /** The pencil comes down at a point of the screen. False if there is nothing there to draw on, or nothing more may be drawn. */
  private beginStroke(clientX: number, clientY: number): boolean {
    const h = this.handlers;
    if (!h?.inkStart || !h.ink || this.queued || this.stroke) return false;
    if (this.turn) {
      // A corner that was lifting to show that pages turn is laid flat at once; a real turn is let finish.
      if (this.turn.dragging || this.turn.target >= 1) return false;
      this.turn.p = this.turn.target = 0;
      this.endTurn(false);
      if (this.turn) return false;
    }
    if (!this.pickYours(clientX, clientY) || !h.inkStart()) return false;
    // `inkStart` may have changed the page (a blank page is now a note being made), so look again.
    const at = this.pickYours(clientX, clientY);
    const page = at ? this.pages[at.index] : undefined;
    const t = at ? this.texCache.get(at.index) : undefined;
    if (!at || !t || page?.kind !== 'yours' || !page.draft) return false;
    this.keepBase(t);
    this.stroke = { page: at.index, pts: [at.x, at.y], tip: at.point, index: page.draft.ink?.length ?? 0, dirty: true, at: performance.now() };
    this.poised = null;
    this.wake();
    return true;
  }

  /**
   * The pencil moves on, to a point of the screen. `hold`: the line may yet turn out to be a swipe to
   * turn the page (pages.ts, `isFlick`), so off the paper it waits at the edge instead of being kept.
   */
  private strokeTo(clientX: number, clientY: number, hold = false) {
    const s = this.stroke;
    if (!s) {
      // It ran off the paper and has come back: a new line starts where it lands.
      this.beginStroke(clientX, clientY);
      return;
    }
    const at = this.pickYours(clientX, clientY);
    if (!at || at.index !== s.page) {
      // Off the paper: the line ends at its edge. (While it may yet be a swipe, it waits there to see.)
      if (hold) s.away = true;
      else this.endStroke();
      return;
    }
    if (s.away) {
      // Back on the paper: the line ended where it left it, and a new one starts here.
      this.endStroke();
      this.beginStroke(clientX, clientY);
      return;
    }
    const n = s.pts.length;
    if (Math.hypot(at.x - s.pts[n - 2], at.y - s.pts[n - 1]) < 0.75) return;
    s.pts.push(at.x, at.y);
    s.tip = at.point;
    s.dirty = true;
    if (s.pts.length >= STROKE_MAX * 2) {
      this.endStroke();
      this.beginStroke(clientX, clientY);
    }
    this.wake();
  }

  /** The pencil lifts: the line is handed over to be kept (or, with `keep` false, forgotten). */
  private endStroke(keep = true) {
    const s = this.stroke;
    if (!s) return;
    this.stroke = null;
    // It waits just off the paper where it stopped: the next line usually starts close by.
    this.poised = keep ? { pos: s.tip.clone(), until: performance.now() + POISED_MS } : null;
    // The first line of a note: the corner of the page will lift once, to show where it still turns (see `frame`).
    if (keep && s.index === 0) this.nudge = true;
    this.handlers?.ink?.(keep ? s.pts : []);
    this.wake();
  }

  /** A finger, on "Your page" with nothing being typed, so soon after it came down that this may still be a swipe to turn the page. */
  private mayFlick(p: Press, e: PointerEvent): boolean {
    return e.pointerType === 'touch' && this.typing === null && e.timeStamp - p.stamp <= FLICK.ms;
  }

  /** A press that drew, lifting: was it a swipe to turn the page after all? */
  private flicked(p: Press, e: PointerEvent): boolean {
    return this.mayFlick(p, e) && isFlick({ dx: e.clientX - p.x, dy: e.clientY - p.y, travel: p.travel, ms: e.timeStamp - p.stamp, page: p.px });
  }

  private listen() {
    const h = this.handlers!;
    const el = this.canvasEl;
    let press: Press | null = null;

    const down = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      // One pointer at a time: a second finger must not take a line, or a page, from the first.
      if (press?.drag) return;
      const hit = this.pickPress(e.clientX, e.clientY);
      const own = this.own(hit);
      press = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        t: performance.now(),
        stamp: e.timeStamp,
        part: hit?.part ?? null,
        px: this.pagePx(),
        side: hit ? Math.sign(hit.point.x) || 1 : e.clientX < el.getBoundingClientRect().left + el.clientWidth / 2 ? -1 : 1,
        drag: null,
        own: own?.zone ?? null,
        travel: 0,
        lastX: e.clientX,
        lastY: e.clientY,
        spent: false,
      };
      el.setPointerCapture?.(e.pointerId);
      // A peek in progress becomes the real turn if this press drags it.
      if (this.turn && !this.turn.dragging && this.turn.target === PEEK) this.turn.target = 0;
      // Paper lies still under a pencil: the book stops leaning towards the pointer.
      if (press.own === 'draw') this.tiltTarget.copy(this.tilt);
    };
    const move = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.id) {
        if (e.pointerType === 'mouse' && !press?.drag) this.hover(e);
        return;
      }
      const dx = e.clientX - press.x;
      const dy = e.clientY - press.y;
      press.travel += Math.hypot(e.clientX - press.lastX, e.clientY - press.lastY);
      press.lastX = e.clientX;
      press.lastY = e.clientY;
      if (press.drag === 'draw') {
        // Every place the pointer has been since the last frame, not only the latest: a quick curve stays a curve.
        const all = e.getCoalescedEvents?.() ?? [];
        const hold = this.mayFlick(press, e);
        for (const step of all.length ? all : [e]) this.strokeTo(step.clientX, step.clientY, hold);
        return;
      }
      if (!press.drag) {
        if (press.spent) return;
        if (press.own === 'draw') {
          // On their own page a drag draws, from where the pointer came down. (A few pixels of slack: a tap wobbles.)
          if (Math.hypot(dx, dy) < (e.pointerType === 'mouse' ? 3 : 6)) return;
          if (this.beginStroke(press.x, press.y)) {
            press.drag = 'draw';
            this.strokeTo(e.clientX, e.clientY, this.mayFlick(press, e));
          } else press.spent = true;
          return;
        }
        if (this.typing !== null) return;
        if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy)) return;
        const dir: 1 | -1 = dx < 0 ? 1 : -1;
        // Single-page view: a swipe towards the other page of the spread just moves the view.
        const pans = this.portrait && ((dir > 0 && this.focus === 'left') || (dir < 0 && this.focus === 'right'));
        if (pans) press.drag = 'pan';
        else {
          if (this.turn && this.turn.dir === dir && !this.turn.dragging) {
            this.turn.dragging = true;
          } else if (!this.turn) {
            const corner = (press.y - el.getBoundingClientRect().top) / el.clientHeight > 0.5 ? 1 : -1;
            if (!this.beginTurn(dir, 0, this.turnSeconds(), true, corner)) return;
          } else return;
          press.drag = 'turn';
        }
      }
      if (press.drag === 'turn' && this.turn?.dragging) {
        const p = Math.max(0, Math.min(1, (this.turn.dir > 0 ? -dx : dx) / (press.px * 1.7)));
        this.turn.target = p;
        this.wake();
      }
    };
    const up = (e: PointerEvent, cancelled = false) => {
      if (!press || e.pointerId !== press.id) return;
      const p = press;
      press = null;
      const dx = e.clientX - p.x;
      const dt = Math.max(1, performance.now() - p.t);
      if (p.drag === 'draw') {
        // A quick, long, level swipe of a finger was to turn the page (`isFlick`): the line it began is
        // forgotten, and the page turns, as it would from anywhere else in the book.
        if (!cancelled && this.flicked(p, e)) {
          this.endStroke(false);
          if (dx < 0) this.next();
          else this.prev();
          return;
        }
        // What was drawn stays drawn, even if the browser took the pointer away. But a mark shorter than
        // a tap's wobble was a tap: it is forgotten, and the tap goes on below.
        const drawn = cancelled || p.travel >= 12;
        this.endStroke(drawn);
        if (drawn) return;
      }
      if (p.drag === 'turn' && this.turn?.dragging) {
        const fast = Math.abs(dx) / dt > 0.5;
        this.turn.dragging = false;
        this.turn.target = !cancelled && (this.turn.target > 0.32 || fast) ? 1 : 0;
        this.wake();
        return;
      }
      if (p.drag === 'pan') {
        if (!cancelled && Math.abs(dx) > 30) {
          if (dx < 0) this.next();
          else this.prev();
        }
        return;
      }
      if (cancelled || p.spent || Math.hypot(dx, e.clientY - p.y) > 12) return;
      // A tap.
      const hit = this.pickPress(e.clientX, e.clientY);
      const own = this.own(hit);
      if (own) {
        // Their own page: its edges turn it, and anywhere else on it is where they want to write.
        if (own.zone === 'next') this.next();
        else if (own.zone === 'prev') this.prev();
        else h.tap?.(own.x, own.y, e.timeStamp - p.stamp);
        return;
      }
      if (hit?.part === 'pencil') {
        h.write();
        return;
      }
      // Anywhere else, while they type, the keyboard is put away: what is written stays, and nothing turns.
      const typing = this.typing !== null;
      if (typing) h.away?.();
      if (!hit) return;
      if (hit.part === 'compass') {
        this.needleVel += (Math.random() > 0.5 ? 1 : -1) * (18 + Math.random() * 10);
        this.wake();
        return;
      }
      if (hit.part === 'page' && !typing) {
        if (this.portrait) {
          // Tap the right part of the page to go on, the left to go back.
          const r = el.getBoundingClientRect();
          if (e.clientX - r.left > r.width * 0.35) this.next();
          else this.prev();
        } else if (hit.point.x >= 0) this.next();
        else this.prev();
      }
    };
    const onUp = (e: PointerEvent) => up(e);
    const onCancel = (e: PointerEvent) => up(e, true);
    const leave = () => {
      if (!this.noteOpen) this.tiltTarget.set(0, 0);
      this.setHoverPencil(false);
      if (this.turn && !this.turn.dragging && this.turn.target === PEEK) this.turn.target = 0;
    };
    const noMenu = (e: Event) => e.preventDefault();
    // A finger that comes down where it would draw must draw: the stage lets an up-and-down swipe scroll
    // the window (touch-action: pan-y), which would take the line away half drawn.
    const touchStart = (e: TouchEvent) => {
      const t = e.changedTouches[0];
      if (!t || !e.cancelable) return;
      if (this.own(this.pickPress(t.clientX, t.clientY))?.zone === 'draw') e.preventDefault();
    };
    const touchMove = (e: TouchEvent) => {
      if (this.stroke && e.cancelable) e.preventDefault();
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);
    el.addEventListener('pointerleave', leave);
    el.addEventListener('contextmenu', noMenu);
    el.addEventListener('touchstart', touchStart, { passive: false });
    el.addEventListener('touchmove', touchMove, { passive: false });
    this.cleanup.push(() => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
      el.removeEventListener('pointerleave', leave);
      el.removeEventListener('contextmenu', noMenu);
      el.removeEventListener('touchstart', touchStart);
      el.removeEventListener('touchmove', touchMove);
    });
  }

  private setHoverPencil(on: boolean) {
    if (this.hoverPencil === on) return;
    this.hoverPencil = on;
    this.wake();
  }

  /** Mouse hover: lean, lift the pencil, and peek at the corner of the page that would turn. */
  private hover(e: PointerEvent) {
    const el = this.canvasEl;
    const r = el.getBoundingClientRect();
    // (Not while a note is being made: a drawing wants a steady page.)
    if (!this.noteOpen) this.tiltTarget.set(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1);
    const hit = this.pickPress(e.clientX, e.clientY);
    const part = hit?.part;
    this.setHoverPencil(part === 'pencil');
    let cursor = '';
    if (part === 'pencil' || part === 'compass') cursor = 'pointer';
    else if (part === 'page' && hit) {
      const own = this.own(hit);
      // Their own page is written and drawn on (a cross to draw with), but for the edge that turns it.
      cursor = own?.zone === 'draw' ? 'crosshair' : 'grab';
      // Near the outer edge of the right page (or left), the page corner lifts a little. On the
      // visitor's own page that is the strip it is turned by, and nowhere else.
      const outer = (own ? own.zone === 'next' : Math.abs(hit.point.x) > PW * 0.72) && !this.portrait;
      const dir: 1 | -1 = hit.point.x >= 0 ? 1 : -1;
      if (outer && this.typing === null) {
        if (!this.turn && this.beginTurn(dir, PEEK, 0.5, false, hit.point.z > 0 ? 1 : -1)) this.turn!.target = PEEK;
        else if (this.turn && this.turn.dir === dir && this.turn.target === 0) this.turn.target = PEEK;
      } else if (this.turn && this.turn.target === PEEK) this.turn.target = 0;
    } else if (this.turn && this.turn.target === PEEK) this.turn.target = 0;
    el.style.cursor = cursor;
    this.wake();
  }

  // ── Loop ───────────────────────────────────────────────────────────────────

  private start() {
    const io = new IntersectionObserver(([e]) => {
      this.visible = e.isIntersecting;
      this.wake();
    });
    io.observe(this.canvasEl);
    const vis = () => this.wake();
    document.addEventListener('visibilitychange', vis);
    this.cleanup.push(() => {
      io.disconnect();
      document.removeEventListener('visibilitychange', vis);
    });
    this.wake();
  }

  wake() {
    if (!this.raf && !this.disposed) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  private frame(now: number) {
    this.raf = 0;
    if (this.disposed || !this.visible || document.hidden) return;
    const dt = Math.min(0.1, this.last ? (now - this.last) / 1000 : 0.016);
    this.last = now;
    const t = now / 1000;
    let busy = false;

    // Turning.
    const turn = this.turn;
    if (turn) {
      busy = true;
      if (turn.dragging) {
        turn.p += (turn.target - turn.p) * Math.min(1, dt * 18);
      } else {
        const step = dt / turn.speed;
        if (Math.abs(turn.target - turn.p) <= step) turn.p = turn.target;
        else turn.p += Math.sign(turn.target - turn.p) * step;
      }
      this.applyTurn();
      if (!turn.dragging && turn.p === turn.target && (turn.target === 0 || turn.target === 1)) this.endTurn(turn.target === 1);
    }

    // A line being drawn: the page as it was, with the line so far on it. Once a frame, however many
    // places the pointer has been since the last.
    const s = this.stroke;
    if (s?.dirty) {
      s.dirty = false;
      const tex = this.texCache.get(s.page);
      if (tex && this.inkBase) {
        drawLiveStroke(tex.ctx, this.inkBase.canvas, s.pts, s.index);
        tex.tex.needsUpdate = true;
      }
    }

    // Pencil: at rest, lifted on hover, or on the page (at the caret, or on the line being drawn).
    if (this.updatePencil(dt, now)) busy = true;

    // Compass needle settles towards north, with a little life.
    const north = Math.sin(t * 0.7) * 0.05;
    this.needleVel += (-(this.needleAngle - north) * 30 - this.needleVel * 2.2) * dt;
    this.needleAngle += this.needleVel * dt;
    this.needle.rotation.y = this.needleAngle;
    if (Math.abs(this.needleVel) > 0.01) busy = true;

    // Previews turn pages on their own; a page corner peeks now and then on an idle page.
    if (!this.interactive && !this.reduced) {
      this.autoTimer += dt;
      if (!this.turn && this.autoTimer > 2.6) {
        this.autoTimer = 0;
        if (this.spreadIdx >= this.spreads - 1) this.goTo(0);
        else this.next();
      }
      busy = true;
    } else if (this.interactive && !this.reduced && !this.peekTimer && (!this.turnedOnce || this.nudge)) {
      // Until the first turn, the next page's corner lifts now and then: it's a book, it turns. And
      // once more, soon after the first line is drawn on a note: a drag has just drawn instead of
      // turning the page, and that corner is where the page is still taken hold of.
      const nudge = this.nudge;
      this.peekTimer = setTimeout(
        () => {
          this.peekTimer = undefined;
          if (nudge) this.nudge = false;
          // (Never under a pencil, and but for that once not while a note is being made: the page lies still to be drawn on.)
          if (((this.turnedOnce || this.noteOpen) && !nudge) || this.turn || this.typing !== null || this.stroke || this.poised || this.disposed || this.spreads < 2) return;
          if (this.beginTurn(1, PEEK * 1.6, 0.55, false, 1)) {
            const tt = this.turn!;
            setTimeout(() => {
              if (this.turn === tt && !tt.dragging && tt.target !== 1) tt.target = 0;
              this.wake();
            }, 700);
          }
          this.wake();
        },
        nudge ? 1600 : 5000,
      );
    }

    // Camera eases to its framing; a gentle lean towards the pointer.
    const goal = this.cameraGoal();
    if (!this.camReady) {
      this.camPos.copy(goal.pos);
      this.camLook.copy(goal.look);
      this.camReady = true;
    }
    // (The view holds still while a line is being drawn: the paper must not slide under the pencil.)
    const ease = this.stroke ? 0 : Math.min(1, dt * (this.reduced ? 20 : 3.2));
    this.camPos.lerp(goal.pos, ease);
    this.camLook.lerp(goal.look, ease);
    if (!this.stroke && this.camPos.distanceTo(goal.pos) > 0.002) busy = true;
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    this.tilt.lerp(this.tiltTarget, Math.min(1, dt * 4));
    const sway = this.reduced || this.interactive ? 0 : Math.sin(t * 0.45) * 0.07;
    this.rig.rotation.y = sway + this.tilt.x * 0.05;
    this.rig.rotation.x = this.tilt.y * 0.025;
    if (this.tilt.distanceTo(this.tiltTarget) > 0.001) busy = true;

    this.renderer.render(this.scene, this.camera);
    if (busy) this.wake();
  }

  /** The pencil's turn when it is held with its tip at `tip` (in the rig's space, as the pencil is): see HOLD. */
  private held(tip: Vector3): Quaternion {
    const toRig = new Matrix4().copy(this.rig.matrixWorld).invert();
    const eye = this.camera.position.clone().applyMatrix4(toRig).sub(tip).normalize();
    const right = new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const up = new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
    const across = right.multiplyScalar(Math.cos(HOLD.heading)).addScaledVector(up, Math.sin(HOLD.heading)).transformDirection(toRig);
    // Square to the line of sight, so the lean is all seen and none of it is towards or away from the eye.
    across.addScaledVector(eye, -across.dot(eye)).normalize();
    const along = eye.multiplyScalar(Math.cos(HOLD.lean)).addScaledVector(across, Math.sin(HOLD.lean)).normalize();
    return new Quaternion().setFromUnitVectors(X_AXIS, along);
  }

  /** Moves the pencil towards where it belongs. True while it still has somewhere to go (or is waiting to). */
  private updatePencil(dt: number, now: number): boolean {
    const g = this.pencil;
    let pos = this.pencilRest.pos.clone();
    let quat = this.pencilRest.quat.clone();
    let k = Math.min(1, dt * 9);
    if (this.poised && now > this.poised.until) this.poised = null;
    let inHand = true;
    if (this.stroke) {
      // Drawing: the tip is the end of the line, wherever the pointer takes it. It flies to the
      // paper in a moment, then stays on the line exactly (easing would leave it trailing behind).
      pos = this.stroke.tip.clone().applyMatrix4(this.book.matrix);
      pos.y += 0.005;
      const flown = (now - this.stroke.at) / 110;
      k = this.reduced || flown >= 1 ? 1 : Math.max(k, 0.45);
    } else if (this.poised) {
      // Between strokes: just off the paper, where the last one ended.
      pos = this.poised.pos.clone().applyMatrix4(this.book.matrix);
      pos.y += 0.035;
      k = Math.min(1, dt * 14);
    } else if (this.typing !== null && this.penPoint && !this.turn && !this.queued) {
      // Tip on the caret, on the paper itself, while the visitor types.
      const local = this.surface(this.typing, this.penPoint.x, this.penPoint.y);
      local.y += 0.009;
      pos = local.applyMatrix4(this.book.matrix);
    } else {
      inHand = false;
      if (this.hoverPencil) {
        pos.y += 0.06;
        quat.multiply(new Quaternion().setFromEuler(new Euler(0, 0, 0.08)));
      }
    }
    if (inHand) quat = this.held(pos);
    // Lying on the desk it throws its whole shadow. In the hand only its point does: the long shadow of
    // a pencil held up over the page would fall across the words beside it.
    for (const m of this.pencilShaft) m.castShadow = !inHand;
    g.position.lerp(pos, k);
    g.quaternion.slerp(quat, k);
    this.pencilLift = g.position.distanceTo(pos);
    return this.pencilLift > 0.001 || !!this.poised;
  }

  setTheme(dark: boolean) {
    this.renderer.toneMappingExposure = dark ? 0.86 : 1.0;
    this.hemi.intensity = dark ? 0.6 : 0.9;
    this.wake();
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.peekTimer);
    this.cleanup.forEach((f) => f());
    for (const t of this.texCache.values()) t.tex.dispose();
    this.scene.traverse((o) => {
      const m = o as Mesh;
      if (m.isMesh) {
        m.geometry.dispose();
        for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
          (mat as MeshStandardMaterial).map?.dispose();
          mat.dispose();
        }
      }
    });
    this.renderer.dispose();
  }
}
