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

`basis` names what an act's `effect` rests on, such as `pixels`, `state`, `focus`, `title` or `chrome`. `no_effect` with `basis: ["pixels"]` after a click means nothing changed in the picture: read the target before retrying with `method: "foreground"`. A drag sent with `method: "event"` that answers `unknown` with `basis: ["pixels"]` started and may never have dropped. Look, then drag with `method: "foreground"`.

`opened` lists what a click, a press or a state verb brought up. A `sheet`, `dialog`, `alert`, `popover` or `menu` has a `ref` in the window you acted in: read it with `desktop_ax` and that `ref`, then act on the refs it lists. A `window` or a `panel` has its own `window` number: read it and act there. Answer or close what opened before sending keys to the window behind it. Close only test windows you created and release your window and foreground leases with `desktop_lease` and `action: "release"`, including after failure.
