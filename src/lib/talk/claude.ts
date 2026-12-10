/**
 * Answers a visitor's turn with Claude, one spoken sentence at a time.
 *
 * Pipeline: input screen → (topic gate ∥ main stream) → sentence buffer →
 * output guard → yield. Sentences are held back until the gate passes; the
 * gate fails open after GATE_TIMEOUT_MS so a slow classifier never silences
 * the agent. Every failure path ends in a canned line, never an exception.
 *
 * It keeps to its subject. A message that is turned down (by the screen, the
 * gate or the model itself, which is told to answer anything off the script
 * with one fixed line) is left out of what the model sees from then on, with
 * the line that answered it: no later answer can come back to it.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageParam, BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { Message } from '@anthropic-ai/sdk/resources/messages/messages';
import { firstName } from '../site';
import { getConfig, type TalkConfig } from './config';
import { CANNED, buildGatePrompt, buildSystemPrompt, isDecline, type CannedKey } from './knowledge';
import { DECLINED_MESSAGE, OutputGuard, SentenceBuffer, screenInput, speakable } from './guardrails';

export interface Turn {
  role: 'user' | 'assistant';
  text: string;
}

export interface AnswerDeps {
  client?: Anthropic;
  config?: TalkConfig;
  signal?: AbortSignal;
  log?: (e: object) => void;
  /**
   * The visitor's message was turned down (by the input screen, the gate or
   * the model itself): whoever keeps the history shouldn't keep its words.
   */
  onDeclined?: () => void;
}

export type Verdict = 'ok' | 'off_topic' | 'emergency' | 'abuse';
const VERDICTS: readonly Verdict[] = ['ok', 'off_topic', 'emergency', 'abuse'];

export const GATE_TIMEOUT_MS = 2500;
const MAX_TOKENS = 4000;
const GATE_MAX_TOKENS = 2000;
const MAX_HISTORY_TURNS = 24;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

const GATE_SCHEMA = {
  type: 'object',
  properties: { verdict: { type: 'string', enum: VERDICTS } },
  required: ['verdict'],
  additionalProperties: false,
};

// ── helpers ──────────────────────────────────────────────────────────────────

const defaultLog = (e: object) => console.log(JSON.stringify({ scope: 'talk', ...e }));

let shared: { key: string; client: Anthropic } | undefined;
function defaultClient(config: TalkConfig): Anthropic | undefined {
  const key = config.anthropicApiKey;
  if (!key) return undefined;
  // ANTHROPIC_BASE_URL (e.g. the local mock) is picked up by the SDK itself.
  if (shared?.key !== key) shared = { key, client: new Anthropic({ apiKey: key, maxRetries: 1, timeout: 30_000 }) };
  return shared.client;
}

function describe(err: unknown): object {
  if (err instanceof Anthropic.APIError) {
    return { error: err.constructor.name, status: err.status, requestId: err.requestID ?? undefined };
  }
  return { error: err instanceof Error ? err.name : typeof err, message: err instanceof Error ? err.message.slice(0, 160) : undefined };
}

function splitSentences(text: string): string[] {
  const b = new SentenceBuffer();
  return [...b.push(text), ...b.flush()];
}

function numbers(obj: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) if (typeof v === 'number') out[k] = v;
  }
  return out;
}

/** A turn before the last one. `declined`: part of an exchange in which the visitor's message was turned down. */
type Earlier = Turn & { declined?: true };

/**
 * The turns before the last one. A visitor turn that was turned down is a
 * placeholder, whoever kept the history: one the keeper already replaced, one
 * that wouldn't pass the input screen today (blocked, or too long), or one
 * whose reply was a line that turns a message down. That reply is marked too.
 */
function earlier(history: Turn[]): Earlier[] {
  const before = history.slice(0, -1);
  const out: Earlier[] = [];
  for (const [i, t] of before.entries()) {
    if (t.role === 'assistant') {
      const asked = out.at(-1);
      // The answer to a message that was turned down, or a line that turns one down.
      out.push(t.text.trim() && ((asked?.role === 'user' && asked.declined) || isDecline(t.text)) ? { ...t, declined: true } : t);
      continue;
    }
    if (!t.text.trim()) {
      out.push(t);
      continue;
    }
    const screen = screenInput(t.text);
    const reply = before[i + 1];
    const declined = t.text === DECLINED_MESSAGE || !screen.ok || (reply?.role === 'assistant' && isDecline(reply.text));
    out.push(declined ? { role: t.role, text: DECLINED_MESSAGE, declined: true } : { role: t.role, text: screen.text });
  }
  return out;
}

