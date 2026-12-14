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

**Stop** on an agent’s pill stops that one agent. A client that is running, such as an MCP server, then refuses as `stopped` whatever that agent would change: input, holding a window, the clipboard (reading it too), and starting or quitting an app. It can still read windows. This lasts until you re-arm or restart the client. Each CLI call is a new process and does not remember the stop. While everything is stopped, starting and quitting an app are refused too.

When an MCP client cancels a call, that call ends and no other: a wait in it returns, the helper ends input it has in flight, and its remaining steps do not run. The client’s other calls go on, and it keeps the windows it holds.

The MCP server ends a window lease after a minute without input. A lease that a call still running has used is not idle, so a long batch keeps the windows it works in and the one it opened them from. The foreground lease ends after two minutes however it is used, because taking the keyboard and pointer has to end. A batch with `holdForeground` that reaches that limit stops there: the refusal names the step, and the steps from it on go in another batch.

## Audit and approval hooks

Pass `--audit` or `CLARA_SCREEN_AUDIT` to append JSON lines to a private file. Create its parent directory and restrict access first. Audit entries may include caller names, bundles, target descriptions and decisions. Logging is best effort. A failed write does not stop an action.

Embedders can pass `{ approvals, audit }` to [PolicyEngine](../packages/core/src/policy/engine.ts) and the same audit sink to [DesktopSession](../packages/core/src/router/session.ts). Implement `requestApproval(request)` to obtain a decision from a trusted person and `record(entry)` to store events. A refusal, missing handler or exception cannot grant a prompted request.

Keep screenshots, tool transcripts and logs private. `--shots-file off` disables the cross-process shot index at `~/Library/Caches/clara-screen/shots.json`. It does not delete image files. Review [VLA data flow](vla-dexter.md) before setting a model endpoint.
