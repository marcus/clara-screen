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

To choose a command, call `desktop_intent` with `verb: "menu"` and a `path` from the menu bar down to the command, such as `"Format>Font>Bold"` (CLI `intent menu --path`; `›` separates as `>` does). Each name is the whole title of an item under the one before it, so a title that repeats in another menu is not confused, and part of a title names nothing. Case does not matter, and a trailing `…` may be left out: `Save` finds `Save…`. Only the last item is pressed.

A path that cannot be followed presses nothing and says where it stopped. A name that is not there is `not_found`, with the menu's items in `error.detail.available`: take the title from there (`Undo Typing`, not `Undo`). A menu that names the owner's windows, documents or pages (Window, Open Recent, History, Bookmarks) is not listed: `error.detail.withheld` is true, and `error.detail.ref` is the item to read with `desktop_ax` and `menubar: true`. Two items with one title are a `bad_request` with both in `error.detail.candidates`: press the one you mean with `desktop_act` and its ref. A path that ends at a menu is a `bad_request` as well, with that menu's items. A disabled item is `needs_foreground` in the background, and `unavailable` when the app is already in front. The Apple menu and the Services menu are refused.

A command of the menu bar acts on its app's key window, not on the window you named. While another window of the app is the key window, a press on the command is refused as `needs_foreground` with `error.detail.reason` `key_window`, so Close or Save cannot land in the other one. `desktop_intent` with the default strategy then brings your window forward, chooses the command again and gives the keyboard back to the window that had it. With `desktop_act`, press the item by its ref in one `desktop_batch` with `holdForeground: true`: the batch brings your window forward first and hands back when it ends. A `focus` act on its own may not last: when the app was in front already, the window that had the keyboard gets it back as soon as that act ends. Nothing in the Apple menu is pressed, by path or by ref.

Some menus add items only while they are open. A menu that lists nothing is opened to be read and closed again if the path fails. For one that lists only some of its items, press the item that opens it with `desktop_act` and its ref, read it with `desktop_ax` (`menubar: true`, `fresh: true`, `ref` set to that item) and press the item you want by its ref.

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
