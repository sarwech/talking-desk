import { describe, expect, it } from 'vitest';
import { getConfig, type TalkConfig } from '../../src/lib/talk/config';
import { ElevenLabsError, lacksPermission, spokenText, stt, tts } from '../../src/lib/talk/elevenlabs';

const cfg: TalkConfig = { ...getConfig({}), elevenLabsApiKey: 'xi-test', voiceId: 'voice/1' };

type Call = { url: string; init: RequestInit };
function fakeFetch(status: number, body: unknown) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { impl, calls };
}

describe('stt', () => {
  const pcm = new Uint8Array(Int16Array.from({ length: 1600 }, (_, i) => Math.round(8000 * Math.sin(i / 5))).buffer);

  it('uploads raw PCM for English, with no tags, no speakers and the key terms', async () => {
    const f = fakeFetch(200, { language_code: 'eng', language_probability: 1, text: ' What are you working on? ', words: [] });
    expect(await stt(cfg, pcm, { fetchImpl: f.impl })).toEqual({ text: ' What are you working on? ' });
    const call = f.calls[0];
    expect(call.url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect(call.init.method).toBe('POST');
    expect(new Headers(call.init.headers).get('xi-api-key')).toBe('xi-test');
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    const form = call.init.body as FormData;
    expect(Object.fromEntries([...form.entries()].filter(([k]) => k !== 'file' && k !== 'keyterms'))).toEqual({
      model_id: 'scribe_v2',
      language_code: 'en',
      tag_audio_events: 'false',
      diarize: 'false',
      timestamps_granularity: 'none',
      file_format: 'pcm_s16le_16',
    });
    expect(form.getAll('keyterms')).toEqual(['Sarwech', 'VEED', 'Nocodelytics', 'Lightful', 'Space Bandits']);
    const file = form.get('file') as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(pcm);
  });

  it('sends no key terms when they are switched off, and the configured model', async () => {
    const f = fakeFetch(200, { text: 'hi' });
    await stt({ ...cfg, sttKeyterms: [], sttModel: 'scribe_v1' }, pcm, { fetchImpl: f.impl });
    const form = f.calls[0].init.body as FormData;
    expect(form.has('keyterms')).toBe(false);
    expect(form.get('model_id')).toBe('scribe_v1');
  });

  it('names a key without the Speech to Text permission', async () => {
    const denied = fakeFetch(401, { detail: { status: 'missing_permissions', message: 'The API key you used is missing the permission speech_to_text to execute this operation.' } });
    const err = await stt(cfg, pcm, { fetchImpl: denied.impl }).catch((e) => e);
    expect(err).toMatchObject({ name: 'ElevenLabsError', status: 401, code: 'missing_permissions', message: 'speech-to-text failed: HTTP 401 (missing_permissions)' });
    expect(lacksPermission(err)).toBe(true);
    // A wrong key is a different problem.
    const invalid = await stt(cfg, pcm, { fetchImpl: fakeFetch(401, { detail: { status: 'invalid_api_key', message: 'bad' } }).impl }).catch((e) => e);
    expect(lacksPermission(invalid)).toBe(false);
    expect(lacksPermission(new TypeError('fetch failed'))).toBe(false);
  });

  it('throws a typed error on HTTP errors, bad bodies and a missing key', async () => {
    await expect(stt(cfg, pcm, { fetchImpl: fakeFetch(500, 'oops').impl })).rejects.toMatchObject({ status: 500 });
    await expect(stt(cfg, pcm, { fetchImpl: fakeFetch(200, { words: [] }).impl })).rejects.toBeInstanceOf(ElevenLabsError);
    const f = fakeFetch(200, {});
    await expect(stt({ ...cfg, elevenLabsApiKey: undefined }, pcm, { fetchImpl: f.impl })).rejects.toThrow('not configured');
    expect(f.calls).toHaveLength(0);
  });

  it('passes an abort signal through', async () => {
    const ctrl = new AbortController();
    const impl = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const p = stt(cfg, pcm, { fetchImpl: impl, signal: ctrl.signal });
    ctrl.abort(new Error('hung up'));
    await expect(p).rejects.toThrow('hung up');
  });
});

describe('spokenText', () => {
  it('keeps what was said, tidied', () => {
    expect(spokenText('  What are you\n working on?  ')).toBe('What are you working on?');
    expect(spokenText('So (laughs) what is VEED?')).toBe('So what is VEED?');
    expect(spokenText('3')).toBe('3');
  });

  it('treats sound tags and punctuation as nothing said', () => {
    for (const noise of ['', '   ', '(music)', '[silence]', '(wind) (footsteps)', '...', '?!', '♪']) expect(spokenText(noise), noise).toBe('');
  });
});

describe('tts', () => {
  const alignment = { characters: ['H', 'i', '.'], character_start_times_seconds: [0, 0.1, 0.2], character_end_times_seconds: [0.1, 0.2, 0.3] };
  const normalized = { characters: ['H', 'i'], character_start_times_seconds: [0, 0.12], character_end_times_seconds: [0.12, 0.25] };

  it('posts the text and returns audio with normalized alignment', async () => {
    const f = fakeFetch(200, { audio_base64: 'SUQz', alignment, normalized_alignment: normalized });
    const out = await tts(cfg, 'Hi.', { previousText: 'Hello there.', fetchImpl: f.impl });
    expect(out).toEqual({ audio: 'SUQz', alignment: { chars: ['H', 'i'], starts: [0, 0.12], ends: [0.12, 0.25] } });
    const call = f.calls[0];
    expect(call.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/voice%2F1/with-timestamps?output_format=mp3_44100_64');
    expect(call.init.method).toBe('POST');
    const headers = new Headers(call.init.headers);
    expect(headers.get('xi-api-key')).toBe('xi-test');
    expect(headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(String(call.init.body))).toEqual({
      text: 'Hi.',
      model_id: 'eleven_multilingual_v2',
      voice_settings: { stability: 0.6, similarity_boost: 0.95, style: 0, use_speaker_boost: true },
      previous_text: 'Hello there.',
    });
  });

  it('omits previous_text when there is none and falls back to alignment', async () => {
    const f = fakeFetch(200, { audio_base64: 'SUQz', alignment, normalized_alignment: null });
    const out = await tts(cfg, 'Hi.', { fetchImpl: f.impl });
    expect(out.alignment.chars).toEqual(['H', 'i', '.']);
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ text: 'Hi.', model_id: 'eleven_multilingual_v2', voice_settings: { stability: 0.6, similarity_boost: 0.95, style: 0, use_speaker_boost: true } });
  });

  it('returns an empty alignment when timings are missing or inconsistent', async () => {
    const broken = { characters: ['a', 'b'], character_start_times_seconds: [0], character_end_times_seconds: [1, 2] };
    const out = await tts(cfg, 'ab', { fetchImpl: fakeFetch(200, { audio_base64: 'SUQz', normalized_alignment: broken }).impl });
    expect(out.alignment).toEqual({ chars: [], starts: [], ends: [] });
  });

  it('throws on errors and missing audio', async () => {
    await expect(tts(cfg, 'x', { fetchImpl: fakeFetch(429, { detail: 'too_many_concurrent_requests' }).impl })).rejects.toMatchObject({ status: 429 });
    await expect(tts(cfg, 'x', { fetchImpl: fakeFetch(200, { alignment }).impl })).rejects.toThrow('no audio');
    await expect(tts({ ...cfg, voiceId: undefined }, 'x', { fetchImpl: fakeFetch(200, {}).impl })).rejects.toThrow('not configured');
  });

  it('passes an abort signal through', async () => {
    const ctrl = new AbortController();
    const impl = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const p = tts(cfg, 'x', { fetchImpl: impl, signal: ctrl.signal });
    ctrl.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
  });
});

