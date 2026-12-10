# Talking desk

Your personal site, as a photo of you at your desk.

People click around your stuff. Or they ask you something and you answer, with your face and your voice.

![Asking sarwech.com a question](docs/images/demo.webp)

It's the code behind [sarwech.com](https://sarwech.com). Fork it and make it yours.

## What's on the desk

| | |
| --- | --- |
| **You** | ask a question, get an answer in your voice |
| **Books** | your shelf, each one links to Goodreads |
| **TV** | trailers of things you love, on the TV's own screen |
| **Radio** | your favourite podcasts |
| **Loop station** | make a beat |
| **Journal** | visitors leave you a note |
| **Laptop** | about you |
| **Keyboard** | quick links, or press ⌘K |
| **Lamp** | day or evening |

![The bookshelf](docs/images/books.jpg)

## Make your own

You need a photo or two of yourself and a voice clone on [ElevenLabs](https://elevenlabs.io).

```bash
git clone https://github.com/sarwech/talking-desk && cd talking-desk
npm ci
cp .env.example .env    # add FAL_KEY, ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID
npm run setup -- --photo me.jpg --photo me-again.jpg
npm run dev             # http://localhost:4321
```

Setup puts you in the chair:

![The empty desk, then you at it](docs/images/before-after.jpg)

Then it does the rest:

```
── desk: you, at the desk                → persona/office/desk-day.jpg
── evening: the same photo, relit        → persona/office/desk-evening.jpg
── measure: where you are in the photo   → persona/site.yaml
── plates: the photo, in every size      → public/office/
── face: your face, alive                → public/face/
── video: the face that talks            → public/avatar/
── answers: your answers, in your voice  → public/talk/answers/
── images: link preview and portrait     → public/og.jpg, public/me.jpg
Talk is on.
```

It tells you what it'll cost and asks first. About $6 on [fal](https://fal.ai) and a few cents of ElevenLabs, once. Each extra answer is about $1 more.

Photos that work best: facing the camera, mouth closed, head and shoulders, good light. Two or three help it get you right.

If it stops halfway (out of credit, say), run it again. It carries on where it left off.

Not happy with one bit? Redo just that:

```bash
npm run setup -- --redo answers
```

Redoing the desk redoes the face and video too. Not the answers, they cost the most: add `--redo answers` if you want those again.

Needs Node 22+, Python 3.12+ and ffmpeg.

## Your stuff

It all lives in `persona/`. Start with `site.yaml`:

```yaml
profile:
  name: Your Name
  url: https://example.com
  pronouns: they            # he, she or they
  headline: I build small, playful products.

books:
  - title: Project Hail Mary
    author: Andy Weir
    goodreads: https://www.goodreads.com/book/show/54493401
```

| File | What's in it |
| --- | --- |
| `site.yaml` | you, your work, the desk, books, trailers, questions |
| `agent.md` | what the AI you knows, and what it won't talk about |
| `radio.json` | your podcasts |
| `office/` | the photos |
| `posts/` | old blog posts, if you have any |

The build checks `site.yaml` and tells you exactly what's wrong.

Changed your questions? `npm run setup -- --redo answers`.

## Live answers

Out of the box it only plays the answers you wrote. They're made once, so they cost nothing per visitor.

Want it to answer anything? Claude writes the answer, ElevenLabs says it. On the server:

```bash
ANTHROPIC_API_KEY=…
ELEVENLABS_API_KEY=…
ELEVENLABS_VOICE_ID=…
SESSION_SECRET=…        # openssl rand -hex 32
TALK_LIVE=on
```

and `talk.live: true` in `site.yaml`. It sticks to topics about you and has a daily limit per visitor. More in [docs/talk-to-me.md](docs/talk-to-me.md).

## Deploy

One small Node server. Runs anywhere that does Node 22 or Docker.

```bash
npm run build && node server.mjs
```

```bash
docker build -t desk . && docker run -p 8080:8080 desk
```

- `JOURNAL_DIR` on a disk that survives deploys (journal and visit counts)
- `TRUST_PROXY_HOPS` or `CLIENT_IP_HEADER` so the limits see the real visitor
- your address in `profile.url`, or `SITE_URL`

All the settings: [`.env.example`](.env.example).

A static host can serve the desk, but not talking, the journal or the visit counter.

## Tests

```bash
npm test              # unit and integration
npm run check         # types
npm run test:e2e      # in a real browser, about 20 min
```

The browser tests need Chromium, once: `npx playwright install chromium`.

The tests have their own persona in [`test/fixtures/persona`](test/fixtures/persona), so editing yours won't break them.

## Licence

[MIT](LICENSE). A few things have their own terms:

- LivePortrait's face detection models are for non-commercial research only ([more](scripts/face/README.md#licence))
- book covers, trailers and podcast art belong to their owners
- only clone your own face and voice, or someone's who said yes
