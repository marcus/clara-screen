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
| Open and quit apps | `open`, `quit` | `desktop_open`, `desktop_quit` | Session and app launcher |
| Route an intent | `intent` | `desktop_intent` | Session and intent router |
| Choose a primitive | `act`, `cdp`, `vla` | `desktop_act`, `desktop_cdp`, `desktop_vla` | Session input methods |
| Inspect or hold leases | `lease` | `desktop_lease` | Session and lease table |
| Check readiness and rules | `health`, `policy` | `desktop_health`, `desktop_policy` | Registry and policy engine |
| Run a sequence | `batch` | `desktop_batch` | Shared tool dispatcher |

Run `node packages/cli/src/cli.ts tools` for the current schemas. The app handles macOS permission setup and visible handoff. Native socket operations are a lower-level interface for trusted hosts. They do not run the TypeScript policy engine.

Each schema is the full list of what its tool takes. A key outside it is refused as `bad_request` before anything reaches the desktop. The error names the key, the accepted key it plainly meant if there is one, and the keys the tool takes. `error.detail` has `unknown` and `suggestions` as data. Targets, `crop` and `roi` regions and batch steps are held to their own keys the same way, and a batch checks the keys of every step before it runs the first. A wrong value still fails its own step when that step runs. On the command line, an option the command does not take exits with status 2.

## State and verification

AX refs belong to a window’s tree. Query again after UI changes. A `point:x,y` target uses window points from the top left. A `shot:id:x,y` target uses pixels of the recorded image, including its crop and scale. The session keeps a shot index so later CLI calls can resolve those coordinates.

A page attached over DevTools with no native window is read as an outline: one line for each link, button, field, heading or element with a role, with its name and its place in the page. An outline has no refs, so a target on a page is a name, a selector or a point, and a read that asks for `ref`, `menubar` or `skeleton` is refused. The read has the byte budget of an AX read: `maxBytes`, 8192 by default. `query`, `role` and `exactName` are applied to the whole page before the cut, so a filter finds what an unfiltered read left out. When elements are left out, `truncated` is true and the last line says how many.

A point means the same place on every route. For a CDP page bound to a native window, core finds the page’s web area in the window’s AX tree, checks its size against the page’s own viewport and zoom and its label against the page’s title, and converts the point to viewport pixels before sending it. The read stops two levels down, above what a page holds, so a large page costs no more than a small one, and the page’s element is read again by itself for the next point. A point outside the page, such as the toolbar, gets `bad_point` on the CDP route and goes by window events instead. So does a point under a menu, sheet, popover or dialog that the window has open over the page, and a point in a page that cannot be placed for certain: a page that is not showing (a background tab, or a window that is minimized, fully covered or on another desktop), a page shown at a scale of its own, or a window whose tree was cut short where another page of that size could be. A shot of a page with a negative window number is already in the page’s pixels, and the shot index records that.

A shot stops being a target when, after the look, its window was resized or redrawn at another generation, a scroll sent through this tool moved its content, or its owner was seen to click, scroll or type in it. The act is refused as `stale_shot` and a new look fixes it. The check runs before anyone is asked to approve the act, and again after each wait: an approval, the window's lease, the foreground.

Two of the three are certain.

The window's size and generation are read when the act begins, and again after a wait for a person (an approval, the foreground) and for the window's lease. With no wait, a reading up to 1.5 seconds old is used unless the helper said the window changed. Under a classifier the helper compares the generation itself and refuses a change as `stale_generation`.

A scroll is one sent through this tool, by this caller or another: a `scroll` act, an accessibility action that scrolls, or a `scroll_until` that sent a scroll step or asked the app to show the text. Its accessibility route asks for that even when the text is in view already, and the app may still move the content. A scroll that was sent and not answered counts, as an act and as a step of `scroll_until`: it may have been delivered. The mark is kept with the shot in the shot index, and a process that holds the shot reads the index again when it changed. So the mark holds from one CLI command to the next, and in a server that was running when a command line scrolled the window. With `--shots-file off` a process knows only the scrolls it sent itself. A `scroll_until` that took its container from a shot keeps that aim until it ends: its own steps make the shot stale for the calls after it. The mark does not cover a DevTools route that brings an element into view by itself, a `desktop_vla` run, keys that scroll, or raw `desktop_cdp`.

