# Architecture

Clara Screen separates **how to reach a control** from **whether a caller can use it**. The CLI and MCP server both enter through [the same tool table](../packages/cli/src/mcp.ts).

```text
CLI commands       stdio MCP
      |                |
      +--- callTool ---+      TypeScript host
               |                     |
               +--- DesktopSession --+
                    |    |     |
        PolicyEngine  Leases   IntentRouter
                                    |
                            CapabilityRegistry
                          /         |          \
             Swift helper       CDP page     VLA client
              Unix socket       WebSocket    WebSocket
```

## Follow a click

1. The [CLI](../packages/cli/src/cli.ts) maps `intent click --window 123 --target Next` to `desktop_intent`. The MCP equivalent takes `{"verb":"click","window":123,"target":"Next"}`.
2. [DesktopSession](../packages/core/src/router/session.ts) resolves the window and coordinates [policy](security-and-policy.md), leases, observation and input. The [router](../packages/core/src/router/router.ts) considers each applicable route. The session gates attempts so a fallback can require a different permission.
3. The [registry](../packages/core/src/capabilities/registry.ts) supplies the available backends. The [native helper](../native/README.md) can press an AX element or post window-targeted events. A browser page attached over CDP can receive events directly. An optional [pointer model](vla-dexter.md) can choose actions from frames.
4. The caller gets a result with attempted and skipped routes, the backend used on success and any error or blocker. Delivery alone cannot prove a business outcome. Check that the next page appeared before continuing.

## Automatic routes

The [route table](../packages/core/src/router/types.ts) orders candidates. Inapplicable routes are skipped. A terminal refusal such as `hidden_app`, `stopped` or `user_denied` ends the intent.

| Verb | Candidate order |
| --- | --- |
| `click` | AX → CDP → VLA → window event → foreground |
| `drag` | CDP → VLA over CDP → VLA in foreground → foreground |
| `set_field` | AX → CDP → window event → foreground |
| `menu` | AX → VLA → foreground |
| `scroll_until` | AX → CDP → window event → foreground |

Use `--strategy ax`, `cdp`, `event`, `vla` or `foreground` to constrain an intent. Native background event drags are unreliable, so automatic drags skip that route. A page attached without a native window uses a negative window number. Keep DevTools endpoints private.

A target name stands for one element, or the call is refused. On `desktop_intent` and `desktop_act`, `{exactName, role?}` is the whole label of one element in a fresh read, in the same case. An intent also takes a bare name, which fits a label that holds the words. An exact label comes before one that only holds them, and a control before the structure around it. When several elements of one role fit equally well, none of them is acted on and no other route is tried. The intent ends as `not_found` and a named act as `stale_ref`. `error.detail` has `matches` and up to 8 `candidates`: lines of the tree, each starting with a ref that can be used at once. A named act that ran reports `found`, the ref and the line it resolved to.

## Interfaces

| Task | CLI | MCP | Shared implementation |
| --- | --- | --- | --- |
| Discover and observe | `windows`, `ax`, `look`, `read-text` | `desktop_windows`, `desktop_ax`, `desktop_look`, `desktop_read_text` | Session observations |
| Place, close, minimize or restore a window | `window` | `desktop_window` | Session window frame and actions |
| Open and quit apps | `open`, `quit` | `desktop_open`, `desktop_quit` | Session and app launcher |
| Route an intent | `intent` | `desktop_intent` | Session and intent router |
| Choose a primitive | `act`, `cdp`, `vla` | `desktop_act`, `desktop_cdp`, `desktop_vla` | Session input methods |
| Inspect or hold leases | `lease` | `desktop_lease` | Session and lease table |
| Check readiness and rules | `health`, `policy` | `desktop_health`, `desktop_policy` | Registry and policy engine |
| Run a sequence | `batch` | `desktop_batch` | Shared tool dispatcher |

Run `node packages/cli/src/cli.ts tools` for the current schemas. The app handles macOS permission setup and visible handoff. Native socket operations are a lower-level interface for trusted hosts. They do not run the TypeScript policy engine.

Each schema is the full list of what its tool takes. A key outside it is refused as `bad_request` before anything reaches the desktop. The error names the key, the accepted key it plainly meant if there is one, and the keys the tool takes. `error.detail` has `unknown` and `suggestions` as data. Targets, `crop` and `roi` regions and batch steps are held to their own keys the same way.

A value is held to its schema too: its type, its listed values and its range. `"submit": "false"` is refused, not read as true. On `desktop_act`, `desktop_intent` and `desktop_clipboard`, each kind of act, verb or action reads only its own keys. One that belongs to another kind is refused with the kinds that take it: `name` is the action of `act: "action"`, never an aim. At a value that asks for nothing it is let through, as a client that writes every key out sends it: `false`, an empty string or list, or the default (`button: "left"`, `count: 1`, `unit: "line"`, `dx: 0`, `dy: 0`, `direction: "down"`). It is sent on as written, except `keys` and a `path` with nothing in them: the helper refuses those beside any act, so they are left out. What a kind needs, such as a target, text or a path, is asked before a lease is taken. A batch checks every step this way before it runs the first. What a ref, a shot or a generation stands for is still read when its step runs.

