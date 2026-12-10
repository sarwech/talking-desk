/**
 * The frame-atlas face: the owner's photo, pre-rendered in 117 gaze poses with
 * closed-eye strips and mouth patches (public/face/, see scripts/face/README.md),
 * played on a plain 2D canvas. No WebGL, no model: each frame is one drawImage
 * of the pose nearest the gaze, the mouth patches for the sound being spoken,
 * and the eyelids on top.
 *
 * - Poses are swapped, never blended (a crossfade shows double pupils), and a
 *   pose is held until the gaze is clearly nearer another (atlas-core.ts).
 * - Loading is tiered: the neutral pose and its eyelids first (the canvas takes
 *   over from the poster as soon as they are in), then the coarse grid nearest
 *   the centre first, then the fine grid (fine pointers, no Save-Data), and the
 *   mouth patches when a conversation is about to start.
 * - Files stay in memory encoded; frames are decoded when the gaze nears them
 *   and only a couple of dozen are kept (each is about 2.4 MB decoded at 768 px).
 * - The canvas is redrawn only when what it shows changes (and then only the
 *   part that changed: the mouth, the eyes, or everything on a new pose), and
 *   not at all while the tab is hidden, the face is off screen or it is frozen.
 * - Head roll, breathing and the small nod are CSS transforms on the canvas
 *   (none of them with `still`, for a face that lies on a picture of him;
 *   there `drift` also draws each pose back so his shoulders stay put).
 */
import type { AvatarDrivers, AvatarState } from './avatar';
import {
  CellPicker,
  GazeDirector,
  GazeSpring,
  Lru,
  MouthMixer,
  checkManifest,
  loadOrder,
  nearestReady,
  neighbours,
  neutralIndex,
  visemesFromArkit,
  drawOffset,
  withinLimit,
  type BodyDrift,
  type FaceManifest,
  type GazeLimit,
  type Tier,
} from './atlas-core';
import { FaceMotion } from './idle';
import { VISEMES } from './visemes';

export interface AtlasAvatarOptions {
  /** Blinks, gaze and head motion; run once per frame. */
  motion?: FaceMotion;
  /** ms; performance.now by default. */
  clock?: () => number;
  /** 'fine' downloads every pose, 'coarse' the 35-pose grid only. Default: fine for a fine pointer without Save-Data. */
  tier?: Tier;
  /** How many decoded full frames to keep. */
  maxDecoded?: number;
  /** Give up (the poster stays) if the first frame isn't ready by then. */
  timeoutMs?: number;
  /**
   * The image already on the page in the face's place. When it is the atlas's
   * own neutral frame, the first frame is decoded from it instead of being
   * downloaded again.
   */
  poster?: HTMLImageElement;
  /**
   * No head roll, breathing or nod: the canvas is never transformed. For a face that lies on a
   * picture of the rest of him, where any shift of the canvas would show as a seam.
   */
  still?: boolean;
  /**
   * The furthest the gaze goes (degrees either way), and so the only poses that are downloaded.
   * The lab's manual controls are not limited (and it sets no limit).
   */
  gazeLimit?: GazeLimit;
  /**
   * How far the frames move his shoulders with his head (atlas-core's BodyDrift). Each frame is
   * drawn back by that much, and the strip it leaves bare is left clear, for the picture behind.
   */
  drift?: BodyDrift;
}

/** What the lab's sliders hold still; null fields follow the face's own life. */
export interface AtlasOverride {
  yaw: number | null;
  pitch: number | null;
  blink: number | null;
  /** Viseme weights in VISEMES order; forces the talking poses. */
  visemes: Float32Array | null;
}

export interface AtlasStats {
  /** Animation frames run / frames that redrew the canvas. */
  frames: number;
  draws: number;
  /** Time spent in a frame (logic + drawing), ms: total, and the slowest. */
  frameMs: number;
  maxFrameMs: number;
  /** Time spent drawing only, ms. */
  drawMs: number;
  maxDrawMs: number;
  /** Bytes downloaded so far, by tier. */
  bytes: { first: number; coarse: number; fine: number; mouths: number };
  decoded: number;
}

const ROLL_GAIN = 0.6;
/** Breathing: the circle swells by this much over BREATH_MS and back. */
const BREATH = 0.012;
const BREATH_MS = 9600;
/** Without mouth patches the head nods with the voice instead (share of the face's height). */
const NOD_NO_MOUTH = 1.4;
/** With them, a small dip of the head on each stressed, open syllable (share of the face's height at full stress and opening). */
const NOD_TALK = 0.9;
const FETCHES = 4;
/** The backing store never exceeds this many times the frames' own size: beyond it there is nothing left to show. */
const MAX_UPSCALE = 2;
/** A resize settles for this long before the canvas is reallocated (the stage eases between sizes). */
const RESIZE_SETTLE_MS = 90;
/**
 * The brow raise on a stressed word (atlases that have one per talking pose): it goes up when the
 * jaw opens past BROW_OPEN on a stressed syllable hard enough, stays BROW_HOLD_MS, and comes down
 * slower than it went up; never more often than every BROW_GAP_MS, so it reads as emphasis, not a tic.
 */
