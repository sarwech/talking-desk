/**
 * One turn of a conversation, typed or spoken, as a streamed response.
 *
 * NDJSON goes out as the answer is produced: one line per sentence with its
 * MP3 and character timings, then {"type":"done"}. TTS is pipelined: the next
 * sentence is synthesised while the current one is being sent. A client
 * disconnect, a newer turn of the same visitor or the deadline stops Claude
 * and any ElevenLabs call in flight.
 *
 * A conversation with a video face (video.ts) sends each sentence with its
 * clip as well, once the clip is there (the page shows him listening
 * meanwhile). Every sentence of the answer is made at once, so the whole
 * answer is about as late as its longest sentence. A suggested question
 * already answered on video is answered again from the store: no Claude, no
 * TTS, no waiting, and it doesn't count against the window's made answers.
 */
import { answer, type Turn } from './claude';
import type { TalkConfig } from './config';
import { ElevenLabsError, tts, type Alignment } from './elevenlabs';
import { DECLINED_MESSAGE, screenInput } from './guardrails';
import { json, logEvent, NO_STORE, ndjsonLine } from './http';
import type { TalkRuntime } from './runtime';
import type { TextSession, VisitorWindow } from './text-sessions';
import { questionKey, type Light, type VideoFaces } from './video';

export const DEADLINE_GRACE_MS = 5_000;
/** Sentences synthesised at once: the one being sent and the next. */
const TTS_AHEAD = 2;
/** With a video face: sentences being made at once (each clip takes seconds to make). */
const VIDEO_AHEAD = 4;
const PREVIOUS_TEXT_CHARS = 300;

/** `clip` (video conversations only): the sentence's clip, or null when it couldn't be made (the page shows the words alone). */
export type SentenceLine = { type: 'sentence'; text: string; audio: string; alignment: Alignment; clip?: string | null };

export type TurnLine =
  /** Voice mode: what speech-to-text made of the upload ('' for noise). */
  | { type: 'heard'; text: string }
  | SentenceLine
  /** `left`: the prompts the visitor has left after this answer (absent when nothing was asked: noise, the greeting). */
  | { type: 'done'; left?: number }
  /** `stt`: speech-to-text is unavailable (the API key lacks the permission), so only typing works. */
  | { type: 'error'; code: 'expired' | 'turns' | 'failed' | 'stt' };

export type Send = (line: TurnLine) => void;

export interface TurnInput {
  request: Request;
  runtime: Pick<TalkRuntime, 'config' | 'client'> & Partial<Pick<TalkRuntime, 'video' | 'suggestions'>>;
  session: TextSession;
  /** Names the log events: text_done / voice_done. */
  label: 'text' | 'voice';
  /**
   * The visitor's message. Voice mode transcribes here and sends its "heard"
   * line. Null ends the turn without an answer; the callback has then sent
   * whatever closes the stream. Only called once any earlier turn has stopped.
   */
  message: (signal: AbortSignal, send: Send) => Promise<string | null>;
}

