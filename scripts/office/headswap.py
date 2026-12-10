"""Puts the real head (from a background-removed photo) onto the person in a generated scene.

    headswap.py <scene.jpg> <real-cutout.png> <out.jpg> [--match 0.85] [--debug prefix]

The generated person supplies the pose, the body and the light; the real photo supplies the
head: hair, face and the top of the neck, pixel for pixel (resized, turned and colour-matched).
Steps: face landmarks in both pictures -> one similarity transform -> paint out whatever of the
generated head would stick out -> colour-match the real head to the generated face -> blend,
feathering the neck.
"""
import argparse
import sys

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as mpt
from mediapipe.tasks.python import vision

# The two small MediaPipe models go in scripts/office/models/ (not in git; README.md has the links).
HERE = __file__.rsplit('/', 1)[0]
LANDMARKER = f'{HERE}/models/face_landmarker.task'
SEGMENTER = f'{HERE}/models/selfie_segmenter.tflite'
OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109]
CHIN, BROW_TOP = 152, 10


def detect(rgb):
    opts = vision.FaceLandmarkerOptions(base_options=mpt.BaseOptions(model_asset_path=LANDMARKER), num_faces=1)
    with vision.FaceLandmarker.create_from_options(opts) as fl:
        res = fl.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
    if not res.face_landmarks:
        return None
    h, w = rgb.shape[:2]
    return np.array([[p.x * w, p.y * h] for p in res.face_landmarks[0]], dtype=np.float64)