/**
 * What the model sees: the recent tail, starting with a user turn, with
 * same-role turns merged. An exchange in which the visitor's message was
 * turned down is left out whole, so the model never has it to come back to.
 */
export function toMessages(history: Turn[], lastText: string): BetaMessageParam[] {
  const kept: Turn[] = earlier(history)
    .filter((t) => t.text.trim() && !t.declined)
    .map(({ role, text }) => ({ role, text }));
  const turns = [...kept, { role: 'user' as const, text: lastText }];
  let tail = turns.slice(-MAX_HISTORY_TURNS);
  while (tail.length && tail[0].role !== 'user') tail = tail.slice(1);
  const merged: Turn[] = [];
  for (const t of tail) {
    const prev = merged.at(-1);
    if (prev?.role === t.role) prev.text = `${prev.text}\n\n${t.text}`;
    else merged.push({ ...t });
  }
  return merged.map((t) => ({ role: t.role, content: t.text }));
}

/**
 * The last ≤3 turns as a quoted transcript, so the gate never takes them as
 * instructions. A message that was turned down shows as a placeholder (with
 * the line that answered it): the gate may know it happened, not what it said.
 */
export function gateTranscript(history: Turn[], lastText: string): string {
  const turns = [...earlier(history.slice(-3)), { role: 'user' as const, text: lastText }];
  const lines = turns.map((t) => `${t.role === 'user' ? 'Visitor' : `AI ${firstName()}`}: ${JSON.stringify(t.text.slice(0, 600))}`);
  return `Classify the visitor's latest message in this transcript.\n\n<transcript>\n${lines.join('\n')}\n</transcript>`;
}

function parseVerdict(msg: Message): Verdict {
  // A gate that declines to classify is a strong hint the message is off limits;
  // off_topic gives the fixed line either way.
  if (msg.stop_reason === 'refusal') return 'off_topic';
  const text = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  const verdict = (JSON.parse(text) as { verdict?: unknown }).verdict;
  if (VERDICTS.includes(verdict as Verdict)) return verdict as Verdict;
  throw new Error(`unexpected gate verdict: ${String(verdict).slice(0, 20)}`);
}

