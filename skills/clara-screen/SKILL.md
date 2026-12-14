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

**Use your judgement before a send.** Clara Screen does not ask before one. Check with the person you work for before anything that other people would read or receive, unless that person asked for exactly that.

**Read a refusal** by what it says went out, then by `error.detail.reason`, then by `error.retryable`. A running helper gives the reason with `unavailable` when it refuses one act, and the message names the way that works:

- A count in `typedChars` or `combosSent`, whatever the reason beside it: input was sent. The same for `delivery_unknown`, `value_mismatch`, `focus_changed` and `wrong_field`, and for `focusClick: true` beside any reason but `focus_elsewhere`. Read the window before sending anything again.
- `no_effect`, `still_closed`, `write_ignored`, or `focus_elsewhere` with `focusClick: true`: input was sent and changed nothing. Take the other way the message names.
- `disabled`, `not_settable`, `unsupported_action`, `secure_field`, `covered`, `focus_refused` or `blocked`: no key and no click went, and the same call would be refused again, whatever `retryable` says. Change it as the message says. For `blocked` that is the dialog of the app in `error.detail.blockedBy`, which has the keyboard in front too: act in it first. A value may have been written before the refusal: the message then gives `expectedLength` and `actualLength`, or says that nothing was submitted, so read the control. A code that names what to change, such as `bad_request` or `stale_ref`, is read the same way. So is `selection_unconfirmed`, where nothing was typed and a Select All may have gone.
- Otherwise `retryable: true` means that nothing was sent: send the call again, and with `needs_foreground` send it with `method: "foreground"`. `retryable: false` with no reason means that input may have arrived: read the window first.

## Work in the background first

- Aim at one element. A name that fits several presses none of them, and `error.detail.candidates` lists their lines, each starting with a ref to aim at. On `desktop_intent`, as on `desktop_act`, `{exactName, role?}` is the whole label of one element. An intent settles this before it tries any route, a page and a pointer model included, so `triedBackends` is empty then. To let a pointer model pick the element, give `hint` and no target: `exactName` does not go with `hint`.
- `Close`, `Zoom` and `Minimize` mean the control of that very name in the window. Where there is none, they mean the title bar's own button (`close`, `minimize`, `zoom`, `full screen`; `titlebar` on its line), also beside a label that only holds the word: `Close` next to `Close Tab` closes the window. Aim at the other by its ref or its whole name.
- Read `desktop_ax` with `fresh: true`. Target a unique role and exact name or a current ref such as `ref:e12`. If an empty sheet or dialog reports `sheetInParentWindow` (helper field `sheet_in_parent_window`), read that parent window's AX tree.
- For text you must not misread, such as a dialog's message, read the element by `ref` (`element` has its label and value whole, with line breaks and quotes kept) or pass `full: true` (the same elements, with as much of each text as `maxBytes` leaves; a text still cut is followed by its size), because a listing cuts a long label or value and counts those in `clipped`.
- A line says the state the app reports, after `disabled` and `focused`: `selected`, `checked` on a menu item (another mark as `mark="•"`), `expanded` or `collapsed`, `level=N` on an outline row below the top ones, `running` on a Dock item. No word means the app did not report it. A checkbox, radio button, tab or switch says its state in `value`. A menu item's mark can be one change behind until its menu has been opened, so after a toggle through the menu bar check what the item stands for, not the mark.
- A read covers the visible part of the window. `offscreen: N` in the result means at least N more elements lie outside it (below the fold of a page, rows scrolled out of a table), so `refs: 0` beside it means not in view, not absent. Pass `offscreen: true` to read and search there too: each such line is marked `offscreen`, and `maxBytes` still bounds the read, so narrow a long page with `query`, or list its containers with `skeleton` and read one by `ref`. `in: "web"` keeps a read or a wait to the page in a browser window, without its toolbar and tabs.
- A target you name (`exactName`, or a bare name in `desktop_intent`) is looked for past the visible part unless its match in view is exact: an element in view that only holds your words does not stand in for the one of that very name below the fold. One element there is scrolled into view first where it can be, and the result says `offscreen` and `scrolledIntoView`; several alike are not acted on and come back as candidates, as several in view do. Check both before a pointer act: an element that could not scroll itself stays where it is.
- Prefer `ax`, then `window_event`. Use `desktop_intent` with `strategy` or `desktop_act` with `method`. The background values are `"ax"` and `"event"`.
- To put a control in a state, use `desktop_act` with `act: "action"`, its ref and `name`: `check`, `uncheck`, `expand`, `collapse`, `select`, `clear` or `scroll_to`. The result carries the state read back (`checked`, `expanded`, `selected`, `visible`), and `already: true` when it was so and nothing needed doing (never from `scroll_to`, which always asks the app to scroll). Do not press and read again to find out. `select` is the element's own selected state (a row, a tab, a cell through its row), not a dropdown's option. In a batch, a step that read back the state its verb names passes `requireEffect`, and one that read back the other state fails it.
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

