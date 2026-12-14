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

`set_field` without `submit` does not take a write that changed nothing for a success. Its first route lets the helper repair a field that acknowledges an accessibility write and ignores it, as WebKit inputs do. When the helper still reports `no_effect`, the field is read: one that already held the text passes, and one that still holds other text after two more looks 150 ms apart is a miss, so the next route types the text. Text that was typed, by that route or already by the helper's repair, and is not in the field ends the intent with `reason: "value_mismatch"` and both lengths, never the text. A value that cannot be read, such as a password field's, keeps the helper's answer. `--strategy ax` stays a plain accessibility write.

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

A `type` aimed at a text field by ref sends no key until the keyboard is on that field. A field the app already names as its focused element is typed into as it is. Otherwise the field is focused through accessibility and, when it refuses that or the app goes on naming another element, clicked once at its middle. An app that still names another element, such as an address bar or another input, gets no key: the refusal is `needs_foreground` with `reason: "focus_elsewhere"` and is safe to send again. An app that names nothing, or only the page or window the field is in, cannot confirm it, so the keys go and the reply carries `focus_confirmed: false`. What was typed is read back, and once keys or a paste have gone nothing sends the text by another path. A one-line field that reads as it did before is a miss with `reason: "delivery_unknown"` and `retryable: false`. One that changed without the text in it is `reason: "value_mismatch"` with `expectedLength`, `actualLength` and `typedLength`, never the text. A text area need not repeat what was typed, as in a terminal or a code editor, so there the reply is `no_effect`. During a long `type` the window that has the keyboard is checked again every eight characters.

A `set_value` is answered from the field it was aimed at, read after each way of writing. The ways depend on the control and the method, and the first that leaves the value there ends the act. A text field gets an accessibility write, and under `auto` or `foreground` a replacement through its selection and then the keyboard when it reads as before. `method: "event"` is the keyboard alone: what the field holds is selected and the text is typed over it, so nothing is added to what was there, and the pasteboard is not used. A text area outside web content is replaced through its selection first, which its app handles as an edit; a plain value write there leaves a document unmarked as changed. A slider or a stepper gets the write as the kind of value it holds and then as the other kind, since a web number input holds text and is emptied by a number. In a web page WebKit puts a written value in whichever field has the page's focus, so a plain field that does not say it has that focus is pressed first (`focus_press: true`), a field that already holds the value is not written to, and a password field holding that focus stops the write. A value that still ends up in the other field is `reason: "wrong_field"` with `landedIn` (its role and label) and `retryable: false`. A control that reads as it did before with nothing else sent is `reason: "write_ignored"` and safe to send again; one that changed and holds something else is `reason: "value_mismatch"`. Select All is followed by a paste or keys only where it is known to have selected the field: the app names the field as its keyboard focus, or the field reports the whole of its text selected. Otherwise the refusal is `reason: "selection_unconfirmed"` and nothing is typed. A password field keeps its one accessibility write and is never read back. A helper that can do this says `capabilities.set_value_keys`, and `set_field` then sends `set_value` on its typing routes for a ref, so those routes replace the field's text too.
