#!/usr/bin/env python3
"""Build the live-face atlas in public/face/ from one photo. See README.md.

  scripts/face/run.sh                      # rebuild from source.jpg (fal frames are cached)
  scripts/face/run.sh --photo ~/me.jpg     # start over from a new photo
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import shutil
import sys
from pathlib import Path

from PIL import Image, ImageOps

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))

import plan  # noqa: E402

INPUT_SIZE = 768  # what the frames were tuned on; LivePortrait redraws the face at 512 anyway
STEPS = ("generate", "process", "preview")
# How the page frames the face: the point between the eyes and the distance between them, as fractions of the square.
FRAMING = {"x": 0.517, "y": 0.423, "gap": 0.219}


def load_settings() -> dict:
    path = HERE / "face.json"
    return json.loads(path.read_text()) if path.exists() else {}


def adopt_photo(photo: Path) -> None:
    """Copy a new photo to source.jpg (re-encoded only if it isn't a JPEG already)."""
    target = HERE / "source.jpg"
    if photo.resolve() == target:
        return
    with Image.open(photo) as im:
        # Phone photos are often stored sideways with a "rotate me" tag; bake the rotation in.
        upright = im.getexif().get(0x0112, 1) == 1
        if im.format == "JPEG" and upright:
            shutil.copyfile(photo, target)
        else:
            ImageOps.exif_transpose(im).convert("RGB").save(target, quality=95, subsampling=0)


def centre_square(size: tuple[int, int]) -> list[int]:
    w, h = size
    side = min(w, h)
    return [(w - side) // 2, (h - side) // 2, side]


def parse_crop(text: str, size: tuple[int, int]) -> list[int]:
    w, h = size
    x, y, side = (int(v) for v in text.split(","))
    if x < 0 or y < 0 or x + side > w or y + side > h:
        raise SystemExit(f"--crop {text} does not fit inside the {w}x{h} photo")
    return [x, y, side]


def prepare_input(cache_root: Path, crop: list[int]) -> tuple[Path, Path]:
    """The square crop LivePortrait sees. Returns (its PNG, the cache folder for this exact input)."""
    x, y, side = crop
    with Image.open(HERE / "source.jpg") as im:
        square = im.convert("RGB").crop((x, y, x + side, y + side)).resize((INPUT_SIZE, INPUT_SIZE), Image.LANCZOS)
    digest = hashlib.sha256(square.tobytes()).hexdigest()[:12]
    cache = cache_root / digest
    (cache / "raw").mkdir(parents=True, exist_ok=True)
    png = cache / "input.png"
    if not png.exists():
        square.save(png)
    return png, cache


def generate(cache: Path, png: Path, budget: float, only: list[str] | None) -> None:
    from fal import Fal

    fal = Fal(cache, budget)
    url_file = cache / "input.url"
    if not url_file.exists():
        url_file.write_text(fal.upload(png, "image/png"))
        print("uploaded the crop to fal storage")
    base = {"image_url": url_file.read_text().strip(), "output_format": "png"}
    jobs = {name: {**base, **params} for name, params in plan.jobs().items() if not only or name in only}
    fal.run_all(jobs, cache / "raw")


def auto_crop(cache_root: Path, photo_size: tuple[int, int], budget: float) -> list[int]:
    """Frame a new photo like the page expects. The face is found by having LivePortrait
    blink the middle of the photo (2 fal calls) and seeing what moved."""
    from process import eyes, load_raw

    probe = centre_square(photo_size)
    png, cache = prepare_input(cache_root, probe)
    generate(cache, png, budget, ["g_y0_p0", "b_y0_p0"])
    eye = eyes(load_raw(cache / "raw" / "g_y0_p0.png"), load_raw(cache / "raw" / "b_y0_p0.png"))
    k = probe[2] / INPUT_SIZE
    (lx, ly), (rx, ry) = eye["left"], eye["right"]
    side = min(round(math.hypot(rx - lx, ry - ly) * k / FRAMING["gap"]), *photo_size)
    x = probe[0] + (lx + rx) / 2 * k - FRAMING["x"] * side
    y = probe[1] + (ly + ry) / 2 * k - FRAMING["y"] * side
    return [round(min(max(x, 0), photo_size[0] - side)), round(min(max(y, 0), photo_size[1] - side)), side]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--photo", type=Path, help="a new photo; replaces scripts/face/source.jpg")
    ap.add_argument("--crop", help="square to keep, as x,y,side in photo pixels, or 'auto' to find the face (default: face.json; auto for a new photo)")
    ap.add_argument("--budget", type=float, default=1.20, help="stop before the fal spend for this photo passes this many USD")
    ap.add_argument("--steps", default=",".join(STEPS), help=f"comma list of {', '.join(STEPS)}")
    ap.add_argument("--only", help="generate just these raw frames (comma list), for spot checks")
    ap.add_argument("--size", type=int, help="output frame size in px (default: process.SIZE)")
    ap.add_argument("--out", type=Path, default=ROOT / "public" / "face")
    ap.add_argument("--cache", type=Path, default=HERE / ".cache")
    ap.add_argument("--preview", type=Path, default=HERE / ".cache" / "preview", help="where the preview video and contact sheets go")
    args = ap.parse_args()

    steps = [s.strip() for s in args.steps.split(",") if s.strip()]
    if unknown := set(steps) - set(STEPS):
        raise SystemExit(f"unknown step(s): {', '.join(sorted(unknown))}")

    settings = load_settings()
    if args.photo:
        adopt_photo(args.photo)
        settings.pop("crop", None)
    with Image.open(HERE / "source.jpg") as im:
        photo_size = im.size
    if args.crop and args.crop != "auto":
        settings["crop"] = parse_crop(args.crop, photo_size)
    elif args.crop == "auto" or "crop" not in settings:
        settings["crop"] = auto_crop(args.cache, photo_size, args.budget)
    (HERE / "face.json").write_text(json.dumps(settings) + "\n")

    png, cache = prepare_input(args.cache, settings["crop"])
    print(f"photo {photo_size[0]}x{photo_size[1]}, crop {settings['crop']}, cache {cache}")

    if "generate" in steps:
        generate(cache, png, args.budget, args.only.split(",") if args.only else None)
    if "process" in steps:
        import process as proc

        if args.size:
            proc.SIZE = args.size
        proc.process(cache, args.out, settings)
    if "preview" in steps:
        from preview import preview

        preview(args.out, args.preview)


if __name__ == "__main__":
    main()
