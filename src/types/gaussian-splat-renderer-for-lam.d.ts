// gaussian-splat-renderer-for-lam@0.0.9-alpha.2 ships no types, and its
// package.json `main` points at a file that isn't in the tarball, so
// TypeScript can't resolve it at all. This covers what avatar-lam.ts uses,
// recovered from the bundle's source map (src/render.ts, src/Viewer.js).
// Members marked "internal" are private in the source; they're typed here
// only as far as avatar-lam.ts reaches into them.

declare module 'gaussian-splat-renderer-for-lam' {
  /** TYVoiceChatState in the source; not exported, so pass the plain strings. */
  export type ChatState = 'Idle' | 'Listening' | 'Thinking' | 'Responding';

  export interface GaussianSplatRendererOptions {
    /** Polled every frame; picks the body/head animation clips. */
    getChatState?: () => ChatState | string;
    /**
     * Polled every frame, before the animation mixer runs. ARKit blendshape
     * name → weight. The renderer scales the returned values in place, so
     * every key must be rewritten each frame (or a new object returned).
     */
    getExpressionData?: () => Record<string, number> | null;
    loadProgress?: (progress: number) => void;
    downloadProgress?: (progress: number) => void;
    /** '0xRRGGBB'. ('#RRGGBB' passes the renderer's check but then parses as NaN.) */
    backgroundColor?: string;
    /** Clear alpha, 0 (the default) to 1. The canvas has an alpha channel, so 0 is see-through. */
    alpha?: number;
  }

  /** three.js (r173, bundled) objects, as far as they're used. */
  export interface Quaternion {
    x: number;
    y: number;
    z: number;
    w: number;
    copy(q: Quaternion): this;
    multiply(q: Quaternion): this;
    premultiply(q: Quaternion): this;
    invert(): this;
    setFromAxisAngle(axis: { x: number; y: number; z: number }, angle: number): this;
  }

  export interface Bone {
    name: string;
    quaternion: Quaternion;
    parent: Bone | null;
    /** Updates the world matrices of it and its ancestors first. */
    getWorldQuaternion(target: Quaternion): Quaternion;
  }

  export interface AnimationMixer {
    timeScale: number;
    update(deltaSeconds: number): AnimationMixer;
  }

  export interface OrbitControls {
    enabled: boolean;
    stopListenToKeyEvents?(): void;
  }

  export interface WebGLRenderer {
    setClearColor(color: number, alpha?: number): void;
    setPixelRatio(ratio: number): void;
    getPixelRatio(): number;
    setSize(width: number, height: number): void;
  }

  /** The internal Viewer; only the members we touch. */
  export interface GaussianSplatViewer {
    /** Cancels the render loop, leaving the last frame on the canvas. */
    stop(): void;
    selfDrivenModeRunning?: boolean;
    useFlame?: boolean;
    renderer?: WebGLRenderer | null;
    /** Built-in orbit controls on the canvas, plus arrow keys on window. */
    perspectiveControls?: OrbitControls | null;
    orthographicControls?: OrbitControls | null;
    /** SceneRevealMode: 0 default (fade in), 1 gradual, 2 instant. Read every frame. */
    sceneRevealMode?: number;
    skinModel?: { skeleton?: { bones: Bone[] } } | null;
  }

  export class GaussianSplatRenderer {
    /** The one canvas every renderer draws into. */
    static _canvas: HTMLCanvasElement;
    /**
     * Downloads and unpacks the avatar zip, then starts rendering into a canvas
     * appended to `container`. Resolves to undefined (after console.error) on
     * failure. Not a real singleton: every call creates a new renderer, but all
     * of them share one static canvas, so call it once per page.
     */
    static getInstance(
      container: HTMLElement,
      assetPath: string,
      options?: GaussianSplatRendererOptions,
    ): Promise<GaussianSplatRenderer | undefined>;
    /** Internal; needed to freeze the frame. */
    viewer: GaussianSplatViewer | undefined;
    /** Internal; plays the Idle/Listening/Thinking/Responding clips on the skeleton. */
    mixer: AnimationMixer | undefined;
    dispose(): void;
    disposeModel(): void;
    getCamera(): unknown;
    /** Starts the render loop (requestAnimationFrame). */
    render(): void;
  }
}
