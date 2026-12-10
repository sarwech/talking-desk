"""Corrects lettering on a book spine in the shelf close-up: paints out the wrong line and sets the right one.

Text on these spines reads top to bottom (letters turned 90 degrees clockwise, their tops facing right).
A fix = (text, font file, band x0..x1 = baseline..top of capitals, y0..y1 = where the line starts and ends).
"""
import sys
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SS = 6  # supersampling


def find_font(name):
    import subprocess
    out = subprocess.run(['fc-list', ':', 'file'], capture_output=True, text=True).stdout
    for line in out.splitlines():
        p = line.split(':')[0].strip()
        if p.endswith('/' + name):
            return p
    raise SystemExit('font not found: ' + name)


def set_line(text, font_path, cap_px, length_px, tracking_only=False):
    """The line as an alpha mask, already turned: (length_px tall, about cap_px wide)."""
    # Size the font so its capitals/ascenders are cap_px tall.
    probe = ImageFont.truetype(font_path, 400)
    top, bottom = probe.getbbox('Ah')[1], probe.getbbox('Ah')[3]
    size = 400 * cap_px * SS / (bottom - top)
    font = ImageFont.truetype(font_path, size)
    natural = sum(font.getlength(c) for c in text)
    gaps = len(text) - 1
    track = (length_px * SS - natural) / gaps
    asc = font.getbbox('Ah')
    h = int(asc[3] + size * 0.4)
    canvas = Image.new('L', (int(length_px * SS + size), h), 0)
    d = ImageDraw.Draw(canvas)
    x = size * 0.25
    for c in text:
        d.text((x, 0), c, font=font, fill=255)
        x += font.getlength(c) + track
    box = canvas.getbbox()
    # Crop to the ink horizontally, and vertically from the top of the capitals to the baseline.
    canvas = canvas.crop((box[0], asc[1], box[2], asc[3]))
    turned = canvas.transpose(Image.ROTATE_270)  # 90 degrees clockwise
    w, hh = turned.size
    return turned.resize((max(1, round(w / SS)), max(1, round(hh / SS))), Image.LANCZOS), track / SS


def fix(img, text, font_path, x0, x1, y0, y1, side=5, strength=1.0, blur=0.4, clean_left=5, clean_right=14, thin=0.18, ink=None):
    """Paints out the whole band the old line sat in (its strokes and their dark edges), then sets the new line."""
    A = np.asarray(img).astype(float)
    bx0, bx1, by0, by1 = x0 - side, x1 + side, y0 - 6, y1 + 6
    old = A[by0:by1, bx0:bx1]
    lum = old.mean(axis=2)
    colour = np.array([np.percentile(old[..., c][lum > np.median(lum) + 40], 70) for c in range(3)])
    # Each row: a straight blend from the clean spine just left of the band to the clean spine just right of it.
    left = A[by0:by1, bx0 - clean_left:bx0].mean(axis=1)      # (rows, 3)
    right = A[by0:by1, bx1:bx1 + clean_right].mean(axis=1)
    left = cv2.GaussianBlur(left[None], (0, 0), 3)[0]
    right = cv2.GaussianBlur(right[None], (0, 0), 3)[0]
    t = np.linspace(0, 1, bx1 - bx0)[None, :, None]
    fill = left[:, None, :] * (1 - t) + right[:, None, :] * t
    # The spine's own grain, taken from the clean strip to the right and tiled across.
    strip = A[by0:by1, bx1:bx1 + clean_right]
    grain = strip - cv2.GaussianBlur(strip, (0, 0), 2.5)
    reps = int(np.ceil((bx1 - bx0) / clean_right))
    tiles = [grain if k % 2 == 0 else grain[:, ::-1] for k in range(reps)]
    fill = fill + np.concatenate(tiles, axis=1)[:, :bx1 - bx0]
    # Feather the band's own edges so no line shows where it meets the untouched spine.
    m = np.zeros((by1 - by0, bx1 - bx0), np.float32)
    m[3:-3, 2:-2] = 1
    m = cv2.GaussianBlur(m, (0, 0), 1.6)[..., None]
    A[by0:by1, bx0:bx1] = old * (1 - m) + fill * m
    line, track = set_line(text, font_path, x1 - x0, y1 - y0)
    la = np.asarray(line.filter(ImageFilter.GaussianBlur(blur))).astype(float) / 255
    la = np.clip((la - thin) / (1 - thin), 0, 1) * strength   # a touch thinner, to match the lettering around it
    if ink is not None:
        colour = np.array(ink, float)
    hh, ww = la.shape
    reg = A[y0:y0 + hh, x0:x0 + ww]
    A[y0:y0 + hh, x0:x0 + ww] = reg * (1 - la[..., None]) + colour[None, None, :] * la[..., None]
    print(f'  "{text}": letters {colour.astype(int)}, tracking {track:.2f}px, block {ww}x{hh}')
    return Image.fromarray(np.clip(A, 0, 255).astype(np.uint8))


if __name__ == '__main__':
    src, dst, mixed, caps = sys.argv[1], sys.argv[2], find_font(sys.argv[3]), find_font(sys.argv[4])
    im = Image.open(src).convert('RGB')
    def ink_of(x0, x1, y0, y1):
        # The colour of the lettering already on this spine: its brightest strokes.
        reg = np.asarray(im)[y0:y1, x0:x1].astype(float)
        lum = reg.mean(axis=2)
        return [float(np.percentile(reg[..., c][lum > np.percentile(lum, 97)], 50)) for c in range(3)]
    title_ink = ink_of(1100, 1176, 1134, 1475)      # ELON MUSK
    malcolm_ink = ink_of(1722, 1766, 1198, 1491)    # MALCOLM X
    print('  inks', [int(v) for v in title_ink], [int(v) for v in malcolm_ink])
    im = fix(im, 'Ashlee Vance', mixed, 1123, 1151, 1566, 1764, ink=title_ink)
    im = fix(im, 'THE AUTOBIOGRAPHY OF', caps, 1778, 1798, 1173, 1512, side=4, clean_left=3, clean_right=12, ink=malcolm_ink)
    im.save(dst)
