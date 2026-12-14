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
| `choose` | AX → foreground |

`set_field` without `submit` does not take a write that changed nothing for a success. Its first route lets the helper repair a field that acknowledges an accessibility write and ignores it, as WebKit inputs do. When the helper still reports `no_effect`, the field is read:

- It already held the text: ok, with `already: true` in `detail`. Nothing needed doing, so a batch step that requires an effect passes too.
- It shows the text at one of two more looks, 150 ms apart: ok, reported as `changed`.
- It does not hold the text: a miss, `no_effect` with `reason: "write_ignored"`, both lengths and `retryable: false`. The same call would be ignored again, so another route goes on from the miss, and its message names what works.
- Its value cannot be read, as a password field's cannot: the helper's answer stands.

Older helpers type at the caret. After a reported `no_effect` the router checks that the field is still empty before typing. Helpers with `set_value_keys` replace the whole field by ref, including on the event and foreground routes. With `submit` and no explicit `expect`, the router checks for a sign of submission after a confirmed replacement. If the same readable field and window show no sign, the result is `inconclusive` with `reason: "submit_not_seen"`. A field that cannot be read then is not typed into: the intent ends with `reason: "value_unknown"` and `retryable: true`, since nothing was sent after the write and a read can work the next time. What they typed is read back, and text found in the field is reported as `changed`. A field that holds other text is not typed into: the intent ends at the miss, and its message says how the text can be replaced. With `submit` the helper itself refuses to submit a field that did not take the write, and the same rule holds. A write that shows only after that refusal is neither typed over nor called ok: nothing was submitted, so the intent ends with `reason: "not_submitted"` and `retryable: true`, and the same call again submits what the field holds. An empty text is never typed: keys cannot empty a field, so the routes that type are skipped for it.

Text that was sent and is not in the field ends the intent, whether a route typed it or the helper's repair did, and the same call is not to be sent again (`retryable: false`). The reasons are the helper's for the same two cases: `delivery_unknown` for a field that reads as it did before, and `value_mismatch` with both lengths for one that changed. Neither carries the text. A write that may have happened, as when the app answered it with an error after it was sent, ends the intent with `reason: "delivery_unknown"` too: no other route sends the text a second time.

The repair can paste, so an automatic `set_field` can use the pasteboard. In the app's key window the helper saves what the general pasteboard holds, stages the text there, presses the app's Edit > Paste and puts back what it saved. This is part of the act: the `clipboard` policy class is not asked. An attempt that touched the pasteboard says so in the `detail` of its result or of its refusal: `clipboardChanged: true`, and `restoration`. When another route ends the intent, they stay on that attempt's entry in `attempts`. `restoration` says how putting back went: `skippedChanged` or `failed` means the clipboard may not hold what it held. See [Clipboard](clipboard.md) for what restoring cannot undo. `--strategy ax` and an intent with `submit` send the plain write, which never pastes. The foreground route can paste as `act type` does: a text with `@` or a character outside ASCII.

Use `--strategy ax`, `cdp`, `event`, `vla` or `foreground` to constrain an intent. Native background event drags are unreliable, so automatic drags skip that route. A page attached without a native window uses a negative window number. Keep DevTools endpoints private.

## Choose in a dropdown

`choose` brings a control to one of its options by the option's text. `set_field` does not set a pop-up. It acts only on a control that holds options:

| Control | Role |
| --- | --- |
| A pop-up button. A page's `<select>` is one, and so is a button that a page gives a list or a menu | `AXPopUpButton` |
| A menu button | `AXMenuButton` |
| A combo box | `AXComboBox` |
| A list itself: a list box, or the table or outline that an app draws one as | `AXList`, `AXTable`, `AXOutline` |
| A text field, only by ref, and only where it names a list as its own or says whether it is expanded | `AXTextField`, `AXSearchField` |

Anything else is refused as `bad_request` with `reason: not_a_dropdown` and the role that was found in `error.detail.role`. That happens before the window comes forward and before anything is sent, because a press on a button, a link or a checkbox is that control's own command. A name is resolved among dropdowns only. Where it fits several of one kind alike, or only things that hold no options, nothing is sent and the intent ends as `not_found`. `error.detail.candidates` then has the lines of what the name fits, each starting with a ref to aim at.

