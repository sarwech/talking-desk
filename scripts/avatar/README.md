# Your 3D talking head from one photo

> Written for the original site, [sarwech.com](https://sarwech.com): where it says Sarwech, he or Railway, read you and your host. Paths are this template's.

These scripts turn **one photo of you** into the avatar file the site's talking
head uses (`public/avatar/sarwech.zip`). The heavy lifting runs on a rented GPU
at fal.ai for a few minutes and then shuts down, so nothing keeps running or billing.

- `generate.py`: the command you run on your computer.
- `lam_app.py`: the GPU program that `generate.py` starts on fal. You don't run it yourself.

Under the hood it is [LAM](https://github.com/aigc3d/LAM) (Alibaba Tongyi Lab,
SIGGRAPH 2025), the same tool that made the sample heads in the avatar lab.

## Before the first run (one time)

1. **Turn on fal Serverless for your account.** As of 2026-11-08 the current key
   gets `Insufficient permissions` for any custom GPU app, while normal model calls
   still work. Ask for access at <https://fal.ai/dashboard/serverless-get-started>.
   fal approves this per account.
2. **Use a key that can run apps.** At <https://fal.ai/dashboard/keys>, create a key
   with the **SERVERLESS** preset (or **FULL**), then put it in your shell:
   `export FAL_KEY=...`. Don't paste it anywhere else. The script never prints it.
   A key that also has the BILLING or READONLY permissions lets the script show the
   exact cost after each run. Without them it shows an estimate.
3. **Install `uv`** (it fetches the right Python and packages for you):
   `brew install uv`, or `curl -LsSf https://astral.sh/uv/install.sh | sh`.

## Making the avatar

Run these from the repo root.

**Step 1: check the photo (free, nothing is uploaded).**

```sh
uv run scripts/avatar/generate.py --photo ~/Pictures/sarwech.jpg \
  --out public/avatar/sarwech.zip --white-balance --dry-run
```

Open `scripts/avatar/.work/sarwech-input.jpg`. It should be a square with your head
in the middle, some room around it, and natural-looking skin. If the sunset glow
is still strong, try `--wb-strength 0.8` or `1.0`. If it now looks too cold or grey,
try `0.4`. Leave out `--white-balance` for photos taken in neutral light.

**Step 2: make it for real.** This is the same command without `--dry-run`:

```sh
uv run scripts/avatar/generate.py --photo ~/Pictures/sarwech.jpg \
  --out public/avatar/sarwech.zip --white-balance
```

What happens:

- **The first time only**, fal builds the GPU software image. This takes about
  20 to 40 minutes. fal bills only while a GPU machine is running, and the image is
  built before any machine starts.
- A GPU machine starts. The first time, it downloads about 4.5 GB of model files
  into your fal storage, so later runs skip that step.
- The machine reads your face and fits a 3D head to it. Then it builds the avatar
  files, zips them, and shuts down.
- The script downloads the zip, checks it, and writes it to
  `public/avatar/sarwech.zip`. It also saves the cropped photo LAM actually used
  as `scripts/avatar/.work/sarwech-lam-crop.png`.
- It prints how long each step took and what it cost.
- Your prepared photo, the zip and LAM's crop pass through fal's file storage
  (a CDN; anyone with the link can open a file there). fal keeps such files forever
  unless told otherwise, so the script asks fal to delete them after 24 hours. Your
  local copies are not affected.

**Step 3: look at it.** Run `npm run dev` and open
<http://localhost:4321/lab/avatar/?asset=/avatar/sarwech.zip>. Press "Speak" and check
the mouth, eyes and hairline. If you like it, commit `public/avatar/sarwech.zip`.

To check any avatar zip without running anything on fal:

```sh
uv run scripts/avatar/generate.py --validate public/avatar/sarwech.zip \
  --compare public/avatar-dev/barbara.zip
```

## What it costs

fal charges per second while the GPU machine is alive. That covers start-up, the
job itself, and 10 idle seconds before it shuts down. These estimates have **not
been measured yet**, because the fal account could not run custom apps when this
was written:

| | First run | Later runs |
| - | - | - |
| Image build | 20 to 40 min, not billed | none (cached) |
| GPU start-up (downloads, loading models) | about 2 to 4 min | about 1 to 2 min |
| The job (face fit, 3D head, export) | about 1.5 to 3 min | same |
| **Cost at the H100 list price of $4.50/h** | **about $0.30 to $0.55** | **about $0.20 to $0.40** |

- The app tries an A100 first, then an L40, then an H100. fal does not publish A100
  or L40 prices on its pricing page any more, so the script assumes the H100 price
  for them. That makes the table an upper bound.
- `--max-cost` (default `$2`) stops the run and shuts the machine down if the
  estimate goes past it. The script prints the real cost after the run if your key
  can read billing. Otherwise check <https://fal.ai/dashboard/billing>.
- The model files stay in your fal storage (about 4.6 GB, in the `lam-avatar` folder)
  so re-runs are faster. You can delete them under Dashboard → Files.

## Photo tips

LAM bakes the photo's light and colour into the avatar. It can't relight you
afterwards, so the photo matters more than anything else.

- **Face the camera** with your eyes on the lens. Keep your head level, not turned.
- **Neutral face**, mouth closed. The talking animation opens it.
- **Soft, even light**: daylight from a window in front of you, or open shade.
  Avoid hard side shadows, a bright light behind you, and coloured light. A sunset
  glow ends up permanently in your skin colour, and `--white-balance` only partly
  fixes it. If you can, use a photo in neutral light.
- **Big enough**: your head should be at least about 600 pixels tall. On a phone
  photo, that means it fills roughly a third of the frame's height or more. The
  script warns you if it is smaller.
- **Sharp focus**, no filters or beauty mode, and only one person in the picture.
- **Nothing covering the face**: no sunglasses, hat or hand. Hair off the
  forehead helps. Normal glasses usually work but can look smeared.
- The background doesn't matter. LAM cuts you out.

## Licences (read before publishing)

This is not legal advice. Here is exactly what each licence says, as checked on
2026-11-07/08:

- **LAM code** (github.com/aigc3d/LAM, `LICENSE`): Apache License 2.0.
- **LAM weights**: the two sources disagree.
  - The GitHub repo's `LICENSE_WEIGHT` was added on 2026-06-10 (commit `3395736`,
    "Create LICENSE_WEIGHT"). It is the unmodified legal text of **Creative Commons
    Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)**. Its first line is
    "Attribution-NonCommercial 4.0 International". It adds nothing about LAM and
    does not say which files it covers.
  - The Hugging Face model cards for `3DAIGC/LAM-20K` and `3DAIGC/LAM-assets` say
    `license: apache-2.0`, and they show an Apache-2.0 badge. That line sits in a
    malformed second header block inside the README, though. The real header only
    has tags, so Hugging Face shows no licence for either repo.
  - The GitHub file is newer and more specific, so **treat the weights as
    CC BY-NC 4.0**: non-commercial use only, with attribution.
