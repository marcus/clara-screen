---
type: guide
title: Clara Screen proofs
description: The test app, the tart VM proof and the opt-in proof on aerie's own display for screen control.
tags: [clara-ui, macos, screen-control, proofs]
status: active
---

# Clara Screen proofs

`make check` covers screen control with a fixture helper and a fake Mac, and touches no screen. These proofs run the real helper, with real grants and a real display. Both are opt-in.

## Clara Screen Test

`Sources/clara-screen-test` is the target every proof drives: Alpha, Beta and Front only buttons, a Front later button that activates the app 1 s after its press (a late focus grab, as DeviceHub did), a text field (`Entry`), a slider (`Level`), a scroll view, and a magenta canvas with no accessibility that refuses first mouse. It starts behind every other window and writes each event it receives to the JSONL log named on its command line, with `active` (whether the app was in front). Proofs judge what arrived, not what was sent. The magenta canvas lets a proof find the window, or fail to find it, in a capture of the whole display.

```sh
native/clara-screen/install --test-app          # ~/Applications/Clara Screen Test.app, Developer ID signed
open -g -n -a "$HOME/Applications/Clara Screen Test.app" --args /tmp/testapp.jsonl
```

Window points, top-left of the frame including the title bar: Alpha (80, 64), Beta (210, 64), the scroll view (150, 298), the canvas (470, 263).

## The VM proof: `make proof-screen-vm`

Runs everything in a macOS guest under `tart`, so nothing appears on Marcus's screen. `vm/run` clones the golden image, boots it headless with the guest's own VNC, installs `Clara Screen.app` and the test app, writes the TCC rows for Screen Recording, Accessibility and PostEvent into the guest's system TCC.db, seeds the screen-capture approval, starts the helper under its LaunchAgent and runs `vm/proof.py`. The clone is deleted afterwards (`KEEP=1` leaves it running). About 4 minutes.

`proof.py` drives the guest's helper over ssh and plays Marcus through the guest's VNC. Each of his gestures uses a fresh VNC connection: a long-lived client sometimes gets a 1280 × 720 framebuffer on a fresh guest, and points meant for 2048 × 1536 then click the Dock. Virtualization.framework delivers VNC input as hardware events, so the helper's tap sees them as his. It checks, against the test app's log and VNC frames of the real guest display:

- background input: refusal without a lease, AX press, event click by point, typing, scroll, right click, the first-mouse canvas swallowing a background left click (`no_effect`), drags asking for the foreground, the test app never becoming active, pointer and front app untouched, the outline on the held window, and no overlay in the agent's own capture;
- a late focus grab: the test app's Front later button activates it 1 s after a background press, past the reply; the helper puts Calculator back and pushes `took_focus` (`late`, `restored`) for the lease. A click of Marcus's inside Calculator meanwhile does not stop the restore; a Command shortcut does, and the report says `user_input`;
- Marcus clicking another app does not pause the agent; clicking the held window does (`user_active`, a `user_input` event), and the agent resumes after 5 s;
- hidden apps: pixels cut out of a display capture, left out of the window list, AX, capture and input refused;
- the foreground lease: a border in the agent's colour on every display edge, not in the agent's capture, a foreground click reaching the canvas with the app in front, any pointer move of Marcus's pausing it, the border going with the lease;
- the stop key (`ctrl+opt+cmd+.`, sent as `ctrl-alt-meta-.` because this VNC server sends Alt as Command and Meta as Option): every lease ends, input and new leases are refused, the helper reports itself disarmed, re-arm brings leases back;
- lease expiry: a 2.5 s lease drives, then reads `not_leased`, and its outline goes.

Output: `verdict.json`, `checks.txt`, VNC frames (`vnc-*.png`), the agent's captures (`capture-*.jpg`), the test app's log, the helper's events and log.

Needs `tart` (`brew install openai/tools/tart`) and the golden image in `TART_HOME` (default `/Volumes/Swift/scratch/clara-ui/screen-vm/tart`, kept with a `.keep`). vncdotool and Pillow go in a venv next to it on first run. Never run `python3` in the guest over ssh: the image has no developer tools, and the stub raises an install dialog.

### Rebuilding the golden image

1. `tart clone ghcr.io/cirruslabs/macos-golden-gate-vanilla:27.2 golden` (about 30 GB, 12 minutes).
2. `tart run --recovery --no-graphics --vnc-experimental golden`, and over that VNC URL open Terminal from the Utilities menu and run `csrutil disable` with `vm/vnc.py` (`shot`, `click`, `type`, `key`), confirming its prompts (the admin password is `admin`). About 3 minutes. Shut it down.
3. Nothing else: `vm/run` does the per-run grants, because they are keyed to each build's designated requirement.

SIP must be off because the system TCC.db is otherwise read-only even to root. AppleScript that controls another app (Finder, System Events) raises an Automation prompt in the guest, so the proof sticks to `open`, `lsappinfo` and the helper.

## On aerie's display: `make proof-screen`

`background.sh` builds the test app, opens it behind Marcus's windows, and drives it through the installed helper with its own lease. It checks the same background-input list as the VM and that Marcus's pointer was never sent to a target and the test app never came forward. It touches no other app and needs no foreground. Run it only with Marcus's agreement, since the agent cursor and outline appear on his screen for a few seconds. Output goes to `/Volumes/Swift/proofs/clara-ui/<date>-screen-helper/` or the folder given.