export async function streamTurn({ request, runtime, session, label, message }: TurnInput): Promise<Response> {
  const { config, client } = runtime;
  // A video face, if this conversation was given one when it started (and the server has one).
  const video = session.video && runtime.video ? { faces: runtime.video, session: session.video } : undefined;
  // Replaced by the visitor's next conversation (while this request's body was arriving).
  if (session.closed) return json(404, { reason: 'unknown' });
  // Turns, history and the turn in flight belong to the visitor's window, not to this conversation.
  const win = session.window;

  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  request.signal.addEventListener('abort', stop, { once: true });
  // Gone already (while the body was read): the listener would never fire.
  if (request.signal.aborted) stop();
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  // Register before waiting, so a third turn supersedes this one rather than racing it.
  const previous = win.active;
  const mine = (win.active = { ctrl, done });
  if (previous) {
    previous.ctrl.abort();
    await previous.done;
  }

  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send: Send = (line) => {
        if (open) controller.enqueue(ndjsonLine(line));
      };
      const turn = async () => {
        if (ctrl.signal.aborted || session.closed) return; // superseded or hung up while waiting
        // The route checked the deadline before the body arrived and before any earlier turn finished.
        const msLeft = session.deadline + DEADLINE_GRACE_MS - Date.now();
        if (msLeft <= 0) return send({ type: 'error', code: 'expired' });
        if (win.turns >= config.maxTurns) return send({ type: 'error', code: 'turns' });
        // From here on the deadline stops whatever is in flight: speech-to-text, Claude, TTS.
        const timer = setTimeout(() => {
          send({ type: 'error', code: 'expired' });
          ctrl.abort();
        }, msLeft);
        try {
          const started = Date.now();
          const text = await message(ctrl.signal, send);
          if (text === null || ctrl.signal.aborted) return;
          // A video conversation: a suggested question that already has its answer on video is said again
          // as it was. Anything else must be made, and a window may only have so many answers made.
          const curated = video && (runtime.suggestions ?? []).some((q) => questionKey(q) === questionKey(text));
          // (Kept in one light and asked in the other: the same words, with the clips this light still needs.)
          const replay = curated ? video.faces.store.answer(text) : undefined;
          const free = replay ? await video!.faces.cached(video!.session.light, replay) : false;
          if (video && !free && (win.madeAnswers ?? 0) >= video.faces.config.liveAnswers) return send({ type: 'error', code: 'turns' });
          win.turns += 1;
          const left = Math.max(0, config.maxTurns - win.turns);
          // The history holds what passed the screen (at most MAX_INPUT_CHARS), never a message that
          // was declined: Claude sees the history again on every later turn.
          const screened = screenInput(text);
          const asked: Turn = { role: 'user', text: screened.ok ? screened.text : DECLINED_MESSAGE };
          win.history.push(asked);
          const declined = () => void (asked.text = DECLINED_MESSAGE);
          const face = video ? { faces: video.faces, light: () => video.session.light, win } : undefined;
          const result = replay
            ? await sayAgain(replay, face!, config, ctrl, send, left)
            : await speak([...win.history.slice(0, -1), { role: 'user', text }], config, client, ctrl, send, declined, left, face);
          const sent = result.sent;
          if (sent.length) win.history.push({ role: 'assistant', text: sent.join(' ') });
          if (video && result.made) win.madeAnswers = (win.madeAnswers ?? 0) + 1;
          // The first answer a suggested question gets on video is its answer from then on.
          if (curated && !replay && result.complete && sent.length && !ctrl.signal.aborted) video!.faces.store.keepAnswer(text, sent);
          logEvent({ event: `${label}_done`, turn: win.turns, left, sentences: sent.length, ms: Date.now() - started, aborted: ctrl.signal.aborted, ...(video ? { video: replay ? 'replay' : result.made ? 'made' : 'cached' } : {}) });
        } finally {
          clearTimeout(timer);
        }
      };
      turn()
        .catch((err) => {
          if (ctrl.signal.aborted) return;
          logEvent({ event: 'error', where: label, error: err instanceof Error ? err.message.slice(0, 160) : String(err) });
          send({ type: 'error', code: 'failed' });
        })
        .finally(() => {
          request.signal.removeEventListener('abort', stop);
          ctrl.abort(); // nothing may outlive the response
          if (win.active === mine) win.active = undefined;
          release();
          if (open) {
            open = false;
            controller.close();
          }
        });
    },
    cancel() {
      open = false; // enqueue/close throw once the reader has cancelled
      ctrl.abort();
    },
  });

  return ndjsonResponse(stream);
}

export function ndjsonResponse(body: BodyInit): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': NO_STORE,
      'x-accel-buffering': 'no',
    },
  });
}

/**
 * Streams the answer to the last turn of `history` as sentence lines and
 * returns the sentences that were sent. `declined` is called if the visitor's
 * message is turned down; `left` (the prompts they have after this one) goes
 * out with the closing line. Throws if TTS fails (after one retry); returns
 * early when `ctrl` aborts.
 */
