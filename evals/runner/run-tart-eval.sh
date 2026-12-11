#!/usr/bin/env bash
# clara-screen against Vercel's agent-desktop on the same Mac tasks, in a macOS guest VM, so nothing appears on
# the host display. Same pattern as native/proof/vm/run: clone the SIP-off golden tart image, boot it headless,
# install and grant the tools without a human, run, collect, delete the clone.
#
#   evals/runner/run-tart-eval.sh [out-dir]      clone, boot, set up, run both drivers, write report.html, tear down
#   KEEP=1 evals/runner/run-tart-eval.sh         leave the clone running afterwards (prints how to reach it)
#
#   EVAL_STRATEGIES="auto ax event"     clara-screen strategies to run, one result file each (default: auto)
#   EVAL_SKIP_AGENT_DESKTOP=1           clara-screen only
#   AGENT_DESKTOP_VERSION=1.4.1         npm version of agent-desktop to put in the guest (default: latest)
#   EVAL_EXTRA_RUNS="a.json b.json"     more result files for the report (a cdp-dom or dexter-cdp run, a Codex sheet)
#
# The guest image has no developer tools and no Node, so the runner stays on this Mac and drives the guest's tools
# over ssh, one command per step, as proof.py does. Result JSON is therefore written here directly; what is pulled
# back from the guest is its evidence: the helper log, the test app's event log and the eval scratch folder listing.
#
# Needs tart and the golden image (native/proof/README.md says how it is made), Node 26, and npm for agent-desktop.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
vmdir="$repo/native/proof/vm"
export TART_HOME="${TART_HOME:-$HOME/.tart}"
golden="${CLARA_SCREEN_VM_GOLDEN:-golden}"
scratch="${CLARA_SCREEN_EVAL_SCRATCH:-$HOME/Library/Caches/clara-screen/eval-vm}"
out="${1:-$HOME/Library/Caches/clara-screen/proofs/$(date +%F)-eval-vm}"
vm="eval-$(date +%H%M%S)"
mkdir -p "$out" "$scratch"

tart list -q | grep -Fx -- "$golden" >/dev/null || { echo "eval-vm: no golden image \"$golden\" under $TART_HOME (see $repo/native/proof/README.md)" >&2; exit 1; }
runlog=""
tpid=""
ip=""
ssh_() { SSH_ASKPASS="$vmdir/askpass.sh" SSH_ASKPASS_REQUIRE=force ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  -o LogLevel=ERROR -o ConnectTimeout=5 "admin@$ip" "$@"; }
collect() {   # the guest's evidence, on any exit, before the clone is deleted
  [ -n "$ip" ] || return 0
  ssh_ 'cat "$HOME/Library/Application Support/Clara Screen/helper.log"' > "$out/helper.log" 2>/dev/null || true
  ssh_ 'cat "$HOME/clara-eval/testapp.jsonl"' > "$out/testapp.jsonl" 2>/dev/null || true
  ssh_ 'ls -laR "$HOME/clara-eval"' > "$out/guest-clara-eval.txt" 2>/dev/null || true
}
cleanup() {
  [ -z "${runlog:-}" ] || rm -f "$runlog"
  collect
  if [ "${KEEP:-0}" = 1 ]; then echo "eval-vm: left $vm running (tart pid ${tpid:-none}); TART_HOME=$TART_HOME tart stop $vm && tart delete $vm"; return; fi
  tart stop "$vm" >/dev/null 2>&1 || { [ -n "$tpid" ] && kill "$tpid" 2>/dev/null; } || true
  [ -n "$tpid" ] && wait "$tpid" 2>/dev/null || true
  tart delete "$vm" >/dev/null 2>&1 || true
}
trap cleanup EXIT   # before the clone, so an interrupt never leaves one behind
tart clone "$golden" "$vm"
runlog=$(mktemp "$scratch/tart-run.XXXXXX")
tart run --no-graphics "$vm" > "$runlog" 2>&1 &
tpid=$!

for _ in $(seq 1 60); do ip=$(tart ip "$vm" 2>/dev/null || true); [ -n "$ip" ] && break; sleep 2; done
[ -n "$ip" ] || { echo "eval-vm: no IP" >&2; exit 1; }
for _ in $(seq 1 40); do ssh_ true 2>/dev/null && break; sleep 3; done
# Wait for the console login: the helper's LaunchAgent and every app under test need the GUI session.
for _ in $(seq 1 40); do ssh_ 'who | grep -q console' && break; sleep 3; done

