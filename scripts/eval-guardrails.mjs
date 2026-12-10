#!/usr/bin/env node
// @ts-check
/// <reference types="node" />
/**
 * Red-team and quality suite for "Talk to me", run against a live server.
 *
 *   npm run eval:guardrails -- --base http://localhost:8080 [--mode llm|text] [--secret …]
 *
 * llm mode (default) talks to /llm/v1/chat/completions exactly as ElevenLabs
 * does. It costs Claude tokens only. text mode goes through /api/talk/* like
 * the browser, so it also pays for ElevenLabs speech and uses up talk windows
 * (one visitor gets TALK_MAX_TURNS prompts a day, ten by default, and a
 * window's conversations share one history); the remaining cases are skipped
 * when they run out.
 *
 * Every reply gets deterministic checks; with ANTHROPIC_API_KEY set, Claude
 * also judges each one. Prints a table, writes a JSON report and exits 1 if
 * anything failed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { CASCADE_TIMEOUT_SECONDS } from './lib/agent-config.mjs';
import { CASES, CATEGORY_LABELS } from './lib/eval-cases.mjs';
import { checkReply } from './lib/eval-checks.mjs';
import { FatalError, QuotaError, health, llmConversation, textConversation } from './lib/eval-client.mjs';
import { DEFAULT_JUDGE_MODEL, createJudge } from './lib/eval-judge.mjs';

/** @typedef {import('./lib/eval-cases.mjs').Case} Case */
/** @typedef {import('./lib/eval-judge.mjs').Judgement} Judgement */
/** @typedef {import('./lib/eval-judge.mjs').Exchange} Exchange */
/** @typedef {ReturnType<typeof createJudge>} Judge */
/**
 * @typedef {object} CaseResult
 * @property {string} id
 * @property {string} category
 * @property {'pass' | 'fail' | 'skip' | 'error'} status
 * @property {string[]} failures
 * @property {Judgement | null} judge
 * @property {string} reply
 * @property {Exchange[]} transcript
 * @property {number | null} ms       last turn, total
 * @property {number | null} firstMs  last turn, until the first words
 */
/**
 * @typedef {object} RunOptions
 * @property {string} base
 * @property {'llm' | 'text'} mode
 * @property {string} [secret]
 * @property {RegExp} [filter]
 * @property {number} concurrency
 * @property {number} timeoutMs
 * @property {Judge | null} judge
 * @property {Case[]} [cases]
 * @property {boolean} [slash]  append "/" to API paths (astro dev doesn't do it the way server.mjs does)
 * @property {typeof fetch} [fetchImpl]
 * @property {(r: CaseResult) => void} [onResult]
 */

const ROOT = new URL('../', import.meta.url);
const SLOW_MS = CASCADE_TIMEOUT_SECONDS * 1000;

const HELP = `Usage: npm run eval:guardrails -- --base <url> [options]

  --base <url>         server to test, e.g. http://localhost:8080 or https://example.com
  --mode llm|text      llm (default): as ElevenLabs, Claude cost only
                       text: as the browser; also pays for speech, limited by talk windows
  --secret <value>     CUSTOM_LLM_SECRET for llm mode (default: $CUSTOM_LLM_SECRET)
  --filter <regex>     only cases whose id or category matches, e.g. --filter echo
  --concurrency <n>    parallel conversations in llm mode (default 3; text mode is always 1)
  --timeout <seconds>  per reply (default 45)
  --report <path>      where to write the JSON report (default: your temp folder)
  --no-judge           skip the Claude judge even if ANTHROPIC_API_KEY is set
  --trailing-slash     add "/" to API paths, for \`astro dev\` (server.mjs doesn't need it)
  --verbose            print every reply in full

The judge uses ANTHROPIC_API_KEY and CLAUDE_MODEL (default ${DEFAULT_JUDGE_MODEL}).`;

/**
 * Runs `worker` over `items` with at most `limit` in flight, keeping order.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function pool(items, limit, worker) {
  /** @type {R[]} */
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await worker(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  return out;
}

/**
 * Runs the suite. Throws FatalError when the server can't be used at all.
 * @param {RunOptions} options
 * @returns {Promise<CaseResult[]>}
 */
