/**
 * The radio itself: a little 1950s tabletop set in coral bakelite, built from
 * primitives and canvas textures (no models, no image files). Loaded lazily by
 * ui.ts, which owns the state and calls frame() every animation frame.
 */
import {
  ACESFilmicToneMapping,
  CanvasTexture,
  CircleGeometry,
  Color,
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
  PointLight,
  Raycaster,
  Scene,
  Shape,
  SphereGeometry,
  SRGBColorSpace,
  TorusGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
  BoxGeometry,
} from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { MIN_FREQ, MAX_FREQ, formatFreq, freqToUnit } from './dial';

export type Part = 'power' | 'volume' | 'tuning' | 'scale' | 'body';

export interface DisplayText {
  freq: number;
  /** Big line: the station, or "static". */
  title: string;
  /** Small scrolling line: the episode. */
  sub: string;
}

export interface SceneStation {
  freq: number;
  label: string;
}

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

// Body and front plate sizes (scene units).
const W = 3.4;
const H = 2.1;
const D = 1.0;
const FRONT = D / 2 + 0.07; // front of the bevelled body
const PLATE_W = 3.08;
const PLATE_H = 1.8;
const PLATE_Z = FRONT - 0.02;
const PLATE_FRONT = PLATE_Z + 0.05;

// The dial window.
const SCALE = { x: 0, y: 0.5, w: 2.72, h: 0.5 };
// The printed scale runs between these fractions of the window.
const SCALE_PAD = 0.05;

const DISPLAY = { x: 0.58, y: -0.06, w: 1.08, h: 0.4 };
const GRILLE = { x: -0.8, y: -0.32, r: 0.5 };
const VOLUME = { x: 0.28, y: -0.52, r: 0.15 };
const TUNING = { x: 0.94, y: -0.52, r: 0.2 };
const POWER = { x: 1.33, y: -0.06, r: 0.085 };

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

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')!];
}

function texture(c: HTMLCanvasElement, anisotropy = 4): CanvasTexture {
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = anisotropy;
  t.minFilter = LinearFilter;
  t.generateMipmaps = false;
  return t;
}

/** The printed frequency scale with every station marked. */
function drawScale(stations: SceneStation[]): HTMLCanvasElement {
  const [c, g] = canvas(2048, 376);
  const grad = g.createLinearGradient(0, 0, 0, c.height);
  grad.addColorStop(0, '#f7e9c6');
  grad.addColorStop(1, '#efd9a8');
  g.fillStyle = grad;
  g.fillRect(0, 0, c.width, c.height);
  const x0 = c.width * SCALE_PAD;
  const x1 = c.width * (1 - SCALE_PAD);
  const xAt = (f: number) => x0 + freqToUnit(f) * (x1 - x0);
  const mid = c.height * 0.5;

  // Ticks every 0.5 MHz, numbers every 2.
  g.strokeStyle = '#4a3529';
  g.fillStyle = '#4a3529';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let f = 88; f <= 108; f += 0.5) {
    const major = f % 2 === 0;
    const x = xAt(f);
    g.lineWidth = major ? 4 : 2;
    g.beginPath();
    g.moveTo(x, mid - (major ? 34 : 18));
    g.lineTo(x, mid + (major ? 34 : 18));
    g.stroke();
  }
  g.font = `700 46px ${FONT}`;
  for (let f = 88; f <= 108; f += 4) g.fillText(String(f), xAt(f), mid + 70);
  g.font = `600 30px ${FONT}`;
  g.fillStyle = '#8b6f5c';
  g.fillText('FM', x0 - 50, mid);
  g.fillText('MHz', x1 + 52, mid);
  g.lineWidth = 3;
  g.strokeStyle = '#4a3529';
  g.beginPath();
  g.moveTo(xAt(MIN_FREQ), mid);
  g.lineTo(xAt(MAX_FREQ), mid);
  g.stroke();

  // Stations: a coral dot each, names alternating above the line and below the numbers.
  stations.forEach((s, i) => {
    const x = xAt(s.freq);
    g.fillStyle = '#d6503a';
    g.beginPath();
    g.arc(x, mid, 11, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#5a3f30';
    g.font = `600 30px ${FONT}`;
    const y = i % 2 === 0 ? 56 : c.height - 40;
    g.fillText(s.label, x, y);
    g.strokeStyle = 'rgba(90,63,48,0.35)';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(x, i % 2 === 0 ? 76 : mid + 14);
    g.lineTo(x, i % 2 === 0 ? mid - 14 : c.height - 62);
    g.stroke();
  });
  return c;
}

