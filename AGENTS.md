# Working in clara-screen

Standalone desktop-use repository extracted from `clara-ui` so capability, policy, routing, and eval layers stay decoupled and open-source ready.

## Principles

- Keep **zero dependency** on `clara-ui` internals (chat, turns, spaces, UI). Integration with `clara-ui` happens through clean ports (`AuditSink`, `ApprovalHandler`, `CallerResolver`, CLI, or stdio MCP).
- Separate **capabilities** (observation/actuation backends) from **permissions** (risk profiles, action-class gates, leases, approval hooks).
- Keep the VLA backend (`Dexter-1` / `vla_protocol`) **strictly optional** with fast health checking and graceful fallback to AX, CDP, and window-targeted events.
- Expose both **porcelain** intent verbs and **plumbing** low-level primitives (never trap a strong model behind an opaque abstraction).
- TypeScript uses Node 26 native TS stripping (`allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`). No transpilation step.
- Do not use em dashes in docs, comments, or commit messages.

## Verification

Run `make check` (`npm run typecheck && npm test && cd native && swift test`) before finishing any change.
