---
name: clara-screen
description: Use Clara Screen to inspect or drive macOS windows through desktop_* tools or the clara-screen CLI when a task needs desktop interaction.
---

# Clara Screen

## Find the window and check access

1. Call `desktop_windows`. Match the app, title and frame, then use its window number.
2. Call `desktop_health` to check backends, leases and blockers.
3. Call `desktop_policy` with `action: "show"` for your profile and app rules. Respect refusals.

**Stop immediately** on any `blocker`, including in `error.detail.blocker`, or if you see a permission prompt (`tcc_modal`), Gatekeeper, login or CAPTCHA. Tell the user what needs attention. Never dismiss or bypass security prompts.

An `unavailable` error that carries `error.detail.reason` comes from a running helper that refused that one act, and its message says why. What to do next depends on the reason:

- `disabled` or `unsupported_action`: the same call gets the same answer. Change the target or the act, or first do what enables the control.
- `not_settable` (a read-only value): nothing was written, so another way is safe to try, such as `type` into the field.
- `secure_field` (a password field under the point or holding the keyboard): do not repeat the call.
- `value_mismatch` or `focus_changed`: text was already sent. Do not send it again. Read the field first.

## Work in the background first

- Read `desktop_ax` with `fresh: true`. Target a unique role and exact name or a current ref such as `ref:e12`. If an empty sheet or dialog reports `sheetInParentWindow` (helper field `sheet_in_parent_window`), read that parent window's AX tree.
- Prefer `ax`, then `window_event`. Use `desktop_intent` with `strategy` or `desktop_act` with `method`. The background values are `"ax"` and `"event"`.
- To put a control in a state, use `desktop_act` with `act: "action"`, its ref and `name`: `check`, `uncheck`, `expand`, `collapse`, `select`, `clear` or `scroll_to`. The result carries the state read back (`checked`, `expanded`, `selected`, `visible`), and `already: true` when it was so and nothing needed doing (never from `scroll_to`, which always asks the app to scroll). Do not press and read again to find out. `select` is the element's own selected state (a row, a tab, a cell through its row), not a dropdown's option. In a batch, a step that read back the state its verb names passes `requireEffect`, and one that read back the other state fails it.
- Move or resize with `desktop_window` in global points. A display to the left can have negative X. Set `display` (CLI `--display main|secondary|id`) to center omitted axes and clamp placement to the visible work area.
- For unlabeled controls, use `desktop_look` with a `crop` in window points. Target pixels in that returned image with `shot:<id>:x,y`. Never guess window coordinates. If `occluded: true`, macOS may have frozen the pixels. Use a fresh `desktop_ax` read instead.

A `stale_shot` refusal means that after that look the window changed, you scrolled it, or its owner was seen using it. Look again and aim at the new image. No refusal does not mean the picture is current: the owner is seen only in a window you hold, for under a minute after your last act there, and never between two CLI commands. A picture is a moment: after a pause, or on content that moves by itself such as a live table or a feed, look again or target by name or ref. A bare `point:x,y` is in window points, never image pixels. One that fits only the image is refused as `bad_point` with the `shot:` spelling to send. When a result carries a `hint`, read it before the next act.
## Choose in a dropdown

Use `desktop_intent` with `verb: "choose"`, the control as `target` and the option as `text` for a pop-up button, a page select, a combo box or a list. `set_field` does not set a pop-up, and pressing one in the background can open a menu that takes the keyboard of the whole desktop.

- The target has to be a dropdown. A name that fits none, or several alike, ends as `not_found` with the lines it fits in `error.detail.candidates`: aim at one by its ref. A ref to anything else is a `bad_request` that names its role.
- `detail.already` means the control read the option as chosen and nothing was sent. `detail.verified: false` means the control did not read the choice back, and text typed into a combo box's field does not count: read the control before going on.
- `not_found` lists what the control offers in `error.detail.options`, or the options the text fits in `error.detail.candidates`. Send the full text of one. Options that read the same come with `positions`: press the one you mean by its ref.
- A list that could not be read, or was read in part, is not `not_found`: `error.detail.reason` is `options_unread`. Read the control and press the option by its ref.
- A menu that has to open is left closed in the background and the intent moves to the foreground route. Check policy first, and check `tookFocus` and `focusRestored` afterwards.
- An option is sent once, and no key goes into a closed list. `error.detail.reason: "delivery_unknown"` means the option may have been chosen: read the control before you choose again. `closed: false` means a list the call opened may still be open.
- One approval per route covers what `choose` sends on it: a focus, typed text, presses, a click and an Escape.

## Find a menu or status item

On an app window, `desktop_ax` with `menubar: true` (CLI `--menubar`) reads the left-side main menu bar, including File and Edit.

