/**
 * Just enough of MPEG audio to put silence before and after a sentence of
 * text-to-speech, without decoding it or needing ffmpeg on the server.
 *
 * ElevenLabs answers with MP3 (`mp3_44100_64`: MPEG-1 Layer III, mono, 64 kbps,
 * an ID3 tag and a Xing/Info header frame first). The talking-head model is
 * given each sentence with a little silence before it, so its first frames are
 * his resting face (the one in the photograph) and the clip can take over from
 * the idle loop without a jump; and a little after it, so it settles again.
 *
 * Silence is made of frames with the same header as the sentence's and empty
 * side information: every granule has no main data, which every decoder
 * plays as zeros. Such frames don't use the bit reservoir, so they can go on
 * either side of the sentence's own frames.
 */

/** One frame of an MPEG audio stream. */
export interface Mp3Frame {
  offset: number;
  length: number;
  /** The four header bytes, as a big-endian number. */
  header: number;
  sampleRate: number;
  /** Samples per channel in the frame (1152 for MPEG-1 Layer III, 576 for MPEG-2/2.5). */
  samples: number;
  /** A Xing/Info/VBRI header: data about the stream, no audio. */
  info: boolean;
}

const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** Where the audio starts: after an ID3v2 tag, if there is one. */
export function audioStart(bytes: Uint8Array): number {
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    const footer = bytes[5] & 0x10 ? 10 : 0;
    return 10 + size + footer;
  }
  return 0;
}

interface Header {
  version: number; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
  bitrate: number; // kbps
  sampleRate: number;
  padding: number;
  mono: boolean;
}

function readHeader(h: number): Header | null {
  if ((h & 0xffe00000) >>> 0 !== 0xffe00000) return null;
  const version = (h >>> 19) & 3;
  const layer = (h >>> 17) & 3;
  if (version === 1 || layer !== 1) return null; // reserved version, or not Layer III
  const bitrateIndex = (h >>> 12) & 15;
  const rateIndex = (h >>> 10) & 3;
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const bitrate = (version === 3 ? BITRATES_V1_L3 : BITRATES_V2_L3)[bitrateIndex];
  return { version, bitrate, sampleRate: RATES[version][rateIndex], padding: (h >>> 9) & 1, mono: ((h >>> 6) & 3) === 3 };
}

const frameLength = (h: Header) => Math.floor(((h.version === 3 ? 144 : 72) * h.bitrate * 1000) / h.sampleRate) + h.padding;
const sideInfo = (h: Header) => (h.version === 3 ? (h.mono ? 17 : 32) : h.mono ? 9 : 17);

/** The stream's frames, from the first one after any ID3 tag until the data stops being frames (an ID3v1 tag, junk). */
export function mp3Frames(bytes: Uint8Array): Mp3Frame[] {
  const out: Mp3Frame[] = [];
  let i = audioStart(bytes);
  // Some encoders leave a few bytes before the first frame: look a little way for it.
  const searchEnd = Math.min(bytes.length - 4, i + 4096);
  while (i < searchEnd && !(bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0 && readHeader(word(bytes, i)))) i++;
  while (i + 4 <= bytes.length) {
    const header = word(bytes, i);
    const h = readHeader(header);
    if (!h) break;
    const length = frameLength(h);
    if (i + length > bytes.length) break;
    const at = i + 4 + sideInfo(h);
    const tag = String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0);
    const vbri = String.fromCharCode(bytes[i + 36] ?? 0, bytes[i + 37] ?? 0, bytes[i + 38] ?? 0, bytes[i + 39] ?? 0);
    out.push({ offset: i, length, header, sampleRate: h.sampleRate, samples: h.version === 3 ? 1152 : 576, info: tag === 'Xing' || tag === 'Info' || vbri === 'VBRI' });
    i += length;
  }
  return out;
}

function word(b: Uint8Array, i: number): number {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}

/** A frame of silence shaped like `like`: same version, rate, bitrate and channels; no padding, no CRC, no audio data. */
export function silentFrame(like: number): Uint8Array {
  const header = ((like & ~(1 << 9)) | (1 << 16)) >>> 0; // padding bit off, protection bit on (= no CRC)
  const h = readHeader(header);
  if (!h) throw new Error('mp3: not a Layer III frame header');
  const frame = new Uint8Array(frameLength(h));
  frame[0] = header >>> 24;
  frame[1] = (header >>> 16) & 0xff;
  frame[2] = (header >>> 8) & 0xff;
  frame[3] = header & 0xff;
  return frame; // side information and main data all zero: silence
}

export interface Padded {
  bytes: Uint8Array;
  /** Seconds of silence actually put before and after (whole frames). */
  lead: number;
  tail: number;
  /** Seconds of the whole thing. */
  seconds: number;
}

/**
 * The sentence with about `leadSeconds` of silence before it and `tailSeconds`
 * after, as one MP3 stream. The ID3 tag and the Xing/Info frame are left out:
 * their frame count would no longer be true.
 */
export function padMp3(bytes: Uint8Array, leadSeconds: number, tailSeconds: number): Padded {
  const frames = mp3Frames(bytes).filter((f) => !f.info);
  if (!frames.length) throw new Error('mp3: no audio frames');
  const first = frames[0];
  const frameSeconds = first.samples / first.sampleRate;
  const silence = silentFrame(first.header);
  const nLead = Math.max(0, Math.round(leadSeconds / frameSeconds));
  const nTail = Math.max(0, Math.round(tailSeconds / frameSeconds));
  const audioBytes = frames.reduce((n, f) => n + f.length, 0);
  const out = new Uint8Array((nLead + nTail) * silence.length + audioBytes);
  let at = 0;
  for (let i = 0; i < nLead; i++, at += silence.length) out.set(silence, at);
  for (const f of frames) {
    out.set(bytes.subarray(f.offset, f.offset + f.length), at);
    at += f.length;
  }
  for (let i = 0; i < nTail; i++, at += silence.length) out.set(silence, at);
  return { bytes: out, lead: nLead * frameSeconds, tail: nTail * frameSeconds, seconds: (nLead + nTail + frames.length) * frameSeconds };
}
