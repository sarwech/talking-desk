/**
 * Builds the site once and runs the real server.mjs as a child process.
 *
 * The build goes to node_modules/.cache/talk-integration/ (not dist/), with a
 * copy of server.mjs (and the curtain's two files) next to it, so tests always
 * run the current sources and never clobber a dist/ someone else is serving.
 * Bare imports still resolve from the project's node_modules by walking up.
 *
 * The servers run with the curtain up (TEASER=off) whatever teaser.json says:
 * these are tests of the site behind it. A test of the curtain passes its own.
 *
 * INTEGRATION_SKIP_BUILD=1 reuses the last test build.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const BUILD_DIR = path.join(ROOT, 'node_modules/.cache/talk-integration');

export function buildOnce(): void {
  const entry = path.join(BUILD_DIR, 'dist/server/entry.mjs');
  if (!(process.env.INTEGRATION_SKIP_BUILD === '1' && fs.existsSync(entry))) {
    fs.rmSync(path.join(BUILD_DIR, 'dist'), { recursive: true, force: true });
    const r = spawnSync('npx', ['astro', 'build', '--outDir', path.join(BUILD_DIR, 'dist')], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
    });
    if (r.status !== 0) throw new Error(`astro build failed:\n${r.stdout}\n${r.stderr}`);
  }
  for (const file of ['server.mjs', 'teaser.mjs', 'teaser.json']) fs.copyFileSync(path.join(ROOT, file), path.join(BUILD_DIR, file));
}

export interface RunningServer {
  url: string;
  port: number;
  /** Every line the server printed (stdout + stderr). */
  logs: string[];
  /** Parsed `{scope:'talk', …}` log events. */
  events: () => Array<Record<string, unknown>>;
  child: ChildProcess;
  /** SIGTERM, then resolves with the exit code. */
  stop: () => Promise<number | null>;
}

/** Variables the sandbox (or a developer's shell) may set that must not leak into the server under test. */
const SCRUB = /^(ANTHROPIC_|CLAUDE_|ELEVENLABS_|CUSTOM_LLM_|SESSION_SECRET|SITE_ORIGINS|TALK_|JOURNAL_|TEASER|PORT$|HOST$)/;

export async function startServer(port: number, env: Record<string, string>): Promise<RunningServer> {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SCRUB.test(k))) as Record<string, string>;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: BUILD_DIR,
    env: { ...base, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1', TEASER: 'off', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs: string[] = [];
  const collect = (chunk: Buffer) => logs.push(...chunk.toString('utf8').split('\n').filter(Boolean));
  child.stdout!.on('data', collect);
  child.stderr!.on('data', collect);
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));

  const url = `http://127.0.0.1:${port}`;
  const startedAt = Date.now();
  while (true) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${logs.join('\n')}`);
    try {
      if ((await fetch(`${url}/healthz`)).ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() - startedAt > 15_000) throw new Error(`server didn't start:\n${logs.join('\n')}`);
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    url,
    port,
    logs,
    child,
    events: () =>
      logs.flatMap((line) => {
        try {
          const e = JSON.parse(line);
          return e && e.scope === 'talk' ? [e] : [];
        } catch {
          return [];
        }
      }),
    stop: async () => {
      if (child.exitCode === null) {
        const t = Date.now();
        child.kill('SIGTERM');
        // server.mjs force-closes after 10 s; never let a stuck child hang the suite.
        const kill = setTimeout(() => child.kill('SIGKILL'), 12_000);
        const code = await exited;
        clearTimeout(kill);
        if (Date.now() - t > 3000) console.warn(`[harness] server on ${port} took ${Date.now() - t} ms to stop`);
        return code;
      }
      return exited;
    },
  };
}

/** NDJSON body → objects. */
export async function ndjson(res: Response): Promise<Array<Record<string, unknown>>> {
  const text = await res.text();
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** SSE body → parsed `data:` payloads (the final "[DONE]" stays a string). */
export function sseEvents(text: string): Array<Record<string, any> | '[DONE]'> {
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      if (!block.startsWith('data: ')) throw new Error(`not an SSE data block: ${block.slice(0, 80)}`);
      const data = block.slice(6);
      return data === '[DONE]' ? '[DONE]' : JSON.parse(data);
    });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
