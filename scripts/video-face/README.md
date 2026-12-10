# The video face's assets

The video face (`docs/video-face.md`) needs two kinds of thing made ahead of
time. The tools here use the server's own code (`src/lib/talk/*`) through
Vite, so nothing needs installing, and what they make is exactly what the
server would make. `npm run setup` runs them for you (its `video` step);
`npm run setup -- --redo video` makes the stills and loops again.

## The stills

`public/avatar/still-day.jpg` and `still-evening.jpg` are the square of the two
photographs that Fabric is given, scaled to 1,200 px: `office.face.video` in
`site.yaml` (`x` and `side` in percent of the picture's width, `y` of its height),
cut from `persona/office/desk-*.jpg`. Setup measures the square and cuts them. To cut
them again by hand, with the square in the photograph's pixels:

```bash
python3 -c "from PIL import Image
x, y, side = 1560, 220, 1200   # yours: office.face.video x and side × 3840, y × 2160
for l in ['day','evening']:
    Image.open(f'persona/office/desk-{l}.jpg').convert('RGB').crop((x, y, x + side, y + side)).resize((1200, 1200)).save(f'public/avatar/still-{l}.jpg', quality=92, subsampling=0)"
```

## The listening loops

`public/avatar/idle-day.mp4` and `idle-evening.mp4`: Fabric given the still
and 8 s of silence ($0.64 each), re-encoded smaller when ffmpeg is
installed. Needs `FAL_KEY`.

```bash
node scripts/video-face/run.mjs scripts/video-face/prerender.ts idle day
node scripts/video-face/run.mjs scripts/video-face/prerender.ts idle evening
```

## Answers made ahead of time

Usually there is nothing to do: setup makes the clips for `talk.answers`
(`scripts/talk/answers.ts`), and in live conversations the server keeps each clip it
makes, and the first answer each suggested question gets. To make clips for speech you
already have (MP3s in your voice), list them in a JSON file and run:

```bash
AVATAR_DIR=/path/to/store ELEVENLABS_VOICE_ID=<the server's> AVATAR_TTS_MODEL=<the MP3s' model> \
  node scripts/video-face/run.mjs scripts/video-face/prerender.ts answers capture.json day
```

`capture.json`: `[{ "question": "What are you building at the moment?", "sentences": [{ "text": "…", "mp3": "path/to/sentence.mp3" }] }]`.
The voice id and its model are part of each clip's address, so they must be the
ones the speech was really made with. MP3s taken from the live talk were made
with its `ELEVENLABS_TTS_MODEL`; the server makes the clips' own speech with
`AVATAR_TTS_MODEL` (default `eleven_multilingual_v2`), so it won't reuse those clips
unless the two name the same model.
