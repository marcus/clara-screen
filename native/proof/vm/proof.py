"""Screen-control proof inside the tart guest. Drives the guest's helper over ssh, plays Marcus through the guest's
VNC (the hardware input path, so the helper's event tap sees it as his), and judges by the test app's own log.

  proof.py --ip IP --vnc vnc://:pw@127.0.0.1:port --out DIR

Sections: background input, Marcus elsewhere, user yield, hidden apps, the foreground lease and its border, the stop
key, lease expiry. Writes DIR/verdict.json, DIR/checks.txt, VNC frames and the logs."""
import argparse, io, json, os, shlex, subprocess, sys, time
from urllib.parse import urlparse

from PIL import Image
from vncdotool import api

ap = argparse.ArgumentParser()
ap.add_argument("--ip", required=True)
ap.add_argument("--vnc", required=True)
ap.add_argument("--out", required=True)
a = ap.parse_args()
os.makedirs(a.out, exist_ok=True)
HERE = os.path.dirname(os.path.abspath(__file__))
S = '~/Applications/"Clara Screen.app"/Contents/MacOS/clara-screen'
TEST = "com.marcus.clara-screen-test"
AGENT = {"id": "proof", "name": "Proof", "colour": "#00e5ff"}
CYAN = (0, 229, 255)
results = []
notes = []


def ssh(cmd, input=None, check=True):
  env = dict(os.environ, SSH_ASKPASS=os.path.join(HERE, "askpass.sh"), SSH_ASKPASS_REQUIRE="force")
  r = subprocess.run(["ssh", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR",
                      f"admin@{a.ip}", cmd], input=input, capture_output=True, env=env)
  if check and r.returncode != 0 and not r.stdout:
    raise RuntimeError(f"ssh {cmd!r}: {r.stderr.decode()}")
  return r.stdout


def call(**req):
  out = ssh(f"{S} call {shlex.quote(json.dumps(req))}", check=False).decode().strip()
  try:
    return json.loads(out.splitlines()[-1])
  except Exception:
    return {"ok": False, "error": "unparsed", "detail": out}


def check(name, ok, detail=None):
  results.append({"check": name, "ok": bool(ok), "detail": detail})
  print(("ok   " if ok else "FAIL ") + name + ("" if ok or detail is None else f"  ({json.dumps(detail)[:300]})"), flush=True)


def testlog():
  return [json.loads(l) for l in ssh("cat ~/testapp.jsonl 2>/dev/null", check=False).decode().splitlines() if l.strip()]


def events():
  return [json.loads(l) for l in ssh("cat ~/events.jsonl 2>/dev/null", check=False).decode().splitlines() if l.startswith("{")]


def front():
  return ssh("lsappinfo info -only bundleid \"$(lsappinfo front)\"").decode().split('"')[-2]


def pointer():
  js = 'ObjC.import("AppKit"); var p=$.NSEvent.mouseLocation; Math.round(p.x)+","+Math.round(p.y)'
  return ssh(f"osascript -l JavaScript -e {shlex.quote(js)}").decode().strip()


def since(t):
  return [e for e in testlog() if e["t"] >= t]


# The VNC client: Marcus's hands. Framebuffer pixels are guest points times the display scale.
u = urlparse(a.vnc)
# Only the guest's own VNC (tart's Virtualization server on a high localhost port), never this Mac's Screen Sharing.
if u.hostname not in ("127.0.0.1", "localhost") or not u.port or u.port == 5900:
  sys.exit(f"proof: {a.vnc} is not a tart guest's VNC URL")


