/**
 * Runs the browser checks (test/e2e/*.e2e.mjs) one after another, against one build of the site
 * made with the tests' persona (test/fixtures/persona), as the unit and integration tests see it:
 * the checks that name things (his job, a book, a link) describe that persona, not yours.
 *
 *   npm run test:e2e                          # build, then every suite
 *   npm run test:e2e -- journal,office        # build, then only these suites
 *   E2E_SKIP_BUILD=1 npm run test:e2e         # reuse the last build
 *   E2E_ONLINE=1 npm run test:e2e             # the radio against the real podcast feeds
 *
 * The build goes to node_modules/.cache/e2e-build/dist (not dist/), with a copy of server.mjs and
 * the curtain's two files beside it, like the integration tests' (test/integration/harness.ts): the
 * checks run the current sources and never touch a dist/ someone else is serving. Each suite starts
 * its own server there, on a port of its own, and saves what it writes under test-results/.
 *
 * What the template doesn't ship (his face's frames, the video face, the ready-made answers, the
 * book covers, his portrait) is checked only where it is there; elsewhere the suites say SKIP and why.
 * Nothing outside this machine is reached: the radio runs --offline (its stations off air, and the
 * checks that need a real feed say SKIP) unless E2E_ONLINE=1. Exits non-zero if any suite fails.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BUILD_DIR = path.join(ROOT, 'node_modules/.cache/e2e-build');
const PERSONA = path.join(ROOT, 'test/fixtures/persona');
/** Quickest first; the office is the long one. */
const SUITES = ['teaser', 'loops', 'radio', 'video', 'voice', 'journal', 'office'];

// The browser: Playwright is a dev dependency, its Chromium a separate download, once.
{
  const { chromium } = createRequire(import.meta.url)('playwright');
  if (!fs.existsSync(chromium.executablePath())) {
    console.error('e2e: no browser for Playwright yet. Once: npx playwright install chromium');
    process.exit(1);
  }
}

const asked = process.argv.slice(2).flatMap((a) => a.split(',')).filter(Boolean);
const unknown = asked.filter((s) => !SUITES.includes(s));
if (unknown.length) {
  console.error(`no such suite: ${unknown.join(', ')} (there are ${SUITES.join(', ')})`);
  process.exit(2);
}
const suites = asked.length ? SUITES.filter((s) => asked.includes(s)) : SUITES;
/** Each suite's own flags, beyond where the build is and where its output goes. */
const FLAGS = { radio: process.env.E2E_ONLINE === '1' ? [] : ['--offline'] };

// ── The build ────────────────────────────────────────────────────────────────

const entry = path.join(BUILD_DIR, 'dist/server/entry.mjs');
if (process.env.E2E_SKIP_BUILD === '1' && fs.existsSync(entry)) {
  console.log(`e2e: reusing the build in ${path.relative(ROOT, BUILD_DIR)}`);
} else {
  console.log(`e2e: building the site with the tests' persona (${path.relative(ROOT, PERSONA)}) into ${path.relative(ROOT, BUILD_DIR)}/dist`);
  fs.rmSync(path.join(BUILD_DIR, 'dist'), { recursive: true, force: true });
  const r = spawnSync('npx', ['astro', 'build', '--outDir', path.join(BUILD_DIR, 'dist')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PERSONA_DIR: PERSONA, ASTRO_TELEMETRY_DISABLED: '1' },
  });
  if (r.status !== 0) {
    console.error(`astro build failed:\n${r.stdout}\n${r.stderr}`);
    process.exit(1);
  }
}
for (const file of ['server.mjs', 'teaser.mjs', 'teaser.json']) fs.copyFileSync(path.join(ROOT, file), path.join(BUILD_DIR, file));

// ── The suites ───────────────────────────────────────────────────────────────

/** Runs one suite, its output passed through as it comes, and counts its PASS, FAIL and SKIP lines. */
function run(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const counts = { pass: 0, fail: 0, skip: 0 };
    const child = spawn(process.execPath, [path.join(ROOT, `test/e2e/${name}.e2e.mjs`), '--dir', BUILD_DIR, '--out', path.join(ROOT, `test-results/${name}-e2e`), ...(FLAGS[name] ?? [])], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let rest = '';
    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        const m = /^(PASS|FAIL|SKIP)\b/.exec(line);
        if (m) counts[m[1].toLowerCase()]++;
      }
    });
    child.on('close', (code) => resolve({ name, code, ...counts, seconds: Math.round((Date.now() - started) / 1000) }));
  });
}

const results = [];
for (const name of suites) {
  console.log(`\n━━ ${name} ${'━'.repeat(Math.max(0, 70 - name.length))}\n`);
  results.push(await run(name));
}

console.log('\n━━ e2e summary ━━');
for (const r of results) {
  const verdict = r.code === 0 ? 'ok  ' : 'FAIL';
  console.log(`${verdict}  ${r.name.padEnd(8)} ${String(r.pass).padStart(4)} passed, ${String(r.fail).padStart(3)} failed, ${String(r.skip).padStart(3)} skipped  (${r.seconds} s${r.code === 0 ? '' : `, exit ${r.code}`})`);
}
const bad = results.filter((r) => r.code !== 0);
console.log(bad.length ? `\n${bad.length} suite(s) failed: ${bad.map((r) => r.name).join(', ')}` : '\nall suites passed');
process.exit(bad.length ? 1 : 0);
