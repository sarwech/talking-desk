# The video face (prototype)

> Written for the original site, [sarwech.com](https://sarwech.com): where it says Sarwech, he or Railway, read you and your host. Paths are this template's.

A photoreal, lip-synced video of Sarwech answering on the home page, in place of
the frame atlas, for conversations the server gives one. Branch
`claude/photoreal-avatar`; off by default (`AVATAR_VIDEO=on` turns it on).

## The one rule

**A conversation never changes how he looks or sounds.** Mixing pre-rendered
video answers with the sprite face for everything else would show two
different people with two different voices, one after the other. So:

- **One voice.** Every spoken sentence, pre-made or live, is the same ElevenLabs
  voice (his clone, `ELEVENLABS_VOICE_ID`) through the same `synthesise()` as
  today. A clip keeps the audio it was made from, so a sentence heard again is
  the same take. The clips' speech uses ElevenLabs' most faithful model
  (`eleven_multilingual_v2`, `AVATAR_TTS_MODEL`), not the fast one the live talk
  uses (`eleven_flash_v2_5`): a clip is made once and kept, so speed doesn't
  matter there. A new voice or model gives new clip addresses, so old clips are
  never mixed with new ones.
- **One renderer.** Every clip, and the "listening" loop between answers, is
  VEED Fabric 1.0 (on fal) given **the same still**: a 1,200 px square of the
  home page's own photograph, his head and both shoulders, in the light the page
  shows. Nothing else ever draws his face during that conversation.
- **Decided once.** The server decides when a conversation starts whether it gets
  a video face (switched on, fal key, budget left). It never changes its mind
  mid-conversation. A conversation without one is exactly today's (the frame
  atlas), from start to end. The atlas and the video only ever swap at the edges
  of a conversation.
- **Never his voice without his face.** If a sentence's clip can't be made (fal
  fails twice), the page shows that sentence as words, in its turn, without
  playing it.

## Answers made ahead of time (what the site ships with)

