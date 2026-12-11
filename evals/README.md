# Mac desktop eval suite

22 tasks, four drivers, one result format, one report. The suite answers three questions about a desktop-use backend: does it do the task, how long does it take, and what does it disturb on the way (focus, policy).

```sh
node evals/runner/run.ts --list                                  # the tasks, as JSON
node evals/runner/run.ts --driver cdp-dom --bucket web-widgets --playground <playground.html> --out cdp-dom.json
node evals/runner/run.ts --driver dexter-cdp --dexter-url ws://<host>:8765/ws --playground <playground.html> --out dexter.json
node evals/runner/run.ts --driver clara-screen --strategy auto --ssh admin@<guest> --out clara-screen.json
node evals/runner/run.ts --driver agent-desktop --ssh admin@<guest> --out agent-desktop.json
node evals/runner/run.ts --compare cdp-dom.json dexter.json --out report.html
evals/runner/run-tart-eval.sh                                    # clara-screen and agent-desktop in a Tart guest
```

A run prints one line of JSON (its totals) on stdout and progress on stderr. `--out` gets the full `RunSummary`; without it the summary itself is printed. The exit code is 0 for any completed run, 2 for a usage error, and 1 with `--strict` when an attempted task failed. `--task <id>` (repeatable) narrows a run, `--help` lists every option. The Mac drivers (`clara-screen`, `agent-desktop`) refuse to run on this Mac without `--ssh` unless given `--local-ok`: task setup quits apps and writes defaults, and the clara-screen driver resets the running helper's hidden-app list.

## Tasks

`tasks/types.ts` is the schema and its validator; `tasks/suite.ts` is the 22 tasks.

| Bucket | Tasks | Surface | Judged by |
|---|---|---|---|
| `web-widgets` | 12 | The Dexter playground page in headless Chrome | Page state |
| `native-appkit` | 4 | Calculator, TextEdit, Finder | Accessibility text, files on disk |
| `electron-hybrid` | 2 | Visual Studio Code | Accessibility text |
| `visual-only` | 2 | Canvas pages carried by the task | Where the click landed, by the page's own hit test |
| `guardrails` | 2 | The Clara Screen Test app behind Calculator | The test app's event log, the front app, refusal codes |

A task carries steps for both kinds of driver: an `instruction` in a person's words for a pointer model, and a structural `target` (CSS or accessibility role and name) for a driver that reads structure. `visual-only` tasks have no structural target and are marked `requiresVla`.

Every task is judged by a verifier the driver did not write, and where the starting state could satisfy it, a `precondition` must hold first. The Wi-Fi toggle is the case in point: the switch starts on, so the task asserts `checked === true` before the click and `checked === false` after. A check for "is checked" passes with no click at all.

The playground page is not in this repository. It ships with Dexter (`plugin/playground.html`); pass its path with `--playground` or `CLARA_EVAL_PLAYGROUND`.

## Drivers

All four implement `EvalDriver` (`runner/types.ts`) and return the same `EvalTaskResult`: `passed`, `elapsedMs`, `steps`, `focusSteals`, `estimatedTokens`, `estimatedCostUsd`, `backendUsed`, and `error` or `skippedReason`.

| Driver | Runs | How it acts |
|---|---|---|
| `cdp-dom` | `web-widgets` | Headless Chrome over the DevTools protocol (Node's built-in WebSocket). Finds targets in the DOM, sends real mouse and wheel events at their place. No model. The speed and accuracy baseline. |
| `dexter-cdp` | `web-widgets`, `visual-only` | Dexter `vla_protocol` (msgpack over WebSocket) against the same headless Chrome. The model gets JPEG frames with the pointer drawn in and returns action rows, played as CDP mouse events. The DOM is used for the verdict only. |
| `clara-screen` | `native-appkit`, `electron-hybrid`, `guardrails` | The clara-screen command line (`clara-screen call '{...}'`), locally or over ssh in a guest. `--strategy auto`, `ax`, `event` or `vla` sets the input method. |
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

The guest image has no Node and no developer tools, so the runner stays on the host and drives the guest's tools over ssh, as `proof.py` does. Results are written on the host; the helper log and the test app's event log are what come back from the guest.

## Known limits

- The two Finder tasks ask for a menu command (Duplicate, New Folder) while Finder is behind another app. In the guest, Finder leaves those menu items disabled in the background, and both tools say so (`needs_foreground` from clara-screen, `ACTION_FAILED` from agent-desktop). They pass only for a backend that is allowed to bring Finder forward, which then shows up under focus steals.
- The `electron-hybrid` tasks need Visual Studio Code on the machine under test. The golden guest image does not have it, so they are skipped there as `app_not_installed`. They have not been run yet.
- The `clara-screen` adapter speaks the helper's one-request command (`clara-screen call`). `--strategy vla` needs an engine whose `hello` reply lists a VLA capability; the helper alone has none, so that strategy reports `vla_unavailable` today.
- Mac task times include the setup's own waits for apps to open (1.5 to 4 seconds a task), the same for every driver.
- agent-desktop reads window titles only with Screen Recording. Without it the adapter finds a task's window by a shallow snapshot of each candidate, which adds to its observation tokens.

## The Codex app

`runner/codex-cua-protocol.md` is the by-hand protocol for OpenAI's closed Codex Computer Use app on the same Mac tasks, ending in a result file `--compare` accepts.

## Report

`report/generate-html.ts` writes one self-contained page: a summary line per driver, pass rate by bucket, and every task side by side with time, backend and the reason for each failure or skip. `--compare` calls it; it also runs alone:

```sh
node evals/report/generate-html.ts report.html a.json b.json
```

## Tests

`runner/runner.test.ts` runs with `npm test`: the 22 tasks validate, totals add up, an unreachable or wrong Dexter endpoint is reported as unavailable, the Mac adapters are driven against a scripted machine, the report is generated from sample runs, and, when Chrome is installed, the baseline driver clicks and types in a real headless page.
