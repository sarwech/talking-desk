"""Check the shipped atlas the way the browser will use it: a preview video and contact sheets.

Reads only public/face/ (manifest.json + the WebP files), and composites exactly as
a 2D canvas would: nearest gaze cell, blink strip drawn over it, mouth patches
crossfaded on top.

  python scripts/face/preview.py [public/face] [out-dir]
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

FPS = 30
DISPLAY = 704  # 352 CSS px at 2x, the size of the face on the page
PAGE = (250, 245, 239)  # --bg, light theme
INK = (43, 33, 28)
# What each viseme asks of the mouth: family and jaw opening (the LivePortrait `aaa` scale, 0-85).
VISEMES = {
    "sil": ("closed", 0), "PP": ("closed", 0),
    "FF": ("spread", 15), "TH": ("spread", 20), "SS": ("spread", 15), "I": ("spread", 25), "E": ("spread", 40),
    "DD": ("plain", 25), "kk": ("plain", 30), "nn": ("plain", 20), "aa": ("plain", 70),
    "CH": ("round", 20), "RR": ("round", 20), "U": ("round", 25), "O": ("round", 45),
}
# "Hi, nice to meet you. I build small products and grow them."  (viseme, ms)
SPEECH = [
    ("sil", 200), ("kk", 60), ("aa", 130), ("I", 90), ("aa", 110), ("I", 70), ("PP", 80), ("SS", 80), ("aa", 120),
    ("RR", 70), ("U", 60), ("E", 90), ("CH", 100), ("sil", 260), ("nn", 70), ("aa", 120), ("I", 80), ("SS", 80),
    ("DD", 60), ("U", 90), ("PP", 80), ("I", 110), ("DD", 60), ("I", 60), ("U", 150), ("sil", 320), ("aa", 100),
    ("I", 70), ("PP", 70), ("I", 80), ("DD", 70), ("E", 90), ("I", 70), ("aa", 100), ("I", 80), ("PP", 70),
    ("RR", 60), ("O", 110), ("DD", 60), ("aa", 90), ("kk", 60), ("SS", 90), ("E", 70), ("nn", 60), ("DD", 60),
    ("kk", 60), ("RR", 70), ("O", 150), ("TH", 70), ("E", 90), ("PP", 120), ("sil", 400),
]


def smoothstep(x: float) -> float:
    x = min(1.0, max(0.0, x))
    return x * x * (3 - 2 * x)


class Atlas:
    def __init__(self, root: Path):
        self.root = root
        self.m = json.loads((root / "manifest.json").read_text())
        self.size = self.m["size"]
        self._cache: dict[str, np.ndarray] = {}
        self.by_gaze = {(c["yaw"], c["pitch"]): i for i, c in enumerate(self.m["cells"])}
        self.shapes = {s["id"]: s for s in self.m["talk"]["shapes"]}

    def image(self, rel: str) -> np.ndarray:
        if rel not in self._cache:
            im = Image.open(self.root / rel)
            self._cache[rel] = np.asarray(im.convert("RGBA" if im.mode == "RGBA" else "RGB"), dtype=np.float32)
        return self._cache[rel]

    def nearest(self, yaw: float, pitch: float, tier: str = "fine") -> int:
        g = self.m["grid"]
        step = g["yaw"]["coarseStep" if tier == "coarse" else "step"]
        snap = lambda v, axis: int(min(axis["max"], max(axis["min"], round(v / step) * step)))  # noqa: E731
        return self.by_gaze[(snap(yaw, g["yaw"]), snap(pitch, g["pitch"]))]

    def levels(self, family: str) -> list[dict]:
        return sorted((s for s in self.shapes.values() if s["family"] == family), key=lambda s: s["aaa"])


def over(canvas: np.ndarray, patch: np.ndarray, x: int, y: int, alpha: float) -> None:
    """ctx.globalAlpha = alpha; ctx.drawImage(patch, x, y) for an RGBA patch."""
    if alpha <= 0:
        return
    h, w = patch.shape[:2]
    x0, y0, x1, y1 = max(x, 0), max(y, 0), min(x + w, canvas.shape[1]), min(y + h, canvas.shape[0])
    part = patch[y0 - y : y1 - y, x0 - x : x1 - x]
    a = part[..., 3:4] / 255 * alpha
    canvas[y0:y1, x0:x1] = part[..., :3] * a + canvas[y0:y1, x0:x1] * (1 - a)


class Player:
    """The runtime's drawing rules, minus the motion model that feeds it."""

    def __init__(self, atlas: Atlas, tier: str = "fine"):
        self.atlas, self.tier = atlas, tier
        self.cell = atlas.by_gaze[(0, 0)]

    def look(self, yaw: float, pitch: float, talking: bool = False) -> None:
        a = self.atlas
        if talking:
            talk = min(a.m["talk"]["cells"], key=lambda t: (abs(t["yaw"] - yaw), abs(t["pitch"])))
            self.cell = talk["cell"]
            return
        cur = a.m["cells"][self.cell]
        step = a.m["grid"]["yaw"]["coarseStep" if self.tier == "coarse" else "step"]
        # Hysteresis: hold the frame until the gaze is clearly nearer another one, so it never flickers between two.
        if abs(yaw - cur["yaw"]) > 0.6 * step or abs(pitch - cur["pitch"]) > 0.6 * step:
            self.cell = a.nearest(yaw, pitch, self.tier)

    def draw(self, blink: float = 0.0, mouth: list[tuple[str, float]] | None = None, reaction: tuple[str, float] | None = None) -> np.ndarray:
        """mouth: [(shape id, weight)], weights summing to at most 1 (the rest is the closed mouth)."""
        a = self.atlas
        cell = a.m["cells"][self.cell]
        canvas = a.image(cell["file"]).copy()
        lids = cell["blink"]
        if reaction and reaction[1] > 0:
            r = next(r for r in a.m["reactions"] if r["id"] == reaction[0])
            canvas += (a.image(r["file"]) - canvas) * reaction[1]
            if reaction[1] > 0.5:
                lids = r["blink"]
        if mouth:
            talk = next(t for t in a.m["talk"]["cells"] if t["cell"] == self.cell)
            rest = 1.0
            # Source-over in sequence: each patch's alpha is its weight over what is still to come.
            for shape, weight in reversed(mouth):
                rest -= weight
                share = weight / (rest + weight) if rest + weight > 1e-6 else 0
                over(canvas, a.image(talk["mouths"][shape]), talk["x"], talk["y"], share)
        if blink > 0:
            strip = a.m["blinks"][lids["strip"]]
            over(canvas, a.image(strip["file"]), strip["x"] + lids["dx"], strip["y"] + lids["dy"], smoothstep(blink))
        return canvas


