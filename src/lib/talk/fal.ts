/**
 * A small client for fal's queue API, for the talking-head clips (video.ts).
 * Server only: FAL_KEY never leaves the server, and the browser never talks
 * to fal.
 *
 *   upload:  POST https://rest.alpha.fal.ai/storage/upload/initiate → PUT the bytes → a file URL
 *   run:     POST https://queue.fal.run/<endpoint> → poll its status_url → GET its response_url
 *
 * Inputs must be URLs (fal refuses data: URIs longer than 2,083 characters),
 * so each sentence's audio is uploaded first.
 */

export interface FalOptions {
  key: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** How often to ask whether the job is done. */
  pollMs?: number;
  /** Give up after this long (the job may still finish, and is then billed). */
  timeoutMs?: number;
}

export class FalError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'FalError';
  }
}

const UPLOAD_INIT = 'https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3';
const QUEUE = 'https://queue.fal.run';

async function call<T>(opts: FalOptions, url: string, init: RequestInit = {}): Promise<T> {
  const res = await (opts.fetchImpl ?? fetch)(url, {
    ...init,
    headers: { authorization: `Key ${opts.key}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: opts.signal,
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new FalError(`fal ${res.status} from ${url.split('?')[0]}: ${detail}`, res.status);
  }
  return (await res.json()) as T;
}

/** Puts bytes on fal's storage and returns their URL. */
export async function falUpload(opts: FalOptions, bytes: Uint8Array, contentType: string, fileName: string): Promise<string> {
  const init = await call<{ upload_url: string; file_url: string }>(opts, UPLOAD_INIT, {
    method: 'POST',
    body: JSON.stringify({ content_type: contentType, file_name: fileName }),
  });
  const put = await (opts.fetchImpl ?? fetch)(init.upload_url, { method: 'PUT', body: bytes as Uint8Array<ArrayBuffer>, headers: { 'content-type': contentType }, signal: opts.signal });
  if (!put.ok) throw new FalError(`fal upload ${put.status}`, put.status);
  return init.file_url;
}

export interface FalRun<T> {
  result: T;
  /** Waiting for a machine, then working (ms). */
  queueMs: number;
  runMs: number;
}

/** Runs one job on fal's queue and waits for its result. */
export async function falRun<T>(endpoint: string, input: Record<string, unknown>, opts: FalOptions): Promise<FalRun<T>> {
  const started = Date.now();
  const job = await call<{ status_url: string; response_url: string }>(opts, `${QUEUE}/${endpoint}`, { method: 'POST', body: JSON.stringify(input) });
  const timeout = opts.timeoutMs ?? 120_000;
  const poll = opts.pollMs ?? 400;
  let running: number | undefined;
  for (;;) {
    const status = await call<{ status: string }>(opts, job.status_url);
    if (status.status === 'IN_PROGRESS') running ??= Date.now();
    if (status.status === 'COMPLETED') break;
    if (status.status !== 'IN_QUEUE' && status.status !== 'IN_PROGRESS') throw new FalError(`fal job ${status.status}`);
    if (Date.now() - started > timeout) throw new FalError('fal job timed out');
    await sleep(poll, opts.signal);
  }
  const done = Date.now();
  const result = await call<T>(opts, job.response_url);
  return { result, queueMs: (running ?? done) - started, runMs: done - (running ?? done) };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error('aborted'));
      },
      { once: true },
    );
  });
}