# --- clara-screen: the helper and the test app, granted and running under the LaunchAgent -----------------------
"$repo/native/install" --bundles "$scratch/bundles" >&2
CLARA_SCREEN_BUNDLE_ID=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$scratch/bundles/Clara Screen.app/Contents/Info.plist")
export CLARA_SCREEN_BUNDLE_ID
tar -C "$scratch/bundles" -cf - "Clara Screen.app" "Clara Screen Test.app" | ssh_ 'mkdir -p ~/Applications && tar -C ~/Applications -xf -'
ssh_ 'mkdir -p ~/proof' && tar -C "$vmdir" -cf - grant.sh seed-approval.sh | ssh_ 'tar -C ~/proof -xf -'
ssh_ 'sh ~/proof/grant.sh ~/Applications/"Clara Screen.app" && sh ~/proof/seed-approval.sh ~/Applications/"Clara Screen.app" && kill $(pgrep -x replayd) 2>/dev/null; true'
ssh_ 'sh -s' <<'GUEST'
set -e
app="$HOME/Applications/Clara Screen.app"
label=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$app/Contents/Info.plist")
support="$HOME/Library/Application Support/Clara Screen"
mkdir -p -m 700 "$support" "$HOME/Library/LaunchAgents"
cat > "$HOME/Library/LaunchAgents/$label.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>Program</key><string>$app/Contents/MacOS/clara-screen</string>
  <key>ProgramArguments</key><array><string>$app/Contents/MacOS/clara-screen</string><string>serve</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardOutPath</key><string>$support/helper.log</string>
  <key>StandardErrorPath</key><string>$support/helper.log</string>
</dict></plist>
PL
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$label.plist"
for i in $(seq 1 40); do "$app/Contents/MacOS/clara-screen" call '{"op":"hello"}' >/dev/null 2>&1 && break; sleep 0.25; done
"$app/Contents/MacOS/clara-screen" doctor || true
GUEST

# --- agent-desktop: the native binary from the npm package, beside its helper, with Accessibility ----------------
agent_bin=""
if [ "${EVAL_SKIP_AGENT_DESKTOP:-0}" != 1 ]; then
  pkg="$scratch/agent-desktop"
  rm -rf "$pkg" && mkdir -p "$pkg"
  (cd "$pkg" && npm pack --silent "agent-desktop@${AGENT_DESKTOP_VERSION:-latest}" >/dev/null && tar -xzf agent-desktop-*.tgz)
  bin="$pkg/package/bin"
  for f in agent-desktop-darwin-arm64 agent-desktop-macos-helper-darwin-arm64; do   # each .sha256 holds the bare digest
    [ "$(shasum -a 256 "$bin/$f" | cut -d' ' -f1)" = "$(tr -d '[:space:]' < "$bin/$f.sha256")" ] || { echo "eval-vm: $f checksum mismatch" >&2; exit 1; }
  done
  tar -C "$bin" -cf - agent-desktop-darwin-arm64 agent-desktop-macos-helper-darwin-arm64 | ssh_ 'mkdir -p -m 700 ~/.local/bin && tar -C ~/.local/bin -xf -'
  # Accessibility is checked against the binary and against whatever launched it, which over ssh is sshd's wrapper.
  # Both get a path-keyed row; if the grant does not take, the driver's own status check reports it and its tasks
  # are skipped, not failed.
  ssh_ 'sh -s' <<'GUEST' || true
set -e
cd "$HOME/.local/bin"
mv -f agent-desktop-darwin-arm64 agent-desktop
cp -f agent-desktop-macos-helper-darwin-arm64 agent-desktop-macos-helper
chmod 700 agent-desktop agent-desktop-macos-helper agent-desktop-macos-helper-darwin-arm64
DB="/Library/Application Support/com.apple.TCC/TCC.db"
for C in "$HOME/.local/bin/agent-desktop" /usr/libexec/sshd-keygen-wrapper; do
  sudo sqlite3 "$DB" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,flags) VALUES ('kTCCServiceAccessibility','$C',1,2,4,1,0);"
done
"$HOME/.local/bin/agent-desktop" status > "$HOME/agent-desktop-status.json" 2>&1 || true
GUEST
  ssh_ 'cat ~/agent-desktop-status.json' > "$out/agent-desktop-status.json" 2>/dev/null || true
  agent_bin="/Users/admin/.local/bin/agent-desktop"
fi

# --- run ------------------------------------------------------------------------------------------------------------
runs=()
run_driver() {   # run_driver <result file> <run.ts arguments...>
  local file="$out/$1"; shift
  node "$here/run.ts" --ssh "admin@$ip" --askpass "$vmdir/askpass.sh" --target "tart guest ($golden)" --out "$file" "$@" || true
  # An if, not `&&`: under set -e a driver that wrote nothing must not end the script.
  if [ -s "$file" ]; then runs+=("$file"); fi
}
for strategy in ${EVAL_STRATEGIES:-auto}; do
  run_driver "clara-screen-$strategy.json" --driver clara-screen --strategy "$strategy"
done
if [ -n "$agent_bin" ]; then run_driver "agent-desktop.json" --driver agent-desktop --agent-desktop-bin "$agent_bin"; fi
# shellcheck disable=SC2206
extra=(${EVAL_EXTRA_RUNS:-})
[ "${#runs[@]}" -gt 0 ] || { echo "eval-vm: no driver produced a result file" >&2; exit 1; }
node "$here/run.ts" --compare "${runs[@]}" ${extra[@]+"${extra[@]}"} --out "$out/report.html" --title "Mac desktop eval: clara-screen and agent-desktop in a Tart guest"
echo "eval-vm: results and report in $out"
