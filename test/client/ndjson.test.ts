import { describe, expect, it } from 'vitest';
import { NdjsonParser, readNdjson } from '../../src/scripts/talk/ndjson';

function streamOf(chunks: (string | Uint8Array)[], onCancel?: () => void) {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) return controller.close();
      const c = chunks[i++];
      controller.enqueue(typeof c === 'string' ? enc.encode(c) : c);
    },
    cancel() {
      onCancel?.();
    },
  });
}

async function collect<T>(gen: AsyncGenerator<T>) {
  const out: T[] = [];
  for await (const v of gen) out.push(v);
  return out;
}

describe('NdjsonParser', () => {
  it('returns lines as soon as their newline arrives, across arbitrary splits', () => {
    const p = new NdjsonParser();
    expect(p.push('{"a":')).toEqual([]);
    expect(p.push('1}\n{"b"')).toEqual([{ a: 1 }]);
    expect(p.push(':2}\n{"c":3}\n')).toEqual([{ b: 2 }, { c: 3 }]);
    expect(p.flush()).toEqual([]);
  });

  it('handles CRLF, blank lines and a last line without a newline', () => {
    const p = new NdjsonParser();
    expect(p.push('{"a":1}\r\n\r\n  \n{"b":2}')).toEqual([{ a: 1 }]);
    expect(p.flush()).toEqual([{ b: 2 }]);
  });

  it('skips malformed lines and keeps going', () => {
    const p = new NdjsonParser();
    expect(p.push('{"a":1}\nnot json\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(p.skipped).toBe(1);
  });

  it('drops a runaway line without buffering it, then recovers at the next newline', () => {
    const p = new NdjsonParser();
    const big = 'x'.repeat(5 * 1024 * 1024);
    expect(p.push(`{"s":"${big}`)).toEqual([]);
    expect(p.push(big)).toEqual([]); // over the limit: buffer dropped
    expect(p.push(`${big}"}\n{"ok":true}\n`)).toEqual([{ ok: true }]);
    expect(p.skipped).toBe(1);
  });

  it('parses one character per chunk', () => {
    const p = new NdjsonParser();
    const text = '{"type":"sentence","text":"Hi."}\n{"type":"done"}\n';
    const out = [...text].flatMap((ch) => p.push(ch));
    expect(out).toEqual([{ type: 'sentence', text: 'Hi.' }, { type: 'done' }]);
  });
});

describe('readNdjson', () => {
  it('decodes UTF-8 split inside a character', async () => {
    const bytes = new TextEncoder().encode('{"t":"café ☕"}\n{"t":"done"}\n');
    const cut = bytes.indexOf(0xe2) + 1; // the middle of ☕
    const values = await collect(readNdjson(streamOf([bytes.slice(0, 5), bytes.slice(5, cut), bytes.slice(cut)])));
    expect(values).toEqual([{ t: 'café ☕' }, { t: 'done' }]);
  });

  it('yields a final line that has no newline', async () => {
    expect(await collect(readNdjson(streamOf(['{"a":1}\n{"b"', ':2}'])))).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('cancels the stream when the consumer stops early', async () => {
    let cancelled = false;
    const gen = readNdjson(streamOf(['{"a":1}\n', '{"b":2}\n', '{"c":3}\n'], () => (cancelled = true)));
    for await (const v of gen) {
      expect(v).toEqual({ a: 1 });
      break;
    }
    expect(cancelled).toBe(true);
  });
});
