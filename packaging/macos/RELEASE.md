# Clara Screen for macOS

## Install a release

Download the DMG or ZIP and `SHA256SUMS` from the same GitHub Release.
Compare the output of `shasum -a 256` on the downloaded archive with its
line in `SHA256SUMS`. Drag **Clara Screen.app** to Applications before opening
it. For the ZIP, unpack it and move the app there.

Open the app. If access is missing, it opens **Permissions**. Choose
**Open Settings** for each permission. If macOS still
shows an older copy, remove its entry, add the installed app with **+**, and turn
it on. Revoked access can look like a stale entry. **Relaunch to Apply** ends
active sessions and applies Screen Recording access.
Open **Settings…** (⌘,) from the menu bar. In **General**, use **Launch at
Login** for automatic startup. Approve it in System Settings › Login Items
if requested. The release installs no LaunchAgent.

Under **Agents & MCP**, choose a client and copy its configuration. Merge
the Cursor entry with existing servers. The generic JSON describes one stdio
server. **Test Connection** checks the local helper socket, CLI tool list and
MCP initialization. It cannot see whether another client saved its settings.
Node and the production dependencies ship inside the app. **Install Agent
Skill…** runs the bundled installer for detected clients. In development
builds, copy the command and run it in Terminal. **Stop All Agents** or
⌃⌥⌘. stops control until you choose **Re-arm** in the stop banner.

To add the command to your shell, use **Install CLI** or run

```sh
"/Applications/Clara Screen.app/Contents/Resources/bin/clara-screen" install-cli
export PATH="$HOME/.local/bin:$PATH"
clara-screen setup --json
```

The link lives in `~/.local/bin`. The installer preserves existing files. Add
that directory to your shell profile for future terminals. Client snippets use
the full app path and work without the link. After moving or renaming the app,
regenerate the snippets and update any links.

| Action | Menu app | Command |
| --- | --- | --- |
| Open permissions | Settings › Permissions | `clara-screen setup` |
| Check grants and transports | Test Connection | `clara-screen setup --json` or the bundled `clara-screen doctor` |
| Get client commands | Agents & MCP | `snippets` in the same JSON |
| Change automatic startup | Launch at Login | `clara-screen launch-at-login on`, `off` or `status` |
| Install the agent skill | Install Agent Skill… | `clara-screen install-skill` |
| Start a stdio server | Copy a client command | `clara-screen mcp --profile readonly --caller mcp-client` |

The headless check returns 0 when `ready` is true and 1 otherwise. It opens
no windows. With the app closed it reports an offline helper. With the app
running it reports Accessibility and Screen Recording separately. A fresh
preflight and the running helper must agree on Screen Recording. Accessibility updates live. A failed probe
returns `unknown`. Automation and a LaunchAgent are optional. Only the person
at the Mac can change privacy settings.

**General** shares its overlay preferences with the helper. Read or write
the following keys with `defaults` using the installed app’s bundle ID. For
example, `defaults write com.opentangle.clara-screen ClaraScreen.cursorLingerSeconds -float 30`.

| Key | Type | Default |
| --- | --- | --- |
| `ClaraScreen.cursorVisible` | Boolean | true |
| `ClaraScreen.cursorLingerSeconds` | Seconds, one of 1.5, 5, 15, 30, 60 | 15 |
| `ClaraScreen.windowOutlinesVisible` | Boolean | true |

## Build and verify

Use an Apple silicon Mac, macOS 14 or newer, Xcode with Swift 5.10 or newer,
and the official standalone Darwin arm64 Node 26 distribution with npm. Use a
clean checkout at the release commit. The CLI source comes from Git HEAD.
Run the following from the repository root.

```sh
npm ci
make check
packaging/macos/release.sh --dry-run
packaging/macos/release.sh
```

The default build uses ad hoc signing for development. The dry run prints
JSON and writes no files. Each build creates a new directory such as
`release-artifacts/clara-screen-0.1.0-macos-arm64/` containing the DMG, ZIP and
`SHA256SUMS`. Use a fresh `DIST_DIR` for repeat builds. Run
`shasum -a 256 -c SHA256SUMS` there to check both files.

| Variable | Value |
| --- | --- |
| `VERSION` | Numeric X.Y.Z, defaults to package.json. Align the CLI and MCP version before tagging. |
| `BUILD_NUMBER` | Positive integer. Defaults to the Git commit count. Set explicitly for shallow checkouts. |
| `ARCH` | `arm64` by default. Use `universal` to include Intel. |
| `NODE_BINARY` | Standalone arm64 Node 26 executable, defaults to the active Node executable. |
| `NODE_LICENSE` | Full matching Node license, defaults to ../LICENSE relative to the binary directory. |
| `NODE_X64_BINARY` | For universal builds, the matching official Darwin x64 Node binary. Verify both distributions against the upstream checksums. |
| `CLARA_SCREEN_BUNDLE_ID` | Defaults to `com.opentangle.clara-screen`. Keep this and the signing identity stable across releases. |
| `DIST_DIR` | Parent of the output directory, defaults to release-artifacts. |