class Hands:
  """Marcus's mouse and keys, each gesture on a fresh connection. A long-lived vncdotool client sometimes gets a
  1280 x 720 framebuffer on a fresh guest, so points meant for 2048 x 1536 clamp to the bottom edge and click the Dock."""
  def gesture(self, f):
    c = api.connect(f"{u.hostname}::{u.port}", password=u.password)
    try:
      f(c)
      time.sleep(0.1)
    finally:
      c.disconnect()

  def click(self, x, y):
    self.gesture(lambda c: (c.mouseMove(x, y), c.mousePress(1)))

  def moves(self, *points):
    self.gesture(lambda c: [c.mouseMove(x, y) for x, y in points])

  def keyPress(self, key):
    self.gesture(lambda c: c.keyPress(key))


vnc = Hands()


def frame(name):
  # A fresh connection per frame: on a newly booted guest a long-lived vncdotool client kept refreshing only the
  # top-left 1280 x 720 px of the 2048 x 1536 framebuffer, so later frames were stale outside that corner.
  path = os.path.join(a.out, f"vnc-{name}.png")
  time.sleep(0.5)
  c = api.connect(f"{u.hostname}::{u.port}", password=u.password)
  try:
    c.captureScreen(path)
  finally:
    c.disconnect()
  return Image.open(path).convert("RGB")


def above(w, other):
  """Whether window w is in front of window other (window list is front to back)."""
  ids = [x["window"] for x in call(op="windows").get("windows", [])]
  return w in ids and other in ids and ids.index(w) < ids.index(other)


def near(px, want, tol=60):
  return all(abs(p - w) <= tol for p, w in zip(px, want))


def guest_capture(name, **target):
  out = f"/Users/admin/proof/{name}.jpg"
  r = call(op="capture", out=out, **target)
  if r.get("ok"):
    data = ssh(f"cat {shlex.quote(out)}")
    open(os.path.join(a.out, f"capture-{name}.jpg"), "wb").write(data)
    r["image"] = Image.open(io.BytesIO(data)).convert("RGB")
  return r


def magenta(img):
  return sum(1 for p in img.getdata() if p[0] > 220 and p[1] < 40 and p[2] > 220)


def lease(window, ms=60000, lid="proof"):
  return call(op="lease_set", lease=lid, window=window, agent=AGENT, expires=int(time.time() * 1000) + ms)


def act(window, kind, lid="proof", **kw):
  return call(op="act", act=kind, window=window, lease=lid, **kw)


def ref(tree, role, name):
  for line in tree.splitlines():
    parts = line.strip().split(" ", 2)
    if len(parts) == 3 and parts[1] == role and parts[2].startswith(f'"{name}"'):
      return parts[0]
  return None


def finish():
  """Pull the guest's logs and write the verdict on any exit, crash included, before run deletes the VM."""
  for name, cmd in [("testapp.jsonl", "cat ~/testapp.jsonl"), ("events.jsonl", "cat ~/events.jsonl"),
                    ("helper.log", "cat ~/Library/'Application Support'/'Clara Screen'/helper.log")]:
    try:
      open(os.path.join(a.out, name), "w").write(ssh(cmd, check=False).decode())
    except Exception as e:
      print(f"proof: could not fetch {name}: {e}")
  passed = sum(r["ok"] for r in results)
  json.dump({"passed": passed, "total": len(results), "checks": results, "notes": notes}, open(os.path.join(a.out, "verdict.json"), "w"), indent=1)
  open(os.path.join(a.out, "checks.txt"), "w").write("".join(("ok   " if r["ok"] else "FAIL ") + r["check"] + "\n" for r in results))
  print(f"{passed}/{len(results)} checks passed")


import atexit
atexit.register(finish)

# --- setup ------------------------------------------------------------------------------------------------------
hello = call(op="hello")
check("helper answers with both grants, no clicks in the guest", hello.get("grants") == {"ax": True, "screen": True}, hello)
scale = hello["displays"][0]["scale"]
ssh("pkill -x clara-screen-test; rm -f ~/testapp.jsonl ~/events.jsonl; mkdir -p ~/proof", check=False)
# No AppleScript to other apps here: each would raise an Automation prompt in the guest.
ssh(f"nohup {S} events > ~/events.jsonl 2>&1 < /dev/null &", check=False)
ssh("open -a Calculator", check=False)
time.sleep(1.5)
ssh("open -g -n -a ~/Applications/'Clara Screen Test.app' --args ~/testapp.jsonl")
for _ in range(40):
  if testlog():
    break
  time.sleep(0.25)
