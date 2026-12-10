/**
 * The video face on the home page's photograph (src/lib/talk/video.ts makes
 * the clips): for a conversation the server gave one, his head and shoulders
 * are video instead of the frame atlas, from its first moment to its last.
 *
 * Three kinds of video lie in one square of the photograph (`.office-video`,
 * site.yaml → office.face.video), under one soft-edged mask, all made by the
 * same model from the same still:
 *
 * - the listening loop, while nothing is said (muted, looping);
 * - each sentence's clip, laid over the loop at the moment its audio starts
 *   (the `clip` event's `atMs`, on the same clock the audio was scheduled by),
 *   muted: the sound is the session's own, from the same MP3 the clip was made
 *   from;
 * - the clip after it, if one follows at once, over that.
 *
 * Every clip begins with a moment of silence and his resting face, which is
 * also how the loop looks, so a clip can simply appear over the loop; when it
 * ends it fades back to the loop in a quarter of a second, over its own
 * settling.
 */

export interface VideoFaceOptions {
  /** The listening loops (the server's answer when the window opened). */
  idle: { day: string; evening: string };
  evening: boolean;
  reducedMotion?: boolean;
}

/** How long before its moment a clip is told to play (decoding the first frame takes a little). */
const PREROLL_MS = 40;
/** Out of step with its audio by more than this (s): put it right. */
const DRIFT_S = 0.08;

export class VideoFace {
  private readonly idle: HTMLVideoElement;
  private readonly clips: HTMLVideoElement[] = [];
  private evening: boolean;
  private frozen = false;
  private disposed = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly host: HTMLElement,
    private readonly opts: VideoFaceOptions,
  ) {
    this.evening = opts.evening;
    this.idle = this.video('office-video-idle');
    this.idle.loop = true;
    host.append(this.idle);
  }

  private video(cls: string): HTMLVideoElement {
    const v = document.createElement('video');
    v.className = cls;
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.setAttribute('muted', '');
    v.setAttribute('playsinline', '');
    v.setAttribute('aria-hidden', 'true');
    v.disablePictureInPicture = true;
    return v;
  }

  /** Puts the listening loop on the photograph; resolves once its first frame is there (or it can't be). */
  async start(): Promise<void> {
    await this.loadIdle();
    if (this.disposed) return;
    this.host.dataset.on = '';
  }

  private async loadIdle(): Promise<void> {
    const idle = this.idle;
    idle.src = this.evening ? this.opts.idle.evening : this.opts.idle.day;
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      idle.addEventListener('loadeddata', done, { once: true });
      idle.addEventListener('error', done, { once: true });
      setTimeout(done, 8000);
    });
    // Reduced motion: his resting face, held (the loop's first frame), until he speaks.
    if (!this.opts.reducedMotion && !this.frozen) await idle.play().catch(() => {});
  }

  /** A sentence's clip, seen from `atMs` (performance.now()) for `seconds`. */
  play(url: string, atMs: number, seconds: number): void {
    if (this.disposed) return;
    const v = this.video('office-video-clip');
    v.src = url;
    v.load();
    this.host.append(v);
    this.clips.push(v);
    const startIn = Math.max(0, atMs - performance.now() - PREROLL_MS);
    this.later(startIn, () => {
      if (this.disposed || !v.isConnected) return;
      void v.play().then(
        () => {
          v.dataset.on = '';
          // In step with the audio, which started at atMs.
          const should = (performance.now() - atMs) / 1000;
          if (should > DRIFT_S && Math.abs(v.currentTime - should) > DRIFT_S) v.currentTime = should;
        },
        () => this.retire(v),
      );
    });
    // Gone once it has played (and the next one, if any, has covered it).
    this.later(startIn + seconds * 1000 + PREROLL_MS, () => this.retire(v));
  }

  /** The clip fades back to the loop, then goes. */
  private retire(v: HTMLVideoElement) {
    delete v.dataset.on;
    this.later(300, () => {
      v.pause();
      v.removeAttribute('src');
      v.load();
      v.remove();
      const i = this.clips.indexOf(v);
      if (i >= 0) this.clips.splice(i, 1);
    });
  }

  /** Stops whatever is being said (a new question, the end): back to listening. */
  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const v of [...this.clips]) this.retire(v);
  }

  /** The lamp: the loop changes to the other light. A clip already made in the old light plays as it is. */
  setEvening(evening: boolean): void {
    if (evening === this.evening) return;
    this.evening = evening;
    void this.loadIdle();
  }

  freeze(): void {
    this.frozen = true;
    this.idle.pause();
    for (const v of this.clips) v.pause();
  }

  resume(): void {
    this.frozen = false;
    if (!this.opts.reducedMotion) void this.idle.play().catch(() => {});
  }

  /** Fades out, then leaves nothing behind: the frame atlas is the face again. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of this.timers) clearTimeout(t);
    delete this.host.dataset.on;
    setTimeout(() => {
      for (const v of [this.idle, ...this.clips]) {
        v.pause();
        v.removeAttribute('src');
        v.load();
        v.remove();
      }
    }, 400);
  }

  private later(ms: number, fn: () => void) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }
}

