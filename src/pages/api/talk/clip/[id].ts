/**
 * GET /api/talk/clip/<id>: a sentence's clip (MP4) from the video face's store
 * (src/lib/talk/video.ts). Addressed by what made it, so it never changes: it
 * may be kept for good. Byte ranges are served, as Safari asks for them.
 *
 * Only clips the server made are here; there is no listing, and an id is a
 * hash nobody can guess from the words without the voice and model.
 */
import fs from 'node:fs/promises';
import type { APIRoute } from 'astro';
import { json, methodNotAllowed } from '../../../../lib/talk/http';
import { runtime } from '../../../../lib/talk/runtime';
import { CLIP_ID } from '../../../../lib/talk/video';

export const prerender = false;

export const GET: APIRoute = async ({ params, request }) => {
  const id = params.id ?? '';
  if (!CLIP_ID.test(id)) return json(404, { reason: 'unknown' });
  const { video } = runtime();
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(video.store.clipPath(id));
  } catch {
    return json(404, { reason: 'unknown' });
  }
  const headers: Record<string, string> = {
    'content-type': 'video/mp4',
    'cache-control': 'public, max-age=31536000, immutable',
    'accept-ranges': 'bytes',
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
  if (range && (range[1] || range[2])) {
    const size = bytes.length;
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    return new Response(new Uint8Array(bytes.subarray(start, end + 1)), { status: 206, headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
  }
  return new Response(new Uint8Array(bytes), { status: 200, headers: { ...headers, 'content-length': String(bytes.length) } });
};

export const HEAD: APIRoute = (context) => GET(context);

export const ALL: APIRoute = () => methodNotAllowed(['GET', 'HEAD']);
