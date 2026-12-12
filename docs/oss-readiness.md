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

## Source review

The previous review addressed these eight source findings. See the remaining export checks below.

| Location | Completed work |
| --- | --- |
| `native/install` | Defaults to `com.opentangle.clara-screen`, accepts `CLARA_SCREEN_BUNDLE_ID` and reads `CLARA_SCREEN_SIGN_ID`. Missing identity selects ad-hoc signing with a warning. Checks the signature and identifier without assuming a team. |
| `Doctor.swift` | Uses the running bundle and its signature. Public builds route diagnostics to read-only setup status and omit development picker repairs. |
| `Leases.swift`, `Runner.swift` | Generalized activity, prompt and refusal messages and focus tracking. |
| Native input and app adapters | Use `InputSource.user`. The wire event remains `user_input`, as consumed by the TypeScript session. External-volume restrictions remain in place. |
| Swift tests, test app and VM proofs | Synthetic names and paths retain traversal, prefix and symlink coverage. Regression descriptions replace private task references and app anecdotes. |
| TypeScript capabilities | The surface type and exported list use `linux-wayland`. The optional model example uses loopback. |
| Policy and session | Removed host-specific commentary. Legacy app rules still migrate through the existing parser. |
| Packaging and generated output | Reviewed scripts, manifests, tests, onboarding snippets and guides. Scanned staged resources and generated CLI files. Strip local debug paths from the staged native executable before signing. |

The tracked source check found no old host names, signing identifiers, personal checkout paths, named build volume or private bundle identifier. Repeat this check on each export, including generated files and the extracted app. Inspect any matches in third-party binaries in context. Node embeds Unicode character names and compiler metadata.

The owner’s name in LICENSE and `marcus` in public GitHub links are intentional. `AGENTS.md` names the original host for context and describes local task tracking. It creates no runtime dependency. The disposable VM fixtures assume an `admin` guest with a home under `/Users/admin`, local SSH access without host verification and test-only TCC provisioning. Keep those scripts off personal desktops and out of release bundles. The web eval playground comes from Dexter separately.

## Round 11 export checks

The Suite 2 [baseline summaries](../evals/suite2/results/README.md) are intentional public data. The offline test checks the published fixtures and the summaries for private names and paths. Keep raw receipts, screenshots and trial logs private.

The npm dry run included the compiled CLI, MCP server, library, types, skill, guides and notices. The only match for a private name in the package was the copyright attribution in `LICENSE`. The macOS dry run checks the artifact plan only. Signing, notarization and first launch still need verification.

Before exporting the source, remove the private integration references in `AGENTS.md` and replace the named desktop app in the `Stacking.swift` example and the `RunnerTests.swift` and `StackingTests.swift` fixtures. Preserve coverage of app identity, titles and multiple processes. Repeat the scan after merging the documentation and packaging changes.

## History and release checks

The initial private commit `1e89e3e` already includes signing data and guest setup. Later commit bodies include machine references (for example `727d50d` and `59f401f`) and private integration context. Git identity metadata includes a non-noreply address. Deleting files in a later commit leaves old objects reachable.

1. Replace any reused guest password and use an approved public commit identity. Keep the old repository and refs private. Export only reviewed tracked files to a fresh repository with one parentless commit. Do not push old branches, tags or private merge history.
2. Scan the export and its history again, including signing identities, credential patterns, internal URLs and machine paths. Inspect `git ls-files`, `git log --all --format=fuller` and `git rev-list --all --count` locally. The count before the first public push should be one. Check GitHub issues, attachments, Actions artifacts and release drafts separately.
3. Run `npm ci`, `make check` and `npm pack --dry-run` from a clean checkout. Inspect archive contents and licenses. Verify both signed and notarized Mac archives on a clean account, including first launch, permissions, CLI, MCP discovery, a read-only refusal and the stop shortcut.
4. Confirm the public repository slug used by all links (`marcus/clara-screen`), the site’s canonical origin and a monitored private security and conduct contact. Enable GitHub private vulnerability reporting and test the links before announcing the site.
