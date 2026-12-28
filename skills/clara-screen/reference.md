# Agent reference

The on-demand companion to the `clara-screen` skill, installed beside its `SKILL.md`. The skill holds the workflow. This page holds the rules an agent reaches for when a reply surprises it: what a refusal means, and what to send next. How each rule is enforced is in [architecture.md](https://github.com/marcus/clara-screen/blob/main/docs/architecture.md). Permissions are in [security-and-policy.md](https://github.com/marcus/clara-screen/blob/main/docs/security-and-policy.md), OCR in [read-text.md](https://github.com/marcus/clara-screen/blob/main/docs/read-text.md), the pointer model in [vla-dexter.md](https://github.com/marcus/clara-screen/blob/main/docs/vla-dexter.md) and the clipboard in [clipboard.md](https://github.com/marcus/clara-screen/blob/main/docs/clipboard.md).

## Refusals by reason

Read `sent` first, then `error.detail.reason`, then `retryable`. A count in `typedChars` or `combosSent` means input went, whatever the reason beside it.

| Reason | What went | Next |
| --- | --- | --- |
| `delivery_unknown` | Input, or maybe input | Read the window. Never resend blindly: a paste or a menu command may still land. |
| `value_mismatch` | Input; the field holds something else | Read the field. `expectedLength` is an upper bound. |
| `focus_changed` | Part of the input (`typedChars`) | Another window took the keyboard. Read, then send the rest. |
| `wrong_field` | A value, into `landedIn` | Put that field right before anything else. |
| `no_effect`, `still_closed` | Input; nothing changed | Read, then take the way the message names (often `method: "foreground"`). A second click can close what the first opened. |
| `write_ignored` | A write the control ignored | Use the method or action the message names. |
| `secure_field` | Nothing, or `typedChars` into a password field | Do not resend. Read the window; type into a password field only by its ref, and only when meant. |
| `focus_elsewhere` | Nothing (`retryable: true`), or one click (`focusClick: true`) | Retry with `foreground`; after a click, read first. From `foreground` too: use `method: "ax"` or `set_value`. |
| `focus_refused` | Nothing | Click the element, then send keys with no target. For a text field, `method: "ax"` or `set_value` needs no keyboard focus. |
| `focus_unknown` | Nothing with `retryable: true` | Send again. With counts, read and send the rest. |
| `panel_unfocused` | The row was selected | Safari's Open panel has not taken it. Send the same `select` with `foreground`. |
| `takes_front` | Nothing | A WebKit page behind others. Click the field and resend, or use `foreground`. Intents switch route themselves. |
| `no_text_focus` | Nothing | The keyboard is on a browser's page frame. Name the field by ref or click in the page. |
| `blocked` | Nothing | A dialog of the app has the keyboard, or the window is a popover, whose fields are read and typed into through its host. Act in `error.detail.blockedBy`. |
| `covered` | Nothing | `detail.cover` names what is on top. Click it if meant, or scroll clear. |
| `offscreen`, `out_of_view` | Nothing | `scroll_to` first, or press through AX. `out_of_view` gives a ref you can still use. |
| `target_ambiguous`, `target_not_found`, `target_unknown` | Nothing | Pick from `candidates` by ref, read the window, or (`target_unknown`) ask again. |
| `scope_ambiguous`, `scope_not_found`, `scope_offscreen`, `scope_unknown`, `roi_outside_scope` | Nothing | `within` is not one visible container. Name it by ref from `candidates`, scroll it into view, or keep `roi` inside it. |
| `page_asked`, `page_hidden`, `page_unknown` | Nothing | The browser built no page tree. `page_asked`: read again. `page_hidden`: show part of the window (`desktop_window`) or use `desktop_cdp`. |
| `stale_ref`, `stale_shot`, `stale_generation` | Nothing | Read or look again and aim at the new refs or pixels. |
| `selection_unconfirmed` | Nothing typed; a Select All may have gone | Click the field and resend, or use the control's actions. |
| `not_settable` | Nothing | Read-only value. `set_value` with `method: "event"` types over it. |
| `click_unseen` | The click; the keys after it were held | Look, then give the keys a target or set `requireEffect: false` on the click. |
| `system_shortcut`, `apple_menu` | Nothing | The Mac's own shortcuts and the Apple menu are never driven. Focus the window with `foreground` instead of `cmd+tab`. |
| `menu_unknown`, `shortcuts_unread`, `front_unknown` | Nothing (`retryable: true`) | Send again. |
| `key_window` | Nothing, or one click (`focusClick: true`) | A menu command acts on the key window. Use `desktop_intent` (it brings yours forward) or a `holdForeground` batch. |
| `not_sent` | Nothing | The helper is not running. Check `desktop_health`. |

`retryable: false` with no reason means input may have arrived: read first. `retryable: true` with `sent: true` is a `set_value` whose value was written before the rest was held back: read the field, then the same call is safe.

## Targets

- `{exactName, role?}` (string `name:Go Back`) is a whole label. `{name|text, role?}` (string `text:back`) is words a label or value holds, any case.
- `Close`, `Zoom` and `Minimize` mean a control of that exact name, else the title bar's button (`titlebar` on its line).
- A read covers the visible part. `offscreen: N` means more lies outside; `refs: 0` beside it means not in view, not absent. `offscreen: true` reads there too. A named target is scrolled into view when needed (`scrolledIntoView`).
- `in: "web"` keeps a read to the page of a browser window. Narrow long pages with `query`, or list containers with `skeleton` and read one by `ref`.
- Long labels are cut and counted in `clipped`. Read the element by `ref`, or pass `full: true`, for text you must not misread.
- A bare `point:x,y` is window points. `shot:<id>:x,y` is a look's pixels. One that fits only the image is refused as `bad_point` with the spelling to send.
- `within` holds every route of an intent to one container: the tree's routes look inside it, and OCR, System One and the pointer model see only its bounds (crop or `roi`). CDP routes skip it.
- Intent `click` by `name` or `text` falls back to OCR (`backendUsed: "ocr"`) when the tree has no match: an exact line beats a partial one, and words drawn twice come back as `target_ambiguous` with each box's `point`. `strategy: "ocr"` pins it; `scroll_until` reads the pixels too where the tree is sparse.

## Typing and values

- `type` by ref writes the keyboard focus first and sends no key while the app names another element. `focusConfirmed: false`: keys went without the app naming the field; read it.
- `focusClick: true`: the field was clicked once. `caretAtEnd: false`: the text went where the click landed.
- `set_value` replaces and reads back. `method: "auto"` repairs an ignored write by paste or typing; `event` selects and types, never pastes.
- Text with `@` or non-ASCII is pasted only when policy allows `clipboard`; otherwise it is typed (`pasteWithheld: true`).
- Keys take about 6 ms a character. One act takes at most 10,000 characters: send long text in parts.
- Terminals and code editors can hide typed text from AX (`effect: "unknown"`). Check with `desktop_look` or `desktop_read_text`.
- `set_field` at a point clicks once. Never resend it without reading: a second click can open a row or press twice.
- `confirm` sends Return only while the app names the field as its focus. `optionAtConfirm: true`: the Return may have taken a list row.

## Waits

- `gone: true` answers only after a fresh, complete read finds no match, or the window closed (`windowClosed`). An element scrolled out of view usually counts as gone: `offscreen` and `omitted` say what was not searched.
- `neverSeen: true`: no look matched. It had already gone, came later, or the filter never matched.
- On `timeout`, `error.detail.still` lists what is left, and `collapsed` flags a remnant one point wide.
- A window wait counts minimized, hidden and other-Space windows as present. A gone wait needs Screen Recording (`no_grant`).
- A locked screen ends any wait with `locked`.

## Batches

- Steps run in order on one connection. A step with an unknown tool, key or value refuses the whole batch before step one.
- `window: "$new"` is the one new window of that app that stays (listed at the same size for 350 ms). Several that stay: `stale_ref` with `candidates` (`layer` 101 menu, 8 alert, 3 floating panel). Step `waitMs` (default 1000) is the wait for it.
- `"$new"` never follows an act in the menu bar's window (`no_window`, reason `menu_bar`): read a status item's menu in the same window by the item's ref.
- Keys or text with no target after a click wait for that click to be seen at its target. A step that only moved focus, still reads closed (`stillClosed`) or changed something elsewhere stops the batch with `click_unseen`, `continueOnError` included. Only a step that places the keyboard itself (a click, a press, or `focus`, `type` or `keys` on an element) takes the keys over. `requireEffect: false` on the click lets them follow.
- `continueOnError` still stops after uncertain delivery, `secure_field`, or a failed step later untargeted keys were planned on (`detail.keysHeld`).
- `requireEffect: true` fails on `no_effect`; `"changed"` also fails on `unknown`. A state verb passes when it read back the state it names.
- `holdForeground: true` focuses the first target, holds through all steps and hands back once. A hold ends after two minutes.
- A person's stop (`agent_stopped`, `all_stopped`) holds every later step that would change something. Reads still answer.
- Over MCP a `desktop_look` step attaches its image: the newest at any size, earlier ones while they fit (8 images, 1 MB); `imagesOmitted` lists the rest.

## Use what an earlier step found

Name a step with `"as": "w"`. Later steps take:

- `"window": "$w.window"`: that step's window, the window an orient chose, or the one window a `desktop_windows` or `desktop_open` step listed.
- `"window": "$w.opened"`: the new window that stays after that act or intent, as `"$new"`.
- `"target": "$pier.ref"`: the one match of that `desktop_ax` search by `exactName` (add `role` to tell two apart). A `query` or `role` search names no one element and is `bad_request` before step one.
- `"text": "$pier.value"`: that match's value, up to 512 bytes, read by ref when the step runs.

```json
{"steps": [
 {"as": "w", "tool": "desktop_windows", "args": {"app": "Timetable", "titleContains": "Sailings"}},
 {"as": "pier", "tool": "desktop_ax", "args": {"window": "$w.window", "exactName": "Pier", "role": "textfield"}},
 {"tool": "desktop_intent", "args": {"window": "$w.window", "verb": "set_field", "target": "$pier.ref", "text": "North 4"},
  "expect": {"ax": {"exactName": "Pier", "role": "textfield", "value": "North 4"}}}
]}
```

A binding that names nothing or several fails its step with `candidates` and sends nothing. Keys and text with no target are not taken in a bound window. There is no arithmetic or condition: read and decide in a second call. Details: [Batch bindings](https://github.com/marcus/clara-screen/blob/main/docs/architecture.md#batch-bindings).

## Dropdowns

- `choose` takes a dropdown as `target` and the option as `text`: exact, then any case, then one unique part. `detail.already`: nothing was sent.
- `options_unread`: the list could not be tied to the control or read whole. Open it, read the window, press the option by ref.
- `nothing_listed`: the text went into the field and nothing matched. Read the control or send another text.
- `delivery_unknown`: the option may have been chosen. Read before choosing again. `closed: false`: a list may still be open.
- More: [Choose in a dropdown](https://github.com/marcus/clara-screen/blob/main/docs/architecture.md#choose-in-a-dropdown).

## Menus and status items

- `path` titles match any case, with typographic quotes and a trailing `…` optional. `withheld: true` hides menus that name the owner's windows or documents: read them by `error.detail.ref` with `menubar: true`.
- A disabled item is `needs_foreground` in the background. In front it is checked again; `validated: true` means the app itself disabled it.
- A menu that fills only when open: press its opener by ref, read with `desktop_ax` (`menubar: true`, `fresh: true`, `ref`), press the entry by ref. Do this within your lease (a minute after your last act over MCP), or hold the foreground with `desktop_lease` (`hold`, `window: "foreground"`). The CLI releases after each command, so use two batches there.
- Status items: `desktop_windows` `app: "Window Server"`, title `"Menubar"`; `desktop_ax` with `query` for the app or icon; press by ref; read its menu in the same window with `ref` and `fresh: true`.
- More: [A menu that an act opened](https://github.com/marcus/clara-screen/blob/main/docs/architecture.md#a-menu-that-an-act-opened).

## Web pages

- `desktop_open` with `url` opens a window of your own (three at most; `desktop_windows` marks them `own`). Later pages reuse it unless `reuse: false`. Never type an address into the person's window.
- `user_active`: retry after five idle seconds. `busy` with `foreground_held`: retry when `error.detail.holder` lets go, or use `activate` under your own hold. `window_cap`: close one of yours.
- `url_scheme_refused`, `url_host_refused`: never look for another way to that address. `no_automation`: only a person can allow it; say so. `open_url_unconfirmed`: a window may have opened and is not yours; do not open again, list windows and tell the person.
- A JavaScript dialog blocks the page: answer with `desktop_act` `act: "dialog"`, `name` `accept` or `dismiss`. With `axWithheld` and no `message`, do not guess the question: ask the person.
- `borrowFocus: true` lets a plain click or press by ref use focus and a key behind other apps, as a foreground act.
- More: [Open a page](https://github.com/marcus/clara-screen/blob/main/docs/architecture.md#open-a-page), [Clicks in web content](https://github.com/marcus/clara-screen/blob/main/docs/architecture.md#clicks-in-web-content).

## Pointer model

Give `desktop_vla` a tight `roi` in window points (aim for 2x magnification), keep landmarks and both drag ends inside, and exclude forbidden controls. Presses outside `effectiveRoi` are blocked. Describe landmarks in words, never coordinates. Setup: [vla-dexter.md](https://github.com/marcus/clara-screen/blob/main/docs/vla-dexter.md).

## Results

- `basis` names what `effect` rests on (`pixels`, `state`, `focus`, `title`, `chrome`). `no_effect` on `pixels` after a click: read before retrying in `foreground`.
- `timing` (ms) lists `checks`, `glide`, `baselines`, `input`, `settle`, `evidence`, `total` and `call`.
- `afterShot` is a path for the record, not an image.
- A `desktop_window` close with `closed: false` asked first: answer the sheet in `windows`.
- `desktop_open` with `settling: true`: list windows again before choosing one.
