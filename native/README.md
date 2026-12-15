# Clara Screen for macOS

Clara Screen.app holds the macOS grants. It captures windows with ScreenCaptureKit, reads Accessibility (AX) trees, routes input and draws the agent overlay. The [TypeScript session](../docs/architecture.md) supplies caller policy and manages leases.

For normal use, follow [Getting started](../docs/getting-started.md). These commands are for a source checkout.

## Build and test

```sh
swift test --package-path native
swift build -c release --package-path native
```

[ScreenCore](Sources/ScreenCore/) contains geometry, input plans, refs, leases and focus handling. [clara-screen](Sources/clara-screen/) binds them to AppKit, AX, CGEvent and ScreenCaptureKit. [clara-screen-test](Sources/clara-screen-test/) is the instrumented app used for [opt-in proofs](proof/README.md).

## Development install

The development installer uses `com.opentangle.clara-screen` by default. Set `CLARA_SCREEN_BUNDLE_ID` to keep an existing development identifier. Use your own signing identity in `CLARA_SCREEN_SIGN_ID` to keep privacy grants across rebuilds. Without it, the installer uses ad-hoc signing and macOS may ask for fresh grants.

| From the repository root | Effect |
| --- | --- |
| `make install` | Builds, signs and replaces `~/Applications/Clara Screen.app`, writes a KeepAlive job under `~/Library/LaunchAgents/`, starts or restarts the helper and runs diagnostics |
| `native/install --no-restart` | Writes the app and job without restarting the process |
| `native/install --bundles DIR` | Stages the helper and test app in a dedicated output directory, replacing existing bundles there |
| `native/install --test-app` | Replaces only the local test app |

Development builds of `doctor` can restart the helper and write the screen capture picker preference. The default development install runs that command. To inspect an existing development install without either change, use both flags below. The signature check verifies the app and compares its signing identifier with the bundle ID.

```sh
helper="$HOME/Applications/Clara Screen.app/Contents/MacOS/clara-screen"
"$helper" doctor --json --no-restart --no-fix
"$helper" call '{"op":"hello"}'
```

## Protocol and storage

The native executable’s `call` accepts one JSON request. The Node CLI’s `call` takes a tool name and `--args`. Use the latter for policy-controlled automation. The raw socket is a privileged local interface.

The helper listens on `~/Library/Application Support/Clara Screen/screen.sock` (mode 0600). Requests, replies and pushed events are newline-delimited JSON. See the [server](Sources/clara-screen/Server.swift), [dispatcher](Sources/clara-screen/App.swift) and [client adapter](../packages/core/src/capabilities/helper-port.ts). The development job writes `helper.log` beside the socket. Treat logs and the `shots/` directory as private.

`capture` takes `after: true` for a picture taken after an act. Where the helper chooses the file, it names such a picture `after-`, its time in milliseconds and eight digits of an id, in `shots/` ([AfterPictures](Sources/ScreenCore/AfterPictures.swift)). It keeps the newest 500 of that kind: when it writes one more, it removes the oldest. A picture that came without the word is a look. It is not counted and never removed for that ceiling, and like every file in `shots/` it goes once it is an hour old.

An `act` reply says where the helper's time went. `timing` holds the six stages of the act in whole milliseconds, `checks`, `glide`, `baselines`, `input`, `settle` and `evidence`, and `total`, which is their sum ([ActTiming](Sources/ScreenCore/ActTiming.swift)). Where an act handed the front back for an earlier act before it read its baselines, `handback` says how long that took: it is in no stage and in `total`, and a reply whose act handed nothing back has no such key. The wait for another act in the same app is in none of them, and an error reply has no `timing`. An `ax_tree` reply that was read rather than answered from the cache says `visited`, the number of elements the walk touched, beside its `ms`.

