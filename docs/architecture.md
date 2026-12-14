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

A blocker is a lock screen, a consent prompt, an authentication sheet or a verification wall that only a person can clear. An intent result names one whenever it is up, also when the intent succeeded. An act names it in `error.detail.blocker` when it answers `ok: false`, or is refused once it has its window, its permission and its lease. A window change refused then names it the same way, and one that answers `ok: false` names it in `blocker`. Over MCP and the CLI it is described in full the first time a caller sees it (an MCP connection or one CLI command is one caller, and a host that serves several on one session tells each for itself), on every result that failed, by `desktop_health`, and again when it changes, comes back or was last described five minutes ago. A result failed when it says `ok: false`, and so did a `desktop_vla` call with a run that did not finish, which names the blocker in `blocker` beside its `results`. A refusal of any other kind, alone, names none, also with a prompt up: an act or a window change refused before it had its window, its permission and its lease (`no_window`, `policy_denied`), a pointer model call that has no model, and a refused read, clipboard, cdp or lease call. In a batch every step that failed describes it, whatever its tool: in the step's `error.detail.blocker` when the result does not hold it, or beside a result that has no error. A batch that could not take the focus it was asked to hold describes it in its own `error.detail.blocker`. Otherwise a result that succeeded carries its `kind` alone. A verification wall on a browser page is described in full every time, because `desktop_health` does not look at pages. A library result that names a blocker always has all of it. A pointer model call names one only through the tool surface: `session.vla` does not look.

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

## Interfaces

| Task | CLI | MCP | Shared implementation |
| --- | --- | --- | --- |
| Discover and observe | `windows`, `ax`, `look` | `desktop_windows`, `desktop_ax`, `desktop_look` | Session observations |
| Open and quit apps | `open`, `quit` | `desktop_open`, `desktop_quit` | Session and app launcher |
| Route an intent | `intent` | `desktop_intent` | Session and intent router |
| Choose a primitive | `act`, `cdp`, `vla` | `desktop_act`, `desktop_cdp`, `desktop_vla` | Session input methods |
| Inspect or hold leases | `lease` | `desktop_lease` | Session and lease table |
| Check readiness and rules | `health`, `policy` | `desktop_health`, `desktop_policy` | Registry and policy engine |
| Run a sequence | `batch` | `desktop_batch` | Shared tool dispatcher |

Run `node packages/cli/src/cli.ts tools` for the current schemas. The app handles macOS permission setup and visible handoff. Native socket operations are a lower-level interface for trusted hosts. They do not run the TypeScript policy engine.

`desktop_windows` returns one object per window. With `lines: true` (CLI `--lines`) it returns one line of text per window in about a third of the bytes: the number, app, quoted title and frame, written `@x,y width×height` in global points, then whichever of `front`, `minimized`, `offscreen` and `system` apply, `display N` when the list spans several displays (on one display no line names it), `panel for "App"` on an Open or Save panel and `held by "caller"` on a window another caller holds. Lines leave out the bundle id and pid. The tool's schema does not repeat this legend, which every connection would pay for: the words on a line say what they mean. `systemChrome: false` (CLI `--no-system-chrome`) leaves out of one list what sits above the app windows: the menu bar, the Dock, Control Center and the like, and also any app's status item and any pop-up or context menu that is open, since the helper marks those the same way. List without it after opening a menu. It narrows that one answer and changes nothing else: the policy preference stays as it is, and `desktop_health` and intents look for a blocker themselves, so it cannot hide one from them.

Each schema is the full list of what its tool takes. A key outside it is refused as `bad_request` before anything reaches the desktop. The error names the key, the accepted key it plainly meant if there is one, and the keys the tool takes. `error.detail` has `unknown` and `suggestions` as data. Targets, `crop` and `roi` regions and batch steps are held to their own keys the same way, and a batch checks the keys of every step before it runs the first. A wrong value still fails its own step when that step runs. On the command line, an option the command does not take exits with status 2.

## State and verification

AX refs belong to a window’s tree. Query again after UI changes. A `point:x,y` target uses window points from the top left. A `shot:id:x,y` target uses pixels of the recorded image, including its crop and scale. The session keeps a shot index so later CLI calls can resolve those coordinates.

Low-level acts can report `changed`, `no_effect` or `unknown`. A batch stops on `no_effect` when a click or press precedes untargeted typing or keys in the same window. A ref-targeted type focuses its own element. Set `requireEffect` to `"changed"` on a prerequisite act to require a visible change. After partial keyboard delivery, focus loss returns `reason: "focus_changed"` with `typedChars` or `combosSent` in the refusal detail. Inspect the window before deciding what input remains. Inspect focus restoration separately. The [eval suite](../evals/README.md) uses independent verifiers for task state and focus changes.

An act result says each thing once, in a named field. `fallback` is the way that delivered the input when the first did not. `paste` went through the clipboard, with `clipboardChanged` and `restoration` beside it. `menuItem`, `menuItems` and `matchedMenu` name the menu items pressed for keys or a paste. `confirmed`, `focusClick` and `repaired` describe a typed field. `picked` is the element a click by point was pressed on. `raised` and `windowTitle` say what happened to the window, `columnHeader` with `sortDirection` describes a table header, and `visible` says whether a `scroll_to` action brought its element into the window. `raw` holds only what the helper sent that no field says, so it is usually absent. A batch with `compact` leaves out `picked` where `acted` names the same element and `menuItem` where `matchedMenu` is the same item, and nothing else named here.
