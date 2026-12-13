"""Trusted local Mac adapter. Only the fixed synthetic navigation fixture is accepted."""

import contextlib
import hashlib
import itertools
import json
import os
import plistlib
import re
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

from navigation import PRINT, Stop, navigate, require
from pages import fixture, offline

BIN = "/Applications/Clara Screen.app/Contents/MacOS/clara-screen"
BUNDLE = "com.apple.Preview"
START = time.monotonic()


def mark(stage, **data):
    print(json.dumps(dict(stage=stage, elapsed=round(time.monotonic() - START, 4), **data)), flush=True)


def call(op, **args):
    start = time.time()
    result = subprocess.run(
        [BIN, "call"], input=json.dumps(dict(op=op, **args)).encode(),
        capture_output=True, timeout=4, check=True,
    )
    end = time.time()
    reply = json.loads(result.stdout)
    require(reply.get("ok") is True, op)
    return reply, (start, end)


def preflight(helper=None):
    def query(*args):
        return subprocess.check_output(args, timeout=3, stderr=subprocess.DEVNULL)

    require(os.stat("/dev/console").st_uid == os.getuid(), "console")
    require(b"AC Power" in query("pmset", "-g", "batt").splitlines()[0], "ac")
    require(
        b'"AppleClamshellState" = No' in query("ioreg", "-r", "-k", "AppleClamshellState", "-d", "1"), "lid"
    )
    idle = re.findall(rb'"HIDIdleTime" = ([0-9]+)', query("ioreg", "-c", "IOHIDSystem"))
    require(len(idle) == 1 and int(idle[0]) > 60e9, "activity")
    r, _ = call("hello")
    require(
        r["build_version"] == "145"
        and r["helper_version"] == "0.1.4"
        and r["update_channel"] == "sparkle"
        and r["bundle"] == "com.opentangle.clara-screen"
        and r["grants"] == {"ax": True, "screen": True}
        and r["locked"] is False
        and r["armed"] is True
        and r["capabilities"]["event_tap"] is True,
        "hello",
    )
    require(type(r["pid"]) is int and (helper is None or r["pid"] == helper), "helperChanged")
    return r["pid"]


def target_windows():
    return call("windows", owner_bundle=BUNDLE, system_chrome=False)[0]["windows"]


def absent():
    return subprocess.run(["pgrep", "-x", "Preview"], capture_output=True, timeout=2, check=False).returncode == 1


def windows(lease=None, target=None):
    # Only aggregate the lease column outside our two processes. Never log window objects.
    rows = call("windows", system_chrome=False, on_screen_only=True)[0]["windows"]
    held = [(w["window"], w["held_by"]) for w in rows if "held_by" in w]
    require(held == ([(target, lease)] if lease else []), "leaseConflict")
    return rows


def owned(rows, ready, bundle, file, sentinel):
    matches = [w for w in rows if w["pid"] == ready["target"] or w["bundle"] == bundle]
    require(len(matches) == 1, "isolation")
    w = matches[0]
    require(
        w["pid"] == ready["target"]
        and w["bundle"] == bundle
        and w["onscreen"]
        and not w["front"]
        and w["title"] in (file.name, file.stem),
        "document",
    )
    require(
        ready["pid"] == sentinel
        and any(
            x["pid"] == sentinel and x["window"] == ready["window"] and x["front"] and x["onscreen"]
            for x in rows
        ),
        "sentinel",
    )
    return w["window"]


@contextlib.contextmanager
def monitor(root, file):
    trace = root / "trace"
    with trace.open("xb") as out:
        p = subprocess.Popen(
            [root / "C03.app/Contents/MacOS/C03", root, file.name, "structured"],
            stdout=out,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
        )

    def read():
        return [json.loads(line) for line in trace.read_bytes().split(b"\n")[:-1]]

    def events(wait=None):
        end = time.monotonic() + 7
        while True:
            log = read()
            for e in log:
                if e["kind"] == "abort":
                    raise Stop(e["value"])
            require(p.poll() is None, "sentinelExit")
            if not wait or any(e["kind"] == wait for e in log):
                pulses = [e["t"] for e in log if e["kind"] == "pulse"]
                require(pulses and 0 <= time.time() - pulses[-1] < 0.35, "pulse")
                return log
            require(time.monotonic() < end, "missing_" + wait)
            time.sleep(0.025)

    try:
        ready = next(e["value"] for e in events("ready") if e["kind"] == "ready")
        yield p.pid, ready, events
    finally:
        (root / "close").touch()
        try:
            p.wait(timeout=27)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait(timeout=3)
            raise Stop("sentinelTimeout") from None
        log = read()
        cleanup = [e["value"] for e in log if e["kind"] == "cleanup"]
        mark("cleanup", checks=cleanup, aborts=[e["value"] for e in log if e["kind"] == "abort"])
        if sys.exc_info()[0] is None:
            require(p.returncode == 0 and cleanup == [{"terminated": True, "restored": True}]
                    and not any(e["kind"] == "abort" for e in log), "cleanup")


@contextlib.contextmanager
def leased(w, lease):
    try:
        r, _ = call(
            "lease_set",
            window=w,
            lease=lease,
            foreground=False,
            prompt_foreground=False,
            system_chrome=False,
            agent={"id": lease, "name": "Navigation", "colour": "#007aff"},
        )
        require(r["armed"] is True and "foreground_grant" not in r, "lease")
        yield
    finally:
        call("lease_clear", lease=lease)
        mark("cleared")