While live answers are off (site.yaml → `talk.live: false`), the home page only offers the
questions in `talk.answers`, and their clips are made ahead of time too, by the same
script as their speech (`scripts/talk/answers.ts`, with `FAL_KEY`): for every sentence,
one clip per light, from the still for that light and the sentence's speech padded with
the same silence as below (0.35 s before, 0.6 s after), re-encoded smaller with ffmpeg
(the same frames, no sound track; about a quarter of the size). They are static files,
`public/talk/answers/clips/<slug>-<sentence>-<light>.mp4`; each sentence line of the
answer's file carries both (`clips: {day, evening}`), with the padded speech they were
made from and its timings moved by the silence. The rule holds the same way: the page
gives the conversation the video face only if every question offered has its clips
(`answersVideo` in the page's config), and puts it up, with its listening loop, before
anything is said (`beforeLive`); each sentence then plays with its clip for the light the
page shows. Nothing reaches the server or fal while a visitor watches. Six answers,
32 clips: $14.60 of fal, 11 MB.

## How it works (live conversations)

```
 Browser                                   Server                                         fal
 ───────                                   ──────                                         ───
 POST /api/talk/session {mode, video:{light}}
                       ──────────────────▶ grant(): on? key? stills? budget for this
                                           conversation's share? ──▶ {…, video:{idle}}
 listening loop (/avatar/idle-<light>.mp4) plays muted over his head and shoulders;
 the frame atlas fades out
 POST /api/talk/text {sessionId, message, light}
                       ──────────────────▶ a suggested question with a kept answer?
                                             yes: its sentences, from the store (no Claude/TTS/fal)
                                             no:  Claude → sentences ─┐
                                           per sentence, all at once:  ▼
                                             store hit (same words, light, voice, model)? → clip
                                             else TTS (MP3) → +0.34 s / +0.6 s of silent MP3 frames
                                                  → upload ───────────────────────────────▶ Fabric 1.0
                                                  ◀──────────────────────── MP4 (640×640, 25 fps)
                                                  → kept on disk (AVATAR_DIR), cost counted
 ◀── NDJSON: {sentence, audio (the padded MP3), alignment, clip:"/api/talk/clip/<id>"} …
 fetch clip → blob URL; decode audio; schedule audio on the AudioContext as today;
 at that same moment lay the clip (muted) over the loop; fade back to the loop as it ends
```

Why each piece is the way it is (all measured; numbers below):

- **Fabric from a still, not mouth-only re-sync.** A mouth-only model (VEED
  Lipsync v2) keeps every pixel but the mouth, which would make clips and loop
  one seamless take. But it was slower and erratic (15–43 s for a 2 s line),
  and sync.so lipsync-2 took 155 s. Fabric took about 10 s for a 2 s line.
- **Silence either side of every sentence.** Fabric's first frames are then his
  resting face, the photograph itself (mean difference 4 out of 255, the same
  as compression noise), so a clip can simply appear over the listening loop.
  Without it, clips start mid-movement (difference 10–22). The tail lets him
  settle. The silence is added in plain JavaScript as silent MP3 frames
  (`src/lib/talk/mp3.ts`): Railway's image has no ffmpeg.
- **No alpha video, no keying.** The clips are made from the photograph's own
  square, so what surrounds his head in a clip is the photograph itself. A soft
  CSS mask (fading over the wall at the top and sides, and across the dark
  jumper above his crossed arms) lays it in. The seam differs from the
  photograph by about 4 levels on average. This also sidesteps WebM-with-alpha
  (Safari can't play it) and the hair fringe of background removal.
- **A bigger square than the atlas's** (1,200 px against 880 px). Fabric moves
  his head and shoulders more than LivePortrait did. A mask that crossed his
  shoulders smeared them, and one tight to his hair clipped it. The square
  includes both shoulders and stops above the arms, so no moving edge crosses
  the join.
- **Caching that loses nothing.** Fabric is deterministic: identical inputs gave
  byte-identical clips. Clips are addressed by light, words, voice, model and
  padding, so a sentence said once is free and instant for everyone afterwards.
  The suggested questions (`site.yaml → talk.suggestions`) keep the first answer
  they get. Later visitors hear that same answer at once, with no Claude, TTS or
  fal. It is still the same answer when asked in the other light, where only
  the missing clips are made.
- **Same origin for everything.** Clips are served by `/api/talk/clip/<id>`
  (with byte ranges) and the loops are static files. The browser fetches each
  clip whole and plays it from a `blob:` URL. **No change to the content
  security policy is needed** (`media-src 'self' blob:` and
  `connect-src 'self'` already cover it). The browser never talks to fal, and
  `FAL_KEY` never leaves the server.

## Latency and cost (measured)

Fabric 1.0 at 480p on fal, from this sandbox (job run time; "total" adds
uploading the inputs and downloading the clip):

| Speech in the clip | Run | Total |
|---|---|---|
| 1.9 s | 9.7–10.4 s | 11.9–13.2 s |
| 2.0–2.9 s (padded) | 10.2–12.1 s | 11.8–14.8 s |
| 3.7 s (padded) | 14.1 s | 16.0 s |
| 6.2 s (padded) | 20.6 s | 22.2 s |
| 6.7–7.6 s | 19.4–27.6 s | 22.5–29.0 s |
| 8.0 s (silence: the loop) | 21.2–22.7 s | 24.2–25.7 s |

That is roughly **6 s + 2–3 s per second of speech**. The "fast" variant was no
faster here (13.2 vs 13.0 s; 23.2 vs 22.5 s) and costs 25% more. Others tried:
VEED Lipsync v2 (video-to-video) 17–43 s; sync.so lipsync-2 158 s.

**What a visitor waits for**, from pressing Enter to his first word:

- **Kept answer** (a suggested question asked before, or any sentence already
  made): **0.3–0.6 s**, measured in the browser on this branch.
- **New answer**: Claude's first sentence (about 1–2 s) + TTS (about 0.5–1 s) +
  making the first sentence's clip (12–29 s) = **about 15–30 s**. Every
  sentence is made at once, so the rest of the answer is normally ready by the
  time the first has been said. Meanwhile he is seen listening (the loop), and
  the status says he is thinking.

**What it costs** (fal list price, $0.08 per second of clip at 480p; Claude and
TTS as today):

- A new answer of three sentences (about 13 s of speech, plus 0.95 s of silence
  per sentence): **about $1.27**. The real one made here ("What are you building
  at the moment?") cost $0.163 + $0.497 + $0.612 = $1.27. The greeting cost
  $0.53. A listening loop costs $0.64, once, per light.
- Kept or cached: **$0** (no Claude or TTS either).
- 720p would roughly double that ($0.15/s).
- Storage is about 0.29 MB per second of speech (Fabric's own encoding).

Limits on the server, all configurable: video answers stop at 300 characters
(`AVATAR_MAX_ANSWER_CHARS`), a visitor may have 3 answers made a day
(`AVATAR_LIVE_ANSWERS`; kept answers don't count; after that the existing
closing card), and the day has a budget (`AVATAR_DAILY_BUDGET_USD`, $10). A new
conversation only gets a video face if its share fits in what is left
(`AVATAR_ANSWER_ESTIMATE_USD` × its answers). That share goes back after 20
quiet minutes.

## Trade-offs chosen

- **Consistency over speed.** A new answer takes 15–30 s, and nothing on fal
  makes it faster. Rather than fill the gap with a different-looking face, he
  listens (the same renderer, given silence).
- **Curated answers are instant; free questions are bounded.** Setting
  `AVATAR_LIVE_ANSWERS=0` turns this into a curated-only site: the suggested
  questions (once each has been answered and kept) play at once, and anything
  else gets the closing card.
- **Per conversation, not per answer.** The cost and budget decision is made once
  per conversation, so a visitor never sees the face change part-way through.

## Not solved

- **Live answers are slow.** fal has no realtime lip-sync for an image (MuseTalk
  is gone from its catalogue). True realtime would mean a streaming-avatar
  provider (Simli, Tavus, HeyGen LiveAvatar, bitHuman, D-ID…). For consistency
  that provider would then have to render *every* answer and the loop as well.
  It would need its own key and WebRTC hosts in the security policy. That is
  not possible from here (no key; this branch only has fal).
- **Small seams in motion.** When a clip starts while the loop has his head
  slightly turned, his gaze shifts in a frame (softened by a 0.15 s crossfade).
  Short sentences can end away from rest (fades back over 0.25 s). The loop has
  a small jump where it restarts every 8 s: browsers can't play video backwards,
  and making a forward-and-back loop needs ffmpeg on the server.
- **480p is a little softer than the photograph.** The 640 px clip is drawn up
  to about 1,000 device pixels on a retina laptop. 720p would fix that at about
  twice the cost.
- **The lamp mid-answer.** Sentences already made keep the light they were made
  in. The loop and later sentences switch.
- **Bandwidth.** Clips arrive as Fabric made them (about 2.2 MB for 7.6 s).
  Adding ffmpeg to the Docker image and re-encoding on the server would cut
  that by about 70%.
- **Not tried on a real iPhone.** The format (H.264 MP4, muted, inline, from a
  blob) is what iOS Safari plays, but only Chromium was tested here.
- **fal ran out of credit** while the demo clips were being made: the greeting and
  "What are you building at the moment?" were made; "What have you learned
  growing AI products?" was not. Nothing more can be made until the fal balance
  is topped up.

## Files

| | |
|---|---|
| `src/lib/talk/video.ts` | the clip store, the budget, `grant`, making a sentence's clip |
| `src/lib/talk/mp3.ts` | silence either side of a sentence, in plain JavaScript |
| `src/lib/talk/fal.ts` | fal's queue API (upload, run, poll) |
| `src/lib/talk/turns.ts` | video conversations: kept answers, clips with each sentence, the cap |
| `src/pages/api/talk/clip/[id].ts` | serves a clip (byte ranges, cached for good) |
| `src/scripts/talk/video-face.ts` | the loop and the clips on the photograph |
| `src/scripts/talk/text.ts`, `index.ts`, `api.ts` | asking for one, fetching clips, timing them with the audio |
| `public/avatar/` | the stills (what Fabric is given) and the listening loops |
| `scripts/video-face/` | making the loops and pre-making answers with the server's own code |
| `test/server/video.test.ts`, `test/e2e/video.e2e.mjs` | the tests |
