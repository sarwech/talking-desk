# Talking desk

A personal site that is a photo of you at your desk. Visitors click the things
around you, and ask an AI version of you questions, answered in your voice and
with your face.

It's the code behind [sarwech.com](https://sarwech.com), with that site's
content taken out. What you see when you run it is an example: an empty desk
waiting for you.

- **The desk:** one photograph with dots on the things in it. A TV that plays
  trailers on its own screen, a shelf of your books (each one links to
  Goodreads), a radio tuned to your favourite podcasts, a loop station to make
  music on, a journal visitors can write in, a laptop that opens About, and a
  lamp that switches the room from day to evening.
- **Talk to me:** an AI version of you. Ready-made answers (spoken in your
  cloned voice, your face lip-synced to them) cost nothing per visitor. Live
  answers (Claude writes each one, ElevenLabs speaks it) are there too, with
  guardrails and a daily limit per visitor.
- **The rest:** an About page, search-engine data and `/llms.txt` from the same
  settings, a private visit counter, an optional archive of old posts, and a
  "coming soon" curtain for before launch.

> **Status:** the engine and your content are separated, so the site runs on
> anyone's content. Making your own photo, face and voice is still a handful of
> scripts (below). A one-command setup is next.

## Run it

```bash
npm ci
npm run dev        # http://localhost:4321
```

Node 22 or later. Talk is off in the example until you have a face and a voice.

## Make it yours

Everything about you lives in [`persona/`](persona):

| File | What it is |
| --- | --- |
| `persona/site.yaml` | You (name, address, pronouns, headline, links), your work and side projects, the desk's hotspots, your books, trailers and questions. The build checks it and says exactly what's wrong. |
| `persona/agent.md` | What the AI version of you knows beyond the site: background, how you talk, FAQs and what it must never discuss. |
| `persona/radio.json` | The podcasts on the radio (RSS feeds). |
| `persona/office/` | Your desk photographs (day, evening, and close-ups of the shelf and TV). |
| `persona/covers/` | Your books' front covers (optional). |
| `persona/posts/` | Old blog posts, as `<slug>/index.md` (optional: no posts, no archive). |
| `persona/answers/` | The speech of your ready-made answers (made by a script). |

Start with `persona/site.yaml`: change `profile`, your lists and `books:`, then
`npm run dev`. The example's shelf, TV and room are there to show you how it
fits together; replace them as you go.

### Your desk photo

The photo is made with an image model on [fal](https://fal.ai) (GPT Image),
from real photos of you. The example room in `persona/office/` is empty on
purpose: give the model those pictures and a few of you, and ask it to put you
in the chair. Everything that depends on the picture (where each dot sits, the
shelf and TV regions, the square your face is cut from) is in
`persona/site.yaml → office`. `npm run dev`, then `/lab/office/`, shows the
photo with a grid and every position, to measure against. Then:

```bash
node scripts/office/build-plates.mjs   # persona/office/*.jpg → public/office/
```

How the original photographs were made, prompts included:
[`scripts/office/README.md`](scripts/office/README.md).

### Your face and voice

1. **Voice.** Clone your voice in [ElevenLabs](https://elevenlabs.io) (an
   instant voice clone needs a paid plan) and note its voice ID.
2. **Face.** Your face is cut from your desk photo and brought to life two
   ways: a set of still frames the browser animates
   ([`scripts/face/`](scripts/face/README.md), LivePortrait on fal), and, for
   the answers, video made by Fabric on fal
   ([`scripts/video-face/`](scripts/video-face/README.md)).
3. **Answers.** Write your questions and answers in `persona/site.yaml →
   talk.answers`, then make their speech and video:

   ```bash
   ELEVENLABS_API_KEY=… ELEVENLABS_VOICE_ID=… FAL_KEY=… \
     node scripts/talk/run.mjs scripts/talk/answers.ts
   ```

4. Set `talk.enabled: true` in `persona/site.yaml`.

**What it costs**, roughly: the face frames a few dollars once; Fabric video
about 8 cents a second, so six short answers in day and evening light come to
about $15 once; the speech a few cents. Ready-made answers then cost nothing
per visitor. Live answers cost a Claude call and some speech per question.

Live answers need `ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY`,
`ELEVENLABS_VOICE_ID`, `SESSION_SECRET` and `TALK_LIVE=on` on the server, and
`talk.live: true` in `persona/site.yaml`. How it all works:
[`docs/talk-to-me.md`](docs/talk-to-me.md) and
[`docs/video-face.md`](docs/video-face.md).

## Deploy

It's one small Node server (`server.mjs`) that serves the built pages and the
API routes for talking, the journal and the visit counter. Deploy it anywhere
that runs a Docker image or Node 22+:

```bash
npm run build && node server.mjs   # or: docker build -t desk . && docker run -p 8080:8080 desk
```

What any host needs:

- **The environment:** see [`.env.example`](.env.example). Nothing is required
  for the desk itself; talking needs the keys above.
- **A persistent folder** for the journal and the visit counts: set
  `JOURNAL_DIR` to a volume if your host wipes its disk on each deploy.
- **The visitor's IP, honestly:** behind your host's proxy, set
  `TRUST_PROXY_HOPS` (default 1), and `CLIENT_IP_HEADER` if your host sets a
  header of its own and always overwrites it (X-Real-IP, CF-Connecting-IP,
  Fly-Client-IP). The per-visitor limits depend on it.
- **Your address:** `profile.url` in `persona/site.yaml`, or `SITE_URL`.

A static-only host can serve the desk, but not talking, the journal or the
visit counter: those need the server.

## Tests

```bash
npm test         # unit and integration tests
npm run check    # type-check
```

The tests run against a persona of their own (`test/fixtures/persona`, the
original site's settings), so editing `persona/` never breaks them. To swap it
for your own, see [its README](test/fixtures/persona/README.md). The browser
tests in `test/e2e/` were written for the original site and need a persona with
a face and a voice; making them run on the example is part of the next step.
`scripts/lib/eval-cases.mjs` (`npm run eval:guardrails`) checks a running AI
version of you; its on-topic questions are the original site's, so adapt those
to your persona.

## Licence

The code is [MIT](LICENSE). Some things it uses or points at have terms of
their own:

- LivePortrait's code is MIT, but the face-detection models it relies on are
  licensed for non-commercial research only (see
  [`scripts/face/README.md`](scripts/face/README.md#licence)).
- Book covers, trailers and podcast artwork belong to their owners.
- Cloning a voice or a face: only your own, or with clear permission.
