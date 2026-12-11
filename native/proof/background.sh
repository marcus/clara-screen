#!/usr/bin/env bash
# Background proof on the real display (make proof-screen): the installed helper drives Clara Screen Test behind
# other windows and the test app's own log shows what arrived. Marcus's pointer and front app must be unchanged.
# Opt-in, touches no other app. Install the test app first with native/clara-screen/install --test-app.
# Usage: native/clara-screen/proof/background.sh [proof-dir]
set -euo pipefail
S="$HOME/Applications/Clara Screen.app/Contents/MacOS/clara-screen"
T="$HOME/Applications/Clara Screen Test.app"
out=${1:-/Volumes/Swift/proofs/clara-ui/$(date +%F)-screen-helper}
mkdir -p "$out"
log="$HOME/Library/Application Support/Clara Screen/testapp-proof.jsonl"
rm -f "$log"
ptr() { osascript -l JavaScript -e 'ObjC.import("AppKit"); var p=$.NSEvent.mouseLocation; Math.round(p.x)+","+Math.round(p.y)'; }
front() { lsappinfo info -only bundleid "$(lsappinfo front)" | grep -o '"[^"]*"' | head -1; }
call() { "$S" call "$1"; }

p0=$(ptr); f0=$(front)
open -g -n -a "$T" --args "$log"
for _ in $(seq 1 40); do [ -s "$log" ] && break; sleep 0.25; done
w=$(python3 -c 'import json,sys; print(json.loads(open(sys.argv[1]).readline())["window"])' "$log")
tpid=$(python3 -c 'import json,sys; print(json.loads(open(sys.argv[1]).readline())["pid"])' "$log")
trap 'kill "$tpid" 2>/dev/null || true; call "{\"op\":\"lease_clear\",\"lease\":\"proof\"}" >/dev/null 2>&1 || true' EXIT
exp=$(python3 -c 'import time; print(int(time.time()*1000)+120000)')
{
  call "{\"op\":\"capture\",\"target\":{\"window\":$w},\"out\":\"$HOME/Library/Application Support/Clara Screen/shots/proof.jpg\"}"
  call "{\"op\":\"ax_tree\",\"window\":$w}"
  call "{\"op\":\"act\",\"act\":\"click\",\"window\":$w,\"lease\":\"proof\",\"target\":{\"ref\":\"e1\"}}" || true
  call "{\"op\":\"lease_set\",\"lease\":\"proof\",\"window\":$w,\"agent\":{\"id\":\"proof\",\"name\":\"Proof\",\"colour\":\"#7c5cff\"},\"expires\":$exp}"
  call "{\"op\":\"act\",\"act\":\"press\",\"window\":$w,\"lease\":\"proof\",\"target\":{\"ref\":\"e1\"}}"
  call "{\"op\":\"act\",\"act\":\"click\",\"window\":$w,\"lease\":\"proof\",\"target\":{\"point\":{\"x\":210,\"y\":64}},\"method\":\"event\"}"
  call "{\"op\":\"act\",\"act\":\"type\",\"window\":$w,\"lease\":\"proof\",\"target\":{\"ref\":\"e4\"},\"text\":\"hello clara\"}"
  call "{\"op\":\"act\",\"act\":\"scroll\",\"window\":$w,\"lease\":\"proof\",\"target\":{\"point\":{\"x\":150,\"y\":298}},\"dy\":5}"
  call "{\"op\":\"act\",\"act\":\"click\",\"window\":$w,\"lease\":\"proof\",\"target\":{\"point\":{\"x\":470,\"y\":263}},\"button\":\"right\"}"
  call "{\"op\":\"act\",\"act\":\"click\",\"window\":$w,\"lease\":\"proof\",\"target\":{\"point\":{\"x\":470,\"y\":263}}}"
  call "{\"op\":\"act\",\"act\":\"drag\",\"window\":$w,\"lease\":\"proof\",\"target\":{\"point\":{\"x\":400,\"y\":200}},\"to\":{\"point\":{\"x\":500,\"y\":300}}}" || true
} > "$out/replies.jsonl" 2>&1
sleep 0.5
cp "$log" "$out/testapp.jsonl"
cp "$HOME/Library/Application Support/Clara Screen/shots/proof.jpg" "$out/testapp.jpg"   # the helper itself never writes to Swift
p1=$(ptr); f1=$(front)
python3 - "$out" "$p0" "$p1" "$f0" "$f1" "$S" <<'PY'
import json, sys
out, p0, p1, f0, f1 = sys.argv[1:6]
ev = [json.loads(l) for l in open(out + "/testapp.jsonl")]
rep = [json.loads(l) for l in open(out + "/replies.jsonl")]
kinds = [e["kind"] for e in ev]
frame = rep[0]["frame"]
mainh = json.loads(__import__("subprocess").check_output([sys.argv[6], "call", '{"op":"hello"}']))["displays"][0]["frame"]["height"]
# osascript reports Cocoa points (bottom-left origin); convert to global top-left.
pt = lambda s: (float(s.split(",")[0]), mainh - float(s.split(",")[1]))
targets = [(frame["x"] + x, frame["y"] + y) for (x, y) in [(210, 64), (150, 298), (470, 263), (400, 200)]]
checks = {
  "unleased input refused": rep[2].get("error") == "not_leased",
  "AX press arrived (alpha)": "alpha" in kinds,
  "event click by point arrived (beta)": "beta" in kinds,
  "event click arrived in the window": any(e["kind"] == "nsevent" and e.get("type") == 1 and e.get("hasWindow") for e in ev),
  "typed text arrived": any(e["kind"] == "text" and e.get("value") == "hello clara" for e in ev),
  "scroll moved the view down": any(e["kind"] == "scroll" and e["y"] > 0 for e in ev),
  "right click reached the canvas": "canvas_right" in kinds,
  "first-mouse canvas swallowed the left click, reported no_effect": "canvas_down" not in kinds and rep[9].get("effect") == "no_effect",
  "drag asked for the foreground": rep[10].get("error") == "needs_foreground",
  "the test app never became active": not any(e.get("active") for e in ev),
  # Marcus may move his own mouse during the run, so the check is that the pointer was never sent to a target:
  # background input posts nothing to the HID stream and never warps.
  "pointer never sent to a target": not any(abs(px - tx) < 3 and abs(py - ty) < 3 for (px, py) in [pt(p1)] for (tx, ty) in targets),
  # Marcus may switch apps himself during the run; what the helper must never do is bring the target forward.
  "the test app never came to the front": "clara-screen-test" not in f1 and not any(r.get("took_focus") for r in rep),
}
for k, v in checks.items(): print(("ok   " if v else "FAIL ") + k)
json.dump({"checks": checks, "pointer": [p0, p1], "front": [f0, f1]}, open(out + "/verdict.json", "w"), indent=1)
sys.exit(0 if all(checks.values()) else 1)
PY
