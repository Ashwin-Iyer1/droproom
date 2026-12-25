"""Draws build/icon.png, icon.ico (Windows) and icon.icns (Mac): a person with raised arms in a cone of light. Run: python tools/make-icon.py"""
from pathlib import Path
from PIL import Image, ImageDraw

S = 1024
root = Path(__file__).resolve().parent.parent / 'build'
LIME = (200, 255, 61)
INK = (9, 9, 12)

mask = Image.new('L', (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((24, 24, S - 24, S - 24), 220, fill=255)

img = Image.new('RGB', (S, S), INK)
d = ImageDraw.Draw(img)
# one lamp, one cone of light
d.polygon([(S / 2 - 60, 150), (S / 2 + 60, 150), (S / 2 + 560, 1010), (S / 2 - 560, 1010)], fill=LIME)
d.rounded_rectangle((S / 2 - 118, 92, S / 2 + 118, 172), 34, fill=(245, 242, 234))

# one person with both arms up, cut out of the light
cx = S // 2
def limb(points, width):
    d.line(points, fill=INK, width=width, joint='curve')
    for x, y in points:
        d.ellipse((x - width / 2, y - width / 2, x + width / 2, y + width / 2), fill=INK)
d.ellipse((cx - 82, 430, cx + 82, 602), fill=INK)
limb([(cx - 96, 716), (cx + 96, 716)], 124)
d.rounded_rectangle((cx - 126, 700, cx + 126, 1100), 60, fill=INK)
for s in (-1, 1):
    limb([(cx + s * 108, 712), (cx + s * 214, 590), (cx + s * 190, 420)], 82)

out = Image.new('RGBA', (S, S), (0, 0, 0, 0))
out.paste(img, (0, 0), mask)
root.mkdir(exist_ok=True)
out.resize((512, 512), Image.LANCZOS).save(root / 'icon.png')
out.save(root / 'icon.ico', sizes=[(n, n) for n in (16, 20, 24, 32, 40, 48, 64, 96, 128, 256)])
# Mac icons have more air around them: 824 of 1024 pixels
mac, inner = Image.new('RGBA', (S, S), (0, 0, 0, 0)), out.resize((864, 864), Image.LANCZOS)
mac.paste(inner, (80, 80), inner)
mac.save(root / 'icon.icns')
print('icon written')
