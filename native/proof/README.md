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

## Hosted runner

The `Hosted proofs` workflow runs [`hosted/run.sh`](hosted/run.sh) on a GitHub-hosted macOS runner, a disposable Mac with a logged-in desktop and nobody at it. It starts when a pull request changes something under `native/proof/hosted` or the workflow file, and when started by hand with a choice of runner image. No other pull request starts it.

The workflow is not turned on yet. Its file is kept at [`hosted/workflow/hosted-proofs.yml`](hosted/workflow/hosted-proofs.yml) until a maintainer who may change workflow files moves it to `.github/workflows/`; [the note beside it](hosted/workflow/README.md) has the three commands.

The workflow file is a fixed shell. It checks out the repository, sets up Node, calls that one script and keeps its results directory as the `hosted-proofs` artifact. What runs on the runner is decided by the script and the files beside it. Each of them refuses to run anywhere but a hosted runner. Never run them on a personal Mac. A hosted run’s log and artifact are public: they hold facts about the runner image and pictures of the runner’s own desktop.

The script runs one part today, the [probe](hosted/probe.sh), which reports what the runner offers these proofs and changes nothing on it. It prints the macOS version and model, whether System Integrity Protection is on, the console session and its user, whether a program started by the job may use Accessibility and Screen Recording, the displays and the apps with windows on screen, and it keeps one screenshot of the runner’s desktop. The permission checks are the read-only ones the helper makes about itself. The report is on the run’s summary page and in the artifact as `probe/report.txt`, beside `probe/desktop.png`.

## Evidence

Both runners accept an output directory as the first argument. Defaults are dated directories under `~/Library/Caches/clara-screen/proofs/`. Read `verdict.json` first. Logs, frames and captures can contain private data. Keep them local and remove them when finished. The [eval suite](../../evals/README.md) uses the same guest setup for comparisons.
