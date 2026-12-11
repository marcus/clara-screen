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

Parts of the background input, AX element selection, detached AX actions and cursor motion follow [Peekaboo](https://github.com/openclaw/Peekaboo). See the [MIT notice](../LICENSE).
