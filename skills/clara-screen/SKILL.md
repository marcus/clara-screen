---
name: clara-screen
description: Use Clara Screen to inspect or drive macOS windows through desktop_* tools or the clara-screen CLI when a task needs desktop interaction.
---

# Clara Screen

## Find the window and check access

1. Call `desktop_windows` with `lines: true` (CLI `--lines`) for a line per window, such as `4800 Ferry Desk "Timetable" @40,38 1440×900 front`. Match the app, title and frame, then use the number that starts the line. A line names its display only when the list spans several. Add `app` to keep one app's windows, or `systemChrome: false` (CLI `--no-system-chrome`) to leave out what sits above app windows: the menu bar, the Dock, status items and open menus. Omit `lines` when you need a bundle id or pid.
2. Call `desktop_health` to check backends, leases and blockers.
3. Call `desktop_policy` with `action: "show"` for your profile and app rules. Respect refusals.

**Stop immediately** on any `blocker`, including in `error.detail.blocker`, or if you see a permission prompt (`tcc_modal`), Gatekeeper, login or CAPTCHA. Tell the user what needs attention. Never dismiss or bypass security prompts. A blocker is described in full the first time and on every result or batch step that failed. A later result that succeeded carries only its `kind`, which still means stop. `desktop_health` has the app and window.

## Work in the background first

- Aim at one element. A name that fits several presses none of them, and `error.detail.candidates` lists their lines, each starting with a ref to aim at. On `desktop_intent`, as on `desktop_act`, `{exactName, role?}` is the whole label of one element.
- Read `desktop_ax` with `fresh: true`. Target a unique role and exact name or a current ref such as `ref:e12`. If an empty sheet or dialog reports `sheetInParentWindow` (helper field `sheet_in_parent_window`), read that parent window's AX tree.
- For text you must not misread, such as a dialog's message, read the element by `ref` (`element` has its label and value whole, with line breaks and quotes kept) or pass `full: true` (the same elements, with as much of each text as `maxBytes` leaves; a text still cut is followed by its size), because a listing cuts a long label or value and counts those in `clipped`.
- A line says the state the app reports, after `disabled` and `focused`: `selected`, `checked` on a menu item (another mark as `mark="•"`), `expanded` or `collapsed`, `level=N` on an outline row below the top ones, `running` on a Dock item. No word means the app did not report it. A checkbox, radio button, tab or switch says its state in `value`. A menu item's mark can be one change behind until its menu has been opened, so after a toggle through the menu bar check what the item stands for, not the mark.
- A read covers the visible part of the window. `offscreen: N` in the result means at least N more elements lie outside it (below the fold of a page, rows scrolled out of a table), so `refs: 0` beside it means not in view, not absent. Pass `offscreen: true` to read and search there too: each such line is marked `offscreen`, and `maxBytes` still bounds the read, so narrow a long page with `query`, or list its containers with `skeleton` and read one by `ref`. `in: "web"` keeps a read or a wait to the page in a browser window, without its toolbar and tabs.
- A target you name (`exactName`, or a bare name in `desktop_intent`) is looked for past the visible part unless its match in view is exact: an element in view that only holds your words does not stand in for the one of that very name below the fold. One element there is scrolled into view first where it can be, and the result says `offscreen` and `scrolledIntoView`; several alike are not acted on and come back as candidates, as several in view do. Check both before a pointer act: an element that could not scroll itself stays where it is.
- Prefer `ax`, then `window_event`. Use `desktop_intent` with `strategy` or `desktop_act` with `method`. The background values are `"ax"` and `"event"`.
- Move or resize with `desktop_window` in global points. A display to the left can have negative X. Set `display` (CLI `--display main|secondary|id`) to center omitted axes and clamp placement to the visible work area.
- For text `desktop_ax` does not have (a canvas grid, a chart, a terminal, a remote view), use `desktop_read_text`, with a `crop` in window points when the window is wide or the text small. Each line is `[text, x, y, width, height]` with its box in window points, so the middle of a box is a `point:x,y` target. A `crop` given in a look's pixels, as `shot:<id>:x,y,w,h`, returns boxes in those pixels for `shot:<id>:x,y` targets, and `unit` in the reply says which of the two the boxes are in. It reads Latin and Cyrillic text. For Chinese, Japanese, Korean, Thai or Arabic pass `languages` (`ja-JP`, `zh-Hans`, `ko-KR`, `th-TH`, `ar-SA`); any other script comes back wrong. Characters that look alike (`0` and `O`, `1` and `l`) can be swapped, and nothing in the reply marks it. Check a code or an amount another way before acting on it. Two columns of prose come back interleaved, so read each from its own crop, and send reads one after another: together they wait on each other.
- For unlabeled controls, use `desktop_look` with a `crop` in window points. Target pixels in that returned image with `shot:<id>:x,y`. To zoom into part of an image, give `crop` in its pixels as `shot:<id>:x,y,w,h` or `{shot, x, y, width, height}`. A zoom shows at most the display's own pixels, so a crop of a crop is a smaller image, not a sharper one. Never guess or convert coordinates. If `occluded: true`, macOS may have frozen the pixels. Use a fresh `desktop_ax` read instead.
- An act's effect is read 200 ms after it, so a slow page can read `no_effect` for an act that landed. Check with a fresh read before resending it, and give acts on that page longer with `settleMs` (CLI `--settle-ms`), up to 2000.
- In `desktop_act`, give `keys` one combination per item, such as `["cmd+a", "delete"]`. Splitting at commas and spaces is what the CLI's `--keys` does: do not count on it inside an item.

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

Delivery, batch `ok` and `effect: "unknown"` do not prove success. Check the rendered result with a fresh `desktop_ax` or unoccluded `desktop_look` before reporting success or retrying. Over MCP a `desktop_look` step in a batch attaches its image, so an act and the look that checks it fit in one call. Inspect batch `unverified` steps. Close only test windows you created and release your window and foreground leases with `desktop_lease` and `action: "release"`, including after failure.

Close only test windows you created, with `desktop_window` and `action: "close"` (CLI `window <id> --action close`). If `closed` is false the app asked first, usually about unsaved changes: answer the sheet listed in `windows`, then check that the window is gone. Release your window and foreground leases with `desktop_lease` and `action: "release"`, including after failure.
