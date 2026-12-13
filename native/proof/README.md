# Native proofs

These opt-in checks drive real windows. For the ordinary test suite, use `make check` from the repository root.

## Workflow lab

The [workflow lab](lab/README.md) has a fresh-agent timing check, a disposable
Finder and TextEdit editing benchmark, and a separate signed-helper Preview
navigation check. Run `make lab-test` for their offline controls. The lab does
not use the legacy VM grant scripts.

## Disposable macOS guest

Use an isolated Tart guest with no personal accounts. The harness expects a local image named `golden` in `TART_HOME` (default `~/.tart`), a logged-in `admin` GUI session, SSH and passwordless sudo in the guest. Set `CLARA_SCREEN_VM_GOLDEN` for another image name. The image is not distributed here.

The guest must already support the test harness writing TCC records and capture approvals. It assumes SIP is off **in that guest only**. Never run the grant scripts on a personal Mac. The SSH transport skips host key verification, so use only a trusted, isolated network. Prefer a guest-specific SSH key. If necessary, set `CLARA_SCREEN_VM_PASSWORD_FILE` to a private file outside the checkout containing only the disposable guest password.

The host needs Tart with VNC support, Python 3, a Swift toolchain and a [signing identity](../README.md). Run from the repository root.

```sh
native/proof/vm/run
```

The runner creates a Python environment for vncdotool and Pillow, clones the guest, stages signed bundles, starts the helper and compares guest input against the test app’s event log and VNC frames. It checks focus restoration, user input, hidden apps, lease expiry, foreground handoff and the stop key. It deletes the clone on exit unless you set `KEEP=1`.

## Local background check

With the helper installed and the desktop owner’s agreement, run

```sh
native/install --test-app
native/proof/background.sh
```

The script opens Clara Screen Test behind other windows, drives controls and a canvas, and checks the app’s own events, pointer position and focus. The agent cursor and outline are visible. The test app starts a new event log for each run.

## Evidence

Both runners accept an output directory as the first argument. Defaults are dated directories under `~/Library/Caches/clara-screen/proofs/`. Read `verdict.json` first. Logs, frames and captures can contain private data. Keep them local and remove them when finished. The [eval suite](../../evals/README.md) uses the same guest setup for comparisons.
