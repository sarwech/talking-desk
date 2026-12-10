#!/usr/bin/env python3
# /// script
# requires-python = "==3.10.*"
# dependencies = [
#   "fal==1.84.0",
#   "fal-client>=1.0.3,<2",
#   "numpy>=1.24,<3",
#   "pillow>=10.2,<13",
#   "opencv-python-headless>=4.8,<5",
# ]
# ///
"""
Turn ONE photo into the LAM avatar zip that the site's renderer loads.

    uv run scripts/avatar/generate.py --photo ~/Pictures/me.jpg \
        --out public/avatar/me.zip --white-balance

What it does:
  1. Locally: fixes EXIF rotation, finds the face, crops/pads to a square with the
     head centred, scales to >= 1024 px, and (with --white-balance) gently removes
     a colour cast. The prepared photo is saved in scripts/avatar/.work/ so you can
     look at it first (--dry-run stops here and costs nothing).
  2. Uploads it to fal storage, starts lam_app.py as a temporary private fal app
     on one GPU, waits for the zip, and shuts the app down again.
  3. Downloads the zip, checks its structure (one folder; offset.ply, skin.glb,
     animation.glb, vertex_order.json; 20,018 Gaussians; 51 morph targets; 12 clips),
     writes it to --out and prints time and cost.

Other modes:
  --validate ZIP [--compare REF.zip]   check any avatar zip (no fal, no cost)
  --app-id owner/lam-avatar            use an already deployed copy of lam_app.py

Needs Python 3.10 (fal pickles the app; the GPU image runs 3.10). `uv run` picks it
from the header above. FAL_KEY must be set; it is never printed.
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import re
import struct
import sys
import threading
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
WORK = HERE / ".work"

# fal list prices, USD per GPU-hour, https://fal.ai/pricing (checked 2026-11-07).
# A100 and L40 are not on the public page; we assume the H100 price for them, so
# estimates for those GPUs are an upper bound. Use --price-per-hour to override.
PRICE_PER_HOUR = {"H100": 4.50, "H200": 6.00, "RTX PRO 6000": 4.00, "B200": 7.99}
UNKNOWN_GPU_PRICE = 4.50
KEEP_ALIVE_S = 10  # lam_app.LamAvatar.keep_alive
# fal's CDN keeps uploads and outputs forever by default. The photo, the zip and LAM's
# crop are only needed until this script has downloaded them, so let fal delete them.
CDN_TTL_S = 86400
CDN_LIFECYCLE_HEADER = {"X-Fal-Object-Lifecycle-Preference": json.dumps({"expiration_duration_seconds": CDN_TTL_S})}

N_GAUSSIANS = 20018
N_MORPH_TARGETS = 51
REQUIRED = ("offset.ply", "skin.glb", "animation.glb", "vertex_order.json")
# Plausible size ranges (bytes); the OpenAvatarChat samples are ~1.36 MB / 3.6 MB / 2.2 MB / 0.2 MB.
SIZE_RANGES = {
    "offset.ply": (1_300_000, 1_450_000),
    "skin.glb": (2_000_000, 6_000_000),
    "animation.glb": (1_000_000, 4_000_000),
    "vertex_order.json": (100_000, 400_000),
}
ZIP_RANGE = (2_500_000, 8_000_000)


def log(msg: str) -> None:
    print(msg, flush=True)


def fmt_s(seconds: float) -> str:
    seconds = int(round(seconds))
    return f"{seconds // 60}:{seconds % 60:02d}"


# ---------------------------------------------------------------------------
# 1. Photo preparation
# ---------------------------------------------------------------------------
def _srgb_to_linear(x):
    import numpy as np

    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def _linear_to_srgb(x):
    import numpy as np

    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(np.clip(x, 0, None), 1 / 2.4) - 0.055)


def gray_world(img, strength: float):
    """Gentle, robust gray-world white balance in linear light.

    Only weakly coloured, well-exposed pixels are averaged (a saturated sunset sky or
    an orange wall would otherwise dominate). Red and blue are moved toward green
    (a warm/cool cast lies mostly on that axis), the gains are raised to `strength`
    (0 = off, 1 = full correction), brightness is kept, and gains stay in [0.75, 1.35].
    Returns (balanced image, gains).
    """
    import numpy as np

    lin = _srgb_to_linear(img.astype(np.float64) / 255.0)
    mx, mn = lin.max(axis=2), lin.min(axis=2)
    sat = (mx - mn) / np.maximum(mx, 1e-6)
    valid = (mx < 0.95) & (mx > 0.02) & (sat < 0.6)
    pixels = lin[valid] if valid.sum() > 2000 else lin.reshape(-1, 3)
    means = np.maximum(pixels.mean(axis=0), 1e-6)
    gains = np.array([means[1] / means[0], 1.0, means[1] / means[2]]) ** strength
    luma = np.array([0.2126, 0.7152, 0.0722])
    gains *= (means @ luma) / ((means * gains) @ luma)  # keep overall brightness
    gains = np.clip(gains, 0.75, 1.35)
    out = _linear_to_srgb(np.clip(lin * gains, 0, 1))
    return (np.clip(out, 0, 1) * 255 + 0.5).astype(np.uint8), gains


def detect_face(rgb):
    """Largest frontal face as (x, y, w, h) in pixels, or None. OpenCV Haar cascade."""
    try:
        import cv2
    except ImportError:
        log("  ! opencv not installed: cannot find the face, falling back to a centre crop")
        return None
    h, w = rgb.shape[:2]
    scale = min(1.0, 1600 / max(h, w))
    small = cv2.resize(rgb, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA) if scale < 1 else rgb
    gray = cv2.equalizeHist(cv2.cvtColor(small, cv2.COLOR_RGB2GRAY))
    cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    min_side = max(40, int(min(gray.shape) / 12))
    faces = cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=6, minSize=(min_side, min_side))
    if len(faces) == 0:
        return None
    x, y, fw, fh = max(faces, key=lambda f: f[2] * f[3])
    if len(faces) > 1:
        log(f"  ! {len(faces)} faces found; using the largest. LAM wants exactly one person.")
    return tuple(int(round(v / scale)) for v in (x, y, fw, fh))


def prepare_photo(src: Path, white_balance: bool, wb_strength: float, out_path: Path) -> dict:
    """Crop/pad so the head is centred with margin, scale to >= 1024 px, optional WB."""
    import numpy as np
    from PIL import Image, ImageOps

    info: dict = {}
    with Image.open(src) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        rgb = np.asarray(im)
    h, w = rgb.shape[:2]
    info["original_size"] = (w, h)

    face = detect_face(rgb)
    if face is None:
        log("  ! no face found locally; using a centre square (LAM will still look for the head)")
        side = min(w, h)
        cx, cy = w / 2, h / 2
        info["face"] = None
    else:
        fx, fy, fw, fh = face
        info["face"] = face
        s = max(fw, fh)
        # Haar boxes cover brows-to-chin. LAM's own crop is 1.65x the detected *head* box
        # (~2.5x this face box), so 3x leaves margin on every side for hair and shoulders.
        side = int(round(3.0 * s))
        cx, cy = fx + fw / 2, fy + fh * 0.45
        log(f"  face found: {fw}x{fh} px at ({fx},{fy}) in a {w}x{h} photo")
        head_px = 1.5 * s
        if head_px < 600:
            log(
                f"  ! the head is only ~{head_px:.0f} px tall here. LAM upsamples its crop to 1024 px, so "
                "detail will be soft. A closer or higher-resolution photo (head >= ~600 px) is better."
            )
    left = int(round(cx - side / 2))
    top = int(round(cy - 0.45 * side))  # a little more room below the face for neck/shoulders
    pad = (max(0, -top), max(0, top + side - h), max(0, -left), max(0, left + side - w))
    if any(pad):
        # Fill with the photo's median border colour (LAM's own crop would pad with black);
        # its matting step removes the background afterwards anyway.
        border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
        fill = np.median(border, axis=0).astype(np.uint8)
        padded = np.empty((h + pad[0] + pad[1], w + pad[2] + pad[3], 3), dtype=np.uint8)
        padded[:] = fill
        padded[pad[0] : pad[0] + h, pad[2] : pad[2] + w] = rgb
        rgb = padded
        top += pad[0]
        left += pad[2]
        log(f"  padded the photo (top,bottom,left,right = {pad}) so the head is not at an edge")
    crop = rgb[top : top + side, left : left + side]
    info["crop_side"] = side

    if white_balance:
        crop, gains = gray_world(crop, wb_strength)
        info["wb_gains_rgb"] = [round(float(g), 3) for g in gains]
        log(f"  white balance (strength {wb_strength}): RGB gains {info['wb_gains_rgb']}")

    img = Image.fromarray(crop)
    target = min(max(side, 1024), 2048)
    if target != side:
        img = img.resize((target, target), Image.LANCZOS)
        log(f"  resized crop {side}px -> {target}px")
    info["upload_size"] = img.size
    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, quality=95, subsampling=0)
    return info


# ---------------------------------------------------------------------------
# 2. Zip validation (no fal needed)
# ---------------------------------------------------------------------------
def _glb_json(data: bytes) -> dict:
    magic, _v, _len = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF":
        raise ValueError("not a GLB")
    clen, ctype = struct.unpack_from("<I4s", data, 12)
    if ctype != b"JSON":
        raise ValueError("first GLB chunk is not JSON")
    return json.loads(data[20 : 20 + clen])


def inspect_zip(path: Path) -> dict:
    r: dict = {"path": str(path), "zip_bytes": path.stat().st_size, "errors": [], "warnings": []}
    with zipfile.ZipFile(path) as z:
        infos = z.infolist()
        dirs = [i.filename for i in infos if i.is_dir()]
        r["dirs"] = dirs
        if any(i.filename.startswith("__MACOSX") for i in infos):
            r["errors"].append("contains __MACOSX entries (re-zipped on a Mac?)")
        if len(dirs) != 1:
            r["errors"].append(f"needs exactly ONE directory entry (renderer uses the last one); found {dirs}")
            if not dirs:
                return r
        folder = dirs[-1]
        r["folder"] = folder.rstrip("/")
        files = {i.filename[len(folder):]: i.file_size for i in infos if not i.is_dir() and i.filename.startswith(folder)}
        r["files"] = files
        stray = [i.filename for i in infos if not i.is_dir() and not i.filename.startswith(folder)]
        if stray:
            r["errors"].append(f"files outside {folder}: {stray}")
        for name in REQUIRED:
            if name not in files:
                r["errors"].append(f"missing {folder}{name}")
            else:
                lo, hi = SIZE_RANGES[name]
                if not lo <= files[name] <= hi:
                    r["warnings"].append(f"{name} is {files[name]:,} B, outside the usual {lo:,}-{hi:,}")
        extra = sorted(set(files) - set(REQUIRED))
        if extra:
            r["warnings"].append(f"extra files, ignored by the renderer: {extra}")
        if not ZIP_RANGE[0] <= r["zip_bytes"] <= ZIP_RANGE[1]:
            r["warnings"].append(f"zip is {r['zip_bytes']:,} B, outside the usual {ZIP_RANGE[0]:,}-{ZIP_RANGE[1]:,}")
        if any(n not in files for n in REQUIRED):
            return r

        ply = z.read(folder + "offset.ply")
        header = ply[: ply.find(b"end_header") + 10].decode("ascii", "replace").splitlines()
        r["ply_format"] = next((l for l in header if l.startswith("format")), "?")
        r["ply_vertices"] = next((int(l.split()[-1]) for l in header if l.startswith("element vertex")), -1)
        r["ply_properties"] = [l.split()[-1] for l in header if l.startswith("property")]
        if r["ply_vertices"] != N_GAUSSIANS:
            r["errors"].append(f"offset.ply has {r['ply_vertices']} Gaussians, expected {N_GAUSSIANS}")
        if "binary_little_endian" not in r["ply_format"]:
            r["errors"].append(f"offset.ply format is {r['ply_format']}")

        skin = _glb_json(z.read(folder + "skin.glb"))
        mesh = (skin.get("meshes") or [{}])[0]
        prim = (mesh.get("primitives") or [{}])[0]
        r["skin_vertices"] = skin["accessors"][prim["attributes"]["POSITION"]]["count"] if prim else -1
        r["skin_morph_targets"] = len(prim.get("targets", []))
        r["skin_target_names"] = (mesh.get("extras") or {}).get("targetNames", [])
        joints = skin["skins"][0]["joints"] if skin.get("skins") else []
        r["skin_joints"] = len(joints)
        r["skin_root_joint"] = skin["nodes"][joints[0]].get("name") if joints else None
        if r["skin_vertices"] != N_GAUSSIANS:
            r["errors"].append(f"skin.glb has {r['skin_vertices']} vertices, expected {N_GAUSSIANS}")
        if r["skin_morph_targets"] != N_MORPH_TARGETS:
            r["errors"].append(f"skin.glb has {r['skin_morph_targets']} morph targets, expected {N_MORPH_TARGETS}")
        if not joints:
            r["errors"].append("skin.glb has no skeleton")

        anim = _glb_json(z.read(folder + "animation.glb"))
        r["animation_clips"] = [a.get("name") for a in anim.get("animations", [])]
        if not r["animation_clips"]:
            r["errors"].append("animation.glb has no clips")

        order = json.loads(z.read(folder + "vertex_order.json"))
        r["vertex_order_len"] = len(order)
        if sorted(order) != list(range(N_GAUSSIANS)):
            r["errors"].append("vertex_order.json is not a permutation of 0..20017")
    return r


def print_report(r: dict, ref: dict | None = None) -> None:
    def row(label, a, b=None):
        if ref is None:
            log(f"  {label:<22} {a}")
        else:
            same = "" if a == b else "   <- differs"
            log(f"  {label:<22} {str(a):<34} {str(b)}{same}")

    if ref is not None:
        log(f"  {'':<22} {Path(r['path']).name:<34} {Path(ref['path']).name}")
    get = lambda d, k: (d or {}).get(k)
    row("zip bytes", f"{r['zip_bytes']:,}", f"{ref['zip_bytes']:,}" if ref else None)
    row("folder", r.get("folder"), get(ref, "folder"))
    row("directory entries", len(r.get("dirs", [])), len(ref.get("dirs", [])) if ref else None)
    for name in REQUIRED:
        a = (r.get("files") or {}).get(name)
        b = (get(ref, "files") or {}).get(name)
        row(name, f"{a:,} B" if a else "MISSING", (f"{b:,} B" if b else "MISSING") if ref else None)
    row("ply format", r.get("ply_format"), get(ref, "ply_format"))
    row("Gaussians", r.get("ply_vertices"), get(ref, "ply_vertices"))
    row("ply properties", len(r.get("ply_properties", [])), len(ref.get("ply_properties", [])) if ref else None)
    row("skin vertices", r.get("skin_vertices"), get(ref, "skin_vertices"))
    row("morph targets", r.get("skin_morph_targets"), get(ref, "skin_morph_targets"))
    names, ref_names = r.get("skin_target_names", []), (ref or {}).get("skin_target_names", [])
    if ref is None:
        row("morph target names", f"{len(names)} (e.g. {', '.join(names[:3])})")
    else:
        same = set(names) == set(ref_names)
        row("morph target names", "same set" if same else f"{len(set(names) ^ set(ref_names))} differ",
            "same set" if same else f"{len(ref_names)} names")
    row("skeleton joints", r.get("skin_joints"), get(ref, "skin_joints"))
    row("root joint", r.get("skin_root_joint"), get(ref, "skin_root_joint"))
    row("animation clips", len(r.get("animation_clips", [])), len(ref.get("animation_clips", [])) if ref else None)
    clips = r.get("animation_clips", [])
    if ref is None:
        row("clip names", ", ".join(clips))
    else:
        same = clips == ref.get("animation_clips")
        row("clip names (in order)", "same" if same else ", ".join(clips), "same" if same else ", ".join(ref.get("animation_clips", [])))
    row("vertex_order entries", r.get("vertex_order_len"), get(ref, "vertex_order_len"))
    for w in r["warnings"]:
        log(f"  warning: {w}")
    for e in r["errors"]:
        log(f"  ERROR: {e}")
    log("  RESULT: " + ("OK" if not r["errors"] else "INVALID"))


# ---------------------------------------------------------------------------
# 3. fal
# ---------------------------------------------------------------------------
def price_for(gpu: str | None, override: float | None) -> tuple[float, bool]:
    if override:
        return override, True
    for key, price in PRICE_PER_HOUR.items():
        if gpu and key.lower() in gpu.lower():
            return price, True
    return UNKNOWN_GPU_PRICE, False


def _drain_logs(q: "queue.Queue", stop: threading.Event) -> None:
    while not stop.is_set():
        try:
            entry = q.get(timeout=0.2)
        except queue.Empty:
            continue
        msg = getattr(entry, "message", entry)
        log(f"  [fal] {str(msg).rstrip()}")


def run_ephemeral(image_url: str, name: str, args, marks: dict) -> dict:
    """Start lam_app.LamAvatar as a temporary private app, run one request, stop it.

    Same mechanics as `fal run lam_app.py::LamAvatar --auth private` (the app is
    deleted when this process lets go of it), but driven from Python so a failed
    image build or setup is noticed straight away.
    """
    from concurrent.futures import Future

    from fal.api.api import SpawnInfo, SpawnResultHandler
    from fal.app import wrap_app

    sys.path.insert(0, str(HERE))
    import lam_app  # noqa: E402  (pickled by value and shipped to fal)

    if args.machine_type:
        lam_app.LamAvatar.machine_type = args.machine_type
    log(f"  starting a temporary private fal app on {lam_app.LamAvatar.machine_type}")
    log("  (the first run builds the container image, ~20-40 min; building is not billed)")
    fn = wrap_app(lam_app.LamAvatar)
    info = SpawnInfo()
    future: Future = Future()

    def serve() -> None:  # blocks while the temporary app is alive, like `fal run`
        try:
            future.set_result(fn.host.run(
                fn.func, fn.options, (), {},
                application_name=fn.app_name, application_auth_mode=fn.app_auth,
                result_handler=SpawnResultHandler(info), entrypoint=fn.run_entrypoint,
            ))
        except BaseException as exc:  # noqa: BLE001 - reported by the caller
            future.set_exception(exc)

    threading.Thread(target=serve, daemon=True).start()
    stop = threading.Event()
    printer = threading.Thread(target=_drain_logs, args=(info.logs, stop), daemon=True)
    printer.start()
    try:
        deadline = time.time() + args.build_timeout * 60
        while not info._url_ready.wait(5):
            if future.done():
                raise RuntimeError(f"fal app failed before it was ready: {future.exception()!r}")
            if time.time() > deadline:
                raise TimeoutError(f"no app URL after {args.build_timeout} min (image build or GPU queue)")
        marks["url_ready"] = time.time()
        app_path = urlparse(info._url).path.strip("/")
        if app_path.count("/") < 1:
            raise RuntimeError(f"unexpected app URL from fal: {info._url}")
        log(f"  app registered as {app_path}; the request waits in fal's queue until setup() is done")
        return call_queue(app_path, {"image_url": image_url, "name": name}, args, marks, future)
    finally:
        stop.set()
        if info.stream is not None:
            try:
                info.stream.cancel()  # ends the temporary app (what fal's AppClient does too)
            except Exception:
                pass
        marks["stopped"] = time.time()


def call_queue(app_id: str, payload: dict, args, marks: dict, app_future=None) -> dict:
    import fal_client

    # The header makes the app's outputs (zip, crop) expire on fal's CDN after CDN_TTL_S.
    handle = fal_client.submit(app_id, arguments=payload, headers=CDN_LIFECYCLE_HEADER)
    marks["submitted"] = time.time()
    seen = 0
    try:
        for status in handle.iter_events(with_logs=True, interval=2):
            if isinstance(status, fal_client.InProgress) and "in_progress" not in marks:
                marks["in_progress"] = time.time()
                log(f"  runner picked up the job after {fmt_s(marks['in_progress'] - marks['submitted'])}")
            logs = getattr(status, "logs", None) or []
            for entry in logs[seen:]:
                log(f"  [job] {entry.get('message', entry) if isinstance(entry, dict) else entry}")
            seen = max(seen, len(logs))
            if app_future is not None and app_future.done():
                raise RuntimeError(f"fal app stopped: {app_future.exception()!r}")
            elapsed = time.time() - marks.get("url_ready", marks["submitted"])
            if elapsed / 3600 * (args.price_per_hour or UNKNOWN_GPU_PRICE) > args.max_cost:
                raise RuntimeError(f"stopping: estimated spend passed the --max-cost ${args.max_cost:.2f} guard")
            if time.time() - marks["submitted"] > (args.setup_timeout + args.request_timeout) * 60:
                raise TimeoutError("job did not finish within --setup-timeout + --request-timeout")
        result = handle.get()
    except BaseException:
        try:
            handle.cancel()
        except Exception:
            pass
        raise
    marks["finished"] = time.time()
    return result


def actual_cost(since: datetime) -> str | None:
    """Ask fal's usage API (needs a key with billing:usage:read). Usage can lag."""
    import httpx

    try:
        r = httpx.get(
            "https://api.fal.ai/v1/serverless/usage",
            params={"start": since.isoformat(), "expand": "summary", "search": "lam-avatar"},
            headers={"Authorization": f"Key {os.environ['FAL_KEY']}"},
            timeout=20,
        )
    except Exception as exc:
        return f"usage API unreachable ({exc.__class__.__name__})"
    if r.status_code in (401, 403):
        return "this key cannot read billing usage; see fal.ai/dashboard/billing"
    if not r.is_success:
        return f"usage API returned HTTP {r.status_code}"
    rows = [row for b in r.json().get("time_series", r.json().get("summary", [])) for row in b.get("results", [b])]
    total = sum(float(row.get("cost_total", row.get("cost_subtotal", 0)) or 0) for row in rows)
    secs = sum(float(row.get("quantity", 0) or 0) for row in rows)
    if not rows:
        return "no usage rows yet (billing can lag a few minutes; check fal.ai/dashboard/billing)"
    return f"${total:.2f} for {secs:.0f} machine-seconds (fal usage API, apps matching 'lam-avatar' since start)"


