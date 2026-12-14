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

Low-level acts can report `changed`, `no_effect` or `unknown`. A batch stops on `no_effect` when a click or press precedes untargeted typing or keys in the same window. A ref-targeted type focuses its own element. Set `requireEffect` to `"changed"` on a prerequisite act to require a visible change. After partial keyboard delivery, focus loss returns `reason: "focus_changed"` with `typedChars` or `combosSent` in the refusal detail. A look the app did not answer returns `reason: "focus_unknown"` with the same counts: the keyboard was not seen to move. Inspect the window before deciding what input remains. Inspect focus restoration separately. The [eval suite](../evals/README.md) uses independent verifiers for task state and focus changes.

A `type` aimed at a text field by ref sends no key while the app names another element as its keyboard focus, or does not answer where its focus is. A field the app already names as its focused element is typed into as it is, and focus on something the field owns, such as the highlighted option of a combo box's list, counts as focus on the field. Otherwise the field is focused through accessibility and, when it refuses that or the app goes on naming another element, clicked once at its middle. After that click the caret is put at the end of what the field holds, and the reply carries `caret_at_end`. An app that still names another element, such as an address bar or another input, gets no key: the refusal is `needs_foreground` with `reason: "focus_elsewhere"`. It is safe to send again only when no click went. After a click it is `retryable: false` and carries `focus_click`. An app that named another element and then says it has none is refused the same way. An app that does not answer is refused with `reason: "focus_unknown"`: a read that failed is never taken for an app with nothing focused. Once a click has gone and the app does not say where its keyboard is, the reason is `delivery_unknown`. A field that refuses focus and cannot be clicked is refused with `reason: "focus_refused"`. An app that says it has no focused element, or names only the page or window the field is in, cannot confirm the field, so the keys go and the reply carries `focus_confirmed: false`.

What was typed is read back. Once keys or a paste have gone, no insert, paste or keys carry the text again. One write can follow: a field that was empty and does not hold the text is replaced whole through its selection, only while the app still names it as its keyboard focus, and the reply carries `repaired: true`. A one-line field that reads as it did before is a miss with `reason: "delivery_unknown"` and `retryable: false`, unless the selection read before the keys was the text itself. One that changed must be what it held with one run replaced by the typed text. If it is not, the refusal is `reason: "value_mismatch"` with `expectedLength`, `actualLength` and `typedLength`, never the text. Whenever `typedLength` is present, `expectedLength` is an upper bound: what the field held plus what was typed. A text area need not repeat what was typed, as in a terminal or a code editor, so there the reply is `no_effect`. During a long `type` the window that has the keyboard is checked again every eight characters.
