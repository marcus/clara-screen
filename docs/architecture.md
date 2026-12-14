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

The [route table](../packages/core/src/router/types.ts) orders candidates. Inapplicable routes are skipped. A terminal refusal such as `hidden_app`, `stopped` or `user_denied` ends the intent. So does a click that may have happened: when the helper reports an error after the click left it, a press does not return in time because it opened a dialog or a menu, or a page does not answer the click, the intent ends with `retryable: false` and `reason: "delivery_unknown"` instead of clicking the same control again by another route. Read the window again before sending more input. If it shows that nothing happened, send the click again with the `strategy` the message names: the next route that can take the same target, or the same route where there is no other. With `expect`, the message also says whether the check passed, failed or was inconclusive. A check that only the click can satisfy settles the question, and one that held before the click does not. The same holds for every verb when the sender itself marks a refusal `reason: "delivery_unknown"`: the helper does for a press or a named action the app did not confirm, and the DevTools backend does for an `Input` method whose reply did not come, which `desktop_act` reports the same way. A pointer move with no button held is not counted: nothing was pressed, so a click whose first move was not answered goes on to the next route. A scroll is the exception on both sides. It may have happened too, and its refusal is not retryable, but it names no reason: `scroll_until` looks for the text before each step, so the next route goes on from wherever the window is. A refusal that is certain, such as `reason: "unsupported_action"`, still moves on to the next route.

| Verb | Candidate order |
| --- | --- |
| `click` | AX → CDP → VLA → window event → foreground |
| `drag` | CDP → VLA over CDP → VLA in foreground → foreground |
| `set_field` | AX → CDP → window event → foreground |
| `menu` | AX → VLA → foreground |
| `scroll_until` | AX → CDP → window event → foreground |

`set_field` without `submit` does not take a write that changed nothing for a success. Its first route lets the helper repair a field that acknowledges an accessibility write and ignores it, as WebKit inputs do. When the helper still reports `no_effect`, the field is read:

- It already held the text: ok, with `already: true` in `detail`. Nothing needed doing, so a batch step that requires an effect passes too.
- It shows the text at one of two more looks, 150 ms apart: ok, reported as `changed`.
- It does not hold the text: a miss, `no_effect` with `reason: "write_ignored"`, both lengths and `retryable: false`. The same call would be ignored again, so another route goes on from the miss, and its message names what works.
- Its value cannot be read, as a password field's cannot: the helper's answer stands.

What the next routes type lands at the caret, beside what a field holds. So after a miss they type only into a field that reads empty, and look at it once more before they do. A field that cannot be read then is not typed into: the intent ends with `reason: "value_unknown"` and `retryable: true`, since nothing was sent after the write and a read can work the next time. What they typed is read back, and text found in the field is reported as `changed`. A field that holds other text is not typed into: the intent ends at the miss, and its message says how the text can be replaced. With `submit` the helper itself refuses to submit a field that did not take the write, and the same rule holds. A write that shows only after that refusal is neither typed over nor called ok: nothing was submitted, so the intent ends with `reason: "not_submitted"` and `retryable: true`, and the same call again submits what the field holds. An empty text is never typed: keys cannot empty a field, so the routes that type are skipped for it.

Text that was sent and is not in the field ends the intent, whether a route typed it or the helper's repair did, and the same call is not to be sent again (`retryable: false`). The reasons are the helper's for the same two cases: `delivery_unknown` for a field that reads as it did before, and `value_mismatch` with both lengths for one that changed. Neither carries the text. A write that may have happened, as when the app answered it with an error after it was sent, ends the intent with `reason: "delivery_unknown"` too: no other route sends the text a second time.

The repair can paste, so an automatic `set_field` can use the pasteboard. In the app's key window the helper saves what the general pasteboard holds, stages the text there, presses the app's Edit > Paste and puts back what it saved. This is part of the act: the `clipboard` policy class is not asked. An attempt that touched the pasteboard says so in the `detail` of its result or of its refusal: `clipboardChanged: true`, and `restoration`. When another route ends the intent, they stay on that attempt's entry in `attempts`. `restoration` says how putting back went: `skippedChanged` or `failed` means the clipboard may not hold what it held. See [Clipboard](clipboard.md) for what restoring cannot undo. `--strategy ax` and an intent with `submit` send the plain write, which never pastes. The foreground route can paste as `act type` does: a text with `@` or a character outside ASCII.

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