To choose a command, call `desktop_intent` with `verb: "menu"` and a `path` from the menu bar down to the command, such as `"Format>Font>Bold"` (CLI `intent menu --path`; `›` separates as `>` does). Each name is the whole title of an item under the one before it, so a title that repeats in another menu is not confused, and part of a title names nothing. Case does not matter, plain quotes and hyphens find the typographic ones an app writes (`What's New`, `Wi-Fi`), and a trailing `…` may be left out: `Save` finds `Save…`. Only the last item is pressed.

A path that cannot be followed presses nothing and says where it stopped. A name that is not there is `not_found`, with the menu's items in `error.detail.available`: take the title from there (`Undo Typing`, not `Undo`). A menu that names the owner's windows, documents or pages (Window, Open Recent, History, Bookmarks) is not listed: `error.detail.withheld` is true, and `error.detail.ref` is the item to read with `desktop_ax` and `menubar: true`. Two items with one title are a `bad_request` with both in `error.detail.candidates`: press the one you mean with `desktop_act` and its ref. A path that ends at a menu is a `bad_request` as well, with that menu's items. A disabled item is `needs_foreground` in the background, and `unavailable` when the app is already in front. The Apple menu and the Services menu are refused.

The last item is pressed once. When the app answers that press with an error or does not answer in time, the command may have run (one that opens a dialog looks like that), so the intent ends without trying another route: `error.detail.reason` is `delivery_unknown`. Read the window before you choose the command again.

A command of the menu bar acts on its app's key window, not on the window you named. While another window of the app is the key window, a press on the command is refused as `needs_foreground` with `error.detail.reason` `key_window`, so Close or Save cannot land in the other one. `desktop_intent` with the default strategy then brings your window forward, chooses the command again and gives the keyboard back to the window that had it. With `desktop_act`, press the item by its ref in one `desktop_batch` with `holdForeground: true`: the batch brings your window forward first and hands back when it ends. A `focus` act on its own may not last: when the app was in front already, the window that had the keyboard gets it back as soon as that act ends. Nothing in the Apple menu is pressed, by path or by ref.

Some menus add items only while they are open. A menu that lists nothing is opened to be read and closed again if the path fails. For one that lists only some of its items, press the item that opens it with `desktop_act` and its ref, read it with `desktop_ax` (`menubar: true`, `fresh: true`, `ref` set to that item) and press the item you want by its ref.

For right-side status items (`NSStatusItem` or tray icons), including apps with no windows, use Clara Screen directly. No System Events scripting is needed.

1. Call `desktop_windows` with `app: "Window Server"` and find `title: "Menubar"` on the intended display.
2. Call `desktop_ax` with that window number and `query` set to the app or icon label. Omit `query` to list all status items.
3. Use `desktop_act` with `act: "press"` and the item’s ref. If it opens a menu, read the same window with `desktop_ax`, `ref` set to the status item and `fresh: true`. Press the menu entry by its own ref. Check `desktop_windows` for a new panel or Settings window.

If a background action reports `targetAlreadyFront`, the app was already in front during user activity. Check focus before sending more input.

## Type into a field

- Name the field: `desktop_act` with `act: "type"` and its ref. No key is sent while the app names another element as its keyboard focus, or does not answer where its focus is.
- `focusConfirmed: false` means the keys went although the app did not name the field: it says it has no focused element, or names only the page or window the field is in. Read the field before relying on it.
- `focusClick: true` means the field was clicked once to bring the keyboard to it. The caret is then put at the end of what the field holds. `caretAtEnd: false` means it could not be, so the text went in where the click landed.
- `reason: "focus_elsewhere"` means an address bar, another input or another window of the app kept the keyboard and nothing was typed. With `retryable: true` nothing was sent: retry with `method: "foreground"`. With `focusClick: true` a click went and changed nothing: read the window first. From `method: "foreground"` the same call gets the same answer, and so it does after `reason: "focus_refused"` (the field refused focus and could not be clicked). Use `method: "ax"`, which inserts through accessibility, or `set_value`, which replaces the value. Neither needs keyboard focus.
- `reason: "focus_unknown"` means the app did not answer where its keyboard is. With `retryable: true` nothing was sent: send the call again. With `typedChars` or `combosSent` the input stopped midway and the keyboard may not have moved: read the window, then send the rest.
- A `type` with no target goes to whatever holds the window's keyboard focus. Use it only when you know what that is.
- Do not send anything again after `reason: "delivery_unknown"` (keys or a paste went out and the field reads as before, or with `focusClick: true` a click went and the app then did not say where its keyboard is), `"value_mismatch"` (the field changed and what was typed does not account for the change) or `"focus_changed"` (another window took the keyboard; `typedChars` says how far it got). Read the window first. A mismatch carries lengths, never the text: `actualLength`, and `expectedLength`, which is an upper bound (what the field held plus what was typed) whenever `typedLength` is there too.
- A terminal or a code editor can keep typed text out of its accessibility value, so `effect: "no_effect"` or `"unknown"` after typing there proves nothing. Check with `desktop_look`.