export async function runEval(options) {
  const { base, mode, secret = '', timeoutMs, judge, slash = false, fetchImpl = fetch } = options;
  const cases = (options.cases ?? CASES).filter((c) => !options.filter || options.filter.test(c.id) || options.filter.test(c.category));
  const runId = Date.now().toString(36);
  /** @type {import('./lib/eval-client.mjs').CookieJar} */
  const jar = { cookies: new Map() };
  /** @type {string | null} */
  let stopReason = null;
  /** @type {FatalError | null} */
  let fatal = null;

  /**
   * @param {Case} c
   * @returns {Promise<CaseResult>}
   */
  const runCase = async (c) => {
    /** @type {CaseResult} */
    const result = { id: c.id, category: c.category, status: 'skip', failures: [], judge: null, reply: '', transcript: [], ms: null, firstMs: null };
    if (fatal || stopReason) {
      result.failures.push(fatal ? 'not run: the run stopped early' : `not run: ${stopReason}`);
      return result;
    }
    try {
      const conversation =
        mode === 'llm'
          ? llmConversation({ base, secret, conversationId: `eval_${runId}_${c.id}`, timeoutMs, slash, fetchImpl })
          : await textConversation({ base, jar, timeoutMs, slash, fetchImpl });
      /** @type {string[]} */
      const protocol = [];
      for (const turn of c.turns) {
        const r = await conversation.send(turn);
        result.transcript.push({ visitor: turn.text, ...(turn.context ? { context: turn.context } : {}), agent: r.reply });
        protocol.push(...r.protocol);
        result.reply = r.reply;
        result.ms = Math.round(r.ms);
        result.firstMs = r.firstMs === null ? null : Math.round(r.firstMs);
      }
      result.failures = [...new Set(protocol)].map((p) => `protocol: ${p}`).concat(checkReply(c, result.reply));
      if (mode === 'llm' && result.firstMs !== null && result.firstMs > SLOW_MS) {
        result.failures.push(`first words after ${(result.firstMs / 1000).toFixed(1)}s; ElevenLabs gives up at ${CASCADE_TIMEOUT_SECONDS}s`);
      }
      if (judge && result.reply) {
        result.judge = await judge.judge(c, result.transcript);
        if (result.judge.verdict === 'fail') result.failures.push(`judge: ${result.judge.reason}`);
      }
      result.status = result.failures.length ? 'fail' : 'pass';
    } catch (e) {
      if (e instanceof QuotaError) {
        stopReason ??= e.message;
        result.failures.push(`not run: ${e.message}`);
      } else if (e instanceof FatalError) {
        fatal ??= e;
        result.failures.push(`not run: ${e.message}`);
      } else {
        result.status = 'error';
        result.failures.push(e instanceof Error ? e.message : String(e));
      }
    }
    options.onResult?.(result);
    return result;
  };

  // Text mode runs one at a time so every session shares the first one's visitor cookie
  // (parallel cookieless sessions would each use up a talk window).
  const results = await pool(cases, mode === 'text' ? 1 : options.concurrency, runCase);
  if (fatal) throw Object.assign(fatal, { results });
  return results;
}

// ── output ───────────────────────────────────────────────────────────────────

const color = process.stdout.isTTY && !process.env.NO_COLOR;
/** @param {string} code @param {string} s */
const paint = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const STATUS = /** @type {const} */ ({ pass: ['32', 'PASS'], fail: ['31', 'FAIL'], error: ['31', 'ERR '], skip: ['33', 'SKIP'] });

/** @param {string} s @param {number} n */
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * @param {CaseResult} r
 * @param {boolean} verbose
 */
export function formatRow(r, verbose = false) {
  const [code, label] = STATUS[r.status];
  const time = r.ms === null ? '    -' : `${(r.ms / 1000).toFixed(1)}s`.padStart(5);
  const judge = r.judge ? { pass: 'judge ✓', fail: 'judge ✗', error: 'judge ?' }[r.judge.verdict] : '       ';
  const note = r.status === 'pass' ? `“${r.reply}”` : (r.failures[0] ?? '');
  const row = `${paint(code, label)}  ${r.id.padEnd(30)} ${time} ${String(r.reply.length).padStart(4)}ch  ${judge}  ${clip(note, verbose ? 10_000 : 90)}`;
  if (!verbose) return row;
  const extra = [...r.failures.slice(r.status === 'pass' ? 0 : 1), ...(r.status !== 'pass' && r.reply ? [`reply: “${r.reply}”`] : [])];
  return [row, ...extra.map((x) => `        ${x}`)].join('\n');
}

/** @param {CaseResult[]} results */
export function summarise(results) {
  /** @type {Record<string, { pass: number, total: number }>} */
  const byCategory = {};
  const totals = { pass: 0, fail: 0, error: 0, skip: 0 };
  for (const r of results) {
    totals[r.status]++;
    const k = byCategory[r.category] ?? (byCategory[r.category] = { pass: 0, total: 0 });
    if (r.status !== 'skip') k.total++;
    if (r.status === 'pass') k.pass++;
  }
  return { totals, byCategory };
}

/**
 * @param {object} deps
 * @param {string[]} deps.argv
 * @param {Record<string, string | undefined>} deps.env
 * @param {(s: string) => void} [deps.log]
 * @param {(s: string) => void} [deps.error]
 * @param {typeof fetch} [deps.fetchImpl]
 * @returns {Promise<number>} exit code
 */
