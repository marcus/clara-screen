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

For right-side status items (`NSStatusItem` or tray icons), including apps with no windows, use Clara Screen directly. No System Events scripting is needed.

1. Call `desktop_windows` with `app: "Window Server"` and find `title: "Menubar"` on the intended display.
2. Call `desktop_ax` with that window number and `query` set to the app or icon label. Omit `query` to list all status items.
3. Use `desktop_act` with `act: "press"` and the item’s ref. If it opens a menu, read the same window with `desktop_ax`, `ref` set to the status item and `fresh: true`. Press the menu entry by its own ref. Check `desktop_windows` for a new panel or Settings window.

If a background action reports `targetAlreadyFront`, the app was already in front during user activity. Check focus before sending more input.

## Hold focus for dependent steps

Native drags need `foreground`. Background menus that return `needs_foreground`, inline Finder rename and some Electron or web controls can need it too. Check policy before taking focus.

Group dependent actions in one `desktop_batch` with `holdForeground: true`. Put the target window first and set `method: "foreground"` on the actions that need it. For example, after verifying the Finder selection, send Return, type the new name and send Return in the same batch. Focus restores once at the end. Check top-level `tookFocus` and `focusRestored`. A null value leaves handback unconfirmed.

## Guide the optional visual pointer

For `desktop_vla` (Dexter), pass a tight `roi` in window points with `x`, `y`, `width` and `height`. Aim for at least 2x magnification. Keep nearby landmarks and both drag endpoints visible. Exclude every forbidden control. If that is impossible, choose another method.

Clara Screen pads with opaque black instead of expanding outside the ROI and blocks presses outside `effectiveRoi`. Check the returned view. Describe visible landmarks in plain language, for example “Drag the blue tab onto the folder below it.” Never put raw coordinates in the instruction.

## Verify and finish

Delivery, batch `ok` and `effect: "unknown"` do not prove success. Check the rendered result with a fresh `desktop_ax` or unoccluded `desktop_look` before reporting success or retrying. Inspect batch `unverified` steps. Close only test windows you created and release your window and foreground leases with `desktop_lease` and `action: "release"`, including after failure.