On an app window, `desktop_ax` with `menubar: true` (CLI `--menubar`) reads the left-side main menu bar, including File and Edit. The Apple menu is the Mac's, not the app's, and names what the owner opened recently: a read of the bar lists it as one line, and a `query` or `role` search does not look inside it and ends with a line that says so. Read it by its ref only when the task is about it.

To choose a command, call `desktop_intent` with `verb: "menu"` and a `path` from the menu bar down to the command, such as `"Format>Font>Bold"` (CLI `intent menu --path`; `›` separates as `>` does). Each name is the whole title of an item under the one before it, so a title that repeats in another menu is not confused, and part of a title names nothing. Case does not matter, plain quotes and hyphens find the typographic ones an app writes (`What's New`, `Wi-Fi`), and a trailing `…` may be left out: `Save` finds `Save…`. Only the last item is pressed.

A path that cannot be followed presses nothing and says where it stopped. A name that is not there is `not_found`, with the menu's items in `error.detail.available`: take the title from there (`Undo Typing`, not `Undo`). A menu that names the owner's windows, documents or pages (Window, Open Recent, History, Bookmarks) is not listed: `error.detail.withheld` is true, and `error.detail.ref` is the item to read with `desktop_ax` and `menubar: true`. Two items with one title are a `bad_request` with both in `error.detail.candidates`: press the one you mean with `desktop_act` and its ref. A path that ends at a menu is a `bad_request` as well, with that menu's items. A disabled item is `needs_foreground` in the background, and `unavailable` when the app is already in front. The Apple menu and the Services menu are refused.

The last item is pressed once. When the app answers that press with an error or does not answer in time, the command may have run (one that opens a dialog looks like that), so the intent ends without trying another route: `error.detail.reason` is `delivery_unknown`. Read the window before you choose the command again.

A command of the menu bar acts on its app's key window, not on the window you named. While another window of the app is the key window, a press on the command is refused as `needs_foreground` with `error.detail.reason` `key_window`, so Close or Save cannot land in the other one. `desktop_intent` with the default strategy then brings your window forward, chooses the command again and gives the keyboard back to the window that had it. A command that opens a window of its app's own (a new document, a panel) leaves the keyboard there: `focusRestored` is then false, and `focusNote` beside it says why, so it does not read as a hand-back that failed. With `desktop_act`, press the item by its ref in one `desktop_batch` with `holdForeground: true`: the batch brings your window forward first and hands back when it ends. A `focus` act on its own may not last: when the app was in front already, the window that had the keyboard gets it back as soon as that act ends. While a dialog of the app has the keyboard, a command for another window of the app is held back, in front or not: the press is refused with `error.detail.reason` `blocked` and the dialog in `error.detail.blockedBy`, and `desktop_intent` ends as `blocked` without bringing your window forward. A path that stops at an item the dialog has disabled ends the same way. Act in the dialog first. Nothing in the Apple menu is pressed, by path or by ref.

