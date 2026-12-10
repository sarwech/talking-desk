# The office photographs

> Written for the original site, [sarwech.com](https://sarwech.com): where it says Sarwech, he or Railway, read you and your host. Paths are this template's.

The home page is one photograph: Sarwech at his desk, YouTube talking-head
style. He is a growth engineer; the loop station, the radio, the TV, the books
and the journal are things he is into, placed around him, and each one opens in
place. This folder holds the photographs, what made them and the script that
turns them into what the page serves.

The pictures are made with an image model from real photographs of him and
from the site's own 3D toys. Nothing here runs when the site is built or
visited, and the site never calls fal.

## What the page uses

```
plates/desk-day.jpg        the photograph, 3840 x 2160
plates/desk-evening.jpg    the same photograph relit for the evening, lined up with it
plates/shelf-day.jpg       a close-up of the bookshelf: exactly one region of the photograph, sharp
plates/shelf-evening.jpg   that close-up in the evening light
plates/tv-day.jpg          a close-up of the TV: its region of the photograph, enlarged and sharpened
plates/tv-evening.jpg      the same from the evening photograph
covers/<name>.jpg          the front covers of the books on the shelf (for a series, its first volume)
```

`node scripts/office/build-plates.mjs` turns these into `public/office/` (AVIF
and WebP in the sizes the page asks for, a JPEG for old browsers, the covers as
small WebP files) and writes their measurements to
`src/data/office-plates.json` and `src/data/office-covers.json`. Run it after
changing any of them, and commit what it writes. `sharp` comes with Astro, so
there is nothing to install.

Where things are in the photographs is not here: it is in
`persona/site.yaml` (`office:`, `books:`, `series:`), in percent of the
picture. `npm run dev`, then `/lab/office/` shows each photograph with a grid
and everything `site.yaml` says about it, for measuring again. His face is cut
from the same photographs: see `scripts/face/README.md`.

## How they were made

Every step is one call to `openai/gpt-image-2.5/sunburst/edit` on fal (GPT
Image 2.5, the Sunburst version), at 3840 x 2160, with the brief in `prompts/`
and the pictures named below, in that order. `gen.py` is a tiny fal queue
client (`FAL_KEY` from the environment); for the photograph, for example:

    python3 gen.py openai/gpt-image-2.5/sunburst/edit out '{"prompt": "...", "image_urls": ["file:refs/composition.jpg", "file:refs/face.jpg", "file:refs/me.jpg", "file:refs/station.jpg", "file:refs/radio.jpg"], "image_size": {"width": 3840, "height": 2160}, "quality": "xhigh"}'

1. **The photograph.** `prompts/plate.txt` with five pictures:
   `refs/composition.jpg` (an earlier attempt whose framing was approved: where
   he sits and where everything stands), `refs/face.jpg` and `refs/me.jpg` (him),
   `refs/station.jpg` and `refs/radio.jpg` (the real 3D toys from Fun, drawn by
   `src/pages/lab/props.astro`: dev only, open `/lab/props/?only=<id>` and
   screenshot the canvas over a transparent page).
2. **The bookshelf, close up.** The shelf is small in the photograph, so its
   books cannot be read there. The close-up is a re-shoot of one region of it,
   `R = (2499, 253, 3661, 907)` in the photograph's pixels (in `site.yaml`:
   `office.shelf.region`), at the same framing.
   - First with plain lettered spines: `prompts/shelf-closeup.txt`, with a soft
     enlargement of `R` as its one picture. `spinefix.py` corrected lettering
     the model got wrong. This version is no longer shown, but it gave the next
     step its framing.
   - Then with the real books: `prompts/shelf-real.txt`, with that close-up as
     picture 1 and the fourteen front covers as pictures 2 to 15
     (`refs/covers/`, in shelf order). `fix_real.py` records the corrections
     made by hand afterwards: one misspelled line on a spine and a few small
     publisher names.
3. **Putting the shelf back.** `compose_shelf.py` scales the close-up down
   into region `R` of the photograph, matches its tones to the photograph near
   the region's border and blends it in with a wide feather, then applies the
   same tone change to the full-size close-up, so the photograph and the
   close-up show the same books in the same light. The page relies on that: it
   zooms the photograph in on `R` and fades the close-up in over it.
4. **The evening.** `prompts/evening.txt`, with the day photograph as its one
   picture: the same room relit, nothing moved, so the page can fade from one
   to the other. `plates/shelf-evening.jpg` is the close-up in that light (there
   is no separate brief for it in this folder).
