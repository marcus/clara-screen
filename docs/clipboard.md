# Clipboard access on macOS

Use `desktop_clipboard` for plain text. The CLI prints JSON. MCP takes the same object as `session.clipboard(caller, request)` in the TypeScript API.

| CLI | API request or MCP arguments |
| --- | --- |
| `clara-screen clipboard read --types` | `{"action":"read","includeTypes":true}` |
| `clara-screen clipboard write --text "sample"` | `{"action":"write","text":"sample"}` |
| `clara-screen clipboard copy --window 123` | `{"action":"copy","window":123}` |

Replace 123 with a native app window from `clara-screen windows`. Copy uses its current selection. It sends one Command+C through the normal background shortcut path. It can fail when the menu is disabled or another window has keyboard focus. It never requests foreground access or retries. Write intentionally replaces all items.

Read and copy return `text` when there is plain text, joining multiple strings with a newline. Add `--types` or `includeTypes: true` to get the distinct pasteboard type names in `types`. A successful read or write reports `restoration: "notRequested"`. Successful copy reports `restoration: "restored"`. Write never echoes the text.

## Permission and privacy

The `clipboard` policy class is denied in readonly, prompts in supervised and concurrent, and is allowed in unattended. Older custom profiles still work and deny clipboard access unless they set an explicit effect. A prompt without an approval handler is refused, including in the standalone CLI and MCP server. Check the current decision with `clara-screen policy check --class clipboard`. Copy also needs window action permission and a window lease. Locked or stopped helpers refuse clipboard requests. On macOS 15.4 or later reads and preservation require Always Allow for pasting from other apps.

The pasteboard is shared across apps. App visibility rules cannot filter the origin of existing data. Successful read and copy results can reach model providers and client logs. Avoid sensitive CLI arguments because they can appear in shell history and process listings. Route requests through the session for policy enforcement and reserve direct socket access for trusted clients.

## Restoration and failure

Copy snapshots all items and their representations before sending. It refuses unreadable snapshots and limits data to 8 MiB and type names to 64 KiB. The socket limits encoded requests to 4 MiB. AppKit may materialize a promised representation before its size is known. Restoration preserves bytes and item boundaries but cannot restore a live provider or undo clipboard manager history.

Copy waits up to 500 ms after delivery for a change. There is no atomic compare and restore, and macOS cannot identify which app caused a change. A competing first write can be mistaken for the selection. A later observed change stops restoration to avoid overwriting newer data. A delayed copy can arrive after timeout. Avoid competing clipboard operations and inspect the result before taking further action.

An app writes the clipboard in two steps: it clears it, and then it puts what was copied. A copy or a paste fallback that saved the clipboard between the two would take the empty clipboard for yours and put that back over the app's copy. So a clipboard that holds nothing is looked at again before it is saved, for up to 50 ms, until it holds something. One that stays empty that long is saved as empty. The wait comes once after another app's clear: an empty clipboard that Clara Screen's own restore left is saved at once. A write that begins after the save can still be lost to the restore, as there is no atomic compare and restore: the restore stops only for a change it has observed.

Clipboard failures can include `error.detail.clipboardCode` and `error.detail.restoration` with `unchanged`, `restored`, `skippedChanged`, `failed` or `notRequested`. A missing receipt leaves the outcome unknown. A copy or write whose reply never arrived says so with `error.detail.reason: "delivery_unknown"` and the advice to read the clipboard before sending it again. A native act reports `clipboardChanged: true` when the pasteboard count moved during the call, including a temporary paste followed by successful restoration. Paste fallbacks also report the restoration status when staging was attempted. The change flag survives compact batches and appears in `error.detail` for native refusals. It indicates observed movement only. Delayed changes may be missed. An act looks at the count before and after its work. Each look waits at most 50 ms for another caller's clipboard operation, and not at all behind one that has already run that long: while a caller reads a clipboard whose owner supplies its data late, an act reports its own pastes and copies and no other movement, and its paste fallback is not tried. Copy in the helper's own windows goes the same way: while an agent's operation holds the clipboard, it copies nothing and the Mac beeps.