Some menus add items only while they are open. A menu that lists nothing is opened to be read and closed again if the path fails. For one that lists only some of its items, press the item that opens it with `desktop_act` and its ref, read it with `desktop_ax` (`menubar: true`, `fresh: true`, `ref` set to that item) and press the item you want by its ref.

For right-side status items (`NSStatusItem` or tray icons), including apps with no windows, use Clara Screen directly. No System Events scripting is needed.

1. Call `desktop_windows` with `app: "Window Server"` and find `title: "Menubar"` on the intended display.
2. Call `desktop_ax` with that window number and `query` set to the app or icon label. Omit `query` to list all status items.
3. Use `desktop_act` with `act: "press"` and the item’s ref. If it opens a menu, read the same window with `desktop_ax`, `ref` set to the status item and `fresh: true`. Press the menu entry by its own ref. Check `desktop_windows` for a new panel or Settings window.

If a background action reports `targetAlreadyFront`, the app was already in front during user activity. Check focus before sending more input.

## Type into a field

- Name the field: `desktop_act` with `act: "type"` and its ref. No key is sent while the app names another element as its keyboard focus, or does not answer where its focus is.
- `focusConfirmed: false` means the keys went although the app did not name the field: it says it has no focused element, or names only the page or window the field is in. Read the field before relying on it.
- `focusClick: true` means the field was clicked once to bring the keyboard to it. The caret is then put at the end of what the field holds. `caretAtEnd: false` means it could not be, or what the field holds could not be read, so the text went in where the click landed.
- `reason: "focus_elsewhere"` means an address bar, another input or another window of the app kept the keyboard and nothing was typed. With `retryable: true` nothing was sent: retry with `method: "foreground"`. With `focusClick: true` a click went and changed nothing: read the window first. From `method: "foreground"` the same call gets the same answer, and so it does after `reason: "focus_refused"` (the field refused focus and could not be clicked). Use `method: "ax"`, which inserts through accessibility, or `set_value`, which replaces the value. Neither needs keyboard focus.
- `reason: "focus_unknown"` means the app did not answer where its keyboard is. With `retryable: true` nothing was sent: send the call again. With `typedChars` or `combosSent` the input stopped midway and the keyboard may not have moved: read the window, then send the rest.
- `reason: "blocked"` means a dialog of the app has the keyboard, in front or not, so no key was sent for the window behind it, and `method: "foreground"` gets the same answer. `error.detail.blockedBy` names the dialog: act in it first. `desktop_intent` ends a `set_field` or a `choose` there as `blocked` and does not bring your window forward.
- A `type` with no target goes to whatever holds the window's keyboard focus. Use it only when you know what that is.
- Do not send anything again after `reason: "delivery_unknown"` (keys or a paste went out and the field reads as before, or with `focusClick: true` a click went and the app then did not say where its keyboard is), `"value_mismatch"` (the field changed and what was typed does not account for the change) or `"focus_changed"` (another window took the keyboard; `typedChars` says how far it got). Read the window first. A mismatch carries lengths, never the text: `actualLength`, and `expectedLength`, which is an upper bound (what the field held plus what was typed) whenever `typedLength` is there too.
- A terminal or a code editor can keep typed text out of its accessibility value, so typing there answers `effect: "unknown"`, which proves nothing either way. Check with `desktop_look` or `desktop_read_text`. Where an older helper says `effect: "no_effect"` after such keys, `set_field` answers `effect: "unknown"` with `reason: "text_unseen"` in its place: the same call again would type the text twice. With `confirm` nothing is submitted on keys that do not show (`reason: "delivery_unknown"`): check, then send Return with `act: "keys"`.

## Set a field's value