## State and verification

AX refs belong to a window’s tree. Query again after UI changes. A `point:x,y` target uses window points from the top left. A `shot:id:x,y` target uses pixels of the recorded image, including its crop and scale. The session keeps a shot index so later CLI calls can resolve those coordinates.

Low-level acts can report `changed`, `no_effect` or `unknown`. A batch stops on `no_effect` when a click or press precedes untargeted typing or keys in the same window. A ref-targeted type focuses its own element. Set `requireEffect` to `"changed"` on a prerequisite act to require a visible change. After partial keyboard delivery, focus loss returns `reason: "focus_changed"` with `typedChars` or `combosSent` in the refusal detail. A look the app did not answer returns `reason: "focus_unknown"` with the same counts: the keyboard was not seen to move. Inspect the window before deciding what input remains. Inspect focus restoration separately. The [eval suite](../evals/README.md) uses independent verifiers for task state and focus changes.

A `type` aimed at a text field by ref sends no key while the app names another element as its keyboard focus, or does not answer where its focus is. A field the app already names as its focused element is typed into as it is, and focus on something the field owns, such as the highlighted option of a combo box's list, counts as focus on the field. Otherwise the field is focused through accessibility and, when it refuses that or the app goes on naming another element, clicked once at its middle. After that click the caret is put at the end of what the field holds, and the reply carries `caret_at_end`. An app that still names another element, such as an address bar or another input, gets no key: the refusal is `needs_foreground` with `reason: "focus_elsewhere"`. It is safe to send again only when no click went. After a click it is `retryable: false` and carries `focus_click`. An app that named another element and then says it has none is refused the same way. An app that does not answer is refused with `reason: "focus_unknown"`: a read that failed is never taken for an app with nothing focused. Once a click has gone and the app does not say where its keyboard is, the reason is `delivery_unknown`. A field that refuses focus and cannot be clicked is refused with `reason: "focus_refused"`. An app that says it has no focused element, or names only the page or window the field is in, cannot confirm the field, so the keys go and the reply carries `focus_confirmed: false`.

What was typed is read back. Once keys or a paste have gone, no insert, paste or keys carry the text again. One write can follow: a field that was empty and does not hold the text is replaced whole through its selection, only while the app still names it as its keyboard focus, and the reply carries `repaired: true`. A one-line field that reads as it did before is a miss with `reason: "delivery_unknown"` and `retryable: false`, unless the selection read before the keys was the text itself. One that changed must be what it held with one run replaced by the typed text. If it is not, the refusal is `reason: "value_mismatch"` with `expectedLength`, `actualLength` and `typedLength`, never the text. Whenever `typedLength` is present, `expectedLength` is an upper bound: what the field held plus what was typed. A text area need not repeat what was typed, as in a terminal or a code editor, so there the reply is `no_effect`. During a long `type` the window that has the keyboard is checked again every eight characters.


An act's reply names what its verdict rests on in `basis`. For `changed` it lists the kinds of evidence that changed. For `no_effect` it lists the kinds that stayed the same where a change was due: the picture around a pointer click, or the state the act was aimed at. For `unknown` it lists kinds that changed without settling it, and it is absent when nothing could be compared.

| Kind | What was compared |
| --- | --- |
| `state`, `label`, `gone` | The element acted on: its value, selection, expanded or enabled state, its name, whether it is still there |
| `pixels`, `window_pixels` | The picture around the point, and the picture of the window away from it |
| `focus` | The app's focused element, or the window coming forward |
| `chrome`, `menu` | A window above the app layer that opened or closed, and a menu |
| `windows` | Another window of the app that opened or closed, such as a sheet, a dialog or a document |
| `window_closed`, `window_minimized`, `window_frame`, `title` | The window itself |
| `sort` | A table's sort order after a column header press |

