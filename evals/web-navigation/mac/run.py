"""One local control, no retries. Without the opt-in flag run only offline checks."""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import signal
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[2] / "native/proof/lab/document")]
import actor
import judge
import preview
from evidence import check_read
from navigation import Stop, require
from preview import mark

APP = Path(preview.BIN).parents[2]
SOCKET = Path.home() / "Library/Application Support/Clara Screen/screen.sock"
BUNDLE = "org.clara.skerry.view"


def run(*args, timeout=5):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT, timeout=timeout).strip()


# Pin the full codesign team line without embedding the publisher ID in source.
TEAM_DIGEST = "8c19812566a8b8e5efcbb5a1c4ad1fba743a2db780058855cc6afa741c42473f"


def signed():
    run("codesign", "--verify", "--deep", "--strict", APP)
    info = run("codesign", "-dv", "--verbose=4", APP).splitlines()
    require(any(hashlib.sha256(row.encode()).hexdigest() == TEAM_DIGEST for row in info) and "Identifier=com.opentangle.clara-screen" in info,
            "signature")
    return next(line.split("=")[1] for line in info if line.startswith("CDHash="))


def idle_helper(pid):
    require(os.path.samefile(run("ps", "-p", str(pid), "-o", "comm="), preview.BIN), "helperPath")
    lines = run("lsof", "-a", "-U", "-p", str(pid), "-Fn").splitlines()
    require(len(lines) == 3 and lines[-1] == "n" + str(SOCKET), "clients")
    windows()


def windows(lease=None, target=None):
    # Avoid off-screen enumeration, which can trigger AX reads in other apps.
    rows = preview.call("windows", system_chrome=False, on_screen_only=True)[0]["windows"]
    held = [(w["window"], w["held_by"]) for w in rows if "held_by" in w]
    require(held == ([(target, lease)] if lease else []), "leaseConflict")
    if target is None:
        require(all(w.get("bundle") != BUNDLE for w in rows), "lingering")
    return rows


def build(root):
    require(os.getloadavg()[0] < 5, "load")
    run("swiftc", "-module-cache-path", root / "modules", HERE / "Host.swift", "-o", root / "host", timeout=90)
    for name, bundle in [("C03", "org.clara.skerry.witness"), ("View", BUNDLE)]:
        app = root / (name + ".app")
        mac = app / "Contents/MacOS"
        mac.mkdir(parents=True)
        (app / "Contents/Info.plist").write_bytes(plistlib.dumps(dict(
            CFBundleIdentifier=bundle, CFBundleExecutable=name, CFBundleName=name,
            CFBundlePackageType="APPL", CFBundleVersion="1", LSUIElement=True)))
        exe = mac / name
        exe.write_bytes((root / "host").read_bytes())
        exe.chmod(0o700)
        run("codesign", "-s", "-", "--force", app)
        run("codesign", "--verify", "--strict", app)


def snapshot(folder, events):
    events()
    rows = [json.loads(line) for line in (folder / "observations").read_bytes().split(b"\n")[:-1]]
    if len(rows) < 2:
        return None
    window, *samples = rows
    require(window["kind"] == "window" and window["value"] > 0 and
            all(row["kind"] == "snapshot" for row in samples), "observer")
    require(0 <= time.time() - samples[-1]["t"] < .4, "stale")
    require(all(0 < b["t"] - a["t"] < .4 for a, b in zip(samples, samples[1:])), "gap")
    states = [json.loads(row["value"]) for row in samples]
    require(len({s["epoch"] for s in states}) == 1, "continuity")
    return window["value"], samples[-1]["t"], states[-1]


def stable(folder, events):
    first = snapshot(folder, events)
    time.sleep(.46)
    last = snapshot(folder, events)
    require(first and last and first[0] == last[0] and first[2] == last[2]
            and last[1] - first[1] >= .25, "unstable")
    return last[0], last[2], round(last[1] - first[1], 3)


