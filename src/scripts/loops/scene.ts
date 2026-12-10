/**
 * The loop station as a 3D object: a charcoal looper with four lit track pads,
 * a little screen and a few buttons, sitting on a coral two-octave keyboard.
 * Built from primitives and canvas textures (no models, no image files).
 *
 * Loaded lazily by ui.ts, which owns the audio. The scene runs its own
 * animation loop, reads the state through `view()` each frame, and reports
 * taps through `handlers`. `interactive: false` makes a still-life preview
 * (the Fun carousel): no input, a slow turn, a fake loop going round.
 */
import {
  ACESFilmicToneMapping,
  BoxGeometry,
  CanvasTexture,
  CylinderGeometry,
  DirectionalLight,
  ExtrudeGeometry,
  Group,
  HemisphereLight,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Raycaster,
  Scene,
  Shape,
  SRGBColorSpace,
  TorusGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

export type SlotLook = 'empty' | 'waiting' | 'recording' | 'processing' | 'loop';

export interface LoopView {
  slots: { state: SlotLook; muted: boolean; progress: number; level: number }[];
  playing: boolean;
  bpm: number;
  beatLabel: string;
  /** Beat in the 2-bar loop (0–7), or -1 when stopped. */
  beatStep: number;
  /** Count-in number while a loop waits for its bar, else 0. */
  count: number;
  headphones: boolean;
  canSave: boolean;
  message: string;
}

export interface LoopHandlers {
  pad(i: number): void;
  clear(i: number): void;
  play(): void;
  beat(): void;
  phones(): void;
  save(): void;
  noteOn(midi: number): void;
  noteOff(midi: number): void;
}

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const TRACK = [0xe8573f, 0xe39b2d, 0x2a9d8f, 0x7d68d8];
const TRACK_CSS = ['#e8573f', '#e39b2d', '#2a9d8f', '#7d68d8'];
const REC = 0xff3b2b;
const LONG_PRESS_MS = 550;

// Looper (scene units).
const LW = 5.8;
const LD = 2.3;
const LH = 0.3;
const TX = [-2.3, -1.32, -0.34, 0.64];
const PAD_Z = 0.22;
const PAD_R = 0.29;
const DOTS = 24;
const DOT_R = 0.4;
const CLEAR_Z = -0.66;
const METER_Z = -0.33;
const RX = 1.98; // right panel centre
const LCD = { x: RX, z: -0.52, w: 1.5, h: 0.74 };
const SMALL = [
  { id: 'beat', x: RX - 0.5, label: 'BEAT' },
  { id: 'phones', x: RX, label: 'PHONES' },
  { id: 'save', x: RX + 0.5, label: 'SAVE' },
] as const;
const SMALL_Z = 0.16;
const PLAY = { x: RX, z: 0.72, w: 1.3, d: 0.36 };

// Keyboard: C3 to C5.
const LOW = 48;
const HIGH = 72;
const KW = LW;
const KD = 1.95;
const KH = 0.26;
const WHITE_AREA = 5.3;

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')!];
}

function texture(c: HTMLCanvasElement): CanvasTexture {
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.minFilter = LinearFilter;
  t.anisotropy = 4;
  return t;
}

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

