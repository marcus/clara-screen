#!/usr/bin/env bash
# Report what a GitHub-hosted macOS runner offers the desktop proofs. It changes nothing there.
#
#   native/proof/hosted/probe.sh <output directory>      (run.sh calls it)
#
# For a hosted runner only. It takes a screenshot of the whole desktop, so it refuses to run
# anywhere else: never run it on a person's Mac. It reads system state, builds probe.swift for
# the questions no command answers, and writes report.txt and desktop.png into the output
# directory. It grants nothing, writes no privacy record, answers no prompt, and reads out five
# named runner values, never the environment.
set -uo pipefail
. "$(dirname "$0")/guard.sh" || exit 2
out=${1:?usage: probe.sh <output directory>}

here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
report=$out/report.txt
: >"$report"
work=$(mktemp -d)
missing=0

say() { printf '%s\n' "$*" | tee -a "$report"; }
fact() { say "$1=$2"; }
# What a command prints, on one line, or "unavailable" when it prints nothing.
answer() {
  local text
  text=$("$@" 2>&1 | tr '\n' ' ' | sed 's/ *$//')
  printf '%s' "${text:-unavailable}"
}
# yes or no: whether a command succeeds. What it prints is dropped.
succeeds() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }
# Run a command, and end it if it is still going after the given number of seconds.
limit() {
  local seconds=$1 pid guard status
  shift
  "$@" &
  pid=$!
  (sleep "$seconds" && kill "$pid" 2>/dev/null) >/dev/null 2>&1 &
  guard=$!
  wait "$pid"
  status=$?
  /usr/bin/pkill -P "$guard" 2>/dev/null
  kill "$guard" 2>/dev/null
  wait "$guard" 2>/dev/null
  return "$status"
}

say "== system =="
fact macos_version "$(answer /usr/bin/sw_vers -productVersion)"
fact macos_build "$(answer /usr/bin/sw_vers -buildVersion)"
fact architecture "$(answer /usr/bin/uname -m)"
fact model "$(answer /usr/sbin/sysctl -n hw.model)"
fact virtual_machine "$(answer /usr/sbin/sysctl -n kern.hv_vmm_present)"
fact processor "$(answer /usr/sbin/sysctl -n machdep.cpu.brand_string)"
fact logical_cpus "$(answer /usr/sbin/sysctl -n hw.logicalcpu)"
fact memory_bytes "$(answer /usr/sbin/sysctl -n hw.memsize)"

say ""
say "== runner =="
fact runner_environment "${RUNNER_ENVIRONMENT:-unset}"
fact runner_os "${RUNNER_OS:-unset}"
fact runner_arch "${RUNNER_ARCH:-unset}"
fact image_os "${ImageOS:-unset}"
fact image_version "${ImageVersion:-unset}"

say ""
say "== tools and apps =="
fact developer_dir "$(answer /usr/bin/xcode-select -p)"
fact swift_version "$(answer limit 60 /usr/bin/xcrun swift --version)"
fact node_version "$(answer node --version)"
for app in /System/Applications/TextEdit.app /System/Applications/Calculator.app \
  /Applications/Safari.app "/Applications/Google Chrome.app"; do
  fact "installed_$(basename "$app" .app | tr ' ' '_')" "$(succeeds test -d "$app")"
done

say ""
say "== system integrity protection and sudo =="
fact sip "$(answer /usr/bin/csrutil status)"
fact authenticated_root "$(answer /usr/bin/csrutil authenticated-root status)"
fact passwordless_sudo "$(succeeds /usr/bin/sudo -n true)"

say ""
say "== console session =="
fact current_user "$(answer /usr/bin/id -un)"
fact console_user "$(answer /usr/bin/stat -f %Su /dev/console)"
fact launchd_session "$(answer /bin/launchctl managername)"
fact gui_domain "$(succeeds /bin/launchctl print "gui/$(/usr/bin/id -u)")"
for name in WindowServer loginwindow Dock Finder; do
  fact "running_$name" "$(succeeds /usr/bin/pgrep -x "$name")"
done

say ""
say "== privacy checks, session, displays and windows (probe.swift) =="
if limit 240 /usr/bin/xcrun swiftc -o "$work/probe" "$here/probe.swift" >"$work/swiftc.txt" 2>&1; then
  limit 60 "$work/probe" 2>&1 | tee -a "$report"
  [ "${PIPESTATUS[0]}" = 0 ] || { say "probe.swift ended early"; missing=$((missing + 1)); }
else
  say "probe.swift did not build:"
  head -n 30 "$work/swiftc.txt" | tee -a "$report"
  missing=$((missing + 1))
fi

say ""
say "== screenshot =="
shot=$out/desktop.png
if limit 60 /usr/sbin/screencapture -x "$shot" >"$work/screencapture.txt" 2>&1 && [ -s "$shot" ]; then
  fact screenshot desktop.png
  fact screenshot_bytes "$(answer /usr/bin/stat -f %z "$shot")"
  fact screenshot_pixels "$(/usr/bin/sips -g pixelWidth -g pixelHeight "$shot" 2>/dev/null \
    | awk '/pixel(Width|Height):/ { printf "%s%s", sep, $2; sep = "x" }')"
else
  fact screenshot none
  say "screencapture: $(answer head -n 3 "$work/screencapture.txt")"
  missing=$((missing + 1))
fi
rm -rf "$work"

say ""
if [ "$missing" = 0 ]; then
  say "probe: complete"
else
  say "probe: $missing part(s) of the report are missing"
fi
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo '```'; cat "$report"; echo '```'; } >>"$GITHUB_STEP_SUMMARY"
fi
[ "$missing" = 0 ]
