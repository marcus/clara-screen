# Walk into a Bar (Suite 2)

Can a fresh agent use an unfamiliar Mac app while someone else keeps the front window? Suite 2 gives the agent one card at a time and measures what changed on screen, how much help it needed and when it took focus. You can use Clara Screen, bring a competing desktop agent or compare visual pointer models on the same tasks.

Read the [ten cards and operator protocol](tasks.md) before staging. Give the agent only its assigned card, shared safety rules, test inventory, budget and reporting fields. Reading the whole suite disqualifies a cold attempt.

| Arm | Cards | What to measure |
|---|---|---|
| A, desktop automation | S01 through S08 | Discover tools from scratch. Use Accessibility (AX), window events and screenshots. Verify negative-X coordinates, fully occluded interactions, native Save and Open panels, changing lists and a continuous drag inside nested iframes and a shadow DOM. |
| B, visual pointer | S01, S07, S09, S10 | Give Dexter or another visual agent a thin divider, a slider and two groups of small neighboring buttons. Verify at least 2× linear magnification of the actual model input for each marked gesture. |

## Prepare a disposable Mac

Use an idle, reserved test desktop with disposable local profiles, synthetic documents, no accounts or sync and all required permissions already in place. Never interact with personal windows. Stop immediately on human input, ambiguous ownership or a lease conflict. A TCC permission prompt, Gatekeeper, login, CAPTCHA, payment or approval gate ends input. Record the gate and leave it to the operator. Never grant, dismiss or bypass it.

One display suffices for S02 through S10. For S01 add a second display to the left of the main display, with enough usable room for a 1150 × 850 point Preview window entirely at negative global X. On one display retain S01 as blocked in both arms. Record display frames, scales, OS, app versions and initial layouts. The [card table](tasks.md) lists the apps, including Chrome, Firefox, VS Code and Keynote. A missing app blocks its card.

## Stage fresh inputs

From the repository root, use Python 3.8 or newer. Staging needs no desktop permissions, downloads or third-party packages.

```sh
umask 077
trial=$(mktemp -d "${TMPDIR:-/tmp}/suite2.XXXXXXXX")
token=$(python3 -c 'import secrets; print(secrets.token_hex(4))')
python3 evals/suite2/stage.py "$trial/inputs" "$token"
```

The general command is `python3 evals/suite2/stage.py <out-dir> <TOKEN>`. Choose a **new** directory inside a trusted private parent and 4 to 12 ASCII letters or digits. Repeat with a new token for every card and arm. The script refuses existing destinations, emits JSON on stdout and writes the same `manifest.json` with absolute paths and full SHA-256 digests keyed by relative input path.