- `desktop_act` with `act: "set_value"` and a ref replaces what the field holds. The answer comes from reading that field afterwards: ok means it holds the value, or that its value cannot be read (a password field).
- `method: "auto"` writes through accessibility and repairs a field that ignores the write. `method: "event"` selects the field's text and types over it, and never uses the pasteboard.
- `reason: "write_ignored"`: the control reads as before and nothing else was sent. The same call would be ignored again (`retryable: false`): use the method or action the message names.
- `reason: "wrong_field"`: in a web page the value went into the field named in `landedIn`. Put that field right before sending anything else.
- `reason: "selection_unconfirmed"`: nothing was typed, because Select All could not be shown to have selected this field. Do what the message says: click the field and send the value again, read the window first when a Select All went, or use the control's own actions.
- `reason: "delivery_unknown"` with `fallback: "paste"`: Edit > Paste was pressed and the field does not show the text. No key was sent after it. Read the window, and only if the text is nowhere, send the value again with `method: "event"`, which never pastes. When the message says that Select All was pressed first, what the field held may still be selected, and the next key would replace it.
- `reason: "secure_field"`: a password field has the page's focus, where a written value would go. Click the field you mean first.
- A terminal or a code editor that keeps typed text out of its accessibility value gets `reason: "delivery_unknown"` from a `set_value` by keys, where a `type` answers ok with `effect: "unknown"`. Both mean that what the keys did is not known: `set_value` says ok only for a value it can read back. Check with `desktop_read_text` before sending anything again.
- `reason: "value_mismatch"`: the field changed and holds something else (a slider kept to its steps, a field rewrote the text). Read it before sending more.
- `desktop_intent` `set_field` with `strategy: "ax"` and `submit` sends no key. A field with no confirm action, as an input in a web page, is refused with `reason: "unsupported_action"` and nothing is written: send it without `strategy`, which submits with Return, or without `submit`.

## Hold focus for dependent steps

Native drags need `foreground`. Background menus that return `needs_foreground`, inline Finder rename and some Electron or web controls can need it too. Check policy before taking focus.

Group dependent actions in one `desktop_batch` with `holdForeground: true`. Put the target window first and set `method: "foreground"` on the actions that need it. For example, after verifying the Finder selection, send Return, type the new name and send Return in the same batch. Focus restores once at the end. Check top-level `tookFocus` and `focusRestored`. A null value leaves handback unconfirmed. Beside a false, `focusNote` says why the front was left as it is: an app the user went to or clicked in, or a window the app opened or the user chose, is left alone on purpose. A hold ends after two minutes, at whichever step it has reached, so keep such a batch short.

## Click inside a web page

Click page text or an icon by its ref. The helper presses the link or button around it and names it in `acted`. A click goes out once. If a pop-up or a menu button still reads closed and nothing at all changed in the window for a second, the helper sends one more way: the control's key when the app is in front, otherwise a background pointer event. `methodUsed` names the way that answered (`ax`, `ax_focus_key` or `event`) and `tried` lists the ways before it, each with `delivered`.

`stillClosed: true` on a reply means the click was delivered and the control still reads closed. `basis` says what else changed. Read the window before sending anything: a second click can close what the first one opened.

A refusal with `reason: "still_closed"` means each way in `tried` was delivered and nothing in the window was seen to change. Read the window, then decide. `method: "foreground"` is the way not tried. A refusal with `reason: "covered"` names what is over the ref in `detail.cover`: click that ref if it is what you mean, or scroll the target clear of it. A failed press with no `reason` may have happened. Read the element before sending anything else.

A background click writes no keyboard focus and sends no key. `tookFocus` says whether the app came forward anyway, and `focusRestored` whether the front went back.

On a canvas, such as a spreadsheet grid or a drawing, click by point. That click is always a pointer event at the point.

In an Electron app, untargeted typing after a background click follows the last real keyboard focus, which can be another editor. Type into a ref, or put the click and the typing in one `desktop_batch` with `holdForeground: true`.

## Follow an act into the window it opens

In a `desktop_batch`, put `window: "$new"` on the steps after the act or intent that opens a window, sheet or panel. It is the one new window of that app that stays: a menu that is closing or a splash screen is passed over, and a window still growing is waited for. `waitMs` on the step (default 1000) is how long to wait for it to show. Later `"$new"` steps keep that window, also when a menu or popover opens from it, until another act or intent names a window number.