# ---------------------------------------------------------------------------
def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--photo", type=Path, help="input photo (JPEG/PNG)")
    p.add_argument("--out", type=Path, help="where to write the zip, e.g. public/avatar/me.zip")
    p.add_argument("--name", help="folder name inside the zip (default: --out file name)")
    p.add_argument("--white-balance", action="store_true", help="gently neutralise a colour cast (e.g. sunset)")
    p.add_argument("--wb-strength", type=float, default=0.6, help="0..1, how much of the cast to remove (default 0.6)")
    p.add_argument("--dry-run", action="store_true", help="only prepare the photo; no upload, no cost")
    p.add_argument("--machine-type", nargs="+", help="fal GPU types to try in order (default: A100, L40, H100)")
    p.add_argument("--app-id", help="call a deployed app (owner/name) instead of starting a temporary one")
    p.add_argument("--max-cost", type=float, default=2.0, help="abort if the estimated spend passes this (USD)")
    p.add_argument("--price-per-hour", type=float, help="GPU price for the cost estimate (USD/h)")
    p.add_argument("--build-timeout", type=float, default=75, help="minutes to wait for image build/scheduling")
    p.add_argument("--setup-timeout", type=float, default=35, help="minutes to allow for GPU scheduling + setup()")
    p.add_argument("--request-timeout", type=float, default=20, help="minutes to wait for the job itself")
    p.add_argument("--validate", type=Path, help="only check this zip and exit")
    p.add_argument("--compare", type=Path, help="reference zip to compare against (e.g. public/avatar-dev/barbara.zip)")
    args = p.parse_args()

    if args.validate:
        r = inspect_zip(args.validate)
        ref = inspect_zip(args.compare) if args.compare else None
        print_report(r, ref)
        return 0 if not r["errors"] else 1

    if not args.photo or not args.out:
        p.error("--photo and --out are required (or use --validate)")
    if args.out.suffix != ".zip":
        p.error("--out must end in .zip (the renderer matches /<name>.zip in the URL)")
    name = args.name or args.out.stem
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):  # same rule as lam_app.AvatarInput.name
        p.error("--name may only contain letters, digits, '-' and '_'")

    t0 = time.time()
    started = datetime.now(timezone.utc)
    prepared = WORK / f"{name}-input.jpg"
    log(f"1/3 Preparing {args.photo}")
    info = prepare_photo(args.photo, args.white_balance, args.wb_strength, prepared)
    log(f"  prepared photo: {prepared} ({info['upload_size'][0]}x{info['upload_size'][1]})")
    if args.dry_run:
        log("Dry run: look at the prepared photo, then run again without --dry-run.")
        return 0

    if "FAL_KEY" not in os.environ:
        log("FAL_KEY is not set (create a key at fal.ai/dashboard/keys with the SERVERLESS preset).")
        return 2
    if not args.app_id and sys.version_info[:2] != (3, 10):
        log("Python 3.10 is required to start the fal app (it is pickled for a Python 3.10 image).\n"
            "Run with:  uv run scripts/avatar/generate.py ...   (uv reads the Python version from the file header)")
        return 2

    import fal_client
    import httpx

    log("2/3 Uploading and running LAM on fal")
    image_url = fal_client.upload_file(str(prepared), lifecycle=fal_client.StorageSettings(expires_in=CDN_TTL_S))
    marks: dict = {"start": t0}
    try:
        if args.app_id:
            result = call_queue(args.app_id, {"image_url": image_url, "name": name}, args, marks)
        else:
            result = run_ephemeral(image_url, name, args, marks)
    except KeyboardInterrupt:
        log("Interrupted; the job was cancelled and the temporary app stopped.")
        return 130
    except Exception as exc:  # noqa: BLE001 - one clear line instead of a traceback
        log(f"FAILED: {exc.__class__.__name__}: {exc}")
        log("The temporary app was stopped. See the [fal]/[job] lines above for details.")
        return 1

    log("3/3 Downloading and checking the zip")
    tmp_zip = WORK / f"{name}.download.zip"
    try:
        with httpx.stream("GET", result["zip_url"], timeout=120, follow_redirects=True) as resp:
            resp.raise_for_status()
            with open(tmp_zip, "wb") as f:
                for chunk in resp.iter_bytes():
                    f.write(chunk)
    except Exception as exc:  # noqa: BLE001 - the GPU work is done; don't lose the result
        log(f"FAILED to download the zip ({exc.__class__.__name__}: {exc}).")
        log(f"It stays on fal's CDN for {CDN_TTL_S // 3600} h: {result['zip_url']}")
        return 1
    if result.get("preview_url"):
        try:
            prev = httpx.get(result["preview_url"], timeout=60, follow_redirects=True)
            (WORK / f"{name}-lam-crop.png").write_bytes(prev.content)
            log(f"  LAM's matted crop: {WORK / f'{name}-lam-crop.png'}")
        except Exception:
            pass
    report = inspect_zip(tmp_zip)
    ref = inspect_zip(args.compare) if args.compare else None
    print_report(report, ref)
    if report["errors"]:
        log(f"Zip kept at {tmp_zip} for inspection; NOT copied to {args.out}.")
        return 1
    args.out.parent.mkdir(parents=True, exist_ok=True)
    os.replace(tmp_zip, args.out)

    # ---- time and cost ----------------------------------------------------
    gpu = result.get("gpu")
    price, known = price_for(gpu, args.price_per_hour)
    t = result.get("timings", {})
    billed_s = (result.get("setup_seconds", 0) if result.get("cold_start") else 0) + t.get("total", 0) + KEEP_ALIVE_S
    est = billed_s / 3600 * price
    log("")
    log(f"Avatar written: {args.out} ({args.out.stat().st_size / 1e6:.1f} MB, folder '{report['folder']}')")
    log(f"GPU: {gpu}; cold start: {'yes' if result.get('cold_start') else 'no'} (setup {result.get('setup_seconds')} s)")
    log("Job stages (s): " + ", ".join(f"{k} {v}" for k, v in t.items()))
    parts = []
    if "url_ready" in marks:
        parts.append(f"image build/registration {fmt_s(marks['url_ready'] - t0)}")
    if "in_progress" in marks:
        parts.append(f"waiting for GPU + setup {fmt_s(marks['in_progress'] - marks['submitted'])}")
        parts.append(f"job {fmt_s(marks['finished'] - marks['in_progress'])}")
    log("Wall time: " + ", ".join(parts + [f"total {fmt_s(time.time() - t0)}"]))
    log(f"Estimated GPU cost: ${est:.2f} ({billed_s:.0f} billed s x ${price:.2f}/h"
        f"{'' if known else ', price not published for this GPU: H100 price used, so this is an upper bound'})")
    log(f"fal usage API: {actual_cost(started)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