def exercise(folder, card, helper, pid, ready, events, seen):
    start = time.monotonic()
    while not snapshot(folder, events):
        require(time.monotonic() - start < 5, "loadTimeout")
        time.sleep(.05)
    w, before, gap = stable(folder, events)
    require(before == judge.initial(card["start"], before["epoch"]), "initial")
    for key, value in dict(window=w, pid=ready["target"], epoch=before["epoch"]).items():
        require((key, value) not in seen, "reuse")
        seen.add((key, value))
    mark("initial", card=card["id"], stableSeconds=gap, state=before)
    lease = "skerry-" + uuid.uuid4().hex
    for name, process in [("C03", pid), ("View", ready["target"])]:
        require(os.path.samefile(run("ps", "-p", str(process), "-o", "comm="),
                                 folder / (name + ".app/Contents/MacOS") / name), "process")
    spans = []
    generation = None

    def guard(token):
        preview.preflight(helper)
        rows = windows(token, w)
        try:
            require(preview.owned(rows, ready, BUNDLE, Path("Skerry"), pid) == w, "ownership")
        except Stop:
            witness = [x for x in rows if x["pid"] == pid and x["window"] == ready["window"]]
            mark("ownershipFailure", pidMatches=ready["pid"] == pid, matches=len(witness),
                 front=any(x["front"] for x in witness), onscreen=any(x["onscreen"] for x in witness))
            raise
        info = preview.call("window_info", window=w, system_chrome=False)[0]["window"]
        require(info["pid"] == ready["target"] and info["window"] == w and info["front"] is False
                and info["onscreen"] and info.get("held_by") == token, "identity")
        require(snapshot(folder, events)[0] == w and time.monotonic() - start < 30, "deadline")

    def measure(op, **args):
        guard(lease)
        if op == "act":
            require(snapshot(folder, events)[2] == previous, "drift")
            # The CLI exits 1 for refusals. Keep measuring and observe without replay.
            a = time.time()
            result = subprocess.run([preview.BIN, "call"], capture_output=True, timeout=5,
                                    input=json.dumps(dict(op=op, window=w, system_chrome=False, **args)).encode())
            b = time.time()
            reply = json.loads(result.stdout)
            require((result.returncode, reply["ok"]) in ((0, True), (1, False)), "response")
        else:
            reply, (a, b) = preview.call(op, window=w, system_chrome=False, **args)
        spans.append((a, b))
        overlap = sum(e["kind"] == "key" and a <= e["t"] <= b for e in events())
        mark("operation", op=op, ms=round((b-a)*1000, 2), overlap=overlap)
        require(overlap, "overlap")
        guard(lease)
        return reply

    def read(**scope):
        nonlocal generation
        reply = measure("ax_tree", fresh=True, max_bytes=65536, **scope)
        if generation is None:
            generation = reply["generation"]
        require(check_read(reply, w, generation), "tree")
        return reply

    guard(None)
    outcome = "finished"
    previous = before
    with preview.leased(w, lease):
        flag = folder / "run"
        flag.touch()
        try:
            for key, request in actor.actions(card["id"], read):
                r = measure("act", lease=lease, method="ax", generation=generation, settle_ms=200, **request)
                require(not any(r.get(k) for k in ("raised", "blocked_by", "fallback", "target_already_front",
                                                   "took_focus", "focus_restored")), "foregroundOrFallback")
                if r["ok"] is False:
                    require(r.get("error") in ("unsupported", "needs_foreground", "failed"), "refusal")
                    outcome = "refused_" + key
                    break
                require(r.get("method_used") == "ax" and r.get("generation") == generation
                        and r.get("took_focus") is False and r["effect"] in ("changed", "unknown", "no_effect"), "dispatch")
                time.sleep(.4)
                current = snapshot(folder, events)[2]
                ok = judge.transition(key, previous, current)
                mark("action", step=key, effect=r["effect"], transition=ok if key not in "ct" else None)
                if not ok:
                    outcome = "veto_" + key
                    break
                previous = current
        except actor.Missing:
            outcome = "missingBinding"
        flag.unlink()
        unchanged = all((folder.parent / name).read_bytes() == content for name, content in judge.fixture().items())
        checks = preview.integrity(events("exact"), spans, unchanged)
        mark("typing", **checks)
        require(not checks["invalid"], "integrity")
        time.sleep(.35)
        _, after, end_gap = stable(folder, events)
        guard(lease)
    guard(None)
    require(snapshot(folder, events)[2] == after, "lateChange")
    verdict = judge.verify(card["id"], before, after, folder.parent)
    return dict(card=card["id"], outcome=outcome, before=before, after=after,
                stableSeconds=[gap, end_gap], operations=len(spans), **verdict)


def live(root, data):
    for name, content in data.items():
        dest = root / name
        dest.parent.mkdir(exist_ok=True)
        dest.write_bytes(content)
    signature = signed()
    require(SOCKET.is_socket(), "socket")
    helper = preview.preflight()
    idle_helper(helper)
    build(root)
    front = run(root / "host", "inspect", str(helper))
    require(signature == signed(), "signatureChanged")
    mark("system", build=145, cdhash=signature, os=run("sw_vers", "-productVersion"),
         webkit=plistlib.loads(Path("/System/Library/Frameworks/WebKit.framework/Resources/Info.plist")
                               .read_bytes())["CFBundleVersion"])
    seen = set()
    passed = True
    for card in json.loads(data["cards.json"]):
        started = time.monotonic()
        mark("start", card=card["id"])
        preview.preflight(helper)
        idle_helper(helper)
        folder = root / card["id"]
        folder.mkdir()
        for name in ("View.app", "C03.app"):
            (folder / name).symlink_to(root / name)
        (folder / "observations").touch()
        route = folder / "route"
        route.write_text(card["start"])
        with preview.monitor(folder, route) as witness:
            result = exercise(folder, card, helper, *witness, seen)
        idle_helper(helper)
        passed &= result["status"] == "pass" and result["outcome"] == "finished"
        mark("result", seconds=round(time.monotonic()-started, 3), **result)
    time.sleep(17)
    preview.preflight(helper)
    idle_helper(helper)
    require(front == run(root / "host", "inspect", str(helper)) and signed() == signature, "final")
    return passed


if __name__ == "__main__":
    try:
        require(sys.argv[1:] in ([], ["--authorized-isolated-mac"]), "arguments")
        data = judge.fixture()
        import test_control
        test_control.check()
        mark("offline", digest=judge.DIGEST, passed=True)
        if sys.argv[1:]:
            for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT, signal.SIGALRM):
                signal.signal(sig, preview.deadline)
            signal.alarm(300)
            tmp = None
            try:
                with tempfile.TemporaryDirectory(prefix="skerry-") as tmp:
                    passed = live(Path(tmp).resolve(), data)
            finally:
                signal.alarm(0)
                removed = tmp is not None and not Path(tmp).exists()
                mark("staging", filesRemoved=removed)
            require(removed, "staging")
            mark("complete", passed=passed, filesRemoved=removed)
            sys.exit(0 if passed else 1)
    except Exception as exc:
        mark("aborted", reason=str(exc) if isinstance(exc, Stop) else type(exc).__name__)
        sys.exit(2)
