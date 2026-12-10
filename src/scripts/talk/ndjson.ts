/**
 * Incremental NDJSON parsing for streamed responses (type mode's
 * /api/talk/text). Chunks can split a line, or even a UTF-8 character,
 * anywhere; whole lines come out as soon as their newline arrives.
 */

/** A single line longer than this is dropped rather than buffered without limit. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;

export class NdjsonParser<T = unknown> {
  private buffer = '';
  private skipping = false; // inside an overlong line, waiting for its newline
  /** Lines that weren't valid JSON (or were too long) and were skipped. */
  skipped = 0;

  /** Feeds a chunk of text and returns the values of every line it completed. */
  push(chunk: string): T[] {
    const out: T[] = [];
    let text = chunk;
    if (this.skipping) {
      const nl = text.indexOf('\n');
      if (nl < 0) return out;
      this.skipping = false;
      text = text.slice(nl + 1);
    }
    this.buffer += text;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      this.line(this.buffer.slice(0, nl), out);
      this.buffer = this.buffer.slice(nl + 1);
    }
    if (this.buffer.length > MAX_LINE_CHARS) {
      this.buffer = '';
      this.skipping = true;
      this.skipped++;
    }
    return out;
  }

  /** The stream ended: parses a last line that had no trailing newline. */
  flush(): T[] {
    const out: T[] = [];
    if (!this.skipping) this.line(this.buffer, out);
    this.buffer = '';
    this.skipping = false;
    return out;
  }

  private line(raw: string, out: T[]) {
    const line = raw.trim();
    if (!line) return;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      this.skipped++;
    }
  }
}

/** Yields each NDJSON value of a byte stream as it arrives. Cancels the stream if the consumer stops early. */
export async function* readNdjson<T = unknown>(body: ReadableStream<Uint8Array>): AsyncGenerator<T> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new NdjsonParser<T>();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield* parser.push(decoder.decode(value, { stream: true }));
    }
    finished = true;
    yield* parser.push(decoder.decode());
    yield* parser.flush();
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
