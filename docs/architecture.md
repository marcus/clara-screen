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

## Interfaces

| Task | CLI | MCP | Shared implementation |
| --- | --- | --- | --- |
| Discover and observe | `windows`, `ax`, `look` | `desktop_windows`, `desktop_ax`, `desktop_look` | Session observations |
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

AX refs belong to a window’s tree. Query again after UI changes. A `point:x,y` target uses window points from the top left. A `shot:id:x,y` target uses pixels of the recorded image, including its crop and scale. The session keeps a shot index so later CLI calls can resolve those coordinates.

Low-level acts can report `changed`, `no_effect` or `unknown`. A batch stops on `no_effect` when a click or press precedes untargeted typing or keys in the same window. A ref-targeted type focuses its own element. Set `requireEffect` to `"changed"` on a prerequisite act to require a visible change. After partial keyboard delivery, focus loss returns `reason: "focus_changed"` with `typedChars` or `combosSent` in the refusal detail. Inspect the window before deciding what input remains. Inspect focus restoration separately. The [eval suite](../evals/README.md) uses independent verifiers for task state and focus changes.
