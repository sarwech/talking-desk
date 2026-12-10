"""Raw LivePortrait frames -> the shipped atlas (public/face/) and its manifest.

Everything that depends on the face (where the eyes and mouth are, how big the
patches must be) is measured from the frames themselves, so a new photo needs
no hand-tuned coordinates.
"""
from __future__ import annotations

import hashlib
import json
import math
import shutil
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

import plan

SIZE = 768  # output frame, px (the raw frames' own size). Chosen by eye for a face ~300 CSS px wide at 3x (phones) and
# ~500 px at 2x (desktop): 512 looks soft there; 640 is close but loses the beard and lashes.
SHARPEN = ImageFilter.UnsharpMask(radius=1.2, percent=100, threshold=1)  # LivePortrait output is soft
WEBP = {"quality": 80, "method": 6}
SCHEMA_VERSION = 1

# Blink strips, in input (raw frame) pixels.
BLINK_GROW = 12  # so a strip borrowed by a neighbouring cell still covers that cell's open eyes
BLINK_FEATHER = 4
BLINK_MATCH = 20  # eyes plus this much skin around them: what a borrowed strip is lined up on
SHIFT_SEARCH = 16

# Mouth patch, in units of the distance between the eyes.
MOUTH_DOWN = 1.03  # eye line -> lips
PATCH_DOWN = 0.085  # patch centre sits a little below the lips, to take in the chin
PATCH_RX, PATCH_RY = 0.89, 0.75
PATCH_FEATHER = 0.085

# Brow patch: the forehead band above the eyes, in units of the distance between the eyes.
# It stops short of the eyes so it never fights a blink drawn over them.
BROW_UP = 0.5  # eye line -> centre of the band
BROW_RX, BROW_RY = 1.05, 0.36
BROW_CLEAR = 0.2  # nothing of it within this of the eye line
BROW_FEATHER = 0.07


def load_raw(path: Path) -> np.ndarray:
    """A raw frame as float RGB, without the dark 1-2 px rim LivePortrait's paste-back leaves."""
    a = np.asarray(Image.open(path).convert("RGB"), dtype=np.float32).copy()
    a[:2] = a[2]
    a[:, :2] = a[:, 2:3]
    a[:, -2:] = a[:, -3:-2]
    return a


def finish(raw: np.ndarray) -> Image.Image:
    """Raw frame -> output frame. Patches are cut from finished frames, so they match their base."""
    im = Image.fromarray(raw.round().clip(0, 255).astype(np.uint8))
    if im.size != (SIZE, SIZE):
        im = im.resize((SIZE, SIZE), Image.LANCZOS)
    return im.filter(SHARPEN)


def gray(raw: np.ndarray) -> np.ndarray:
    return raw @ np.array([0.299, 0.587, 0.114], dtype=np.float32)


