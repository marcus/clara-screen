# Learnings from Freefall (`walidboulanouar/freefall`)

Comparison of [walidboulanouar/freefall](https://github.com/walidboulanouar/freefall) (MIT, reviewed 2026-12-16) against `clara-screen`, organized by implementation priority.

Freefall is an end-to-end voice + screen desktop agent (Swift macOS menu-bar app, preview Rust clients for Windows/Linux, Python brain). `clara-screen` is deliberately a headless capability, routing, and policy engine driven by any agent over CLI or stdio MCP. The items below focus on concrete improvements that fit `clara-screen`, starting with the performance and reliability items slated first.

---

## Priority 1: Performance and Runtime Reliability

### 1. Dexter-1 / VLA Stream Improvements

References:
- Freefall: `src/freefall/point/dexter.py`
- Clara Screen: `packages/core/src/capabilities/vla-backend.ts`, `native/Sources/clara-screen/WindowStream.swift`, `native/Sources/ScreenCore/FrameStream.swift`

Already in `clara-screen` (no work needed):
- Synthetic virtual cursor rendering onto cropped frames in background mode (`WindowStream.swift`), clipped to the content rect.
- `pressesTwice` step pacing (`vla-backend.ts`).
- 30 Hz closed-loop ROI magnification with black padding and out-of-ROI press guards.

Actionable improvements:
- **Test lower JPEG quality for VLA streams (`0.50` vs `0.85`).** `FrameStreamConfig` currently defaults to `jpegQuality: 0.85`. Dexter's own client and Freefall encode at `0.50`. Measuring encode time, payload bytes, and accuracy at `0.50`-`0.65` on Suite 2 slider/canvas tasks could trim per-frame latency and CPU at 30 Hz.
- **Skip redundant JPEG encoding when frame and cursor are unchanged.** Freefall uses a lightweight 256x160 luma diff (`FrameGate.swift`) to avoid re-encoding identical frames. In `WindowStream.swift`, caching or checking source frame identity plus cursor position before running `CGImageDestinationFinalize` can cut idle encode work during streaming loops.
- **VLA transport security hygiene.** Borrow Freefall's URL and egress guards in `vla-backend.ts`:
  - Refuse cleartext `ws://` to non-loopback hosts unless explicitly opted in.
  - Reject credentials in URL userinfo (`user:pass@`) before any error message can echo the URL; support `Authorization: Bearer <key>` header instead.
  - Optional pre-send `lit_bbox` guard verifying no non-black pixels exist outside the allowed ROI before a frame leaves the machine.

### 2. macOS Input, Focus, and Process-Binding Hardening

References:
- Freefall: `app/Sources/FreefallClient/ProcessIdentity+Darwin.swift`, `app/Sources/FreefallClient/Executor.swift`, `app/Sources/FreefallClient/InputTap.swift`, `app/Sources/FreefallCore/Safety.swift`, `src/freefall/safety/terminal.py`
- Clara Screen: `native/Sources/ScreenCore/Tap.swift`, `native/Sources/ScreenCore/TypeArrival.swift`, `native/Sources/ScreenCore/ValueWrite.swift`, `native/Sources/clara-screen/Watch.swift`, `native/Sources/clara-screen/MacWindows.swift`

Actionable improvements:
- **Async Chromium/Electron `AXValue` settle poll with text normalization.** Freefall polls `AXValue` every 10 ms for up to 200 ms (`axTypeSettleTimeout`) after writing `kAXSelectedTextAttribute`, normalizing `\r\n` -> `\n` and `\u{00A0}` (NBSP) -> space, before falling back to key events. Adopting this avoids premature fallback and duplicate text insertion in slow `contenteditable` fields (and avoids unnecessary retry overhead).
- **PID + kernel start-time identity (`ProcessIdentity`).** A 15-line `sysctl(CTL_KERN, KERN_PROC, KERN_PROC_PID)` read of `kp_proc.p_starttime` binds leases, background targeting, and capture to a specific process instance so PID reuse cannot cross app boundaries.
- **Release held mouse button at `pressedAt` on abort.** Recording the press origin (`pressedAt`) and releasing there on stop/kill-switch mid-drag prevents accidental drops onto unrelated windows or targets when a drag is interrupted.
- **Remapper-safe `flagsChanged` filtering and assistive pointer tolerance.**
  - Strip side-specific and coalescing modifier bits and ignore `flagsChanged` events whose effective modifier state did not change (prevents Karabiner-Elements and similar remappers from causing false user-takeover interrupts on app switches).
  - Add an optional `assistive` pointer tolerance mode (e.g. require 48 pt straight-line travel within 0.5 s) so head-pointers, eye-trackers, and gamepads do not repeatedly abort foreground leases.
- **Terminal typeahead flush (`tcflush(TCIFLUSH)`).** Flush pending stdin before any interactive CLI confirmation prompt so buffered keystrokes (or agent typing while the terminal was focused) cannot auto-approve a prompt.

---

## Priority 2: Internationalization and Security Hardening

### 3. Layout-Aware Keyboard Shortcuts (`UCKeyTranslate`)

References:
- Freefall: `app/Sources/FreefallClient/KeyboardLayout.swift`
- Clara Screen: `native/Sources/ScreenCore/Keys.swift`

Current gap:
- `Keys.swift` hardcodes US ANSI virtual keycodes (`"a": 0`, `"q": 12`). On AZERTY keyboards, keycode `0` is `q`, so `cmd+a` sends `cmd+q` and quits the app. ISO punctuation (`=`, `/`, `[`, `]`, `` ` ``) also maps to wrong positions or requires Shift/Option layers.

Approach:
- Resolve single-character keys through Carbon's `TISCopyCurrentKeyboardLayoutInputSource` + `UCKeyTranslate` across unshifted, Shift, Option, and Shift+Option layers.
- Probe main keyboard keycodes (`0...50`, `93`, `94`) before keypad/extended codes (`65..<128`) so keypad keys do not shadow shifted punctuation.
- Merge `TISCopyCurrentASCIICapableKeyboardLayoutInputSource` as a fallback for non-Latin layouts (e.g. Cyrillic) so Latin shortcuts like `cmd+c` and `cmd+l` still work.
- Refresh the cached lookup table exclusively on the main thread on `kTISNotifySelectedKeyboardInputSourceChanged`, and read it behind a lock from worker queues.

### 4. Fail-Closed Password Field Masking in Screenshots

References:
- Freefall: `app/Sources/FreefallClient/SecureFieldMask.swift`
- Clara Screen: `native/Sources/clara-screen/Capture.swift`, `native/Sources/clara-screen/MacAX.swift`, `native/Sources/clara-screen/MacWindows.swift`

Current gap:
- `clara-screen` hides password manager apps by bundle ID, never reads `AXValue` or selection on `AXSecureTextField`, and suppresses `ChangeLog` while focused on one. However, `Capture.swift` does not black out secure-field bounding boxes in rendered pixels (such as an unmasked "show password" field in a browser or native login sheet).

Approach:
- Before encoding a screenshot, inspect the focused element (with a short per-app AX messaging timeout, ~80 ms, never mutating the system-wide element) and black out secure field rects.
- Fail closed (hold or refuse the capture) when Accessibility is unavailable, the focus check fails/times out, secure field bounds are missing/non-finite, or `IsSecureEventInputEnabled()` is true during fallback.
- Two macOS gotchas documented in Freefall:
  - Dispatch own-process (`pid == getpid()`) AX scans on the main thread to avoid deadlocking SwiftUI's AX lock.
  - If system-wide `kAXFocusedApplicationAttribute` returns `kAXErrorCannotComplete`, only fall back to the frontmost app when no other process owns a window above it, verifying system non-focus owners (`Dock`, `SystemUIServer`, `Control Center`, `WindowServer`) by `proc_pidpath` against sealed `/System/Library/...` paths (rejecting `/System/Volumes/`).
- Caveat: Freefall notes its Chromium `AXWebArea` caret-probing path has not been verified on a real Mac yet; validate live against Safari, Chrome, and Electron before relying on it.

---

## Priority 3: Contributor Ergonomics and Testing

### 5. Local Dev Signing and Offline Fixture App

References:
- Freefall: `app/scripts/local-identity.sh`, `app/Sources/FixtureApp/main.swift`

- **Stable self-signed local signing identity:** A ~70-line script creating a machine-local code-signing certificate in a dedicated keychain (`set-key-partition-list -S apple-tool:,apple:`) keeps Screen Recording and Accessibility TCC grants alive across local source rebuilds without needing a Developer ID.
- **In-repo `FixtureApp`:** A minimal native Swift app inside the package allows deterministic background click/type/readback E2E tests in CI without touching user apps or stealing focus.

---

## Notes for Broader Clara Stack (Outside `clara-screen`)

- **Guide / annotate-only overlay mode (`DrawLayer.swift`):** Zero-actuation overlay mode (`point`, `circle`, `arrow`, `highlight`, numbered `step` badges) stamped with an app mark so annotations cannot impersonate native macOS UI.
- **VAD steady-noise escape (`audio/vad.py`):** Ends an utterance if audio stays steady (within 6 dB) and at least 10 dB below peak speech for 750 ms, then raises the adaptive noise floor. Prevents steady fan noise from stalling energy VAD without clipping trailing words.
- **Busy-screen animated-region suppression (`FrameGate.swift` + `brain/loop.py`):** Dropping frames whose changed bounding box stays inside an already-changing region while the AX element table is unchanged cut model frames by ~30-40% on screens with videos, tickers, or animated ads.
- **Local-keeps-everything-local egress invariant (`safety/egress.py`):** Selecting a local model automatically disables cloud STT and cloud decider defaults even when API keys exist in the environment, and refuses caller-requested provider overrides outside an allowlist.
- **Cross-platform reference (`clients/` in Rust):** Shared OS-neutral Rust core with fakeable OS traits (X11 Composite+Damage+AT-SPI, Wayland ScreenCast+RemoteDesktop+GlobalShortcuts portals, Win32) so every OS crate unit-tests on macOS.

---

## What Not to Copy (Where `clara-screen` Is Stronger)

- **Keep capabilities decoupled from the planner loop.** Freefall's Python brain, line-streaming command grammar, separate decider LLM, and ~1,700 lines of shell regex denylists (`safety/gate.py`) add complexity and fragility. `clara-screen`'s CLI/MCP + policy/lease ports for any frontier agent are cleaner.
- **Dynamic system-shortcut detection.** `clara-screen`'s `SystemShortcuts.swift` reads the Mac's live registered shortcuts instead of a hardcoded list.
- **Multi-agent leases and real-app evals.** Per-window leases, separate foreground leases, and our real 10-app + Suite 2 evals are stronger than Freefall's single-app Private mode and synthetic stub benchmarks.