def landmarks(rgb):
    """Landmarks in full-image pixels: a first pass finds the face, a second reads it from a close crop."""
    pts = detect(rgb)
    if pts is None:
        # A small face in a wide shot: look at the picture in overlapping tiles.
        h, w = rgb.shape[:2]
        t = int(min(h, w) * 0.75)
        for y0 in (0, h - t):
            for x0 in range(0, w - t + 1, max(1, (w - t) // 3)):
                p = detect(rgb[y0:y0 + t, x0:x0 + t])
                if p is not None:
                    pts = p + [x0, y0]
                    break
            if pts is not None:
                break
    if pts is None:
        sys.exit('no face found')
    x0, y0 = pts.min(0)
    x1, y1 = pts.max(0)
    cx, cy, r = (x0 + x1) / 2, (y0 + y1) / 2, max(x1 - x0, y1 - y0) * 1.1
    h, w = rgb.shape[:2]
    bx0, by0, bx1, by1 = int(max(0, cx - r)), int(max(0, cy - r)), int(min(w, cx + r)), int(min(h, cy + r))
    crop = rgb[by0:by1, bx0:bx1]
    k = 768 / max(crop.shape[:2])
    big = cv2.resize(crop, None, fx=k, fy=k, interpolation=cv2.INTER_CUBIC if k > 1 else cv2.INTER_AREA)
    p2 = detect(big)
    return pts if p2 is None else p2 / k + [bx0, by0]


def person_mask(rgb, box):
    """Selfie-segmenter confidence (0..1) for the crop `box` of the picture, at full-picture size."""
    x0, y0, x1, y1 = box
    crop = np.ascontiguousarray(rgb[y0:y1, x0:x1])
    opts = vision.ImageSegmenterOptions(base_options=mpt.BaseOptions(model_asset_path=SEGMENTER), output_confidence_masks=True)
    with vision.ImageSegmenter.create_from_options(opts) as seg:
        m = np.squeeze(seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=crop)).confidence_masks[0].numpy_view())
    out = np.zeros(rgb.shape[:2], np.float32)
    out[y0:y1, x0:x1] = cv2.resize(m, (x1 - x0, y1 - y0))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('scene'); ap.add_argument('real'); ap.add_argument('out')
    ap.add_argument('--match', type=float, default=0.4, help='how far to pull the real head towards the scene colours (0..1)')
    ap.add_argument('--contrast', type=float, default=0.25, help='how far to pull its light/shadow contrast towards the scene (0..1)')
    ap.add_argument('--skin', type=float, default=0.9, help='how far to pull the scene person\'s neck and hands towards the real skin tone (0..1)')
    ap.add_argument('--grow', type=float, default=0.0, help='scale the real head (0 = just enough to cover the generated face)')
    ap.add_argument('--debug')
    a = ap.parse_args()

    scene = cv2.cvtColor(cv2.imread(a.scene), cv2.COLOR_BGR2RGB)
    real = cv2.cvtColor(cv2.imread(a.real, cv2.IMREAD_UNCHANGED), cv2.COLOR_BGRA2RGBA)
    H, W = scene.shape[:2]

    # The real photo: work on the subject's box, over grey for the detector.
    ys, xs = np.where(real[..., 3] > 40)
    rx0, ry0, rx1, ry1 = xs.min(), ys.min(), xs.max() + 1, ys.min() + int((xs.max() - xs.min()) * 1.1)
    real = real[ry0:min(ry1, real.shape[0]), rx0:rx1]
    alpha = real[..., 3].astype(np.float32) / 255
    over_grey = (real[..., :3] * alpha[..., None] + 200 * (1 - alpha[..., None])).astype(np.uint8)

    p_real, p_scene = landmarks(over_grey), landmarks(scene)
    fh_real = np.linalg.norm(p_real[CHIN] - p_real[BROW_TOP])
    fh = np.linalg.norm(p_scene[CHIN] - p_scene[BROW_TOP])

    # One similarity transform, real -> scene.
    M, _ = cv2.estimateAffinePartial2D(p_real.astype(np.float32), p_scene.astype(np.float32), method=cv2.LMEDS)
    s = float(np.hypot(M[0, 0], M[0, 1]))
    # The real face must cover the generated one: grow it about the middle of the face if it comes out narrower.
    wide = lambda p: np.linalg.norm(p[454] - p[234])
    grow = a.grow or float(np.clip(wide(p_scene) / (wide(p_real) * s) * 1.02, 1.0, 1.12))
    centre = p_scene[[234, 454, 10, 152]].mean(0)
    M[:, :2] *= grow
    M[:, 2] = centre + (M[:, 2] - centre) * grow
    s *= grow
    print(f'grow {grow:.3f}')
    print(f'scale {s:.3f}, turn {np.degrees(np.arctan2(M[1, 0], M[0, 0])):.1f} deg, face height {fh:.0f}px in the scene')
    # Shrink first (clean downsampling), then place.
    small = cv2.resize(real, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    M2 = M.copy(); M2[:, :2] /= s
    warped = cv2.warpAffine(small, M2, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    w_rgb, w_a = warped[..., :3].astype(np.float32), warped[..., 3].astype(np.float32) / 255

    # Where the real head goes: everything above the jawline (hair, ears, face). The neck stays the scene's.
    # The real landmarks, moved into the scene, give the jaw; out at the sides the line carries on level.
    q = p_real @ M[:, :2].T + M[:, 2]
    chin = q[CHIN]
    JAW = [132, 58, 172, 136, 150, 149, 176, 148, 152, 377, 400, 378, 379, 365, 397, 288, 361]
    jaw = q[JAW]
    poly = np.vstack([[0, 0], [0, jaw[0, 1]], jaw, [W, jaw[-1, 1]], [W, 0]]).astype(np.int32)
    head = np.zeros((H, W), np.float32)
    cv2.fillPoly(head, [poly], 1.0)
    soft = cv2.GaussianBlur(head, (0, 0), fh * 0.035)
    m = w_a * soft
    m = cv2.GaussianBlur(cv2.erode(m, np.ones((3, 3), np.uint8)), (0, 0), 1.0)

    # The generated head: paint all of it out with the background around it, so nothing of it shows past the real
    # one. The fill must come from the wall, not from the neck, so the neck and shoulders are filled too and then
    # put back.
    r = int(fh * 1.6)
    box = (int(max(0, chin[0] - r)), int(max(0, chin[1] - fh * 2.1)), int(min(W, chin[0] + r)), int(min(H, chin[1] + fh * 1.2)))
    body_box = (int(max(0, chin[0] - fh * 2.6)), box[1], int(min(W, chin[0] + fh * 2.6)), int(min(H, chin[1] + fh * 3.8)))
    gen_soft = person_mask(scene, body_box)
    gen = gen_soft > 0.3
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    mid = q[[234, 454]].mean(0)
    near = ((xx - mid[0]) / (fh * 1.05)) ** 2 + ((yy - (mid[1] - fh * 0.25)) / (fh * 1.5)) ** 2 < 1  # head and hair, not shoulders
    gen_head = gen & near & (head > 0.5)
    fill = cv2.dilate(gen.astype(np.uint8), np.ones((15, 15), np.uint8))
    filled = cv2.inpaint(cv2.cvtColor(scene, cv2.COLOR_RGB2BGR), fill, 9, cv2.INPAINT_TELEA)
    filled = cv2.cvtColor(filled, cv2.COLOR_BGR2RGB).astype(np.float32)
    use = (cv2.GaussianBlur(cv2.dilate(gen_head.astype(np.uint8), np.ones((13, 13), np.uint8)).astype(np.float32), (0, 0), 2.0) * head)[..., None]
    base = scene.astype(np.float32) * (1 - use) + filled * use
    # A soft shadow under the new chin hides any of the old jaw that is left.
    under = np.clip(cv2.GaussianBlur(head, (0, 0), fh * 0.14) * 2, 0, 1) * (1 - head)
    across = np.clip(1.25 - np.abs(xx - chin[0]) / (fh * 0.6), 0, 1)
    base *= (1 - 0.5 * under * across * gen)[..., None]

    # Colour: match the real face to the generated one (mean and spread in Lab, measured on the face only).
    oval = np.zeros((H, W), np.uint8)
    cv2.fillConvexPoly(oval, cv2.convexHull(p_scene[OVAL].astype(np.int32)), 1)
    region = (oval > 0) & (w_a > 0.9)
    lab_r = cv2.cvtColor(np.clip(w_rgb, 0, 255).astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
    lab_s = cv2.cvtColor(scene, cv2.COLOR_RGB2LAB).astype(np.float32)
    out_lab = lab_r.copy()
    for c in range(3):
        mr, sr = lab_r[..., c][region].mean(), lab_r[..., c][region].std() + 1e-6
        ms, ss = lab_s[..., c][region].mean(), lab_s[..., c][region].std() + 1e-6
        # The real photo keeps most of its own contrast; only part of the spread is matched.
        gain = 1 + (ss / sr - 1) * (a.contrast if c == 0 else a.match)
        out_lab[..., c] = (lab_r[..., c] - mr) * gain + mr + (ms - mr) * a.match
    matched = cv2.cvtColor(np.clip(out_lab, 0, 255).astype(np.uint8), cv2.COLOR_LAB2RGB).astype(np.float32)

    # The other way round for the rest of him: the scene's neck and hands take the real skin tone.
    if a.skin > 0:
        base_lab = cv2.cvtColor(np.clip(base, 0, 255).astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
        skin = (gen_soft > 0.5) & (head < 0.5) & (base_lab[..., 1] > 134) & (base_lab[..., 0] > 70)
        if skin.sum() > 200:
            target = np.array([out_lab[..., c][region].mean() for c in range(3)])
            now = np.array([base_lab[..., c][skin].mean() for c in range(3)])
            d = (target - now) * a.skin
            d[0] = min(d[0], 0) * 1.0  # never lighter than it was
            soft_skin = cv2.GaussianBlur(skin.astype(np.float32), (0, 0), 2.5)[..., None]
            base_lab += d * soft_skin
            base = cv2.cvtColor(np.clip(base_lab, 0, 255).astype(np.uint8), cv2.COLOR_LAB2RGB).astype(np.float32)
            print('skin shift (L, a, b):', np.round(d, 1))

    out = base * (1 - m[..., None]) + matched * m[..., None]
    out = np.clip(out, 0, 255).astype(np.uint8)
    cv2.imwrite(a.out, cv2.cvtColor(out, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 95])

    if a.debug:
        x0, y0, x1, y1 = box
        k = 640 / (y1 - y0)
        tiles = [cv2.resize(t[y0:y1, x0:x1], None, fx=k, fy=k, interpolation=cv2.INTER_AREA) for t in (scene, out)]
        ref = over_grey
        c = p_real[CHIN]; rr = fh_real * 1.6
        rb = (int(max(0, c[0] - rr)), int(max(0, c[1] - fh_real * 2.1)), int(min(ref.shape[1], c[0] + rr)), int(min(ref.shape[0], c[1] + fh_real * 1.2)))
        rt = cv2.resize(ref[rb[1]:rb[3], rb[0]:rb[2]], (tiles[0].shape[1], 640), interpolation=cv2.INTER_AREA)
        cv2.imwrite(f'{a.debug}-compare.jpg', cv2.cvtColor(np.hstack([rt] + tiles), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 90])
    print('wrote', a.out)


if __name__ == '__main__':
    main()