Use `intent choose --window 123 --target "Deck" --text "Upper deck"`, or `{"verb":"choose","window":123,"target":"Deck","text":"Upper deck"}` over MCP. Both routes send one [helper action](../native/Sources/ScreenCore/ChooseOption.swift), which is also `act action --name choose --text "Upper deck" --target ref:e12`.

The helper reads the control first. Where the control itself reads the option as chosen, the reply has `already: true` and nothing was sent. `already` means exactly that. What a field holds is text and not a choice, so a combo box is never `already` by its text. An option that is found chosen only once its list had to be opened is not pressed either. It comes back with `delivery: none` and `opened`, and without `already`.

The text is matched against what the control offers: exactly, then ignoring case and spacing, then as the one option that starts with it or contains it. After a choice the control is read back. `verified` is true only where the control reads the option as chosen: its value, a row that reads selected, or text that the control wrote into its field. Text that the call typed into the field is there whatever was chosen, and counts for nothing. `detail` has `chosen`, `valueAfter`, `verified`, `delivery` and, where a list had to open, `opened`. A choice that left the control showing its old value fails as `no_effect` and is not tried a second way. Read the window before choosing again.

When nothing is chosen, whatever the call opened is closed again first, and `error.detail.reason` says why:

| Reason | What happened | The intent |
| --- | --- | --- |
| `option_not_found` | The options were read to the end and none fits the text. Up to 20 of them are in `error.detail.options` | Ends as `not_found` |
| `option_ambiguous` | The text fits several options. `candidates` names up to 8 of them and `matches` counts them. Options that read the same cannot be told apart by any text: `positions` says where they are in the list, and the one that is meant is pressed by its ref. `choose` takes no position | Ends as `not_found` |
| `option_inexact` | The text is only part of an option's name where the name is needed in full: under a target policy, or in a list that was read in part. The options that hold the text are in `candidates` | Ends as `not_found` |
| `options_unread` | The list could not be read (`read: 0`), or it was read in part: a menu is read up to 1,000 items and a list up to 800 rows. The option may be there, so this is not `not_found`. `read` counts the entries that were read and `options` has the first of them | Goes on to the foreground route |
| `opens_menu` | The list opens only as a menu, which the background leaves closed | Goes on to the foreground route |
| `key_window` | The text has to be typed into the control, and keys sent in the background would not reach this window | Goes on to the foreground route |
| `options_changed` | The list changed between the read and the choice | Goes on where nothing had been sent, and ends otherwise |
| `disabled` | The option is disabled. A disabled option is never pressed, selected or clicked | Ends |
| `unsupported_action` | The option takes no press, no selection and no click, or the method that was asked for forbids the keys it needs | Ends |
| `not_a_dropdown`, `option_text` | The request cannot work as written. Both are `bad_request` | Ends |
| `secure_field`, `focus_changed`, `user_active` | A password field holds the keyboard, the keyboard left the window, or the person started using it. Nothing more was sent | Ends |
| `delivery_unknown` | A step that may have chosen went out and its outcome is not known | Ends. Read the control before choosing again |

`retryable` is true only where nothing at all was sent and the same call may work if it is sent again: the options could not be read, they changed under the call, or the person was using the window. A refusal that asks for something else (another method, another text) is `retryable: false`, because the same call would be refused again, and its sentence names the way that works. The sentence ends with "Nothing was sent." where nothing went out, and with "Nothing was chosen." where a list was opened or text was typed on the way. A refusal is bounded in bytes as well as in characters: an option is cut at 60 characters and 120 bytes, and a list of them at 1,200 bytes.

| Control | In the background | With the window in front |
| --- | --- | --- |
| A pop-up or menu button that lists its items while closed | The item is pressed. No menu opens | The same |
| A pop-up or menu button that lists nothing until it opens | Left closed: `needs_foreground` with `reason: opens_menu` | The menu is opened, the item pressed and anything left open closed |
| A page's `<select>` | Where it lists its options while closed, the option is pressed there and no menu opens. Where it lists none, or the listed option takes no press, it is left closed as above | The menu is opened and the option is pressed in it |
| A combo box, or a button with a list the page draws | Opened by accessibility, by giving its field the focus or by a click, and never by a key. Filtered by the text where it has a field, then the option is pressed | The same |
| A list, or a table used as one | The row is pressed or selected. Nothing opens | The same |

