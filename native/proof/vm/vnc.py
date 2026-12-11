"""Drive the tart guest's VNC framebuffer only. Usage: vnc.py cmd [args] [; cmd ...]
Read the guest VNC URL from stdin. Commands: shot FILE | key KEY | type TEXT | click X Y | dclick X Y | move X Y | wait SECS"""
import sys, time
from urllib.parse import urlparse
from vncdotool import api

u = urlparse(sys.stdin.readline().strip())
# Only a tart guest's VNC on a high localhost port, never this Mac's own Screen Sharing (5900).
if u.hostname not in ("127.0.0.1", "localhost") or not u.port or u.port == 5900:
  sys.exit("vnc.py: expected a local guest VNC URL")
c = api.connect(f"{u.hostname}::{u.port}", password=u.password)
args = sys.argv[1:]
steps, cur = [], []
for a in args:
    if a == ";":
        steps.append(cur); cur = []
    else:
        cur.append(a)
if cur: steps.append(cur)
for s in steps:
    op = s[0]
    if op == "shot": c.captureScreen(s[1])
    elif op == "key": c.keyPress(s[1])
    elif op == "type":
        for ch in s[1]: c.keyPress({" ": "space", "-": "minus", ".": "period", "/": "slash"}.get(ch, ch))
    elif op == "move": c.mouseMove(int(s[1]), int(s[2]))
    elif op == "click": c.mouseMove(int(s[1]), int(s[2])); time.sleep(0.2); c.mousePress(1)
    elif op == "dclick": c.mouseMove(int(s[1]), int(s[2])); c.mousePress(1); c.mousePress(1)
    elif op == "wait": time.sleep(float(s[1]))
    time.sleep(0.3)
c.disconnect()
api.shutdown()
