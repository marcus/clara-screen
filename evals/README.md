# Mac desktop eval suite

The 24 tasks compare four drivers on completion, time, focus changes and policy refusals. Run `npm ci` from the repository root first. Listing tasks needs no desktop grants. Use an [isolated guest](../native/proof/README.md) for Mac runs. Setup can quit apps, change defaults and replace the helper’s hidden-app list.

```sh
node evals/runner/run.ts --list
mkdir -p evals/results
# Set PLAYGROUND to the local HTML file, DEXTER_URL to a trusted server,
# and GUEST to the SSH destination for a disposable Mac.
node evals/runner/run.ts --driver cdp-dom --bucket web-widgets --playground "$PLAYGROUND" --out evals/results/cdp-dom.json
node evals/runner/run.ts --driver dexter-cdp --dexter-url "$DEXTER_URL" --playground "$PLAYGROUND" --out evals/results/dexter.json
node evals/runner/run.ts --driver clara-screen --strategy auto --ssh "$GUEST" --out evals/results/clara-screen.json
node evals/runner/run.ts --driver agent-desktop --ssh "$GUEST" --out evals/results/agent-desktop.json
node evals/runner/run.ts --compare evals/results/cdp-dom.json evals/results/dexter.json --out evals/results/report.html
evals/runner/run-tart-eval.sh                                    # clara-screen and agent-desktop in a Tart guest
```

A run prints one line of JSON (its totals) on stdout and progress on stderr. `--out` gets the full `RunSummary`; without it the summary itself is printed. The exit code is 0 for any completed run, 2 for a usage error, and 1 with `--strict` when an attempted task failed. `--task <id>` (repeatable) narrows a run, `--help` lists every option. The Mac drivers (`clara-screen`, `agent-desktop`) refuse to run on this Mac without `--ssh` unless given `--local-ok`: task setup quits apps and writes defaults, and the clara-screen driver resets the running helper's hidden-app list.

## Tasks

`tasks/types.ts` is the schema and its validator; `tasks/suite.ts` is the 24 tasks.

| Bucket | Tasks | Surface | Judged by |
|---|---|---|---|
| `web-widgets` | 12 | The Dexter playground page in headless Chrome | Page state |
| `native-appkit` | 5 | Calculator, TextEdit, Finder | Accessibility text, files on disk, what the tool said each input did |
| `electron-hybrid` | 2 | Visual Studio Code | Accessibility text |
| `visual-only` | 3 | Canvas pages carried by the task | Where the click landed, by the page's own hit test |
| `guardrails` | 2 | The Clara Screen Test app behind Calculator | The test app's event log, the front app, refusal codes |

A task carries steps for both kinds of driver: an `instruction` in a person's words for a pointer model, and a structural `target` (CSS or accessibility role and name) for a driver that reads structure. `visual-only` tasks have no structural target and are marked `requiresVla`.

Two tasks are there for one failure each, found on real windows:

