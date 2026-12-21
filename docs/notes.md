# Notes

An agent can show you what it is doing, or where to click, by drawing over the screen. A note is a subtitle, marks that point at things in a window, or both. Notes send no input, take no lease and never take focus. Clicks go through them.

```sh
clara-screen note --say "The address is filled in. Publishing is yours to press."
clara-screen note --window 123 --marks '[{"kind":"arrow","target":"ref:e42","text":"Then click here","step":2}]'
clara-screen note --clear
```

The MCP tool is `desktop_note` with the same fields, and it can be a step of a `desktop_batch`.

| Field | What it takes |
| --- | --- |
| `say` | One line, at most 200 characters. It shows at the bottom of the screen under the agent's name. An empty text takes it down |
| `marks` | At most 12. An empty list takes them down |
| `marks[].kind` | `box`, `circle` or `arrow` |
| `marks[].target` | As `desktop_act` takes it: a ref, a name, a window point or a pixel of a look |
| `marks[].region` | In place of `target`: a rectangle, as `desktop_look` takes `crop` |
| `marks[].text`, `marks[].step` | A label of at most 80 characters, and a number from 1 to 99 |
| `window` | The window the marks are in |
| `seconds` | From 1 to 600. Without it a subtitle stays for as long as it takes to read, and marks for 60 seconds |
| `clear` | Takes down everything the caller has up |

A new subtitle replaces the caller's last one, and new marks replace its last marks. Neither touches the other or another caller's.

## While a mark is up

- It moves with its window. A mark on a ref or a name also moves with the element as the window scrolls.
- It is hidden while its target is covered, scrolled out of view, minimized or on another Space, and comes back after.
- A mark on a point or a region goes when the window is resized, or scrolled by an agent, a wheel or a trackpad, since it would point at something else. Scrolling with the keyboard or by dragging the scroll bar is not noticed: use a ref or a name where that matters.
- While the app gives no answer, a mark on a ref or a name stays where it last was in the window.
- It goes when the person clicks its target.
- The stop key and the button that stops one agent take notes down at once. Ending a session does not: a note often outlives the command that made it, and goes when its time is up.

The reply has `shown` for each mark, with a `reason` when the person cannot see it now: `covered`, `out_of_view`, `window_not_on_screen` or `window_changed`. `shown: false` with `notes_off` for the whole call means the person has turned notes off.

## What it may do

Any caller that may list a window may point at it, so a `readonly` caller can guide a person without being able to act. A hidden app is refused. A target by name needs `observe.ax`, as any read does. The audit trail keeps that a note was shown, never its words.

A note always carries the agent's name and has no buttons. It is drawn under the foreground prompt.

## Settings

**Settings > General** has **Show agent notes**, and **Include notes and agent cursor in recordings**, which is off. Clara Screen's own captures leave both out whichever way it is set. With it on, screenshots and recordings made by other software show them.

## How it is built

[ScreenNotes](../native/Sources/ScreenNotes/) is a Swift library of its own: requests, the board of what is up, layout and drawing. ScreenCore, which handles input, does not import it. [NotesHost.swift](../native/Sources/clara-screen/NotesHost.swift) gives it the desktop and answers the `note` request, and [session-notes.ts](../packages/core/src/router/session-notes.ts) is the session's part. A helper that answers `note` says `capabilities.notes` in its hello.