launch = testlog()[0]
W = launch["window"]
wins = call(op="windows")["windows"]
tw = next(w for w in wins if w["window"] == W)
fr = tw["frame"]
calc = next((w for w in wins if w["bundle"] == "com.apple.calculator"), None)
json.dump({"hello": hello, "windows": wins}, open(os.path.join(a.out, "setup.json"), "w"), indent=1)
check("test app launched behind, not active", not launch["active"] and front() == "com.apple.calculator", {"front": front()})

# --- 1. background input ------------------------------------------------------------------------------------------
p0, f0 = pointer(), front()
t0 = time.time()
tree = call(op="ax_tree", window=W)
check("ax_tree reads the test window", tree.get("ok") and "Alpha" in tree.get("text", ""), tree)
open(os.path.join(a.out, "ax-tree.txt"), "w").write(tree.get("text", ""))
alpha, field = ref(tree["text"], "AXButton", "Alpha"), ref(tree["text"], "AXTextField", "Entry")
r = act(W, "press", target={"ref": alpha})
check("input without a lease is refused (not_leased)", r.get("error") == "not_leased", r)
check("lease_set on the test window", lease(W).get("ok"))
# Other apps' windows in front of the test window and overlapping it (what the helper itself counts for raised).
def overlaps(f, g):
  return f["x"] < g["x"] + g["width"] and g["x"] < f["x"] + f["width"] and f["y"] < g["y"] + g["height"] and g["y"] < f["y"] + f["height"]
behind = [x["window"] for x in call(op="windows")["windows"] if x["window"] != W and x["onscreen"] and overlaps(x["frame"], fr)]
behind = [x for x in behind if above(x, W)]
raised = {}
def watch(name, r):
  raised[name] = [x for x in behind if above(W, x)]
  return r
r1 = watch("press", act(W, "press", target={"ref": alpha}))
slider = ref(tree["text"], "AXSlider", "Level")
slider_set = act(W, "set_value", target={"ref": slider}, text="67")
slider_tree = call(op="ax_tree", window=W, fresh=True)
check("background AX set changed the slider to exactly 67", slider_set.get("method_used") == "ax"
      and 'AXSlider "Level" value="67"' in slider_tree.get("text", ""), slider_set)
t2a = time.time()
r2 = watch("event click", act(W, "click", target={"point": {"x": 210, "y": 64}}, method="event"))   # Beta, by point
t2b = time.time()
r3 = watch("type", act(W, "type", target={"ref": field}, text="hello clara"))
r4 = watch("scroll", act(W, "scroll", target={"point": {"x": 150, "y": 298}}, dy=5))   # dy > 0 scrolls down
r5 = watch("right click", act(W, "click", target={"point": {"x": 470, "y": 263}}, button="right"))
r6 = watch("canvas click", act(W, "click", target={"point": {"x": 470, "y": 263}}, method="event"))   # refuses first mouse
r7 = watch("drag", act(W, "drag", target={"point": {"x": 400, "y": 200}}, to={"point": {"x": 500, "y": 300}}))
time.sleep(0.6)
ev = since(t0)
kinds = [e["kind"] for e in ev]
json.dump([r1, r2, r3, r4, r5, r6, r7], open(os.path.join(a.out, "background-replies.json"), "w"), indent=1)
check("AX press arrived (alpha)", r1.get("ok") and "alpha" in kinds, r1)
check("event click by point arrived (beta) with the window attached",
      r2.get("ok") and "beta" in kinds and any(e["kind"] == "nsevent" and e.get("type") == 1 and e.get("hasWindow") and t2a <= e["t"] <= t2b for e in ev), r2)
