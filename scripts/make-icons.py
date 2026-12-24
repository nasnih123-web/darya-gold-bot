# Generates the toolbar/extension icons (16/32/48/128 PNG) committed under src/extension/static/icons/.
# Gold coin with "DG" and a small red "DEMO" bar, so the build is recognisable in the toolbar.
# Run: python3 scripts/make-icons.py (Pillow). Output is deterministic.
from PIL import Image, ImageDraw, ImageFont
import os

OUT = "src/extension/static/icons"
os.makedirs(OUT, exist_ok=True)
S = 512
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
d.ellipse((16, 16, S - 16, S - 16), fill=(196, 146, 24, 255), outline=(120, 84, 0, 255), width=28)
d.ellipse((70, 70, S - 70, S - 70), outline=(240, 200, 90, 255), width=14)
font = None
for f in ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf"]:
    if os.path.exists(f):
        font = ImageFont.truetype(f, 230)
        break
if font is None:
    font = ImageFont.load_default()
bb = d.textbbox((0, 0), "DG", font=font)
d.text(((S - (bb[2] - bb[0])) / 2 - bb[0], (S - (bb[3] - bb[1])) / 2 - bb[1] - 30), "DG", font=font, fill=(60, 36, 0, 255))
d.rounded_rectangle((96, 360, S - 96, 450), radius=30, fill=(200, 30, 30, 255))
for size in (16, 32, 48, 128):
    img.resize((size, size), Image.LANCZOS).save(f"{OUT}/icon-{size}.png", optimize=True)
print("icons ok")
