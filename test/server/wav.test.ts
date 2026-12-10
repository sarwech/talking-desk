import { describe, expect, it } from 'vitest';
import { peak, readWav } from '../../src/lib/talk/wav';
import { encodeWav } from '../../src/scripts/talk/mic';

const LIMITS = { minSeconds: 0.25, maxSeconds: 21 };

/** A WAV with any header fields, for the cases the browser's encoder never produces. */
function wav(opts: { samples?: number; rate?: number; channels?: number; bits?: number; format?: number; extraChunk?: boolean; dataSize?: number; trailing?: number; dataBytes?: number } = {}) {
  const { samples = 8000, rate = 16000, channels = 1, bits = 16, format = 1, extraChunk = false, trailing = 0 } = opts;
  const full = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) full.writeInt16LE(Math.round(12000 * Math.sin(i / 7)), i * 2);
  const data = full.subarray(0, opts.dataBytes ?? full.length);
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(format, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(rate, 12);
  fmt.writeUInt32LE((rate * channels * bits) / 8, 16);
  fmt.writeUInt16LE((channels * bits) / 8, 20);
  fmt.writeUInt16LE(bits, 22);
  const list = extraChunk ? Buffer.concat([Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc'), Buffer.from([0])]) : Buffer.alloc(0);
  const head = Buffer.alloc(8);
  head.write('data', 0);
  head.writeUInt32LE(opts.dataSize ?? data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE'), fmt, list, head, data, Buffer.alloc(trailing)]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0);
  riff.writeUInt32LE(body.length, 4);
  return new Uint8Array(Buffer.concat([riff, body]));
}

describe('readWav', () => {
  it('accepts what the browser encodes and hands back the samples', () => {
    const samples = Float32Array.from({ length: 16000 }, (_, i) => 0.5 * Math.sin(i / 9));
    const r = readWav(encodeWav(samples), LIMITS);
    if (!r.ok) throw new Error(r.reason);
    expect(r.seconds).toBe(1);
    expect(r.pcm.byteLength).toBe(32000);
    expect(new DataView(r.pcm.buffer, r.pcm.byteOffset).getInt16(2 * 14, true)).toBe(Math.round(0.5 * Math.sin(14 / 9) * 32767));
    expect(peak(r.pcm)).toBeCloseTo(0.5, 2);
  });

  it('skips chunks it does not need (word-aligned)', () => {
    expect(readWav(wav({ extraChunk: true }), LIMITS)).toMatchObject({ ok: true, seconds: 0.5 });
  });

  it('refuses anything that is not 16-bit mono PCM at 16 kHz', () => {
    const cases: Record<string, Uint8Array> = {
      'not RIFF': new TextEncoder().encode('{"sessionId":"x","message":"hello there, this is json, not audio at all"}'),
      'too small': wav().subarray(0, 40),
      '48 kHz': wav({ rate: 48000 }),
      stereo: wav({ channels: 2 }),
      '8-bit': wav({ bits: 8 }),
      'float format': wav({ format: 3 }),
      'data longer than the upload': wav({ dataSize: 999_999 }),
      'bytes after the data': wav({ trailing: 10 }),
      'odd data length': wav({ dataBytes: 15999 }),
      'empty data': wav({ samples: 0 }),
    };
    for (const [name, bytes] of Object.entries(cases)) expect(readWav(bytes, LIMITS), name).toEqual({ ok: false, reason: 'format' });
    const mp3 = new Uint8Array(4000).fill(0xff);
    expect(readWav(mp3, LIMITS)).toEqual({ ok: false, reason: 'format' });
  });

  it('refuses a data chunk before the format', () => {
    const ok = wav();
    // Rename "fmt " so the data chunk is reached without one.
    const broken = ok.slice();
    broken.set(new TextEncoder().encode('junk'), 12);
    expect(readWav(broken, LIMITS)).toEqual({ ok: false, reason: 'format' });
  });

  it('enforces the length limits', () => {
    expect(readWav(wav({ samples: 1600 }), LIMITS)).toEqual({ ok: false, reason: 'short' });
    expect(readWav(wav({ samples: 16000 * 22 }), LIMITS)).toEqual({ ok: false, reason: 'long' });
    expect(readWav(wav({ samples: 16000 * 20 }), LIMITS)).toMatchObject({ ok: true, seconds: 20 });
  });
});

describe('peak', () => {
  it('is the loudest sample, 0..1', () => {
    expect(peak(new Uint8Array(3200))).toBe(0);
    const loud = new Uint8Array(new Int16Array([0, 100, -32768, 5]).buffer);
    expect(peak(loud)).toBe(1);
  });
});
