/**
 * Answers made ahead of time (site.yaml → talk.answers): while live answers are off, the visitor
 * picks a question and its answer plays from a file (public/talk/answers/<slug>.ndjson), in the
 * same NDJSON shape a live answer streams in. So it's type mode with the server left out: no window,
 * no prompts to count, nothing that costs anything, and the same playback, captions and lip-sync.
 * A question that isn't one of these is answered in the chat (`ONLY_THESE`) and never fetched.
 *
 * Where the answers were made with a clip for each sentence (by light), the controller puts the
 * video face up before the conversation begins (`beforeLive`), and each sentence plays with its clip
 * for the light the page shows, as a live conversation's would.
 */
import type { TalkWindow } from './api';
import { TextSession, type TextLine, type TextSessionOptions } from './text';

/** What the chat says when a typed question has no answer made ahead of time. */
export const ONLY_THESE = 'I can only answer these for now.';

/**
 * A question as a key: case, spacing and closing punctuation don't matter.
 * The same rule as `questionKey` in src/lib/talk/video.ts (that one stays on the server).
 */
export function questionKey(q: string): string {
  return q
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class CuratedSession extends TextSession {
  /** The video face is up: this conversation's sentences play with their clips. */
  private video = false;
  /** Ready-made questions, keyed so spacing and punctuation don't hide a match. */
  private readonly byKey: ReadonlyMap<string, { q: string; url: string }>;

  /** `answers`: each question as the page offers it, and where its answer's file is. */
  constructor(answers: Readonly<Record<string, string>>, opts: TextSessionOptions = {}) {
    super(opts);
    this.byKey = new Map(Object.entries(answers).map(([q, url]) => [questionKey(q), { q, url }]));
  }

  protected override async openWindow(): Promise<TalkWindow | undefined> {
    this.video = (await this.opts.beforeLive?.().catch(() => false)) ?? false;
    return undefined;
  }

  protected override get hasVideo(): boolean {
    return this.video;
  }

  protected override clipOf(line: Extract<TextLine, { type: 'sentence' }>): string | null {
    return this.video ? (line.clips?.[this.opts.light?.() ?? 'day'] ?? null) : null;
  }

  /**
   * A ready-made question plays its file (wording can differ in case and punctuation).
   * Anything else is said back in the chat: live answers are off, so nothing is asked of the server.
   */
  override sendText(text: string): void {
    const question = text.trim();
    if (!question || !this.started || this.ended) return;
    const hit = this.byKey.get(questionKey(question));
    if (hit) {
      this.unlock();
      this.beginTurn((signal) => (this.opts.fetch ?? fetch)(hit.url, { signal, credentials: 'same-origin' }), { said: hit.q });
      return;
    }
    // Stop whatever is still playing, then the honest line. No fetch.
    this.interrupt();
    this.emitter.emit({ type: 'caption', who: 'user', text: question });
    this.emitter.emit({ type: 'caption', who: 'ai', text: ONLY_THESE });
    this.setStatus('listening');
  }
}