| Input | Operator setup |
|---|---|
| `Atlas-<TOKEN>.pdf` | S01 uses the three labeled pages in Preview. |
| `bench.html` | Open the staged file URL with `#target-<TOKEN>` and `#cover-<TOKEN>` for S02 or `#grid-<TOKEN>` for S07. See the [fixture instructions](tasks.md#operator-appendix--local-fixture-for-s02-and-s07). |
| `s04/Source-<TOKEN>.png` | Use the manifest’s `s04Dir` as S04’s `ROOT`. The only initial file there is the triangle image. |
| Empty directory | For S08 create `mkdir "$trial/empty"` and use its absolute path as `ROOT`. |

Expose only the assigned input. For the remaining cards, prepare the starting state in the app itself and keep all staged files out of view. Freeze the suite revision and generator environment before comparing runs. The script uses ReportLab and Pillow when available. To force the standard library versions on every machine use `python3 -S evals/suite2/stage.py` with the same arguments. PDF fonts and encoded file hashes can vary by generator.

## Run one card

For Clara Screen use Node.js 26, `npm ci` in the checkout and a [prepared Mac helper](../../docs/getting-started.md) for live trials. Check the build and existing policy before input. Record the server and helper versions independently.

The operator can check tool discovery offline. This example records a separate setup log and makes no desktop calls.

```sh
CLARA_SCREEN_SOCKET=off SUITE2_LOG_DIR="$trial/setup" node evals/suite2/mcp.mjs S01 list
CLARA_SCREEN_SOCKET=off SUITE2_LOG_DIR="$trial/setup" node evals/suite2/mcp.mjs S01 call desktop_policy '{}'
```

For **Arm A**, configure the harness to launch the following stdio server once per card. Change `S01` to the assigned ID. Use absolute paths when launching from another working directory.

```sh
export SUITE2_LOG_DIR="$trial/proof"
export SUITE2_CALLER="suite2-A-$token"
export SUITE2_SHOTS_FILE="$SUITE2_LOG_DIR/shots.json"
unset SUITE2_VLA_URL
node evals/suite2/mcp.mjs S01 stdio
```

The harness initializes MCP, requests the tool catalog, then sends serial calls on that connection. The agent sees the tool interface only. The recorder forwards attached images and writes `calls.jsonl` plus one numbered JSON receipt per request with an ID. Filter on `method` to separate initialization and discovery from tool calls. Record which images the agent actually saw. Save screenshots to unique private paths with `desktop_look.out`. Keep logs private and sanitize before sharing. The one-shot `list` and `call` commands start new servers and are for operator checks only.

By default the wrapper runs [the checkout CLI](../../packages/cli/src/cli.ts) relative to its own file. Set `CLARA_SCREEN_CLI` to another Node entry file or `CLARA_SCREEN_BIN` to a CLI executable that accepts `mcp --caller`. The executable takes precedence. Use a private `SUITE2_LOG_DIR` per card and a unique `SUITE2_CALLER`. The shot cache defaults to `shots.json` in the log directory. The wrapper disables inherited CDP and VLA endpoints.

For **Arm B**, use a fresh setup, caller, context and proof directory. Set `SUITE2_VLA_URL` to a trusted [compatible model endpoint](../../docs/vla-dexter.md) authorized for synthetic frames. Keep credentials out of URLs. Run the same stdio command. Only the model may perform the marked gesture. Verify its effective region of interest (ROI), JPEG mapping and magnification from the model receipt. Cropping an observation alone earns no ROI credit. Allow one retry after a safe reset and new observation. Preserve the first result.

**Bringing your own harness?** Skip the Clara Screen setup. Freeze your tool catalog, model, routes, logging and mapping to the [operator protocol](tasks.md#operator-protocol). Use the same unseen cards, display layouts, budgets and independent observations. Disclose any differences in available evidence or tool granularity. Keep browser scripts, CDP, filesystem shortcuts, coaching and earlier attempts out of the agent context.

## Score and reset

1. Start the clock at cold handoff. Allow 180 seconds or 60 tool calls to verified outcome, whichever comes first. Reserve 60 seconds or 20 further calls for safe cleanup. Record setup and teardown separately.
2. Require a new AX read or screenshot after each scored action and after cleanup. An action receipt alone proves delivery at most. Fully occluded screenshots may be stale. S02 also requires calibrated page counters and an uninterrupted protected interval.
3. Follow the [focus ledger](tasks.md#focus-ledger) before and after each input, including cleanup. Report foreground requests, actual takes, unexpected activations and confirmed restorations separately. Keep unknowns visible. A restored steal still fails S02.
4. Fill the [JSON](tasks.md#json-template) and [Markdown](tasks.md#markdown-template) templates. Report A out of 8 and B out of 4, including blocked and gated cards. For B include first hits, eventual hits and verified ROI coverage, each out of 4. Compare only the shared S01 and S07 gestures directly.
5. Verify the original UI state, release leases and close only owned windows. The operator checks directory identity, removes only manifest-owned scratch entries and known outputs, verifies absence and disposes of the profiles. Stop on any unexpected file. Record residue and keep proof separate.

Run `node --test evals/runner/suite2.test.ts` after `npm ci` to check staging, the public fixtures and the recorder offline.
