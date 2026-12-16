# Getting started

Start with one disposable window. A blank document lets you check access without sharing your work with a client.

## Install the Mac app

On macOS 14 or later, choose a signed and notarized app archive from [GitHub Releases](https://github.com/marcus/clara-screen/releases). Open the **.dmg** and drag Clara Screen.app to Applications, or expand the **.zip** and move the app there. GitHub’s automatic source archives contain code. If the app assets are missing, use the source instructions below.

Open Clara Screen from Applications. The [macOS release guide](../packaging/macos/RELEASE.md) explains how to verify your download. The public bundle identifier is `com.opentangle.clara-screen`. Run one copy at a time. A development helper running at login can already own the socket.

## Grant access

In Setup, choose **Open Settings** to register this copy in **System Settings → Privacy & Security**. Turn on Clara Screen for each permission you need.

| Setting | When to grant it |
| --- | --- |
| [Accessibility](https://support.apple.com/guide/mac-help/allow-accessibility-apps-to-access-your-mac-mh43185/mac) | To read controls, send input and listen for the stop shortcut |
| Screen & System Audio Recording (Screen Recording on some versions) | To capture windows or send frames to an optional pointer model |
| Automation | For Clara Screen itself, once for each browser: macOS asks the first time an agent opens a web page there in a window of its own (`open --url`), and the page opens once you allow it. For anything else, only when macOS prompts the host running the CLI or MCP client for an operation you intend, such as quitting an app |

Choose **Relaunch to Apply** when it appears after granting Screen Recording. Relaunching ends active sessions. Accessibility updates without a restart. A different signing identity or app location may require another grant. You can revoke grants in the same settings.

## Connect the CLI

In the released app, open **Agent / MCP Setup** and use **Test Connection**. The app includes the CLI and its runtime. These examples assume you installed the app in `/Applications`. In Terminal, run

```sh
cli="/Applications/Clara Screen.app/Contents/Resources/bin/clara-screen"
"$cli" --socket off --profile readonly policy show
"$cli" tools
```

The first command that uses the CLI should report `profile.name` as `readonly`. If it differs, check `source`, caller bindings and [policy configuration](security-and-policy.md) before attaching a client. Tool discovery works without the helper.

To use `clara-screen` by name, copy the **Install CLI** command from Setup or run the following. The installer creates a link under `~/.local/bin` and preserves existing files. Add that directory to your shell profile for future terminals.

```sh
"$cli" install-cli
export PATH="$HOME/.local/bin:$PATH"
clara-screen setup --json
```

The check prints permissions, connection status and client snippets. It exits with 0 when ready or 1 otherwise. Once ready, the app starts in the menu bar. Open **Clara Screen Setup** there or run `clara-screen setup`. For automatic startup, enable **Launch at Login** in Setup or run `clara-screen launch-at-login on`. Use `off` to disable it or `status` to check. A development LaunchAgent manages its own startup.

Open a blank document in TextEdit. Check the local backends and ask for just that app.

```sh
"$cli" --profile readonly health
"$cli" --profile readonly windows --app TextEdit
```

Commands print JSON. At a terminal it is indented. Piped or captured, which is how an agent reads it, it is one line. `--pretty` and `--compact` choose either form anywhere.

Replace `123` with a number from `windows[].window`. The first command below returns text with element refs. The second writes a screenshot and returns its path and shot ID.

```sh
"$cli" --profile readonly ax --window 123 --skeleton
"$cli" --profile readonly look --window 123 --edge 960
```

To connect an agent, follow the [MCP guide](mcp.md). Keep its profile read-only until you have reviewed the app rules.

## Install the agent skill

The bundled skill teaches agents how to use Clara Screen. Installing it leaves MCP settings and macOS permissions alone.

```sh
clara-screen install-skill --list
clara-screen install-skill --dry-run
clara-screen install-skill
```

`--list` checks all four locations. `--dry-run` previews the paths and actions. Neither writes files. By default the installer looks for `~/.claude`, `~/.codex`, `~/.cursor` and `~/.agents`. It writes `skills/clara-screen/SKILL.md` and its `reference.md` under each existing directory, or under `~/.agents` if none exist.

Use `--harness claude,codex` to choose destinations or `--all` for all four. Rerun after upgrades to update unedited copies. The installer checks a saved checksum and reports local edits as `skipped`. To replace a local copy intentionally, use `--harness` with `--force`.

## Build from source

Use Node.js 26, npm and a recent Xcode toolchain with the macOS SDK and Swift 5.10 or later.

```sh
git clone https://github.com/marcus/clara-screen.git
cd clara-screen
npm ci
make check
swift build -c release --package-path native
```

This builds the executable without installing a helper. For a local app, select your own code signing identity from `security find-identity -v -p codesigning`. Without `CLARA_SCREEN_SIGN_ID`, the installer uses ad-hoc signing. Set `CLARA_SCREEN_BUNDLE_ID` to retain an existing development ID. The development installer replaces the app in `~/Applications`, writes a per-user LaunchAgent and starts the helper. Review [what it changes](../native/README.md) first. Use a development account and avoid running a second installed copy.

```sh
export CLARA_SCREEN_SIGN_ID='Your signing identity'
make install
```

## Troubleshooting

- **Helper unavailable.** Confirm the app is open in the logged-in GUI session. Check for a custom `CLARA_SCREEN_SOCKET` or a competing helper.
- **No windows or no controls.** Check grants, restore a minimized window with `window <id> --action restore` and run `policy show`. Inspect a different app to distinguish missing AX support from a connection problem.
- **Input refused.** Check for a hidden or look-only app, a lease held by another client, recent user input or a stopped helper. Respect a refusal. Let a person resolve any system prompt.
- **`unavailable` with a reason.** An error that carries `detail.reason`, such as `disabled`, `secure_field` or `not_settable`, comes from a running helper that refused one act: the control is disabled, a password field or read-only. The message says so, with the reason in front unless its sentence already has those words. Read the window again and choose another target or act: [Read a refusal](architecture.md#read-a-refusal) says what each reason leaves open. The helper needs no attention.
- **Stop input.** Press **Control + Option + Command + Period** with the helper’s event tap active. Disconnect the client before re-arming the helper. See [Security](../SECURITY.md) for revoking access.

For a source build, substitute the executable TypeScript entry point for the bundled launcher. With Node.js 26 on your PATH, run

```sh
cli="$PWD/packages/cli/src/cli.ts"
"$cli" --profile readonly policy show
"$cli" --profile readonly health
```

Continue with the [window examples](#connect-the-cli) using this value of `cli`.
