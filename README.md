# Clara Screen

Give an agent a window on your Mac while you keep working in another. Clara Screen reads controls, captures windows and sends input in the background, leaving your cursor and keyboard focus available. If an app needs the real pointer, a separate foreground lease governs the handoff.

Use the **CLI**, connect an agent over **stdio MCP**, or embed the **TypeScript core**. No model server is required.

[Get started](docs/getting-started.md) · [MCP setup](docs/mcp.md) · [Permissions](docs/security-and-policy.md) · [Architecture](docs/architecture.md) · [Evals](evals/README.md)

## First run

1. On macOS 14 or newer, look for the signed and notarized **.dmg** or **.zip** on [GitHub Releases](https://github.com/marcus/clara-screen/releases). Move Clara Screen.app to Applications and open it. If there are no release assets yet, [build from source](docs/getting-started.md#build-from-source).
2. In Setup, choose **Open Settings** for each permission. Grant **Accessibility** for controls and **Screen & System Audio Recording** for captures. Choose **Relaunch to Apply** if it appears. Once ready, Clara Screen starts in the menu bar.
3. Open a blank TextEdit document. Use the bundled CLI in Terminal. If you built from source, use the [source CLI](docs/getting-started.md#build-from-source) instead.

```sh
cli="/Applications/Clara Screen.app/Contents/Resources/bin/clara-screen"
"$cli" --profile readonly policy show
"$cli" --profile readonly health
"$cli" --profile readonly windows --app TextEdit
```

Use the returned window number in place of `123` to inspect that window.

```sh
"$cli" --profile readonly ax --window 123
```

To add the command to your shell, run `"$cli" install-cli` and add `~/.local/bin` to your PATH. Use `clara-screen setup` to reopen Setup or `clara-screen setup --json` to check readiness without opening a window. See the [macOS release guide](packaging/macos/RELEASE.md) for verification and Launch at Login.

For MCP, the server command is `"$cli" mcp --profile readonly --caller mcp-client`. See [Claude Code, Codex, Cursor and generic clients](docs/mcp.md) for copyable settings.

**Check the effective profile first.** The default `concurrent` allows background input. Caller bindings take precedence over the default you select, and even read-only tools can return private content. Press **Control + Option + Command + Period** to stop helper input when its event tap is active.

## Two ways to drive a window

**Porcelain** describes the goal. **Plumbing** selects an individual action. For example, in a disposable window with a Next button, choose one of these alternatives after checking the window and its current refs.

```sh
"$cli" intent click --window 123 --target Next
"$cli" act press --window 123 --target ref:e12 --method ax
```

The first command can fall back to the foreground. The second requests Accessibility directly. Inspect the result and read the window again to check the outcome. Some apps activate themselves or ignore background input.

## How it works

- The [Swift helper](native/README.md) owns macOS permissions, window capture and input. It draws agent cursors and yields when you interact with a leased window.
- The [session and policy engine](docs/security-and-policy.md) decide who can observe or act, using app rules, risk profiles, leases and optional approval and audit hooks.
- The [router](docs/architecture.md) tries available backends for each intent. Attach Chrome DevTools Protocol for a browser target or [Dexter-1](docs/vla-dexter.md) for a visual pointer. The CLI and MCP share a tool table.

## Development

With Node.js 26 and a Swift toolchain, run `make check` after `npm ci`. The [eval suite](evals/README.md) measures task completion, time and focus changes separately from unit tests.

[Contribute](CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](LICENSE)
