# The office photographs

The home page is one photograph: you at your desk, YouTube talking-head style. The
laptop is the work side; the loop station, the radio, the TV, the books and the journal
are things you're into, placed around you, and each one opens in place. This folder holds
the script that turns the photographs into what the page serves, and the tools the room's
pictures were made with.

`npm run setup` makes your photograph (README → Make your own): an image model on fal
puts you, from your photos, at the empty desk in `scripts/setup/room/day.jpg`, then
relights the result for the evening (the briefs are in `scripts/setup/prompts/`). Nothing
here runs when the site is built or visited, and the site never calls fal.

## What the page uses

```
persona/office/desk-day.jpg        the photograph, 3840 x 2160 (npm run setup)
persona/office/desk-evening.jpg    the same photograph relit for the evening, lined up with it (npm run setup)
persona/office/shelf-day.jpg       a close-up of the bookshelf: exactly one region of the photograph, sharp
persona/office/shelf-evening.jpg   that close-up in the evening light
persona/office/tv-day.jpg          a close-up of the TV: its region of the photograph, enlarged and sharpened
persona/office/tv-evening.jpg      the same from the evening photograph
persona/covers/<name>.jpg          the front covers of the books on the shelf, if you add them (for a series, its first volume)
```

The shelf and TV close-ups come with the template.

`node scripts/office/build-plates.mjs` turns these into `public/office/` (AVIF
and WebP in the sizes the page asks for, a JPEG for old browsers, the covers as
small WebP files) and writes their measurements to
`src/data/office-plates.json` and `src/data/office-covers.json`. Setup runs it for
you (the `plates` step); run it yourself after changing any picture, and commit what
it writes. `sharp` comes with Astro, so there is nothing to install.

Where things are in the photographs is not here: it is in
`persona/site.yaml` (`office:`, `books:`, `series:`), in percent of the
picture. Setup measures where you are (`office.subject`, `office.wall`, `office.face`
and the dot on you). `npm run dev`, then `/lab/office/` shows each photograph with a
grid and everything `site.yaml` says about it, for measuring again. Your face is cut
from the same photographs: see `scripts/face/README.md`.

## How the room's pictures were made

Useful if you change the room: new books on the shelf, a new close-up. The reference
pictures these steps were given are not in this repo.

Every step is one call to `openai/gpt-image-2.5/sunburst/edit` on fal (GPT
Image 2.5, the Sunburst version; also setup's model), at 3840 x 2160, with the brief in
`prompts/` and the pictures named below, in that order. `gen.py` is a tiny fal queue
client (`FAL_KEY` from the environment; local files are given as `file:<path>`); for
example:

    python3 gen.py openai/gpt-image-2.5/sunburst/edit out '{"prompt": "...", "image_urls": ["file:desk-day.jpg"], "image_size": {"width": 3840, "height": 2160}, "quality": "xhigh"}'

1. **The bookshelf, close up.** The shelf is small in the photograph, so its
   books cannot be read there. The close-up is a re-shoot of one region of it,
   `R = (2499, 253, 3661, 907)` in the photograph's pixels (in `site.yaml`:
   `office.shelf.region`), at the same framing.
   - First with plain lettered spines: `prompts/shelf-closeup.txt`, with a soft
     enlargement of `R` as its one picture. `spinefix.py` corrected lettering
     the model got wrong. This version is no longer shown, but it gave the next
     step its framing.
   - Then with the real books: `prompts/shelf-real.txt`, with that close-up as
     picture 1 and the books' front covers as the pictures after it, in shelf
     order. `fix_real.py` records the corrections made by hand afterwards: one
     misspelled line on a spine and a few small publisher names.
2. **Putting the shelf back.** `compose_shelf.py` scales the close-up down
   into region `R` of the photograph, matches its tones to the photograph near
   the region's border and blends it in with a wide feather, then applies the
   same tone change to the full-size close-up, so the photograph and the
   close-up show the same books in the same light. The page relies on that: it
   zooms the photograph in on `R` and fades the close-up in over it.