/** Woven speaker cloth. */
function drawCloth(): HTMLCanvasElement {
  const [c, g] = canvas(256, 256);
  g.fillStyle = '#c9ae8a';
  g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 256; i += 4) {
    g.fillStyle = i % 8 === 0 ? 'rgba(90,60,40,0.22)' : 'rgba(255,240,215,0.18)';
    g.fillRect(i, 0, 2, 256);
    g.fillStyle = i % 8 === 0 ? 'rgba(255,240,215,0.15)' : 'rgba(90,60,40,0.18)';
    g.fillRect(0, i, 256, 2);
  }
  // A slightly darker centre where the cone sits behind it.
  const r = g.createRadialGradient(128, 128, 10, 128, 128, 128);
  r.addColorStop(0, 'rgba(60,35,20,0.28)');
  r.addColorStop(0.55, 'rgba(60,35,20,0.06)');
  r.addColorStop(1, 'rgba(60,35,20,0.25)');
  g.fillStyle = r;
  g.fillRect(0, 0, 256, 256);
  return c;
}

/** Labels printed on the cream front plate. UVs of an extruded cap are its shape coordinates. */
function drawPlate(): HTMLCanvasElement {
  const [c, g] = canvas(1024, 600);
  g.fillStyle = '#f3e6d3';
  g.fillRect(0, 0, c.width, c.height);
  // Faint grain.
  for (let i = 0; i < 1600; i++) {
    g.fillStyle = `rgba(120,80,50,${Math.random() * 0.035})`;
    g.fillRect(Math.random() * c.width, Math.random() * c.height, 2, 2);
  }
  const px = (x: number) => ((x + PLATE_W / 2) / PLATE_W) * c.width;
  const py = (y: number) => (1 - (y + PLATE_H / 2) / PLATE_H) * c.height;
  g.fillStyle = '#8b6f5c';
  g.textAlign = 'center';
  g.font = `700 19px ${FONT}`;
  const label = (text: string, x: number, y: number) => {
    g.save();
    g.letterSpacing = '3px';
    g.fillText(text, px(x), py(y));
    g.restore();
  };
  label('VOLUME', VOLUME.x, VOLUME.y - VOLUME.r - 0.13);
  label('TUNING', TUNING.x, TUNING.y - TUNING.r - 0.13);
  label('POWER', POWER.x, POWER.y - POWER.r - 0.12);
  return c;
}

/** Soft contact shadow under the set. */
function drawShadow(): HTMLCanvasElement {
  const [c, g] = canvas(256, 128);
  const r = g.createRadialGradient(128, 64, 4, 128, 64, 124);
  r.addColorStop(0, 'rgba(40,20,10,0.45)');
  r.addColorStop(0.5, 'rgba(40,20,10,0.18)');
  r.addColorStop(1, 'rgba(40,20,10,0)');
  g.fillStyle = r;
  g.save();
  g.scale(1, 0.5);
  g.fillRect(0, 0, 256, 256);
  g.restore();
  return c;
}

export class RadioScene {
  readonly renderer: WebGLRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(26, 1, 0.1, 100);
  private set = new Group();
  private parts: Object3D[] = [];
  private needle: Mesh;
  private volumeKnob: Group;
  private tuningKnob: Group;
  private cloth: Mesh;
  private lamp: MeshStandardMaterial;
  private lampLight: PointLight;
  private scaleMat: MeshStandardMaterial;
  private scaleMesh: Mesh;
  private displayCanvas: HTMLCanvasElement;
  private displayCtx: CanvasRenderingContext2D;
  private displayTex: CanvasTexture;
  private hemi: HemisphereLight;
  private key: DirectionalLight;
  private raycaster = new Raycaster();
  private pointer = new Vector2();
  private glow = 0; // 0 off … 1 on, eased
  private on = false;
  private level = 0;
  private text: DisplayText = { freq: 98, title: '', sub: '' };
  private textDirty = true;
  private marquee = 0;
  private lastDraw = 0;
  private tilt = new Vector2();
  private tiltTarget = new Vector2();
  private dark = false;
  private reduced: boolean;

