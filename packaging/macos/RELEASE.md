# Clara Screen for macOS

## Install a release

[Download the Apple silicon DMG](https://github.com/marcus/clara-screen/releases/latest/download/clara-screen-macos-arm64.dmg)
or choose a ZIP from [GitHub Releases](https://github.com/marcus/clara-screen/releases).
Get `SHA256SUMS` from the same release.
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
| `ClaraScreen.notesVisible` | Boolean | true |
| `ClaraScreen.overlaysInRecordings` | Boolean, notes and agent cursors in screen recordings and sharing | false |

## Build and verify

Use an Apple silicon Mac, macOS 14 or newer, Xcode with Swift 5.10 or newer,
`uv`, and the official standalone Darwin arm64 Node 26 distribution with npm.
Use a clean checkout at the release commit. The CLI source comes from Git HEAD.
Run the following from the repository root.

```sh
npm ci
make check
packaging/macos/release.sh --dry-run
packaging/macos/release.sh
```

The default build uses ad hoc signing for development. Only Developer ID
builds enable hardened runtime, since ad hoc signatures lack the team ID
needed to load Sparkle under library validation. The dry run prints JSON
without building or accessing signing keys. Each build creates a new
directory such as `release-artifacts/clara-screen-0.1.0-macos-arm64/`.
Use a fresh `DIST_DIR` for repeat builds. Run `shasum -a 256 -c SHA256SUMS`
in the output directory to check the versioned ZIP, both DMG names and,
for Developer ID builds, `appcast.xml`.

The script combines the 660 × 400 and 1320 × 800 backgrounds with `tiffutil`.
It runs `dmgbuild` 1.6.7 through `uv` to place the app and Applications link
in Finder. After verification it copies the final DMG to
`clara-screen-macos-arm64.dmg`. Keep both names on GitHub. The site and
README use the stable name on the latest release. A universal build produces
`clara-screen-macos-universal.dmg`, so include the arm64 asset before marking
a release as latest.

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
downloads from that copy. It signs, notarizes and staples the DMG separately.
It verifies the disk image, extracts and verifies the ZIP, runs CLI and MCP
checks without opening the app, and hashes the final bytes. Developer ID
signing requires both Apple variables. Draft upload
refuses ad hoc builds. If notarization fails, the script keeps the submission
report in the output directory and prints its path and any submission ID.
Keep failed submission reports private.

## Sparkle updates

SwiftPM pins Sparkle 2.10.1. Both packagers embed the framework.
`native/install` marks the helper as a local source build. Settings shows
the package version and Git revision and explains that the local installer
handles updates. The native `version` command and the helper’s `hello` reply
report the same build. The `update_channel` field is `local` for source
installs, `standalone` for a bare executable, `sparkle` for a configured
feed and `unconfigured` for other bundles, including ad hoc release builds.

Developer ID builds enable automatic checks in the staged plist, require a signed feed
and verify the ZIP before extraction. Users can change automatic checks
and downloads in **Settings → Updates**.

| Variable | Developer ID default |
| --- | --- |
| `SPARKLE_FEED_URL` | `https://labs.opentangle.com/clara-screen/appcast.xml` |
| `SPARKLE_PUBLIC_ED_KEY` | The public Ed25519 key in `release.sh` |
| `SPARKLE_KEYCHAIN_ACCOUNT` | `com.opentangle.clara-screen` |
| `SPARKLE_GENERATE_APPCAST` | `native/.build/artifacts/sparkle/Sparkle/bin/generate_appcast`, falling back to the release build’s SwiftPM artifacts |

Keep the private key in the signing account’s Keychain and back it up
securely. The script checks that the account’s public key matches the staged
key before signing. If you override the tool path, keep `generate_keys` and
`sign_update` beside `generate_appcast`. Increase `BUILD_NUMBER` on every
release and use a separate feed for universal builds.

1. Check that the Developer ID dry run lists `appcast.xml`. The signed build
   creates a single-release feed from the final ZIP with no deltas. It checks
   the enclosure URL and verifies both the feed and ZIP with `sign_update`.
2. Publish the reviewed GitHub Release first. Confirm the versioned ZIP is
   available at the exact URL in the enclosure under
   `https://github.com/marcus/clara-screen/releases/download/vX.Y.Z/`.
3. Publish the unchanged `appcast.xml` at `SPARKLE_FEED_URL`. A GitHub
   draft includes the XML as an asset. Hosting the feed is a separate step.
   Editing or reformatting the XML invalidates its signature.
4. On a Mac with an older signed build, use **Check for Updates…**, confirm
   the expected version, install and verify relaunch and permissions.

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