A window stays when it is still listed, at the same size, 350 ms after it was first seen. That is the whole test: a menu or a tooltip that takes longer than 350 ms to close is bound in place of the sheet that comes after it, and the step is ok. Each `"$new"` step's result gives the number it used in `window`; when it matters which window that is, read it with `desktop_ax` before you act in it. When the batch needs the sheet and something else may be up first, end the batch at the act, wait for the sheet by its title (`desktop_windows` with `app`, `titleContains` and `waitMs`) and use its number in the calls that follow.

The first `"$new"` step takes those 350 ms on top of the wait for the window. A `desktop_ax` step that waits for a match in the window has what is left of `waitMs` once the window showed: the 350 ms are not taken from it.

When two or more new windows stay, the `"$new"` step is refused as `stale_ref` with nothing sent to either, and `error.detail.candidates` lists each one's `window`, `title`, `width` and `height`, and its `layer` when it is not an ordinary window (101 is a pop-up menu, 8 an alert or a modal panel, 3 a floating panel; a sheet has none): use the number you mean in your next call. A `timeout` means none stayed (`error.detail.gone` lists what showed and went) or they were still changing when the wait ended.

`desktop_open` waits out a starting app's first windows by the same rule, for a second and a half at most. `settling: true` in its reply means they were still changing then: list them again with `desktop_windows` before you choose one.

## Guide the optional visual pointer

For `desktop_vla` (Dexter), pass a tight `roi` in window points with `x`, `y`, `width` and `height`. Aim for at least 2x magnification. Keep nearby landmarks and both drag endpoints visible. Exclude every forbidden control. If that is impossible, choose another method.

Clara Screen pads with opaque black instead of expanding outside the ROI and blocks presses outside `effectiveRoi`. Check the returned view. Describe visible landmarks in plain language, for example “Drag the blue tab onto the folder below it.” Never put raw coordinates in the instruction.


## Read the verdict

An `expect` answers three ways. `verified` is `ok: true`. `failed` is error `no_effect` and names the checks that did not hold. `inconclusive` is error `inconclusive`: the check could not be made, `verification.reason` says why (`omitted`, `truncated`, `ambiguous`, `window_closed`, a refused read), and the act may have worked, so read before sending it again. `expect` reads the act's own window: one that closed verifies `window.closed` and `ax.exists: false`, and nothing else. `set_field` with `submit` and no `expect` looks for a sign that the submit was taken (`detail.submitted`, `detail.sign`) and is `inconclusive` when nothing shows, so give it an `expect` when the app shows the result somewhere else. `already: true` on a press or a write that reported `no_effect` means nothing needed doing. When `desktop_windows` returns `nativeError`, the list holds attached pages only: the helper could not list native windows, and the error says why.

## Verify and finish

Delivery, batch `ok` and `effect: "unknown"` do not prove success. Check the rendered result with a fresh `desktop_ax` or unoccluded `desktop_look` before reporting success or retrying. Over MCP a `desktop_look` step in a batch attaches its image, so an act and the look that checks it fit in one call. Inspect batch `unverified` steps.

`basis` names what an act's `effect` rests on, such as `pixels`, `state`, `focus`, `title` or `chrome`. `no_effect` with `basis: ["pixels"]` after a click means nothing changed in the picture: read the target before retrying with `method: "foreground"`. A drag sent with `method: "event"` that answers `unknown` with `basis: ["pixels"]` started and may never have dropped. Look, then drag with `method: "foreground"`.

Close only test windows you created, with `desktop_window` and `action: "close"` (CLI `window <id> --action close`). If `closed` is false the app asked first, usually about unsaved changes: answer the sheet listed in `windows`, then check that the window is gone. Release your window and foreground leases with `desktop_lease` and `action: "release"`, including after failure.
