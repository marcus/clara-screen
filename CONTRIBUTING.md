# Contributing to Clara Screen

Start with a small example of what you want to automate. For unexpected behavior, include the target app, macOS version, effective policy and what happened to the front window. Use synthetic content. Send sensitive reports through [private disclosure](SECURITY.md).

## Local checks

Use macOS 14 or newer, Swift 5.10 or newer with the macOS SDK, Node.js 26 and npm. From the repository root, run

```sh
npm ci
make check
```

This runs TypeScript checks, Node tests and Swift tests. The tests use fixtures for desktop input. Some browser tests run headless when Chrome is available. The launcher tests look apps up on your Mac and start nothing. The two that hand a scratch app to Launch Services, one of which starts it with no window and stops it, are skipped unless `CI` is set or you ask for them with `CLARA_SCREEN_TEST_LAUNCH=1 npm test`. You can contribute without signing the helper or granting desktop access. The [native proofs](native/proof/README.md) and [desktop evals](evals/README.md) change the test environment and require separate setup.

## Pull requests

1. Keep each change focused. Add a failing example for a bug, then verify the fix.
2. Put shared behavior in [core](packages/core/src/). Keep CLI and MCP parsing thin. A new capability needs a structured, non-interactive entry point and a documented refusal path.
3. Check background behavior, lease release and policy before adding a foreground fallback. Make optional backends safe to leave disconnected.
4. Update the relevant [guide](docs/getting-started.md). Explain how you tested the change and where you used a fixture. Review the staged diff for paths, logs, screenshots and signing material.

By contributing, you agree to license your contribution under the [MIT license](LICENSE). Preserve upstream notices for adapted work. Please follow our [code of conduct](CODE_OF_CONDUCT.md).
