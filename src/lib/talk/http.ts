/**
 * Small helpers shared by the talk API routes: uncached JSON responses,
 * origin and secret checks, and size-limited bodies.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export const NO_STORE = 'no-store';

export function json(status: number, body: unknown, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set('content-type', 'application/json; charset=utf-8');
  h.set('cache-control', NO_STORE);
  return new Response(JSON.stringify(body), { status, headers: h });
}

export function methodNotAllowed(allow: string[]): Response {
  return json(405, { reason: 'method' }, { allow: allow.join(', ') });
}

function normalOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * True when the request's Origin is in `allowed`. Browsers send Origin on every
 * POST (same-origin included), so a missing one means a non-browser client;
 * pass `optional` only for server-to-server routes.
 */
export function originAllowed(request: Request, allowed: string[], opts: { optional?: boolean } = {}): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return !!opts.optional;
  return allowed.includes(normalOrigin(origin));
}

/** HTTPS as the visitor sees it: the host's proxy usually terminates TLS, so trust the allowed Origin or the proxy's header. */
export function isHttps(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (origin) return normalOrigin(origin).startsWith('https://');
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return proto === 'https' || new URL(request.url).protocol === 'https:';
}

export type BytesBody = { ok: true; bytes: Uint8Array } | { ok: false; response: Response };
export type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

/** A body must keep arriving (no gap longer than `idleMs`) and be complete within `totalMs`. */
export interface ReadLimits {
  idleMs?: number;
  totalMs?: number;
}
const READ_IDLE_MS = 10_000;
const READ_TOTAL_MS = 30_000;

/**
 * Reads a body of at most `maxBytes`, answering 413/400 itself. A sender that
 * stalls or trickles is given up on (408) instead of being buffered for as
 * long as the server would hold the connection.
 */
export async function readBytes(request: Request, maxBytes: number, limits: ReadLimits = {}): Promise<BytesBody> {
  const tooLarge = (): BytesBody => ({ ok: false, response: json(413, { reason: 'too_large' }) });
  const bad = (): BytesBody => ({ ok: false, response: json(400, { reason: 'bad_request' }) });

  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge();
  if (!request.body) return bad();

  const reader = request.body.getReader();
  const idleMs = limits.idleMs ?? READ_IDLE_MS;
  const until = Date.now() + (limits.totalMs ?? READ_TOTAL_MS);
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    while (true) {
      const wait = Math.min(idleMs, until - Date.now());
      const stalled = new Promise<'stalled'>((resolve) => (timer = setTimeout(() => resolve('stalled'), Math.max(0, wait))));
      const read = reader.read();
      read.catch(() => {}); // once we've stopped waiting, its failure is nobody's
      const step = await Promise.race([read, stalled]);
      clearTimeout(timer);
      if (step === 'stalled') {
        // Stop reading: what was buffered goes with this request. If the sender never finishes,
        // the server's request timeout (server.mjs) closes the connection.
        reader.cancel().catch(() => {});
        return { ok: false, response: json(408, { reason: 'timeout' }) };
      }
      if (step.done) break;
      size += step.value.byteLength;
      if (size > maxBytes) {
        reader.cancel().catch(() => {});
        return tooLarge();
      }
      chunks.push(step.value);
    }
  } catch {
    // The adapter's own limit, or the client went away mid-body.
    return bad();
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, bytes: Buffer.concat(chunks) };
}

/** Reads and parses a JSON body of at most `maxBytes`, answering 413/408/400 itself. */
export async function readJson(request: Request, maxBytes: number): Promise<JsonBody> {
  const body = await readBytes(request, maxBytes);
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(Buffer.from(body.bytes).toString('utf8')) };
  } catch {
    return { ok: false, response: json(400, { reason: 'bad_request' }) };
  }
}

/** Timing-safe `Authorization: Bearer <secret>` check. Hashing first makes lengths equal. */
export function bearerMatches(header: string | null, secret: string | undefined): boolean {
  if (!secret || !header) return false;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  if (!match) return false;
  const given = createHash('sha256').update(match[1]).digest();
  const expected = createHash('sha256').update(secret).digest();
  return timingSafeEqual(given, expected);
}

/** Astro's clientAddress getter throws when the adapter can't tell; the quota then keys on X-Forwarded-For alone. */
export function socketAddress(context: { clientAddress: string }): string | undefined {
  try {
    return context.clientAddress;
  } catch {
    return undefined;
  }
}

const encoder = new TextEncoder();

export function ndjsonLine(value: unknown): Uint8Array {
  return encoder.encode(`${JSON.stringify(value)}\n`);
}

export function encodeText(text: string): Uint8Array {
  return encoder.encode(text);
}

export function logEvent(e: object): void {
  console.log(JSON.stringify({ scope: 'talk', ...e }));
}