def diff(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Smoothed per-pixel change between two raw frames, 0..255."""
    d = np.abs(a - b).max(axis=2).clip(0, 255).astype(np.uint8)
    return np.asarray(Image.fromarray(d).filter(ImageFilter.GaussianBlur(2)), dtype=np.float32)


def blobs(mask: np.ndarray) -> list[dict]:
    """Connected regions of a boolean mask (measured on a 4x smaller copy), largest first."""
    k = 4
    h, w = mask.shape[0] // k, mask.shape[1] // k
    small = mask[: h * k, : w * k].reshape(h, k, w, k).any(axis=(1, 3))
    seen = np.zeros_like(small)
    found = []
    for sy, sx in zip(*np.nonzero(small)):
        if seen[sy, sx]:
            continue
        stack, cells = [(sy, sx)], []
        seen[sy, sx] = True
        while stack:
            y, x = stack.pop()
            cells.append((y, x))
            for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                if 0 <= ny < h and 0 <= nx < w and small[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    stack.append((ny, nx))
        ys, xs = np.array(cells).T
        found.append({
            "area": len(cells) * k * k,
            "cx": float(xs.mean() * k + k / 2), "cy": float(ys.mean() * k + k / 2),
            "box": (int(xs.min() * k), int(ys.min() * k), int((xs.max() + 1) * k), int((ys.max() + 1) * k)),
        })
    return sorted(found, key=lambda b: -b["area"])


def box_mask(shape: tuple[int, int], boxes: list[tuple[int, int, int, int]]) -> np.ndarray:
    m = np.zeros(shape, dtype=bool)
    for x0, y0, x1, y1 in boxes:
        m[y0:y1, x0:x1] = True
    return m


def grow(mask: np.ndarray, px: int) -> np.ndarray:
    """Dilate by a (2px+1) square: a pixel is set if any pixel within px of it is (running sums, one axis at a time)."""
    m = mask
    for axis in (0, 1):
        pad = [(px + 1, px) if a == axis else (0, 0) for a in (0, 1)]
        total = np.cumsum(np.pad(m, pad).astype(np.int32), axis=axis)
        n = m.shape[axis]
        m = (np.take(total, range(2 * px + 1, 2 * px + 1 + n), axis=axis) - np.take(total, range(n), axis=axis)) > 0
    return m


def feather(mask: np.ndarray, sigma: float) -> np.ndarray:
    im = Image.fromarray(mask.astype(np.uint8) * 255).filter(ImageFilter.GaussianBlur(sigma))
    return np.asarray(im, dtype=np.float32) / 255


def to_output(alpha: np.ndarray) -> np.ndarray:
    im = Image.fromarray((alpha * 255).round().astype(np.uint8))
    if im.size != (SIZE, SIZE):
        im = im.resize((SIZE, SIZE), Image.LANCZOS)
    return np.asarray(im)


def cut(frame: Image.Image, alpha: np.ndarray) -> tuple[Image.Image, tuple[int, int, int, int]]:
    """The part of a finished frame under `alpha` (output px, 0..255) as RGBA, and its x, y, w, h."""
    ys, xs = np.nonzero(alpha > 1)
    x0, y0, x1, y1 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
    rgba = np.dstack([np.asarray(frame), alpha])[y0:y1, x0:x1]
    return Image.fromarray(rgba, "RGBA"), (x0, y0, x1 - x0, y1 - y0)


def eyes(open_raw: np.ndarray, closed_raw: np.ndarray, near: dict | None = None) -> dict:
    """Where the eyes are, from what a blink changes.

    Away from the neutral pose a blink also nudges far-off edges (shoulder, hairline) by a
    fraction of a pixel, so there the eyes are the changes closest to the neutral pose's eyes.
    """
    d = diff(open_raw, closed_raw)
    found = blobs(d > 14)
    if near:
        reach = 0.45 * math.dist(near["left"], near["right"])
        pair = []
        for ex, ey in (near["left"], near["right"]):
            close = [b for b in found if math.hypot(b["cx"] - ex, b["cy"] - ey) < reach]
            if close:
                pair.append(max(close, key=lambda b: b["area"]))
    else:
        pair = sorted(found[:2], key=lambda b: b["cx"])
    if len(pair) < 2 or pair[0] is pair[1]:
        raise SystemExit("Could not find two eyes in the blink frames; is the face clear and front-on?")
    left, right = (pair[0]["cx"], pair[0]["cy"]), (pair[1]["cx"], pair[1]["cy"])
    # Keep small neighbours of each eye too (the brow dips a little in a blink).
    pad = round(0.1 * math.dist(left, right))
    changed = (d > 14) & grow(box_mask(d.shape, [b["box"] for b in pair]), pad)
    return {"left": left, "right": right, "changed": changed}


def best_shift(ref: np.ndarray, target: np.ndarray, weight: np.ndarray) -> tuple[int, int, float]:
    """(dx, dy) that best lays `ref` over `target` where `weight` is set: ref(x, y) ~ target(x + dx, y + dy)."""
    r = SHIFT_SEARCH
    h, w = ref.shape
    ys, xs = np.nonzero(weight)
    y0, y1 = max(int(ys.min()), r), min(int(ys.max()) + 1, h - r)
    x0, x1 = max(int(xs.min()), r), min(int(xs.max()) + 1, w - r)
    a, wt = ref[y0:y1, x0:x1], weight[y0:y1, x0:x1].astype(np.float32)
    best = (0, 0, math.inf)
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            err = float((((a - target[y0 + dy : y1 + dy, x0 + dx : x1 + dx]) ** 2) * wt).sum())
            if err < best[2]:
                best = (dx, dy, err)
    return best[0], best[1], math.sqrt(best[2] / max(float(wt.sum()), 1))


def mouth_alpha(eye: dict, changes: np.ndarray) -> np.ndarray:
    """A feathered ellipse from under the nose to below the chin, cheeks and beard included."""
    (lx, ly), (rx, ry) = eye["left"], eye["right"]
    iod = math.hypot(rx - lx, ry - ly)
    ux, uy = (rx - lx) / iod, (ry - ly) / iod  # along the eye line
    vx, vy = -uy, ux  # down the face
    mx, my = (lx + rx) / 2 + vx * MOUTH_DOWN * iod, (ly + ry) / 2 + vy * MOUTH_DOWN * iod
    # Refine the guess with where the mouth frames actually change most.
    yy, xx = np.mgrid[: changes.shape[0], : changes.shape[1]].astype(np.float32)
    near = ((xx - mx) ** 2 + (yy - my) ** 2) < (0.45 * iod) ** 2
    wsum = float((changes * near).sum())
    if wsum > 0:
        mx, my = float((changes * near * xx).sum() / wsum), float((changes * near * yy).sum() / wsum)
    cx, cy = mx + vx * PATCH_DOWN * iod, my + vy * PATCH_DOWN * iod
    du, dv = (xx - cx) * ux + (yy - cy) * uy, (xx - cx) * vx + (yy - cy) * vy
    inside = (du / (PATCH_RX * iod)) ** 2 + (dv / (PATCH_RY * iod)) ** 2 <= 1
    return feather(inside, PATCH_FEATHER * iod)


def brow_alpha(eye: dict, shape: tuple[int, int]) -> np.ndarray:
    """A feathered band over the brows and the forehead just above them, clear of the eyes."""
    (lx, ly), (rx, ry) = eye["left"], eye["right"]
    iod = math.hypot(rx - lx, ry - ly)
    ux, uy = (rx - lx) / iod, (ry - ly) / iod
    vx, vy = -uy, ux  # down the face
    ex, ey = (lx + rx) / 2, (ly + ry) / 2
    cx, cy = ex - vx * BROW_UP * iod, ey - vy * BROW_UP * iod
    yy, xx = np.mgrid[: shape[0], : shape[1]].astype(np.float32)
    du, dv = (xx - cx) * ux + (yy - cy) * uy, (xx - cx) * vx + (yy - cy) * vy
    inside = (du / (BROW_RX * iod)) ** 2 + (dv / (BROW_RY * iod)) ** 2 <= 1
    # How far below the eye line each pixel is: keep only what is well above it.
    below = (xx - ex) * vx + (yy - ey) * vy
    inside &= below < -BROW_CLEAR * iod
    return feather(inside, BROW_FEATHER * iod) * (below < -0.5 * BROW_CLEAR * iod)


def save(im: Image.Image, path: Path) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    # A feathered edge costs more bytes than the picture when stored exactly; 16 alpha levels are plenty for it.
    extra = {"alpha_quality": 70} if im.mode == "RGBA" else {}
    im.save(path, "WEBP", **WEBP, **extra)
    return path.stat().st_size


def process(cache: Path, out: Path, settings: dict) -> dict:
    raw_dir = cache / "raw"
    missing = [n for n in plan.jobs() if not (raw_dir / f"{n}.png").exists()]
    if missing:
        raise SystemExit(f"{len(missing)} raw frames are missing (first: {missing[0]}). Run the generate step first.")
    raw = lambda name: load_raw(raw_dir / f"{name}.png")  # noqa: E731
    scale = SIZE / raw("g_y0_p0").shape[0]

    out.mkdir(parents=True, exist_ok=True)
    for old in ("gaze", "blink", "mouth", "brow", "reaction"):
        shutil.rmtree(out / old, ignore_errors=True)
    sizes: dict[str, int] = {}

    def put(im: Image.Image, rel: str) -> str:
        sizes[rel] = save(im, out / rel)
        return rel

    # --- gaze cells -------------------------------------------------------
    cells = []
    index = {}
    for y, p in plan.cells():
        name = plan.cell_name(y, p)
        rel = "neutral.webp" if (y, p) == (0, 0) else f"gaze/{name}.webp"
        put(finish(raw(f"g_{name}")), rel)
        index[(y, p)] = len(cells)
        cells.append({"yaw": y, "pitch": p, "file": rel, "tier": "coarse" if plan.is_coarse(y, p) else "fine"})

    # --- blink strips (coarse cells) --------------------------------------
    blinks = []
    strip_of = {}
    eye_at = {}
    neutral_eyes = eyes(raw("g_y0_p0"), raw("b_y0_p0"))
    for y, p in plan.coarse_cells():
        name = plan.cell_name(y, p)
        open_raw, closed_raw = raw(f"g_{name}"), raw(f"b_{name}")
        eye = eyes(open_raw, closed_raw, None if (y, p) == (0, 0) else neutral_eyes)
        eye_at[(y, p)] = eye
        alpha = to_output(feather(grow(eye["changed"], BLINK_GROW), BLINK_FEATHER))
        strip, (x, yy, w, h) = cut(finish(closed_raw), alpha)
        rel = put(strip, f"blink/{name}.webp")
        strip_of[(y, p)] = len(blinks)
        blinks.append({"yaw": y, "pitch": p, "file": rel, "x": x, "y": yy, "w": w, "h": h})

    # Each cell's blink: its own strip, or the nearest coarse cell's, nudged to where this cell's eyes are.
    fits = []
    for cell in cells:
        here = (cell["yaw"], cell["pitch"])
        there = plan.nearest_coarse(*here)
        dx = dy = 0
        if here != there:
            around = grow(eye_at[there]["changed"], BLINK_MATCH)
            sx, sy, rms = best_shift(gray(raw(f"g_{plan.cell_name(*there)}")), gray(raw(f"g_{plan.cell_name(*here)}")), around)
            dx, dy = round(sx * scale), round(sy * scale)
            fits.append((rms, here, there, dx, dy))
        cell["blink"] = {"strip": strip_of[there], "dx": dx, "dy": dy}

    # --- mouth patches (talk cells) ---------------------------------------
    talk_cells = []
    for y, p in plan.talk_cells():
        name = plan.cell_name(y, p)
        base = raw(f"g_{name}")
        frames = {shape: raw(f"m_{name}_{shape}") for shape in plan.MOUTHS}
        changes = np.maximum.reduce([diff(base, f) for f in frames.values()])
        alpha = to_output(mouth_alpha(eye_at[(y, p)], changes))
        mouths = {}
        rect = None
        for shape, frame in frames.items():
            patch, rect = cut(finish(frame), alpha)
            mouths[shape] = put(patch, f"mouth/{name}_{shape}.webp")
        x, yy, w, h = rect
        entry = {"yaw": y, "pitch": p, "cell": index[(y, p)], "x": x, "y": yy, "w": w, "h": h, "mouths": mouths}
        # The brow raise for a stressed word, cut from the same pose with its brows up.
        brow, (bx, by, bw, bh) = cut(finish(raw(f"e_{name}")), to_output(brow_alpha(eye_at[(y, p)], base.shape[:2])))
        entry["brow"] = {"file": put(brow, f"brow/{name}.webp"), "x": bx, "y": by, "w": bw, "h": bh}
        talk_cells.append(entry)
    shapes = [
        {"id": shape, "family": family, "open": round(aaa / plan.AAA_MAX, 2), "aaa": aaa, "eee": eee, "woo": woo}
        for shape, (family, aaa, eee, woo) in plan.MOUTHS.items()
    ]

    # --- reactions (neutral pose only), each with its own blink ------------
    # A raised brow or a smile moves the lids, so the neutral strip would not sit right on them.
    reactions = []
    for name in plan.REACTIONS:
        open_raw, closed_raw = raw(f"r_{name}"), raw(f"rb_{name}")
        alpha = to_output(feather(grow(eyes(open_raw, closed_raw, neutral_eyes)["changed"], BLINK_GROW), BLINK_FEATHER))
        strip, (x, yy, w, h) = cut(finish(closed_raw), alpha)
        blinks.append({"reaction": name, "yaw": 0, "pitch": 0, "file": put(strip, f"blink/{name}.webp"), "x": x, "y": yy, "w": w, "h": h})
        rel = put(finish(open_raw), f"reaction/{name}.webp")
        reactions.append({"id": name, "file": rel, "yaw": 0, "pitch": 0, "blink": {"strip": len(blinks) - 1, "dx": 0, "dy": 0}})

    # --- manifest ---------------------------------------------------------
    for entry in (*cells, *blinks, *reactions):
        entry["bytes"] = sizes[entry["file"]]
    coarse = sum(c["bytes"] for c in cells if c["tier"] == "coarse") + sum(b["bytes"] for b in blinks if "reaction" not in b)
    fine = sum(c["bytes"] for c in cells if c["tier"] == "fine")
    mouth_bytes = sum(sizes[f] for t in talk_cells for f in t["mouths"].values()) + sum(sizes[t["brow"]["file"]] for t in talk_cells)
    reaction_bytes = sum(r["bytes"] for r in reactions) + sum(b["bytes"] for b in blinks if "reaction" in b)
    manifest = {
        "version": SCHEMA_VERSION,
        "hash": "",
        "size": SIZE,
        "poster": "neutral.webp",
        "eyes": {"x": round((neutral_eyes["left"][0] + neutral_eyes["right"][0]) / 2 * scale), "y": round((neutral_eyes["left"][1] + neutral_eyes["right"][1]) / 2 * scale)},
        "grid": {
            "yaw": {"min": -plan.YAW_MAX, "max": plan.YAW_MAX, "step": plan.STEP, "coarseStep": plan.COARSE_STEP},
            "pitch": {"min": -plan.PITCH_MAX, "max": plan.PITCH_MAX, "step": plan.STEP, "coarseStep": plan.COARSE_STEP},
        },
        "cells": cells,
        "blinks": blinks,
        "talk": {"cells": talk_cells, "shapes": shapes},
        "reactions": reactions,
        "bytes": {
            "poster": sizes["neutral.webp"], "coarse": coarse, "fine": fine,
            "mouths": mouth_bytes, "reactions": reaction_bytes,
            "total": coarse + fine + mouth_bytes + reaction_bytes,
        },
    }
    digest = hashlib.sha256(json.dumps(manifest, sort_keys=True).encode())
    for rel in sorted(sizes):
        digest.update((out / rel).read_bytes())
    manifest["hash"] = digest.hexdigest()[:10]
    text = json.dumps(manifest, separators=(",", ":"))
    (out / "manifest.json").write_text(text + "\n")

    kb = lambda n: f"{n / 1024:.0f} KB"  # noqa: E731
    print(f"atlas {SIZE}px -> {out}  (hash {manifest['hash']})")
    print(f"  {len(cells)} gaze cells, {len(blinks)} blink strips, {len(shapes)} mouths x {len(talk_cells)} talk cells, {len(reactions)} reactions")
    print(f"  coarse tier {kb(coarse)} · fine tier +{kb(fine)} · mouths +{kb(mouth_bytes)} · reactions +{kb(reaction_bytes)} · total {kb(manifest['bytes']['total'])} · manifest {kb(len(text))}")
    fits.sort(reverse=True)
    worst = ", ".join(f"{plan.cell_name(*h)}<-{plan.cell_name(*t)} ({dx:+d},{dy:+d}) rms {rms:.1f}" for rms, h, t, dx, dy in fits[:4])
    print(f"  loosest borrowed blinks: {worst}")
    return manifest