const BROW_OPEN = 0.45;
const BROW_TRIGGER = 0.2;
const BROW_HOLD_MS = 240;
const BROW_GAP_MS = 1700;
const BROW_RISE_MS = 60;
const BROW_FALL_MS = 200;
/** While speaking, a change of pose waits this long for the mouth to close. */
const TALK_SWAP_WAIT_MS = 500;
/** A closed-mouth change of talking pose passes through the pose in between for this long. */
const TALK_VIA_MS = 45;
const CLOSED = 0.03;
/** Time allowed for the gaze to reach the talking poses once speech is due. */
const TALK_LOCK_MS = 320;

const smoothstep = (x: number) => {
  const t = x > 0 ? (x < 1 ? x : 1) : 0;
  return t * t * (3 - 2 * t);
};

export class AtlasAvatar {
  readonly kind = 'atlas' as const;
  readonly motion: FaceMotion;
  /** The lab's manual controls. */
  readonly override: AtlasOverride = { yaw: null, pitch: null, blink: null, visemes: null };
  readonly stats: AtlasStats = {
    frames: 0,
    draws: 0,
    frameMs: 0,
    maxFrameMs: 0,
    drawMs: 0,
    maxDrawMs: 0,
    bytes: { first: 0, coarse: 0, fine: 0, mouths: 0 },
    decoded: 0,
  };
  manifest: FaceManifest | undefined;
  canvas: HTMLCanvasElement | undefined;
  tier: Tier;

  private ctx: CanvasRenderingContext2D | undefined;
  private state: AvatarState = 'Idle';
  private drivers: AvatarDrivers | null = null;
  private frozen = false;
  private disposed = false;
  private hidden = false;
  private offscreen = false;
  private raf = 0;
  private last = Number.NaN;
  private readonly clock: () => number;
  private readonly abort = new AbortController();
  private readonly base: URL;
  private readonly timeoutMs: number;
  private readonly maxDecoded: number;
  private readonly poster: HTMLImageElement | undefined;
  private readonly still: boolean;
  private readonly gazeLimit: GazeLimit | undefined;
  private readonly drift: BodyDrift | undefined;
  /** Where the shown pose is drawn (drawOffset), reused. */
  private readonly offset = { x: 0, y: 0 };

  // Assets
  private blobs: (Blob | undefined)[] = [];
  private cellLoads: (Promise<void> | undefined)[] = [];
  private ready = new Uint8Array(0);
  private decoding = new Uint8Array(0);
  private frames!: Lru<ImageBitmap>;
  private strips: (ImageBitmap | undefined)[] = [];
  private stripAsked = new Uint8Array(0);
  /** [talk cell][shape] */
  private mouths: (ImageBitmap | undefined)[][] = [];
  private mouthReady: boolean[] = [];
  private brows: (ImageBitmap | undefined)[] = [];
  private mouthsAsked = false;
  private arrivals = 0;
  private seenArrivals = -1;
  private readonly around: number[] = [];

  // Motion
  private picker!: CellPicker;
  private director!: GazeDirector;
  private readonly spring = new GazeSpring();
  private mixer!: MouthMixer;
  private readonly arkitVis = new Float32Array(VISEMES.length);
  private neutral = 0;
  private wanted = -1;
  private talkLocked = false;
  private talkSince = 0;
  private talkCell = -1;
  private talkPending = Number.NaN;
  private viaCell = -1;
  private viaUntil = 0;
  private nod = 0;
  /** The brow raise's envelope (0..1), until when it is held up, and the earliest the next may start. */
  private brow = 0;
  private browUntil = 0;
  private browNext = 0;
  private breatheFrom = Number.NaN;
  private transform = '';

  // What is on the canvas
  private shown = -1;
  private shownBitmap: ImageBitmap | undefined;
  private shownBlink = 0;
  private shownTalk = -1;
  private shownBrow = 0;
  private readonly shownMouth = new Int16Array(9);
  private readonly nextMouth = new Int16Array(9);
  private px = 0;
  private scale = 1;
  private pendingPx = 0;
  private pendingAt = 0;
  private observer: ResizeObserver | undefined;
  private watcher: IntersectionObserver | undefined;

  constructor(
    private readonly manifestUrl: string,
    opts: AtlasAvatarOptions = {},
  ) {
    this.motion = opts.motion ?? new FaceMotion();
    this.clock = opts.clock ?? (() => performance.now());
    this.tier = opts.tier ?? defaultTier();
    this.maxDecoded = opts.maxDecoded ?? (this.tier === 'fine' ? 24 : 16);
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.poster = opts.poster;
    this.still = opts.still ?? false;
    this.gazeLimit = opts.gazeLimit;
    this.drift = opts.drift && (opts.drift.yaw || opts.drift.pitch) ? opts.drift : undefined;
    this.base = new URL(manifestUrl, location.href);
  }