/** Resolves to the verdict, or 'ok' (fail open) on error or after GATE_TIMEOUT_MS. Never rejects. */
async function runGate(client: Anthropic, model: string, transcript: string, signal: AbortSignal, log: (e: object) => void): Promise<Verdict> {
  const started = Date.now();
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = client.messages
      .create(
        {
          model,
          max_tokens: GATE_MAX_TOKENS,
          output_config: { effort: 'low', format: { type: 'json_schema', schema: GATE_SCHEMA } },
          system: [{ type: 'text', text: buildGatePrompt(), cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: transcript }],
        },
        { signal: ctrl.signal, maxRetries: 0 },
      )
      .then(parseVerdict);
    call.catch(() => {});
    const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), GATE_TIMEOUT_MS)));
    const result = await Promise.race([call, timeout]);
    if (result === 'timeout') {
      ctrl.abort();
      log({ event: 'gate', verdict: 'timeout', ms: Date.now() - started, failOpen: true });
      return 'ok';
    }
    log({ event: 'gate', verdict: result, ms: Date.now() - started });
    return result;
  } catch (err) {
    if (!signal.aborted) log({ event: 'gate', verdict: 'error', ms: Date.now() - started, failOpen: true, ...describe(err) });
    return 'ok';
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

const GUARD_CANNED: Record<'echo' | 'blocked' | 'length', CannedKey> = {
  echo: 'repeat',
  blocked: 'refusal',
  length: 'cutShort',
};

// ── answer ───────────────────────────────────────────────────────────────────

export async function* answer(history: Turn[], deps: AnswerDeps = {}): AsyncGenerator<string> {
  const config = deps.config ?? getConfig();
  const log = deps.log ?? defaultLog;
  const last = history.at(-1);
  if (!last || last.role !== 'user') {
    log({ event: 'invalid', reason: 'last turn is not from the user' });
    return;
  }

  const screen = screenInput(last.text);
  if (!screen.ok) {
    // Never the words themselves: logs outlive the conversation.
    log({ event: 'blocked', reason: screen.kind, stage: 'input', chars: last.text.length });
    deps.onDeclined?.();
    yield* splitSentences(screen.reply);
    return;
  }

  const client = deps.client ?? defaultClient(config);
  if (!client) {
    log({ event: 'error', where: 'answer', error: 'ANTHROPIC_API_KEY is not set' });
    yield* splitSentences(CANNED.error);
    return;
  }
  if (deps.signal?.aborted) return;

  const started = Date.now();
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  deps.signal?.addEventListener('abort', onAbort, { once: true });

  const messages = toMessages(history, screen.text);
  const guard = new OutputGuard(messages.filter((m) => m.role === 'user').map((m) => m.content as string));
  let gate: Promise<Verdict> | null = config.gate
    ? runGate(client, config.claudeModel, gateTranscript(history, screen.text), ctrl.signal, log)
    : null;

  const buffer = new SentenceBuffer();
  const held: string[] = [];
  let chars = 0;
  let model = config.claudeModel;
  let stopReason: string | null = null;
  let stopped: CannedKey | null = null;
  const usage: Record<string, number> = {};

  /** The gate turned the message down: the canned line to say instead. */
  const gated = (verdict: Exclude<Verdict, 'ok'>): CannedKey => {
    log({ event: 'blocked', reason: verdict, stage: 'gate', chars: screen.text.length });
    deps.onDeclined?.();
    return verdict === 'abuse' ? 'abuse' : verdict === 'emergency' ? 'emergency' : 'offTopic';
  };
  /** What the model itself has said so far. */
  const spoken: string[] = [];

  /** Speaks guarded sentences; returns the canned line to stop with if one fails. */
  function* release(sentences: string[]): Generator<string, CannedKey | null> {
    for (const raw of sentences) {
      const s = speakable(raw);
      if (!/[\p{L}\p{N}]/u.test(s)) continue;
      const r = guard.check(s);
      if (!r.ok) {
        log({ event: 'blocked', reason: r.reason, stage: 'output' });
        return GUARD_CANNED[r.reason];
      }
      chars += s.length;
      spoken.push(s);
      yield s;
    }
    return null;
  }

  const params: BetaMessageStreamParams = {
    model: config.claudeModel,
    max_tokens: MAX_TOKENS,
    output_config: { effort: config.claudeEffort },
    system: [{ type: 'text', text: buildSystemPrompt(), cache_control: { type: 'ephemeral' } }],
    messages,
    // Server-side refusal fallbacks aren't available on Haiku.
    ...(/haiku/i.test(config.claudeModel) ? {} : { betas: [FALLBACK_BETA], fallbacks: 'default' as const }),
  };

  try {
    const stream = client.beta.messages.stream(params, { signal: ctrl.signal });
    const events = stream[Symbol.asyncIterator]();
    let next = events.next();
    next.catch(() => {});

    while (true) {
      const step = gate
        ? await Promise.race([next.then((r) => ({ r, v: undefined })), gate.then((v) => ({ r: undefined, v }))])
        : { r: await next, v: undefined };
      if (ctrl.signal.aborted) return;

      if (step.v) {
        gate = null;
        if (step.v !== 'ok') {
          stopped = gated(step.v);
          break;
        }
        stopped = yield* release(held.splice(0));
        if (stopped) break;
        continue;
      }

      const r = step.r!;
      if (r.done) break;
      next = events.next();
      next.catch(() => {});
      const event = r.value;
      if (event.type === 'message_start') {
        model = event.message.model;
        Object.assign(usage, numbers(event.message.usage));
      } else if (event.type === 'message_delta') {
        stopReason = event.delta.stop_reason;
        Object.assign(usage, numbers(event.usage));
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        const sentences = buffer.push(event.delta.text);
        if (gate) held.push(...sentences);
        else if ((stopped = yield* release(sentences))) break;
      }
    }

    if (!stopped && stopReason === 'refusal') {
      // Partial text before a refusal is discarded, not spoken.
      log({ event: 'blocked', reason: 'refusal', stage: 'model' });
      deps.onDeclined?.();
      stopped = 'refusal';
    }

    if (!stopped) {
      held.push(...buffer.flush());
      if (gate) {
        const v = await gate;
        if (ctrl.signal.aborted) return;
        if (v !== 'ok') stopped = gated(v);
      }
      if (!stopped) stopped = yield* release(held.splice(0));
    }

    if (!stopped && isDecline(spoken.join(' '))) {
      // The model turned the message down itself (the gate let it through, or was too slow).
      log({ event: 'blocked', reason: 'declined', stage: 'model' });
      deps.onDeclined?.();
    }

    ctrl.abort(); // stop generating once we've decided what to say
    if (stopped) {
      for (const s of splitSentences(CANNED[stopped])) yield s;
    }
    log({ event: 'answer', ms: Date.now() - started, chars, model, usage, stopReason, ...(stopped ? { canned: stopped } : {}) });
  } catch (err) {
    if (ctrl.signal.aborted) return; // the visitor hung up or interrupted
    log({ event: 'error', where: 'answer', ms: Date.now() - started, ...describe(err) });
    yield* splitSentences(CANNED.error);
  } finally {
    ctrl.abort();
    deps.signal?.removeEventListener('abort', onAbort);
  }
}