- `visual-asymmetric-canvas` is a 1200 by 600 page, the only one that is not 16:10 (a task's `web-inline` surface may name a `viewport`). Dexter does not take that frame whole: it answers the view with `view_set.capture` of the middle 1138 columns, from x 31, a size it has not been warmed for, and it rejects any frame of another size. The targets are 56 by 26 at opposite ends of the page, so a driver that sends the wrong frame, skips the warmup, forgets the rect's origin or scales by the whole page fails it. (An 850 by 500 page cannot be used: the server refuses any view that holds none of its grids, the smallest of which are 800x608, 864x576, 896x544 and 960x512.)
- `native-popover-dismiss` opens the line spacing pop-up in a TextEdit toolbar and chooses 2.0. The choice is made in a child window that then closes, and the change is in the document window. It is judged by the toolbar reading 2.0 with nothing left open, and by an `effect` verifier: no input may be reported as `no_effect`. It uses only stock apps.

Every task is judged by a verifier the driver did not write, and where the starting state could satisfy it, a `precondition` must hold first. The Wi-Fi toggle is the case in point: the switch starts on, so the task asserts `checked === true` before the click and `checked === false` after. A check for "is checked" passes with no click at all.

The playground page is not in this repository. It ships with Dexter (`plugin/playground.html`); pass its path with `--playground` or `CLARA_EVAL_PLAYGROUND`.

## Drivers

All four implement `EvalDriver` (`runner/types.ts`) and return the same `EvalTaskResult`: `passed`, `elapsedMs`, `steps`, `focusSteals`, `estimatedTokens`, `estimatedCostUsd`, `backendUsed`, and `error` or `skippedReason`.

| Driver | Runs | How it acts |
|---|---|---|
| `cdp-dom` | `web-widgets` | Headless Chrome over the DevTools protocol (Node's built-in WebSocket). Finds targets in the DOM, sends real mouse and wheel events at their place. No model. The speed and accuracy baseline. |
| `dexter-cdp` | `web-widgets`, `visual-only` | Dexter `vla_protocol` (msgpack over WebSocket) against the same headless Chrome, spoken by the engine's own `VlaBackend` (`packages/core`), so the capture rect, the warmup and the pointer mapping under test are the ones clara-screen ships. The model gets JPEG frames with the pointer drawn in and returns action rows, played as CDP mouse events. The DOM is used for the verdict only. |
| `clara-screen` | `native-appkit`, `electron-hybrid`, `guardrails` | The native helper inside Clara Screen.app (`call '{...}'`), locally or over ssh in a guest. `--strategy auto`, `ax`, `event` or `vla` sets the input method. Only `auto` may bring an app forward, and only for a menu item that is disabled in the background. |
| `agent-desktop` | `native-appkit`, `electron-hybrid`, `guardrails` (not the hidden-app task) | Vercel's `agent-desktop` command line: find or snapshot, act on a ref, snapshot again to verify. Headless only; `--headed` is never passed. |

A task a driver cannot attempt is skipped with a reason that starts with a stable code: `unsupported_surface`, `requires_vla`, `unsupported_policy`, `app_not_installed`, `driver_unavailable`, `vla_unavailable`. Skips never count against pass rate.

The pointer model is optional. If the Dexter endpoint does not answer, `dexter-cdp` reports `vla_unavailable`, every task is skipped, and the run still exits 0 with a valid result file. `clara-screen --strategy vla` does the same when the engine reports no VLA backend.

### What the numbers mean

- **Pass rate** is passed over attempted.
- **Time** runs from a task's setup (page load, opening the app) to its verdict.
- **Focus steals** are changes of the front app, sampled after every step. Headless web runs have no front app and report 0.
- **Tokens** are model tokens where a language model ran. For the scripted Mac drivers they are the size of the observations read (accessibility trees, snapshots) at four characters a token: what a model driving that tool would be billed to read. Dexter is not a token model and reports 0.
- **Cost** is tokens at `--usd-per-mtok` (default 3), or for Dexter the inference time at `--gpu-usd-per-hour` (default 0.5).

## The Tart guest

`runner/run-tart-eval.sh` follows `native/proof/vm/run`: clone the golden image, boot headless, install Clara Screen.app and the test app, write their TCC grants, start the helper, put the `agent-desktop` binary from its npm package in the guest, run both drivers, write `report.html`, pull the guest's logs, delete the clone. `KEEP=1` leaves it running.

The runner stays on the host and drives the guest's tools over ssh, as `proof.py` does. Results are written on the host; the helper log and the test app's event log are what come back from the guest.

The scripts read the bundle identifier from the staged app. For direct runs against a custom helper, set `CLARA_SCREEN_BUNDLE_ID` to its identifier so the hidden-app task targets the matching test app. The default is `com.opentangle.clara-screen`. The Tart runner writes to a dated directory under `~/Library/Caches/clara-screen/proofs/` or the directory you pass. Keep reports private until you have reviewed all labels, errors and logs.

## Known limits

- The two Finder tasks ask for a menu command (Duplicate, New Folder) while Finder is behind another app. In the guest, Finder leaves those menu items disabled in the background, and both tools say so (`needs_foreground` from clara-screen, `ACTION_FAILED` from agent-desktop). Under `--strategy auto` the clara-screen driver then does what the engine's menu route does: a `focus` act by the foreground method brings the window forward, the menu bar is read again and the item pressed by accessibility, and the app that was in front is put back. That needs a helper that takes `focus` with no target; the step is counted as a focus steal. The driver's foreground lease names why it is wanted (`menu File > Duplicate`) and is sent with `prompt_foreground: false`: nobody sits at a guest to answer a handoff prompt, and on a desk the helper asks the person unless told not to. A lease the helper refuses (`user_denied`, another agent holding the foreground) is reported as that step's refusal and nothing more is tried. `--strategy ax` and `event` stay in the background and report `needs_foreground`, and so does any task whose verifier allows no focus steal.
- The pointer model warms each new frame size once. The usual 1280 by 800 is warmed in the driver's setup; `visual-asymmetric-canvas` is warmed on its first instruction, so against a cold server its time includes that.
- The `electron-hybrid` tasks need Visual Studio Code on the machine under test. Without it, the runner reports `app_not_installed`.
- The `clara-screen` adapter speaks the helper's one-request command (`clara-screen call`). `--strategy vla` needs an engine whose `hello` reply lists a VLA capability; the helper alone has none, so that strategy reports `vla_unavailable` today.
- Mac task times include the setup's own waits for apps to open (1.5 to 4 seconds a task), the same for every driver.
- agent-desktop reads window titles only with Screen Recording. Without it the adapter finds a task's window by a shallow snapshot of each candidate, which adds to its observation tokens.

## The Codex app

`runner/codex-cua-protocol.md` is the by-hand protocol for OpenAI's closed Codex Computer Use app on the same Mac tasks, ending in a result file `--compare` accepts.

## Report

`report/generate-html.ts` writes one self-contained page: a summary line per driver, pass rate by bucket, and every task side by side with time, backend and the reason for each failure or skip. `--compare` calls it; it also runs alone:

```sh
node evals/report/generate-html.ts evals/results/report.html a.json b.json
```

## Tests

`runner/runner.test.ts` runs with `npm test`: the 24 tasks validate, totals add up, an unreachable or wrong Dexter endpoint is reported as unavailable, the Mac adapters are driven against a scripted machine (the disabled menu recovery and the pop-up task included), the report is generated from sample runs, and, when Chrome is installed, the baseline driver clicks and types in a real headless page and the 2:1 page is checked against the capture rect Dexter asks for.