  /** Resolves once the neutral frame is on the canvas (inside `container`); rejects if the atlas can't be loaded. */
  async mount(container: HTMLElement): Promise<void> {
    const timer = setTimeout(() => this.abort.abort(new Error(`face atlas not ready within ${this.timeoutMs} ms`)), this.timeoutMs);
    try {
      const res = await fetch(this.base, { signal: this.abort.signal });
      if (!res.ok) throw new Error(`${this.manifestUrl}: HTTP ${res.status}`);
      const m = checkManifest(await res.json());
      if (this.disposed) return;
      this.setup(m);

      const first = m.cells[this.neutral];
      const lids = this.fetchStrip(first.blink.strip, 'first', false);
      const fromPage = await this.fromPoster(first.file);
      // Already on the page, and pinned below: this pose is never downloaded or decoded again.
      if (fromPage) this.cellLoads[this.neutral] = Promise.resolve();
      const bitmap = fromPage ?? (await this.fetchFrame(this.neutral));
      if (this.disposed) return bitmap.close();
      this.keep(this.neutral, bitmap);
      await lids;
      if (this.disposed) return;

      const canvas = document.createElement('canvas');
      // Opaque: the frames have no transparency, and the browser composites an opaque canvas faster.
      // Except with a drift: a frame drawn back leaves a strip of the canvas bare, and what is behind must show there.
      const ctx = canvas.getContext('2d', { alpha: !!this.drift });
      if (!ctx) throw new Error('no 2D canvas');
      this.canvas = canvas;
      this.ctx = ctx;
      container.append(canvas);
      this.resize(Math.round(canvas.getBoundingClientRect().width * (devicePixelRatio || 1)) || m.size);
      this.frame();
      if (this.shown < 0) throw new Error('face atlas: nothing to draw');
    } catch (err) {
      // A timeout aborts the downloads; say so rather than "aborted".
      const reason: unknown = this.abort.signal.aborted ? this.abort.signal.reason : undefined;
      this.dispose();
      throw reason instanceof Error ? reason : err;
    } finally {
      clearTimeout(timer);
    }

    this.watch();
    this.play();
    void this.loadTiers();
  }

  setState(state: AvatarState): void {
    if (state !== this.state) {
      this.director?.setState(state, this.clock());
      if (state === 'Responding') this.talkSince = this.clock();
    }
    this.state = state;
    // A conversation is on: the mouth will be needed.
    if (state !== 'Idle') this.prepareTalk();
  }

  setDrivers(d: AvatarDrivers | null): void {
    this.drivers = d;
  }

  /** Downloads the mouth patches (once), if they aren't in yet. Call when a conversation looks likely. */
  prepareTalk(): void {
    if (this.mouthsAsked || !this.manifest || this.disposed) return;
    this.mouthsAsked = true;
    void this.loadMouths();
  }

  /** Stops on a resting face: whatever the pose, eyes open and mouth shut (it may be cut off mid-word). */
  freeze(): void {
    this.frozen = true;
    this.stop();
    this.mixer?.reset();
    if (this.shown >= 0 && (this.shownBlink !== 0 || this.shownMouth[0] !== 0)) {
      this.shownBlink = 0;
      this.shownMouth[0] = 0;
      this.paint();
    }
  }

  resume(): void {
    this.frozen = false;
    this.play();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.abort.abort();
    this.observer?.disconnect();
    this.watcher?.disconnect();
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.frames?.clear();
    for (const s of this.strips) s?.close();
    for (const set of this.mouths) for (const b of set) b?.close();
    for (const b of this.brows) b?.close();
    this.strips = [];
    this.mouths = [];
    this.brows = [];
    this.blobs = [];
    this.shownBitmap = undefined;
    this.canvas?.remove();
  }

  /** The pose on screen, as "yaw,pitch" (for the lab and tests). */
  get cell(): string {
    const c = this.manifest?.cells[this.shown];
    return c ? `${c.yaw},${c.pitch}` : '';
  }

  /** What the mouth is doing, in words (for the lab's readout). */
  get mouth(): string {
    const m = this.manifest;
    const mixer = this.mixer;
    if (!m || !mixer) return '';
    const parts: string[] = [];
    for (let i = 0; i < mixer.count; i++) parts.push(`${m.talk.shapes[mixer.shapes[i]].id} ${mixer.weights[i].toFixed(2)}`);
    return `${mixer.familyName}  open ${mixer.open.toFixed(2)}  ${parts.join(' + ') || 'closed'}${this.mouthsLoaded ? '' : '  (patches not loaded)'}`;
  }

  /** Whether the mouth patches for every talking pose are in. */
  get mouthsLoaded(): boolean {
    return this.mouthReady.length > 0 && this.mouthReady.every(Boolean);
  }

  // ── Setup and loading ──────────────────────────────────────────────────────