class Mouth:
    """Viseme targets -> patch weights: openness eases, and a change of family crossfades."""

    def __init__(self, atlas: Atlas):
        self.atlas = atlas
        self.family, self.open = "plain", 0.0
        self.prev_family, self.fade = "plain", 1.0

    def step(self, viseme: str, dt_ms: float) -> list[tuple[str, float]]:
        family, aaa = VISEMES[viseme]
        target = aaa / 85
        if family != "closed" and family != self.family:
            self.prev_family, self.family, self.fade = self.family, family, 0.0
        self.fade = min(1.0, self.fade + dt_ms / 60)
        rate = dt_ms / 70  # full open <-> closed in ~70 ms
        self.open += max(-rate, min(rate, target - self.open))
        mix = self._mix(self.family, self.fade)
        if self.fade < 1:
            mix += self._mix(self.prev_family, 1 - self.fade)
        return mix

    def _mix(self, family: str, weight: float) -> list[tuple[str, float]]:
        """The two neighbouring openness levels around the current opening (the closed mouth is level 0)."""
        levels = [{"id": None, "open": 0.0}, *self.atlas.levels(family)]
        o = min(self.open, levels[-1]["open"])
        hi = next(i for i, lv in enumerate(levels) if lv["open"] >= o)
        lo = max(hi - 1, 0)
        t = 1.0 if hi == lo else (o - levels[lo]["open"]) / (levels[hi]["open"] - levels[lo]["open"])
        out = [(levels[lo]["id"], (1 - t) * weight), (levels[hi]["id"], t * weight)]
        return [(s, w) for s, w in out if s and w > 1e-3]


# --- presentation ----------------------------------------------------------

@lru_cache
def font(size: int) -> ImageFont.ImageFont:
    return ImageFont.load_default(size=size)


@lru_cache
def round_mask(size: int) -> Image.Image:
    big = Image.new("L", (size * 2, size * 2), 0)
    ImageDraw.Draw(big).ellipse((0, 0, size * 2 - 1, size * 2 - 1), fill=255)
    return big.resize((size, size), Image.LANCZOS)


def circle(frame: np.ndarray, size: int) -> Image.Image:
    """The frame as the page shows it: scaled by the browser, inside the round mask."""
    im = Image.fromarray(frame.round().clip(0, 255).astype(np.uint8)).resize((size, size), Image.BILINEAR)
    page = Image.new("RGB", (size, size), PAGE)
    page.paste(im, (0, 0), round_mask(size))
    return page


def blink_curve(ms_since_start: float, length: float = 150) -> float:
    """0..1 eyelid closure for a blink that started `ms_since_start` ago."""
    x = ms_since_start / length
    return 0.0 if x <= 0 or x >= 1 else math.sin(math.pi * x) ** 0.8