5. **The links and the covers.** `goodreads.py` finds each book's page on
   Goodreads and its cover, and checks the title on the page against the title
   asked for. The covers in `covers/` are the editions in his own Goodreads
   lists; a series links to its series page and shows its first volume's cover.

6. **The TV, close up.** The page moves in on the set until it fills the
   window, about five times the photograph's own size, so it needs a sharper
   picture of it too. Nothing is re-shot here: the close-ups are the
   photographs' own pixels, enlarged. Region `T = (2584, 1080, 3660, 1858)`
   (in `site.yaml`: `office.tv.region`) is cut from `desk-day.jpg` and from
   `desk-evening.jpg` and enlarged four times with Real-ESRGAN:

       python3 gen.py fal-ai/esrgan tv-day '{"image_url": "file:crop-day.png", "scale": 4, "tile": 2000}'

   then scaled to 3840 wide. `tile` must be larger than the crop: left at its
   default the service works in tiles of about 400 pixels and leaves a visible
   seam where they meet. Because the close-up is the photograph enlarged, it
   lines up with it by itself, in both lights; nothing has to be put back.
   The corners of the set's glass and the middles of its two dials were
   measured on the close-up (`office.tv.screen`, `office.tv.knobs`): the glass
   by finding the bright tube face and fitting a line to each of its edges.

The trailers on the TV are not pictures: which upload was chosen for each
title, and why, is in `trailers.md`.

## A new photograph

1. Make it (above), keeping the framing if at all possible: then the numbers in
   `site.yaml` stay right.
2. Put it in `plates/` under the same name and run `build-plates.mjs`.
3. If anything moved, measure again at `/lab/office/` and update `office:` in
   `site.yaml`: the props, `subject`, `wall`, `face`, `shelf.region`, and the
   books' boxes for a new close-up. The build stops if a picture that
   `site.yaml` names has not been made.
4. A new face needs new frames from the new photograph, day and evening:
   `scripts/face/README.md`.

## What was learned

- **GPT Image 2.5 is the model for this.** Its face is the closest to his
  photo of any model tried, it copies the loop station and the radio almost
  exactly, and it holds the desk layout. Of its two versions, Flare is softer
  and leaves the sweatshirt plain; Sunburst has more contrast and copies the
  logo from his photo. The pictures here are Sunburst.
- **It centres him unless shown otherwise.** Asked in words to sit him right
  of centre, it centred him four times out of four. Two things work: give it a
  picture whose framing to keep (`refs/composition.jpg`, what the photograph
  used), or add a layout sketch as one more reference
  (`refs/layout-sketch.png`, with `prompts/scene-gpt-image-2.5.txt`).
- **One pass, at full size.** The first versions were a small picture edited
  six times with Nano Banana Pro (fix the face, change the desk, paste a head,
  blend, relight). Every edit softened it, and it looked processed.
- **Small lettering needs checking, letter by letter.** Spines came back with
  a misspelled word or an invented publisher's mark more than once; the two
  `*fix*.py` scripts are the record of putting that right.
- **Do not describe his age in grey words.** "Salt-and-pepper beard" and "grey
  flecks" made a model draw a 60-year-old; asking it to correct that made a
  28-year-old. Say "mid-thirties, dark hair with only a few grey strands, light
  dark stubble" and give it the photo.
- **Check the face against the real photo every time**, side by side.
- Other models on the same brief: Nano Banana Pro (good, but a tidied-up
  version of his face; `prompts/scene-nano-banana-pro.txt`), Nano Banana 2
  (changed the props, he looks away), Seedream 4.5 (flatter, centres him),
  GPT Image 1.5 (did not hold the layout; 1536 x 1024 at most), GPT Image 2.6
  (one try: much like 2.5, harder light).

## Left from earlier attempts

Not needed for the pictures above; kept in case a model drifts.

- `headswap.py` pastes the head from his real photo onto a generated body, and
  `prompts/blend-real-head.txt` hides the seam; `fill.py` repaints one marked
  area. `headswap.py` needs `mediapipe`, `opencv-python-headless`, `numpy`, and
  two models in `scripts/office/models/` (ignored by git):
  - https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task
  - https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite
    (save as `selfie_segmenter.tflite`)
- `prompts/room-style.txt`, `refs/room-style.jpg`, `refs/me-cutout.webp`: the
  first room and cut-out.
- `mockup/office.html`: the page design as a static mock-up, from before the
  page was built. Serve the repo root (`python3 -m http.server`) and open
  `/scripts/office/mockup/office.html`. Keys: 1 the desk, 2 a prop opened.
