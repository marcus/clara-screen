# Open-source readiness audit

**Hold publication until the merged tree passes the checks below.** The release decisions are settled. Keep `clara-screen`, MIT and the public app ID `com.opentangle.clara-screen`. Ship signed and notarized DMG and ZIP assets via GitHub Releases. Start the public repository from a new root commit.

This is a maintainer handoff for the private integration. Remove it from the public snapshot after resolving the findings so the inventory itself does not preserve old names and paths.

## What was checked

On 2026-12-11 the starting tree at `194ab97` had 109 tracked files. The history scan covered all 40 reachable commits, their messages and identity metadata, 310 distinct file blobs and the path inventory. Checks included owner and machine names, signing IDs, home and volume paths, sibling checkouts, stale installer paths, service URLs, LAN and tailnet patterns, credential formats, proof output and build artifacts. The only binary assets were the app icon and four site images. Current site PNGs have no ancillary metadata chunks.

No tailnet domain, private subnet address, private key or provider token was identified. Loopback test endpoints and sample domains are expected. A named model host, signing identifiers and a guest password were present. These are targeted checks, not assurance against every possible secret.

## Changes on this branch

- Replaced host-specific examples and stale links in the public guides. Documented the app launcher, source CLI, MCP, policy prompts, shared helper state, optional model traffic and eval prerequisites.
- Replaced personal Node fixtures. The VM scripts read bundle IDs from the staged app and use configurable local caches. Removed the guest password from `native/proof/vm/askpass.sh`. Use keys or an external password file. VNC URLs stay out of process arguments and collected reports.
- Added community files, private reporting links, macOS CI and build, scratch, signing and eval ignores. No tracked task database, installed dependencies, build tree, proof images or eval results were found.
- Added MIT terms and preserved the [Peekaboo attribution](https://github.com/openclaw/Peekaboo/blob/main/LICENSE). Keep the separate Hex notice from the packaging integration and review bundled runtime and dependency notices.
- Kept the root package private. Source development uses native Node 26 TypeScript. Only the package staging step emits JavaScript and declarations, since installed dependencies cannot rely on TypeScript stripping. The file list excludes app archives and this handoff. The landing page links to releases, source, setup, MCP, policy and licensing.

## Required integration work

Locations refer to the starting tree. Recheck each item against the merged files. The packaging branch owns the installer and release path. The engine and packaging sources and Swift tests were left to their respective owners.

| Location | Finding and action |
| --- | --- |
| `native/install:2-17,83,93` | **Blocker.** Remove the personal Developer ID fallback including the Apple Team ID. Read `CLARA_SCREEN_SIGN_ID` from the local build environment. Keep `CLARA_SCREEN_BUNDLE_ID` overrideable for development. Replace `native/clara-screen/install` comments with `native/install` and drop the named volume. |
| `native/Sources/clara-screen/Doctor.swift:6,56-65,88` | **Blocker.** Remove the same Team ID check, the `com.marcus.clara-screen` assumption, stale install hints and `~/code/clara-ui`. Derive identity from the actual app. Keep normal release diagnostics read-only and verify they never seed picker approvals or change consent. |
| `native/Sources/ScreenCore/{Leases,Runner}.swift` | Replace “Marcus” in stop, activity, permission, foreground refusal and timeout messages. Rename `marcusInput` and local `marcus` variables. Check the matching assertions below. |
| `native/Sources/ScreenCore/{Tap,Geometry,Protocol}.swift` and `native/Sources/clara-screen/{App,MacAX,Overlay,Watch,main}.swift` | Rename `InputSource.marcus` and references together. Generalize comments about the owner and original host application. Keep the generic external-volume safety check. |
| `native/Tests/ScreenCoreTests/` | `CoreTests` names Aerie and the input enum. `Round2Tests` and `RunnerTests` use `/Users/marcus` and the former also uses `/Volumes/Swift`. Substitute synthetic fixtures while retaining traversal and symlink cases. Scrub owner labels and expected messages in `AXBorrowTests`, `ForegroundHandoffTests`, `Round4Tests`, `StackingTests` and the preceding files. Replace internal task references and DeviceHub anecdotes in tests, Runner, MacWindows and the test app with descriptions of the regression. |
| `packages/core/src/capabilities/types.ts:10-11` and `vla-backend.ts:292` | Replace the machine-specific `eagle-wayland` surface in the type and exported list, or drop it if unsupported. Replace the `eagle` endpoint comment with a loopback example. This is an example, not a configured server. |
| `packages/core/src/policy/config.ts:6`, `router/session.ts:274` | Generalize the legacy `clara-ui` format comment and personal handoff comment. Keep migration behavior. No matching personal literals were found in `packages/cli/src/`. |
| Integration additions | No `packaging/` directory existed at the base. Scan the merged scripts, manifests, new tests, staged app resources and generated CLI output. Verify that the public launcher and setup UI match the guides. A compile-time guard alone leaves literals visible in public source. |

The owner’s name in LICENSE and `marcus` in public GitHub links are intentional. `AGENTS.md` names the original host for context and describes local task tracking. It creates no runtime dependency. The disposable VM fixtures assume an `admin` guest with a home under `/Users/admin`, local SSH access without host verification and test-only TCC provisioning. Keep those scripts off personal desktops and out of release bundles. The web eval playground comes from Dexter separately.

## History and release checks

The initial private commit `1e89e3e` already includes signing data and guest setup. Later commit bodies include machine references (for example `727d50d` and `59f401f`) and private integration context. Git identity metadata includes a non-noreply address. Deleting files in a later commit leaves old objects reachable.

1. Finish the tree scrub. Replace any reused guest password and use an approved public commit identity. Keep the old repository and refs private. Export only reviewed tracked files to a fresh repository with one parentless commit. Do not push old branches, tags or private merge history.
2. Scan the export and its history again, including signing identities, credential patterns, internal URLs and machine paths. Inspect `git ls-files`, `git log --all --format=fuller` and `git rev-list --all --count` locally. The count before the first public push should be one. Check GitHub issues, attachments, Actions artifacts and release drafts separately.
3. Run `npm ci`, `make check` and `npm pack --dry-run` from a clean checkout. Inspect archive contents and licenses. Verify both signed and notarized Mac archives on a clean account, including first launch, permissions, CLI, MCP discovery, a read-only refusal and the stop shortcut.
4. Confirm the public repository slug used by all links (`marcus/clara-screen`), the site’s canonical origin and a monitored private security and conduct contact. Enable GitHub private vulnerability reporting and test the links before announcing the site.