- **FLAME** (the 3D head model under the avatar): `LAM-assets/thirdparty_models.tar`
  ships `flame2023.pkl`, which is FLAME 2023. The avatar's `skin.glb` is that FLAME
  head, reshaped to your face, with 51 expression shapes on FLAME's mesh.
  - MPI's licence page (flame.is.tue.mpg.de/modellicense.html) puts FLAME 2017, 2019,
    2020 and 2023 under its **Academic Model License**. It grants "a single-user,
    non-exclusive, non-transferable, free of charge right … to use the Data &
    Software for the sole purpose of performing non-commercial scientific research,
    non-commercial education, or non-commercial artistic projects".
  - It also says: "Any other use, in particular any use for commercial,
    pornographic, military, or surveillance, purposes is prohibited". It bars
    "production of other artifacts for commercial purposes". The model "shall not be
    copied, shared, distributed, re-sold, offered for re-sale, transferred or
    sub-licensed in whole or in part".
  - Only the separate **FLAME 2023 Open** model is CC-BY-4.0, and LAM does not use it.
- **Tools that run on the GPU but are not in the zip**:
  - nvdiffrast is under the NVIDIA Source Code License: "may be used or intended
    for use non-commercially", meaning "research or evaluation purposes only".
  - diff-gaussian-rasterization is under the Inria/MPII Gaussian-Splatting License,
    which allows research and evaluation use.
  - The Autodesk FBX SDK is under Autodesk's licence.
  - Blender is GPL.
- **What this means for the site:**
  - A personal portfolio with no paid offering is the most defensible case. Even
    then, the FLAME terms ("non-commercial scientific research, education, or
    artistic projects", no distribution) don't clearly cover publishing a
    FLAME-shaped mesh on a public website. You have to decide on this.
  - If you do publish, credit it, for example: "3D avatar made with LAM (Alibaba
    Tongyi Lab, weights CC BY-NC 4.0) using the FLAME head model (MPI-IS)".

## If something goes wrong

- **`Insufficient permissions … serverless-get-started`**: see "Before the first
  run" above. Either the account isn't approved or the key preset is wrong.
- **`Python 3.10 is required`**: start it with `uv run scripts/avatar/generate.py …`
  as shown above. Don't use plain `python`.
- **"no head detected" / "no face found"**: use a closer, frontal, well-lit photo.
- **The zip fails the checks**: it is kept in `scripts/avatar/.work/` and not copied
  into `public/`. The printout says which check failed.
- **It stopped at the cost guard**: something was slow or stuck. Look at the `[fal]`
  and `[job]` log lines, then re-run. Raise `--max-cost` only if you know why it
  was slow.
- **You want to see the GPU image**: `python scripts/avatar/lam_app.py
  --print-dockerfile` prints it. The same image and `lam_app.py` work on any
  Linux GPU host with 24 GB or more, CUDA ≥ 12.1 and an A100, L40 or H100-class card.
- **You want a permanent endpoint instead of a temporary one**:
  `fal deploy scripts/avatar/lam_app.py::LamAvatar --auth private`, then
  `generate.py … --app-id <your-user>/lam-avatar`. It scales to zero
  (`min_concurrency = 0`). Delete it when you're done with `fal apps delete lam-avatar`.

## How it works (for the curious)

LAM's own export lives in its Gradio demo (`app_lam.py`, "Export ZIP file for
Chatting Avatar"). `lam_app.py` calls the same functions without the web UI:

1. **VHAP face tracking** (`FlameTrackingSingleImage`): it finds your head, crops
   it to 1024×1024, cuts you out of the background, finds 68 face landmarks and fits
   the FLAME head shape to you.
2. **LAM-20K**: a single pass of the model turns the crop into 20,018 coloured
   3D "Gaussians" attached to that head. The demo also renders a preview video,
   which the avatar file doesn't need, so it is skipped.
3. **Export**: the Gaussians are saved as `offset.ply`. The shaped FLAME head is
   written into LAM's FBX template, and Blender 4.0.2 converts it to `skin.glb`
   (skeleton plus 51 ARKit expression shapes) and writes `vertex_order.json`.
   `animation.glb` is LAM's stock idle/talk/think animation, the same file as in
   the samples.
4. **Zip**: one folder named after the avatar, holding those four files. The
   renderer needs exactly one folder entry in the zip.

Everything is pinned for repeatability: the LAM commit, the model file revisions
with checksums, Blender, the FBX SDK, PyTorch 2.4 / CUDA 12.1 and the Python
packages.
