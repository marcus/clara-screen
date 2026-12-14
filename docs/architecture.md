# Architecture

Clara Screen separates **how to reach a control** from **whether a caller can use it**. The CLI and MCP server both enter through [the same tool table](../packages/cli/src/mcp.ts).

```text
CLI commands       stdio MCP
      |                |
      +--- callTool ---+      TypeScript host
               |                     |
               +--- DesktopSession --+
                    |    |     |
        PolicyEngine  Leases   IntentRouter
                                    |
                            CapabilityRegistry
                          /         |          \
             Swift helper       CDP page     VLA client
              Unix socket       WebSocket    WebSocket
```

## Follow a click

1. The [CLI](../packages/cli/src/cli.ts) maps `intent click --window 123 --target Next` to `desktop_intent`. The MCP equivalent takes `{"verb":"click","window":123,"target":"Next"}`.
2. [DesktopSession](../packages/core/src/router/session.ts) resolves the window and coordinates [policy](security-and-policy.md), leases, observation and input. The [router](../packages/core/src/router/router.ts) considers each applicable route. The session gates attempts so a fallback can require a different permission.
3. The [registry](../packages/core/src/capabilities/registry.ts) supplies the available backends. The [native helper](../native/README.md) can press an AX element or post window-targeted events. A browser page attached over CDP can receive events directly. An optional [pointer model](vla-dexter.md) can choose actions from frames.
4. The caller gets a result with attempted and skipped routes, the backend used on success and any error or blocker. Delivery alone cannot prove a business outcome. Check that the next page appeared before continuing.

## Automatic routes

The [route table](../packages/core/src/router/types.ts) orders candidates. Inapplicable routes are skipped. A terminal refusal such as `hidden_app`, `stopped` or `user_denied` ends the intent.

| Verb | Candidate order |
| --- | --- |
| `click` | AX → CDP → VLA → window event → foreground |
| `drag` | CDP → VLA over CDP → VLA in foreground → foreground |
| `set_field` | AX → CDP → window event → foreground |
| `menu` | AX → VLA → foreground |
| `scroll_until` | AX → CDP → window event → foreground |

`set_field` without `submit` does not take a write that changed nothing for a success. Its first route lets the helper repair a field that acknowledges an accessibility write and ignores it, as WebKit inputs do. When the helper still reports `no_effect`, the field is read:

- It already held the text: ok, with `already: true` in `detail`. Nothing needed doing, so a batch step that requires an effect passes too.
- It shows the text at one of two more looks, 150 ms apart: ok, reported as `changed`.
- It does not hold the text: a miss, `no_effect` with `reason: "write_ignored"`, both lengths and `retryable: false`. The same call would be ignored again, so another route goes on from the miss, and its message names what works.
- Its value cannot be read, as a password field's cannot: the helper's answer stands.

What the next routes type lands at the caret, beside what a field holds. So after a miss they type only into a field that reads empty, and look at it once more before they do. A field that cannot be read then is not typed into: the intent ends with `reason: "value_unknown"` and `retryable: true`, since nothing was sent after the write and a read can work the next time. What they typed is read back, and text found in the field is reported as `changed`. A field that holds other text is not typed into: the intent ends at the miss, and its message says how the text can be replaced. With `submit` the helper itself refuses to submit a field that did not take the write, and the same rule holds. A write that shows only after that refusal is neither typed over nor called ok: nothing was submitted, so the intent ends with `reason: "not_submitted"` and `retryable: true`, and the same call again submits what the field holds. An empty text is never typed: keys cannot empty a field, so the routes that type are skipped for it.

Text that was sent and is not in the field ends the intent, whether a route typed it or the helper's repair did, and the same call is not to be sent again (`retryable: false`). The reasons are the helper's for the same two cases: `delivery_unknown` for a field that reads as it did before, and `value_mismatch` with both lengths for one that changed. Neither carries the text. A write that may have happened, as when the app answered it with an error after it was sent, ends the intent with `reason: "delivery_unknown"` too: no other route sends the text a second time.

The repair can paste, so an automatic `set_field` can use the pasteboard. In the app's key window the helper saves what the general pasteboard holds, stages the text there, presses the app's Edit > Paste and puts back what it saved. This is part of the act: the `clipboard` policy class is not asked. An attempt that touched the pasteboard says so in the `detail` of its result or of its refusal: `clipboardChanged: true`, and `restoration`. When another route ends the intent, they stay on that attempt's entry in `attempts`. `restoration` says how putting back went: `skippedChanged` or `failed` means the clipboard may not hold what it held. See [Clipboard](clipboard.md) for what restoring cannot undo. `--strategy ax` and an intent with `submit` send the plain write, which never pastes. The foreground route can paste as `act type` does: a text with `@` or a character outside ASCII.

Use `--strategy ax`, `cdp`, `event`, `vla` or `foreground` to constrain an intent. Native background event drags are unreliable, so automatic drags skip that route. A page attached without a native window uses a negative window number. Keep DevTools endpoints private.

## Interfaces

| Task | CLI | MCP | Shared implementation |
| --- | --- | --- | --- |
| Discover and observe | `windows`, `ax`, `look` | `desktop_windows`, `desktop_ax`, `desktop_look` | Session observations |
| Open and quit apps | `open`, `quit` | `desktop_open`, `desktop_quit` | Session and app launcher |
| Route an intent | `intent` | `desktop_intent` | Session and intent router |
| Choose a primitive | `act`, `cdp`, `vla` | `desktop_act`, `desktop_cdp`, `desktop_vla` | Session input methods |
| Inspect or hold leases | `lease` | `desktop_lease` | Session and lease table |
| Check readiness and rules | `health`, `policy` | `desktop_health`, `desktop_policy` | Registry and policy engine |
| Run a sequence | `batch` | `desktop_batch` | Shared tool dispatcher |

Run `node packages/cli/src/cli.ts tools` for the current schemas. The app handles macOS permission setup and visible handoff. Native socket operations are a lower-level interface for trusted hosts. They do not run the TypeScript policy engine.

## State and verification

AX refs belong to a window’s tree. Query again after UI changes. A `point:x,y` target uses window points from the top left. A `shot:id:x,y` target uses pixels of the recorded image, including its crop and scale. The session keeps a shot index so later CLI calls can resolve those coordinates.

Low-level acts can report `changed`, `no_effect` or `unknown`. A batch stops on `no_effect` when a click or press precedes untargeted typing or keys in the same window. A ref-targeted type focuses its own element. Set `requireEffect` to `"changed"` on a prerequisite act to require a visible change. After partial keyboard delivery, focus loss returns `reason: "focus_changed"` with `typedChars` or `combosSent` in the refusal detail. Inspect the window before deciding what input remains. Inspect focus restoration separately. The [eval suite](../evals/README.md) uses independent verifiers for task state and focus changes.
