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

## Hold focus for dependent steps

Native drags need `foreground`. Background menus that return `needs_foreground`, inline Finder rename and some Electron or web controls can need it too. Check policy before taking focus.

Group dependent actions in one `desktop_batch` with `holdForeground: true`. Put the target window first and set `method: "foreground"` on the actions that need it. For example, after verifying the Finder selection, send Return, type the new name and send Return in the same batch. Focus restores once at the end. Check top-level `tookFocus` and `focusRestored`. A null value leaves handback unconfirmed.

## Follow an act into the window it opens

In a `desktop_batch`, put `window: "$new"` on the steps after the act or intent that opens a window, sheet or panel. It is the one new window of that app that stays: a menu that is closing or a splash screen is passed over, and a window still growing is waited for. `waitMs` on the step (default 1000) is how long to wait for it to show. Later `"$new"` steps keep that window, also when a menu or popover opens from it, until another act or intent names a window number.

A window stays when it is still listed, at the same size, 350 ms after it was first seen. That is the whole test: a menu or a tooltip that takes longer than 350 ms to close is bound in place of the sheet that comes after it, and the step is ok. Each `"$new"` step's result gives the number it used in `window`; when it matters which window that is, read it with `desktop_ax` before you act in it. When the batch needs the sheet and something else may be up first, end the batch at the act, wait for the sheet by its title (`desktop_windows` with `app`, `titleContains` and `waitMs`) and use its number in the calls that follow.

The first `"$new"` step takes those 350 ms on top of the wait for the window. A `desktop_ax` step that waits for a match in the window has what is left of `waitMs` once the window showed: the 350 ms are not taken from it.

When two or more new windows stay, the `"$new"` step is refused as `stale_ref` with nothing sent to either, and `error.detail.candidates` lists each one's `window`, `title`, `width` and `height`, and its `layer` when it is not an ordinary window (101 is a pop-up menu, 8 an alert or a modal panel, 3 a floating panel; a sheet has none): use the number you mean in your next call. A `timeout` means none stayed (`error.detail.gone` lists what showed and went) or they were still changing when the wait ended.

`desktop_open` waits out a starting app's first windows by the same rule, for a second and a half at most. `settling: true` in its reply means they were still changing then: list them again with `desktop_windows` before you choose one.

## Guide the optional visual pointer

For `desktop_vla` (Dexter), pass a tight `roi` in window points with `x`, `y`, `width` and `height`. Aim for at least 2x magnification. Keep nearby landmarks and both drag endpoints visible. Exclude every forbidden control. If that is impossible, choose another method.

Clara Screen pads with opaque black instead of expanding outside the ROI and blocks presses outside `effectiveRoi`. Check the returned view. Describe visible landmarks in plain language, for example “Drag the blue tab onto the folder below it.” Never put raw coordinates in the instruction.

## Verify and finish

Delivery, batch `ok` and `effect: "unknown"` do not prove success. Check the rendered result with a fresh `desktop_ax` or unoccluded `desktop_look` before reporting success or retrying. Inspect batch `unverified` steps. Close only test windows you created and release your window and foreground leases with `desktop_lease` and `action: "release"`, including after failure.
