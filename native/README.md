---
type: guide
title: Clara Screen helper
description: The signed Swift helper that holds Screen Recording and Accessibility for clara-ui's screen control, how to install it, and how to check it.
tags: [clara-ui, macos, screen-control]
status: active
---

# Clara Screen

`Clara Screen.app` is screen control's helper ([plan](../../docs/plans/active/screen-control.md)). It holds macOS's Screen Recording and Accessibility grants, captures windows and displays, reads accessibility trees, sends input to windows in the background, and draws each agent's cursor. Rules live in clara-ui's core, which talks to the helper over a unix socket. The wire contract is the plan's [socket protocol](../../docs/plans/active/screen-control.md#socket-protocol).

## Install and check

```sh
make screen-install                       # build, sign, (re)start under launchd, run doctor
native/clara-screen/install --no-restart  # build and sign only
"$HOME/Applications/Clara Screen.app/Contents/MacOS/clara-screen" doctor [--json]
```

- The bundle is `~/Applications/Clara Screen.app`, signed with the Developer ID under identifier `com.marcus.clara-screen`. Because the identity stays the same, both grants survive rebuilds. A different identifier or an ad-hoc signature looks like a new app to macOS and loses them.
- LaunchAgent `com.marcus.clara-screen` (`~/Library/LaunchAgents/`) runs `clara-screen serve` in Marcus's GUI session with `KeepAlive`. `serve` refuses to start outside launchd, or when another copy already answers.
- The socket (`screen.sock`, 0600), the log (`helper.log`) and any images the helper writes on its own (`shots/`, swept after an hour) are in `~/Library/Application Support/Clara Screen/`. They live on the internal disk because launchd refuses log paths on `/Volumes/Swift`.
- `doctor` checks the signature, the job, the socket, both grants, the event tap, the private symbols that background input needs, and the screen-capture approval. It restarts the helper once if Screen Recording reads as missing, since a new grant only reaches a restarted process. It also keeps the replayd approval (`ScreenCaptureApprovals.plist`) dated far ahead, so macOS 27's "requesting to bypass the system private window picker" alert does not come back. Exit status 0 means every check passed. `--no-restart` and `--no-fix` make it read-only.

## Talk to it

```sh
S="$HOME/Applications/Clara Screen.app/Contents/MacOS/clara-screen"
$S call '{"op":"hello"}'
$S call '{"op":"windows"}'
$S call '{"op":"capture","target":{"window":123},"out":"/tmp/w.jpg"}'
$S call '{"op":"ax_tree","window":123}'
$S events                                  # pushed events, one JSON line each
```

Input needs a lease that core sets with `lease_set`. The helper refuses input to any window that core has not leased.

## Layout

- `Sources/ScreenCore/`: pure logic, unit tested. It holds the protocol, geometry and shot scale, leases with Marcus's-input pauses, element refs, accessibility tree text, key plans, method choice, and the act runner behind a `Platform` adapter.
- `Sources/clara-screen/`: the macOS side. `MacPlatform` (events, AX writes, focus), `Capture` (ScreenCaptureKit), `Overlay` (cursors, outlines, the stop banner), `Watch` (lock state and the event tap), `Server` (socket), `App` (op handlers and watchers), `Doctor`.
- `Tests/ScreenCoreTests/`: a fake Mac drives the runner. The tests cover coordinate mapping across two displays, leases, stop, user yield, focus restore (in the reply and in the 2 s watch after it), the effect check, refusals and method choice. `make check` runs them as `make screen-test`, and no screen is touched.

Parts of the background-input technique, the point-click element choice, the detached accessibility actions and the cursor curve follow [Peekaboo](https://github.com/openclaw/Peekaboo) (MIT, Copyright (c) 2025 Peter Steinberger). Comments mark the borrowed parts. The MIT notice applies to them.

## Proofs on aerie

Background checks against the phase 0 test app (`~/Applications/Clara Screen Test.app`, opened with `open -g`) leave Marcus's pointer and front app alone. Phase 5 adds the proper test app, the tart VM proof and `make proof-screen`.