/** A rounded slab lying flat: w along x, d along z, h tall, top at y = h. */
function slab(w: number, d: number, h: number, r: number, mat: MeshStandardMaterial): Mesh {
  const geo = new ExtrudeGeometry(roundedRect(w, d, r), {
    depth: h - 0.04,
    bevelEnabled: true,
    bevelThickness: 0.02,
    bevelSize: 0.02,
    bevelSegments: 3,
    curveSegments: 8,
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, 0.02, 0);
  return new Mesh(geo, mat);
}

const isBlack = (m: number) => [1, 3, 6, 8, 10].includes(m % 12);

/** The labels printed on the looper's top plate. Canvas top = back of the plate. */
function drawLooperPlate(): HTMLCanvasElement {
  const S = 320; // px per unit
  const [c, g] = canvas(Math.round(LW * S), Math.round(LD * S));
  g.fillStyle = '#2b2522';
  g.fillRect(0, 0, c.width, c.height);
  for (let i = 0; i < 2500; i++) {
    g.fillStyle = `rgba(255,240,220,${Math.random() * 0.025})`;
    g.fillRect(Math.random() * c.width, Math.random() * c.height, 2, 2);
  }
  const px = (x: number) => (x + LW / 2) * S;
  const pz = (z: number) => (z + LD / 2) * S;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const text = (t: string, x: number, z: number, size: number, color = '#cbb9a6', weight = 700, spacing = 6) => {
    g.save();
    g.font = `${weight} ${size}px ${FONT}`;
    g.fillStyle = color;
    g.letterSpacing = `${spacing}px`;
    g.fillText(t, px(x), pz(z));
    g.restore();
  };
  // Brand, top left.
  g.save();
  g.textAlign = 'left';
  g.font = `800 46px ${FONT}`;
  g.fillStyle = '#f08a6c';
  g.letterSpacing = '8px';
  g.fillText('LOOP STATION', px(-LW / 2 + 0.22), pz(-LD / 2 + 0.2));
  g.restore();
  TX.forEach((x, i) => {
    // Track number in its colour, in front of the pad.
    text(String(i + 1), x, PAD_Z + DOT_R + 0.22, 64, TRACK_CSS[i], 800, 0);
    // A thin divider between tracks.
    if (i > 0) {
      g.fillStyle = 'rgba(255,240,220,0.07)';
      g.fillRect(px(x - 0.49) - 1, pz(-0.95), 2, pz(0.98) - pz(-0.95));
    }
  });
  g.fillStyle = 'rgba(255,240,220,0.09)';
  g.fillRect(px(RX - 0.86) - 1, pz(-1.0), 2, pz(1.02) - pz(-1.0));
  for (const b of SMALL) text(b.label, b.x, SMALL_Z + 0.24, 24);
  text('PLAY / STOP', PLAY.x, PLAY.z + PLAY.d / 2 + 0.14, 24);
  return c;
}

/** The keyboard's back strip. */
function drawKeysPlate(w: number, d: number): HTMLCanvasElement {
  const S = 320;
  const [c, g] = canvas(Math.round(w * S), Math.round(d * S));
  g.fillStyle = '#d9563e';
  g.fillRect(0, 0, c.width, c.height);
  g.textBaseline = 'middle';
  g.font = `800 40px ${FONT}`;
  g.fillStyle = 'rgba(255,240,225,0.85)';
  g.letterSpacing = '8px';
  g.fillText('KEYS', 0.22 * S, c.height / 2);
  g.textAlign = 'right';
  g.font = `600 26px ${FONT}`;
  g.fillStyle = 'rgba(255,240,225,0.6)';
  g.letterSpacing = '4px';
  g.fillText('PLAYS INTO THE LOOP YOU’RE RECORDING', c.width - 0.22 * S, c.height / 2);
  return c;
}

function drawShadow(): HTMLCanvasElement {
  const [c, g] = canvas(256, 256);
  const r = g.createRadialGradient(128, 128, 8, 128, 128, 128);
  r.addColorStop(0, 'rgba(40,20,10,0.28)');
  r.addColorStop(0.55, 'rgba(40,20,10,0.1)');
  r.addColorStop(1, 'rgba(40,20,10,0)');
  g.fillStyle = r;
  g.fillRect(0, 0, 256, 256);
  return c;
}

interface Track {
  pad: Mesh;
  ringMat: MeshStandardMaterial;
  dots: Mesh[];
  lit: number;
  litMat: MeshStandardMaterial | null;
  meter: Mesh[];
  clear: Mesh;
}

export class LoopScene {
  readonly renderer: WebGLRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(30, 1, 0.1, 100);
  private rig = new Group();
  private parts: Object3D[] = [];
  private tracks: Track[] = [];
  private keys = new Map<number, Mesh>();
  private small = new Map<string, { mesh: Mesh; mat: MeshStandardMaterial }>();
  private playBtn: Mesh;
  private playMat: MeshStandardMaterial;
  private dotOn: MeshStandardMaterial[];
  private dotRec: MeshStandardMaterial;
  private dotOff: MeshStandardMaterial;
  private meterOn: MeshStandardMaterial[];
  private lcdCanvas: HTMLCanvasElement;
  private lcdCtx: CanvasRenderingContext2D;
  private lcdTex: CanvasTexture;
  private lcdKey = '';
  private marquee = 0;
  private raycaster = new Raycaster();
  private pointer = new Vector2();
  private tilt = new Vector2();
  private tiltTarget = new Vector2();
  /** Mesh → how far it's pushed in (eased). */
  private pressed = new Map<Object3D, { base: number; depth: number; target: number }>();
  private raf = 0;
  private last = 0;
  private visible = true;
  private disposed = false;
  private reduced: boolean;
  private interactive: boolean;
  private lastView: LoopView | null = null;
  private canvasEl: HTMLCanvasElement;
  private cleanup: (() => void)[] = [];

  constructor(
    canvasEl: HTMLCanvasElement,
    private view: () => LoopView,
    private handlers: LoopHandlers | null,
    opts: { reducedMotion?: boolean; interactive?: boolean; pixelRatio?: number } = {},
  ) {
    this.canvasEl = canvasEl;
    this.reduced = !!opts.reducedMotion;
    this.interactive = opts.interactive ?? true;
    const renderer = (this.renderer = new WebGLRenderer({ canvas: canvasEl, antialias: true, alpha: true, powerPreference: 'low-power' }));
    renderer.setPixelRatio(opts.pixelRatio ?? Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.setClearColor(0x000000, 0);

    const pmrem = new PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.5;
    pmrem.dispose();
    const key = new DirectionalLight(0xfff0dd, 1.7);
    key.position.set(-3, 7, 4);
    this.scene.add(new HemisphereLight(0xfff4e6, 0x6a4a3c, 0.85), key);

    const charcoal = new MeshStandardMaterial({ color: 0x2b2522, roughness: 0.55 });
    const rubber = new MeshStandardMaterial({ color: 0x1d1917, roughness: 0.85 });
    const coral = new MeshStandardMaterial({ color: 0xd9563e, roughness: 0.4 });
    const ivory = new MeshStandardMaterial({ color: 0xf6eee3, roughness: 0.35 });
    const ebony = new MeshStandardMaterial({ color: 0x221c19, roughness: 0.4 });
    const metal = new MeshStandardMaterial({ color: 0xbfb6ab, roughness: 0.3, metalness: 0.9 });
    this.dotOff = new MeshStandardMaterial({ color: 0x3a322e, roughness: 0.6 });
    this.dotOn = TRACK.map((c) => new MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 1.6, roughness: 0.4, toneMapped: false }));
    this.dotRec = new MeshStandardMaterial({ color: REC, emissive: REC, emissiveIntensity: 1.8, roughness: 0.4, toneMapped: false });
    this.meterOn = TRACK.map((c) => new MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 1.2, roughness: 0.5, toneMapped: false }));

    // ── Looper ──
    const looper = new Group();
    const body = slab(LW, LD, LH, 0.16, charcoal);
    looper.add(this.tag(body, 'body'));
    const plate = new Mesh(new PlaneGeometry(LW - 0.06, LD - 0.06), new MeshStandardMaterial({ map: texture(drawLooperPlate()), roughness: 0.6 }));
    plate.rotation.x = -Math.PI / 2;
    plate.position.y = LH + 0.002;
    looper.add(plate);
    const top = LH;

    TX.forEach((x, i) => {
      // LED ring, the pad inside it, and the dots that count the loop round.
      const ringMat = new MeshStandardMaterial({ color: 0x1d1917, emissive: TRACK[i], emissiveIntensity: 0.25, roughness: 0.4, toneMapped: false });
      const ring = new Mesh(new TorusGeometry(PAD_R + 0.035, 0.022, 10, 48), ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(x, top + 0.02, PAD_Z);
      looper.add(ring);
      const pad = new Mesh(new CylinderGeometry(PAD_R, PAD_R + 0.01, 0.1, 40), rubber);
      pad.position.set(x, top + 0.05, PAD_Z);
      looper.add(this.tag(pad, `pad:${i}`));
      const cap = new Mesh(new CylinderGeometry(PAD_R * 0.55, PAD_R * 0.55, 0.004, 32), new MeshStandardMaterial({ color: 0x26211e, roughness: 0.5 }));
      cap.position.y = 0.052;
      pad.add(cap);
      const dots: Mesh[] = [];
      const dotGeo = new CylinderGeometry(0.022, 0.022, 0.02, 10);
      for (let k = 0; k < DOTS; k++) {
        const a = (k / DOTS) * Math.PI * 2;
        const d = new Mesh(dotGeo, this.dotOff);
        d.position.set(x + Math.sin(a) * DOT_R, top + 0.01, PAD_Z - Math.cos(a) * DOT_R);
        looper.add(d);
        dots.push(d);
      }
      const meter: Mesh[] = [];
      const segGeo = new BoxGeometry(0.07, 0.02, 0.05);
      for (let k = 0; k < 6; k++) {
        const m = new Mesh(segGeo, this.dotOff);
        m.position.set(x - 0.2 + k * 0.08, top + 0.01, METER_Z);
        looper.add(m);
        meter.push(m);
      }
      const clear = new Mesh(new CylinderGeometry(0.1, 0.105, 0.06, 24), rubber);
      clear.position.set(x, top + 0.03, CLEAR_Z);
      looper.add(this.tag(clear, `clear:${i}`));
      const cross = new Mesh(new BoxGeometry(0.11, 0.004, 0.018), new MeshBasicMaterial({ color: 0xcbb9a6 }));
      cross.position.y = 0.032;
      cross.rotation.y = Math.PI / 4;
      const cross2 = cross.clone();
      cross2.rotation.y = -Math.PI / 4;
      clear.add(cross, cross2);
      this.tracks.push({ pad, ringMat, dots, lit: 0, litMat: null, meter, clear });
    });

    // Screen.
    const bezel = slab(LCD.w + 0.12, LCD.h + 0.12, 0.06, 0.06, rubber);
    bezel.position.set(LCD.x, top - 0.02, LCD.z);
    looper.add(bezel);
    [this.lcdCanvas, this.lcdCtx] = canvas(600, 296);
    this.lcdTex = texture(this.lcdCanvas);
    const lcd = new Mesh(new PlaneGeometry(LCD.w, LCD.h), new MeshBasicMaterial({ map: this.lcdTex, toneMapped: false }));
    lcd.rotation.x = -Math.PI / 2;
    lcd.position.set(LCD.x, top + 0.045, LCD.z);
    looper.add(this.tag(lcd, 'body'));

    for (const b of SMALL) {
      const mat = new MeshStandardMaterial({ color: 0x3a322e, emissive: 0xffb04a, emissiveIntensity: 0, roughness: 0.5 });
      const mesh = new Mesh(new CylinderGeometry(0.12, 0.125, 0.07, 28), mat);
      mesh.position.set(b.x, top + 0.035, SMALL_Z);
      looper.add(this.tag(mesh, b.id));
      this.small.set(b.id, { mesh, mat });
    }
    this.playMat = new MeshStandardMaterial({ color: 0x3a322e, emissive: 0x3ccf6e, emissiveIntensity: 0.15, roughness: 0.45 });
    this.playBtn = slab(PLAY.w, PLAY.d, 0.09, 0.12, this.playMat);
    this.playBtn.position.set(PLAY.x, top - 0.02, PLAY.z);
    looper.add(this.tag(this.playBtn, 'play'));
    const playIcon = new Mesh(new CylinderGeometry(0.075, 0.075, 0.004, 3), new MeshBasicMaterial({ color: 0xf6eee3 }));
    playIcon.rotation.y = Math.PI / 2;
    playIcon.position.y = 0.096;
    this.playBtn.add(playIcon);

    // Rubber feet lift the looper a touch, and it leans towards you.
    for (const fx of [-LW / 2 + 0.3, LW / 2 - 0.3]) {
      for (const fz of [-LD / 2 + 0.25, LD / 2 - 0.25]) {
        const foot = new Mesh(new CylinderGeometry(0.08, 0.09, fz < 0 ? 0.34 : 0.1, 16), rubber);
        foot.position.set(fx, fz < 0 ? -0.17 : -0.05, fz);
        looper.add(foot);
      }
    }
    looper.rotation.x = 0.13;
    looper.position.set(0, KH + 0.1, -(LD / 2 + 0.12));
    this.rig.add(looper);

    // ── Keyboard ──
    const keyboard = new Group();
    keyboard.add(this.tag(slab(KW, KD, KH, 0.14, coral), 'body'));
    const stripD = KD - 1.42 - 0.12;
    const strip = new Mesh(new PlaneGeometry(KW - 0.3, stripD), new MeshStandardMaterial({ map: texture(drawKeysPlate(KW - 0.3, stripD)), roughness: 0.45 }));
    strip.rotation.x = -Math.PI / 2;
    strip.position.set(0, KH + 0.002, -KD / 2 + stripD / 2 + 0.06);
    keyboard.add(strip);
    const whites = [];
    for (let m = LOW; m <= HIGH; m++) if (!isBlack(m)) whites.push(m);
    const ww = WHITE_AREA / whites.length;
    const wl = 1.38;
    const keyZ = KD / 2 - wl / 2 - 0.05;
    const whiteGeo = new BoxGeometry(ww - 0.018, 0.14, wl);
    const blackGeo = new BoxGeometry(ww * 0.56, 0.16, wl * 0.6);
    const xOfWhite = new Map<number, number>();
    whites.forEach((m, k) => {
      const x = -WHITE_AREA / 2 + ww * (k + 0.5);
      xOfWhite.set(m, x);
      const key = new Mesh(whiteGeo, ivory);
      key.position.set(x, KH + 0.04, keyZ);
      keyboard.add(this.tag(key, `key:${m}`));
      this.keys.set(m, key);
    });
    for (let m = LOW; m <= HIGH; m++) {
      if (!isBlack(m)) continue;
      const x = (xOfWhite.get(m - 1)! + xOfWhite.get(m + 1)!) / 2;
      const key = new Mesh(blackGeo, ebony);
      key.position.set(x, KH + 0.12, keyZ - wl * 0.2);
      keyboard.add(this.tag(key, `key:${m}`));
      this.keys.set(m, key);
    }
    // A cheek block each end, and a metal rail behind the keys.
    for (const sx of [-1, 1]) {
      const cheek = new Mesh(new BoxGeometry((KW - WHITE_AREA) / 2 - 0.06, 0.12, wl + 0.02), charcoal);
      cheek.position.set(sx * (WHITE_AREA / 2 + (KW - WHITE_AREA) / 4), KH + 0.05, keyZ);
      keyboard.add(cheek);
    }
    const rail = new Mesh(new BoxGeometry(WHITE_AREA + 0.1, 0.04, 0.05), metal);
    rail.position.set(0, KH + 0.04, keyZ - wl / 2 - 0.03);
    keyboard.add(rail);
    keyboard.position.set(0, 0, KD / 2 + 0.05);
    this.rig.add(keyboard);

    const shadow = new Mesh(new PlaneGeometry(LW * 1.25, (LD + KD) * 1.3), new MeshBasicMaterial({ map: texture(drawShadow()), transparent: true, depthWrite: false, toneMapped: false }));
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.set(0, -0.01, 0);
    this.rig.add(shadow);

    this.rig.position.z = 0;
    this.scene.add(this.rig);
    this.resize();
    if (this.interactive && handlers) this.listen();
    this.start();
  }

  private tag(m: Mesh, part: string): Mesh {
    m.userData.part = part;
    this.parts.push(m);
    return m;
  }

  /** Match the canvas's CSS size and back off so the whole set fits. */
  resize() {
    const w = this.canvasEl.clientWidth || 1;
    const h = this.canvasEl.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    const aspect = w / h;
    this.camera.aspect = aspect;
    const t = Math.tan(((this.camera.fov / 2) * Math.PI) / 180);
    // Seen from above and in front, the set is about 6.3 wide and 3.6 tall on screen.
    // The front edge is nearer the camera than the middle, so leave some extra room.
    const dist = Math.max(4.6 / 2 / t, 6.6 / 2 / t / aspect) + 1.3;
    const dir = new Vector3(0, 0.8, 0.6).normalize();
    this.camera.position.copy(dir.multiplyScalar(dist)).add(new Vector3(0, 0, -0.1));
    this.camera.lookAt(0, 0.1, -0.1);
    this.camera.updateProjectionMatrix();
  }

  // ── Input ──────────────────────────────────────────────────────────────────

  private pick(clientX: number, clientY: number): string | null {
    const r = this.canvasEl.getBoundingClientRect();
    this.pointer.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObjects(this.parts, false)[0];
    return (hit?.object.userData.part as string) ?? null;
  }

  private meshFor(part: string): Mesh | undefined {
    const [kind, n] = part.split(':');
    if (kind === 'key') return this.keys.get(Number(n));
    if (kind === 'pad') return this.tracks[Number(n)]?.pad;
    if (kind === 'clear') return this.tracks[Number(n)]?.clear;
    if (kind === 'play') return this.playBtn;
    return this.small.get(kind)?.mesh;
  }

  /** Push a part in (or let it back up). Keys tip, buttons sink. */
  press(part: string, down: boolean) {
    const mesh = this.meshFor(part);
    if (!mesh) return;
    let p = this.pressed.get(mesh);
    if (!p) {
      p = { base: mesh.position.y, depth: 0, target: 0 };
      this.pressed.set(mesh, p);
    }
    p.target = down ? (part.startsWith('key:') ? 0.05 : 0.035) : 0;
    this.wake();
  }

  private listen() {
    const h = this.handlers!;
    const el = this.canvasEl;
    type Touch = { part: string; hold?: ReturnType<typeof setTimeout>; held?: boolean };
    const touches = new Map<number, Touch>();

    const down = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const part = this.pick(e.clientX, e.clientY);
      if (!part || part === 'body') return;
      e.preventDefault();
      el.setPointerCapture?.(e.pointerId);
      const t: Touch = { part };
      touches.set(e.pointerId, t);
      this.press(part, true);
      if (part.startsWith('key:')) h.noteOn(Number(part.slice(4)));
      else if (part.startsWith('pad:')) {
        const i = Number(part.slice(4));
        if (this.lastView?.slots[i]?.state === 'loop') {
          t.hold = setTimeout(() => {
            t.held = true;
            navigator.vibrate?.(12);
            h.clear(i);
          }, LONG_PRESS_MS);
        }
      }
    };
    const move = (e: PointerEvent) => {
      const t = touches.get(e.pointerId);
      if (!t) {
        if (e.pointerType === 'mouse') {
          const part = this.pick(e.clientX, e.clientY);
          el.style.cursor = part && part !== 'body' ? 'pointer' : '';
        }
        return;
      }
      // Slide across the keys.
      if (!t.part.startsWith('key:')) return;
      const part = this.pick(e.clientX, e.clientY);
      if (part && part.startsWith('key:') && part !== t.part) {
        this.press(t.part, false);
        h.noteOff(Number(t.part.slice(4)));
        t.part = part;
        this.press(part, true);
        h.noteOn(Number(part.slice(4)));
      }
    };
    const up = (e: PointerEvent, cancelled = false) => {
      const t = touches.get(e.pointerId);
      if (!t) return;
      touches.delete(e.pointerId);
      clearTimeout(t.hold);
      this.press(t.part, false);
      const [kind, n] = t.part.split(':');
      if (kind === 'key') {
        h.noteOff(Number(n));
        return;
      }
      if (cancelled || t.held) return;
      // A tap counts if it ends on the same part.
      if (this.pick(e.clientX, e.clientY) !== t.part) return;
      if (kind === 'pad') h.pad(Number(n));
      else if (kind === 'clear') h.clear(Number(n));
      else if (kind === 'play') h.play();
      else if (kind === 'beat') h.beat();
      else if (kind === 'phones') h.phones();
      else if (kind === 'save') h.save();
    };
    const leave = () => {
      this.tiltTarget.set(0, 0);
    };
    const tiltMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      const r = el.getBoundingClientRect();
      this.tiltTarget.set(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1);
      this.wake();
    };
    const onUp = (e: PointerEvent) => up(e);
    const onCancel = (e: PointerEvent) => up(e, true);
    const noMenu = (e: Event) => e.preventDefault();
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointermove', tiltMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);
    el.addEventListener('pointerleave', leave);
    el.addEventListener('contextmenu', noMenu);
    this.cleanup.push(() => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointermove', tiltMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
      el.removeEventListener('pointerleave', leave);
      el.removeEventListener('contextmenu', noMenu);
    });
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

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

  /** Make sure the loop is running (it stops itself off screen or in a hidden tab). */
  wake() {
    if (!this.raf && !this.disposed) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  private frame(now: number) {
    this.raf = 0;
    if (this.disposed || !this.visible || document.hidden) return;
    const dt = Math.min(0.1, this.last ? (now - this.last) / 1000 : 0.016);
    this.last = now;
    const v = this.view();
    this.lastView = v;
    const t = now / 1000;

    // Tracks.
    v.slots.forEach((s, i) => {
      const tr = this.tracks[i];
      let glow = 0.22;
      let ringColor = TRACK[i];
      let lit = 0;
      let litMat = this.dotOn[i];
      if (s.state === 'waiting') {
        ringColor = REC;
        glow = 0.5 + 0.9 * (Math.sin(t * 10) > 0 ? 1 : 0);
      } else if (s.state === 'recording') {
        ringColor = REC;
        glow = 2;
        lit = Math.round(s.progress * DOTS);
        litMat = this.dotRec;
      } else if (s.state === 'processing') {
        glow = 0.6 + 0.6 * Math.sin(t * 12);
      } else if (s.state === 'loop') {
        glow = s.muted ? 0.35 : 1.1 + s.level * 2.5;
        lit = s.muted || !v.playing ? 0 : Math.max(1, Math.round(s.progress * DOTS));
      }
      tr.ringMat.emissive.setHex(ringColor);
      tr.ringMat.emissiveIntensity = glow;
      if (lit !== tr.lit || litMat !== tr.litMat) {
        tr.dots.forEach((d, k) => (d.material = k < lit ? litMat : this.dotOff));
        tr.lit = lit;
        tr.litMat = litMat;
      }
      const level = s.state === 'loop' && !s.muted && v.playing ? Math.min(1, s.level * 3) : 0;
      const segs = Math.round(level * tr.meter.length);
      tr.meter.forEach((m, k) => (m.material = k < segs ? this.meterOn[i] : this.dotOff));
    });

    this.playMat.emissiveIntensity = v.playing ? 0.22 + (v.beatStep % 4 === 0 ? 0.25 : 0) : 0.08;
    this.small.get('beat')!.mat.emissiveIntensity = v.beatLabel !== 'No beat' ? 0.9 : 0;
    this.small.get('phones')!.mat.emissiveIntensity = v.headphones ? 0.9 : 0;
    this.small.get('save')!.mat.emissiveIntensity = v.canSave ? 0.35 : 0;

    // Pushed-in parts ease back.
    for (const [mesh, p] of this.pressed) {
      p.depth += (p.target - p.depth) * Math.min(1, dt * 30);
      mesh.position.y = p.base - p.depth;
    }

    this.drawLcd(v, dt);

    // A gentle lean towards the pointer, and a slow sway in previews.
    this.tilt.lerp(this.tiltTarget, Math.min(1, dt * 4));
    const sway = this.reduced ? 0 : this.interactive ? Math.sin(t * 0.4) * 0.015 : Math.sin(t * 0.5) * 0.18;
    this.rig.rotation.y = sway + this.tilt.x * 0.06;
    this.rig.rotation.x = this.tilt.y * 0.03;

    this.renderer.render(this.scene, this.camera);
    this.wake();
  }

  private drawLcd(v: LoopView, dt: number) {
    const rec = v.slots.findIndex((s) => s.state === 'recording' || s.state === 'waiting');
    const big =
      rec >= 0
        ? v.slots[rec].state === 'waiting'
          ? `REC ${rec + 1} · ${v.count || '…'}`
          : `REC ${rec + 1}`
        : v.playing
          ? 'PLAYING'
          : 'READY';
    const msg = v.message;
    const g = this.lcdCtx;
    const c = this.lcdCanvas;
    g.font = `600 30px ${FONT}`;
    const overflow = g.measureText(msg).width > c.width - 60;
    if (overflow && !this.reduced) this.marquee += dt * 70;
    const key = `${big}|${v.bpm}|${v.beatLabel}|${v.beatStep}|${msg}|${overflow ? Math.floor(this.marquee) : 0}`;
    if (key === this.lcdKey) return;
    this.lcdKey = key;

    g.fillStyle = '#16120f';
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = 'rgba(255,176,74,0.035)';
    for (let x = 0; x < c.width; x += 6) g.fillRect(x, 0, 2, c.height);
    const amber = '#ffb04a';
    g.shadowColor = 'rgba(255,140,40,0.8)';
    g.shadowBlur = 14;
    g.fillStyle = amber;
    g.textBaseline = 'alphabetic';
    g.textAlign = 'left';
    g.font = `700 32px ${FONT}`;
    g.fillText(`${v.bpm} BPM`, 30, 54);
    g.textAlign = 'right';
    g.fillText(v.beatLabel.toUpperCase(), c.width - 30, 54);
    g.textAlign = 'left';
    g.font = `800 76px ${FONT}`;
    g.fillStyle = rec >= 0 ? '#ff6a4d' : amber;
    g.fillText(big, 30, 142);
    g.font = `600 30px ${FONT}`;
    g.fillStyle = 'rgba(255,200,130,0.9)';
    g.save();
    g.beginPath();
    g.rect(24, 160, c.width - 48, 50);
    g.clip();
    if (overflow) {
      const span = g.measureText(msg).width + 80;
      const x = 30 - (this.marquee % span);
      g.fillText(msg, x, 198);
      g.fillText(msg, x + span, 198);
    } else {
      g.fillText(msg, 30, 198);
    }
    g.restore();
    // Eight beats: the bar's first beat is bigger.
    for (let k = 0; k < 8; k++) {
      const on = k === v.beatStep;
      g.fillStyle = on ? amber : 'rgba(255,176,74,0.18)';
      g.beginPath();
      g.arc(46 + k * 70, 250, k % 4 === 0 ? 13 : 9, 0, Math.PI * 2);
      g.fill();
    }
    g.shadowBlur = 0;
    this.lcdTex.needsUpdate = true;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.cleanup.forEach((f) => f());
    this.renderer.dispose();
  }
}

/** A made-up running state for previews: a beat, two loops going round. */
export function demoView(): LoopView {
  const t = performance.now() / 1000;
  const loop = (t / 5.333) % 1;
  const step = Math.floor(loop * 8);
  const pulse = (k: number) => 0.12 + 0.1 * Math.abs(Math.sin(t * 6 + k));
  return {
    slots: [
      { state: 'loop', muted: false, progress: loop, level: pulse(0) },
      { state: 'loop', muted: false, progress: loop, level: pulse(1) },
      { state: 'recording', muted: false, progress: loop, level: 0 },
      { state: 'empty', muted: false, progress: 0, level: 0 },
    ],
    playing: true,
    bpm: 90,
    beatLabel: 'Boom bap',
    beatStep: step,
    count: 0,
    headphones: false,
    canSave: true,
    message: 'Tap a pad to record a loop.',
  };
}
