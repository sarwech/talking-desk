"""Measures you in your desk photograph: where your face, hair, neck and shoulders are, and from
that everything persona/site.yaml → office needs to lay your face over the picture.

    measure.py <desk-day.jpg> <models-dir> [--debug out.png]   → JSON on stdout

Face: MediaPipe's face landmarker (chin, brow, the middle of the face). Hair, neck and shoulders:
MediaPipe's multiclass selfie segmenter. The proportions below were taken from the original
site's photograph, where every number had been measured by hand; on it this script lands within
half a percent of each.
"""
import argparse
import json
import sys

import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as mpt
from mediapipe.tasks.python import vision
from PIL import Image, ImageDraw

HAIR, BODY, FACE, CLOTHES = 1, 2, 3, 4
CHIN, BROW = 152, 10


# One of each, made once (MediaPipe doesn't like making them again in the same process).
_models = {}


def landmarks(arr, model):
    if 'face' not in _models:
        _models['face'] = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(base_options=mpt.BaseOptions(model_asset_path=model), num_faces=1))
    res = _models['face'].detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(arr)))
    if not res.face_landmarks:
        return None
    h, w = arr.shape[:2]
    return np.array([[p.x * w, p.y * h] for p in res.face_landmarks[0]])


def segment(img, box, model):
    """Classes (0 background, 1 hair, 2 body skin, 3 face skin, 4 clothes, 5 other) over `box`, at 256 x 256."""
    if 'seg' not in _models:
        _models['seg'] = vision.ImageSegmenter.create_from_options(vision.ImageSegmenterOptions(base_options=mpt.BaseOptions(model_asset_path=model), output_category_mask=True))
    crop = img.crop(box)
    out = _models['seg'].segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(np.asarray(crop))))
    return np.array(np.squeeze(out.category_mask.numpy_view()))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('photo')
    ap.add_argument('models')
    ap.add_argument('--debug')
    a = ap.parse_args()
    img = Image.open(a.photo).convert('RGB')
    W, H = img.size
    rgb = np.asarray(img)
    face_model = f'{a.models}/face_landmarker.task'
    seg_model = f'{a.models}/selfie_multiclass_256x256.tflite'

    # The face: looked for where the chair is in this room, then read again from a close crop.
    rx0, ry0, rx1, ry1 = int(W * 0.30), int(H * 0.05), int(W * 0.85), int(H * 0.70)
    pts = landmarks(rgb[ry0:ry1, rx0:rx1], face_model)
    if pts is None:
        sys.exit('No face found where the chair is. Is the person sitting at the desk, facing the camera?')
    pts += [rx0, ry0]
    (x0, y0), (x1, y1) = pts.min(axis=0), pts.max(axis=0)
    pad = y1 - y0
    cx0, cy0 = int(max(0, x0 - pad)), int(max(0, y0 - pad))
    close = landmarks(rgb[cy0:int(min(H, y1 + pad)), cx0:int(min(W, x1 + pad))], face_model)
    if close is not None:
        pts = close + [cx0, cy0]
    face_cx = float(pts[:, 0].mean())
    chin = float(pts[CHIN][1])
    brow = float(pts[BROW][1])
    face_h = chin - brow

    # Hair, neck and shoulders, on a square around the head.
    side = int(face_h * 4.2)
    sx, sy = int(face_cx - side / 2), int(brow - side * 0.28)
    cat = segment(img, (sx, sy, sx + side, sy + side), seg_model)
    n = cat.shape[0]
    to_y = lambda r: sy + r * side / n
    to_x = lambda c: sx + c * side / n
    hair_rows = np.nonzero(((cat == HAIR) | (cat == FACE)).any(axis=1))[0]
    if not len(hair_rows):
        sys.exit("Couldn't find the hair and face outline.")
    top = to_y(hair_rows[0])
    head_h = chin - top

    def extent(mask, y):
        r = int(round((y - sy) / side * n))
        row = mask[min(max(r, 0), n - 1)]
        if not row.any():
            return None
        cols = np.nonzero(row)[0]
        return to_x(cols[0]), to_x(cols[-1])

    head = (cat == HAIR) | (cat == FACE)
    # The widest part of the head (ears and hair), between the brow and the chin.
    widths = [(e[1] - e[0], y) for y in np.linspace(top + head_h * 0.15, chin - head_h * 0.1, 24) if (e := extent(head, y))]
    head_w = max(widths)[0]
    left_head = extent(head, (brow + chin) / 2)[0]

    # The body below the head: the left edge at arm height, for where the headline may reach.
    bx0, by0 = int(face_cx - head_h * 2.2), int(chin)
    bside = int(head_h * 4.4)
    body = segment(img, (bx0, by0, bx0 + bside, by0 + bside), seg_model) > 0
    arm_y = chin + head_h * 0.86
    r = int((arm_y - by0) / bside * body.shape[0])
    cols = np.nonzero(body[min(max(r, 0), body.shape[0] - 1)])[0]
    left_arm = bx0 + cols[0] * bside / body.shape[0] if len(cols) else left_head - head_h * 0.4

    pct_w = lambda v: round(float(v) / W * 100, 2)
    pct_h = lambda v: round(float(v) / H * 100, 2)

    # The face's square (frames are cut from it) and the video's (Fabric is given it).
    f_side = head_h * 1.63
    f_x, f_y = face_cx - head_h * 0.024 - f_side / 2, top + head_h * 0.44 - f_side / 2
    v_side = head_h * 2.22
    v_x, v_y = face_cx - head_h * 0.06 - v_side / 2, top + head_h * 0.59 - v_side / 2
    crop = [int(round(f_x)), int(round(f_y)), int(round(f_side))]
    vcrop = [int(round(v_x)), int(round(v_y)), int(round(v_side))]
    for c in (crop, vcrop):
        c[0], c[1] = max(0, min(c[0], W - c[2])), max(0, min(c[1], H - c[2]))

    # The mask: around the hair and ears with a little room, then straight down each side to cross
    # the shoulders close to the neck, and along the bottom over plain clothes.
    def sq(x, y):
        return [round((x - crop[0]) / crop[2] * 100, 1), round((y - crop[1]) / crop[2] * 100, 1)]

    m = head_h * 0.1
    rows = list(np.linspace(top + head_h * 0.1, chin - head_h * 0.36, 6))
    right, left = [], []
    for y in rows:
        e = extent(head, y)
        if e:
            left.append(sq(e[0] - m, y))
            right.append(sq(e[1] + m, y))
    if not left:
        sys.exit("Couldn't trace the head's outline.")
    # The jaw, just below the ears; then out to cross the shoulders, level with the mouth, and down.
    jaw_y = chin - head_h * 0.3
    jaw = extent(head, jaw_y) or (left[-1][0], right[-1][0])
    jl, jr = (sq(jaw[0] - m * 0.6, jaw_y)[0], sq(jaw[1] + m * 0.6, jaw_y)[0]) if extent(head, jaw_y) else (left[-1][0], right[-1][0])
    cx = (left[0][0] + right[0][0]) / 2
    half_bottom = head_w * 0.62 / crop[2] * 100
    jaw_sq, flare_sq = sq(0, jaw_y)[1], sq(0, chin - head_h * 0.15)[1]
    clamp = lambda p: [round(min(max(p[0], 0.5), 99.5), 1), round(min(max(p[1], 0.5), 99.5), 1)]
    outline = (
        [sq(face_cx, top - m)] + right + [[jr, jaw_sq], [cx + half_bottom, flare_sq], [cx + half_bottom, 97]]
        + [[cx - half_bottom, 97], [cx - half_bottom, flare_sq], [jl, jaw_sq]] + left[::-1]
    )
    outline = [clamp(p) for p in outline]

    out = {
        'subject': {'x': pct_w(face_cx), 'y': pct_h((top + chin) / 2), 'top': pct_h(top), 'bottom': pct_h(chin)},
        'wall': {'head': pct_w(left_head - head_h * 0.62), 'arm': pct_w(left_arm - W * 0.01)},
        'face': {'x': pct_w(crop[0]), 'y': pct_h(crop[1]), 'side': pct_w(crop[2]), 'outline': outline},
        'video': {'x': pct_w(vcrop[0]), 'y': pct_h(vcrop[1]), 'side': pct_w(vcrop[2])},
        'me': {'x': pct_w(face_cx + W * 0.002), 'y': pct_h(chin + H * 0.128)},
        'crop': crop,
        'videoCrop': vcrop,
    }
    print(json.dumps(out))

    if a.debug:
        d = img.copy()
        g = ImageDraw.Draw(d)
        g.rectangle([crop[0], crop[1], crop[0] + crop[2], crop[1] + crop[2]], outline=(255, 0, 0), width=6)
        g.rectangle([vcrop[0], vcrop[1], vcrop[0] + vcrop[2], vcrop[1] + vcrop[2]], outline=(0, 160, 255), width=6)
        g.polygon([(crop[0] + p[0] / 100 * crop[2], crop[1] + p[1] / 100 * crop[2]) for p in outline], outline=(255, 255, 0), width=6)
        for y in (top, chin):
            g.line([(0, y), (W, y)], fill=(0, 255, 0), width=3)
        g.line([(out['wall']['head'] / 100 * W, 0), (out['wall']['head'] / 100 * W, H)], fill=(255, 0, 255), width=4)
        g.line([(out['wall']['arm'] / 100 * W, 0), (out['wall']['arm'] / 100 * W, H)], fill=(255, 128, 0), width=4)
        d.resize((W // 3, H // 3)).save(a.debug)


if __name__ == '__main__':
    main()