  private setup(m: FaceManifest) {
    this.manifest = m;
    const n = m.cells.length;
    this.neutral = neutralIndex(m);
    this.blobs = new Array<Blob | undefined>(n).fill(undefined);
    this.cellLoads = new Array<Promise<void> | undefined>(n).fill(undefined);
    this.ready = new Uint8Array(n);
    this.decoding = new Uint8Array(n);
    this.strips = new Array<ImageBitmap | undefined>(m.blinks.length).fill(undefined);
    this.stripAsked = new Uint8Array(m.blinks.length);
    this.mouths = m.talk.cells.map(() => new Array<ImageBitmap | undefined>(m.talk.shapes.length).fill(undefined));
    this.mouthReady = m.talk.cells.map(() => false);
    this.brows = m.talk.cells.map(() => undefined);
    this.frames = new Lru<ImageBitmap>(this.maxDecoded, (key, bitmap) => {
      this.ready[key] = 0;
      this.stats.decoded--;
      bitmap.close();
    });
    this.frames.pin(this.neutral);
    this.picker = new CellPicker(m, this.tier);
    this.director = new GazeDirector(
      Math.max(0, ...m.talk.cells.map((t) => Math.abs(t.yaw))),
      undefined,
      Math.max(0, ...m.talk.cells.map((t) => Math.abs(t.pitch))),
    );
    this.director.setState(this.state, this.clock());
    this.mixer = new MouthMixer(m.talk.shapes);
  }

  /** The neutral frame from the poster image on the page, when that image is this very file (no second download). */
  private async fromPoster(file: string): Promise<ImageBitmap | undefined> {
    const img = this.poster;
    const m = this.manifest!;
    if (!img || !img.complete || img.naturalWidth !== m.size || img.naturalHeight !== m.size) return undefined;
    if (new URL(img.currentSrc || img.src, location.href).pathname !== this.url(file).pathname) return undefined;
    try {
      return await createImageBitmap(img);
    } catch {
      return undefined;
    }
  }

  /** Downloads and decodes a pose now (the first frame). */
  private async fetchFrame(i: number): Promise<ImageBitmap> {
    await this.fetchCell(i, 'first', false);
    const blob = this.blobs[i];
    if (!blob) throw new Error(`face atlas: ${this.manifest!.cells[i].file} did not load`);
    return createImageBitmap(blob);
  }

  private url(file: string): URL {
    const url = new URL(file, this.base);
    const hash = this.manifest?.hash;
    if (hash) url.searchParams.set('v', hash);
    return url;
  }

  private async fetchBlob(file: string, tier: keyof AtlasStats['bytes'], low: boolean): Promise<Blob | undefined> {
    try {
      // Low priority: the poses never compete with the page, the voice or the conversation.
      const init: RequestInit = low ? { signal: this.abort.signal, priority: 'low' } : { signal: this.abort.signal };
      const res = await fetch(this.url(file), init);
      if (!res.ok) return undefined;
      const blob = await res.blob();
      this.stats.bytes[tier] += blob.size;
      return blob;
    } catch {
      return undefined;
    }
  }

  /** Downloads a pose once; later calls share the same download. */
  private fetchCell(i: number, tier: keyof AtlasStats['bytes'], low = true): Promise<void> {
    return (this.cellLoads[i] ??= this.fetchBlob(this.manifest!.cells[i].file, tier, low).then((blob) => {
      if (!blob || this.disposed) return;
      this.blobs[i] = blob;
      this.arrivals++;
    }));
  }

  private async fetchStrip(i: number, tier: keyof AtlasStats['bytes'], low = true): Promise<void> {
    if (this.stripAsked[i] || this.disposed) return;
    this.stripAsked[i] = 1;
    const blob = await this.fetchBlob(this.manifest!.blinks[i].file, tier, low);
    if (!blob || this.disposed) return;
    try {
      const bitmap = await createImageBitmap(blob);
      if (this.disposed) return bitmap.close();
      this.strips[i] = bitmap;
    } catch {
      // A pose without eyelids just doesn't blink.
    }
  }

  private async loadTiers() {
    const m = this.manifest!;
    // With a limit on the gaze, only the poses within it: the others would never be shown.
    const limit = this.gazeLimit;
    await inOrder(loadOrder(m, 'coarse', limit), FETCHES, (i) =>
      Promise.all([this.fetchCell(i, 'coarse'), this.fetchStrip(m.cells[i].blink.strip, 'coarse')]),
    );
    this.mark('coarse');
    if (this.tier !== 'fine' || this.disposed) return;
    // A fine pose borrows the eyelids of a coarse one, which a limit may have left out above.
    await inOrder(loadOrder(m, 'fine', limit), FETCHES, (i) =>
      limit ? Promise.all([this.fetchCell(i, 'fine'), this.fetchStrip(m.cells[i].blink.strip, 'fine')]) : this.fetchCell(i, 'fine'),
    );
    this.mark('fine');
  }

