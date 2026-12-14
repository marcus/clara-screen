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

A **policy prompt** calls an `ApprovalHandler`. Without one, authorization fails with `approval_unavailable`. The stock CLI and MCP server have no such handler. One intent asks a person once per kind of thing it does: a class of reads, input that stays in the background, and input that takes the front or the real pointer. An approval covers the later routes of the same kind in that intent and never a move from background to foreground input, also on a sensitive app where both are `act.sensitive`: that question is asked on its own and says so. A refusal, a missing handler or a handler that fails ends the intent, even when a later route would need no approval. With a [target policy](target-policy.md) classifier, every delivery is approved against the facts of its own target and that approval is never carried over. An approval of a read has no target facts and is remembered as above. A **native handoff** is separate. With the default local helper, a foreground lease can proceed while idle or ask the person at the Mac. A denial ends the attempt. An idle-only policy check without live handoff refuses active or unknown user state. Even `unattended` remains subject to the helper’s lease and input checks.

Sensitive actions include requests marked sensitive and every action on a window of the lock screen or of a macOS password, Touch ID, privacy consent or Gatekeeper prompt. Opening or quitting the app that draws one counts too. These apps are known by bundle id, and a result names such a window as a `blocker`. An app rule cannot make an action on one ordinary. To let a caller answer these prompts, bind it to `unattended` or to a profile whose `act.sensitive` is `allow`. Reading one follows the profile like any other read. Three cases stay ordinary. A prompt of an agent that is not on the list is one: the privacy consent prompts covered are those UserNotificationCenter draws, the usual requests to access something, and the accessibility warning of universalAccessAuthWarn, so the location request of CoreLocationAgent is an ordinary window. A web page's verification wall is also reported as a `blocker`, but an action on that page is not sensitive. And the class comes from the window an action names, so a foreground click on another app's window, at a point one of these prompts covers, is decided as a foreground action, and the click can land on the prompt. The policy cannot infer the consequences of every click. System Settings and a Send button can be ordinary background targets. Use app rules for them.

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
- A page attached over DevTools with no native window follows the rule of the app that serves it: the app whose process listens on the endpoint’s port on this Mac, once the browser confirms that process is its own. An endpoint is on this Mac by its address, however that is written: any loopback address, `0.0.0.0` or `::`, `localhost` and the names under it, an address of one of the Mac’s interfaces, or a name that resolves only to those.
- When the browser cannot be identified (a remote endpoint, a port forward, a browser binary outside an app bundle), the page is held to the strictest rule the policy has for any Chromium-family browser, or for any app that listens on the port. An app that is hidden by default and listens there hides the page, whatever the policy file says of that app. Such a page is not said to be that app: `desktop_windows` lists it with `detail.heldAs`, the app whose rule holds it, and `detail.unidentified`, the reason, and a refusal carries both. No option tells the library which browser a page is in, because a caller could use it to choose its own rule.
- A lookup that could not find out what listens on the port (a tool that does not answer, a name that does not resolve), or that is still running three seconds after a call began to wait for it, is not an answer. A lookup takes some tens of milliseconds, so a call waits for it and is refused only when that wait ends without one. `desktop_health` waits for the lookup however long it takes and shows `undecided: true` beside the reason, `desktop_windows` shows it in the page’s `detail`, and a lookup that failed is made again a few seconds later.
- While the lookup has not answered, every call on the page is refused as `unavailable` with `retryable: true` and `detail.reason: "browser_undecided"`, to be sent again, and `desktop_windows` lists the page unread, with no title and no size. An app that is hidden by default may be the one that serves the page, and no rule in a policy file opens such an app to a page nobody can place. `matchedRule` names what the call waits for: `undecided:default:hidden` for the built-in list, or `undecided:<bundle id>:<access>` when the policy file has a rule that would decide the call, for an app outside the Chromium family, that is stricter than the rule the page is held to. A `hidden` rule there decides every call, and a `look` or `prompt` rule decides input. A call that the rule the page is held to refuses in any case is refused by that rule, with the same `reason` and `retryable: true`, since the answer may bring another rule.
- A browser that could not be asked which process it is (the endpoint does not answer `/json/version`, or the connection to its browser target fails) leaves the page an unidentified one for now, when one app at most listens on the port. It is held as any unidentified page is, `desktop_windows` and `desktop_health` show `unasked: true`, and the browser is asked again a few seconds later without a call waiting for it: its own rule takes over once it has said which app it is. Until then a call that the held rule refuses, or would put to a person when there is nobody to ask, is refused with `retryable: true` and `detail.reason: "browser_unasked"`. So a forward whose browser never says is used under the rule of the app that listens, unless the policy has a rule on a Chromium-family browser, which the browser behind the forward may be. With two apps on the port the lookup has not answered.
- Under a `look` rule a page can still be listed, captured and read (`desktop_windows`, `desktop_look`, `desktop_ax`). Everything that sends input is refused, scrolling included, and so is `desktop_cdp` whatever the method, because one call can run script in the page. Answering a JavaScript dialog is input too.
- The lookup proves that the process listening on the port is the one the endpoint names as its browser, and nothing more. A local proxy that answers `SystemInfo.getProcessInfo` with its own process ID is taken for the browser, and the page is then governed as the proxy’s app and not as the browser behind it. Give a DevTools endpoint only to software you would trust with the browser.
- A read of a page over DevTools never copies a typed credential. For a password box, and for a field whose `autocomplete` names a current or new password, a one-time code, a card number or a card security code, the outline prints `secure filled` or `secure empty`, and a search by name does not look at the value. A card’s expiry and holder name print like any other field. A screenshot still shows what the page shows, and a `desktop_cdp` call can read whatever a script can.
- A hidden app’s content can still appear in another app, a notification or a browser tab, and hiding an app does not filter text it already put on the [clipboard](clipboard.md).

