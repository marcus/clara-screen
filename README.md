# clara-screen

Standalone macOS desktop-use engine with a clean separation between **capabilities** (how to observe and act on a desktop) and **permissions** (what a caller is allowed to do under a user's chosen risk profile).

## Architecture

1. **Capability Engine (`native/`, `packages/core/src/capabilities/`)**: Unopinionated OS and app drivers with pluggable observation (`ax`, `pixels`/`SCStream`, `dom`/CDP) and actuation (`ax`, `window_event`, `dom_event`, `foreground_event`, and optional `vla_pointer` such as Dexter-1).
2. **Policy & Guardrails (`packages/core/src/policy/`, `packages/core/src/leases.ts`)**: Declarative risk profiles (`readonly`, `supervised`, `concurrent`, `unattended`), action-class gates, caller/model trust bindings, window and foreground leases, user-yield, and pluggable audit/approval hooks. Zero coupling to `clara-ui`.
3. **Two-Tier Agent Interface (`packages/core/src/router/`, `packages/cli/`)**:
   - **Porcelain**: High-level intent verbs (`click`, `drag`, `set_field`, `menu`, `scroll_until`) that pick the best available backend automatically and verify post-action state.
   - **Plumbing**: Explicit low-level primitives (`look`, `ax`, `click_xy`, `vla`, `cdp`, `keys`) and per-call strategy overrides (`auto | ax | cdp | vla | event | foreground`) for recovery and benchmarking.

## Optional VLA Backend (Dexter-1)

A Vision-Language-Action pointer server (such as `SteelmanLabs/Dexter-1-0.8B` running on a GPU host over `ws://<host>:8765/ws`) is strictly optional. The VLA backend health-checks its endpoint and gracefully degrades to `AX -> CDP -> window_event -> foreground` whenever the GPU host is offline or busy.

## Commands

```sh
npm install
make check        # typecheck + Node unit/integration tests + Swift ScreenCoreTests
```

See [docs/architecture.md](docs/architecture.md) for the full design and [evals/README.md](evals/README.md) for the Mac desktop evaluation suite.