def video(atlas: Atlas, out: Path) -> None:
    bar = 56
    frames: list[Image.Image] = []

    def emit(frame: np.ndarray, caption: str) -> None:
        page = Image.new("RGB", (DISPLAY, DISPLAY + bar), PAGE)
        page.paste(circle(frame, DISPLAY), (0, 0))
        ImageDraw.Draw(page).text((DISPLAY // 2, DISPLAY + bar // 2), caption, fill=INK, font=font(20), anchor="mm")
        frames.append(page)

    dt = 1000 / FPS

    # 1. Pointer follow: a slow figure of eight to the edges of the range, fine tier, with blinks on the way.
    for tier, seconds, caption in (("fine", 7, "following the pointer (all 117 poses)"), ("coarse", 5, "same sweep on a phone (35 poses)")):
        player = Player(atlas, tier)
        blinks_at = [1400, 3300, 5200, 6100]
        for i in range(int(seconds * FPS)):
            t = i * dt
            yaw = 27 * math.sin(2 * math.pi * t / 3500)
            pitch = 18 * math.sin(2 * math.pi * t / 2300 + 0.6)
            player.look(max(-24, min(24, yaw)), max(-16, min(16, pitch)))
            blink = max(blink_curve(t - b) for b in blinks_at)
            emit(player.draw(blink=blink), caption)

    # 2. Idle: glances that settle, with blinks landing on in-between poses (borrowed strips).
    player = Player(atlas)
    glances = [(0, 0), (12, 4), (4, -4), (-12, 4), (-20, -12), (0, 0), (20, 12), (4, 12), (-4, -4), (0, 0)]
    gy = gp = 0.0
    for k, (ty, tp) in enumerate(glances):
        for i in range(int(1.1 * FPS)):
            gy += (ty - gy) * 0.35
            gp += (tp - gp) * 0.35
            player.look(gy, gp)
            blink = blink_curve(i * dt - 500) if k % 2 else 0.0
            emit(player.draw(blink=blink), "idle glances and blinks")

    # 3. Talking: mouth patches over the three talk poses, blinking as it goes.
    mouth = Mouth(atlas)
    track = [v for v, ms in SPEECH for _ in range(max(1, round(ms / dt)))]
    for i, viseme in enumerate(track):
        t = i * dt
        player.look(8 * math.sin(2 * math.pi * t / 4200), 0, talking=True)
        blink = max(blink_curve(t - b) for b in (900, 3100, 3350, 5200))
        emit(player.draw(blink=blink, mouth=mouth.step(viseme, dt)), "talking (mouth patches from viseme timing)")

    # 4. Reactions at the neutral pose.
    player = Player(atlas)
    for name in ("smile", "brow"):
        for i in range(int(1.8 * FPS)):
            t = i / FPS
            amount = smoothstep(t / 0.25) * (1 - smoothstep((t - 1.2) / 0.3))
            emit(player.draw(blink=blink_curve(i * dt - 700), reaction=(name, amount)), f"reaction: {name}")

    out.parent.mkdir(parents=True, exist_ok=True)
    w, h = frames[0].size
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", str(FPS), "-i", "-",
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-movflags", "+faststart", str(out)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    for frame in frames:
        proc.stdin.write(frame.tobytes())
    proc.stdin.close()
    if proc.wait() != 0:
        raise SystemExit("ffmpeg failed")
    print(f"  {out}  ({len(frames) / FPS:.1f} s)")


def sheet(tiles: list[tuple[str, Image.Image]], cols: int, out: Path, title: str = "") -> None:
    w, h = tiles[0][1].size
    label, head = 18, (30 if title else 0)
    rows = math.ceil(len(tiles) / cols)
    page = Image.new("RGB", (cols * w, head + rows * (h + label)), "white")
    draw = ImageDraw.Draw(page)
    if title:
        draw.text((6, 6), title, fill="black", font=font(16))
    for i, (name, im) in enumerate(tiles):
        x, y = (i % cols) * w, head + (i // cols) * (h + label)
        page.paste(im, (x, y + label))
        draw.text((x + 3, y + 2), name, fill="black", font=font(12))
    page.save(out, quality=90)
    print(f"  {out}  {page.size[0]}x{page.size[1]}")


def sheets(atlas: Atlas, out: Path) -> None:
    m = atlas.m
    yaws = range(m["grid"]["yaw"]["min"], m["grid"]["yaw"]["max"] + 1, m["grid"]["yaw"]["step"])
    pitches = range(m["grid"]["pitch"]["max"], m["grid"]["pitch"]["min"] - 1, -m["grid"]["pitch"]["step"])
    player = Player(atlas)

    def at(yaw: int, pitch: int) -> Player:
        player.cell = atlas.by_gaze[(yaw, pitch)]
        return player

    # Laid out as the viewer sees it: looking up on the top row, toward the viewer's left on the left.
    gaze = [(f"{y},{p}", circle(at(y, p).draw(), 150)) for p in pitches for y in yaws]
    sheet(gaze, len(yaws), out / "sheet-gaze.jpg", "gaze cells (yaw,pitch): + yaw = viewer's right, + pitch = up")

    ys, ps = m["grid"]["yaw"], m["grid"]["pitch"]
    edges = [(f"{y},{p}", circle(at(y, p).draw(), 352)) for p in (ps["max"], 0, ps["min"]) for y in (ys["min"], 0, ys["max"])]
    sheet(edges, 3, out / "sheet-edges.jpg", "the centre and the eight most extreme poses, at 1x page size")

    shut = [(f"{y},{p}" + ("" if (y % 8 == 0 and p % 8 == 0) else " *"), circle(at(y, p).draw(blink=1), 150)) for p in pitches for y in yaws]
    sheet(shut, len(yaws), out / "sheet-blinks.jpg", "eyes closed at every cell (* = strip borrowed from the nearest coarse cell)")

    # Eyes at 2x, open / half / closed, for the borrowed strips furthest from their source.
    borrowed = sorted((c for c in m["cells"] if c["blink"]["dx"] or c["blink"]["dy"]), key=lambda c: -(abs(c["blink"]["dx"]) + abs(c["blink"]["dy"])))
    eye_tiles = []
    for c in borrowed[:8] + [m["cells"][atlas.by_gaze[(0, 0)]]]:
        strip = m["blinks"][c["blink"]["strip"]]
        x0 = max(0, min(atlas.size - 300, strip["x"] + strip["w"] // 2 - 150))
        y0 = max(0, min(atlas.size - 130, strip["y"] + strip["h"] // 2 - 65))
        row = [at(c["yaw"], c["pitch"]).draw(blink=b)[y0 : y0 + 130, x0 : x0 + 300] for b in (0, 0.5, 1)]
        im = Image.fromarray(np.hstack(row).round().clip(0, 255).astype(np.uint8))
        eye_tiles.append((f"{c['yaw']},{c['pitch']}  offset ({c['blink']['dx']:+d},{c['blink']['dy']:+d})  open / half / closed", im.resize((im.width * 2, im.height * 2), Image.BILINEAR)))
    sheet(eye_tiles, 1, out / "sheet-blink-seams.jpg", "blink strips at 2x: the largest borrowed offsets, then neutral")

    mouths = []
    for talk in m["talk"]["cells"]:
        player.cell = talk["cell"]
        pad = 24
        box = (max(0, talk["x"] - pad), max(0, talk["y"] - pad), min(atlas.size, talk["x"] + talk["w"] + pad), min(atlas.size, talk["y"] + talk["h"] + pad))
        for shape in [None, *atlas.shapes]:
            frame = player.draw(mouth=[(shape, 1.0)] if shape else None)
            im = Image.fromarray(frame.round().clip(0, 255).astype(np.uint8)).crop(box)
            s = atlas.shapes.get(shape)
            mouths.append((f"yaw {talk['yaw']} pitch {talk['pitch']}: " + (f"{shape} {s['family']} {s['open']}" if s else "closed"), im))
    sheet(mouths, 1 + len(atlas.shapes), out / "sheet-mouths.jpg", "mouth patches composited on each talk cell (1:1 pixels, patch + 24 px of base around it)")

    faces = []
    for talk in m["talk"]["cells"]:
        player.cell = talk["cell"]
        for shape in (None, "a40", "a85", "e25", "o25"):
            faces.append((f"yaw {talk['yaw']} {shape or 'closed'}", circle(player.draw(mouth=[(shape, 1.0)] if shape else None), 352)))
    sheet(faces, 5, out / "sheet-talk-faces.jpg", "whole face while talking, at 1x page size")

    react = [("neutral", circle(at(0, 0).draw(), 352))]
    for r in m["reactions"]:
        react.append((r["id"], circle(at(0, 0).draw(reaction=(r["id"], 1.0)), 352)))
        react.append((r["id"] + " + blink", circle(at(0, 0).draw(blink=1, reaction=(r["id"], 1.0)), 352)))
    sheet(react, 5, out / "sheet-reactions.jpg", "reaction frames")


def preview(atlas_dir: Path, out: Path) -> None:
    atlas = Atlas(atlas_dir)
    out.mkdir(parents=True, exist_ok=True)
    print(f"preview from {atlas_dir} (hash {atlas.m['hash']}):")
    sheets(atlas, out)
    video(atlas, out / "preview.mp4")


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent.parent
    preview(Path(sys.argv[1]) if len(sys.argv) > 1 else root / "public" / "face",
            Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parent / ".cache" / "preview")
