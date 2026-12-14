# Security and policy

A macOS grant tells the helper what it can do. A policy tells the session what a caller may ask it to do. Use these controls with trusted clients. A process with your account’s privileges can connect to the helper directly, choose its own configuration or read local captures. See the [threat model and disclosure process](../SECURITY.md).

## Choose a profile

All built-ins allow metadata, AX text and pixels for visible apps. All are subject to app rules. The [built-in definitions](../packages/core/src/policy/profiles.ts) distinguish three classes of input.

| Profile | Background | Foreground | Sensitive |
| --- | --- | --- | --- |
| `readonly` | Deny | Deny | Deny |
| `supervised` | Allow | Prompt | Prompt |
| `concurrent` (default) | Allow | Idle or native handoff | Prompt |
| `unattended` | Allow | Allow | Allow |

A **policy prompt** calls an `ApprovalHandler`. Without one, authorization fails with `approval_unavailable`. The stock CLI and MCP server have no such handler. A **native handoff** is separate. With the default local helper, a foreground lease can proceed while idle or ask the person at the Mac. A denial ends the attempt. An idle-only policy check without live handoff refuses active or unknown user state. Even `unattended` remains subject to the helper’s lease and input checks.

Sensitive actions include requests marked sensitive and actions targeting the configured authentication agents. The policy cannot infer the consequences of every click. System Settings and a Send button can be ordinary background targets. Use app rules for them.

## Configure access

The CLI and MCP read `~/.config/clara-screen/policy.json` on startup if present. Choose another file with `--policy` or `CLARA_SCREEN_POLICY`. Merge settings with existing rules. A conservative example follows.

```json
{
  "version": 1,
  "defaultProfile": "readonly",
  "systemChrome": false,
  "bundles": {
    "com.apple.mail": "hidden",
    "com.apple.Safari": "look",
    "com.apple.systempreferences": "prompt"
  },
  "callers": { "docs-reader": "readonly" }
}
```

- Bundle IDs match without regard to case. `hidden` excludes observation and input. `look` denies input. `prompt` adds approval to otherwise allowed input. `drive` defers to the profile.
- Explicit app rules override built-in hidden defaults, including Passwords, Keychain Access, 1Password and payment interfaces. Most other apps default to `drive`. Apps without an identifier are look-only except recognized system surfaces such as the Dock. Set `systemChrome` to false to exclude those surfaces.
- A caller binding wins over a trust-tier binding, then the default applies. `--profile` changes only the default. The CLI accepts `--caller` or `CLARA_SCREEN_CALLER`. A caller name is a label supplied by the client. Embedders should derive identities and trust tiers from a trusted host.
- The helper shares hidden-bundle state across clients. Use consistent exclusions for all clients on a Mac. A hidden app’s content can still appear in another app, a notification or a browser tab.

Inspect the actual binding and preview a decision from a checkout without opening a window.

```sh
node packages/cli/src/cli.ts --socket off --caller docs-reader policy show
node packages/cli/src/cli.ts --socket off --profile readonly policy check --class act.background --bundle com.apple.TextEdit
```

The preview evaluates rules without requesting approval or acquiring a lease. Check warnings after edits. Restart long-running clients to reload configuration.

## Input and leases

The session acquires a window lease for input. Different windows can have different owners. The foreground has one exclusive lease because it uses the real pointer or focus. Use a batch or a persistent MCP session for related steps. Separate CLI processes do not keep the same lease.

Interacting with a held window can pause or cancel input. Re-read state after `user_active`. Respect `user_denied`. Press **Control + Option + Command + Period** to stop input when the event tap is active. Disconnect clients before re-arming. Locked screens and system prompts may require a person.

## Audit and approval hooks

Pass `--audit` or `CLARA_SCREEN_AUDIT` to append JSON lines to a private file. Create its parent directory and restrict access first. Audit entries may include caller names, bundles, target descriptions and decisions. Logging is best effort. A failed write does not stop an action.

An act line (`screen.act`) says what was acted on. Its `detail` holds the target as given (a ref, a point, a shot pixel or an exact name), the element the helper reports under `acted`, the length of text and the names of keys.

```json
{ "window": 12, "act": "type", "methodUsed": "ax", "target": { "ref": "e5" }, "acted": { "role": "textField", "label": "Subject" }, "textLength": 21 }
```

- The line never holds what its own act typed. Text is a length. A key that types a character is written `char`, so `cmd+a, 4, 2, return` is recorded as `cmd+a`, `char`, `char`, `return`. Shift, Option and Fn do not make a character key a shortcut (`opt+n` is `char`); Command and Control do, and a shortcut is named. A key that types nothing keeps its name whatever is held (`opt+left`, `fn+f5`). A refusal that quotes keys it could not read is recorded as `bad_request`, without its message. A label that holds the text of its own act is left out.
- That is all the rule covers. A label is whatever the screen shows, so once typed text is on screen, a later act on an element that shows it records it as that element’s label: a click on a line reading `You typed: …` holds those words, cut to 64 characters.
- A label is on-screen text and can be private: a button’s name, a file name or the first words of a message. It is cut to 64 characters. It is left out when the act typed into an element that may be named by what it holds, whether with `type`, `set_value` or `keys` aimed at the element. A text control, a slider, a check box and the like are named by a title or a caption and keep their label. A pop-up or menu button does not: one with no title is named by its current choice.
- A label that reads like an address or a path is left out, since that is where tokens, account names and file names sit: a URL or anything else with a scheme (`mailto:`), a host with a path, a query (`token=abc123`), a path from the root, from home (`~/`) or from a drive letter, names joined by backslashes, three or more names joined by slashes, and a folder with a file (`Desktop/Tax Return 2025.pdf`). Two words with one slash between them stay (`Q3/Q4 plan`), and so do a date, an email address, a host name with nothing after it and a file name on its own. A guarded session’s target facts keep their own narrower test and refuse nothing new.
- A password field is never named. The helper marks it and sends no label, and the line holds `"secure": true` where the label would be. A helper from before this mark sends the label and no mark, so with it the line holds a password field’s label, cut to 64 characters like any other.
- A refused act’s line holds the refusal’s message as `reason`. A ref, a shot id or an action name that the caller wrote is cut there to 64 characters, as a ref is in `detail`, so a line does not grow with what a caller sends.
- A session with a [target classifier](target-policy.md) keeps labels, roles and names out of the line. An exact name is recorded as `true`.

Embedders can pass `{ approvals, audit }` to [PolicyEngine](../packages/core/src/policy/engine.ts) and the same audit sink to [DesktopSession](../packages/core/src/router/session.ts). Implement `requestApproval(request)` to obtain a decision from a trusted person and `record(entry)` to store events. A refusal, missing handler or exception cannot grant a prompted request.

Keep screenshots, tool transcripts and logs private. `--shots-file off` disables the cross-process shot index at `~/Library/Caches/clara-screen/shots.json`. It does not delete image files. Review [VLA data flow](vla-dexter.md) before setting a model endpoint.
