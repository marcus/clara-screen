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

## Wait instead of reading again

A wait is one call with one answer. Give `waitMs` (CLI `--wait-ms`), up to 30000.

- **For something to show:** `desktop_ax` with `waitMs` and a `query`, `role` or `exactName`. A `query` also matches a page's own title line, so add `role` to wait for text in the page.
- **For something to go** (a spinner, a "Saving" line, a sheet): the same call with `gone: true` (CLI `--gone`). It answers `gone: true` only when a fresh, complete read lists no match, or when the window itself closed (`windowClosed`). A read lists what is in view: an element scrolled out of the window is not read and counts as gone, and so does one with no size at all. When the read left rows of a long list or table unread, the answer has `omitted`, their number: what you waited for may be among them, so scroll or check another way. `neverSeen: true` beside it means no look of the wait found a match. A wait that has seen none goes on looking for a second (less when `waitMs` is less) before it answers, since a status shows a moment after the press that starts the work. So it had already gone, it showed later than that, or your filter never matched: check the outcome another way. On `timeout`, `error.detail.still` shows what is left. A widget that a page shrank to a line or faded but kept in its tree is still listed, so it is not called gone. The refusal says when what is left is at most one point high or wide (`collapsed`): then check another way.
- **For a window your own act did not open or close** (a page that opens one, a dialog that closes when its work is done): `desktop_windows` with `waitMs` and `app` or `titleContains` (CLI `--title-contains`), plus `gone: true` to wait until none is left (`neverSeen` means the same here). A window that is minimized, hidden with its app or on another Space is still listed, so it is not gone. One with no title is the exception: off screen it is not listed. Without the Screen Recording grant no title is read, so a gone wait is refused with `no_grant`. Titles match in any case, and any kind of space as one space. Give `app` when you know it: each look is then one app's windows, not every window. When the time is up the call fails with `timeout`, as `desktop_ax` does, and `error.detail.windows` is the list as it stands: after a gone wait, the windows still there. After an act of your own, `"$new"` in a batch is still the way to the window it opened.

As a `desktop_batch` step a wait holds back the steps after it: they do not run when it times out. Its `waitMs` goes in the step's `args`. Beside `tool` and `args` it is the wait for `"$new"` only, and is refused on any other step. They do run after a wait that answered `neverSeen`, and the batch lists that step in `unverified`. A locked screen ends any wait at once with `locked`.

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