check("typed text arrived", any(e["kind"] == "text" and e.get("value") == "hello clara" for e in ev), r3)
check("scroll moved the view down", any(e["kind"] == "scroll" and e["y"] > 0 for e in ev), r4)
check("right click reached the canvas", "canvas_right" in kinds, r5)
check("first-mouse canvas swallowed the left click and it read no_effect", "canvas_down" not in kinds and r6.get("effect") == "no_effect", r6)
check("drag asks for the foreground", r7.get("error") == "needs_foreground", r7)
check("the test app never became active", not any(e.get("active") for e in ev) and "became_active" not in kinds)
# Observed, not judged: on a freshly booted guest the first event click into the fresh app makes AppKit order its
# window over Calculator and Finder without activating it; warm guests mostly do not. What is judged is the report.
notes.append({"note": "windows the held window was raised over, per action", "raised": raised})
print("note raised over: " + json.dumps(raised), flush=True)
replies = dict(zip(raised.keys(), [r1, r2, r3, r4, r5, r6, r7]))
prev = []
unreported = []
for name, over in raised.items():
  if set(over) - set(prev) and replies[name].get("raised") is not True:
    unreported.append(name)
  prev = over
if any(raised.values()):
  check("a background action that raised the window says raised: true", not unreported, {"unreported": unreported, "raised": raised})
else:
  notes.append({"note": "no raise happened this run, so raised reporting was not exercised"})
check("pointer and front app untouched", pointer() == p0 and front() == f0, {"pointer": [p0, pointer()], "front": [f0, front()]})
shot = frame("background-outline")
def outline_column(img):
  # Below the window's bottom edge, right of Calculator and below Finder's window: the outline is never covered here.
  x = fr["x"] + fr["width"] / 2 + 80
  return [img.getpixel((int(x * scale), int((fr["y"] + fr["height"] + dy) * scale))) for dy in range(-4, 9)]
col = outline_column(shot)
check("the held window wears the agent's outline on the real display", any(near(p, CYAN) for p in col), col)
# The agent's view of the same spot: a display capture at full size, where the outline would be if captures saw it.
cap = guest_capture("display-with-outline", target={"display": 1}, edge=1024 * int(scale))
csc = cap["image"].width / 1024 if cap.get("ok") else 1
ccol = [cap["image"].getpixel((int((fr["x"] + fr["width"] / 2 + 80) * csc), int((fr["y"] + fr["height"] + dy) * csc))) for dy in range(-4, 9)] if cap.get("ok") else []
check("the outline is not in the agent's own capture of the display", cap.get("ok") and not any(near(p, CYAN, 40) for p in ccol), ccol)

# --- 1b. an app that comes forward after the reply (td-f50775) -----------------------------------------------------
# "Front later" activates the test app 1 s after its press, as DeviceHub did after its Closed press.
later = ref(tree["text"], "AXButton", "Front later")
check("the test app has its Front later button", later is not None, tree.get("text", "")[:400])
f0 = front()
t4 = time.time()
r = act(W, "press", target={"ref": later})
time.sleep(2.8)
ev4 = since(t4)
late = [e for e in events() if e.get("event") == "took_focus" and e.get("window") == W]
check("the late activation happened after the reply", r.get("ok") and r.get("took_focus") is False and any(e["kind"] == "front_later_activated" for e in ev4), {"reply": r, "events": ev4[-4:]})
check("the helper put Marcus's front app back", front() == f0, {"front": front(), "was": f0})
check("and pushed took_focus (late, restored) for the agent's lease",
      len(late) == 1 and late[0].get("late") is True and late[0].get("restored") is True and late[0].get("lease") == "proof", late)
# Marcus clicks in his own front app (Calculator) meanwhile: that cannot bring another app forward, so focus goes back.
t5 = time.time()
r = act(W, "press", target={"ref": later})
if calc:
  cf = calc["frame"]
  vnc.click(int((cf["x"] + 60) * scale), int((cf["y"] + 200) * scale))
