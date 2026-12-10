/**
 * The line voice mode opens with, spoken through the same TTS path as every
 * answer. It never changes, so its audio is synthesised once per server
 * process and kept in memory instead of being billed again for each visitor.
 */
import { firstName } from '../site';
import type { TalkConfig } from './config';
import { SentenceBuffer } from './guardrails';
import { logEvent, ndjsonLine } from './http';
import { synthesise, type SentenceLine } from './turns';

/** Says up front that it's an AI; keep that if you reword it. */
export const GREETING = `Hey, I'm an AI version of ${firstName()}. Ask me what I'm building, or tell me what you're working on.`;

/** How long a failed synthesis is remembered: requests in that time fail at once instead of trying (and paying) again. */
export const GREETING_RETRY_MS = 45_000;

export class GreetingCache {
  private body: Promise<Uint8Array> | undefined;
  /** The sentences synthesised so far, in order: a later attempt only makes what is missing. */
  private readonly clips: SentenceLine[] = [];
  private failed: { until: number; error: unknown } | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /** The greeting as a complete NDJSON body: its sentence lines, then "done". */
  get(config: TalkConfig): Promise<Uint8Array> {
    if (this.body) return this.body;
    if (this.failed && this.now() < this.failed.until) return Promise.reject(this.failed.error);
    const body = this.render(config);
    this.body = body;
    body.catch((error) => {
      if (this.body === body) this.body = undefined;
      this.failed = { until: this.now() + GREETING_RETRY_MS, error };
      logEvent({ event: 'error', where: 'greeting', error: error instanceof Error ? error.message.slice(0, 160) : String(error), retryInMs: GREETING_RETRY_MS });
    });
    return body;
  }

  private async render(config: TalkConfig): Promise<Uint8Array> {
    const started = Date.now();
    const buffer = new SentenceBuffer();
    const sentences = [...buffer.push(GREETING), ...buffer.flush()];
    for (let i = this.clips.length; i < sentences.length; i++) {
      const clip = await synthesise(config, sentences[i], sentences.slice(0, i).join(' '));
      this.clips.push({ type: 'sentence', text: sentences[i], audio: clip.audio, alignment: clip.alignment });
    }
    logEvent({ event: 'greeting', sentences: sentences.length, ms: Date.now() - started });
    return Buffer.concat([...this.clips, { type: 'done' }].map(ndjsonLine));
  }
}