## Set a field's value

- `desktop_act` with `act: "set_value"` and a ref replaces what the field holds. The answer comes from reading that field afterwards: ok means it holds the value, or that its value cannot be read (a password field).
- `method: "auto"` writes through accessibility and repairs a field that ignores the write. `method: "event"` selects the field's text and types over it, and never uses the pasteboard.
- `reason: "write_ignored"`: the control reads as before and nothing else was sent. Try the method or action the message names.
- `reason: "wrong_field"`: in a web page the value went into the field named in `landedIn`. Put that field right before sending anything else.
- `reason: "selection_unconfirmed"`: nothing was typed, because the field could not be shown to have the keyboard. Click it and send the value again.
- `reason: "value_mismatch"`: the field changed and holds something else (a slider kept to its steps, a field rewrote the text). Read it before sending more.

## Hold focus for dependent steps

Native drags need `foreground`. Background menus that return `needs_foreground`, inline Finder rename and some Electron or web controls can need it too. Check policy before taking focus.

Group dependent actions in one `desktop_batch` with `holdForeground: true`. Put the target window first and set `method: "foreground"` on the actions that need it. For example, after verifying the Finder selection, send Return, type the new name and send Return in the same batch. Focus restores once at the end. Check top-level `tookFocus` and `focusRestored`. A null value leaves handback unconfirmed. A hold ends after two minutes, at whichever step it has reached, so keep such a batch short.

## Click inside a web page

Click page text or an icon by its ref. The helper presses the link or button around it and names it in `acted`. If a pop-up or a menu button stays closed, it tries keyboard focus plus the control's key, then a background pointer event. `methodUsed` names the way that answered (`ax`, `ax_focus_key` or `event`) and `tried` lists the ways before it.

A refusal with `reason: "still_closed"` means the control still reads closed after every background way in `tried`. Retry once with `method: "foreground"`. A failed press with no `reason` may have happened. Read the element before sending anything else.

On a canvas, such as a spreadsheet grid or a drawing, click by point. That click is always a pointer event at the point.

In an Electron app, untargeted typing after a background click follows the last real keyboard focus, which can be another editor. Type into a ref, or put the click and the typing in one `desktop_batch` with `holdForeground: true`.

## Guide the optional visual pointer

For `desktop_vla` (Dexter), pass a tight `roi` in window points with `x`, `y`, `width` and `height`. Aim for at least 2x magnification. Keep nearby landmarks and both drag endpoints visible. Exclude every forbidden control. If that is impossible, choose another method.

Clara Screen pads with opaque black instead of expanding outside the ROI and blocks presses outside `effectiveRoi`. Check the returned view. Describe visible landmarks in plain language, for example “Drag the blue tab onto the folder below it.” Never put raw coordinates in the instruction.

## Read the verdict

An `expect` answers three ways. `verified` is `ok: true`. `failed` is error `no_effect` and names the checks that did not hold. `inconclusive` is error `inconclusive`: the check could not be made, `verification.reason` says why (`omitted`, `truncated`, `ambiguous`, `window_closed`, a refused read), and the act may have worked, so read before sending it again. `expect` reads the act's own window: one that closed verifies `window.closed` and `ax.exists: false`, and nothing else. `set_field` with `submit` and no `expect` looks for a sign that the submit was taken (`detail.submitted`, `detail.sign`) and is `inconclusive` when nothing shows, so give it an `expect` when the app shows the result somewhere else. `already: true` on a press or a write that reported `no_effect` means nothing needed doing. When `desktop_windows` returns `nativeError`, the list holds attached pages only: the helper could not list native windows, and the error says why.

## Verify and finish

Delivery, batch `ok` and `effect: "unknown"` do not prove success. Check the rendered result with a fresh `desktop_ax` or unoccluded `desktop_look` before reporting success or retrying. Inspect batch `unverified` steps.

`basis` names what an act's `effect` rests on, such as `pixels`, `state`, `focus`, `title` or `chrome`. `no_effect` with `basis: ["pixels"]` after a click means nothing changed in the picture: read the target before retrying with `method: "foreground"`. A drag sent with `method: "event"` that answers `unknown` with `basis: ["pixels"]` started and may never have dropped. Look, then drag with `method: "foreground"`. Close only test windows you created and release your window and foreground leases with `desktop_lease` and `action: "release"`, including after failure.
