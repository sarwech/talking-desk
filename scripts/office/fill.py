"""Repaint one marked area of a picture with FLUX Fill, on a crop (it is priced per megapixel).

    fill.py <in.jpg> <out.jpg> <crop x0,y0,x1,y1> <mask x0,y0,x1,y1> "<prompt>"   (coordinates in full-picture pixels)

Only the masked area (feathered) is taken from the result; everything else stays the original pixels.
"""
import sys, json, subprocess
from PIL import Image, ImageDraw, ImageFilter

src, out, crop, mask, prompt = sys.argv[1], sys.argv[2], [int(v) for v in sys.argv[3].split(',')], [int(v) for v in sys.argv[4].split(',')], sys.argv[5]
im = Image.open(src).convert('RGB')
c = im.crop(crop)
m = Image.new('L', c.size, 0)
ImageDraw.Draw(m).rounded_rectangle([mask[0] - crop[0], mask[1] - crop[1], mask[2] - crop[0], mask[3] - crop[1]], radius=30, fill=255)
c.save('_fill_in.png'); m.save('_fill_mask.png')
r = subprocess.run(['python3', 'gen.py', 'fal-ai/flux-pro/v1/fill', '_fill_out', json.dumps({'prompt': prompt, 'image_url': 'file:_fill_in.png', 'mask_url': 'file:_fill_mask.png', 'output_format': 'png', 'safety_tolerance': '5'})], capture_output=True, text=True)
print((r.stdout + r.stderr).strip()[-300:])
import glob
res = Image.open(sorted(glob.glob('_fill_out-0.*'))[0]).convert('RGB').resize(c.size, Image.LANCZOS)
soft = m.filter(ImageFilter.GaussianBlur(10))
c2 = Image.composite(res, c, soft)
im.paste(c2, (crop[0], crop[1]))
im.save(out, quality=95)
print('megapixels', round(c.size[0] * c.size[1] / 1e6, 2), '->', out)
