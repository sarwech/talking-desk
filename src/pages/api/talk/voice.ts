/**
 * POST /api/talk/voice: one spoken turn. The body is the visitor's utterance
 * as a WAV file (16-bit mono PCM at 16 kHz, 20 s at most); the session id
 * travels in the X-Talk-Session header.
 *
 * The audio is transcribed by ElevenLabs, then the transcript takes exactly
 * the path a typed message takes (src/lib/talk/turns.ts). The NDJSON answer
 * starts with {"type":"heard","text":…}, so the visitor sees what was heard.
 * Silence and noise end there, without a model call.
 */
import type { APIRoute } from 'astro';
import { lacksPermission, spokenText, stt } from '../../../lib/talk/elevenlabs';
import { json, logEvent, methodNotAllowed, ndjsonLine, originAllowed, readBytes, type BytesBody } from '../../../lib/talk/http';
import { runtime } from '../../../lib/talk/runtime';
import type { VisitorWindow } from '../../../lib/talk/text-sessions';
import { DEADLINE_GRACE_MS, ndjsonResponse, streamTurn, type TurnLine } from '../../../lib/talk/turns';
import { peak, readWav } from '../../../lib/talk/wav';

export const prerender = false;

/** The browser sends at most 20 s (640 KB); the rest is headroom. */
const MAX_BODY_BYTES = 800 * 1024;
const LIMITS = { minSeconds: 0.25, maxSeconds: 21 };
/** Nothing louder than this (about -46 dBFS) is anyone speaking; don't pay to transcribe it. */
const SILENT_PEAK = 0.005;
/** Speech-to-text calls per visitor per minute: far more than a conversation needs, far fewer than a loop. */
const STT_PER_MINUTE = 15;
const MINUTE_MS = 60_000;
/**
 * Speech-to-text calls one window may make in all: several for each prompt it
 * has (a noisy room is heard, found to be nothing, and heard again), and no
 * more, because a window is open all day. Past that, speech isn't transcribed
 * and the conversation carries on typed.
 */
const sttAllowance = (maxTurns: number) => Math.max(20, maxTurns * 5);
/**
 * Uploads one visitor may have arriving at once. A browser sends one
 * utterance at a time (two, for a moment, when a barge-in overtakes the last);
 * each one is buffered up to MAX_BODY_BYTES while it arrives.
 */
const MAX_UPLOADS = 2;

function recentCalls(win: VisitorWindow, now: number): number[] {
  return (win.heardAt = win.heardAt.filter((t) => t > now - MINUTE_MS));
}

export const POST: APIRoute = async ({ request }) => {
  const rt = runtime();
  const { config, textSessions } = rt;
  if (!originAllowed(request, config.allowedOrigins)) return json(403, { reason: 'origin' });

  // Everything about the session and the visitor's limits is checked before the audio is read.
  const sessionId = request.headers.get('x-talk-session');
  if (!sessionId) return json(400, { reason: 'bad_request' });
  const session = textSessions.get(sessionId);
  if (!session) return json(404, { reason: 'unknown' });
  if (Date.now() > session.deadline + DEADLINE_GRACE_MS) return json(410, { reason: 'expired' });
  if (!session.voice) return json(400, { reason: 'bad_request' });
  if (!config.elevenLabsApiKey || !config.voiceId) return json(503, { reason: 'not_configured' });
  // A conversation with a video face: the light the page shows now (the lamp may have changed it).
  const light = request.headers.get('x-talk-light');
  if (session.video && (light === 'day' || light === 'evening')) session.video.light = light;
  // The limits are the visitor's, shared by every conversation of their window.
  const win = session.window;
  const calls = recentCalls(win, Date.now());
  if (calls.length >= STT_PER_MINUTE) {
    const retryAfter = Math.max(1, Math.ceil((calls[0] + MINUTE_MS - Date.now()) / 1000));
    return json(429, { reason: 'rate' }, { 'retry-after': String(retryAfter) });
  }
  if (win.uploads >= MAX_UPLOADS) return json(429, { reason: 'rate' }, { 'retry-after': '1' });
  if (win.heard >= sttAllowance(config.maxTurns)) {
    logEvent({ event: 'stt', refused: 'allowance', calls: win.heard });
    return ndjsonResponse(ndjsonLine({ type: 'error', code: 'stt' } satisfies TurnLine) as Uint8Array<ArrayBuffer>);
  }

  win.uploads += 1;
  let body: BytesBody;
  try {
    body = await readBytes(request, MAX_BODY_BYTES);
  } finally {
    win.uploads -= 1;
  }
  if (!body.ok) return body.response;
  const wav = readWav(body.bytes, LIMITS);
  if (!wav.ok) return json(400, { reason: 'bad_audio', detail: wav.reason });

  return streamTurn({
    request,
    runtime: rt,
    session,
    label: 'voice',
    message: async (signal, send) => {
      const nothing = () => {
        send({ type: 'heard', text: '' });
        send({ type: 'done' });
        return null;
      };
      if (peak(wav.pcm) < SILENT_PEAK) return nothing();

      const started = Date.now();
      const made = recentCalls(win, started);
      // Uploads that arrived together all passed the check above; the limit is settled here, one turn at a time.
      if (made.length >= STT_PER_MINUTE || win.heard >= sttAllowance(config.maxTurns)) return nothing();
      made.push(started);
      win.heard += 1;
      let text: string;
      try {
        text = spokenText((await stt(config, wav.pcm, { signal })).text);
      } catch (err) {
        if (signal.aborted || !lacksPermission(err)) throw err;
        logEvent({
          event: 'error',
          where: 'stt',
          error: 'ELEVENLABS_API_KEY lacks the Speech to Text permission, so voice mode cannot hear anyone. Enable it on the key in ElevenLabs (Developers → API keys).',
        });
        send({ type: 'error', code: 'stt' });
        return null;
      }
      logEvent({ event: 'stt', ms: Date.now() - started, seconds: Number(wav.seconds.toFixed(2)), chars: text.length });
      if (!text) return nothing();
      send({ type: 'heard', text });
      return text;
    },
  });
};

export const ALL: APIRoute = () => methodNotAllowed(['POST']);
