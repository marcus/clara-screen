# Clara Screen

Give an agent a window on your Mac while you keep working in another. Clara Screen reads controls, captures windows and sends input in the background, leaving your cursor and keyboard focus available. If an app needs the real pointer, a separate foreground lease governs the handoff.

Use the **CLI**, connect an agent over **stdio MCP**, or embed the **TypeScript core**. No model server is required. Add Dexter for 30 Hz visual control. On our [open macOS benchmark](#walk-into-a-bar-suite-2), it hit **3/4 visual targets on the first try**, including the tiny info button in Font Book.

[Get started](docs/getting-started.md) · [MCP setup](docs/mcp.md) · [Permissions](docs/security-and-policy.md) · [Architecture](docs/architecture.md) · [Evals](evals/README.md)

## First run

1. On macOS 14 or newer, look for the signed and notarized **.dmg** or **.zip** on [GitHub Releases](https://github.com/marcus/clara-screen/releases). Move Clara Screen.app to Applications and open it. If there are no release assets yet, [build from source](docs/getting-started.md#build-from-source).
2. In **Settings → Permissions**, choose **Open Settings** for each permission. Grant **Accessibility** for controls and **Screen & System Audio Recording** for captures. Choose **Relaunch to Apply** if it appears. Once ready, Clara Screen starts in the menu bar.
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

To add the command to your shell, run `"$cli" install-cli` and add `~/.local/bin` to your PATH. Use `clara-screen setup` to reopen Permissions or `clara-screen setup --json` to check readiness without opening a window. See the [macOS release guide](packaging/macos/RELEASE.md) for verification and Launch at Login.

For MCP, the server command is `"$cli" mcp --profile readonly --caller mcp-client`. See [Claude Code, Codex, Cursor and generic clients](docs/mcp.md) for copyable settings.

### Teach your agent

Run `clara-screen install-skill` or click **Install Agent Skill…** in **Settings → Agents & MCP** in the bundled app. The [installer](docs/getting-started.md#install-the-agent-skill) detects Claude Code, Codex, Cursor and the shared `~/.agents/skills` destination. It leaves MCP configuration and macOS permissions alone.

The native Settings window has four tabs. **General** controls the continuous agent cursor overlay, **Permissions** checks macOS access, **Agents & MCP** shows client setup, and **Updates** manages Sparkle 2 updates in builds with a configured feed.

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

## Walk into a Bar (Suite 2)

Give a fresh agent one unseen task at a time. Can it use a Mac app, prove the result and leave your work alone? [Suite 2](evals/suite2/) covers **10 tasks**. Two appear in both arms. The operator records foreground requests, actual focus changes and restorations separately. The fully covered Chrome task requires **zero focus steals**, even if the agent puts Firefox back in front.

### One slider, three first-try passes

S07 puts a continuous slider inside a shadow DOM behind two nested iframes in Chrome. Drag Gain from **20 to 75 ± 2** and verify the value on release.

| Agent and environment | Gain | Calls | Time measured |
| --- | ---: | --- | --- |
| Clara Screen + Dexter, local macOS | 73 | 1 `desktop_vla` | ~1–2 s for the drag at 29.73 FPS |
| Clara Screen over MCP, Sonnet 5.5, local macOS | **75** | 14 | 32 s on an idle Mac |
| Grok Bot cloud computer, VM | 74 | 19 (9 actions + 10 screenshots) | ~60 s for the GUI run plus ~60 s setup |

The clocks cover different work. Dexter started with the row selected. The MCP agent scrolled in the background and made one foreground drag. Grok Bot adjusted the held mouse over several turns on a cloud VM without native background access to the local Mac.

### Arm B · Visual pointer

Thank you to the [Dexter team](https://github.com/Steelman-Labs/dexter) for `dexter-1-0.8b`. It makes 30 Hz closed-loop drags and tiny clicks possible on the local Mac desktop. Clara Screen streams a magnified region of interest (ROI) through ScreenCaptureKit, pads the rest of the frame with opaque black and enforces the action boundary. [Configure the optional model server](docs/vla-dexter.md).

| Run | First-try hits | Eventual hits | Delivered FPS | Distinct FPS |
| --- | ---: | ---: | ---: | ---: |
| 1 · `899924b` | 0/4 | 0/4 | 23.7 | 22.1 |
| 2 · `f54620b` | 0/4 | 2/4 | 29.49 | 28.41 |
| 3 · `930a54b` | **3/4** | **3/4** | **29.73** | **28.46** |

Hits require proof of the magnified model input. Run 1 showed one hit on screen but had 0/4 verified ROI receipts. Run 2 reached 4/4 ROI coverage and landed Chrome and Keynote on retry. It also exposed too much of Font Book outside the toolbar, prompting the padding and action guard.

**Run 3 hit 75% on the first try.** Dexter released Chrome at 73, clicked the circled “i” in a 52-point-high Font Book toolbar crop with zero unintended downloads, and shifted the Keynote paragraph 811 points with one right-align click. It missed Preview’s 1-point divider.

All **5/5 attempts** stayed inside the requested ROI and **5/5** mapped JPEG coordinates exactly to the window. Across 102 MCP calls there were **0 dropped replies** and **0 unintended actions**.

### Arm A · Cold MCP agent

At `930a54b`, Sonnet 5.5 used Clara Screen over MCP without a visual pointer model or Chrome DevTools Protocol. It passed **6/7 ungated cards** out of eight assigned. Firefox showed its first-run Terms screen, so the agent stopped before testing Chrome behind Firefox (S02).

| Passed task | Time |
| --- | ---: |
| Preview on a secondary display at negative X | 9 s |
| VS Code whole-word replacement | 19 s |
| Activity Monitor PID sort in both directions and inspector | 18 s |
| Calculator scientific memory recall | 31 s |
| Chrome nested frames and shadow slider, exact Gain 75 in 14 calls | 32 s |
| Script Editor canceled save with two windows | 60 s |

The sole failure was S04, a Finder rename followed by native Save and Open panels. An `isFront()` check raised the window again during inline editing. A separate live check at `2fb2f18` renamed `Stage` to `Proof` in **1.2 s** without dropping a character. The original score stands.

### Run it against us

Clone the repo and follow the [reproduction guide](evals/suite2/README.md) on a disposable Mac. Read the [operator protocol](evals/suite2/tasks.md), generate fresh inputs with [stage.py](evals/suite2/stage.py), and use the local [bench.html](evals/suite2/bench.html) fixture for Chrome. Record Clara Screen calls with [mcp.mjs](evals/suite2/mcp.mjs) or bring your own harness. Keep the same cards, budgets and independent checks. Beat our numbers and show us what worked.

## Development

With Node.js 26 and a Swift toolchain, run `make check` after `npm ci`. The [eval suite](evals/README.md) measures task completion, time and focus changes separately from unit tests.

[Contribute](CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](LICENSE)
