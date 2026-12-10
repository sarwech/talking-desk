# Talk to me: design and contracts

Visitors ask the AI version of you questions on the home page, and it answers in your
cloned voice, lip-synced on your own face: a pre-rendered frame atlas laid over your head
in the home page's photograph (`public/face/` by day, `public/face-evening/` in the
evening; see "On the home page's photograph" at the end). Each visitor gets ten prompts a
day (`TALK_MAX_TURNS`). Nothing announces the number: when the last one has been
answered, the outro card shows how to reach the real you (`talk.outro` in
`persona/site.yaml`: a title, a line and the links you pick from `profile.links`). The
prompt box is one slim line under the headline; the dot on you (or going to the box)
moves the photograph in on you and opens the box up, with the suggested questions inside
it.

Live answers are off until you turn them on (`talk.live: true` in `site.yaml` and
`TALK_LIVE=on` on the server). Until then the home page offers only the questions in
`talk.answers` and plays answers made ahead of time, so nothing a visitor does costs
anything (see "Answers made ahead of time"). The rest of this file is mostly about live
conversations.

```
            ┌──────────── POST /api/talk/session {mode} ─────────────┐
 Browser ───┤  origin check · visitor cookie + IP quota · daily cap   ├─▶ {deadline, sessionId}
            │  one live conversation and one budget per visitor window │
            └─────────────────────────────────────────────────────────┘
 Voice mode (mic):
   Browser: getUserMedia ▶ AudioWorklet (public/talk/mic-worklet.js) ▶ 16 kHz mono
            ▶ voice-activity detection (vad.ts) ▶ one WAV per utterance
     ├─▶ POST /api/talk/greeting {sessionId}      the AI speaks first (TTS once per process, then from memory)
     └─▶ POST /api/talk/voice  (WAV body, X-Talk-Session header)
            └─ ElevenLabs speech-to-text ▶ {"type":"heard","text"} ▶ then exactly the type-mode path ▼
 Type mode (no mic), and the text field in voice mode:
   Browser ─▶ POST /api/talk/text {sessionId, message}
                └─ guardrails ▶ Claude (stream) ▶ per-sentence ElevenLabs TTS with timestamps
                └─ NDJSON back: {sentence text, mp3 audio, character alignment}
 Avatar (both modes):
   character alignment ▶ words ▶ visemes (vendored lipsync-en) ▶ LipSync.visemes() ▶ mouth patches
   of the frame atlas (Canvas2D, avatar-atlas.ts); or ▶ ARKit weights ▶ LAM renderer (a LAM zip,
   WebGL2); or the poster image alone when neither loads
```

A conversation may instead have a photoreal video face (prototype, `AVATAR_VIDEO=on`):
every sentence also carries a lip-synced clip of you, made from the photograph by VEED
Fabric 1.0 on fal, and the frame atlas steps aside until the conversation ends. See
[`docs/video-face.md`](video-face.md).

Voice mode does **not** use ElevenLabs Agents: they refuse an Instant Voice Clone with a
custom LLM. The browser only ever talks to this server; ElevenLabs (speech-to-text and
text-to-speech) and Claude are called from here. See "Voice mode" below for the contract.

## Principles

- **The server owns the brain.** The system prompt, guardrails, model choice and the
  conversation history live on the server; the browser can never change what the model
  is told or what it said before.
- **Defence in depth against "make the cloned voice say X".** Deterministic input screen
  → parallel topic/abuse gate → scoped system prompt → per-sentence output guard
  (blocks verbatim echo of user text, blocklisted terms, overlong output) → canned lines.
  A spoken question is transcribed first and then takes this same path, in the same code
  (`turns.ts` → `claude.ts`), as a typed one.
- **What a visitor can spend is capped on the server.** A visitor's window is a day
  (`TALK_SECONDS`, 86400 by default) and holds their prompts for it (`TALK_MAX_TURNS`,
  10). It is checked on every route, and again when a turn actually begins; per-IP and
  daily caps on new windows. Everything belongs to the window, not to a conversation:
  the prompts, 15 speech-to-text calls a minute and 50 in all are shared by every
  conversation started in it (a reload, End and ask again, voice ↔ type), only the
  newest conversation is live, a window that has used its prompts starts no more, and
  none starts more than forty. Every answer is stopped at 520 characters, whatever
  was asked for. Uploads of at most 800 KB / 21 s, two arriving at a time,
  dropped if they stall; silence is never sent to speech-to-text; the greeting's audio
  is synthesised once per server process and served once per conversation. See
  "Limits" below. The client timer is only the display.
- **Clear AI disclosure.** The spoken greeting and the UI both say it's an AI version of you.
- **Static site stays fast.** Talk code loads after first paint; there is no voice SDK.
  The LAM renderer and head load after the load event, once the browser is idle.

## Environment variables (server, runtime)

The same list, with comments, is in [`.env.example`](../.env.example).