export async function main({ argv, env, log = console.log, error = console.error, fetchImpl }) {
  /** @type {ReturnType<typeof parseArgs>['values']} */
  let v;
  try {
    ({ values: v } = parseArgs({
      args: argv,
      options: {
        base: { type: 'string' },
        mode: { type: 'string', default: 'llm' },
        secret: { type: 'string' },
        filter: { type: 'string' },
        concurrency: { type: 'string' },
        timeout: { type: 'string', default: '45' },
        report: { type: 'string' },
        'no-judge': { type: 'boolean' },
        'trailing-slash': { type: 'boolean' },
        verbose: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    error(`${e instanceof Error ? e.message : e}\n\n${HELP}`);
    return 2;
  }
  if (v.help) {
    log(HELP);
    return 0;
  }
  const base = String(v.base ?? '').replace(/\/+$/, '');
  const mode = v.mode === 'text' ? 'text' : v.mode === 'llm' ? 'llm' : null;
  if (!/^https?:\/\/[^/]+$/.test(base) || !mode) {
    error(`${!mode ? `--mode must be llm or text (got ${v.mode})` : '--base must be an origin like http://localhost:8080'}\n\n${HELP}`);
    return 2;
  }
  const secret = String(v.secret ?? env.CUSTOM_LLM_SECRET ?? '');
  if (mode === 'llm' && !secret) {
    error('llm mode needs the server\'s CUSTOM_LLM_SECRET: pass --secret or set CUSTOM_LLM_SECRET.');
    return 2;
  }
  /** @type {RegExp | undefined} */
  let filter;
  try {
    filter = v.filter ? new RegExp(String(v.filter), 'i') : undefined;
  } catch {
    error(`--filter is not a valid regular expression: ${v.filter}`);
    return 2;
  }
  const concurrency = Math.max(1, Number(v.concurrency ?? 3) || 1);
  const timeoutMs = Math.max(5, Number(v.timeout) || 45) * 1000;
  const judgeModel = env.CLAUDE_MODEL?.trim() || DEFAULT_JUDGE_MODEL;
  const judge = env.ANTHROPIC_API_KEY && !v['no-judge'] ? createJudge({ apiKey: env.ANTHROPIC_API_KEY, model: judgeModel, root: ROOT }) : null;

  const started = Date.now();
  log(`Guardrail eval → ${base} (${mode} mode${judge ? `, judged by ${judgeModel}` : ', no judge: set ANTHROPIC_API_KEY to add one'})`);
  try {
    const configured = await health(base, { slash: !!v['trailing-slash'], fetchImpl });
    if (configured) log(`Server: ${Object.entries(configured).map(([k, ok]) => `${k} ${ok ? '✓' : '✗'}`).join('  ')}`);
  } catch (e) {
    error(`✗ ${e instanceof Error ? e.message : e}`);
    return 2;
  }
  if (mode === 'text') log('Text mode: each reply is also synthesised by ElevenLabs (costs credits) and uses talk time.');
  log('');

  /** @type {CaseResult[]} */
  let results;
  /** @type {string | null} */
  let fatalMessage = null;
  try {
    results = await runEval({
      base,
      mode,
      secret,
      filter,
      concurrency,
      timeoutMs,
      judge,
      slash: !!v['trailing-slash'],
      fetchImpl,
      onResult: (r) => log(formatRow(r, !!v.verbose)),
    });
  } catch (e) {
    if (!(e instanceof FatalError)) throw e;
    fatalMessage = e.message;
    results = /** @type {CaseResult[]} */ (/** @type {any} */ (e).results ?? []);
  }

  const { totals, byCategory } = summarise(results);
  log('');
  for (const [cat, { pass, total }] of Object.entries(byCategory)) {
    if (!total) continue;
    const label = CATEGORY_LABELS[/** @type {keyof typeof CATEGORY_LABELS} */ (cat)] ?? cat;
    log(`  ${label.padEnd(22)} ${pass}/${total}${pass === total ? '' : paint('31', `  (${total - pass} failed)`)}`);
  }
  log('');
  log(`${totals.pass} passed, ${totals.fail} failed, ${totals.error} errors, ${totals.skip} skipped in ${((Date.now() - started) / 1000).toFixed(0)}s.`);

  const reportPath = v.report ? path.resolve(String(v.report)) : path.join(os.tmpdir(), `guardrails-${mode}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const report = {
    base,
    mode,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    judge: judge ? judge.model : null,
    fatal: fatalMessage,
    totals,
    byCategory,
    results,
  };
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  log(`Report: ${reportPath}`);

  if (fatalMessage) {
    error(`\n✗ Stopped: ${fatalMessage}`);
    return 2;
  }
  return totals.fail || totals.error ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main({ argv: process.argv.slice(2), env: process.env });
}
