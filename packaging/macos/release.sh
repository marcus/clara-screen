#!/bin/bash
# Local build by default. A signed build always notarizes both containers.
# --draft uploads only the signed assets for an existing tag on GitHub.

# Shared by both packagers. The executable links Sparkle even with no feed.
# Call with the SwiftPM products directory, staged Contents and codesign options.
embed_sparkle() {
  local source="$1/Sparkle.framework" contents="$2"
  shift 2
  local framework="$contents/Frameworks/Sparkle.framework" exe="$contents/MacOS/clara-screen"
  local version="$framework/Versions/Current" rpath bundled=0
  local -a edits=()
  [[ -d "$source" ]] || { echo "Missing SwiftPM product $source" >&2; return 1; }
  mkdir -p "$contents/Frameworks"
  ditto "$source" "$framework"
  # SwiftPM can include absolute build/toolchain paths. Edit only the staged
  # executable and apply each change once, even in a universal Mach-O.
  while IFS= read -r rpath; do
    case "$rpath" in
      @executable_path/../Frameworks) bundled=1 ;;
      /usr/lib/*|/System/*) ;;
      /*) edits+=(-delete_rpath "$rpath") ;;
    esac
  done < <(otool -l "$exe" | awk '/cmd LC_RPATH/ {getline; getline; sub(/^ *path /,""); sub(/ \(offset .*$/,""); print}' | sort -u)
  if [[ "$bundled" == 0 ]]; then edits+=(-add_rpath '@executable_path/../Frameworks'); fi
  if (( ${#edits[@]} )); then install_name_tool "${edits[@]}" "$exe"; fi

  # Sign each nested bundle with its executable. Only Downloader inherits
  # the entitlements shipped by Sparkle. Reserve --deep for verification.
  codesign "$@" "$version/XPCServices/Installer.xpc"
  codesign "$@" --preserve-metadata=entitlements "$version/XPCServices/Downloader.xpc"
  codesign "$@" "$version/Autoupdate"
  codesign "$@" "$version/Updater.app"
  codesign "$@" "$framework"
}

# Sourcing this file makes only the embedding function available.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then return 0; fi
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
root=$(cd "$here/../.." && pwd -P)
cd "$root"
fail() { echo "release: $*" >&2; exit 2; }
[[ $# -le 1 ]] || fail "usage: $0 [--dry-run|--draft]"
case "${1:-}" in ""|--dry-run|--draft) ;; *) fail "unknown option $1" ;; esac
version=${VERSION:-$(node -p 'require("./package.json").version')}
build=${BUILD_NUMBER:-$(git rev-list --count HEAD)}
arch=${ARCH:-arm64}
bundle_id=${CLARA_SCREEN_BUNDLE_ID:-com.opentangle.clara-screen}
identity=${APPLE_SIGNING_IDENTITY:--}
dist=${DIST_DIR:-"$root/release-artifacts"}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "expected VERSION=X.Y.Z"
[[ "$build" =~ ^[1-9][0-9]*$ ]] || fail "expected a positive BUILD_NUMBER"
[[ "$bundle_id" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]] || fail "invalid CLARA_SCREEN_BUNDLE_ID"
case "$arch" in
  arm64) arches=(--arch arm64) ;;
  universal) arches=(--arch arm64 --arch x86_64) ;;
  *) fail "expected ARCH=arm64 or universal" ;;
esac
stem="clara-screen-$version-macos-$arch"
zip="$stem.zip"
dmg="$stem.dmg"
stable_dmg="clara-screen-macos-$arch.dmg"
downloads=("$dmg" "$stable_dmg" "$zip")
mode=adhoc
sign=(--force --sign "$identity")
if [[ "$identity" != - ]]; then
  [[ "$identity" == "Developer ID Application: "* ]] || fail "use the full Developer ID Application identity"
  [[ -n "${APPLE_NOTARY_PROFILE:-}" ]] || fail "set APPLE_NOTARY_PROFILE to a notarytool keychain profile"
  mode=developer-id
  # Ad hoc signatures have no team ID for hardened runtime library validation.
  sign+=(--options runtime --timestamp)

  export SPARKLE_FEED_URL=${SPARKLE_FEED_URL:-https://labs.opentangle.com/clara-screen/appcast.xml}
  export SPARKLE_PUBLIC_ED_KEY=${SPARKLE_PUBLIC_ED_KEY:-yF99JaPOrvocc1DPXZjF1eAgNrpVSaNYoZYhJ3GVfNI=}
  sparkle_account=${SPARKLE_KEYCHAIN_ACCOUNT:-com.opentangle.clara-screen}
  appcast=${SPARKLE_GENERATE_APPCAST:-"$root/native/.build/artifacts/sparkle/Sparkle/bin/generate_appcast"}
  if [[ -n "${SPARKLE_GENERATE_APPCAST:-}" ]]; then
    [[ -x "$appcast" && -f "$appcast" ]] || fail "SPARKLE_GENERATE_APPCAST must name the generate_appcast executable"
  fi
  downloads+=(appcast.xml)
  node - <<'NODE' || fail "set SPARKLE_FEED_URL to an HTTPS URL and SPARKLE_PUBLIC_ED_KEY to a base64 Ed25519 public key"
const { SPARKLE_FEED_URL: feed = "", SPARKLE_PUBLIC_ED_KEY: key = "" } = process.env
const url = URL.parse(feed)
const bytes = Buffer.from(key, "base64")
if (!/^https:\/\/[^/?#]/i.test(feed) || /[\s\\]|%(?![0-9a-f]{2})/i.test(feed) ||
    !url?.hostname || url.username || url.password || url.port === "0" ||
    bytes.length !== 32 || bytes.toString("base64") !== key) process.exit(1)
NODE
elif [[ -n "${SPARKLE_FEED_URL:-}${SPARKLE_PUBLIC_ED_KEY:-}${SPARKLE_GENERATE_APPCAST:-}${SPARKLE_KEYCHAIN_ACCOUNT:-}" ]]; then
  fail "Sparkle feeds require Developer ID signing"
fi
if [[ "${1:-}" == --dry-run ]]; then
  node - "$version" "$build" "$arch" "$bundle_id" "$mode" "${downloads[@]}" SHA256SUMS <<'NODE'
const [version, build, arch, bundleId, signing, ...artifacts] = process.argv.slice(2)
console.log(JSON.stringify({ version, build, arch, bundleId, signing, artifacts }))
NODE
  exit 0
fi
if [[ "${1:-}" == --draft ]]; then
  [[ "$mode" == developer-id ]] || fail "GitHub drafts require signed, notarized artifacts"
  [[ "$(git rev-parse "v$version^{commit}")" == "$(git rev-parse HEAD)" ]] || fail "check out the release tag v$version"
  gh auth status >/dev/null 2>&1 || fail "authenticate gh for the release repository"
  remote_head=$(gh api "repos/{owner}/{repo}/commits/v$version" --jq .sha)
  [[ "$remote_head" == "$(git rev-parse HEAD)" ]] || fail "the GitHub tag points to a different commit"
fi
if [[ "$mode" == developer-id ]]; then
  [[ -f LICENSE ]] || fail "include the project LICENSE before signing"
  [[ "$(node packages/cli/src/cli.ts version)" == "$version" ]] || fail "align the CLI and MCP version with VERSION before signing"
  [[ -z "$(git status --porcelain --untracked-files=normal)" ]] || fail "sign from a clean checkout"
fi
mkdir -p "$dist"
dist=$(cd "$dist" && pwd -P)
out="$dist/$stem"
[[ ! -e "$out" ]] || fail "$out already exists. Choose a fresh DIST_DIR."
work=$(mktemp -d "$dist/.clara-screen.XXXXXX")
trap 'rm -rf "$work"' EXIT
stage="$work/stage"
assets="$work/assets"
app="$stage/Clara Screen.app"
contents="$app/Contents"
mkdir -p "$assets" "$contents/MacOS" "$contents/Resources"
opts=(--package-path native --scratch-path "native/.build/public-$arch" -c release --product clara-screen "${arches[@]}" -Xswiftc -DPUBLIC_RELEASE)
swift build "${opts[@]}"
if [[ "$mode" == developer-id ]]; then
  # On a fresh checkout only the architecture-specific scratch path exists.
  if [[ -z "${SPARKLE_GENERATE_APPCAST:-}" && ! -x "$appcast" ]]; then
    appcast="$root/native/.build/public-$arch/artifacts/sparkle/Sparkle/bin/generate_appcast"
  fi
  tools=$(dirname "$appcast")
  for tool in "$appcast" "$tools/generate_keys" "$tools/sign_update"; do
    [[ -f "$tool" && -x "$tool" ]] || fail "missing Sparkle tool: $tool"
  done
  [[ "$("$tools/generate_keys" --account "$sparkle_account" -p)" == "$SPARKLE_PUBLIC_ED_KEY" ]] ||
    fail "Sparkle Keychain public key does not match SPARKLE_PUBLIC_ED_KEY"
fi
bindir=$(swift build "${opts[@]}" --show-bin-path)
cp "$bindir/clara-screen" "$contents/MacOS/"
# SwiftPM release binaries retain debug references to the build machine. Strip the staging copy before signing.
strip -S "$contents/MacOS/clara-screen"
embed_sparkle "$bindir" "$contents" "${sign[@]}"
if LC_ALL=C grep -aFq "$root/" "$contents/MacOS/clara-screen"; then
  fail "the staged helper still contains a local checkout path"
fi
lipo -verify_arch arm64 "$contents/MacOS/clara-screen"
if [[ "$arch" == universal ]]; then lipo -verify_arch x86_64 "$contents/MacOS/clara-screen"; fi
cp native/Resources/AppIcon.icns THIRD_PARTY_NOTICES.md "$contents/Resources/"
cp LICENSE "$contents/Resources/"
info="$contents/Info.plist"
cp "$here/Info.plist" "$info"
plutil -replace CFBundleIdentifier -string "$bundle_id" "$info"
plutil -replace CFBundleVersion -string "$build" "$info"
plutil -replace CFBundleShortVersionString -string "$version" "$info"
if [[ "$mode" == developer-id ]]; then
  plutil -insert SUFeedURL -string "$SPARKLE_FEED_URL" "$info"
  plutil -insert SUPublicEDKey -string "$SPARKLE_PUBLIC_ED_KEY" "$info"
  plutil -insert SUEnableAutomaticChecks -bool true "$info"
  plutil -insert SUVerifyUpdateBeforeExtraction -bool true "$info"
  plutil -insert SURequireSignedFeed -bool true "$info"
fi
plutil -lint "$info"
scripts/package-cli.sh "$contents" "$arch"
codesign "${sign[@]}" --identifier "$bundle_id.node" --entitlements "$here/node.entitlements.plist" "$contents/Helpers/clara-screen-node"
# The helper asks a browser for a window through Apple events. Under the hardened runtime macOS refuses that
# without this entitlement, and never asks the person.
codesign "${sign[@]}" --entitlements "$here/app.entitlements.plist" "$app"
codesign --verify --deep --strict "$app"

notarize() {
  local submission=$1 target=$2
  local report="$work/notary.plist" saved id
  if ! xcrun notarytool submit "$submission" --keychain-profile "$APPLE_NOTARY_PROFILE" --wait --output-format plist > "$report" ||
     [[ "$(plutil -extract status raw "$report")" != Accepted ]]; then
    saved=$(mktemp "$dist/$stem-notary.XXXXXX")
    cat "$report" > "$saved"
    id=$(plutil -extract id raw "$report" 2>/dev/null || echo unavailable)
    fail "notarization failed for $(basename "$submission"), submission ID $id. See $saved"
  fi
  xcrun stapler staple "$target"
  xcrun stapler validate "$target"
}

if [[ "$mode" == developer-id ]]; then
  ditto -c -k --sequesterRsrc --keepParent "$app" "$work/submission.zip"
  notarize "$work/submission.zip" "$app"
  spctl --assess --type execute "$app"
fi
# Build both artifacts from the same stapled app. Finder never needs to run.
ditto -c -k --sequesterRsrc --keepParent "$app" "$assets/$zip"
tiffutil -cathidpicheck "$here/dmg-background.png" "$here/dmg-background@2x.png" -out "$work/installer.tiff"
uv run --quiet --with dmgbuild==1.6.7 dmgbuild -s packaging/macos/dmg-layout.py \
  -D app="$app" -D art="$work/installer.tiff" -D icon="$contents/Resources/AppIcon.icns" \
  "Clara Screen" "$assets/$dmg"
if [[ "$mode" == developer-id ]]; then
  codesign --force --timestamp --sign "$identity" "$assets/$dmg"
  notarize "$assets/$dmg" "$assets/$dmg"
  spctl --assess --type open --context context:primary-signature "$assets/$dmg"
  codesign --verify --strict "$assets/$dmg"
fi
hdiutil verify "$assets/$dmg"
cp "$assets/$dmg" "$assets/$stable_dmg"
ditto -x -k "$assets/$zip" "$work/check"
restored="$work/check/Clara Screen.app"
codesign --verify --deep --strict "$restored"
if [[ "$mode" == developer-id ]]; then xcrun stapler validate "$restored"; fi
native_version=$("$restored/Contents/MacOS/clara-screen" version)
[[ "$native_version" == "clara-screen $version (protocol "* ]] || fail "native helper version does not match the app"
cli="$restored/Contents/Resources/bin/clara-screen"
"$cli" tools >/dev/null
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"release","version":"1"}}}' |
  "$cli" --socket off --shots-file off mcp |
  node -e 'if (JSON.parse(require("fs").readFileSync(0, "utf8")).result.serverInfo.name !== "clara-screen") process.exit(1)'
if [[ "$mode" == developer-id ]]; then
  # Give generate_appcast only the final ZIP. It reads the private key from Keychain.
  mkdir "$work/feed"
  cp "$assets/$zip" "$work/feed/"
  prefix="https://github.com/marcus/clara-screen/releases/download/v$version/"
  feed="$assets/appcast.xml"
  "$appcast" --account "$sparkle_account" --download-url-prefix "$prefix" --maximum-deltas 0 \
    -o "$feed" "$work/feed"
  "$tools/sign_update" --account "$sparkle_account" --verify "$feed"
  url=$(xmllint --xpath 'string(/rss/channel/item/enclosure/@url)' "$feed")
  [[ "$url" == "$prefix$zip" ]] || fail "unexpected Sparkle update URL"
  signature=$(xmllint --xpath 'string(/rss/channel/item/enclosure/@*[local-name()="edSignature"])' "$feed")
  [[ -n "$signature" ]] || fail "missing Sparkle update signature"
  "$tools/sign_update" --account "$sparkle_account" --verify "$assets/$zip" "$signature"
fi
(cd "$assets" && shasum -a 256 "${downloads[@]}" >SHA256SUMS && shasum -a 256 -c SHA256SUMS)
mv "$assets" "$out"
echo "Verified $out"
if [[ "${1:-}" == --draft ]]; then
  gh release create "v$version" --verify-tag --draft --generate-notes --title "Clara Screen $version" \
    "${downloads[@]/#/$out/}" "$out/SHA256SUMS"
fi