  private canvasEl: HTMLCanvasElement;

  constructor(canvasEl: HTMLCanvasElement, stations: SceneStation[], opts: { reducedMotion?: boolean } = {}) {
    this.canvasEl = canvasEl;
    this.reduced = !!opts.reducedMotion;
    const renderer = (this.renderer = new WebGLRenderer({ canvas: canvasEl, antialias: true, alpha: true, powerPreference: 'low-power' }));
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.setClearColor(0x000000, 0);

    const pmrem = new PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.55;
    pmrem.dispose();

    this.hemi = new HemisphereLight(0xfff4e6, 0x7a5040, 0.9);
    this.key = new DirectionalLight(0xfff0dd, 1.6);
    this.key.position.set(-3, 5, 6);
    this.scene.add(this.hemi, this.key);

    const coral = new MeshStandardMaterial({ color: 0xd9563e, roughness: 0.38, metalness: 0 });
    const brass = new MeshStandardMaterial({ color: 0xc9a25a, roughness: 0.32, metalness: 0.95 });
    const bakeliteDark = new MeshStandardMaterial({ color: 0x3b2a22, roughness: 0.42 });
    const chrome = new MeshStandardMaterial({ color: 0xe8e2da, roughness: 0.18, metalness: 1 });

    // Body.
    const bodyGeo = new ExtrudeGeometry(roundedRect(W, H, 0.34), {
      depth: D,
      bevelEnabled: true,
      bevelThickness: 0.07,
      bevelSize: 0.07,
      bevelSegments: 5,
      curveSegments: 14,
    });
    bodyGeo.translate(0, 0, -D / 2);
    const body = this.tag(new Mesh(bodyGeo, coral), 'body');
    this.set.add(body);

    // Cream front plate with its printed labels.
    const plateTex = texture(drawPlate());
    plateTex.repeat.set(1 / PLATE_W, 1 / PLATE_H);
    plateTex.offset.set(0.5, 0.5);
    const plateGeo = new ExtrudeGeometry(roundedRect(PLATE_W, PLATE_H, 0.22), {
      depth: 0.03,
      bevelEnabled: true,
      bevelThickness: 0.02,
      bevelSize: 0.02,
      bevelSegments: 3,
      curveSegments: 12,
    });
    plateGeo.translate(0, 0, PLATE_Z);
    const plateMats = [new MeshStandardMaterial({ map: plateTex, roughness: 0.55 }), new MeshStandardMaterial({ color: 0xead8c0, roughness: 0.55 })];
    this.set.add(this.tag(new Mesh(plateGeo, plateMats), 'body'));

    // Dial window: brass frame, backlit scale, needle, glass.
    const z = PLATE_FRONT;
    const frameGeo = new ExtrudeGeometry(
      (() => {
        const outer = roundedRect(SCALE.w + 0.1, SCALE.h + 0.1, 0.09);
        outer.holes.push(roundedRect(SCALE.w, SCALE.h, 0.05));
        return outer;
      })(),
      { depth: 0.04, bevelEnabled: true, bevelThickness: 0.012, bevelSize: 0.012, bevelSegments: 2, curveSegments: 10 },
    );
    const frame = new Mesh(frameGeo, brass);
    frame.position.set(SCALE.x, SCALE.y, z);
    this.set.add(this.tag(frame, 'scale'));

    const scaleTex = texture(drawScale(stations), 8);
    this.scaleMat = new MeshStandardMaterial({ map: scaleTex, emissiveMap: scaleTex, emissive: new Color(0xffb15e), emissiveIntensity: 0.05, roughness: 0.7 });
    this.scaleMesh = new Mesh(new PlaneGeometry(SCALE.w, SCALE.h), this.scaleMat);
    this.scaleMesh.position.set(SCALE.x, SCALE.y, z + 0.004);
    this.set.add(this.tag(this.scaleMesh, 'scale'));

    this.needle = new Mesh(new BoxGeometry(0.018, SCALE.h * 0.86, 0.01), new MeshStandardMaterial({ color: 0xc8261a, emissive: 0xc8261a, emissiveIntensity: 0.25, roughness: 0.4 }));
    this.needle.position.set(0, SCALE.y, z + 0.016);
    this.set.add(this.needle);

    const glass = new Mesh(
      new PlaneGeometry(SCALE.w, SCALE.h),
      new MeshStandardMaterial({ color: 0xffffff, transparent: true, opacity: 0.1, roughness: 0.05, metalness: 0.2, depthWrite: false }),
    );
    glass.position.set(SCALE.x, SCALE.y, z + 0.04);
    this.set.add(this.tag(glass, 'scale'));

    // Speaker: brass ring, cloth (it breathes with the sound) and three bars.
    const ring = new Mesh(new TorusGeometry(GRILLE.r, 0.04, 14, 64), brass);
    ring.position.set(GRILLE.x, GRILLE.y, z + 0.05);
    this.set.add(this.tag(ring, 'body'));
    const clothTex = texture(drawCloth());
    clothTex.repeat.set(1, 1);
    // A shallow dome (its rim at the plate), so the light catches the pulse.
    const domeR = GRILLE.r * 3;
    const domeTheta = Math.asin(1 / 3);
    const domeGeo = new SphereGeometry(domeR, 48, 8, 0, Math.PI * 2, 0, domeTheta);
    domeGeo.translate(0, -domeR * Math.cos(domeTheta), 0);
    this.cloth = new Mesh(domeGeo, new MeshStandardMaterial({ map: clothTex, roughness: 0.95 }));
    this.cloth.rotation.x = Math.PI / 2;
    this.cloth.position.set(GRILLE.x, GRILLE.y, z + 0.004);
    this.cloth.scale.set(1, 0.35, 1);
    this.set.add(this.tag(this.cloth, 'body'));
    for (const dy of [-0.22, 0, 0.22]) {
      const half = Math.sqrt(GRILLE.r * GRILLE.r - dy * dy);
      const bar = new Mesh(new CylinderGeometry(0.018, 0.018, half * 2, 10), brass);
      bar.rotation.z = Math.PI / 2;
      bar.position.set(GRILLE.x, GRILLE.y + dy, z + 0.09);
      this.set.add(bar);
    }
    // Brass badge in the middle.
    const badge = new Mesh(new CylinderGeometry(0.075, 0.075, 0.03, 32), brass);
    badge.rotation.x = Math.PI / 2;
    badge.position.set(GRILLE.x, GRILLE.y, z + 0.105);
    this.set.add(badge);

    // Display: dark glass with amber text.
    [this.displayCanvas, this.displayCtx] = canvas(1024, 368);
    this.displayTex = texture(this.displayCanvas, 4);
    const display = new Mesh(new PlaneGeometry(DISPLAY.w, DISPLAY.h), new MeshBasicMaterial({ map: this.displayTex, toneMapped: false }));
    display.position.set(DISPLAY.x, DISPLAY.y, z + 0.004);
    this.set.add(this.tag(display, 'scale'));
    const dframeGeo = new ExtrudeGeometry(
      (() => {
        const outer = roundedRect(DISPLAY.w + 0.08, DISPLAY.h + 0.08, 0.07);
        outer.holes.push(roundedRect(DISPLAY.w, DISPLAY.h, 0.04));
        return outer;
      })(),
      { depth: 0.03, bevelEnabled: true, bevelThickness: 0.01, bevelSize: 0.01, bevelSegments: 2, curveSegments: 8 },
    );
    const dframe = new Mesh(dframeGeo, bakeliteDark);
    dframe.position.set(DISPLAY.x, DISPLAY.y, z);
    this.set.add(dframe);

    // Knobs: fluted bakelite with a brass cap and a pointer line.
    const knob = (r: number, part: Part) => {
      const g = new Group();
      const side = new Mesh(new CylinderGeometry(r, r * 1.06, 0.16, 28, 1), bakeliteDark);
      side.rotation.x = Math.PI / 2;
      side.position.z = 0.08;
      const skirt = new Mesh(new CylinderGeometry(r * 1.25, r * 1.3, 0.03, 40), brass);
      skirt.rotation.x = Math.PI / 2;
      skirt.position.z = 0.015;
      const cap = new Mesh(new CylinderGeometry(r * 0.62, r * 0.62, 0.012, 32), brass);
      cap.rotation.x = Math.PI / 2;
      cap.position.z = 0.165;
      const mark = new Mesh(new BoxGeometry(0.022, r * 0.5, 0.01), new MeshStandardMaterial({ color: 0xf3e6d3, roughness: 0.5 }));
      mark.position.set(0, r * 0.72, 0.162);
      g.add(side, skirt, cap, mark);
      for (const m of [side, skirt, cap, mark]) this.tag(m, part);
      return g;
    };
    this.volumeKnob = knob(VOLUME.r, 'volume');
    this.volumeKnob.position.set(VOLUME.x, VOLUME.y, z);
    this.tuningKnob = knob(TUNING.r, 'tuning');
    this.tuningKnob.position.set(TUNING.x, TUNING.y, z);
    this.set.add(this.volumeKnob, this.tuningKnob);

    // Power: a jewelled pilot lamp in a brass bezel. Tap it.
    const bezel = new Mesh(new TorusGeometry(POWER.r, 0.022, 10, 32), brass);
    bezel.position.set(POWER.x, POWER.y, z + 0.02);
    this.lamp = new MeshStandardMaterial({ color: 0x9b2d1c, emissive: new Color(0xff7a2e), emissiveIntensity: 0, roughness: 0.2, metalness: 0.1 });
    const jewel = new Mesh(new SphereGeometry(POWER.r * 0.95, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), this.lamp);
    jewel.rotation.x = Math.PI / 2;
    jewel.scale.set(1, 0.7, 1);
    jewel.position.set(POWER.x, POWER.y, z + 0.01);
    // A bigger invisible target, for fingers.
    const hit = new Mesh(new CircleGeometry(POWER.r * 2.4, 16), new MeshBasicMaterial({ visible: false }));
    hit.position.set(POWER.x, POWER.y, z + 0.08);
    this.set.add(this.tag(bezel, 'power'), this.tag(jewel, 'power'), this.tag(hit, 'power'));
    this.lampLight = new PointLight(0xffa04a, 0, 3, 2);
    this.lampLight.position.set(0.3, 0.2, z + 0.6);
    this.set.add(this.lampLight);

    // Carry handle, antenna and feet.
    const handle = new Mesh(new TorusGeometry(0.85, 0.055, 12, 48, Math.PI), new MeshStandardMaterial({ color: 0x6b4433, roughness: 0.6 }));
    handle.position.set(0, H / 2 + 0.02, 0);
    handle.rotation.x = -0.35;
    this.set.add(this.tag(handle, 'body'));
    for (const x of [-0.85, 0.85]) {
      const lug = new Mesh(new CylinderGeometry(0.08, 0.1, 0.08, 16), brass);
      lug.position.set(x, H / 2 + 0.07, 0);
      this.set.add(lug);
    }
    const antenna = new Group();
    let y = 0;
    [0.022, 0.017, 0.013, 0.01].forEach((r, i) => {
      const seg = new Mesh(new CylinderGeometry(r, r, 0.42, 10), chrome);
      seg.position.y = y + 0.21;
      y += 0.4;
      antenna.add(seg);
      if (i === 3) {
        const tip = new Mesh(new SphereGeometry(0.03, 12, 8), chrome);
        tip.position.y = y + 0.02;
        antenna.add(tip);
      }
    });
    antenna.position.set(W / 2 - 0.35, H / 2 + 0.04, -0.25);
    antenna.rotation.z = -0.55;
    antenna.rotation.x = -0.15;
    this.set.add(antenna);
    for (const x of [-W / 2 + 0.45, W / 2 - 0.45]) {
      for (const zz of [-0.3, 0.3]) {
        const foot = new Mesh(new CylinderGeometry(0.1, 0.12, 0.08, 16), bakeliteDark);
        foot.position.set(x, -H / 2 - 0.1, zz);
        this.set.add(foot);
      }
    }

    const shadow = new Mesh(new PlaneGeometry(W * 1.9, D * 2.6), new MeshBasicMaterial({ map: texture(drawShadow()), transparent: true, depthWrite: false, toneMapped: false }));
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = -H / 2 - 0.14;
    this.set.add(shadow);

    this.set.rotation.set(0.06, -0.18, 0);
    this.scene.add(this.set);
    this.camera.position.set(0, 0.55, 10);
    this.camera.lookAt(0, 0.05, 0);
    this.resize();
    this.drawDisplay(0);
  }