On the command line, an option or a word the command does not take exits with status 2. A switch is on by being there, and `--force=true` and `--force=false` are read too. Any other value given to a switch exits with status 2, and so does `true` or `false` as a word of its own after one, or an empty value where a number goes (`--count ""`). An option every command takes needs a value as well: an empty one, as a shell variable that is not set leaves it (`--policy ""`, `--profile ""`), exits with status 2 and never stands for the default. The MCP server does not start on a command line it cannot read, or on a policy file it cannot: it says why on stderr and leaves stdout, the protocol's channel, empty.

## Window actions

`desktop_window` takes a frame (`x`, `y`, `width`, `height`, `display`) or an `action` of `close`, `minimize` or `restore`. It makes one change a call: an action beside a frame key is `bad_request`, and so is a window with neither. On the command line that is `window <id> --action close`.

An action is a background act on that window. It needs the policy class of any background act there and the caller’s lease on the window, which the call takes itself, on a minimized window too. Nothing else decides. A caller that policy lets act in a window can close it, whoever opened it.

The helper finds the window by its number, never by a frame or title that matches, and presses its own close button or sets its minimized state. The result is what the window became: `closed`, `minimized`, `ok` when that is what was asked, and `effect`. Minimizing a minimized window, or restoring one that is not, is `ok` with `effect: "no_effect"`. A window that closed takes the caller’s lease on it along, and a batch that held it focused goes on without it.

A close that leaves the window open is `ok: false`, exit status 1 on the command line. An app that asks about unsaved changes first opens a sheet or a Save panel, and `windows` lists it. Read that window with `ax`, answer it, then check that the first window is gone. An empty `windows` means the app opened nothing new: the window is as it was, or a question from an earlier close is still waiting. A window that went is closed, whatever its app showed in its place, such as a welcome window after the last document.

| Refusal | When |
| --- | --- |
| `no_window` | The window is gone, or its app exposes no accessibility window with that number |
| `unavailable` | The window has no close button, or the app refused the change. The message says which, and `error.detail.helperCode` is `failed` |
| `busy` | Another caller of this session still holds the window’s lease after the lease wait |
| `hidden_app`, `look_only` | Policy hides the app, or lets callers look at it only |
| `policy_denied` | The caller’s profile does not allow a background act there, as `readonly` does not. A `prompt` rule asks for approval as it does for any act. Under a host’s [target classifier](target-policy.md) every `close` is refused: the helper presses the close button itself, so the host is never shown it. Minimize and restore are not |

Every read and act on a minimized window is refused as `minimized`. The message names the restore call to a caller that policy lets make it.

## State and verification

AX refs belong to a window’s tree. Query again after UI changes. An AX read lists each element on one line, so it cuts a label at 80 characters and a value at 60 and shows line breaks as spaces and double quotes as single ones. `clipped` counts the texts it cut, and a last line says the same to a reader of the text alone (`… 3 texts cut short`; like every line that starts with `…`, it is no element, and a `ref` read with no bytes left for it goes without). Read one element by `ref` for `element`, which has its label and value whole and as the app has them, or pass `full`. The only match of a `query`, `role` or `exactName` read brings `element` too when its line is cut, with at most 512 bytes of each text and how many are left (`labelLeft`, `valueLeft`): enough for a message or a path, and a longer text is read by `ref`. A read lists the same elements with or without `full`. The bytes the listing leaves under `maxBytes` then go to the texts it cut: the shortest first, so that as many as possible are whole, and a text too long for its share is cut there and followed by its size in bytes (`valueBytes=2048` or `labelBytes=2048`). Without `full`, those spare bytes make whole only the label of the element a `ref` read asked for, the name an `exactName` read was given, and static text in a sheet, dialog or alert while such text stays within a quarter of `maxBytes`. A `desktop_ax` read with a `query` follows a text it cut with the part around the match when that lies past the cut: `value="Line 1 of the log…" match="…see the deck notes for berth…"`. The label and the value on a line always start at the text’s start, and the lookups behind a named target never ask for that part, so a document that mentions a name deep inside is not taken for the element of that name. A password field of a native window is listed by its name alone: the helper reads neither its value nor its selection, so no AX read has them, by `ref` or with `full` either, and its `element` says `secure`. That holds for the accessibility tree only: a page attached over DevTools is read from the page itself.

