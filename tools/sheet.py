"""Contact sheet:  python tools/sheet.py out.jpg cols a.png b.png ...   (labels each image with its file name)"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw
out, cols, files = sys.argv[1], int(sys.argv[2]), [Path(f) for f in sys.argv[3:]]
w = 800
ims = []
for f in files:
    im = Image.open(f).convert('RGB')
    im = im.resize((w, round(im.height * w / im.width)))
    ImageDraw.Draw(im).text((8, 6), f.stem, fill=(255, 255, 120))
    ims.append(im)
h = max(i.height for i in ims)
rows = (len(ims) + cols - 1) // cols
sheet = Image.new('RGB', (cols * w, rows * h))
for n, im in enumerate(ims):
    sheet.paste(im, ((n % cols) * w, (n // cols) * h))
sheet.save(out, quality=88)
print(out, sheet.size)