The owner's input is a best effort, and the absence of a refusal proves nothing. The helper reports it only for a window an agent holds, or while an agent holds the foreground. The helper's copy of a hold ends 20 to 60 seconds after the session's last act in the window, although `desktop_lease` with `list` still shows the window as held. Nothing listens between two CLI commands. So the first act in a window, an act after a pause of that length, and an act in a later CLI process cannot tell. Where the owner may be using the window, or its content moves by itself, look again right before the act, or target by name or ref.

A bare `point` is in window points. One that lies outside the window and inside the caller's last look at it can only have been read off that image: it is refused as `bad_point`, every time, with the `shot:id:x,y` spelling of the same numbers. One that lies inside both may be either. It is delivered as given, and the result carries a `hint` that names both readings, once for a caller and window. A point planned in one batch with the look carries none.

Keys mean the same on every route as well. On a CDP page, `keys` takes the native grammar (`cmd+a`, `shift+right`, `return`, `f2`) and sends what a keyboard would: each modifier as a key of its own, then the key with its name, code, key code and the flags held. A command combination that the browser itself turns into an edit, such as select all, undo or a move to the end of the line, carries that edit. The session shortcuts the native route refuses are refused here, and a name outside the grammar sends nothing. Typed text is a key press for each character a US keyboard has a key for, with Return and Tab as their keys. Any other character, such as an accented letter or an emoji, is inserted whole the way an input method commits it: the page gets input events and no key events, and a dead-key sequence or the Option layer is not played. `mods` on a click, drag or scroll are held through it. Keys or text that a page takes only part of, because it stops answering or its connection goes, are not to be sent again: the refusal is `retryable: false` with `detail.reason: "delivery_unknown"`, and `detail.combosSent` or `detail.typedChars` counts the combinations or characters that went out. Every key that went down is let go first, without waiting for the page. A page that shows a dialog takes no input, so a key that opened one is not heard coming up.

A JavaScript dialog stops a page: an `alert`, a `confirm`, a `prompt`, or the question a page asks before it is left. Nothing else reaches the page until the dialog is answered. Core turns the page’s events on before its first call on a connection, so it sees a dialog open. The act, intent or `cdp` call that raised it ends there and returns `dialog` with the type and message, in the time of the act and not of a timeout. While the dialog is open, `windows` lists it on the page’s line and every other read or act on that page is refused as `dialog_open`. Answer with `act dialog` and `name` set to `accept` or `dismiss`. `text` is what an accepted prompt returns, and without it the prompt returns what it held. If the page opens another dialog as it goes on, the answer returns that one as `dialog`. Chrome lets only the connection that saw a dialog open answer it, so a dialog still open when a connection closes is dismissed. A single CLI command closes its connection as it returns and prints what it dismissed as `dismissedOnExit`. To accept a dialog from the command line, put the act and the answer in one `batch`. A page held by a dialog from before the connection, or by a script that never yields, is refused within two seconds as `timeout` with `reason: "page_not_answering"`. A person can answer that dialog in the browser window, and `cdp Page.reload` clears it.

Low-level acts can report `changed`, `no_effect` or `unknown`. A batch stops on `no_effect` when a click or press precedes untargeted typing or keys in the same window. A ref-targeted type focuses its own element. Set `requireEffect` to `"changed"` on a prerequisite act to require a visible change. After partial keyboard delivery, focus loss returns `reason: "focus_changed"` with `typedChars` or `combosSent` in the refusal detail. Inspect the window before deciding what input remains. Inspect focus restoration separately. The [eval suite](../evals/README.md) uses independent verifiers for task state and focus changes.

An act whose reply never arrives, because the helper timed out or its connection dropped, returns `retryable: false` with `detail.reason: "delivery_unknown"`. The input may have landed, so read the window before sending it again. After a `timeout` the act may also still be running, a long `type` for instance: releasing its lease stops it. An intent stops there instead of trying another route, and a batch ends at that step even with `continueOnError`. An act that could not be written to the socket, because the helper had already gone, was never sent and stays `retryable: true`.
