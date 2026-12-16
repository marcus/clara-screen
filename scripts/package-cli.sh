#!/bin/bash
# Stage only the runtime sources and locked production dependencies. No
# developer checkout paths, version manager shims or local node_modules.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
contents=${1:?expected a staging Contents directory}
arch=${2:?expected arm64 or universal}
resources="$contents/Resources"
cli="$resources/cli"
runtime="$contents/Helpers/clara-screen-node"
node_bin=${NODE_BINARY:-$(node -p 'process.execPath')}
license=${NODE_LICENSE:-$(dirname "$node_bin")/../LICENSE}
[[ -f "$license" ]] || { echo 'Set NODE_LICENSE to the matching Node distribution LICENSE.' >&2; exit 1; }
[[ "$("$node_bin" -p 'process.versions.node.split(".")[0]')" == 26 ]] || { echo 'Use a standalone Node 26 distribution.' >&2; exit 1; }
mkdir -p "$contents/Helpers" "$resources/bin" "$cli/packages/cli" "$cli/packages/core"
if [[ "$arch" == universal ]]; then
  : "${NODE_X64_BINARY:?set NODE_X64_BINARY to the matching Darwin x64 Node 26 binary}"
  lipo -create "$node_bin" "$NODE_X64_BINARY" -output "$runtime"
  lipo -verify_arch arm64 "$runtime"
  lipo -verify_arch x86_64 "$runtime"
else
  cp "$node_bin" "$runtime"
  lipo -verify_arch arm64 "$runtime"
fi
if otool -L "$runtime" | awk '/^[[:space:]]/ && $1 !~ /^\/(usr\/lib|System\/Library)\// {bad=1} END {exit !bad}'; then
  echo 'Use the official Node binary with only system libraries.' >&2
  exit 1
fi
cp "$license" "$resources/Node-LICENSE.txt"
cp "$root/packaging/macos/clara-screen" "$resources/bin/"
cp "$root/package.json" "$root/package-lock.json" "$cli/"
# A release must not sweep ignored files from the checkout into the app.
git -C "$root" archive HEAD packages/cli/src packages/core/src skills/clara-screen/SKILL.md skills/clara-screen/reference.md | tar -xf - -C "$cli"
(cd "$cli" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
