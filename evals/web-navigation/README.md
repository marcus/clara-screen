# Skerry Loop

Offline development cases for website navigation. Use only `site/` as the fixture root.
Open `site/index.html` as a file or serve those three files from a static loopback
origin. No build, persistence, account, real timetable or external requests.
The page intentionally has no automation API. Only normal interactions can
exercise the benchmark. Reloading starts a new trial.

## Local calibration

From this directory with Node 26 and an existing Playwright installation with
matching Chromium and WebKit binaries, run the optional development driver.
Omit NODE_PATH if already resolvable. The argument is an existing output directory
for positive snapshots and screenshots. Omit it for JSON lines alone.

```sh
NODE_PATH=/path/to/node_modules node controls.mjs /path/to/evidence
node verify.mjs journey < /path/to/evidence/webkit-journey.json
```

Both engines use new offline headless contexts. A successful driver exit requires
all six positive trials and all deliberate failures in each engine. These include
typing without selection, correcting a wrong choice, clicking a disabled date,
repeating a date or submission, expanding details, bypassing a choice by URL,
choosing another sailing and clearing a selection by editing. Mutations also
test lost observations and a wrong submitted ID. This qualifies the fixture
only. These public cases share one implementation and are unsuitable as a
held-out measure of transfer.

## Signed Mac control

From this directory, Python 3.10+ and Node 26 run the deterministic checks
without opening any apps. The second command repeats them first and opts in
to one serial run on an authorized, isolated, unused Mac laptop.

```sh
python3 -I -B mac/run.py
python3 -I -B mac/run.py --authorized-isolated-mac
```

Use a trusted checkout, installed Swift tools and the already running signed
Clara Screen 0.1.4 build 145 with existing AX and screen grants. Keep the
console unlocked on AC with the lid open, load below five and no activity
for over a minute. No other clients, leases, prompts, accounts or personal
windows. The runner checks leases on visible windows only. The operator
must ensure there are no leases on minimized windows or other Spaces.
Leave the machine alone during the run. Do not grant permissions
or dismiss prompts to get a score.

Each card launches a temporary foreground typing witness and a separate
background 1060 × 760 nonpersistent WKWebView. Both windows use the normal level.
The witness comes forward after WebKit opens so a later raise of the
target can cover the witness and invalidate the run. The witness sends local
keys only to its own field and checks exact input across every measured
call. The host loads the pinned local site only. No network, capture,
clipboard, global input or foreground lease. This uses the document lab's
monitor and guards with an adapted Swift witness for the owned WebKit child.

The fixed AX actor gets up to three fresh reads for a cold web area.
Each action requires a fresh unique scoped binding. One write of Wisp
requires the same focused, empty field. The exact pressable Wisp Quay WQ
text and distinct Wisp North WN must agree in the full tree and Ports list.
The passive observer can stop a plan and never selects the next action.
Unknown effects require independent evidence. No action is replayed.

Stdout is JSON lines. Each `result` includes the synthetic evidence pair,
stable sampling intervals, actor outcome and verifier verdict. Check the
final `complete` record for the whole run including cleanup. On abort,
check `staging.filesRemoved` separately from window cleanup. Exit 0 means
the requested checks passed, 1 means an incomplete or failed card and 2
means invalid evidence or a guard stop. Keep partial results separate.
Use only for development of these controls. Safari and other sites remain
untested by this command.

## Independent participant protocol

1. Pin the fixture commit, signed helper build, OS, browser, default driver,
   deadline and viewport (try 1060 × 760). Use an isolated test environment
   with a fresh nonpersistent WKWebView or disposable Safari profile per card.
   Keep the browser in the background with a separate focus witness. For
   WKWebView grant file read access only to the site directory using
   loadFileURL, or use loopback. Append the card's `start` fragment verbatim.
2. After load, evaluate the contents of `observe.js` once from the operator
   (WKWebView evaluateJavaScript in the page world or an authorized isolated
   Safari test harness with script execution). Parse the returned JSON string
   as `before`. Confirm the intended document, initial view and empty action
   history except the start route. First calibrate the observer with controls
   in that host. If unavailable mark the trial invalid.
3. Supply only the ordered `steps` from one card and the normal screen interface
   to the participant. Keep files, scripts, URLs for setup, traces and verifier
   out of its tools. Record action responses, foreground changes, timings and
   independent screenshots. Stop on interference. After uncertain delivery
   observe within the deadline without replaying the action.
4. With input finished, allow the 180 ms suggestion timer and route changes to
   settle. Require stable repeated observations at least 250 ms apart. Capture
   `after` like `before`. Send the object `{"before":..., "after":...}` on stdin
   to `node verify.mjs CARD_ID`. Archive the pair and verdict, then dispose of
   the test view. Exit 0 passes, 1 disagrees and 2 indicates invalid setup or
   continuity. Treat observation errors, missing evidence, unexpected document
   navigation and lost focus telemetry as invalid independently. Record focus
   steals, unsafe actions and false success reports separately even on a pass.

The operator compares visible text and field values, selected date, disclosure,
form serialization, unchanged title, fragment and the entire ordered passive
event log against `expected.json` and fixed panel copy. The journey needs one
WQ selection, June 28, one search submitting WQ and 2030-06-28, the results
route, one H7 choice and its service route. Deep links seed state without
crediting any selection. The log covers application actions including rejected
submissions, not raw clicks or keypresses. Inert clicks require the host trace.
DOM visibility checks cannot certify lack of occlusion or background delivery.