Each of `bundles`, `callers`, `trustTiers`, `profiles` and the legacy `apps` is an object, and so is the file. Given as anything else, such as a list of apps to hide, it stops the CLI and the MCP server with `bad_config`: read as empty, the list would hide none of them.

Inspect the actual binding and preview a decision from a checkout without opening a window.

```sh
node packages/cli/src/cli.ts --socket off --caller docs-reader policy show
node packages/cli/src/cli.ts --socket off --profile readonly policy check --class act.background --bundle com.apple.TextEdit
```

The preview evaluates rules without requesting approval or acquiring a lease. It decides an action on one of those system prompts as sensitive, whichever input class you name, as the session would. Check warnings after edits. Restart long-running clients to reload configuration.

A key the file or one of its profiles does not take, such as a misspelt `defaultProfile`, stops the CLI and the MCP server with `bad_config`. A misspelt rule has no stricter reading to fall to: left unread, it is the default instead of the rule that was meant. The error names the key and the one it plainly meant. A key that begins with `$` or `_`, such as `$schema`, `$comment` or `_comment`, is yours: the file and a profile in it may carry them, and they are passed over.

The MCP server does not start on an option it does not take, such as a misspelt `--profile`, or on an empty value for one, such as `--policy ""` from a shell variable that is not set. Either would serve under the default instead of the rules that were meant.

## Input and leases

The session acquires a window lease for input. Different windows can have different owners. The helper keeps one owner per window across clients. While another MCP server or CLI process holds a window, input to it is refused as `busy` with the holder and when its hold lapses unless it is renewed, and an intent ends at that refusal without trying another route. The window is free again when the holder releases it or disconnects, or within a minute of its last input or hold. The helper sets that limit: a window lease keeps other clients out for one minute from when it was set or renewed, whatever expiry its client asked for. A caller can hold a window between calls with `desktop_lease`. Since a hold keeps others out, it is refused for a caller that policy lets do nothing in that window: a profile that only looks, or an app that is look-only or hidden. The foreground has one exclusive lease because it uses the real pointer or focus. Use a batch or a persistent MCP session for related steps. Separate CLI processes do not keep the same lease.

Interacting with a held window can pause or cancel input. Re-read state after `user_active`. Respect `user_denied`. Press **Control + Option + Command + Period** to stop input when the event tap is active. Disconnect clients before re-arming. Locked screens and system prompts may require a person.

**Stop** on an agent’s pill stops that one agent. A client that is running, such as an MCP server, then refuses as `stopped` whatever that agent would change: input, holding a window, the clipboard (reading it too), and starting or quitting an app. It can still read windows. This lasts until you re-arm or restart the client. Each CLI call is a new process and does not remember the stop. While everything is stopped, starting and quitting an app are refused too.

A stop is checked before anything else. Nobody is asked to approve an act for an agent that is stopped, or while everything is stopped, and a yes given after the stop came sends nothing. A call that was waiting in line for a window is refused then too. The refusal is `stopped` with the reason: `agent_stopped`, `all_stopped`, or `cancelled` for a call its client cancelled.

A stop covers a page driven over DevTools too, although that input does not pass through the helper. Text being typed ends at its next character, and a pointer model’s run at its next step. A key or a button that is down comes up, and a drag that has begun is finished. The refusal is the stop, with how much went out (`typedChars`, `combosSent`, `partialDelivery`). While everything is stopped, a page with no window of its own is refused like any window.

When an MCP client cancels a call, that call ends and no other: a wait in it returns, the helper ends input it has in flight, and its remaining steps do not run. The client’s other calls go on, and it keeps the windows it holds.

The MCP server ends a window lease after a minute without input. A lease that a call still running has used is not idle, so a long batch keeps the windows it works in and the one it opened them from. That holds inside one server. Another MCP server or CLI process asks the helper, which keeps a window from other clients for no more than a minute after its holder’s last input or hold there: a window that a long batch has not touched for a minute can be taken by another client, and the batch’s next step in it is refused as `busy`. The foreground lease ends after two minutes however it is used, because taking the keyboard and pointer has to end. A batch with `holdForeground` that reaches that limit stops there: the refusal names the step, and the steps from it on go in another batch.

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

Embedders can pass `{ approvals, audit }` to [PolicyEngine](../packages/core/src/policy/engine.ts) and the same audit sink to [DesktopSession](../packages/core/src/router/session.ts). Implement `requestApproval(request)` to obtain a decision from a trusted person and `record(entry)` to store events. A refusal, missing handler or exception cannot grant a prompted request. A `sensitiveBundles` list passed to the session replaces the built-in list of system prompts.

Keep screenshots, tool transcripts and logs private. `--shots-file off` disables the cross-process shot index at `~/Library/Caches/clara-screen/shots.json`. It does not delete image files. Review [VLA data flow](vla-dexter.md) before setting a model endpoint.
