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
    "com.apple.systempreferences": "prompt",
    "com.apple.Terminal": "look",
    "com.example.bank.*": "hidden"
  },
  "callers": { "docs-reader": "readonly" }
}
```

- Bundle IDs match without regard to case. `hidden` excludes observation and input. `look` denies input. `prompt` adds approval to otherwise allowed input. `drive` defers to the profile.
- A rule names one app by its bundle ID, or a family of apps by the start of an ID followed by `*`. `com.example.bank.*` covers every ID that starts with `com.example.bank.`. `com.example.Notes*` covers Notes and its helpers, and also `com.example.NotesVault`, another app whose ID starts the same way. To cover Notes and its helpers only, write `com.example.Notes` and `com.example.Notes.*`.
- Write a key in ASCII letters, digits, periods, hyphens and underscores, starting with a letter or digit, with at most one `*`, at the end. Every character but that `*` names itself, so `com.example.some_app` is a rule for that one app. A key that cannot be read stops the file. The CLI and the MCP server then stop with `bad_config` and name the key. Skipping the rule instead would leave an app open that it was meant to hide. An ID with any other character, such as a space or an accented letter, cannot be given a rule in the file. Letters outside ASCII are refused because the helper and the session do not lower-case all of them alike.
- The most specific matching rule decides. An exact ID comes before any family, then the longest family. Write each app once. `com.example.App` and `com.example.app` are one app, and if a file has both, the stricter of the two rules applies and `policy show` lists a warning.
- A built-in list hides password managers (1Password, Bitwarden, Dashlane, LastPass, Passwords and Keychain Access), YubiKey software, passkey and sign-in sheets and payment interfaces. `policy show` lists it as `builtinHidden`, apart from your own rules in `bundles`. No rule opens an app on this list. The helper hides these apps from every client, whatever rules the client states, so a rule such as `"com.apple.Passwords": "drive"` has no effect. `policy show` lists a warning for such a rule, and `policy check` answers `hidden_app`.
- Most other apps default to `drive`, including terminals, launchers and script editors, which run commands on your behalf. Consider `look` for the ones you use, such as `com.apple.Terminal`, `com.googlecode.iterm2`, `com.mitchellh.ghostty`, `dev.warp.*`, `net.kovidgoyal.kitty`, `org.alacritty`, `com.github.wez.wezterm`, `com.apple.ScriptEditor2`, `com.apple.Automator`, `com.raycast.macos` and `com.runningwithcrayons.Alfred*`. Apps without an identifier are look-only except recognized system surfaces such as the Dock. Set `systemChrome` to false to exclude those surfaces.
- A caller binding wins over a trust-tier binding, then the default applies. `--profile` changes only the default. The CLI accepts `--caller` or `CLARA_SCREEN_CALLER`. A caller name is a label supplied by the client. Embedders should derive identities and trust tiers from a trusted host.
- The helper reads rules the same way and keeps the same built-in list. A client states its rules with every request, and the helper judges that request by them and by the built-in list. It keeps no rules between requests, so one client’s rules never apply to another client, and a request that states none is held to the built-in list alone. Point every client at the policy file you want it to follow. One event still reaches every connected client: when an app comes forward after an action, the helper names that app unless the rules of the client that acted hide it.
- A hidden app’s content can still appear in another app, a notification or a browser tab, and hiding an app does not filter text it already put on the [clipboard](clipboard.md).

Each of `bundles`, `callers`, `trustTiers`, `profiles` and the legacy `apps` is an object, and so is the file. Given as anything else, such as a list of apps to hide, it stops the CLI and the MCP server with `bad_config`: read as empty, the list would hide none of them.

Inspect the actual binding and preview a decision from a checkout without opening a window.

```sh
node packages/cli/src/cli.ts --socket off --caller docs-reader policy show
node packages/cli/src/cli.ts --socket off --profile readonly policy check --class act.background --bundle com.apple.TextEdit
```

The preview evaluates rules without requesting approval or acquiring a lease. Check warnings after edits. Restart long-running clients to reload configuration.

A key the file or one of its profiles does not take, such as a misspelt `defaultProfile`, stops the CLI and the MCP server with `bad_config`. A misspelt rule has no stricter reading to fall to: left unread, it is the default instead of the rule that was meant. The error names the key and the one it plainly meant. A key that begins with `$` or `_`, such as `$schema`, `$comment` or `_comment`, is yours: the file and a profile in it may carry them, and they are passed over.

The MCP server does not start on an option it does not take, such as a misspelt `--profile`, or on an empty value for one, such as `--policy ""` from a shell variable that is not set. Either would serve under the default instead of the rules that were meant.

## Input and leases

The session acquires a window lease for input. Different windows can have different owners. The foreground has one exclusive lease because it uses the real pointer or focus. Use a batch or a persistent MCP session for related steps. Separate CLI processes do not keep the same lease.

Interacting with a held window can pause or cancel input. Re-read state after `user_active`. Respect `user_denied`. Press **Control + Option + Command + Period** to stop input when the event tap is active. Disconnect clients before re-arming. Locked screens and system prompts may require a person.

## Audit and approval hooks

Pass `--audit` or `CLARA_SCREEN_AUDIT` to append JSON lines to a private file. Create its parent directory and restrict access first. Audit entries may include caller names, bundles, target descriptions and decisions. Logging is best effort. A failed write does not stop an action.

Embedders can pass `{ approvals, audit }` to [PolicyEngine](../packages/core/src/policy/engine.ts) and the same audit sink to [DesktopSession](../packages/core/src/router/session.ts). Implement `requestApproval(request)` to obtain a decision from a trusted person and `record(entry)` to store events. A refusal, missing handler or exception cannot grant a prompted request.

Keep screenshots, tool transcripts and logs private. `--shots-file off` disables the cross-process shot index at `~/Library/Caches/clara-screen/shots.json`. It does not delete image files. Review [VLA data flow](vla-dexter.md) before setting a model endpoint.
