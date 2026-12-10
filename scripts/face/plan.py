"""Which frames the atlas is made of, and the LivePortrait parameters for each.

G = (yaw, pitch) is the total gaze of a frame in degrees, as the VIEWER sees it:
+yaw looks toward the viewer's right, +pitch looks up. The head takes half of it
and the eyes follow through, which is what makes a still photo read as "looking".
"""
from __future__ import annotations

YAW_MAX, PITCH_MAX = 24, 16
STEP, COARSE_STEP = 4, 8
YAWS = list(range(-YAW_MAX, YAW_MAX + 1, STEP))
PITCHES = list(range(-PITCH_MAX, PITCH_MAX + 1, STEP))
# The poses the face may hold while speaking, each with every mouth shape: a grid wide and tall
# enough that a talking head turns and nods between words instead of holding one row.
TALK_YAWS = [-16, -8, 0, 8, 16]
TALK_PITCHES = [-8, 0, 8]

BLINK = -20
# name: (family, aaa, eee, woo). Limits found by eye: aaa above 85 and woo above 18 look uncanny,
# and eee 10 bares a full grin of smeared teeth on every "ee" (6 reads as speech).
MOUTHS: dict[str, tuple[str, int, int, int]] = {
    "a20": ("plain", 20, 0, 0),
    "a40": ("plain", 40, 0, 0),
    "a60": ("plain", 60, 0, 0),
    "a85": ("plain", 85, 0, 0),
    "e10": ("spread", 10, 6, 0),
    "e25": ("spread", 25, 6, 0),
    "e40": ("spread", 40, 6, 0),
    "o10": ("round", 10, 0, 18),
    "o25": ("round", 25, 0, 18),
    "o40": ("round", 40, 0, 18),
}
AAA_MAX = 85
REACTIONS: dict[str, dict] = {"smile": {"smile": 0.8}, "brow": {"eyebrow": 12}}
# A brow raise in each talking pose, shown for a moment on a stressed word.
TALK_BROW = 12


def is_coarse(yaw: int, pitch: int) -> bool:
    return yaw % COARSE_STEP == 0 and pitch % COARSE_STEP == 0


def cells() -> list[tuple[int, int]]:
    return [(y, p) for p in PITCHES for y in YAWS]


def coarse_cells() -> list[tuple[int, int]]:
    return [c for c in cells() if is_coarse(*c)]


def nearest_coarse(yaw: int, pitch: int) -> tuple[int, int]:
    """The coarse cell a fine cell borrows its blink from; ties go toward the centre."""
    def snap(v: int) -> int:
        lo = (v // COARSE_STEP) * COARSE_STEP
        hi = lo + COARSE_STEP
        if v - lo != hi - v:
            return lo if v - lo < hi - v else hi
        return lo if abs(lo) < abs(hi) else hi
    return snap(yaw), snap(pitch)


def talk_cells() -> list[tuple[int, int]]:
    return [(y, p) for p in TALK_PITCHES for y in TALK_YAWS]


def cell_name(yaw: int, pitch: int) -> str:
    return f"y{yaw}_p{pitch}"


def pose(yaw: int, pitch: int) -> dict:
    """LivePortrait sliders for a gaze. Its signs are the reverse of ours for the head
    (rotate_yaw + turns to the viewer's LEFT, rotate_pitch + tilts DOWN) and the same for
    the pupils; same-sign head and pupils would make the eyes fight the head turn."""
    params: dict = {}
    if yaw:
        params["rotate_yaw"] = -0.5 * yaw
        params["pupil_x"] = round(0.6 * yaw, 2)
    if pitch:
        params["rotate_pitch"] = -0.5 * pitch
        params["pupil_y"] = round(0.8 * pitch, 2)
    return params


def jobs() -> dict[str, dict]:
    """Every fal call, by raw frame name. Deterministic: same photo in, same frames out."""
    out: dict[str, dict] = {}
    for y, p in cells():
        out[f"g_{cell_name(y, p)}"] = pose(y, p)
    for y, p in coarse_cells():
        out[f"b_{cell_name(y, p)}"] = {**pose(y, p), "blink": BLINK}
    for y, p in talk_cells():
        for shape, (_, aaa, eee, woo) in MOUTHS.items():
            extra = {"aaa": aaa, **({"eee": eee} if eee else {}), **({"woo": woo} if woo else {})}
            out[f"m_{cell_name(y, p)}_{shape}"] = {**pose(y, p), **extra}
        out[f"e_{cell_name(y, p)}"] = {**pose(y, p), "eyebrow": TALK_BROW}
    for name, extra in REACTIONS.items():
        out[f"r_{name}"] = dict(extra)
        out[f"rb_{name}"] = {**extra, "blink": BLINK}
    return out


if __name__ == "__main__":
    j = jobs()
    kinds = {k: sum(1 for n in j if n.startswith(k + "_")) for k in ("g", "b", "m", "e", "r", "rb")}
    print(len(j), "calls", kinds)