time.sleep(2.8)
late2 = [e for e in events() if e.get("event") == "took_focus" and e.get("window") == W]
check("a click of Marcus's inside his own front app does not stop the restore",
      r.get("ok") and front() == f0 and len(late2) == 2 and late2[-1].get("restored") is True, {"front": front(), "events": late2})
# A Command shortcut of his meanwhile could have switched apps: the grab is left in front, and the agent still hears.
r = act(W, "press", target={"ref": later})
time.sleep(0.3)
vnc.keyPress("alt-c")   # this VNC server sends Alt as Command (flags 0x100000); Copy in Calculator
time.sleep(2.5)
late3 = [e for e in events() if e.get("event") == "took_focus" and e.get("window") == W]
check("with Marcus's shortcut in between, the late activation is left in front and reported as such",
      r.get("ok") and front() == TEST and len(late3) == 3 and late3[-1].get("restored") is False and late3[-1].get("user_input") is True,
      {"front": front(), "events": late3})
ssh("open -a Calculator", check=False)
time.sleep(1)

# --- 2. Marcus works elsewhere; then in the held window -------------------------------------------------------------
check("Calculator is there for Marcus to click", calc is not None)
if calc:
  cf = calc["frame"]
  vnc.click(int((cf["x"] + 60) * scale), int((cf["y"] + 200) * scale))
  time.sleep(0.4)
  t1 = time.time()
  r = act(W, "press", target={"ref": alpha})
  check("Marcus clicking another app does not pause the agent", r.get("ok") and any(e["kind"] == "alpha" for e in since(t1)), r)
# Marcus clicks into the held window (on the scroll view): the agent yields.
vnc.click(int((fr["x"] + 150) * scale), int((fr["y"] + 298) * scale))
time.sleep(0.3)
r = act(W, "press", target={"ref": alpha})
check("Marcus clicking the held window pauses the agent (user_active)", r.get("error") == "user_active", r)
check("core hears about it (user_input event for the window)",
      any(e.get("event") == "user_input" and e.get("window") == W for e in events()), events()[-3:])
time.sleep(5.5)
t2 = time.time()
r = act(W, "press", target={"ref": alpha})
check("after 5 s without his input the agent resumes", r.get("ok") and any(e["kind"] == "alpha" for e in since(t2)), r)

# --- 3. hidden apps -----------------------------------------------------------------------------------------------
time.sleep(2.5)   # let the last action's focus watch end: an app coming forward within 2 s of it reads as a grab
ssh("open -a ~/Applications/'Clara Screen Test.app'", check=False)   # in front, fully visible, so it is on the display
time.sleep(1)
seen = guest_capture("display-open", target={"display": 1}, edge=1024, hidden_bundles=[])
hid = guest_capture("display-hidden", target={"display": 1}, edge=1024, hidden_bundles=[TEST])
check("hidden app's pixels are cut out of a display capture",
      seen.get("ok") and hid.get("ok") and magenta(seen["image"]) > 5000 and magenta(hid["image"]) == 0,
      {"open": magenta(seen["image"]) if seen.get("ok") else seen, "hidden": magenta(hid["image"]) if hid.get("ok") else hid})
lw = call(op="windows", hidden_bundles=[TEST])
check("hidden app is left out of the window list", not any(w["bundle"] == TEST for w in lw.get("windows", [])))
r = call(op="ax_tree", window=W, hidden_bundles=[TEST])
check("hidden app's accessibility tree is refused", r.get("error") == "hidden_app", r)
r = call(op="capture", target={"window": W}, hidden_bundles=[TEST])
check("hidden app's window capture is refused", r.get("error") == "hidden_app", r)
r = act(W, "press", target={"ref": alpha}, hidden_bundles=[TEST])
check("input to a hidden app is refused at the moment of action", r.get("error") == "hidden_app", r)
call(op="windows", hidden_bundles=[])
ssh("open -a Calculator", check=False)
time.sleep(1)