`open_url` opens a web address for an agent in a browser window of its own, and `browser_info` says whether an app is a browser it can ask and whether it runs, without sending the browser anything. A helper that has both says `capabilities.open_url` in its hello. The windows agents opened this way are kept in memory ([WindowLedger](Sources/ScreenCore/WindowLedger.swift)), so a helper that restarts has forgotten them. `windows` and `window_info` list `opened_by` beside such a window: a mark of the agent, the SHA-256 of its id in hexadecimal, and never the id. The helper’s own floor for an address is `http` or `https` with a host. Which hosts an agent may ask for is the client’s policy to decide, as for every request on the raw socket. `launch` on `open_url` is the token of a `watch_launch`: right before the helper asks the browser for a window it arms that watch anew, so a `took_focus` event under the token says that the browser came forward and whether the app in front got the front back. Without a token the helper watches all the same. A stop or a locked screen is asked about on entry, once the open has its turn, and before each request that goes to the browser. While an agent holds the foreground lease the watch stands down, so `open_url` is refused as `not_leased` with `reason: "foreground_held"`, `held_by` and `held_by_name`, and nothing is sent: without `activate` for a new window in the Chromium family, and in the Safari family while that browser is the app in front, under any agent’s hold (`retryable: false` under the asking agent’s own), and with `activate` for anything, under another agent’s hold. An app in front that cannot be told counts as the browser being in front. Where a Safari-family browser is held back because the app in front could not be told, the refusal says to try again in a moment and is `retryable: true` under the asking agent’s own hold too: the same call may go through then with the hold still standing. The hold is asked about first of all, before macOS is asked whether the helper may control the browser, and then where the person is asked about: once the open has its turn, and again right before the request for a window, with the app in front read anew each time. `open_url_guard` asks that first question by itself, with `bundle`, `agent`, `reuse`, `activate` and `app` (the name a refusal says for a browser that is not running): it answers with the refusal the page would get for a hold as things are, or with an empty reply, and sends nothing to the browser, to macOS or to a person. A client asks it before it asks a person to approve a page, and for a browser that is not running it asks `launch_guard` there too, since the start has a question of its own. A helper that answers it says `capabilities.open_url_guard`. The reply to `open_url` has `came_forward: true` when an agent holds the foreground and the browser is the app in front once the window is made, though another app was at the last look before the request. A refusal that follows a page sent to a window of the agent’s that the browser no longer has says what went, and that no page was opened, where it would have said that nothing was sent.

`launch_guard` is asked by a client right before it starts an app for an agent that is not to come forward, since a client starts apps itself, through Launch Services, and before it asks a person to approve a page in a browser that is not running. It takes `bundle`, `agent`, the name the refusal is to say (`app`), and `page: true` when the app is a browser that is started to show a page. The answer is empty, or the refusal of a start that may not go ahead now ([LaunchGuard](Sources/ScreenCore/LaunchGuard.swift)): `not_leased` with `reason: "foreground_held"` and the holder while an agent holds the foreground, since the launch watch stands down under a hold, and for a `page` in a Chromium-family browser `user_active` while the person is using the Mac. An app that runs already is not refused. The helper starts nothing and sends the app nothing. A helper that answers says `capabilities.launch_guard` in its hello.

The requests to a browser are Apple events, so the helper needs the Automation permission for that browser, which macOS asks a person for at the first page. It is settled before anything is sent ([MacBrowser](Sources/clara-screen/MacBrowser.swift)). `./install` writes the sentence macOS shows (`NSAppleEventsUsageDescription`), and the release signs the app with the `com.apple.security.automation.apple-events` entitlement, which the hardened runtime needs.

`changes {window, after_seq, timeout_ms}` says what changed in a window under a lease since a cursor, from a short log the helper keeps in memory ([ChangeLog](Sources/ScreenCore/ChangeLog.swift)). The first request for a window that is answered begins its log and the observing of its app, so for a client that never sends `changes` nothing is observed and nothing is logged. Accessibility notifications of the window's app feed the log ([AXWatch](Sources/clara-screen/AXWatch.swift)), and so does the lease tick. An entry has a number (`seq`), a kind, a count, what saw it (`notify` or `poll`), two times and, when a short read gave them, the element's role and label. It never has a value or selected text, and a password field leaves no entry. The reply carries the cursor to send next (`seq`) and what feeds this window's log (`sources`, `notify`, `heard`), and it never says that nothing changed: an app may post nothing for a change. `gap: true` means the cursor is not a number this log gave out, because the log dropped it, the lease is newer than it or the helper restarted. What lies between is then not known: read the window again and go on from `seq`. With `timeout_ms` the call holds until an entry is newer, for 10 seconds at most. A connection whose `changes` call was answered is sent one `window_dirty {window, seq}` event the next time that window changes, and no other connection is sent it. A helper that has the op says `capabilities.changes` in its hello. Nothing of the log is written to a file or to `helper.log`. The rules are in [What changed in a window](../docs/architecture.md#what-changed-in-a-window).

Parts of the background input, AX element selection, detached AX actions and cursor motion follow [Peekaboo](https://github.com/openclaw/Peekaboo). See the [MIT notice](../LICENSE).