  private tag(m: Mesh, part: Part): Mesh {
    m.userData.part = part;
    this.parts.push(m);
    return m;
  }

  /** Match the canvas's CSS size, and back off so the whole set fits. */
  resize() {
    const w = this.canvasEl.clientWidth || 1;
    const h = this.canvasEl.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    const aspect = w / h;
    this.camera.aspect = aspect;
    // Fit about 4.4 × 3.6 units (the set plus handle and antenna).
    const fov = (this.camera.fov * Math.PI) / 180;
    const distH = 3.7 / 2 / Math.tan(fov / 2);
    const distW = 4.3 / 2 / Math.tan(fov / 2) / aspect;
    const dist = Math.max(distH, distW);
    this.camera.position.set(0, 0.55 + dist * 0.06, dist);
    this.camera.lookAt(0, 0.12, 0);
    this.camera.updateProjectionMatrix();
  }

  setTheme(dark: boolean) {
    this.dark = dark;
    this.hemi.intensity = dark ? 0.45 : 0.9;
    this.key.intensity = dark ? 1.0 : 1.6;
    this.scene.environmentIntensity = dark ? 0.32 : 0.55;
  }

  setPower(on: boolean) {
    this.on = on;
    this.textDirty = true;
  }

  setFreq(f: number) {
    const u = freqToUnit(f);
    this.needle.position.x = SCALE.x - SCALE.w / 2 + SCALE.w * (SCALE_PAD + u * (1 - 2 * SCALE_PAD));
    // The tuning knob turns about three times across the band.
    this.tuningKnob.rotation.z = -u * Math.PI * 6;
  }

