# Working in clara-screen

<!-- td-agent-instructions:start -->
<!-- td-agent-instructions:version=3 -->

## Working with td

td keeps task context durable across sessions. In a new context, run `td usage --new-session -q` to see current work.

Use your judgment about how much tracking a task needs. For substantive work: `td start <id>`, record progress with `td log`, hand off with `td handoff <id>`, then `td review <id>`.

Closing needs a review. Say who did it (default trusted mode; delegated/strict allow only the first):

- independent session: `td approve <id> --reason "..."`
- a sub-agent: `td approve <id> --reviewed-by "<who>"`
- you: `td approve <id> --self-review --reason "..."`

Prefer a reviewer with its own `TD_CONTEXT_ID`; never name one who did not review.

Run `td usage` or `td <command> --help`.

<!-- td-agent-instructions:end -->

Standalone desktop-use repository extracted from `clara-ui` so capability, policy, routing, and eval layers stay decoupled and open-source ready.

## Principles

- Keep **zero dependency** on `clara-ui` internals (chat, turns, spaces, UI). Integration with `clara-ui` happens through clean ports (`AuditSink`, `ApprovalHandler`, `CallerResolver`, CLI, or stdio MCP).
- Separate **capabilities** (observation/actuation backends) from **permissions** (risk profiles, action-class gates, leases, approval hooks).
- Keep the VLA backend (`Dexter-1` / `vla_protocol`) **strictly optional** with fast health checking and graceful fallback to AX, CDP, and window-targeted events.
- Expose both **porcelain** intent verbs and **plumbing** low-level primitives (never trap a strong model behind an opaque abstraction).
- TypeScript uses Node 26 native TS stripping (`allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`). No transpilation step.
- Do not use em dashes in docs, comments, or commit messages.

## Autonomous Scope and Spend Guardrails

- **No self-generated work.** Only create tasks, branches, or PRs for an explicit user request, an approved plan item, or a real observed bug. Never run open-ended "audit for more edge cases" loops.
- **Cap review depth at 2 rounds.** Fix real correctness or security regressions in the changed code; log non-blocking nits once and stop. Never let a review spawn new follow-up PRs or builders on its own.
- **No stacked PR chains.** Never branch or cross-merge follow-ups onto unmerged PRs. Finish and land the current change before starting another.
- **Zero unattended metered spend.** Never start or continue autonomous loops on paid/metered API credits or Extra Usage without an explicit dollar/credit budget approved for that run.
- **Stay proportional.** Write the minimal fix and targeted tests for the actual issue. Do not expand into speculative hardening or bulk synthetic test suites.

## Verification

Run `make check` (`npm run typecheck && npm test && cd native && swift test`) before finishing any change.
