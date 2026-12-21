# Clara Screen

**Let your agent work in Numbers while you keep typing in your editor.** `clara-screen` drives apps on your own Mac through a CLI or a local stdio MCP server. Use it with Claude Code, Codex, Cursor or any stdio MCP client. You can switch agents and keep the same tools, app rules and window leases.

- **Keep your focus.** Clara Screen tries macOS Accessibility and window-targeted events in the background first. A lease gives one agent control of a window at a time. Using the real pointer requires a separate foreground lease. Clara Screen blocks password managers such as Passwords and 1Password by default. Press **⌃⌥⌘.** (Control + Option + Command + Period) to stop input immediately when the helper’s event tap is active.
- **Save context.** On ten Mac tasks, `agent-desktop` returned **41× as much text** as Clara Screen (4.8 MB vs. 116 KB). Skip multi-megabyte DOM or Accessibility trees with bounded queries for specific controls and screenshots cropped to the toolbar you need.
- **Drag by sight with [Dexter](docs/vla-dexter.md).** This optional open-weight vision-language-action (VLA) pointer model (`dexter-1-0.8b`) tracks sliders, canvas objects and tiny toolbar icons that Accessibility can miss. Run it locally at about 30 FPS. It adjusts the pointer with each frame, completing the [slider drag](#unseen-app-stress-suite) in 1–2 seconds with one call. Clara Screen magnifies your region of interest (ROI), fills the rest of the frame with black and blocks actions outside the region.

[Install and try it](#install-and-try-it) · [Connect an agent](#connect-an-agent) · [Architecture](docs/architecture.md) · [Security and permissions](docs/security-and-policy.md)

## 10-App macOS Desktop Benchmark

We tested System Settings, the Dock/menu bar/Control Center, Numbers, Blender, Audacity, Safari/GitHub, YouTube, Excalidraw, Freeform and TextEdit. With the same model, Clara Screen finished all ten tasks in less than half the time `agent-desktop` spent on the run.

| Tool | Accuracy | Wall time | Tool output (~tokens) | Focus interruptions | Harness / surface |
| --- | ---: | ---: | ---: | ---: | --- |
| **`clara-screen`**<br>Sonnet 5.5, no VLA | **10 / 10 (100%)** | **9.1 min** (545 s) | **116 KB** (~29k) | **9 takes** (9/9 restored) | Any MCP client or CLI · Local Mac |
| **`clara-screen` + Dexter**<br>4 visual tasks only | **4 / 4 (100%)** | **4.5 min** (272 s) | **59 KB** (~15k) | **10** | Any MCP client or CLI · Local Mac |
| **Vercel `agent-desktop` 1.4.1**<br>Sonnet 5.5 | **6 / 10 (60%)** | **18.4 min** (1,102 s) | **4.8 MB** (~1.2M) | **49** headed/activate calls | Any CLI · Local Mac |
| **Codex Computer Use**<br>`gpt-6.2-sol` | **6 / 8** ungated (2 gated, 2 failed) | **19.1 min** (1,148 s) | **222 KB** (~56k) | Unverified (no front-window readback) | Codex only · Local Mac |

Dexter ran only Numbers, Blender, Excalidraw and Freeform at 28.1 FPS. Focus counts differ by tool. A headed or activation request may leave focus unchanged. A restored take still interrupts you.

Token estimates use about 4 UTF-8 bytes per token of raw tool text. Separate screenshot counts were 38 for Clara Screen, 32 with Dexter, 46 for `agent-desktop` and 25 for Codex.

## Unseen-App Stress Suite

### One continuous slider drag inside nested iframes and a shadow DOM

In Chrome, scroll a 240-row virtual list inside two nested frames and select row 173. Grab a 12 px thumb inside a shadow DOM and drag Gain from **20 to 75 ± 2** without letting go. The page records the value on release.

| Tool | Result | Time | Tool calls | Where it ran |
| --- | --- | ---: | ---: | --- |
| **`clara-screen` + Dexter** | **Pass** (Gain 73) | **~1–2 s** drag at 29.7 FPS | **1** visual drag call | Local Mac · 30 Hz closed-loop control inside the ROI |
| **`clara-screen`** (Sonnet 5.5, no VLA) | **Pass** (exact Gain 75) | **32 s** full task | **14** calls | Local Mac · Background scroll, foreground drag |
| **Grok Bot** (cloud GUI agent) | **Pass** (Gain 74) | **~60 s** + ~60 s setup | **19** calls (9 actions + 10 screenshots) | Cloud VM only · Held drag across turns |

Dexter started with row 173 already selected. Sonnet handled the full task on an idle Mac. Grok Bot kept the mouse down across several rounds of screenshots and pointer moves in its VM. Only the last two times include finding the row.

The suite also tests a second display to the left of the main one (negative X), Finder inline rename, canceling a save with two Script Editor windows open, isolating Font Book’s toolbar with black padding and aligning text in Keynote. Clara Screen missed the Finder rename in this run, and Dexter missed a thin divider in Preview.

**[Reproduce the slider run or benchmark your own agent](evals/suite2/README.md)** on a disposable Mac. Give a fresh agent one unseen task at a time. Use the same [time limits and independent checks](evals/suite2/tasks.md), then show us how you beat our results.

## Install and try it

1. On Apple silicon with macOS 14 or later, [download the signed and notarized DMG](https://github.com/marcus/clara-screen/releases/latest/download/clara-screen-macos-arm64.dmg). Open it, drag Clara Screen.app to Applications, then open the app. [All releases on GitHub](https://github.com/marcus/clara-screen/releases) · [Build from source](docs/getting-started.md#build-from-source)
2. In **Settings → Permissions**, choose **Open Settings**. Grant **Accessibility** to read controls and send input, and **Screen & System Audio Recording** for captures. Choose **Relaunch to Apply** if prompted. The app runs in the menu bar.
3. Open a blank TextEdit document. In Terminal, check the bundled CLI’s effective profile.

```sh
cli="/Applications/Clara Screen.app/Contents/Resources/bin/clara-screen"
"$cli" --profile readonly policy show
```

Confirm `profile.name` is `readonly` before continuing. Caller bindings can override the requested profile. The default `concurrent` profile allows background input. Even read-only queries can reveal private content.

```sh
"$cli" --profile readonly health
"$cli" --profile readonly windows --app TextEdit
```

Replace `123` with the returned `windows[].window` number to read a compact list of controls.

```sh
"$cli" --profile readonly ax --window 123 --skeleton
```

To use the shorter command in your shell, run `"$cli" install-cli` and add `~/.local/bin` to your PATH. Run `clara-screen setup --json` to check readiness or `clara-screen setup` to open Settings.

## Connect an agent

Use the bundled CLI as your MCP client’s stdio server. In the client configuration, replace `$cli` with its absolute path. The [MCP guide](docs/mcp.md) includes ready-to-use client configurations.

```sh
"$cli" mcp --profile readonly --caller mcp-client
```

Ask the agent to check `desktop_policy`, run `desktop_health` and list TextEdit windows with `desktop_windows`. Review [profiles and app rules](docs/security-and-policy.md) before enabling input.

Run **`clara-screen install-skill`** or choose **Install Agent Skill…** in **Settings → Agents & MCP**. The [installer](docs/getting-started.md#install-the-agent-skill) detects Claude Code, Codex, Cursor and the shared `~/.agents/skills` directory. It leaves MCP settings and macOS grants unchanged.

In Settings, **General** controls the agent cursor overlay and notes, **Permissions** checks access, **Agents & MCP** shows client setup and **Updates** manages Sparkle 2 updates when the build has a configured feed. See the [macOS release guide](packaging/macos/RELEASE.md) for verification and Launch at Login.

## How it works

The [Swift helper](native/README.md) handles capture and input. The [TypeScript core](docs/architecture.md) shares routing and policy across the CLI and MCP. You can request a goal or choose a specific action. For example, with input enabled in a disposable window, use one of these commands after checking the current window and control references.

```sh
"$cli" intent click --window 123 --target Next
"$cli" act press --window 123 --target ref:e12 --method ax
```

The first command can fall back to the foreground. The second requests Accessibility directly. Some apps activate themselves or ignore background events. Read the window again to verify the result.

[Target policy](docs/target-policy.md) lets an embedding host inspect resolved controls and ask for approval before delivery.

[Clipboard commands](docs/clipboard.md) read or replace text and copy a selection from a leased window. They require separate clipboard permission.

[Text recognition](docs/read-text.md) reads text drawn in a window that accessibility does not expose, such as a canvas grid or a terminal. It runs on the Mac and counts as looking.

[Notes](docs/notes.md) let an agent show you a subtitle or point at a control, without sending any input.

Ordinary control needs no model server. You can attach Chrome DevTools Protocol for browser targets or [configure Dexter](docs/vla-dexter.md) for visual gestures. The [Dexter server](https://github.com/Steelman-Labs/dexter) receives frames and instructions, so choose a trusted endpoint.

## Development

With Node.js 26 and a Swift toolchain, run `npm ci` and `make check`. The [evaluation harness](evals/README.md) measures completion, time and focus separately from unit tests.

[Contribute](CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](LICENSE)
