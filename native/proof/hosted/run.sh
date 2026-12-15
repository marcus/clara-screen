#!/usr/bin/env bash
# The one script the Hosted proofs workflow runs (.github/workflows/hosted-proofs.yml).
#
#   native/proof/hosted/run.sh <results directory>
#
# For a GitHub-hosted macOS runner only: it refuses to run anywhere else. Never run it on a
# person's Mac. The workflow only calls this script and keeps the results directory, so what
# is looked at, built and proven on the runner is decided here and in the files beside this one.
#
# It runs one part today: the probe (probe.sh), which reads the runner and changes nothing.
set -uo pipefail
. "$(dirname "$0")/guard.sh" || exit 2
out=${1:?usage: run.sh <results directory>}

here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
failed=0
# part <name> <command...>: run one part, say how it ended, and go on to the next.
part() {
  local name=$1
  shift
  echo "::group::$name"
  if "$@"; then echo "$name: ok"; else echo "$name: failed (status $?)"; failed=1; fi
  echo "::endgroup::"
}

part probe bash "$here/probe.sh" "$out/probe"

exit "$failed"
