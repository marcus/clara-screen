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
- A page attached over DevTools with no native window follows the rule of the app that serves it: the app whose process listens on the endpoint’s port on this Mac, once the browser confirms that process is its own. An endpoint is on this Mac by its address, however that is written: any loopback address, `0.0.0.0` or `::`, `localhost` and the names under it, an address of one of the Mac’s interfaces, or a name that resolves only to those.
- When the browser cannot be identified (a remote endpoint, a port forward, a browser binary outside an app bundle), the page is held to the strictest rule the policy has for any Chromium-family browser, or for the app that listens on the port. Such a page is not said to be that app: `desktop_windows` lists it with `detail.heldAs`, the app whose rule holds it, and `detail.unidentified`, the reason, and a refusal carries both. No option tells the library which browser a page is in, because a caller could use it to choose its own rule.
- A lookup that fails (a tool that does not answer, a name that does not resolve, a browser that cannot be asked), or that is still running half a second after a call began to wait for it, is not an answer. `desktop_health` shows `undecided: true` beside the reason, `desktop_windows` shows it in the page’s `detail`, and a lookup that failed is made again a few seconds later. Until there is an answer, the page is held as an unidentified one, and a refusal that rests on that rule says `undecided: true` and can be sent again.
- While the lookup has not answered, a call is refused as `unavailable`, to be sent again, when the policy file has a rule for an app outside the Chromium family that is stricter than the rule the page is held to and would decide that call differently, because that app may be the one that serves the page. A `hidden` rule refuses every call and keeps the page unread. A `look` or `prompt` rule refuses input only. So a host whose lookup tools never answer keeps its pages unless its owner wrote a rule that the missing answer could defeat, and `undecided: true` in `desktop_health` is what the owner sees of it. The apps hidden by default count as such a rule only when the policy file names them.
- Under a `look` rule a page can still be listed, captured and read (`desktop_windows`, `desktop_look`, `desktop_ax`). Everything that sends input is refused, scrolling included, and so is `desktop_cdp` whatever the method, because one call can run script in the page.
- The lookup proves that the process listening on the port is the one the endpoint names as its browser, and nothing more. A local proxy that answers `SystemInfo.getProcessInfo` with its own process ID is taken for the browser, and the page is then governed as the proxy’s app and not as the browser behind it. Give a DevTools endpoint only to software you would trust with the browser.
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

Embedders can pass `{ approvals, audit }` to [PolicyEngine](../packages/core/src/policy/engine.ts) and the same audit sink to [DesktopSession](../packages/core/src/router/session.ts). Implement `requestApproval(request)` to obtain a decision from a trusted person and `record(entry)` to store events. A refusal, missing handler or exception cannot grant a prompted request.

Keep screenshots, tool transcripts and logs private. `--shots-file off` disables the cross-process shot index at `~/Library/Caches/clara-screen/shots.json`. It does not delete image files. Review [VLA data flow](vla-dexter.md) before setting a model endpoint.
