"""Hand corrections to the shelf close-up with the real spines (real-1.png -> shelf-real-closeup.png)."""
import subprocess
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

def font_path(name):
    for line in subprocess.run(['fc-list', ':', 'file'], capture_output=True, text=True).stdout.splitlines():
        p = line.split(':')[0].strip()
        if p.endswith('/' + name): return p
    raise SystemExit('font not found: ' + name)

A = np.asarray(Image.open('real-1.png').convert('RGB')).astype(np.float32)
ORIG = A.copy()
RNG = np.random.default_rng(7)

def ink_box(x0, y0, x1, y1, bright=True, thr=38):
    """Bounding box of the lettering inside a rough region (brighter or darker than the spine)."""
    reg = A[y0:y1, x0:x1].mean(axis=2)
    base = np.median(reg)
    m = (reg > base + thr) if bright else (reg < base - thr)
    ys, xs = np.where(m)
    return x0 + xs.min(), y0 + ys.min(), x0 + xs.max() + 1, y0 + ys.max() + 1, m

def ink_colour(x0, y0, x1, y1, bright=True):
    reg = A[y0:y1, x0:x1]; lum = reg.mean(axis=2)
    sel = lum >= np.percentile(lum, 96) if bright else lum <= np.percentile(lum, 4)
    return np.median(reg[sel], axis=0)

def erase(x0, y0, x1, y1, pad=3):
    """Paint a small rectangle out with what surrounds it, keeping the spine's grain."""
    global A
    bx0, by0, bx1, by1 = x0 - pad - 12, y0 - pad - 12, x1 + pad + 12, y1 + pad + 12
    reg = np.clip(A[by0:by1, bx0:bx1], 0, 255).astype(np.uint8)
    mask = np.zeros(reg.shape[:2], np.uint8)
    mask[12:-12, 12:-12] = 255
    clean = cv2.inpaint(cv2.cvtColor(reg, cv2.COLOR_RGB2BGR), mask, 5, cv2.INPAINT_TELEA)
    clean = cv2.cvtColor(clean, cv2.COLOR_BGR2RGB).astype(np.float32)
    ring = reg.astype(np.float32)
    edge = np.ones(reg.shape[:2], bool); edge[8:-8, 8:-8] = False           # the untouched rim of the patch
    hp = ring - cv2.GaussianBlur(ring, (0, 0), 2.0)
    sigma = float(np.median(np.abs(hp[edge]))) * 1.2
    noise = cv2.GaussianBlur(RNG.normal(0, 1, reg.shape[:2]).astype(np.float32), (0, 0), 0.7)[..., None] * sigma * 2.2
    soft = cv2.GaussianBlur(mask.astype(np.float32) / 255, (0, 0), 1.5)[..., None]
    out = ring * (1 - soft) + np.clip(clean + noise, 0, 255) * soft
    A[by0:by1, bx0:bx1] = out

def text_mask(text, fpath, cap_px, tracking=0.0, ss=6):
    probe = ImageFont.truetype(fpath, 400); bb = probe.getbbox('H')
    size = 400 * cap_px * ss / (bb[3] - bb[1]); font = ImageFont.truetype(fpath, size)
    hb = font.getbbox('H'); widths = [font.getlength(c) for c in text]
    total = sum(widths) + tracking * ss * (len(text) - 1)
    im = Image.new('L', (int(total + size), int(hb[3] + size * 0.3)), 0); d = ImageDraw.Draw(im); x = size * 0.2
    for c, w in zip(text, widths):
        d.text((x, 0), c, font=font, fill=255); x += w + tracking * ss
    box = im.getbbox(); im = im.crop((box[0], hb[1], box[2], hb[3]))
    return im, ss

