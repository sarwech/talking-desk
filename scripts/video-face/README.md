# The video face's assets

The video face (`docs/video-face.md`) needs two kinds of thing made ahead of
time. The tools here use the server's own code (`src/lib/talk/*`) through
Vite, so nothing needs installing, and what they make is exactly what the
server would make.

## The stills

`public/avatar/still-day.jpg` and `still-evening.jpg` are the 1,200 px square of
the two photographs that Fabric is given: x 1560, y 220 in
`persona/office/desk-*.jpg`, which is `office.face.video` in `site.yaml`
(x 40.625%, y 10.185%, side 31.25%). Cut them again if a photograph changes:

```bash
python3 -c "from PIL import Image
for l in ['day','evening']:
    Image.open(f'persona/office/desk-{l}.jpg').convert('RGB').crop((1560,220,2760,1420)).save(f'public/avatar/still-{l}.jpg', quality=92, subsampling=0)"
```

## The listening loops

`public/avatar/idle-day.mp4` and `idle-evening.mp4`: Fabric given the still
and 8 s of silence ($0.64 each, about 25 s), re-encoded smaller when ffmpeg is
installed. Needs `FAL_KEY`.

```bash
node scripts/video-face/run.mjs scripts/video-face/prerender.ts idle day
node scripts/video-face/run.mjs scripts/video-face/prerender.ts idle evening
```

## Answers made ahead of time

Usually there is nothing to do: the server keeps each clip it makes, and the
first answer each suggested question gets. To make clips for speech you already
have (MP3s in his voice), list them in a JSON file and run:

```bash
AVATAR_DIR=/path/to/store ELEVENLABS_VOICE_ID=<the server's> AVATAR_TTS_MODEL=<the MP3s' model> \
  node scripts/video-face/run.mjs scripts/video-face/prerender.ts answers capture.json day
```

`capture.json`: `[{ "question": "What are you building at the moment?", "sentences": [{ "text": "…", "mp3": "path/to/sentence.mp3" }] }]`.
The voice id and its model are part of each clip's address, so they must be the
ones the speech was really made with. MP3s taken from the live talk were made
with `eleven_flash_v2_5`; the server makes the clips' own speech with
`eleven_multilingual_v2`, so it won't reuse those clips unless its
`AVATAR_TTS_MODEL` says the same.
