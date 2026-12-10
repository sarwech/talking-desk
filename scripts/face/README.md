# The live face atlas

One photo in, a folder of small images out. `public/face/` holds 186 pre-rendered
poses and patches of the face (made once with LivePortrait on fal); the browser
animates them with a plain 2D canvas. Nothing runs on a GPU for visitors, and the
site never calls fal.

- [What's in `public/face/`](#whats-in-publicface): the contract the page builds on
- [Drawing a frame](#drawing-a-frame)
- [Making it again](#making-it-again): new photo, cost, photo tips
- [On the home page's photograph](#on-the-home-pages-photograph): the day and evening pair, the mask
- [Licence](#licence)

## What's in `public/face/`

```
manifest.json        everything below, as data (19 KB, 2.7 KB gzipped)
neutral.webp         the poster: looking at the viewer. Also gaze cell (0, 0)
gaze/y{yaw}_p{pitch}.webp      116 more full frames, one per gaze direction
blink/y{yaw}_p{pitch}.webp     35 closed-eye strips (RGBA), one per coarse cell
blink/{reaction}.webp          2 closed-eye strips for the reaction frames
mouth/y{yaw}_{shape}.webp      30 mouth patches (RGBA): 10 shapes x 3 talk cells
reaction/{smile,brow}.webp     2 full frames
```

Always take paths from the manifest (they are relative to it); the names above are
only there to be readable.

### Units and directions

- **Pixels.** Every full frame is `size` x `size` (768, the raw LivePortrait frames' own size). All rectangles and offsets
  are in those pixels: origin top-left, x to the right, y down.
- **Gaze** is `(yaw, pitch)` in degrees, as the **viewer** sees it: **+yaw looks
  toward the viewer's right, +pitch looks up**. This is the same convention as
  `FacePose` in `src/scripts/talk/idle.ts`. A cell shows the *whole* gaze: feed it
  `headYaw + eyeYaw` and `headPitch + eyePitch`. (Inside a frame the head turns by
  half the angle and the eyes do the rest: cell (24, 16) is a head turned 12° right
  and 8° up.)
- **Grid.** yaw −24…24 and pitch −16…16, both in steps of 4: 13 x 9 = 117 cells.
  `cells` is ordered pitch first (−16 → 16), then yaw (−24 → 24), so
  `index = ((pitch + 16) / 4) * 13 + (yaw + 24) / 4`. The neutral cell is index 58.
- **Tiers.** A cell is `coarse` when both angles are multiples of 8 (7 x 5 = 35
  cells, enough on their own for a phone), otherwise `fine` (82 cells).

### Schema (version 1)

```ts
interface FaceManifest {
  version: 1;
  hash: string;              // changes when anything in the folder changes: use as ?v= cache key
  size: number;              // 768
  poster: string;            // "neutral.webp", identical to the (0, 0) cell
  eyes: { x: number; y: number };   // midpoint between the eyes in the neutral frame (for aiming the gaze at the pointer)
  grid: { yaw: Axis; pitch: Axis };
  cells: Cell[];             // 117, in the order above
  blinks: BlinkStrip[];      // 37
  talk: { cells: TalkCell[]; shapes: MouthShape[] };
  reactions: Reaction[];     // 2
  bytes: { poster: number; coarse: number; fine: number; mouths: number; reactions: number; total: number };
}
interface Axis { min: number; max: number; step: number; coarseStep: number }

interface Cell {
  yaw: number; pitch: number;
  file: string;              // opaque full frame
  tier: 'coarse' | 'fine';
  blink: BlinkRef;
  bytes: number;
}
/** Closed eyes for a frame: draw blinks[strip] at (strip.x + dx, strip.y + dy). */
interface BlinkRef { strip: number; dx: number; dy: number }

/** RGBA, w x h, already feathered. Coarse cells and reactions own one (dx = dy = 0);
 *  a fine cell borrows its nearest coarse cell's, nudged by up to 3 px. */
interface BlinkStrip {
  yaw: number; pitch: number;
  reaction?: string;         // set on the two strips that belong to reaction frames
  file: string;
  x: number; y: number; w: number; h: number;
  bytes: number;
}

/** The three poses the face may hold while speaking: yaw −8, 0, 8 at pitch 0. */
interface TalkCell {
  yaw: number; pitch: 0;
  cell: number;              // index into cells
  x: number; y: number; w: number; h: number;   // where every mouth patch of this cell goes
  mouths: Record<string, string>;                 // shape id -> RGBA patch file (w x h, feathered ellipse)
}
interface MouthShape {
  id: string;                // a20 a40 a60 a85 · e10 e25 e40 · o10 o25 o40
  family: 'plain' | 'spread' | 'round';
  open: number;              // jaw opening 0..1 (= aaa / 85); comparable across families
  aaa: number; eee: number; woo: number;          // the LivePortrait sliders used
}

/** A full frame at the neutral pose only: a small smile, raised brows. */
interface Reaction { id: 'smile' | 'brow'; file: string; yaw: 0; pitch: 0; blink: BlinkRef; bytes: number }
```

The closed mouth is the frame itself (no patch): the lips are shut in the photo.
`plain` is a jaw drop ("ah"), `spread` shows teeth ("ee", "s"), `round` is "oh/oo".

### Sizes

| Load | Files | Size |
|---|---|---|
| Poster | `neutral.webp` | 22 KB |
| Coarse tier | 35 cells + 35 blink strips | 894 KB |
| Fine tier | 82 cells | +1.68 MB |
| Mouths | 30 patches | +280 KB |
| Reactions | 2 frames + 2 strips | +52 KB |
| Everything | 186 images | 2.88 MB |

A decoded frame is 2.4 MB of memory (768² × 4), so decode on demand and keep a couple of dozen.
768 px is for a face about 300 CSS px wide on a 3x phone and 500 px on a 2x desktop; 512 looked
soft there. `run.sh --steps process --size N` re-exports at another size from the cached raw
frames without calling fal.

## Drawing a frame

`preview.py` is the reference: it reads only `public/face/` and composites with the
rules below, and Chromium's canvas gives the same pixels (within rounding).

```js
ctx.globalAlpha = 1;
ctx.drawImage(frame(cell.file), 0, 0);                       // 1. the gaze cell

let rest = 1;                                                // 2. mouth (talk cells only)
for (const [shape, weight] of [...mix].reverse()) {          //    mix = [[id, weight], …], weights sum ≤ 1
  rest -= weight;
  ctx.globalAlpha = weight / (rest + weight);
  ctx.drawImage(patch(talk.mouths[shape]), talk.x, talk.y);
}

const strip = manifest.blinks[cell.blink.strip];             // 3. eyelids, last
ctx.globalAlpha = smoothstep(pose.blink);
ctx.drawImage(patch(strip.file), strip.x + cell.blink.dx, strip.y + cell.blink.dy);
```

1. **Gaze.** Clamp to the grid and show the nearest cell. Swap, don't blend: a
   crossfade between two head poses shows double pupils. Keep the current cell until
   the gaze is more than 0.6 of a step from it, so it never flickers between two.
   Until a cell's image has arrived, show the nearest one that has.
2. **Mouth**, only while speaking, and only on the three talk cells (snap yaw to −8,
   0 or 8, pitch to 0). Whatever weight the mix leaves over is the closed mouth.
   Blend neighbouring `open` levels of one family; crossfade over about 60 ms when
   the family changes. A viseme table that works (opening on the `aaa` scale, so
   divide by 85):

   | Family | Visemes (opening) |
   |---|---|
   | closed | sil, PP |
   | spread | FF 15, SS 15, TH 20, I 25, E 40 |
   | plain | nn 20, DD 25, kk 30, aa 70 |
   | round | CH 20, RR 20, U 25, O 45 |

3. **Blink.** The strip's alpha is the eyelid: 0 open, 1 closed.
4. **Reactions** replace step 1's frame while the gaze rests on the neutral cell
   (crossfade about 200 ms; nothing but the expression moves). Use the reaction's
   own `blink`. No mouth patches on a reaction frame.

Head roll and breathing are not in the atlas: rotate or scale the canvas with CSS.

## Making it again

```bash
export FAL_KEY=…                               # fal.ai/dashboard/keys
scripts/face/run.sh --photo ~/Pictures/me.jpg  # a new photo: finds the face, renders, builds
scripts/face/run.sh                            # same photo again (e.g. after changing process.py): no fal calls
```

It needs Python 3.12+ and ffmpeg; the first run makes its own `.venv` here. The
photo is copied to `source.jpg` (git ignores it) and the chosen square to `face.json`:
commit `face.json` with the new `public/face/`. `npm run setup` runs this for you, day
and evening (its `face` step). Then look at what it made, in
`scripts/face/.cache/preview/` (or `--preview some/dir`):

- `preview.mp4`: the atlas played back as the page will play it
- `sheet-gaze.jpg`, `sheet-edges.jpg`: every pose; the most extreme ones at page size
- `sheet-blinks.jpg`, `sheet-blink-seams.jpg`: closed eyes on every pose, and up close
- `sheet-mouths.jpg`, `sheet-talk-faces.jpg`, `sheet-reactions.jpg`

**Cost.** 186 renders at about $0.0017 each (fal bills $0.00125 per second of
compute): **about $0.31**, in 5 to 10 minutes. `--budget` (default $1.20) stops the run
before the estimate passes it. The run is resumable and exact: finished frames are
kept in `.cache/`, an interrupted job is collected rather than paid for twice, a
changed setting re-renders only the frames it affects, and the same photo always
gives the same pixels.

**The photo.**
- Facing the camera, eyes open and on the lens, **mouth closed**, relaxed.
- Sharp and evenly lit, nothing across the face (hair, hands, glasses glare).
- Head and shoulders with room around the head: it turns up to 12°, and a tight
  crop cuts the hair off. A face 400 px or more across is plenty.
- A soft or plain background hides the small warps where the head moves over it.

**Options.** `--crop x,y,side` sets the square by hand (`--crop auto` is the default
for a new photo: it has LivePortrait blink the middle of the picture, 2 extra
renders, and frames the face the way the page expects). `--steps generate,process,preview`
runs part of it (`--steps process` needs no fal calls once the raw frames are cached; `--size` sets the output frame size). The frame list and the slider limits are in `plan.py`; the output
size, sharpening and patch shapes are at the top of `process.py`.

**Files.** `plan.py` which frames · `fal.py` the fal queue client, ledger and budget ·
`process.py` frames → atlas + manifest · `preview.py` video and contact sheets ·
`build.py` ties them together.

## On the home page's photograph

The home page lays the face over your head in the office photograph
(`persona/site.yaml` → `office.face`), so the atlas is cut from the photograph
itself and the two have to stay a pair. `npm run setup` measures the square and makes
both atlases:

- `source.jpg` is the day photograph (`persona/office/desk-day.jpg`,
  3840 x 2160) as it was when the frames were made. `face.json` is the square in the
  photograph's pixels (`x,y,side`), and `office.face` is the same square in percent
  (`x` and `side` of the picture's width, `y` of its height). A photograph in which
  you have moved needs new frames, and the square measured again.
- `public/face-evening/` is the same poses cut from the evening photograph, so
  the face matches whichever picture is showing (with the square from `face.json`):

      scripts/face/run.sh --photo persona/office/desk-evening.jpg --crop <x,y,side> --out public/face-evening

  (`--photo` replaces `source.jpg`: put the day photograph back afterwards, or
  run the day atlas last, as setup does.)

There the page (`avatar.ts` with `onPicture`) changes four things, all of them
options, so the lab and the old round face are untouched:

- **No movement of the canvas.** No breathing, roll or nod, no circle, no shadow:
  the canvas fills its square exactly and fades in over the photograph once its
  first frame is drawn. The photograph is the poster.
- **A small gaze.** `office.face.gaze` keeps it within 12° sideways and 8° up and
  down (a head turned 6° and 4°): the body in the photograph cannot follow.
- **Your head, neck and collar, together.** `office.face.mask` is an outline with
  a soft edge (setup traces it); outside it the photograph shows. It goes around
  your hair and ears, straight down each side across your shoulders close to your
  neck, and along the bottom over plain clothing, so a pose's head always sits on
  that pose's own neck and collar. (An outline under the chin, through the bare
  neck, doesn't work: the frames move the neck sideways with the head, so the head
  then slides about on a neck that stays.)
- **What the frames move, measured.** LivePortrait moves the neck, the collar and
  the inner part of the shoulders with the head, and leaves the far ends of the
  shoulders, the bottom rows and the wall alone. On the original site's frames,
  lining up the neck base and collar of each of the 35 gaze frames with the neutral
  one gave 1.25 frame pixels down per degree of pitch and 1.0 to the left per degree
  of yaw (the rule was right to a pixel and a half). `office.face.drift` holds the
  pitch number (the template ships 1.25), and each frame is drawn back by it
  (`atlas-core.ts`, `drawOffset`), which puts your collar and inner shoulders where
  the photograph has them. The yaw number is left at 0 on purpose: a frame drawn
  sideways carries the wall beside your head with it, and it then disagrees with
  the photograph's. The price is that your collar goes a few pixels the other way
  when you look to the side.

With the full ±24° / ±16° the outline's sides would have to move outward; within
the limits above they hold every pose.

## Licence

LivePortrait's code is MIT, but its licence notes that the InsightFace models it
uses for face detection are for **non-commercial research only**. fal lists this
endpoint (`fal-ai/live-portrait/image`) for commercial use; whether fal's deployment
swaps those models out isn't documented. For a personal site showing your own face
the risk is small. It would be worth a closer look before using this for a client.