## Sign, notarize and prepare a GitHub Release

1. Install the Developer ID Application certificate and its private key in the
   build account’s keychain. Set `APPLE_SIGNING_IDENTITY` to the complete
   identity name. Keep the signing key in the keychain.
2. Run `xcrun notarytool store-credentials clara-screen-release` interactively.
   Enter your Apple account, team and app-specific password at the prompts.
   Set `APPLE_NOTARY_PROFILE=clara-screen-release` in the environment. The
   script only needs this profile name. It accepts no raw Apple password.
3. Authenticate GitHub CLI with `gh auth login` or supply `GH_TOKEN` with
   repository contents write access. Check the configured GitHub repository.
   Create and push the reviewed tag `vX.Y.Z` for the release commit.
4. From that clean tag, export both Apple variables and the matching version.
   Run `packaging/macos/release.sh --dry-run` and check for `developer-id`.
   Run `packaging/macos/release.sh --draft` to build and upload a draft.
   Omit `--draft` for a signed local build with no GitHub upload.
5. Review the draft and test the downloaded app on a clean Mac. Verify
   Gatekeeper, first launch, grant and revoke, relaunch, and a client handshake
   before publishing. For a universal release repeat on Intel.

The build strips debug paths from the staged helper and adds
`@executable_path/../Frameworks` to its runtime search paths. It signs
Sparkle’s XPC services, Autoupdate and Updater.app before the framework,
preserving Downloader’s entitlements. It then signs Node with JIT and unsigned
executable memory entitlements and signs the app with hardened runtime.
It submits a temporary ZIP, staples and validates the app, and creates both
downloads from that copy. It signs,
notarizes and staples the DMG separately. It verifies the disk image, extracts
and verifies the ZIP, runs CLI and MCP checks without opening the app, and
hashes the final bytes. Signing requires both Apple variables. Draft upload
refuses ad hoc builds. If notarization fails, the script keeps the submission
report in the output directory and prints its path and any submission ID.
Keep failed submission reports private.

## Sparkle updates

The checked-in plist has no update feed or key. **Updates** shows the version
and disables update controls in these builds. SwiftPM pins Sparkle for the
menu app. Both packagers embed the framework, even when checks are disabled.

To enable updates for a Developer ID release, follow
[Sparkle’s key setup](https://sparkle-project.org/documentation/). Run
`generate_keys` once, keep the private EdDSA key in the signing account’s
Keychain and back it up securely. Never put the private key in the plist,
repository or command arguments. Use the tools from the pinned Sparkle
distribution. After `swift build --package-path native`, they are under
`native/.build/artifacts/sparkle/Sparkle/bin/`.

1. Set `SPARKLE_FEED_URL` to the permanent HTTPS URL of the appcast and
   `SPARKLE_PUBLIC_ED_KEY` to the base64 public key. The script requires both
   and writes `SUFeedURL` and `SUPublicEDKey` only to the staged plist.
   Increase `BUILD_NUMBER` on every release. Use separate feeds for arm64
   and universal releases to avoid sending arm64 builds to Intel Macs.
2. Optionally set `SPARKLE_GENERATE_APPCAST` to the absolute path of
   `generate_appcast`. The script uses the matching Keychain key and the
   final notarized ZIP to create a single-release `appcast.xml`. It adds
   the feed to the checksums and any GitHub draft. For a feed with history
   or delta updates, omit this variable and use
   [Sparkle’s publishing workflow](https://sparkle-project.org/documentation/publishing/).
3. Run the dry run and signed build as above. Verify the enclosure URL and
   signature. Upload the unchanged ZIP beside the feed before publishing
   the XML at `SPARKLE_FEED_URL`. A GitHub draft does not publish the feed.
4. On a test Mac with an older signed build, use **Check for Updates…**,
   confirm the expected version, install and verify relaunch and permissions.
   In **Updates**, enable automatic checks before enabling downloads.

## Local development

The separate `native/install` workflow uses `com.opentangle.clara-screen` by default.
Set `CLARA_SCREEN_SIGN_ID` to a stable signing identity or expect ad-hoc signing.
Set `CLARA_SCREEN_BUNDLE_ID` before upgrading to retain an existing development ID.
Its `CLARA_SCREEN_BUNDLE_ID` override also derives the test identifier by adding
`-test`, giving `com.opentangle.clara-screen-test` for the public identity.
Changing identity requires fresh privacy grants. The local and release helpers
share a socket. Stop the old job before migrating, and keep a single helper
running. The development build can use an external CLI and reports its
transports as unchecked. The public package excludes local doctor repairs.
