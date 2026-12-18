# Target policy for embedded sessions

A trusted host can ask for approval when a caller presses Send, even in an app
where ordinary background input is allowed. Install a synchronous classifier on
the session's policy engine. The classifier receives untrusted screen content.
Treat labels and titles as data.

```ts
const policy = new PolicyEngine(config, {
  approvals,
  classify(facts) {
    if (facts.secure) return 'deny'
    if (facts.label === 'Send' || facts.menuPath?.at(-1) === 'Send') return 'act.sensitive'
    return 'allow'
  },
})
const session = new DesktopSession({ registry, policy })
```

Return `act.sensitive` to apply the profile's sensitive rule alongside the
delivery rule. The classifier can also return `allow`, `prompt` or `deny`.
An `allow` keeps existing bundle and profile rules. A throw or invalid result
denies delivery. A prompt needs an approving handler. Sensitive targets also
have to pass the delivery class, including active-user foreground rules. Both
checks can ask for approval. A window of the lock screen or of a macOS
password, Touch ID or Gatekeeper prompt is sensitive because of its app,
whatever the classifier returns for a control in it; a privacy consent prompt
is ordinary by default, and a classifier that returns `act.sensitive` for a
control in one asks the person again. Existing sessions
without a classifier keep their original behavior and need no helper update.

## Scope

| Entry point | Behavior with a classifier |
| --- | --- |
| Session act, including batch steps | Check each resolved native action |
| Session intent | Check each native delivery, including menu levels, focus and repeated scrolls |
| Scoped clipboard copy | Check the fixed Command+C shortcut before the leased transaction |
| Direct CDP or pointer model | Refuse because the next control cannot be pinned |
| Routed CDP or pointer model | Excluded from the guarded native router |
| Window close | Refuse because the helper presses the close button itself, with nothing described or pinned |
| App launch, quit, window geometry, minimize and restore, and observation | Existing bundle and profile policy |
| Stock CLI and MCP | No host callback configured |

The guarded router uses the built-in native routes even when the host supplies
a custom router. The trusted host must keep raw capabilities, the socket and
standalone routers behind the session. The internal helper read has no CLI or
MCP tool. A policy evaluation without facts checks only the ordinary rules.

## What the host receives

After AX observation authorization, the helper checks the window owner and
generation and reads live metadata. Exact names resolve to a unique ref first.
The host and approval handler receive the same facts. These include the act,
method, window, generation, bundle and title. A resolved control contributes
its role, label, secure flag and ref when addressed by ref. A drag includes
the destination. A control outside the visible part of its window says
`offscreen: true`, and so do a drag's destination and the element that typed
text or keys go to: whoever approves cannot look at what the act goes to. It
is the test a read marks a line `offscreen` by (see
[architecture.md](architecture.md)). In view says nothing, and neither does a
menu, a point, a control whose frames do not place it, or a helper that does
not report it. Point targets include `pointLabels` from the hit up to the
selected control when labels are available. Menu items contribute their live ancestor path. Command
shortcuts include a path when the app advertises an equivalent. Key names
use canonical spellings. Text contributes its UTF-16 length and whether it
contains a line break. Submission is a separate flag. The action `choose`
contributes `option`, the option text the caller asked for, beside the
dropdown's own role and label. The helper then chooses only an option that
reads exactly so, apart from case and spacing. A text that names an option
in part is refused with the options that hold it (`option_inexact`), because
the host approved the text and not the match. One approval covers one route
of a `choose`: the focus, the option's text typed into a combo box's field,
the presses, a click and the Escape that closes a list the call opened are
all part of the one act the host saw.

Secure labels are blank. The description omits typed content and AX values.
An option text is the caller's own word and is shown as written, whatever
characters it holds: nothing in it is read as a URL or a path, and nothing is
split. It has to be one line of at most 200 characters and 800 bytes.
Anything else is a `bad_request` before anything is read.
An HTTP or HTTPS window document contributes only its host when available.
URL-like titles and labels are suppressed. Other visible labels or titles
can still be private. Keep the facts ephemeral. Core omits them, custom
target descriptions and approval comments from the guarded action audit.
A guarded act line holds the window, the act, the method used, the target's
ref or point, the length of text and the names of keys. It holds no label,
role or name. It says `offscreen: true` for a target that was out of view
(`destinationOffscreen: true` for a drag's destination), and so does the
line of the decision: that names nothing on the screen. An ordinary act line
says it of a named target found out of view, with `scrolledIntoView`.

## Failure and freshness

Core reads the facts again after authorization and any foreground handoff.
The helper checks them under its app lock after cursor movement. An old
helper, unresolved required target, timeout or mismatch stops dispatch.
`offscreen` is held one way. An act approved on a target in view is not sent
once the target has left the view (`stale_ref`), because nobody was told. An
act approved on a target out of view goes wherever the target is by then, so
a person who scrolls to look at it before answering does not undo the answer.
The client allows 2.5 seconds per read. Between operations, the helper enforces a two-second
budget. An in-flight accessibility call can outlast it.
Metadata fields are limited to 512 UTF-16 units. Menu paths and key lists
are limited to 16 entries. Send command shortcuts separately.

This is a comparison of observable metadata. Identically labelled controls
at the same point can be indistinguishable, and an app can change between
the final check and OS delivery. Browser host and shortcut availability
depend on the app. A host that needs either should deny when it is absent.
