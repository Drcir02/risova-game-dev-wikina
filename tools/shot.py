"""Screenshot a route of the running site (python -m http.server 8123) with headless Chrome.
usage: python tools/shot.py <route> <width> <height> <out.png>      e.g.  python tools/shot.py wiki 390 3200 wiki-mobile.png
"""
import subprocess, sys, os, tempfile
route, w, h, out = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
route = "/" + route.strip("/") if route.strip("/") else "/"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
if os.path.exists(out):
    os.remove(out)
subprocess.run([CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
                f"--user-data-dir={tempfile.mkdtemp()}", f"--window-size={w},{h}", "--virtual-time-budget=6000",
                f"--screenshot={out}", f"http://localhost:8123/#{route}"], check=True,
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print("wrote", out)