// One real call (a few characters of credit). Run with: RUN_ELEVENLABS=1 ELEVENLABS_API_KEY=… npx vitest run test/server/elevenlabs.test.ts
describe.runIf(process.env.RUN_ELEVENLABS === '1')('tts against the real API', () => {
  it('returns MP3 audio and character timings', async () => {
    const real: TalkConfig = {
      ...getConfig(process.env),
      voiceId: process.env.ELEVENLABS_VOICE_ID ?? 'CwhRBWXzGAHq8TQ4Fs17',
      ttsModel: 'eleven_flash_v2_5',
    };
    const out = await tts(real, 'Hi, nice to meet you.', { previousText: 'Hello.' });
    const mp3 = Buffer.from(out.audio, 'base64');
    expect(mp3.length).toBeGreaterThan(1000);
    // ID3 tag or an MPEG frame sync
    expect(mp3.subarray(0, 3).toString() === 'ID3' || (mp3[0] === 0xff && (mp3[1] & 0xe0) === 0xe0)).toBe(true);
    expect(out.alignment.chars.length).toBeGreaterThan(10);
    expect(out.alignment.starts).toHaveLength(out.alignment.chars.length);
    expect(out.alignment.ends.at(-1)).toBeGreaterThan(0.5);
    for (let i = 1; i < out.alignment.starts.length; i++) expect(out.alignment.starts[i]).toBeGreaterThanOrEqual(out.alignment.starts[i - 1]);
    console.log(
      `[elevenlabs] ${mp3.length} bytes, ${out.alignment.chars.length} chars, ${out.alignment.ends.at(-1)}s: "${out.alignment.chars.join('')}"`,
    );
  });
});