A click sent as pointer events, by point or by ref, is judged by the picture, by keyboard focus, by windows above the app layer and by the app's other windows. A picture that reads the same is looked at twice more before it counts as `no_effect`. An accessibility press takes no capture. It is judged by the element it pressed, that element's window and the app's other windows, and it is `no_effect` only where the element's own state was the target, as on a checkbox, and no window came or went. A focus act is `no_effect` only when the element had the focus already.

A drag with the real pointer is judged by the picture. A drag sent as window events is `changed` only when the window itself moved. Its release may never reach the view, and a drag that started and is still held changes the picture too, so a picture that changed is `unknown` there, with `basis: ["pixels"]`.

The menu bar's status windows, such as a clock, a meter or the mark shown while the screen is captured, do not count as windows above the app layer. A left click whose `changed` rests only on `chrome`, or on `window_pixels` beside a new window title, is reported as `unknown` with `incidentalChange`. Anything nearer in `basis` keeps it `changed`.

## Clicks in web content

A plain left click on a ref inside a web page is a short ladder in the helper, not one method.

1. A press on the element, or on the link or button around a text or an icon. `acted` names what was pressed.
2. Keyboard focus on the control and the key for its role: Return on a link, Space on a button, a pop-up or a checkbox, Down on a combo box that only offers a list.
3. A window-targeted pointer event at the middle of the ref.

`method: "ax"` stops after the second, and `method: "event"` is the third alone. One way follows another only when the first is known to have missed: it could not be sent, the app refused it outright, or it left a button, a pop-up, a disclosure or a list-only combo box that lists `AXExpanded` still reading closed. A press that may have happened ends the click with the uncertain error it always had, so nothing is pressed twice. A place to type is never given a key or called closed, since a click there is for the caret. Neither is a row or a tree item, which a click selects.

`methodUsed` is the way that answered (`ax`, `ax_focus_key` or `event`), and `tried` lists each earlier way with what came of it, such as `{"method":"ax","result":"still_closed"}`. A control that still reads closed after the last way is refused with `reason: "still_closed"` and the whole `tried` list: as `needs_foreground`, or under `method: "ax"` as the helper's `failed`, which a caller sees as `unavailable` with `detail.helperCode: "failed"`. An intent then moves to its next route. With `expect` it checks the postcondition and stops, as after any input that was delivered.

A click by point on a page's canvas, such as a spreadsheet grid or a drawing, is always a pointer event at that point. A press carries no coordinates.

A `set_value` is answered from the field it was aimed at, read after each way of writing. The ways depend on the control and the method, and the first that leaves the value there ends the act. A text field gets an accessibility write, and under `auto` or `foreground` a replacement through its selection and then the keyboard when it reads as before. `method: "event"` is the keyboard alone: what the field holds is selected and the text is typed over it, so nothing is added to what was there, and the pasteboard is not used. A text area outside web content is replaced through its selection first, which its app handles as an edit; a plain value write there leaves a document unmarked as changed. A slider or a stepper gets the write as the kind of value it holds and then as the other kind, since a web number input holds text and is emptied by a number. In a web page WebKit puts a written value in whichever field has the page's focus, so a plain field that does not say it has that focus is pressed first (`focus_press: true`), a field that already holds the value is not written to, and a password field holding that focus stops the write. A value that still ends up in the other field is `reason: "wrong_field"` with `landedIn` (its role and label) and `retryable: false`. A control that reads as it did before with nothing else sent is `reason: "write_ignored"` and safe to send again; one that changed and holds something else is `reason: "value_mismatch"`. Select All is followed by a paste or keys only where it is known to have selected the field: the app names the field as its keyboard focus, or the field reports the whole of its text selected. Otherwise the refusal is `reason: "selection_unconfirmed"` and nothing is typed. A password field keeps its one accessibility write and is never read back. A helper that can do this says `capabilities.set_value_keys`, and `set_field` then sends `set_value` on its typing routes for a ref, so those routes replace the field's text too.
