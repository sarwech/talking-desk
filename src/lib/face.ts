/**
 * Build-time view of the frame atlas (public/face/, see scripts/face/README.md):
 * where its manifest is and which image the page should show before any script
 * runs. The browser side is src/scripts/talk/avatar-atlas.ts.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface FaceAtlas {
  /** URL of the manifest, as configured (talk.face in site.yaml). */
  manifest: string;
  /**
   * The atlas's neutral frame: the face's first paint, and the image the canvas
   * takes over from. Carries the atlas's hash, so it is the same request (and
   * cache entry) the canvas makes for that frame.
   */
  poster: string;
  /** Frames are size × size pixels. */
  size: number;
}

/** The atlas at `manifestPath` (a path under public/), or undefined (with a warning) when it isn't there or isn't usable. */
export function loadFaceAtlas(manifestPath: string, publicDir = path.join(process.cwd(), 'public')): FaceAtlas | undefined {
  if (!manifestPath) return undefined;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(publicDir, manifestPath), 'utf8')) as { version?: unknown; poster?: unknown; size?: unknown; hash?: unknown };
    if (m.version !== 1 || typeof m.poster !== 'string' || typeof m.size !== 'number') throw new Error('not a version 1 face manifest');
    const poster = new URL(m.poster, new URL(manifestPath, 'http://site.invalid'));
    if (typeof m.hash === 'string' && m.hash) poster.searchParams.set('v', m.hash);
    if (!fs.existsSync(path.join(publicDir, decodeURIComponent(poster.pathname)))) throw new Error(`poster ${poster.pathname} is missing`);
    return { manifest: manifestPath, poster: poster.pathname + poster.search, size: m.size };
  } catch (err) {
    console.warn(`[site] talk.face (${manifestPath}) can't be used, falling back to the photo: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