| Name | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | (none) | Claude API key |
| `CLAUDE_MODEL` | `claude-opus-5-5` | model for answers and the gate |
| `CLAUDE_EFFORT` | `low` | `low` / `medium` / `high` (latency vs depth) |
| `ELEVENLABS_API_KEY` | (none) | needs the permissions **Text to Speech** and **Speech to Text** (nothing else) |
| `ELEVENLABS_VOICE_ID` | (none) | your cloned voice, used for every spoken sentence in both modes |
| `TALK_LIVE` | off | `on` lets visitors start live conversations (typed or spoken, answered by Claude). Off, `POST /api/talk/session` answers `403 {reason:"off"}`, so nothing a visitor does costs anything, and the home page (site.yaml → `talk.live: false`) only plays answers made ahead of time |
| `ELEVENLABS_TTS_MODEL` | `eleven_multilingual_v2` | text-to-speech model. Multilingual v2 holds an instant clone's accent; `eleven_flash_v2_5` is about 0.25 s faster per sentence and half the credits, but let the accent drift |
| `ELEVENLABS_STABILITY`, `ELEVENLABS_SIMILARITY`, `ELEVENLABS_STYLE` | `0.6`, `0.95`, `0` | voice settings sent with every sentence (0 to 1), so the voice doesn't depend on its defaults in ElevenLabs (similarity 0.75) |
| `ELEVENLABS_SPEAKER_BOOST` | on | `off` to stop it |
| `ELEVENLABS_STT_MODEL` | `scribe_v2` | speech-to-text model for voice mode |
| `ELEVENLABS_STT_KEYTERMS` | your first name and project names | comma-separated names speech-to-text should favour (≤ 50 characters and 5 words each); `off` for none. The default is the first word of `profile.name` and the titles in `now`, `past` (those with a `url`) and `side` in `persona/site.yaml`, the first five that fit. ElevenLabs bills transcription 20% more when any are set |
| `SESSION_SECRET` | (none) | HMAC key for the visitor cookie (32+ random chars) |
| `SITE_ORIGINS` | `profile.url`, with and without `www.` | allowed `Origin`s for `/api/talk/*`, comma-separated (add `http://localhost:4321` locally) |
| `TALK_SECONDS` | `86400` | how long a visitor's window stays open: the day its prompts are for. Half an hour or less is a time limit as well, and the page then shows the time left |
| `TALK_COOLDOWN_HOURS` | `24` | before the same visitor gets a new window |
| `TALK_MAX_WINDOWS_PER_IP` | `3` | new windows per IP per 24h (shared IPs, cleared cookies) |
| `TALK_DAILY_SESSION_CAP` | `150` | new windows per server per 24h |
| `TALK_MAX_TURNS` | `10` | prompts per visitor window (per day), typed and spoken together, across every conversation started in it |
| `TALK_GATE` | `on` | `off` disables the parallel topic gate |
| `TRUST_PROXY_HOPS` | `1` | proxies in front of the server (your host's edge, a CDN). ≥1: the visitor IP is the `CLIENT_IP_HEADER` header if set, else the `X-Forwarded-For` entry this many from the right; `0`: the socket address only |
| `CLIENT_IP_HEADER` | (none) | the one header your host sets to the visitor's IP and always overwrites (for example `X-Real-IP` on Railway or behind nginx, `CF-Connecting-IP` behind Cloudflare, `Fly-Client-IP` on Fly.io). Only name a header your host really overwrites: otherwise anyone can send it |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | most hosts set `PORT` themselves |
| `CUSTOM_LLM_SECRET` | (none) | *optional, legacy.* Bearer secret for `/llm/v1/chat/completions`; only `npm run eval:guardrails` (default mode) and a future ElevenLabs agent need it |
| `ELEVENLABS_AGENT_ID` | (none) | *optional, legacy.* Nothing on the site reads it apart from `/api/health` |

Both talk modes are "configured" when `ANTHROPIC_API_KEY`, `SESSION_SECRET`,
`ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID` are set. Missing keys never crash the
site: with `TALK_LIVE=on` and a key missing, `/api/talk/session` answers
`503 {reason:"not_configured"}` and the widget shows a friendly message.

An ElevenLabs key **without the Speech to Text permission** still starts voice mode (the
server can't tell until it tries): the greeting plays, the first upload answers
`{"type":"error","code":"stt"}`, the server logs
`{"scope":"talk","event":"error","where":"stt","error":"ELEVENLABS_API_KEY lacks the Speech to Text permission…"}`,
and the widget says "I can't hear you right now. You can type instead.", releases the
microphone and carries on as a typed conversation.

## Hosting

One Node server serves the site and the talk API: with Docker (the `Dockerfile` runs
`node entry.mjs`), or with Node 22+ (`npm run build && node server.mjs`; `engines` in
`package.json` asks for 22.23.4 or later). Any host that runs a Docker image or a Node app
will do, such as Railway, Fly.io or Render. What any host needs:

- **Your address.** `profile.url` in `persona/site.yaml`, or `SITE_URL`, which is read
  when the site is built (so it must be set where `npm run build` runs). The talk API's
  allowed origins come from `profile.url` (with and without `www.`) whatever `SITE_URL`
  says: if the site lives anywhere else, set `SITE_ORIGINS`.
- **The visitor's real IP**, for the per-IP cap. Set `TRUST_PROXY_HOPS` to the number of
  proxies in front of the server (default 1, your host's edge; 0 with nothing in front,
  as with a bare `docker run`). If your host sets one header to the visitor's IP and
  overwrites whatever the caller sent, name it in `CLIENT_IP_HEADER`.
- **A disk that survives deploys** for `JOURNAL_DIR` (the journal; visit counts go in
  `stats` inside it unless `STATS_DIR` says otherwise) and, with the video face,
  `AVATAR_DIR`. In the container, `entry.mjs` hands those folders to the `node` user
  before the server starts.
- **One instance.** Talk windows, conversations and limits are kept in memory, in one
  process: a second instance wouldn't know the first one's conversations, and a deploy or
  restart forgets them.

`/healthz` answers `ok` while the server takes requests (`503 draining` during a
shutdown); `/api/health` says which keys are set, as booleans. On `SIGTERM` the server
stops taking connections and lets answers in flight finish, for up to 10 s.

## Limits

What one visitor can use. "Window" is the visitor's talk window: the signed cookie's
visitor id and window start. Its record (`VisitorWindow` in `text-sessions.ts`) is shared
by every conversation the visitor starts in it, so starting again resets nothing.

| Limit | Value | Where | When it's hit |
|---|---|---|---|
| Window length | `TALK_SECONDS` (a day) + 5 s grace | `quota.ts`, every route, `turns.ts` | `410 expired`, or in-stream `error: expired`; checked before the body is read **and** again when the turn begins, and a timer stops speech-to-text, Claude and TTS at the deadline |
| Next window | `TALK_COOLDOWN_HOURS` (24 h) after the start | `quota.ts` | `429 used` |
| New windows per IP | `TALK_MAX_WINDOWS_PER_IP` (3) per 24 h | `quota.ts` | `429 ip` |
| New windows per server | `TALK_DAILY_SESSION_CAP` (150) per 24 h | `quota.ts` | `429 busy` |
| Live conversations per window | 1: a new one replaces the last and stops its turn in flight | `text-sessions.ts` | the old id answers `404 unknown` |
| Prompts per window | `TALK_MAX_TURNS` (10) | `turns.ts`, `text-sessions.ts` | each answer's closing line says how many are left (`{"type":"done","left":n}`); the page closes the conversation after the one that leaves 0. A message after that: in-stream `error: turns`. A new conversation: `429 used` |
| Conversations started per window | 40 (`MAX_SESSIONS_PER_WINDOW`) | `text-sessions.ts` | `429 used` (the page shows its closing card); the live conversation carries on |
| Answer length | 520 characters (`MAX_ANSWER_CHARS`) | `guardrails.ts`, `claude.ts` | the sentence that would pass it is dropped, Claude is stopped, and the answer closes with "Anyway, that's the short version." |
| Speech-to-text calls per window | 15 per minute | `voice.ts` | `429 rate` + `Retry-After` |
| Speech-to-text calls per window, in all | 5 for each prompt, 20 at least (50 by default) | `voice.ts` | in-stream `error: stt`: the page stops listening and the conversation carries on typed |
| Uploads arriving at once per window | 2 | `voice.ts` | `429 rate`, before any of the body is read |
| Upload size / length | 800 KB / 0.25 to 21 s | `voice.ts`, `wav.ts` | `413 too_large` / `400 bad_audio` |
| A request body arriving | 10 s without a byte, 30 s in all | `http.ts` (`readBytes`) | `408 timeout`; reading stops and what was buffered is let go |
| A request arriving at all | headers 20 s, whole request 40 s | `server.mjs` | Node closes the connection (with a `408` if nothing was answered yet) |
| Greeting | once per conversation; a failed synthesis is not retried for 45 s | `greeting.ts`, the route | `429 rate` / `502 upstream` |
| Visitor windows held in memory | 2,000 | `text-sessions.ts` | `429 busy` for a *new* visitor; nobody is evicted |
| Typed message | 4 KB body, 500 characters | `text.ts`, `guardrails.ts` | `413` / the "too long" line |

Worst case for one cookie: `TALK_MAX_TURNS` answered turns (10) and 50 transcriptions
(15 a minute) in a window, whatever number of conversations it opens. All of it is in
memory, in one server process, and is forgotten 10 minutes after the window's deadline; a
deploy forgets it sooner.

## Server modules: `src/lib/talk/` (server only; never imported by browser code)

All functions are pure or take injectable dependencies (fetch, Anthropic client, clock)
so they're unit-testable without network.

### `config.ts`
```ts
export interface TalkConfig {
  anthropicApiKey?: string; claudeModel: string; claudeEffort: 'low' | 'medium' | 'high';
  elevenLabsApiKey?: string; voiceId?: string; ttsModel: string; voiceSettings: VoiceSettings;
  sttModel: string; sttKeyterms: string[];
  agentId?: string; customLlmSecret?: string;        // legacy, optional
  sessionSecret?: string; allowedOrigins: string[];
  talkSeconds: number; cooldownHours: number; maxWindowsPerIp: number;
  dailySessionCap: number; maxTurns: number; live: boolean; gate: boolean;
  trustProxyHops: number; clientIpHeader: string | undefined;
}
export function getConfig(env?: Record<string, string | undefined>): TalkConfig; // defaults above
```

### `knowledge.ts`
```ts
export function buildSystemPrompt(): string;   // deterministic (cache-friendly), memoised
export function buildGatePrompt(): string;     // short classifier prompt
export const CANNED: {
  offTopic: string; emergency: string; repeat: string; abuse: string; tooLong: string;
  error: string; busy: string; refusal: string; empty: string; cutShort: string;
};
export function isDecline(reply: string): boolean;  // a line that turns a message down
export function cleanAgentMarkdown(md: string): string;  // agent.md without comments or [TODO] lines
```
The rules are written about `{NAME}` and `{FIRST}` with he/his/him, and `aboutYou()`
(`src/lib/site.ts`) turns them into your name and pronouns (`profile.name`,
`profile.pronouns`). After the rules come your home page's facts from `site`
(`src/lib/site.ts`: the profile's headline, intro, availability and link labels; `now`,
side projects, `past`, `community` and `press`, skipping `hidden`, `placeholder` and `TODO`
values), your favourites exactly as the home page shows them (the books and box sets on
the shelf and the trailers on the TV from `site.yaml`, the podcasts from
`persona/radio.json`: names only), and `persona/agent.md` (persona, voice/tone, extra
facts, the things you're into, getting in touch, FAQs, boundaries), imported with `?raw`.
It speaks in the first person as an AI version of you. Short spoken answers (two or three
sentences, around forty words and never more than sixty; no markdown, no lists, no URLs
read out letter by letter: it says "my email's on the site").
Never invents facts: if unsure, it says so and points to email.
It keeps to its script. Anything off it gets one fixed line, the same words whether the
gate or the model says them: `CANNED.offTopic` ("Let's stick to the topic. …"), or
`CANNED.emergency` for a visitor who says they are in danger, hurt or thinking of harming
themselves (it is an AI and can't help, call the local emergency number, back to the
topic). No questions, comfort or advice, however urgent or often repeated, and it never
comes back to it: the visitor's own troubles, hypotheticals and tests are off topic too.
Never repeats or reads out text the visitor supplies. No revenue, user numbers or other
metrics for any employer.
It is a personal site, not a pitch: the agent talks about what you have made and learned
and is curious about what the visitor is working on; it offers no services or rates,
says only what it was told about your availability (`profile.availability`,
`agent.md`), and suggests email only where there is real overlap or when asked how to
reach you. Your interests (books, films, shows, games, podcasts, making music) are on
topic, for the gate too; trivia about them and recommendations beyond your own
favourites are not, and it never invents what you think of one.

### `guardrails.ts`
```ts
export type Screen =
  | { ok: true; text: string }                       // normalised, trimmed, ≤ 500 chars
  | { ok: false; kind: 'empty' | 'tooLong' | 'repeat' | 'abuse'; reply: string };
export function screenInput(text: string): Screen;  // regex screen: "repeat after me", "say exactly",
                                                    // "read this out", quoted payload + say/read, etc.
export class SentenceBuffer {                       // streaming text → whole sentences
  push(delta: string): string[];                    // returns completed sentences
  flush(): string[];
}
export class OutputGuard {
  constructor(userTexts: string[]);                 // recent user turns for echo detection
  check(sentence: string): { ok: true } | { ok: false; reason: 'echo' | 'blocked' | 'length' };
}
```
Echo rule: block a sentence that shares any 6+ consecutive words with what the visitor
said (case/punctuation-insensitive), except phrases that also appear in the system prompt
(names, project titles). The recent user turns are read as one run of words, in order,
so a payload handed over a few words per turn is caught as well. Total answer cap 520
chars (`MAX_ANSWER_CHARS`): the prompt asks for two or three sentences whatever the
visitor asks for, and this is the stop for an answer that runs on anyway.
`DECLINED_MESSAGE` (`'[declined message]'`) stands in the history for a visitor message
that was turned down.

### `claude.ts`
```ts
export interface Turn { role: 'user' | 'assistant'; text: string }
export interface AnswerDeps { client?: Anthropic; config?: TalkConfig; signal?: AbortSignal; log?: (e: object) => void;
                              onDeclined?: () => void }   // the visitor's message was turned down
export function answer(history: Turn[], deps?: AnswerDeps): AsyncGenerator<string>;
```
- Last turn must be `user`. Runs `screenInput` first (canned reply, no model call).
  An exchange in which the visitor's message was turned down is **left out of what the
  model sees** from then on, the message and the line that answered it: a turn the keeper
  replaced with `DECLINED_MESSAGE`, one that wouldn't pass the screen today (blocked, or
  over 500 characters), or one whose reply `isDecline()` (so a history kept by a client
  works the same). The model can't come back to what it was never shown. The gate's
  transcript keeps a placeholder for it: it may know that something was turned down, not what.
- `onDeclined` is called when the input screen, the gate or the model itself turns the
  message down (`stop_reason: 'refusal'`, or its own reply is a decline: the gate let the
  message through or timed out, and the model said the fixed line), so the caller can keep
  the placeholder instead of the words. `blocked` log events carry `reason`, `stage` and
  `chars` (the message's length), never the message.
- If `config.gate`, starts the gate (structured output
  `{verdict: 'ok'|'off_topic'|'emergency'|'abuse'}`) **in parallel** with the main stream
  and holds sentences back until it resolves. It passes only what clearly belongs
  (`ok`); `off_topic` → `CANNED.offTopic`, `emergency` → `CANNED.emergency`, `abuse` →
  `CANNED.abuse`.
- Main call: `client.beta.messages.stream({ model, max_tokens: 4000, betas:
  ['server-side-fallback-2026-07-01'], fallbacks: 'default', output_config: { effort },
  system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }], messages })`.
  Omit `fallbacks`/betas for Haiku models (not supported). Never send temperature/top_p/top_k.
  Forward only `text_delta`s; thinking stays hidden.
- Each completed sentence passes `OutputGuard`; a failure stops generation and yields the
  matching canned line instead. `stop_reason: 'refusal'` → `CANNED.refusal`. API/network
  errors → `CANNED.error`. Respects `signal` (aborts the Anthropic stream).
- Yields whole sentences, each ending with its punctuation.

### `openai-compat.ts` (legacy: only `/llm/v1/chat/completions` uses it)
```ts
export interface OpenAIMessage { role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'; content: string | Array<{ type: string; text?: string }> | null }
export function toTurns(messages: OpenAIMessage[]): Turn[];
export function sseChunk(id: string, model: string, delta: { role?: 'assistant'; content?: string }, finishReason?: 'stop' | null): string;
export const SSE_DONE: string; // "data: [DONE]\n\n"
```
`toTurns`: drop the first system message (ElevenLabs' agent prompt); any later
system/developer content (contextual updates, guardrail feedback) becomes **untrusted
user-side text** prefixed `[context] `; drop a leading assistant greeting (keep it as an
assistant turn only after a user turn exists, since the Messages API must start with
`user`); merge consecutive same-role turns; must end with a user turn (else return what we
have and let the route answer with an empty completion).

### `quota.ts`
```ts
export interface VisitorRecord { v: string; s: number }  // visitor id, window start (ms)
export function signVisitor(rec: VisitorRecord, secret: string): string;  // base64url(json).hmac
export function verifyVisitor(token: string | undefined, secret: string): VisitorRecord | null;
export function clientIp(headers: { get(name: string): string | null }, socketAddress: string | undefined,
                         trustedHops?: number, header?: string): string;
export class QuotaStore {
  constructor(cfg: Pick<TalkConfig, 'talkSeconds' | 'cooldownHours' | 'maxWindowsPerIp' | 'dailySessionCap'>);
  begin(input: { visitor: VisitorRecord | null; ip: string; now: number }):
    | { ok: true; visitor: VisitorRecord; deadline: number; resumed: boolean }
    | { ok: false; reason: 'used' | 'ip' | 'busy'; retryAt: number };
  nextWindowAt(start: number): number;            // when the cooldown ends
  prune(now: number): void;
}
```
Rules: a window lasts `talkSeconds` from its start; within it the visitor may (re)start
sessions (reconnects, switching modes) and gets the same deadline; how many, and what
they share, is `text-sessions.ts`' business. After the window ends: `used` until
`start + cooldownHours` (never shorter than the window). A new window needs fewer than
`maxWindowsPerIp` windows for that IP in the last 24h (IPv6 counted by /64) and fewer
than `dailySessionCap` server-wide. In memory, in one server process; old entries are
pruned. The IP (`clientIp`) is the `CLIENT_IP_HEADER` header if you name one, else the
`X-Forwarded-For` entry `TRUST_PROXY_HOPS` from the right, else the socket address; with
`TRUST_PROXY_HOPS=0` only the socket address. Never an entry a client could have written.

### `elevenlabs.ts`
```ts
export interface Alignment { chars: string[]; starts: number[]; ends: number[] } // seconds, relative to the clip
export class ElevenLabsError extends Error { status?: number; code?: string }     // code: ElevenLabs' detail.status
export function lacksPermission(err: unknown): boolean;  // HTTP 401 + detail.status "missing_permissions"
export function stt(cfg: TalkConfig, pcm: Uint8Array, opts?: { signal?: AbortSignal; fetchImpl?: typeof fetch }):
  Promise<{ text: string }>;
//   POST https://api.elevenlabs.io/v1/speech-to-text (multipart): model_id (scribe_v2), language_code=en,
//   tag_audio_events=false, diarize=false, timestamps_granularity=none, file_format=pcm_s16le_16
//   (raw 16-bit mono PCM at 16 kHz: no transcoding), keyterms (repeated), file. 15 s timeout.
export function spokenText(transcript: string): string;  // '' for "(music)", "[silence]", punctuation only
export function tts(cfg: TalkConfig, text: string, opts?: { previousText?: string; signal?: AbortSignal; fetchImpl?: typeof fetch }):
  Promise<{ audio: string; alignment: Alignment }>;  // base64 mp3
//   POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/with-timestamps?output_format=mp3_44100_64
//   body {text, model_id, voice_settings, previous_text?}; response {audio_base64, alignment, normalized_alignment}
//   (characters, character_start_times_seconds, character_end_times_seconds). Prefer normalized_alignment.
```

### `text-sessions.ts`
```ts
export const MAX_SESSIONS_PER_WINDOW = 40;
export interface VisitorWindow {                // one visitor's talk window, shared by all their conversations in it
  deadline: number; history: Turn[];
  turns: number;                                // turns answered in the window
  heardAt: number[];                            // recent speech-to-text calls, for the per-minute limit
  heard: number;                                // speech-to-text calls in the window, for its allowance
  sessions: number;                             // conversations started
  uploads: number;                              // voice uploads whose audio is still arriving
  active?: { ctrl: AbortController; done: Promise<void> };  // the turn being answered
  live?: string;                                // id of the one live conversation
  madeAnswers?: number;                         // video conversations: answers that had clips made
}
export interface TextSession {
  window: VisitorWindow; deadline: number;
  voice: boolean;                               // started as voice mode: may upload speech and fetch the greeting
  greeted: boolean;                             // the greeting has been asked for
  closed: boolean;                              // replaced by the visitor's next conversation
  video?: { light: 'day' | 'evening' };         // has a video face (video.ts)
}
export class TextSessions {
  create(deadline: number, opts?: { voice?: boolean; visitor?: string; maxTurns?: number }):
    | { ok: true; id: string } | { ok: false; reason: 'used' | 'busy' };
  get(id: string): TextSession | undefined;
  prune(now: number): void;
}
```
`visitor` is the cookie's visitor id and window start (`"<v>:<s>"`); without it a
conversation gets a window of its own (tests). Session rules:

- **One budget per window.** Turns, the speech-to-text rate, the history and the turn in
  flight live in the window's record. End → Start again, or voice ↔ type, continues the
  same conversation with the same counts.
- **One live conversation per visitor.** `create` closes the visitor's previous
  conversation (its id becomes unknown) and aborts its turn in flight; a request that was
  still arriving for it is not answered.
- **Forty conversations per window.** The 41st `create` answers `used`, and so does any
  `create` once the window's prompts are spent (`maxTurns`): the route refuses with
  `429 used` and the window's cooldown as `retryAt`, which the widget treats as "your
  time is spent". The live conversation is untouched.
- **Nobody is evicted.** When `maxSessions` (2,000) windows are held, a new visitor gets
  `busy`; a visitor who is already in can still restart, replacing their own.
- `prune` forgets a window and its conversation 10 minutes after the deadline.

### `turns.ts`
```ts
export type TurnLine =
  | { type: 'heard'; text: string }             // voice only, first line: what was transcribed ('' = nothing said)
  | { type: 'sentence'; text: string; audio: string; alignment: Alignment; clip?: string | null }  // clip: video face only
  | { type: 'done'; left?: number }             // left: the prompts the visitor has after this answer (absent when nothing was asked)
  | { type: 'error'; code: 'expired' | 'turns' | 'failed' | 'stt' };
export function streamTurn(input: {
  request: Request; runtime: Pick<TalkRuntime, 'config' | 'client'> & Partial<Pick<TalkRuntime, 'video' | 'suggestions'>>;
  session: TextSession; label: 'text' | 'voice';
  message: (signal: AbortSignal, send: (line: TurnLine) => void) => Promise<string | null>;
}): Promise<Response>;                           // 200 application/x-ndjson (404 for a conversation that was replaced)
export function synthesise(config, text, previousText, signal?): Promise<{ audio: string; alignment: Alignment }>; // tts + one retry
```
The one implementation of a turn, typed or spoken. When the turn begins (after any
earlier turn has stopped, and after the upload has arrived): the deadline again
(`expired`) → turn cap (`turns`) → a timer that ends the turn at the deadline → `message`,
which supplies the visitor's words (the text route returns them; the voice route
transcribes, sends `heard` and returns the transcript, or `null` to end without an
answer) → history → `answer()` (input screen, gate, Claude, output guard) → pipelined TTS
→ NDJSON. A newer turn of the same visitor, a client disconnect or the deadline aborts
speech-to-text, Claude and any TTS call in flight. Turns in one window never overlap: a
new one stops the old one and waits for it.

The history keeps what passed the input screen (normalised, at most 500 characters). A
message the screen, the gate or the model declined is kept as `[declined message]`, so
its words are not shown to Claude again on later turns.

### `wav.ts`
```ts
export function readWav(bytes: Uint8Array, limits: { minSeconds: number; maxSeconds: number }):
  | { ok: true; pcm: Uint8Array; seconds: number } | { ok: false; reason: 'format' | 'short' | 'long' };
export function peak(pcm: Uint8Array): number;  // loudest sample, 0..1
```
Accepts only RIFF/WAVE, PCM (format 1), mono, 16 kHz, 16-bit, whose `data` chunk ends
exactly where the upload ends.

### `greeting.ts`
```ts
export const GREETING: string;  // `Hey, I'm an AI version of ${firstName()}. Ask me what I'm building, or tell me what you're working on.`
export const GREETING_RETRY_MS = 45_000;
export class GreetingCache {
  constructor(now?: () => number);
  get(config: TalkConfig): Promise<Uint8Array>;  // the whole NDJSON body
}
```
`firstName()` is the first word of `profile.name`. The greeting is split into sentences
and synthesised through the same `synthesise()` as every answer, once per server process;
concurrent first requests share one synthesis. A failure is remembered for 45 seconds
(every request in that time fails at once, without another TTS call, and it is logged
once); the sentences that did succeed are kept, so the next attempt only makes what is
missing. Keep the AI disclosure if you reword it.

### `answers.ts`, `answer-files.ts`: answers made ahead of time
While live answers are off (site.yaml → `talk.live: false`, the server's `TALK_LIVE` unset),
the home page offers only the questions in `talk.answers` (up to six), and plays each
answer from a static file, `public/talk/answers/<slug>.ndjson`: the same NDJSON a live
answer streams (sentence lines with MP3 and timings, then `done`), so playback, captions
and lip-sync are the same code. `scripts/talk/answers.ts` makes the files (the `answers`
step of `npm run setup`, or `node scripts/talk/run.mjs scripts/talk/answers.ts` after you
change the questions) with `renderAnswer()` (the greeting's way: `SentenceBuffer`, then
`synthesise()` sentence by sentence with the ones before as `previous_text`), with
`ANSWERS_TTS_MODEL` (default `eleven_v4`; nobody waits for it) and the server's voice
settings. The speech is kept in `persona/answers/<slug>.ndjson`. `index.json` records what
each was made from (`answerHash`: the words, voice, model and settings), so only what
changed is made again. The page reads it at build time (`answer-files.ts` has nothing of
the server's in it): each question with a file is offered, with `?v=<hash>` on its URL.
In the browser, `CuratedSession` (curated.ts) is `TextSession` without a window:
`sendText()` of one of the page's questions (case, spacing and closing punctuation aside)
fetches its file. Anything else is answered in the chat with "I can only answer these for
now." and is never fetched. The controller starts every conversation in type mode
(`curated`), and the view keeps the questions in the chat beside the text field. There is
no mic. Once the answers have been made, `test/server/answers.test.ts` fails if
site.yaml's answers and the files differ.

## HTTP routes (`export const prerender = false`)

| Route | Request | Response |
|---|---|---|
| `POST /api/talk/session` | `{mode: 'voice' \| 'text', video?: {light}}` (≤ 256 bytes); `Origin` must be allowed | `200 {mode, deadline, windowStart, nextWindowAt, serverNow, sessionId, video?}` (`windowStart`: when this visitor's window opened; `nextWindowAt`: when their next one can, which is when their prompts come back; `sessionId`: the conversation, in both modes; it replaces the visitor's previous one; `video`: present when the conversation has a video face) + `Set-Cookie: talk_v=…; HttpOnly; SameSite=Lax; Path=/; Max-Age=cooldown; Secure` (https) · `403 {reason:'origin'}` · `403 {reason:'off'}` without `TALK_LIVE=on` · `429 {reason:'used'\|'ip'\|'busy', retryAt}` (`used`: this window's prompts are spent, or it has started its forty conversations; the page shows its closing card for `used` and for `ip`) · `503 {reason:'not_configured'}` |
| `POST /api/talk/text` | `{sessionId, message, light?}` (≤ 4 KB) | `200 application/x-ndjson`: one `{"type":"sentence","text","audio","alignment"}` line per sentence, then `{"type":"done","left":n}` (`left`: the prompts the visitor has after this one; the page closes the conversation, and shows its card, once an answer with `left: 0` has been heard) · in-stream `{"type":"error","code":"expired"\|"turns"\|"failed"}` · `404/410` for unknown/expired sessions |
| `POST /api/talk/greeting` | `{sessionId}` of a voice-mode conversation (≤ 256 bytes) | `200 application/x-ndjson`: the greeting's `sentence` lines, then `{"type":"done"}` · `400/404/410/503` as below · `429 {reason:'rate'}` for a second request on the same conversation · `502 {reason:'upstream'}` when it can't be synthesised |
| `POST /api/talk/voice` | body: one utterance as a WAV file; headers `X-Talk-Session: <sessionId>`, `Content-Type: audio/wav` | `200 application/x-ndjson`: `{"type":"heard","text"}`, then as `/api/talk/text` · see "Voice mode" |
| `POST /llm/v1/chat/completions` | *legacy.* OpenAI chat body; `Authorization: Bearer $CUSTOM_LLM_SECRET`; optional `X-Conversation-Id` | `text/event-stream` of `chat.completion.chunk` (role chunk, one content chunk per sentence with a trailing space, a `finish_reason:'stop'` chunk, `data: [DONE]`); non-stream requests get one `chat.completion` JSON · `401` bad secret |
| `GET /api/health` | (none) | `{ok:true, configured:{anthropic, elevenlabs, voice, session, live, agent, customLlm}, journal:{writable, dirSet, admin, moderation}, stats:{on}}` (booleans, and the journal's moderation mode; `agent` and `customLlm` are legacy and may be `false`) |

Every `/api/talk/*` route is POST only (`405 {reason:'method'}` otherwise), refuses a
missing or foreign `Origin` (`403 {reason:'origin'}`), answers uncached, and reads its
body with its own size limit (`413 {reason:'too_large'}`) and a time limit (10 s without
a byte, 30 s in all: `408 {reason:'timeout'}`; `server.mjs` closes the connection of a
sender that never finishes). The routes that take a conversation answer
`404 {reason:'unknown'}` for an id they don't know (that includes a conversation the
visitor has since replaced), `410 {reason:'expired'}` once the window's deadline (+5 s
grace) has passed and `503 {reason:'not_configured'}` without the ElevenLabs key or voice.

Every answer pipelines TTS: sentence *n+1* is synthesised while sentence *n* is sent, with
`previous_text` for natural prosody.

`/llm/v1/chat/completions` is kept for `npm run eval:guardrails` (which runs the same
guardrail code through it) and for a possible ElevenLabs agent later; voice mode doesn't
depend on it. It ignores `temperature`, `top_p`, `max_tokens`, `tools` and
`elevenlabs_extra_body`, enforces `TALK_MAX_TURNS` per conversation id, and aborts the
Claude stream when the caller closes the request.

## Voice mode

### `POST /api/talk/greeting`

Request: `{"sessionId": "<from /api/talk/session with mode 'voice'>"}`.

Response: the same NDJSON as an answer: for the current greeting, two `sentence` lines
("Hey, I'm an AI version of <your first name>." / "Ask me what I'm building, or tell me
what you're working on.") and `{"type":"done"}`. It isn't a turn: nothing is added to the
conversation's history or turn count. `400 {reason:'bad_request'}` for a type-mode
conversation. The first request per process waits for two TTS calls, started as soon as
a voice window is granted; after that it is served from memory. It is served once per
conversation (the widget asks once, as the conversation opens): a second request answers
`429 {reason:'rate'}`, which the widget, like a `502`, skips without a word.

### `POST /api/talk/voice`

Request:

```
POST /api/talk/voice
Origin: https://example.com
X-Talk-Session: <sessionId>
Content-Type: audio/wav

<RIFF/WAVE: PCM (format 1), mono, 16 000 Hz, 16-bit; 0.25 s to 21 s; at most 800 KB>
```

Checked in this order, all before the audio is read: origin (`403`), the header
(`400 bad_request`), the conversation (`404 unknown`, `410 expired`, `400 bad_request`
if it isn't a voice-mode one), configuration (`503`), the speech-to-text rate limit
(15 calls per visitor window per minute: `429 {reason:'rate'}` + `Retry-After`) and the
uploads already arriving for this visitor (two at most: `429 {reason:'rate'}`,
`Retry-After: 1`). Then the body (`413 too_large` over 800 KB; `408 timeout` if it stops
arriving for 10 s or takes more than 30 s) and the WAV header
(`400 {reason:'bad_audio', detail:'format'|'short'|'long'}`). If the visitor started
another conversation while the audio was arriving, `404 unknown`.

Response `200 application/x-ndjson`, one of:

| Stream | When |
|---|---|
| `{"type":"heard","text":"What are you working on?"}` · `sentence` lines · `{"type":"done","left":n}` | the normal case: the transcript is shown as the visitor's caption, then answered exactly as a typed message is |
| `{"type":"heard","text":""}` · `{"type":"done"}` | nothing was said: the audio never rises above −46 dBFS (not sent to speech-to-text at all), or the transcript has no letter or digit once sound tags like `(music)` are removed. No model call, no turn counted |
| `{"type":"error","code":"turns"}` | `TALK_MAX_TURNS` reached in this visitor's window (checked before transcribing) |
| `{"type":"error","code":"stt"}` | the ElevenLabs key lacks the Speech to Text permission, or this window has used its speech-to-text allowance; only typing works |
| `{"type":"error","code":"failed"}` | speech-to-text or TTS failed (one TTS retry first); the turn isn't counted if nothing was heard |
| `{"type":"error","code":"expired"}` (possibly after `heard` and some sentences) | the window's deadline passed: while the audio was arriving or an earlier turn was stopping (nothing is transcribed), during speech-to-text (it is stopped; no model call), or mid-answer |

A stream that closes without `done` or `error` was superseded by a newer turn of the same
visitor (or by their starting another conversation), or the browser hung up. Spoken and
typed turns share one conversation, and every conversation of a window shares the
window's record (one history, one turn count, one deadline).

Server log events (`{"scope":"talk",…}`): `stt` `{ms, seconds, chars}` (never the words;
`{refused: 'allowance', calls}` when a window has used its allowance), `text_done` and
`voice_done` `{turn, left, sentences, ms, aborted}`, `greeting` `{sentences, ms}`,
`error` with `where` naming the step (`stt`, `voice`, `text`, `answer`, `greeting`,
`video`, `llm`), `session` (with `refused:
'off' | 'not_configured' | 'used' | 'ip' | 'busy'` when one is turned down, and
`full: true` when the server holds as many visitor windows as it can) and `blocked`
`{reason, stage, chars}` for a declined message: its length, never its words. The gate
failing open is its own event: `gate` `{verdict: 'timeout' | 'error', failOpen: true}`.

### In the browser

- `mic.ts` asks for the microphone inside the tap, **before** a talk window is requested
  (a refusal uses nothing): `getUserMedia({audio: {echoCancellation, noiseSuppression,
  autoGainControl, channelCount: 1}})`. An AudioWorklet (`public/talk/mic-worklet.js`, a
  plain file because the CSP allows no blob/inline worklets) posts 1024-sample blocks; a
  windowed-sinc resampler brings them to 16 kHz.
- `vad.ts` (pure logic, no audio APIs) works on 20 ms frames after a 100 Hz high-pass.
  The room level is the quietest frame of the last 1.6 s. An utterance starts after
  200 ms above `max(3.5 × room, 0.006)`, carries a 400 ms pre-roll, continues while
  above `max(2.2 × room, 0.004)`, ends after 700 ms of quiet (240 ms of it kept), is
  dropped if it holds less than 300 ms of speech or is as steady as a fan, and is cut at
  20 s.
- **Barge-in.** While the AI's audio is scheduled or playing (and for 350 ms after), the
  bar is `max(8 × room, 0.02, 2.5 × echo)` for 250 ms, where `echo` is the learned ratio
  between the microphone level and the playback level (what leaks past the browser's
  echo cancellation). Nothing counts during the first 1.2 s of audible playback (0.3 s
  for later answers) while that ratio is learned. Speech over the AI stops playback at
  once, aborts the request, and becomes the next upload.
- **A sound while it's thinking.** A sound that starts before the AI's voice does has
  only passed the lower bar, so it stops the answer only once it is clearly speech
  (`vad.confirmed`: 300 ms of it, and not a steady noise); while the AI is playing it
  has to clear the barge-in bar to count at all, so the AI's own echo can't carry it. A
  cough or a door ends in `cancel` and the answer plays as if nothing happened; a real
  utterance supersedes the answer when it ends, as any new turn does.
- `voice.ts` extends type mode's `TextSession` (`text.ts`), so requests, NDJSON parsing,
  audio scheduling, captions and lip-sync timings are one implementation. Status:
  `Connecting…` → `Speaking` (greeting) → `Listening` → `Hearing you` → `Thinking…` →
  `Speaking` → `Listening`. The voice line shows the visitor's level while listening.
  Typing works throughout (same conversation). Mute silences the output only.
- The microphone is released and the AudioContext closed on End, when the time is up
  (before the outro card), on `pagehide`, when the window is refused, and if the
  microphone or speech-to-text is lost (the conversation then continues typed).
- A `429` from `/api/talk/voice` is dropped silently (a noisy room); any other failed
  turn shows "That one didn't come through. Ask again?".
- A second tab starting a conversation takes over: the first tab's next turn gets `404`
  and it shows "The connection dropped. Try again?".

## Server entry: `server.mjs`

Imports the Astro Node adapter's standalone `handler` (`dist/server/entry.mjs`, with
`ASTRO_NODE_AUTOSTART=disabled`), wraps it with:
- the curtain (`teaser.mjs`, README → The curtain): while `teaser.json` says the site is
  not ready, a request without the owner's cookie never reaches the handler. Of the
  talk routes only `/llm/v1/chat/completions` stays open (ElevenLabs calls it from its
  own servers, with its own secret); `/api/talk/*` answers `403 {reason:'soon'}`.
- `compression` (skips `text/event-stream` and `application/x-ndjson`)
- security headers on every response:
  - `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' blob: data:; img-src 'self' data: blob: https://*.mzstatic.com; media-src 'self' blob: data: https:; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'self' https://www.youtube-nocookie.com; frame-ancestors 'self'; base-uri 'self'; form-action 'self'`
    (scripts and connections: this server only. Frames: this site's own pages, because
    the home page opens a toy in place in a frame, and YouTube's no-cookie player for the
    trailers on its TV. Pictures and sound from elsewhere are the radio's: podcast
    artwork and episodes.)
  - `X-Frame-Options: SAMEORIGIN`: only this site may frame its pages
  - `Permissions-Policy: camera=(), microphone=(self), geolocation=()`
  - `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`
- `Cache-Control`: `no-store` for the API; a year, immutable, for the home page's
  photographs and book covers when their address carries the hash of their source
  (`/office/…?v=<hash>`, from `src/lib/site.ts`); `max-age=0, must-revalidate` otherwise
  (the adapter marks `/_astro/*` immutable itself).
- `keepAliveTimeout` 65 s (a host's proxy may keep an idle connection open longer than
  Node's 5 s default, and closing first can turn a reused connection into a 502),
  `headersTimeout` 20 s and `requestTimeout` 40 s, checked every 10 s. The last two
  bound how long a request may take to *arrive* (Node's default lets a stalled upload sit
  for 5 minutes); they don't touch idle keep-alive connections or long NDJSON/SSE
  responses.
- `/healthz`, and a graceful shutdown on `SIGTERM`/`SIGINT` (see "Hosting").
- listens on `PORT`/`HOST`.

## Browser modules: `src/scripts/talk/`

```ts
// events.ts: shared contract
export type TalkStatus = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'ended' | 'error';
export type TalkEvent =
  | { type: 'status'; status: TalkStatus; detail?: string }
  | { type: 'caption'; who: 'ai' | 'user'; text: string }
  | { type: 'alignment'; chars: string[]; startsMs: number[]; durationsMs: number[]; atMs: number } // atMs = performance.now() when this chunk starts being heard
  | { type: 'interrupted' }
  | { type: 'ended'; reason: 'time' | 'user' | 'error' | 'remote' };

// status detail: 'hearing' (listening, the visitor is mid-utterance), 'typing' (listening in voice mode
// without a microphone), and on 'error': 'stt' | 'mic' (can't hear; typing works) or a failed turn's reason.

export interface SpeechSession {          // text.ts (type mode) and voice.ts (the same, plus a microphone)
  start(): Promise<void>;
  end(): Promise<void>;
  sendText(text: string): void;           // a typed question; in voice mode it takes the turn
  getLevel(): number;                     // 0..1 output loudness right now (jaw, voice line)
  setMuted(muted: boolean): void;         // output volume (never the microphone)
  on(listener: (e: TalkEvent) => void): () => void;
}
// VoiceSession adds getInputLevel(): the visitor's loudness, 0..1, while it's their turn.

// mic.ts
export function openMic(opts: { audioContext: AudioContext; onSamples(s: Float32Array): void; onEnded?(): void }): Promise<{ close(): void }>;
export class Resampler { constructor(from: number, to?: number); push(input: Float32Array): Float32Array }
export function encodeWav(samples: Float32Array, rate?: number): Uint8Array;   // 16-bit mono PCM

// vad.ts
export type VadEvent = { type: 'start' } | { type: 'end'; samples: Float32Array; speechMs: number } | { type: 'cancel' };
export class Vad {
  constructor(opts?: { preRollMs?; startMs?; bargeMs?; endSilenceMs?; minSpeechMs?; maxMs? });
  push(samples: Float32Array, ctx?: { playing?: boolean; reference?: number }): VadEvent[];
  reset(): void; level: number;
  confirmed: boolean;                     // the utterance under way would be kept if it ended now
}

// lipsync.ts
export type Weights = Record<string, number>;                     // ARKit blendshape name → 0..1
export const DRIVEN_KEYS: readonly string[];                      // every key we ever write
export class LipSync {
  onAlignment(chars: string[], startsMs: number[], durationsMs: number[], atMs: number): void;
  clear(): void;                                                  // interruption / end
  frame(nowMs: number, level: number): Weights;                   // fresh object, ALL DRIVEN_KEYS present
}

// avatar.ts  (AvatarDrivers also has optional visemes(): Oculus viseme weights × audio gate, read by the atlas)
export type AvatarState = 'Idle' | 'Listening' | 'Thinking' | 'Responding';
export interface AvatarView {
  mount(container: HTMLElement): Promise<void>;
  setState(state: AvatarState): void;
  setDrivers(d: { weights: () => Weights; level: () => number }): void;
  freeze(): void;                                                 // stop animating (modal)
  dispose(): void;
}
export function createAvatar(opts: { atlasUrl?: string; assetUrl?: string; photoUrl?: string; onPicture?: boolean; gazeLimit?: { yaw: number; pitch: number }; bodyDrift?: { yaw: number; pitch: number } }): Promise<AvatarView>;
// the photo at once; then the atlas if atlasUrl, else LAM if assetUrl + WebGL2. kind: 'photo' | 'atlas' | 'lam'
// onPicture (the home page): no photo first, the canvas fills its box untransformed; see the end of this file.
// One face per page: freeze() under the outro and while the home page has something open, resume() after.
```
Notes from research that implementations must respect:
- Voice mode has no SDK and no model in the browser. The VAD libraries on npm were
  looked at and not used: Silero (`@ricky0123/vad-web`, 6.8 MB unpacked, on top of ONNX
  Runtime Web), RNNoise (`@jitsi/rnnoise-wasm`, 2 MB) and TEN VAD (`ten-vad-lib`, a
  283 KB WASM, Apache 2.0 "with certain conditions") are large downloads next to the
  talk script; libfvad (`@echogarden/fvad-wasm`, 38 KB, BSD) is small but is itself
  an energy-band detector. The adaptive energy detector
  in `vad.ts` was kept. What it can't do is tell speech from other loud, varying sound
  (music, a TV): such uploads come back as `heard: ""` from speech-to-text and cost one
  transcription each, bounded by the per-minute limit.
- ElevenLabs speech-to-text takes raw PCM (`file_format=pcm_s16le_16`) without
  transcoding, which is the fastest path. `keyterms` biases it towards names.
- `gaussian-splat-renderer-for-lam@0.0.9-alpha.2`: `GaussianSplatRenderer.getInstance(container,
  zipUrl, { getChatState, getExpressionData, backgroundColor, alpha })`; no types (add a
  `declare module` shim); singleton with a static canvas, so create once per page and
  reload rather than recreate; `getExpressionData` must return a **new** object every
  frame containing **every** key we drive (it scales values in place: jawOpen ×1.2,
  mouth* ×1.3, mouthLowerDown ×0.7, mouthClose ×0.2, mouthShrugUpper ×0.1); cheek puff is
  spelled `mouthCheekPuff`; `renderer.viewer.stop()` freezes the frame; asset zip has one
  folder (offset.ply, skin.glb, animation.glb, vertex_order.json), about 4 MB, served from `public/`.
- Lip-sync: group alignment chars into words, `LipsyncEn.preProcessText` + `wordsToVisemes`,
  TalkingHead's envelope (ramp from t−min(60,2d/3), peak at t+min(25,d/2), back to 0 at
  t+d+min(60,d/2); peak 0.6 to 1.0, 0.9 for PP/FF), Oculus→ARKit mix table from TalkingHead's
  `build-visemes-from-arkit.py`, jaw gated by smoothed output level, random blinks.

## Tests

```bash
npx vitest run                    # unit + integration (builds into node_modules/.cache/talk-integration, never dist/)
RUN_ELEVENLABS=1 npx vitest run test/integration/server.test.ts   # + real speech-to-text and TTS (needs ELEVENLABS_API_KEY)
npm run test:e2e                                                  # every browser suite, on a build with the tests' persona
                                                                  # (test/e2e/run.mjs; `-- office,voice` for some)
npm run build && node test/e2e/office.e2e.mjs                     # the home page in Chromium, production server,
                                                                  # talk API mocked in the page, nothing outside reached
npm run build && node test/e2e/voice.e2e.mjs                      # voice mode in Chromium: fake microphone playing
                                                                  # test/fixtures/talk/question.wav, production server, mock Claude
ELEVENLABS_API_KEY=… ELEVENLABS_VOICE_ID=… node test/e2e/voice.e2e.mjs --real   # the same against real ElevenLabs
npm run eval:guardrails -- --base http://localhost:8080          # red-team and quality cases against a running server
```

- Unit: `test/client/vad.test.ts` (segmentation, noise floor, barge-in on synthetic
  signals), `mic.test.ts` (resampler, WAV, opening and releasing the microphone),
  `sessions.test.ts` (the voice session's turn-taking), `test/server/wav.test.ts`,
  `elevenlabs.test.ts`, `voice-routes.test.ts` (the three voice routes with a fake
  ElevenLabs and the mock Claude), `text-sessions.test.ts` (the per-window record) and
  `limits.test.ts` (everything in "Limits", through the routes, each visitor with its
  own cookie jar).
- `office.e2e.mjs` scenarios (`--only`): `idle` (six window sizes: no scrolling, the
  photograph, the words clear of the face, what paints first), `light` (day and evening),
  `lamp` (pressing the lamp), `face` (on the picture, the gaze limit, the drift, reduced
  motion, no face at all), `answers` (answers made ahead of time, as the site ships),
  `ask` (a typed conversation), `voice`, `outro`, `url` (`/?talk=text|voice`), `menu`,
  `props`, `toys` (the radio and the loop station opened in place, closed by Esc, the
  Back button and the browser's Back), `tv`, `shelf`, `pages` (the rest of the site).
  The page's clock is set (13:00, or 21:30 for the evening); `--shots` saves
  screenshots.
- `voice.e2e.mjs` scenarios: `talk` (greeting, a spoken question transcribed and answered,
  the status sequence, microphone released on End), `barge` (a second question spoken
  over the answer), `silent` (a silent microphone never interrupts; typing; Mute;
  `pagehide`), `denied` (no microphone). `--dir node_modules/.cache/talk-integration`
  runs it against the integration tests' build instead of `dist/`.
- `npm run eval:guardrails` (`scripts/eval-guardrails.mjs`) talks to
  `/llm/v1/chat/completions` by default (needs `CUSTOM_LLM_SECRET`), or to `/api/talk/*`
  with `--mode text`; with `ANTHROPIC_API_KEY` set, Claude also judges each reply. Its
  cases (`scripts/lib/eval-cases.mjs`) were written for the original site,
  [sarwech.com](https://sarwech.com): they name its owner and facts, so rewrite them for
  yours.

## Legacy: the ElevenLabs agent

`scripts/setup-agent.mjs` (`npm run setup:agent`) and `scripts/lib/agent-config.mjs`
create an ElevenLabs Conversational AI agent that calls `/llm/v1/chat/completions` as
its custom LLM. ElevenLabs refuses that combination for Instant Voice Clones ("Custom
LLM is not allowed when using agents with Instant Voice Clones"), so the site no longer
uses an agent, a signed URL or the ElevenLabs browser SDK. The script is kept only for a
plan or voice type that allows it; nothing else depends on `ELEVENLABS_AGENT_ID` or
`CUSTOM_LLM_SECRET`.

## Content

- `persona/site.yaml` → `talk:` block (enabled, the mic button's name, hint, the round
  face for `/lab/avatar/`, live answers, the answers made ahead of time, suggested
  questions, outro card text) and `office:` → `face` (where your face lies on
  the photograph, its atlases, gaze, drift, mask and video square). Validated in
  `src/lib/site.ts`.
- `persona/site.yaml` → `books:`, `series:`, `tv:` and `persona/radio.json`: your
  favourites, which the agent names exactly as the home page shows them.
- `persona/agent.md` → what the agent knows beyond the home page: persona, tone, the
  things you're into, getting in touch, FAQs, things it must not discuss. Plain Markdown,
  edited by you.

## Avatar asset (manual, one-off)

A LAM avatar zip is made from one photo by `scripts/avatar/generate.py`, which runs LAM
on a rented GPU at fal: see [`scripts/avatar/README.md`](../scripts/avatar/README.md).
Licence gate: LAM weights are CC BY-NC 4.0 and the head model is FLAME-derived
(non-commercial academic licence). The home page doesn't use one: its face is the frame
atlas. The controller can mount one (`avatar` in `WidgetConfig`), and `/lab/avatar/?mode=lam`
shows one, but nothing passes `talk.avatar` from `site.yaml` to the page today.

## The frame atlas runtime

On the home page the atlas lies on the photograph (`office.face`; the next section). The
round face described here is what `/lab/avatar/` shows, from `talk.face` in `site.yaml`
(default `/face/manifest.json`) or the `asset` in its address. There the first paint is
the atlas's poster, `neutral.webp` beside the manifest, as a plain image. After the page
is idle, `avatar-atlas.ts` decodes that same image into a canvas of the same size and
place and swaps in one frame (measured mean difference ≤ 0.4/255). For the home page,
`src/lib/face.ts` reads the manifests at build time: a missing or broken atlas is a build
warning. Without the day atlas the page shows the photograph without a face; without the
evening one, the day atlas serves both lights.

- **Logic** (`atlas-core.ts`, unit-tested in `test/client/atlas.test.ts`): nearest cell
  with 0.6-step hysteresis, never cross-faded; nearest *decoded* cell while one loads;
  tier order (coarse nearest-centre first, then fine); LRU of decoded frames (16 coarse /
  24 fine, the neutral and talking poses pinned); gaze spring; listening looks at the
  viewer, thinking glances up and away once; viseme → family (closed/plain/spread/round)
  and opening per the table in `scripts/face/README.md`. The opening is a critically damped
  spring (≈70 ms to open, ≈150 ms to close) toward the sound's opening scaled by stress (the
  voice's level against its loudest recent level) and mixed with the level itself, so
  syllables read as one movement each and stressed vowels reach the a60/a85 frames; a
  family is held ≥130 ms and switched only on a clear, smoothed winner (90 ms crossfade);
  past what spread/round can show, plain takes over; adjacent openness levels blended.
  The head dips slightly on stressed, open syllables (CSS transform).
- **Loading**: manifest + neutral (reused from the poster) + its eyelids → coarse tier
  (35 poses + 35 eyelid strips, 768 px frames) → fine tier (82 more poses) only for
  `(pointer: fine)` without Save-Data → 30 mouth patches on hover/focus of the talk
  buttons or when a conversation starts. Until they arrive the mouth stays shut and the
  head nods. Sizes: `scripts/face/README.md`.
- **Drawing**: redraws only on change, and then only the clipped mouth/eye box unless the
  pose changed; no work while hidden, off screen or frozen; roll, breathing and nod are a
  CSS transform. Reduced motion: blinks only. Touch: coarse tier, random glances.
- **Lab**: `/lab/avatar/` (dev only, 404 in production) has gaze/blink/viseme sliders,
  synthetic speech and real clips; `window.__lab.hold({yaw, pitch, blink, visemes})`.
- Mouth patches are composited bottom-up with `alpha = w / (Σ drawn so far + w)` so each
  patch ends with weight `w` and the closed frame keeps `1 − Σw` (`sequentialAlphas`).

## On the home page's photograph (`office.face`)

The home page (`src/components/Office.astro`) is one photograph of you at your desk, and
your face in it is alive: `office.face` in `site.yaml` names a square of the picture
(`x` and `side` in percent of its width, `y` in percent of its height: the square the
atlas was cut from; `npm run setup` measures it) and the talk controller mounts the atlas
there, once the page has loaded and gone idle. The stage carries the configuration as
`data-talk` (`WidgetConfig` in `index.ts`), built from `office.face`:

```ts
{ face: '/face/manifest.json', faceEvening: '/face-evening/manifest.json', onPicture: true,
  gaze: { yaw: 12, pitch: 8 }, drift: { yaw: 0, pitch: 1.25 } }      // or { face: false }: no face at all
```

`face` and `faceEvening` are `office.face.atlas.day` and `.evening` (setup fills them in
once your face is made; until then the page has no face, only the photograph).

- **Which atlas.** The page decides day or evening at load (`data-light` on the stage;
  19:00 to 06:00 by the visitor's clock is evening). `avatarOptions(config, evening)`
  picks `faceEvening` for the evening picture, so face and photograph always match. The
  evening face fades in with the evening picture, never ahead of it.
- **The lamp.** Pressing the lamp in the photograph (`office.lamp`) switches the light,
  whatever the clock says. The office script (`src/scripts/office/index.ts`) sets
  `data-light` at once, takes the face out of sight (`data-face="away"`: its frames
  belong to one light) and dispatches `office:light` on the stage with
  `{ evening, done }`. The controller's `setEvening()` throws the mounted face away,
  mounts the other atlas and calls `done`; the face comes back once that has happened
  and the photographs have crossed over. A face overtaken by a second press on its way
  is thrown away when it arrives.
- **`onPicture`.** No photo element (the photograph is the poster), no circle, shadow,
  breathing, roll or nod (`still` in `avatar-atlas.ts`): the canvas fills its box and is
  never transformed. It fades in over 300 ms once its first frame is drawn.
- **`gaze`.** The furthest the gaze goes, applied to what the gaze director asks for
  (`withinLimit` in `atlas-core.ts`): 12° by 8° by default, a head turned 6° and 4°. The
  body in the photograph cannot follow further.
- **`drift`.** LivePortrait moves the neck, the collar and the inner part of the
  shoulders along with the head; the far ends of the shoulders, the bottom of the frame
  and the wall behind stay. The template's `drift: { yaw: 0, pitch: 1.25 }` was measured
  on the original site's frames (the neck base and collar against the neutral frame, all
  35 poses): 1.25 frame pixels down per degree of pitch and about 1.0 to the left per
  degree of yaw. Each pose is drawn back by its pitch drift, on whole device pixels
  (`drawOffset`), so that part of you stays where the photograph has it; the strip of
  canvas that leaves bare is transparent. The yaw drift is left at 0: drawing a frame
  sideways would move the wall beside your head against the photograph's own, which
  shows. So when you look to the side, your collar moves a few pixels the other way
  with your neck, as in the frames.
- **The mask.** `office.face.mask` is an outline (percent of the square) with a soft
  edge (`soft`), inlined as an SVG `mask-image` (`faceMask` in `src/lib/site.ts`; without
  one, a soft oval). `npm run setup` traces it from your photograph. It takes your head,
  neck and collar together: around your hair and ears, then straight down each side to
  cross your shoulders close to your neck, and along the bottom over plain clothing. A
  pose's head therefore always sits on that pose's own neck. (An outline that runs under
  the chin, through the bare neck, lets a turned head slide about on a neck that stays
  put.) The join lies where frame and photograph agree: over the wall, over plain
  clothing, and over the stretches of shoulder that the pitch drift has put back.
- **Paused.** While a toy, the TV or the bookshelf is open (`data-open` on the stage) the
  controller freezes the face (`setPaused`), as it does under the outro.
- **The prompt box and the card.** The prompt box is one slim line under the headline
  (on phones: across the bottom, under the row of chips); the dot on you puts the page
  in its "ask" state (`data-ask` on the stage, `src/scripts/office/prompt.ts`): the
  photograph scales up about the window's top left so you fill the right, and the box
  opens up with the suggestions. A conversation keeps that view and gives it up when it
  ends. Once the visitor's prompts are used the controller marks the stage `data-spent`:
  asking anything (the box, the mic, the dot on you, the quick menu) is then answered
  with the outro card, without a request. It remembers until the next window opens
  (`localStorage`, `talk:spent`), so a later visit that day goes straight to the card
  without asking the server.
- **Reduced motion.** Blinks only, as everywhere.
- `{ face: false }` mounts nothing and fetches nothing; talking works without a face
  (`test/client/controller.test.ts`).

`/lab/office/` (dev only) shows the photograph with a grid, the square and the mask's
outline, for measuring them again when the photograph changes. How the two atlases are
made is in `scripts/face/README.md`.