# --- 4. foreground lease and its border ---------------------------------------------------------------------------
lease(W)
r = call(op="lease_set", lease="proof-fg", foreground=True, agent=AGENT, expires=int(time.time() * 1000) + 120000)   # the plan's cap; VNC grabs can take 20 s
check("foreground lease granted", r.get("ok"), r)
time.sleep(0.6)
img = frame("foreground-border")
edges = [img.getpixel((4, img.height // 2)), img.getpixel((img.width - 5, img.height // 2)), img.getpixel((img.width // 2, img.height - 5))]
check("a border in the agent's colour runs round the display", all(near(p, CYAN) for p in edges), edges)
cap = guest_capture("display-during-foreground", target={"display": 1}, edge=1024)
check("the border is not in the agent's own capture", cap.get("ok") and not near(cap["image"].getpixel((2, cap["image"].height // 2)), CYAN, 40))
t3 = time.time()
r = act(W, "click", target={"point": {"x": 470, "y": 263}}, method="foreground")
time.sleep(0.5)
ev = since(t3)
check("a foreground click reaches the first-mouse canvas, with the app in front",
      r.get("ok") and any(e["kind"] == "canvas_down" and e["active"] for e in ev), {"reply": r, "events": ev[-4:]})
vnc.moves((int(20 * scale), int(20 * scale)), (int(40 * scale), int(30 * scale)))
time.sleep(0.3)
r = act(W, "click", target={"point": {"x": 470, "y": 263}}, method="foreground")
check("any move of Marcus's pauses foreground input (user_active)", r.get("error") == "user_active", r)
call(op="lease_clear", lease="proof-fg")
time.sleep(0.6)
img = frame("foreground-cleared")
check("the border goes when the foreground lease ends", not near(img.getpixel((4, img.height // 2)), CYAN, 40))
time.sleep(5.5)

# --- 5. stop key ---------------------------------------------------------------------------------------------------
check("lease before the stop key", lease(W).get("ok"))
vnc.keyPress("ctrl-alt-meta-.")   # this VNC server sends Alt as Command and Meta as Option
time.sleep(0.8)
ev = events()
check("the stop key reaches the helper's tap", any(e.get("event") == "stop_key" and e.get("reason") == "stop_key" for e in ev), ev[-3:])
r = act(W, "press", target={"ref": alpha})
check("input after the stop key is refused (stopped)", r.get("error") == "stopped", r)
r = lease(W)
check("no new lease while stopped", r.get("error") == "stopped", r)
frame("stopped-banner")
r = call(op="hello")
check("the helper reports itself disarmed", r.get("armed") is False, r)
r = call(op="arm")
check("re-arm works and leases come back", r.get("armed") is True and lease(W).get("ok"), r)

# --- 6. lease expiry -----------------------------------------------------------------------------------------------
call(op="lease_clear", lease="proof")
t_short = time.time()
r = lease(W, ms=20000, lid="short")   # long enough for a slow VNC grab while it holds
r1 = act(W, "press", target={"ref": alpha}, lid="short")
check("a short lease drives", r.get("ok") and r1.get("ok"), [r, r1])
col = outline_column(frame("short-lease"))
check("the short lease draws its outline", any(near(p, CYAN) for p in col), col)
time.sleep(max(0, t_short + 21.5 - time.time()))
r2 = act(W, "press", target={"ref": alpha}, lid="short")
check("after expiry the lease is gone (not_leased)", r2.get("error") == "not_leased", r2)
img = frame("after-expiry")
col = outline_column(img)
check("the outline goes with the lease", not any(near(p, CYAN, 40) for p in col), col)

# --- done -----------------------------------------------------------------------------------------------------------
api.shutdown()
sys.exit(0 if results and all(r["ok"] for r in results) else 1)   # finish() writes the verdict
