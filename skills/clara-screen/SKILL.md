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

## Work in the background first

- Read `desktop_ax` with `fresh: true`. Target a unique role and exact name or a current ref such as `ref:e12`. If an empty sheet or dialog reports `sheetInParentWindow` (helper field `sheet_in_parent_window`), read that parent window's AX tree.
- Prefer `ax`, then `window_event`. Use `desktop_intent` with `strategy` or `desktop_act` with `method`. The background values are `"ax"` and `"event"`.
- Move or resize with `desktop_window` in global points. A display to the left can have negative X. Set `display` (CLI `--display main|secondary|id`) to center omitted axes and clamp placement to the visible work area.
- For unlabeled controls, use `desktop_look` with a `crop` in window points. Target pixels in that returned image with `shot:<id>:x,y`. Never guess window coordinates. If `occluded: true`, macOS may have frozen the pixels. Use a fresh `desktop_ax` read instead.

## Find a menu or status item

On an app window, `desktop_ax` with `menubar: true` (CLI `--menubar`) reads the left-side main menu bar, including File and Edit.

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

Group dependent actions in one `desktop_batch` with `holdForeground: true`. Put the target window first and set `method: "foreground"` on the actions that need it. For example, after verifying the Finder selection, send Return, type the new name and send Return in the same batch. Focus restores once at the end. Check top-level `tookFocus` and `focusRestored`. A null value leaves handback unconfirmed.

## Click inside a web page

Click page text or an icon by its ref. The helper presses the link or button around it and names it in `acted`. If a pop-up or a menu button stays closed, it tries keyboard focus plus the control's key, then a background pointer event. `methodUsed` names the way that answered (`ax`, `ax_focus_key` or `event`) and `tried` lists the ways before it.

A refusal with `reason: "still_closed"` means the control still reads closed after every background way in `tried`. Retry once with `method: "foreground"`. A failed press with no `reason` may have happened. Read the element before sending anything else.

On a canvas, such as a spreadsheet grid or a drawing, click by point. That click is always a pointer event at the point.

In an Electron app, untargeted typing after a background click follows the last real keyboard focus, which can be another editor. Type into a ref, or put the click and the typing in one `desktop_batch` with `holdForeground: true`.

## Guide the optional visual pointer

For `desktop_vla` (Dexter), pass a tight `roi` in window points with `x`, `y`, `width` and `height`. Aim for at least 2x magnification. Keep nearby landmarks and both drag endpoints visible. Exclude every forbidden control. If that is impossible, choose another method.

Clara Screen pads with opaque black instead of expanding outside the ROI and blocks presses outside `effectiveRoi`. Check the returned view. Describe visible landmarks in plain language, for example “Drag the blue tab onto the folder below it.” Never put raw coordinates in the instruction.

## Verify and finish

Delivery, batch `ok` and `effect: "unknown"` do not prove success. Check the rendered result with a fresh `desktop_ax` or unoccluded `desktop_look` before reporting success or retrying. Inspect batch `unverified` steps.

`basis` names what an act's `effect` rests on, such as `pixels`, `state`, `focus`, `title` or `chrome`. `no_effect` with `basis: ["pixels"]` after a click means nothing changed in the picture: read the target before retrying with `method: "foreground"`. A drag sent with `method: "event"` that answers `unknown` with `basis: ["pixels"]` started and may never have dropped. Look, then drag with `method: "foreground"`. Close only test windows you created and release your window and foreground leases with `desktop_lease` and `action: "release"`, including after failure.
