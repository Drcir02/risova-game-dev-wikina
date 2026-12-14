"""Pixel-compare the running site against a Figma reference render.

usage: python tools/compare.py <route> <reference.png> [out-prefix]
  route       hash route, e.g. "/" , "/wiki" , "/wiki/improving-vegetation-through-vertex-normals"
  reference   PNG exported from Figma at 1x (its size is used as the viewport)
Requires: Pillow, Google Chrome, and `python -m http.server 8123` running in the project root.
Writes <prefix>_shot.png, <prefix>_diff.png (diff x4) and prints the hottest 96px cells.
"""
import subprocess, sys, os, tempfile
from PIL import Image, ImageChops

EDGE = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
route, ref = sys.argv[1], sys.argv[2]
route = "/" + route.strip("/") if route.strip("/") else "/"  # pass "wiki" (Git Bash rewrites a leading "/wiki")
prefix = sys.argv[3] if len(sys.argv) > 3 else os.path.splitext(ref)[0]
refim = Image.open(ref).convert("RGB")
W, H = refim.size
shot_path = prefix + "_shot.png"
if os.path.exists(shot_path):
    os.remove(shot_path)
subprocess.run([EDGE, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", f"--user-data-dir={tempfile.mkdtemp()}",
                f"--window-size={W},{H}", "--virtual-time-budget=6000", f"--screenshot={shot_path}",
                f"http://localhost:8123/#{route}"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
shot = Image.open(shot_path).convert("RGB")
print("shot", shot.size, "ref", refim.size)
shot = shot.crop((0, 0, W, H))
diff = ImageChops.difference(shot, refim)
Image.eval(diff, lambda v: min(255, v * 4)).save(prefix + "_diff.png")
g = diff.convert("L")
px = g.load()
tot = sum(px[x, y] for y in range(0, H, 2) for x in range(0, W, 2)) / ((W // 2) * (H // 2))
print("mean abs diff (0-255): %.3f" % tot)
cells = []
C = 96
for cy in range(0, H, C):
    for cx in range(0, W, C):
        box = g.crop((cx, cy, min(cx + C, W), min(cy + C, H)))
        h = box.histogram()
        n = sum(h)
        mean = sum(i * v for i, v in enumerate(h)) / n
        if mean > 2.0:
            cells.append((mean, cx, cy))
cells.sort(reverse=True)
print("hot cells (mean, x, y):", [(round(m, 1), x, y) for m, x, y in cells[:14]])