def put(mask_img, ss, x, y, colour, blur=0.45, strength=1.0, turn=False, centre=False):
    """Draw a text mask at (x, y) = top-left (or centre x when centre=True)."""
    global A
    if turn: mask_img = mask_img.transpose(Image.ROTATE_270)
    w, h = mask_img.size
    small = mask_img.resize((max(1, round(w / ss)), max(1, round(h / ss))), Image.LANCZOS).filter(ImageFilter.GaussianBlur(blur))
    a = np.asarray(small).astype(np.float32) / 255 * strength
    hh, ww = a.shape
    if centre: x = int(round(x - ww / 2))
    A[y:y + hh, x:x + ww] = A[y:y + hh, x:x + ww] * (1 - a[..., None]) + np.asarray(colour, np.float32)[None, None, :] * a[..., None]
    return ww, hh

def fit_tracking(text, fpath, cap_px, length_px):
    m, ss = text_mask(text, fpath, cap_px, 0)
    return (length_px - m.size[0] / ss) / (len(text) - 1)

SANS, SANS_M = font_path('Inter-Regular.otf'), font_path('Inter-Medium.otf')

RECTS = {}
def rub(name, x0, y0, x1, y1):
    RECTS[name] = (x0, y0, x1, y1); erase(x0, y0, x1, y1, pad=0)

# 1. Malcolm X: the small white line down the spine.
white = ink_colour(1947, 1127, 1967, 1489)
rub('malcolm line', 1943, 1121, 1971, 1495)
tr = fit_tracking('THE AUTOBIOGRAPHY OF', SANS, 20, 362)
m, ss = text_mask('THE AUTOBIOGRAPHY OF', SANS, 20, tr)
put(m, ss, 1947, 1127, white, turn=True)

# 2. Malcolm X: the publisher's name under its mark.
col = ink_colour(1884, 1838, 1950, 1862)
rub('ballantine', 1876, 1836, 1960, 1874)
for word, y in (('BALLANTINE', 1839), ('BOOKS', 1852)):
    m, ss = text_mask(word, SANS_M, 8.5, 1.0); put(m, ss, 1918, y, col, centre=True)

# 3. Steve Jobs: the publisher's name under its mark (dark on white).
col = ink_colour(1438, 1847, 1514, 1873, bright=False)
rub('simon schuster', 1432, 1844, 1520, 1877)
for word, y in (('SIMON &', 1849), ('SCHUSTER', 1861)):
    m, ss = text_mask(word, SANS_M, 8, 0.8); put(m, ss, 1476, y, col, centre=True, strength=0.85)

# 4. Can't Hurt Me: a publisher's name and mark that are not this book's. 5. Shadow of the Minotaur: an invented mark.
# 6. Hatchet: unreadable small print under the mark.
rub('cant hurt me', 2296, 1808, 2396, 1896)
rub('minotaur', 2158, 1792, 2234, 1888)
rub('hatchet', 2024, 1857, 2082, 1887)
rub('minotaur band', 2116, 1086, 2256, 1126)

out = Image.fromarray(np.clip(A, 0, 255).astype(np.uint8)); out.save('shelf-real-closeup.png')
from PIL import ImageDraw as _D
before = Image.fromarray(np.clip(ORIG, 0, 255).astype(np.uint8)); d = _D.Draw(before)
for r in RECTS.values(): d.rectangle(r, outline=(0, 255, 120), width=2)
boxes = [(1850, 1780, 2010, 1900), (2270, 1780, 2420, 1900)]
tiles = []
for bx in boxes:
    k = 1 if bx[3] - bx[1] > 400 else 2
    for src in (before, out):
        tiles.append(src.crop(bx).resize(((bx[2] - bx[0]) * k, (bx[3] - bx[1]) * k), Image.LANCZOS))
W = sum(t.size[0] for t in tiles) + 8 * len(tiles); H = max(t.size[1] for t in tiles)
sh = Image.new('RGB', (W, H), (20, 20, 20)); x = 0
for t in tiles: sh.paste(t, (x, 0)); x += t.size[0] + 8
sh.save('shelf-real-fixproof.jpg', quality=92); print(sh.size)
