"""Puts the shelf close-up into the plate (at the plate's scale), so the wide shot shows the same books.

    compose_shelf.py <plate.png> <closeup.png> <plate-out.png> <closeup-out.png> [--soften 0.7] [--feather 60]

The close-up is a re-shoot of plate region R at the same framing. It is scaled down to R, its tones are matched
to the plate near R's border (both show the same wall and plants there), and it is blended in with a wide
feather. The same tone adjustment is applied to the full-size close-up, so the two stay the same picture.
"""
import argparse
import cv2
import numpy as np
from PIL import Image

R = (2499, 253, 3661, 907)  # x0, y0, x1, y1 in plate pixels (3840 x 2160)


def smooth(e0, e1, v):
    t = np.clip((v - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


ap = argparse.ArgumentParser()
ap.add_argument('plate'); ap.add_argument('closeup'); ap.add_argument('plate_out'); ap.add_argument('closeup_out')
ap.add_argument('--soften', type=float, default=0.7, help='blur (sigma, plate px) so the shelf is no sharper than the rest of the room')
ap.add_argument('--feather', type=float, default=60)
a = ap.parse_args()

plate = np.asarray(Image.open(a.plate).convert('RGB')).astype(np.float32)
cu_img = Image.open(a.closeup).convert('RGB')
w, h = R[2] - R[0], R[3] - R[1]
reg = plate[R[1]:R[3], R[0]:R[2]]
small = np.asarray(cu_img.resize((w, h), Image.LANCZOS)).astype(np.float32)
ratio = np.clip((cv2.GaussianBlur(reg, (0, 0), 25) + 1) / (cv2.GaussianBlur(small, (0, 0), 25) + 1), 0.75, 1.3)
yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
d = np.minimum.reduce([xx, yy, w - 1 - xx, h - 1 - yy])
adj = 1 + (ratio - 1) * (1 - smooth(0, a.feather * 1.8, d))[..., None]
small = np.clip(small * adj, 0, 255)
if a.soften > 0:
    small = cv2.GaussianBlur(small, (0, 0), a.soften)
alpha = smooth(2, a.feather, d)[..., None]
out = plate.copy()
out[R[1]:R[3], R[0]:R[2]] = reg * (1 - alpha) + small * alpha
Image.fromarray(np.clip(out, 0, 255).astype(np.uint8)).save(a.plate_out)
adj_big = cv2.resize(adj, cu_img.size, interpolation=cv2.INTER_CUBIC)
Image.fromarray(np.clip(np.asarray(cu_img).astype(np.float32) * adj_big, 0, 255).astype(np.uint8)).save(a.closeup_out)
print('region', R, 'feather', a.feather, 'soften', a.soften)