A line says the state its element is in, in words after `disabled` and `focused` and before `offscreen` and the bounds: `selected`; `checked` on a menu item with a check mark, and another mark as it is (`mark="•"`); `expanded` or `collapsed`; `level=2` on an outline row that deep below the top rows; `running` on a Dock item whose app is. A word is there only when the app reports that state, so an element in none has the line it had: `e12 AXRow "docs" press expanded`, `e14 AXRow "guide.md" press selected level=1`. A checkbox, a radio button, a tab or a switch says its state in `value` and not twice. `collapsed` is said only of a row the app says can open: a closed row of a native outline answers the same as a row with nothing under it, so it says nothing, and its disclosure triangle’s value does. A row or cell with no name, which a listing leaves out in favour of what is inside it, is listed while it is selected, expanded or collapsed. Its line is where that state shows and its ref is the one to act on, and what is inside it sits under it. A level alone does not list such a row. A menu item’s mark is the one the app last gave it. An app that sets its marks when a menu opens can be one change behind until the menu has been opened, so after a toggle through the menu bar, check what the item stands for. A `query` does not look at these words. An `expect` check on `selected` reads the word. Where the line has none it asks the helper about that one element, which says selected or not when the app does (a table cell answers with its row), so an element that is not selected fails the check instead of leaving it inconclusive.

An AX read covers the visible part of the window: what lies inside the window’s frame. Its `offscreen` count says how many elements, and rows of a table or list, it left outside, such as a page below the fold. The count is a floor, because each element counts once whatever is inside it. The text ends with a line that says so (`… at least 5 more elements out of view`, after the line about cut texts), and a search says it did not look there, so `refs: 0` beside the count means out of view and not absent. Pass `offscreen: true` to read and search there too. A line for an element outside the window then carries the word `offscreen` after its state words and before its bounds, and a table’s rows are read in pages from the first one instead of only those on screen. `maxBytes`, the 6000-element limit and the 6 second budget bound that read like any other, so on a long page use `query`, or `skeleton` and then a `ref`. `in: "web"` keeps a whole-window read, or a wait, to what is inside the page of a browser window. The toolbar, the tabs and the web area’s own line carry the page’s name before the page is there, so they are left out.

`truncated` is true whenever a limit left elements out. That includes a table whose rows were capped (`… N more rows omitted`) and an element that did not answer when asked for its children (`… N elements did not answer`), which a busy app can cause. Neither read proves that something is absent.

A target named by `exactName`, or by a bare name in `desktop_intent`, is looked for once past the visible part of the window unless its match in view is exact. An `exactName` is the whole label wherever it is found, so it is looked for there when nothing in view has it. A bare name whose best match in view only holds the words is looked for there too: an element of that very name below the fold is then the target, because a weak match in view must not hide it. Where nothing there has the very name, the match in view stands, and what only holds the words out of view counts when nothing in view matched at all. The rule for a name is the same there as in view: one element is the target, and several alike are not acted on and come back as candidates, with `offscreen` beside them. The one found is scrolled into view where it can do that itself (`AXScrollToVisible`) and then acted on. The result says `offscreen`, and `scrolledIntoView` says whether it is in view now. Under a target policy the scroll is left out, because every helper act is approved on its own there, and the act goes to the element where it is. An `expect` check reads what is in view. After an act whose target stayed out of view it reads past the visible part too, so a delivered act is not reported as a failed check.

A `point:x,y` target uses window points from the top left. A `shot:id:x,y` target uses pixels of the recorded image, including its crop and scale. A `crop` of `shot:id:x,y,w,h` is a rectangle of that image, converted the same way, so a second look can zoom into the first. A rectangle that runs past the image is cut at its edge, and the result's `crop` then has `cut: true` with the part that was inside as `requested`. The session keeps a shot index so later CLI calls can resolve those coordinates.

Low-level acts can report `changed`, `no_effect` or `unknown`. A batch stops on `no_effect` when a click or press precedes untargeted typing or keys in the same window. A ref-targeted type focuses its own element. Set `requireEffect` to `"changed"` on a prerequisite act to require a visible change. After partial keyboard delivery, focus loss returns `reason: "focus_changed"` with `typedChars` or `combosSent` in the refusal detail. Inspect the window before deciding what input remains. Inspect focus restoration separately. The [eval suite](../evals/README.md) uses independent verifiers for task state and focus changes.

A wait is one call that answers once. `desktop_ax` with `waitMs` reads until a `query`, `role` or `exactName` matches, and with `gone: true` until nothing does. Gone is only said by a fresh read that was not cut short by bytes, nodes or time, or by the window closing, which the reply marks `windowClosed`. A gone wait that has seen no match goes on looking for one second, or to the end of its budget if that is sooner, before it answers, and marks the reply `neverSeen`. A batch goes on after such a step and lists it in `unverified`. A timeout is a `timeout` refusal, and after a gone wait its detail lists what is still there. A read is of what is in view. An element scrolled out of the window is not read and one with no size is not listed, so both count as gone, and `omitted` in the answer counts the rows of a list or table that were not read. An element that a page shrank to a line or faded but left in its tree is still a match. `desktop_windows` with `waitMs` and `app` or `titleContains` waits for a window to exist, and with `gone: true` for none to be left. When the time is up it is a `timeout` refusal too, with the list as it stands in its detail (`windows`). `titleContains` reads titles in any case and takes any kind of space, or a run of them, for one space, here and in `expect`. A wait rests 150 ms between looks, or as long as the last look took up to a second, and takes its last look when the time is up. A locked screen ends a wait at once with `locked`.