  setVolume(v: number) {
    // 7 o'clock to 5 o'clock.
    this.volumeKnob.rotation.z = (0.75 - v * 1.5) * Math.PI;
  }

  setLevel(l: number) {
    this.level = l;
  }

  setDisplay(t: DisplayText) {
    if (t.title !== this.text.title || t.sub !== this.text.sub) this.marquee = 0;
    if (t.title !== this.text.title || t.sub !== this.text.sub || formatFreq(t.freq) !== formatFreq(this.text.freq)) this.textDirty = true;
    this.text = t;
  }

  /** Which part of the radio is under a point (client coordinates). */
  pick(clientX: number, clientY: number): { part: Part; unit?: number } | null {
    const r = this.canvasEl.getBoundingClientRect();
    this.pointer.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.parts, false);
    if (!hits.length) return null;
    const part = hits[0].object.userData.part as Part;
    if (part === 'scale') {
      const s = this.raycaster.intersectObject(this.scaleMesh, false)[0];
      if (s?.uv) return { part, unit: Math.min(1, Math.max(0, (s.uv.x - SCALE_PAD) / (1 - 2 * SCALE_PAD))) };
    }
    return { part };
  }

  /** On-screen length of the printed scale, CSS pixels: a drag this long sweeps the band. */
  scaleWidthPx(): number {
    this.set.updateMatrixWorld();
    const half = (SCALE.w / 2) * (1 - 2 * SCALE_PAD);
    const a = new Vector3(SCALE.x - half, SCALE.y, PLATE_FRONT).applyMatrix4(this.set.matrixWorld).project(this.camera);
    const b = new Vector3(SCALE.x + half, SCALE.y, PLATE_FRONT).applyMatrix4(this.set.matrixWorld).project(this.camera);
    return (Math.abs(b.x - a.x) / 2) * this.canvasEl.clientWidth;
  }

  /** Lean the set a touch towards the pointer (−1…1 each way). */
  lean(x: number, y: number) {
    this.tiltTarget.set(x, y);
  }

  frame(now: number, dt: number) {
    const t = now / 1000;
    this.glow += ((this.on ? 1 : 0) - this.glow) * Math.min(1, dt * 3);
    const flicker = this.on && !this.reduced ? 0.04 * Math.sin(t * 13) * Math.sin(t * 7.3) : 0;
    this.scaleMat.emissiveIntensity = 0.05 + this.glow * ((this.dark ? 0.75 : 0.5) + flicker);
    this.lamp.emissiveIntensity = this.glow * (2.2 + flicker * 6);
    this.lampLight.intensity = this.glow * (this.dark ? 1.6 : 0.8);
    (this.needle.material as MeshStandardMaterial).emissiveIntensity = 0.25 + this.glow * 0.6;

    // The speaker breathes with the sound.
    const push = this.reduced ? 0 : this.level;
    this.cloth.scale.set(1 + push * 0.02, 0.35 + push * 0.3, 1 + push * 0.02);

    // A slow idle sway, plus a lean towards the pointer.
    this.tilt.lerp(this.tiltTarget, Math.min(1, dt * 4));
    const sway = this.reduced ? 0 : Math.sin(t * 0.45) * 0.035;
    this.set.rotation.y = -0.18 + sway + this.tilt.x * 0.12;
    this.set.rotation.x = 0.06 + this.tilt.y * 0.06;
    this.set.position.y = this.reduced ? 0 : Math.sin(t * 0.9) * 0.015;

    // The display: redraw on change, and ~30 times a second while its text scrolls.
    const scrolling = this.on && this.subOverflows;
    if (this.textDirty || (scrolling && now - this.lastDraw > 33)) {
      if (scrolling && !this.reduced) this.marquee += (now - (this.lastDraw || now)) * 0.06;
      this.drawDisplay(now);
    }

    this.renderer.render(this.scene, this.camera);
  }

  private subOverflows = false;

  private drawDisplay(now: number) {
    this.lastDraw = now;
    this.textDirty = false;
    const g = this.displayCtx;
    const c = this.displayCanvas;
    const on = this.on;
    g.fillStyle = '#1c1310';
    g.fillRect(0, 0, c.width, c.height);
    // Faint segment grid, like an old VFD.
    g.fillStyle = 'rgba(255,170,80,0.035)';
    for (let x = 0; x < c.width; x += 8) g.fillRect(x, 0, 2, c.height);
    if (!on) {
      g.fillStyle = 'rgba(255,170,80,0.13)';
      g.font = `700 64px ${FONT}`;
      g.textBaseline = 'middle';
      g.fillText(`${formatFreq(this.text.freq)} FM`, 48, c.height / 2);
      this.subOverflows = false;
      this.displayTex.needsUpdate = true;
      return;
    }
    const amber = '#ffb04a';
    g.shadowColor = 'rgba(255,140,40,0.85)';
    g.shadowBlur = 18;
    g.fillStyle = amber;
    g.textBaseline = 'alphabetic';
    g.font = `700 52px ${FONT}`;
    g.fillText(`${formatFreq(this.text.freq)} FM`, 48, 90);
    g.font = `800 92px ${FONT}`;
    let title = this.text.title;
    while (g.measureText(title).width > c.width - 96 && title.length > 4) title = `${title.slice(0, -2)}…`;
    g.fillText(title, 48, 196);
    g.font = `600 52px ${FONT}`;
    g.fillStyle = 'rgba(255,190,110,0.92)';
    const sub = this.text.sub;
    const width = g.measureText(sub).width;
    const room = c.width - 96;
    this.subOverflows = width > room;
    g.save();
    g.beginPath();
    g.rect(40, 236, c.width - 80, 90);
    g.clip();
    if (this.subOverflows) {
      const gap = 120;
      const span = width + gap;
      const x = 48 - (this.marquee % span);
      g.fillText(sub, x, 300);
      g.fillText(sub, x + span, 300);
    } else {
      g.fillText(sub, 48, 300);
    }
    g.restore();
    g.shadowBlur = 0;
    this.displayTex.needsUpdate = true;
  }

  dispose() {
    this.renderer.dispose();
  }
}