  private async loadMouths() {
    const m = this.manifest!;
    // The pose it is most likely to speak from first.
    const away = (i: number) => Math.abs(m.talk.cells[i].yaw) + Math.abs(m.talk.cells[i].pitch);
    const order = m.talk.cells.map((_, i) => i).sort((a, b) => away(a) - away(b));
    for (const t of order) {
      const talk = m.talk.cells[t];
      // The talking poses themselves must be in, and stay decoded.
      await this.fetchCell(talk.cell, 'coarse', false);
      this.frames.pin(talk.cell);
      this.decode(talk.cell);
      let ok = true;
      await inOrder(
        m.talk.shapes.map((_, s) => s),
        FETCHES + 2,
        async (s) => {
          const blob = await this.fetchBlob(talk.mouths[m.talk.shapes[s].id], 'mouths', false);
          if (!blob || this.disposed) return void (ok = false);
          try {
            const bitmap = await createImageBitmap(blob);
            if (this.disposed) return bitmap.close();
            this.mouths[t][s] = bitmap;
          } catch {
            ok = false;
          }
        },
      );
      if (this.disposed) return;
      // The brow raise is a nicety: a pose speaks without it.
      if (talk.brow) {
        const blob = await this.fetchBlob(talk.brow.file, 'mouths', false);
        if (this.disposed) return;
        if (blob) {
          try {
            this.brows[t] = await createImageBitmap(blob);
          } catch {
            // No raise for this pose.
          }
        }
      }
      this.mouthReady[t] = ok;
    }
    if (this.mouthsLoaded) this.mark('mouths');
  }

  /** Records a finished tier on the canvas (data-tiers), for the lab and tests. */
  private mark(tier: string) {
    const canvas = this.canvas;
    if (!canvas || this.disposed) return;
    canvas.dataset.tiers = canvas.dataset.tiers ? `${canvas.dataset.tiers} ${tier}` : tier;
  }

  private decode(i: number) {
    if (this.ready[i] || this.decoding[i]) return;
    const blob = this.blobs[i];
    if (!blob) return;
    this.decoding[i] = 1;
    createImageBitmap(blob).then(
      (bitmap) => {
        this.decoding[i] = 0;
        if (this.disposed) return bitmap.close();
        this.keep(i, bitmap);
      },
      () => {
        this.decoding[i] = 0;
        this.blobs[i] = undefined;
      },
    );
  }

  private keep(i: number, bitmap: ImageBitmap) {
    this.ready[i] = 1;
    this.stats.decoded++;
    this.frames.set(i, bitmap);
  }

  /** Decodes the wanted pose and its neighbours, so the next step of a glance is ready before the gaze gets there. */
  private warm(cell: number) {
    const around = this.around;
    around.length = 0;
    neighbours(this.manifest!, cell, this.tier, around);
    this.decode(cell);
    for (let i = 0; i < around.length; i++) this.decode(around[i]);
  }

  // ── The loop ───────────────────────────────────────────────────────────────