A native menu takes the keyboard of the whole desktop while it is up, so the background route never opens one on purpose. If a press put one up anyway, the call closes it and says so: `tookFocus` is true and `focusRestored` reports whether the menu is gone. `AXShowMenu` is never sent inside web content, where it opens the browser's context menu. Text typed into a free-text field is not a choice: fill an input that only suggests values with `set_field`. With `--strategy ax` no key or pointer event is sent at all.

Choosing never passes through another option. A control can act on every change, and a key in a closed list moves through its options, so no key goes into one: nothing is typed ahead and no arrow key opens a list. The one option is taken in a single step that can land nowhere else: a press on its element, a selection written to its row, or a click that lands on it. The only keys this verb sends are the text typed into a combo box's own field, and an Escape that closes a list the call opened.

Both keys go only where they can reach nothing else. The text goes into the field through its selection where the field takes that, which needs no keyboard. Otherwise it is typed, into an empty field only, once that field holds the keyboard focus. The Escape goes out only while the list is still open, keys reach this window, no password field holds the keyboard, and the focus is on the control, in the list or in the dropdown's own field. Anywhere else it would be the Escape of whatever holds the keyboard, such as another field or a dialog. Then nothing is sent, the reply has `closed: false`, and its sentence says that a list this call opened may still be open. Nothing at all is sent once the person has started using the window.

An option is sent once, because it can be a command. A step that the app took, or may have taken, is never followed by another: not in the same call, whatever the control shows afterwards, and not on the next route. A refusal after such a step carries `reason: delivery_unknown` and ends the intent, and so does a request whose answer never came back. The foreground route runs only after a refusal that says no option was sent and that the window in front would change something: one of the three reasons marked above, or `retryable: true`. A menu button's items are commands: one is pressed once and comes back with `verified: false`, since the button shows no choice to read back.

Options are read through the groups that hold them. A select's `<optgroup>` and a labelled group in a list box are sections: the options inside are read in the list's order, and the section's title is not an option. Neither is a separator or a heading. A disabled entry is not on offer either: a miss does not list it, and it never competes with an option that fits the text as well. That covers the title of a group, which an open menu lists as a disabled item among the options. A text that names a disabled option, and nothing that can be chosen as well or better, is refused with `reason: disabled` and nothing is pressed.

A list that a page draws somewhere else, and that the control does not name, is taken to be the list that came up when the control was opened. All of its options are read, so a miss names them. Where what came up is not a list, only elements that carry the wanted text can be found. A miss there is `options_unread`, because what the control offers was never read. Many lists mark the row that typed text highlights as selected. A selected row therefore counts as already chosen in a list that is the control itself. In a list that opened for the call it counts only while the call has typed nothing, and the control does not show another of its options.

Under a policy that asks, one approval covers one route. The host is shown the control and the option, and its answer covers everything the helper sends to carry that one choice out: a focus, the option's text typed as a filter, the presses that open the control and take the option, a click and the Escape. The route that brings the window forward is a second question. The option's text is the caller's own word. It is shown as written, whatever characters it holds, and nothing in it is split or read as a path.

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

## Replacing a value

A `set_value` is answered from the field it was aimed at, read after each way of writing. The ways depend on the control and the method, and the first that leaves the value there ends the act. A text field gets an accessibility write, and under `auto` or `foreground` a replacement through its selection and then the keyboard when it reads as before. `method: "event"` is the keyboard alone: what the field holds is selected and the text is typed over it, so nothing is added to what was there, and the pasteboard is not used. A text area outside web content is replaced through its selection first, which its app handles as an edit; a plain value write there leaves a document unmarked as changed. A slider or a stepper gets the write as the kind of value it holds and then as the other kind, since a web number input holds text and is emptied by a number. In a web page WebKit puts a written value in whichever field has the page's focus, so a plain field that does not say it has that focus is pressed first (`focus_press: true`), a field that already holds the value is not written to, and a password field holding that focus stops the write. A value that still ends up in the other field is `reason: "wrong_field"` with `landedIn` (its role and label) and `retryable: false`. A control that reads as it did before with nothing else sent is `reason: "write_ignored"` and safe to send again; one that changed and holds something else is `reason: "value_mismatch"`. Select All is followed by a paste or keys only where it is known to have selected the field: the app names the field as its keyboard focus, or the field reports the whole of its text selected. Otherwise the refusal is `reason: "selection_unconfirmed"` and nothing is typed. A password field keeps its one accessibility write and is never read back. A helper that can do this says `capabilities.set_value_keys`, and `set_field` then sends `set_value` on its typing routes for a ref, so those routes replace the field's text too.
