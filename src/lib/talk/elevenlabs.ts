/**
 * The two ElevenLabs calls the server makes: speech-to-text for what a visitor
 * said (voice mode), and text-to-speech with character timings for every
 * sentence of the answer (both modes).
 */
import type { TalkConfig } from './config';

const API = 'https://api.elevenlabs.io';
const TIMEOUT_MS = 15_000;

/** Character timings in seconds, relative to the start of the clip. */
export interface Alignment {
  chars: string[];
  starts: number[];
  ends: number[];
}

export class ElevenLabsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** ElevenLabs' own error name, e.g. "missing_permissions". */
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ElevenLabsError';
  }
}

function timeoutSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function failure(res: Response, what: string): Promise<ElevenLabsError> {
  // ElevenLabs errors look like {detail: {status, message}} or {detail: "…"}; keep it short.
  let detail = '';
  let code: string | undefined;
  try {
    const body = (await res.json()) as { detail?: unknown };
    const d = body.detail as { status?: string; message?: string } | string | undefined;
    detail = typeof d === 'string' ? d : (d?.status ?? d?.message ?? '');
    if (typeof d === 'object' && typeof d?.status === 'string') code = d.status;
  } catch {
    // not JSON
  }
  return new ElevenLabsError(`${what} failed: HTTP ${res.status}${detail ? ` (${String(detail).slice(0, 120)})` : ''}`, res.status, code);
}

/** The API key works but wasn't given this endpoint's permission (a restricted key). */
export function lacksPermission(err: unknown): boolean {
  return err instanceof ElevenLabsError && err.status === 401 && err.code === 'missing_permissions';
}

/**
 * Transcribes one utterance: raw 16-bit mono PCM at 16 kHz (the format
 * ElevenLabs takes without transcoding). English only, no "(laughs)"-style
 * tags, no speaker labels; `sttKeyterms` nudges it towards names it would
 * otherwise mishear.
 */
export async function stt(
  cfg: TalkConfig,
  pcm: Uint8Array,
  opts: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<{ text: string }> {
  if (!cfg.elevenLabsApiKey) throw new ElevenLabsError('ElevenLabs is not configured');
  const form = new FormData();
  form.set('model_id', cfg.sttModel);
  form.set('language_code', 'en');
  form.set('tag_audio_events', 'false');
  form.set('diarize', 'false');
  form.set('timestamps_granularity', 'none');
  form.set('file_format', 'pcm_s16le_16');
  for (const term of cfg.sttKeyterms) form.append('keyterms', term);
  form.set('file', new Blob([pcm as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }), 'speech.pcm');
  const res = await (opts.fetchImpl ?? fetch)(`${API}/v1/speech-to-text`, {
    method: 'POST',
    headers: { 'xi-api-key': cfg.elevenLabsApiKey, accept: 'application/json' },
    body: form,
    signal: timeoutSignal(opts.signal),
  });
  if (!res.ok) throw await failure(res, 'speech-to-text');
  const json = (await res.json()) as { text?: unknown };
  if (typeof json.text !== 'string') throw new ElevenLabsError('speech-to-text returned no text');
  return { text: json.text };
}

/**
 * What the visitor said, or '' when the "transcript" is only noise: sound
 * tags such as "(music)" or "[silence]", or nothing with a letter or digit.
 */
export function spokenText(transcript: string): string {
  const text = transcript
    .replace(/\([^()]{0,40}\)|\[[^[\]]{0,40}\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /[\p{L}\p{N}]/u.test(text) ? text : '';
}

interface RawAlignment {
  characters?: unknown;
  character_start_times_seconds?: unknown;
  character_end_times_seconds?: unknown;
}

function toAlignment(raw: RawAlignment | null | undefined): Alignment | null {
  if (!raw) return null;
  const { characters: c, character_start_times_seconds: s, character_end_times_seconds: e } = raw;
  if (!Array.isArray(c) || !Array.isArray(s) || !Array.isArray(e)) return null;
  if (c.length !== s.length || c.length !== e.length) return null;
  return { chars: c.map(String), starts: s.map(Number), ends: e.map(Number) };
}

/**
 * Speaks one sentence in the configured voice. Returns base64 MP3 plus character
 * timings, preferring normalized_alignment (it matches what was actually spoken,
 * e.g. "3" read as "three").
 */
export async function tts(
  cfg: TalkConfig,
  text: string,
  opts: { previousText?: string; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<{ audio: string; alignment: Alignment }> {
  if (!cfg.elevenLabsApiKey || !cfg.voiceId) throw new ElevenLabsError('ElevenLabs voice is not configured');
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${API}/v1/text-to-speech/${encodeURIComponent(cfg.voiceId)}/with-timestamps?output_format=mp3_44100_64`;
  const body: Record<string, unknown> = { text, model_id: cfg.ttsModel, voice_settings: cfg.voiceSettings };
  if (opts.previousText) body.previous_text = opts.previousText;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'xi-api-key': cfg.elevenLabsApiKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: timeoutSignal(opts.signal),
  });
  if (!res.ok) throw await failure(res, 'text-to-speech');
  const json = (await res.json()) as { audio_base64?: unknown; alignment?: RawAlignment; normalized_alignment?: RawAlignment };
  if (typeof json.audio_base64 !== 'string' || !json.audio_base64) throw new ElevenLabsError('text-to-speech returned no audio');
  const alignment = toAlignment(json.normalized_alignment) ?? toAlignment(json.alignment) ?? { chars: [], starts: [], ends: [] };
  return { audio: json.audio_base64, alignment };
}