async function speak(history: Turn[], config: TalkConfig, client: TalkRuntime['client'], ctrl: AbortController, send: Send, declined: () => void, left: number, face?: Face): Promise<Spoken> {
  const { signal } = ctrl;
  const sent: string[] = [];
  const queued: string[] = [];
  const writes: Promise<void>[] = [];
  let chain = Promise.resolve();
  let made = false;
  let complete = true;
  let chars = 0;

  try {
    for await (const sentence of answer(history, { client, config, signal, onDeclined: declined })) {
      if (signal.aborted) break;
      // A video answer is kept short: every second of it is waited for and paid for.
      if (face && chars > 0 && chars + sentence.length > face.faces.config.maxAnswerChars) {
        complete = false;
        break;
      }
      chars += sentence.length + 1;
      const previousText = queued.join(' ').slice(-PREVIOUS_TEXT_CHARS);
      queued.push(sentence);
      const line: Promise<SentenceLine> = face
        ? face.faces.sentence(face.light(), sentence, previousText, (t, p, s) => synthesise({ ...config, ttsModel: face.faces.config.ttsModel }, t, p, s), face.win, signal).then((v) => {
            if (!v.cached) made = true;
            if (!v.clip) complete = false;
            return { type: 'sentence', text: v.text, audio: v.audio, alignment: v.alignment, clip: v.clip };
          })
        : synthesise(config, sentence, previousText, signal).then((clip) => ({ type: 'sentence', text: sentence, audio: clip.audio, alignment: clip.alignment }));
      line.catch(() => {});
      const write = chain.then(async () => {
        const out = await line;
        if (signal.aborted) return;
        send(out);
        sent.push(sentence);
      });
      write.catch(() => {});
      chain = write;
      writes.push(write);
      // Back-pressure: don't pull more of the answer than we can synthesise (or make).
      while (writes.length >= (face ? VIDEO_AHEAD : TTS_AHEAD)) await writes.shift();
    }
    await chain;
    if (!signal.aborted) send({ type: 'done', left });
  } catch (err) {
    if (!signal.aborted) throw err;
  }
  return { sent, made, complete };
}

/** A video face for one turn: the server's, the light the page shows now, and the window it is spent for. */
interface Face {
  faces: VideoFaces;
  light: () => Light;
  win: VisitorWindow;
}

interface Spoken {
  sent: string[];
  /** A clip had to be made for it (it wasn't all in the store). */
  made: boolean;
  /** Every sentence was sent, each with its clip. */
  complete: boolean;
}

/** A suggested question's kept answer, said again: from the store, and any clip this light lacks made now. */
async function sayAgain(sentences: string[], face: Face, config: TalkConfig, ctrl: AbortController, send: Send, left: number): Promise<Spoken> {
  const tts = { ...config, ttsModel: face.faces.config.ttsModel };
  const lines = sentences.map((s, i) => face.faces.sentence(face.light(), s, sentences.slice(0, i).join(' '), (t, p, sig) => synthesise(tts, t, p, sig), face.win, ctrl.signal));
  for (const l of lines) l.catch(() => {});
  const sent: string[] = [];
  let made = false;
  let complete = true;
  for (const line of lines) {
    const v = await line;
    if (ctrl.signal.aborted) break;
    if (!v.cached) made = true;
    if (!v.clip) complete = false;
    send({ type: 'sentence', text: v.text, audio: v.audio, alignment: v.alignment, clip: v.clip });
    sent.push(v.text);
  }
  if (!ctrl.signal.aborted) send({ type: 'done', left });
  return { sent, made, complete };
}

/** TTS with one retry for rate limits, 5xx and network errors. */
export async function synthesise(config: TalkConfig, text: string, previousText: string, signal?: AbortSignal) {
  const opts = { previousText: previousText || undefined, signal };
  try {
    return await tts(config, text, opts);
  } catch (err) {
    const retryable = err instanceof ElevenLabsError ? err.status === 429 || (err.status ?? 0) >= 500 : err instanceof TypeError;
    if (!retryable || signal?.aborted) throw err;
    return tts(config, text, opts);
  }
}