3. **The evening.** `prompts/evening.txt`, with the day photograph as its one
   picture: the same room relit, nothing moved, so the page can fade from one
   to the other. `shelf-evening.jpg` is the close-up in that light (there
   is no separate brief for it in this folder). Setup's own evening brief is
   `scripts/setup/prompts/evening.txt`.
4. **The links and the covers.** `goodreads.py` finds each book's page on
   Goodreads and its cover, and checks the title on the page against the title
   asked for (its list of books is at the top of the script). A series links to its
   series page and shows its first volume's cover.
5. **The TV, close up.** The page moves in on the set until it fills the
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

1. Make it with `npm run setup -- --photo me.jpg --redo desk` (new photos alone are
   enough: setup notices they changed). Its brief asks the model to keep the room as
   it is, so the room's numbers in `site.yaml` stay right. Redoing the desk redoes the
   steps after it too: the evening, the measurements, the plates, your face, the video
   face and the images. Not the answers: their clips were made from the old stills, so
   run `npm run setup -- --redo answers` afterwards.
2. If you make one some other way, put it in `persona/office/` under the same name and
   run `build-plates.mjs`.
3. If anything moved, measure again at `/lab/office/` and update `office:` in
   `site.yaml`: the props, `subject`, `wall`, `face`, `shelf.region`, and the
   books' boxes for a new close-up. The build stops if a picture that
   `site.yaml` names has not been made.
4. A new face needs new frames from the new photograph, day and evening:
   `scripts/face/README.md`.

## What was learned

- **GPT Image 2.5 is the model for this.** Its face was the closest to the reference
  photo of any model tried, it copied the loop station and the radio almost exactly,
  and it held the desk layout. Of its two versions, Flare is softer and leaves
  clothing plain; Sunburst has more contrast and copies details such as a logo from
  the photo. The pictures here are Sunburst.
- **It centres the person unless shown otherwise.** Asked in words to sit them right
  of centre, it centred them four times out of four. Two things work: give it a
  picture whose framing to keep (setup gives it the empty room), or add a layout
  sketch as one more reference (`prompts/scene-gpt-image-2.5.txt` is written for one).
- **One pass, at full size.** The first versions were a small picture edited
  six times with Nano Banana Pro (fix the face, change the desk, paste a head,
  blend, relight). Every edit softened it, and it looked processed.
- **Small lettering needs checking, letter by letter.** Spines came back with
  a misspelled word or an invented publisher's mark more than once; the two
  `*fix*.py` scripts are the record of putting that right.
- **Describe age carefully.** Words like "salt-and-pepper beard" and "grey
  flecks" made a model draw someone decades older; asking it to correct that
  overshot the other way. Give the age in plain words and give it the photo.
- **Check the face against the real photo every time**, side by side.
- Other models on the same brief: Nano Banana Pro (good, but a tidied-up
  version of the face; `prompts/scene-nano-banana-pro.txt`), Nano Banana 2
  (changed the props, the person looked away), Seedream 4.5 (flatter, centred the
  person), GPT Image 1.5 (did not hold the layout; 1536 x 1024 at most), GPT Image 2.6
  (one try: much like 2.5, harder light).

## Left from earlier attempts

Not needed for the pictures above; kept in case a model drifts.

- `headswap.py` pastes the head from a real photo onto a generated body, and
  `prompts/blend-real-head.txt` hides the seam; `fill.py` repaints one marked
  area. `headswap.py` needs `mediapipe`, `opencv-python-headless`, `numpy`, and
  two models in `scripts/office/models/` (ignored by git):
  - https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task
  - https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite
    (save as `selfie_segmenter.tflite`)
- `prompts/plate.txt`: the brief the original site's photograph was made with
  (setup's is `scripts/setup/prompts/seat.txt`). `prompts/room-style.txt`: the
  first room.
