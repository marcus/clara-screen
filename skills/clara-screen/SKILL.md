---
name: clara-screen
description: Use Clara Screen to inspect or drive macOS windows through desktop_* tools or the clara-screen CLI when a task needs desktop interaction.
---

# Clara Screen

Drive macOS windows from the background (CLI: `clara-screen`). Edge cases and refusals: [reference.md](reference.md), beside this file. Mechanics: [the docs](https://github.com/marcus/clara-screen/tree/main/docs).

## Four ways to see, cheapest first

1. **AX** (`desktop_ax`): text lines with refs and state. The default.
2. **Pixels and OCR** (`desktop_look`, `desktop_read_text`): canvas, chart, terminal, remote view, or what rendered.
3. **System One** (`desktop_decide`, `desktop_drive`): optional decision model for typed questions and short navigation loops.
4. **Dexter VLA** (`desktop_vla`): optional pointer model. Tight `roi`; name landmarks, never coordinates.

`desktop_health` says which work.

## Start with two calls

1. **Orient:** `desktop_windows` with `orient: true` and `app` or `titleContains` (CLI `windows --app X --orient`). It picks a window (`rule`: `own`, `front`, `first`) with `blocker`, `down`, `policy.may` and a first `ax` read; `look: true` adds a picture. `own: false` in a browser: the person's window, so open your own (`desktop_open` with `url`).
2. **Act:** one `desktop_batch` of the planned steps that ends with its check.

## Porcelain and plumbing

- Porcelain: `desktop_intent` (verbs `click`, `drag`, `set_field`, `menu`, `scroll_until`, `choose`; the engine picks the route), `desktop_batch` (steps, `"$new"` windows, `as` bindings, `holdForeground`), `desktop_drive`.
- Plumbing: `desktop_act` (one act, `method` `auto|ax|event|foreground|cdp`), `desktop_cdp`, `desktop_vla`, `desktop_decide`.

Use plumbing for one exact act, or when porcelain refuses. A click on words the tree lacks falls back to OCR, and System One (when configured) resolves click, set_field and choose targets the tree cannot; both hand the target to a background act.

## Background first

- Prefer `ax`, then `event`. `foreground` takes the front and hands it back; check `tookFocus` and `focusRestored`, and policy first.
- Aim at one element: a ref, or `{exactName, role}`. Several matches come back as `error.detail.candidates` with nothing sent: pick one by ref.
- `needs_foreground`: retry with `method: "foreground"`. `user_active`: wait, then look again.
- Native drags, inline rename, popovers that close on focus loss: one batch with `holdForeground: true`.

## Read `sent` first

- `sent: false`: nothing reached the app; the same call may go again if the reason allows.
- `sent: true` or absent: input went, or may have. Read the window before sending again.
- Then `error.detail.reason`, then `retryable`. Never retry on `retryable` alone.
- Input went: `typedChars`, `combosSent`, `delivery_unknown`, `value_mismatch`, `focus_changed`, `wrong_field`. Read, never resend blindly.
- Went and changed nothing: `no_effect`, `still_closed`, `write_ignored`. Take the other way the message names.
- Refused, nothing went: `disabled`, `not_settable`, `secure_field`, `covered`, `focus_refused`, `stale_ref`, `stale_shot`, `bad_request`. Change the call. `blocked`: act in the window in `blockedBy`.
- `not_sent`: check `desktop_health`.

## Blockers: stop immediately

On any `blocker` (also `error.detail.blocker`), permission prompt (`tcc_modal`), Gatekeeper, login, CAPTCHA or verification wall: stop and tell the user. Never dismiss or bypass it. `bad_config`: report the message; never edit or swap the policy file. Never route around `policy_denied` or a refused host. Ask before sending what others will read.

## Wait instead of polling

- To show: `desktop_ax` with `waitMs` (up to 30000) and `query`, `role` or `exactName`.
- To go (spinner, sheet): add `gone: true`. With `neverSeen` or `offscreen` beside it, check another way.
- Windows: `desktop_windows` with `waitMs` and `app` or `titleContains` (plus `gone`).
- In a batch: `expect` with `waitMs`, and `window: "$new"` for the window the last act opened.

## Know what changed

`openDialog` on an act's reply (`detail.openDialog` on an intent's): a sheet, dialog or alert is open over the window, by `ref` and `label`. Read it with `desktop_ax` and that `ref` before acting behind it. One that asks for a permission (a browser's downloads, camera or location prompt) is the user's to answer: stop and tell them.

`changed: true` on an act, intent or batch returns `appeared` (with refs), `gone`, `updated`, `windows` and `focus` since your last full `desktop_ax` read. Empty lists are no proof.

## Dropdowns, menus and state

- Dropdown: `desktop_intent` `verb: "choose"`, `target` the control, `text` the option (never `set_field`). `verified: false`: read the control. `not_found` lists `options` or `candidates`.
- Menu bar: `verb: "menu"` with `path: "File>Export>PNG"` of whole titles. A failing path presses nothing and lists `available`.
- Status items: the `"Window Server"` window titled `"Menubar"`, read with `desktop_ax` and `query`.
- State: `desktop_act` `act: "action"`, `name` `check|uncheck|expand|collapse|select|clear|scroll_to`. `already: true` means nothing needed doing.

## Text and clipboard

- Type into a ref. Untargeted `type` and `keys` go wherever focus is; check `acted`.
- `set_value` replaces, `type` inserts. `keys` take one combo per item: `["cmd+a","delete"]`.
- Never send `cmd+c`, `cmd+x` or `cmd+v` for the clipboard: use `desktop_clipboard` (its own permission, audited). `pasteWithheld: true` means the text was typed, not pasted: no failure.
- `secure_field`: a password field took the input. Do not resend. Never retry an uncertain paste.

## When to inspect pixels

When AX lacks the text or `effect` is `unknown`, use `desktop_look` with `crop` (window points, or a look's pixels as `shot:<id>:x,y,w,h`) and `annotate: true` for refs. Aim only at `shot:<id>:x,y` of that image; a bare `point:x,y` is window points. Never convert coordinates. Look again after scrolling or change (`stale_shot`). OCR can swap 0/O and 1/l: verify codes and amounts.

## Show the person

`desktop_note` draws over the screen and sends no input: `say` is a subtitle, `marks` (`box`, `circle`, `arrow`) point at a target with a short `text` and a `step` number. Use it when asked to narrate, or when something is the person's to do ("Click here"). In a batch it is a step of its own. `shown: false`: they cannot see it, so say it in words too.

## Verify and finish

- Delivery, batch `ok` and `effect: "unknown"` are not success. End with an `expect`, `desktop_ax` or `desktop_look` step, and inspect `unverified`.
- `stopped` (`agent_stopped`, `all_stopped`) is the person's stop: send nothing more until re-armed.
- Close only windows you opened. When done, even after failure, `desktop_lease` `action: "release"` with no window.