  private watch() {
    const canvas = this.canvas!;
    document.addEventListener('visibilitychange', this.onVisibility);
    this.hidden = document.visibilityState === 'hidden';
    if (typeof IntersectionObserver === 'function') {
      this.watcher = new IntersectionObserver((entries) => {
        this.offscreen = !entries[entries.length - 1].isIntersecting;
        if (this.offscreen) this.stop();
        else this.play();
      });
      this.watcher.observe(canvas);
    }
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver((entries) => {
        const e = entries[entries.length - 1];
        const css = (e.contentBoxSize?.[0]?.inlineSize ?? e.contentRect.width) * (devicePixelRatio || 1);
        // The exact device-pixel size where the browser reports one that agrees with the layout
        // (it doesn't under DevTools' device emulation, where it ignores the emulated pixel ratio).
        const device = e.devicePixelContentBoxSize?.[0]?.inlineSize;
        const px = device !== undefined && Math.abs(device - css) <= 1 ? device : Math.round(css);
        if (px > 0) this.requestSize(px);
      });
      try {
        this.observer.observe(canvas, { box: 'device-pixel-content-box' });
      } catch {
        this.observer.observe(canvas);
      }
    }
  }

  private readonly onVisibility = () => {
    this.hidden = document.visibilityState === 'hidden';
    if (this.hidden) this.stop();
    else this.play();
  };

  private play() {
    if (this.raf || this.frozen || this.hidden || this.offscreen || this.disposed || !this.ctx) return;
    this.raf = requestAnimationFrame(this.tick);
  }

  private stop() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.last = Number.NaN;
  }

  private readonly tick = () => {
    this.raf = 0;
    if (this.frozen || this.hidden || this.offscreen || this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);
    const t0 = performance.now();
    this.frame();
    const ms = performance.now() - t0;
    const stats = this.stats;
    stats.frames++;
    stats.frameMs += ms;
    if (ms > stats.maxFrameMs) stats.maxFrameMs = ms;
  };

  /** One step of the face's life; redraws only if what it shows has changed. */
  private frame() {
    const m = this.manifest!;
    const now = this.clock();
    const dt = Number.isFinite(this.last) ? Math.min(250, Math.max(0, now - this.last)) : 16;
    this.last = now;

    const d = this.drivers;
    const ov = this.override;
    let level = 0;
    if (d) {
      try {
        level = d.level();
      } catch {
        level = 0;
      }
    }
    const motion = this.motion;
    motion.state = this.state;
    const pose = motion.update(now, level);
    const reduced = motion.reducedMotion;

    // Where to look.
    const director = this.director;
    director.update(now, pose.headYaw + pose.eyeYaw, pose.headPitch + pose.eyePitch, reduced);
    const spring = this.spring;
    const limit = this.gazeLimit;
    spring.step(dt, withinLimit(director.yaw, limit?.yaw), withinLimit(director.pitch, limit?.pitch));
    const yaw = ov.yaw ?? spring.yaw;
    const pitch = ov.pitch ?? spring.pitch;

    // What the mouth says.
    const speaking = this.state === 'Responding';
    let vis: ArrayLike<number> | null = ov.visemes;
    if (!vis && speaking && d) {
      try {
        vis = d.visemes ? d.visemes() : visemesFromArkit(d.weights(), this.arkitVis);
      } catch {
        vis = null;
      }
    }
    const mixer = this.mixer;
    // The voice's loudness lets stressed syllables open wider.
    const patches = mixer.update(vis, dt, speaking ? level : Number.NaN);
    const voiced = patches > 0 || mixer.open > CLOSED;

    // Which pose.
    const picker = this.picker;
    const manual = ov.yaw !== null || ov.pitch !== null;
    let want: number;
    if (manual) {
      this.talkLocked = false;
      want = ov.visemes ? picker.pickTalk(yaw, pitch) : picker.pick(yaw, pitch);
    } else if (speaking || voiced || ov.visemes) {
      if (!this.talkLocked) {
        // Glide to the talking poses along the grid; settle on one once there, or as soon as there is something to say.
        const c = m.cells[picker.pick(yaw, pitch)];
        const there = Math.abs(c.pitch) <= director.talkPitchReach && Math.abs(c.yaw) <= director.talkReach;
        if (voiced || there || now - this.talkSince > TALK_LOCK_MS) {
          this.talkLocked = true;
          this.talkCell = -1;
        }
      }
      want = this.talkLocked ? this.talkPose(yaw, pitch, now, voiced) : picker.current;
    } else {
      this.talkLocked = false;
      this.viaCell = -1;
      want = picker.pick(yaw, pitch);
    }

    if (want !== this.wanted || this.arrivals !== this.seenArrivals) {
      this.wanted = want;
      this.seenArrivals = this.arrivals;
      this.warm(want);
    }
    const cell = nearestReady(m, want, this.ready, this.shown);
    if (cell < 0) return;

    // Eyelids and mouth for that pose.
    const blink = Math.round(smoothstep(ov.blink ?? pose.blink) * 64);
    const talk = picker.talkIndex(cell);
    const canSpeak = talk >= 0 && this.mouthReady[talk];
    const next = this.nextMouth;
    let count = 0;
    if (canSpeak) {
      count = patches;
      for (let i = 0; i < count; i++) {
        next[1 + i * 2] = mixer.shapes[i];
        next[2 + i * 2] = Math.round(mixer.alphas[i] * 128);
      }
    }
    next[0] = count;

    // The brow: up on a stressed, open syllable, then down again.
    let brow = 0;
    if (canSpeak && this.brows[talk] && !reduced) {
      const emphasis = speaking ? Math.max(0, mixer.open - BROW_OPEN) * mixer.stress : 0;
      if (emphasis > BROW_TRIGGER && now >= this.browNext) {
        this.browUntil = now + BROW_HOLD_MS;
        this.browNext = now + BROW_GAP_MS;
      }
      const up = now < this.browUntil;
      this.brow += ((up ? 1 : 0) - this.brow) * (1 - Math.exp(-dt / (up ? BROW_RISE_MS : BROW_FALL_MS)));
      brow = Math.round(this.brow * 64);
    } else {
      this.brow = 0;
    }
    const browChanged = brow !== this.shownBrow;

    const shownMouth = this.shownMouth;
    let mouthChanged = false;
    for (let i = 0; i <= count * 2; i++) {
      if (next[i] !== shownMouth[i]) {
        mouthChanged = true;
        break;
      }
    }
    const blinkChanged = blink !== this.shownBlink;
    const resized = this.pendingPx > 0 && performance.now() - this.pendingAt >= RESIZE_SETTLE_MS;
    if (resized) this.resize(this.pendingPx);
    // A new pose (or a new canvas) is a whole new picture; otherwise only the mouth and the eyes can have changed.
    const everything = cell !== this.shown || resized;
    if (everything || mouthChanged || blinkChanged || browChanged) {
      if (cell !== this.shown) {
        const bitmap = this.frames.get(cell);
        if (!bitmap) return;
        if (this.shown >= 0 && this.shown !== this.neutral && picker.talkIndex(this.shown) < 0) this.frames.pin(this.shown, false);
        this.frames.pin(cell);
        this.shown = cell;
        this.shownBitmap = bitmap;
        if (this.canvas) this.canvas.dataset.cell = this.cell;
      }
      this.shownBlink = blink;
      this.shownTalk = talk;
      this.shownBrow = brow;
      for (let i = 0; i <= count * 2; i++) shownMouth[i] = next[i];
      if (everything) this.paint();
      else this.paintParts(mouthChanged, blinkChanged, browChanged);
    }

    this.sway(now, dt, pose.headRoll, level, speaking && !canSpeak, speaking, reduced);
  }

  /**
   * The talking pose for this gaze. A change of pose waits for the mouth to
   * close (a head that jumps mid-word is what gives a frame atlas away), and
   * then passes through the pose in between, if that one is decoded.
   */
  private talkPose(yaw: number, pitch: number, now: number, voiced: boolean): number {
    const m = this.manifest!;
    const picker = this.picker;
    if (this.talkCell < 0) {
      this.talkCell = picker.pickTalk(yaw, pitch);
      this.talkPending = Number.NaN;
      this.viaCell = -1;
      return this.talkCell;
    }
    // The picker's hysteresis starts from the pose being held.
    picker.current = this.talkCell;
    const target = picker.pickTalk(yaw, pitch);
    if (target !== this.talkCell) {
      if (!Number.isFinite(this.talkPending)) this.talkPending = now;
      if (!voiced || now - this.talkPending > TALK_SWAP_WAIT_MS) {
        const from = m.cells[this.talkCell];
        const to = m.cells[target];
        const between = this.tier === 'fine' && !voiced ? nearestCellExact(m, (from.yaw + to.yaw) / 2, (from.pitch + to.pitch) / 2) : -1;
        if (between >= 0 && this.ready[between]) {
          this.viaCell = between;
          this.viaUntil = now + TALK_VIA_MS;
        } else {
          this.viaCell = -1;
          if (between >= 0) this.decode(between);
        }
        this.talkCell = target;
        this.talkPending = Number.NaN;
      }
    } else {
      this.talkPending = Number.NaN;
    }
    if (this.viaCell >= 0) {
      if (voiced || now >= this.viaUntil || !this.ready[this.viaCell]) this.viaCell = -1;
      else return this.viaCell;
    }
    return this.talkCell;
  }

  /** Redraws the whole canvas from what it is showing now (also the lab's check that partial redraws left nothing stale). */
  redraw(): void {
    this.paint();
  }

  /**
   * Redraws only where the mouth and/or the eyelids are: the same drawing as
   * `paint()`, clipped to a whole-pixel box around them, so the result is
   * pixel for pixel what a full redraw would give at a fraction of the fill.
   */
  private paintParts(mouth: boolean, lids: boolean, brow = false) {
    const ctx = this.ctx;
    const m = this.manifest;
    if (!ctx || !m || this.shown < 0) return;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    if (mouth && this.shownTalk >= 0) {
      const t = m.talk.cells[this.shownTalk];
      x0 = t.x;
      y0 = t.y;
      x1 = t.x + t.w;
      y1 = t.y + t.h;
    }
    const raise = brow && this.shownTalk >= 0 ? m.talk.cells[this.shownTalk].brow : undefined;
    if (raise) {
      if (raise.x < x0) x0 = raise.x;
      if (raise.y < y0) y0 = raise.y;
      if (raise.x + raise.w > x1) x1 = raise.x + raise.w;
      if (raise.y + raise.h > y1) y1 = raise.y + raise.h;
    }
    if (lids) {
      const ref = m.cells[this.shown].blink;
      const strip = m.blinks[ref.strip];
      const x = strip.x + ref.dx;
      const y = strip.y + ref.dy;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x + strip.w > x1) x1 = x + strip.w;
      if (y + strip.h > y1) y1 = y + strip.h;
    }
    if (!(x1 > x0)) return this.paint();
    const s = this.scale;
    const size = ctx.canvas.width;
    // The pose is drawn back by its drift: so is the box.
    const off = drawOffset(m.cells[this.shown], this.drift, s, this.offset);
    // Whole device pixels, a little generous: the resampling filter reaches a pixel or two past a patch's edge.
    const left = Math.max(0, Math.floor((x0 + off.x) * s) - 2);
    const top = Math.max(0, Math.floor((y0 + off.y) * s) - 2);
    const right = Math.min(size, Math.ceil((x1 + off.x) * s) + 2);
    const bottom = Math.min(size, Math.ceil((y1 + off.y) * s) + 2);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(left, top, right - left, bottom - top);
    ctx.clip();
    ctx.setTransform(s, 0, 0, s, 0, 0);
    this.paint();
    ctx.restore();
  }

  /** Draws what `frame()` settled on. Allocation-free. */
  private paint() {
    const ctx = this.ctx;
    const m = this.manifest;
    const bitmap = this.shownBitmap;
    if (!ctx || !m || !bitmap) return;
    const t0 = performance.now();
    ctx.globalAlpha = 1;
    // Where the face lies on a picture of him, the pose is drawn back by its drift (so his shoulders
    // stay put) and the strip that leaves bare is cleared, for the picture behind to show.
    let ox = 0;
    let oy = 0;
    if (this.drift) {
      const off = drawOffset(m.cells[this.shown], this.drift, this.scale, this.offset);
      ox = off.x;
      oy = off.y;
      ctx.clearRect(0, 0, m.size, m.size);
    }
    ctx.drawImage(bitmap, ox, oy, m.size, m.size);

    // The mouth: patches in order, each at the alpha that leaves it its weight (atlas-core's sequentialAlphas).
    const mouth = this.shownMouth;
    if (mouth[0] > 0 && this.shownTalk >= 0) {
      const talk = m.talk.cells[this.shownTalk];
      const set = this.mouths[this.shownTalk];
      for (let i = 0; i < mouth[0]; i++) {
        const patch = set[mouth[1 + i * 2]];
        if (!patch) continue;
        ctx.globalAlpha = mouth[2 + i * 2] / 128;
        ctx.drawImage(patch, talk.x + ox, talk.y + oy);
      }
    }

    // The brow raise, over the forehead (it stops short of the eyes).
    if (this.shownBrow > 0 && this.shownTalk >= 0) {
      const raise = m.talk.cells[this.shownTalk].brow;
      const bitmap = this.brows[this.shownTalk];
      if (raise && bitmap) {
        ctx.globalAlpha = this.shownBrow / 64;
        ctx.drawImage(bitmap, raise.x + ox, raise.y + oy);
      }
    }

    // The eyelids, last.
    if (this.shownBlink > 0) {
      const ref = m.cells[this.shown].blink;
      const strip = m.blinks[ref.strip];
      const lids = this.strips[ref.strip];
      if (lids) {
        ctx.globalAlpha = this.shownBlink / 64;
        ctx.drawImage(lids, strip.x + ref.dx + ox, strip.y + ref.dy + oy);
      }
    }
    const ms = performance.now() - t0;
    const stats = this.stats;
    stats.draws++;
    stats.drawMs += ms;
    if (ms > stats.maxDrawMs) stats.maxDrawMs = ms;
  }

  /** Head roll, breathing and the nod: a CSS transform on the canvas, touched only when it changes visibly. */
  private sway(now: number, dt: number, roll: number, level: number, nodding: boolean, speaking: boolean, reduced: boolean) {
    const canvas = this.canvas;
    if (!canvas) return;
    let css = '';
    if (!reduced && !this.still) {
      if (!Number.isFinite(this.breatheFrom)) this.breatheFrom = now;
      const breath = 1 + BREATH * (0.5 - 0.5 * Math.cos(((now - this.breatheFrom) / BREATH_MS) * Math.PI * 2));
      // Talking with a mouth: the beat is the jaw's opening on stressed syllables; without one, the voice's level.
      const mixer = this.mixer;
      const lv = !speaking ? 0 : nodding ? Math.min(1, level * 3) : Math.max(0, mixer.open - 0.25) * mixer.stress * 1.6;
      this.nod += (lv - this.nod) * (1 - Math.exp(-dt / (lv > this.nod ? 90 : 220)));
      const nod = this.nod * (nodding ? NOD_NO_MOUTH : NOD_TALK);
      const r = Math.round(-roll * ROLL_GAIN * 40) / 40;
      const s = Math.round(breath * 2500) / 2500;
      const y = Math.round(nod * 20) / 20;
      if (r !== 0 || s !== 1 || y !== 0) css = `translateY(${y}%) rotate(${r}deg) scale(${s})`;
    }
    if (css !== this.transform) {
      this.transform = css;
      canvas.style.transform = css;
    }
  }

  // ── Size ───────────────────────────────────────────────────────────────────

  private requestSize(px: number) {
    if (px === this.px) {
      this.pendingPx = 0;
      return;
    }
    this.pendingPx = px;
    this.pendingAt = performance.now();
    // Nothing is animating (frozen under the outro, off screen): apply it now, or the canvas would stay stretched.
    if (!this.raf) {
      this.resize(px);
      this.paint();
    }
  }

  /** Matches the backing store to the canvas's size in device pixels (resizing clears it: paint afterwards). */
  private resize(devicePx: number) {
    const canvas = this.canvas;
    const ctx = this.ctx;
    const m = this.manifest;
    if (!canvas || !ctx || !m) return;
    this.pendingPx = 0;
    this.px = devicePx;
    const px = Math.max(32, Math.min(devicePx, m.size * MAX_UPSCALE));
    // Setting the size clears the canvas and resets the context, even to the same value.
    if (canvas.width !== px || canvas.height !== px) canvas.width = canvas.height = px;
    this.scale = px / m.size;
    ctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
  }
}

/** Index of the cell at (yaw, pitch) if that is exactly on the grid, else -1. */
function nearestCellExact(m: FaceManifest, yaw: number, pitch: number): number {
  const { yaw: y, pitch: p } = m.grid;
  if (yaw < y.min || yaw > y.max || pitch < p.min || pitch > p.max) return -1;
  if (!Number.isInteger((yaw - y.min) / y.step) || !Number.isInteger((pitch - p.min) / p.step)) return -1;
  const cols = (y.max - y.min) / y.step + 1;
  return ((pitch - p.min) / p.step) * cols + (yaw - y.min) / y.step;
}

/** Every pose for a mouse or trackpad; the coarse grid for touch screens and Save-Data. */
export function defaultTier(): Tier {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return 'coarse';
  return typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches ? 'fine' : 'coarse';
}

/** Runs `task` over `items` in order, at most `limit` at a time. */
async function inOrder<T>(items: readonly T[], limit: number, task: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