def integrity(events, spans, same_file):
    keys = [e for e in events if e["kind"] == "key"]
    pulses = [e["t"] for e in events if e["kind"] == "pulse"]
    exact = [e["value"] for e in events if e["kind"] == "exact"]
    invalid = []
    if not pulses or not spans or any(b - a > 0.35 or b < a for a, b in itertools.pairwise(pulses)):
        invalid.append("heartbeat")
    if not keys or exact != [len(keys)] or [k["value"] for k in keys] != list(range(1, len(keys) + 1)):
        invalid.append("input")
    if any(not any(a <= k["t"] <= b for k in keys) for a, b in spans):
        invalid.append("overlap")
    if any(e["kind"] == "abort" for e in events) or not same_file:
        invalid.append("interference")
    return {
        "keys": len(keys),
        "pulses": len(pulses),
        "maxGapMs": round(1000 * max((b - a for a, b in itertools.pairwise(pulses)), default=0), 2),
        "unchanged": same_file,
        "invalid": invalid,
    }


def exercise(root, pdf, helper):
    lease = "navigation-" + uuid.uuid4().hex
    file = root / (lease + ".pdf")
    file.write_bytes(pdf)
    preflight(helper)
    windows()
    require(absent() and not target_windows(), "preexisting")
    with monitor(root, file) as (pid, ready, events):
        time.sleep(.7)
        events()
        w = owned(windows(), ready, BUNDLE, file, pid)
        require(len(target_windows()) == 1, "extraWindow")
        mark("isolated", sentinel=pid, target=ready["target"], window=w)

        def guard():
            events()
            preflight(helper)
            require(owned(windows(lease, w), ready, BUNDLE, file, pid) == w, "identity")
            target = target_windows()
            require(len(target) == 1 and target[0]["window"] == w, "extraWindow")
            require(file.read_bytes() == pdf, "bytes")
            events()

        spans = []

        def measure(op, **args):
            require(len(spans) < 12, "budget")
            guard()
            if op == "ax_tree":
                args.update(fresh=True, max_depth=80, max_bytes=65536)
            reply, span = call(op, window=w, system_chrome=False, **args)
            spans.append(span)
            keys = sum(e["kind"] == "key" and span[0] <= e["t"] <= span[1] for e in events())
            mark("operation", op=op, overlap=keys, ms=round(1000 * (span[1] - span[0]), 3))
            require(keys > 0, "overlap")
            return reply

        try:
            with leased(w, lease):
                guard()
                run = root / "run"
                run.touch()
                time.sleep(.1)
                lines = navigate(w, lease, measure, time.sleep, mark)
                guard()
                run.unlink()
                checks = integrity(events("exact"), spans, file.read_bytes() == pdf)
                mark("measured", operations=len(spans), **checks)
                require(not checks["invalid"] and len(spans) == 12, "integrity")
        finally:
            same = file.read_bytes() == pdf
            mark("bytesAfterReleaseAttempt", unchanged=same)
            require(same, "finalBytes")
            windows()
    require(file.read_bytes() == pdf, "closedBytes")
    preflight(helper)
    require(not target_windows(), "lingering")
    return lines


def build(root):
    app = root / "C03.app"
    mac = app / "Contents/MacOS"
    mac.mkdir(parents=True)
    (app / "Contents/Info.plist").write_bytes(plistlib.dumps({
        "CFBundleIdentifier": "org.clara.c03.sentinel", "CFBundleExecutable": "C03",
        "CFBundleName": "C03", "CFBundlePackageType": "APPL", "CFBundleVersion": "1", "LSUIElement": True,
    }))
    subprocess.run(["swiftc", "-module-cache-path", root / "modules",
                    Path(__file__).with_name("Sentinel.swift"), "-o", mac / "C03"],
                   capture_output=True, check=True, timeout=70)
    subprocess.run(["codesign", "-s", "-", "--force", app], capture_output=True, check=True, timeout=8)


def deadline(*_):
    raise Stop("deadline")


def qualify(digest, prepare=build):
    """Only trusted callers can supply the verified sentinel preparation step."""
    pdf = fixture(PRINT)
    require(hashlib.sha256(pdf).hexdigest() == digest, "pdf")
    require(not signal.getitimer(signal.ITIMER_REAL)[0], "timerInUse")
    folder = tempfile.TemporaryDirectory(prefix="navigation-")
    root = Path(folder.name)
    started = False
    prior = {}
    try:
        for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGALRM):
            prior[sig] = signal.signal(sig, deadline)
        prepare(root)
        signal.alarm(90)
        for path in (BIN, root / "C03.app"):
            subprocess.run(["codesign", "--verify", "--strict", path],
                           capture_output=True, check=True, timeout=4)
        helper = preflight()
        mark("preflight", signed=True, build=145, sha256=digest)
        started = True
        lines = exercise(root, pdf, helper)
    finally:
        signal.alarm(0)
        for sig, handler in prior.items():
            signal.signal(sig, handler)
        folder.cleanup()
        if started:
            gone = absent()
            windows()
            mark("absence", filesRemoved=not root.exists(), previewExited=gone, listedLeases=0)
            require(not root.exists() and gone, "cleanup")
    return lines


if __name__ == "__main__":
    try:
        require(sys.argv[1:] in ([], ["--authorized-isolated-mac"]), "arguments")
        result = offline(PRINT)
        mark("offline", **result)
        if sys.argv[1:]:
            mark("complete", lines=qualify(result["sha256"]))
    except Exception as exc:  # noqa: BLE001 - redact native error details
        mark("aborted", reason=str(exc) if isinstance(exc, Stop) else type(exc).__name__)
        sys.exit(1)
