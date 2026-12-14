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
| `choose` | AX → foreground |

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

Low-level acts can report `changed`, `no_effect` or `unknown`. A batch stops on `no_effect` when a click or press precedes untargeted typing or keys in the same window. A ref-targeted type focuses its own element. Set `requireEffect` to `"changed"` on a prerequisite act to require a visible change. After partial keyboard delivery, focus loss returns `reason: "focus_changed"` with `typedChars` or `combosSent` in the refusal detail. Inspect the window before deciding what input remains. Inspect focus restoration separately. The [eval suite](../evals/README.md) uses independent verifiers for task state and focus changes.
