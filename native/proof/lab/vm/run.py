"""Run one foreground-only differential calibration. No host desktop input."""
from contextlib import contextmanager
import io
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tempfile
import time

from guest import guest

SEED = "draft"
TARGET = "garden"


def matches(doc, expected):
    # Never follow guest-created links or consume arbitrary content.
    flags = os.O_RDONLY | os.O_NOFOLLOW_ANY | os.O_NONBLOCK
    with os.fdopen(os.open(doc, flags), "rb") as stream:
        return (stat.S_ISREG(os.fstat(stream.fileno()).st_mode)
                and stream.read(len(expected) + 1) == expected.encode())


class Display:
    def __init__(self, client, reader):
        self.client = client
        self.reader = reader

    def observe(self):
        frame = io.BytesIO()
        self.client.captureScreen(frame, format="PNG")
        result = subprocess.run([self.reader], input=frame.getvalue(), timeout=10,
                                capture_output=True, check=True)
        return json.loads(result.stdout)

    def open(self, line):
        width, height = self.client.screen.size
        self.client.mouseMove(round(line["x"] * width), round(line["y"] * height) - 10)
        time.sleep(.3)
        self.client.mousePress(1)
        self.client.mousePress(1)

    def replace(self, value):
        # This virtual keyboard maps Alt to Command.
        self.client.keyPress("alt-a")
        time.sleep(.5)
        for char in value:
            self.client.keyPress(char)
            time.sleep(.12)

    def save(self):
        self.client.keyPress("alt-s")


def find(lines, label, top=0, bottom=1):
    hits = [line for line in lines if top < line["y"] < bottom
            and line["text"].lower() == label]
    return hits[0] if len(hits) == 1 else None


def document(lines, value):
    return (find(lines, "textedit", bottom=.06)
            and any(line["text"].lower().startswith("sample.txt") for line in lines)
            and any(line["text"] == value and line["y"] > .08 for line in lines))


def wait(view, report, stage, check, timeout=12):
    report["stage"] = stage
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        time.sleep(1)
        lines = view.observe()
        if any(term in line["text"].lower() for line in lines for term in
               ("allow", "permission", "cancel", "would like", "access", "privacy")):
            raise PermissionError()
        result = check(lines)
        if result:
            report["checks"].append(stage)
            return result
    raise TimeoutError()


def navigate(view, report, expected):
    mount = wait(view, report, "desktop", lambda lines:
                 find(lines, "finder", bottom=.06) and not find(lines, "ledger")
                 and find(lines, "my shared files", top=.1), 70)
    report["apps"]["Finder"] = "observed"
    view.open(mount)
    folder = wait(view, report, "share", lambda lines:
                  not find(lines, "sample.txt") and find(lines, "ledger", top=.2))
    view.open(folder)
    file = wait(view, report, "folder", lambda lines:
                find(lines, "ledger", bottom=.2) and find(lines, "sample.txt", top=.2))
    view.open(file)
    wait(view, report, "read", lambda lines: document(lines, expected))
    report["apps"]["TextEdit"] = "observed"


@contextmanager
def opened(root, reader, output, phase, expected):
    """Expose only a verified synthetic document on a single disposable guest."""
    report = dict(phase=phase, checks=[],
                  apps={"Finder": "unknown", "TextEdit": "unknown"})
    output["trials"].append(report)
    doc = root / "ledger" / "sample.txt"
    start = time.monotonic()
    try:
        with guest(root, report) as client:
            view = Display(client, reader)
            # The virtual display can accept connections before frames are available.
            time.sleep(26)
            navigate(view, report, expected)
            report["stage"] = "before"
            if not matches(doc, expected):
                raise ValueError()
            report["checks"].append("before")
            yield view, doc, report
            report["stage"] = "cleanup"
        if not report["deleted"] or not report["baseStopped"]:
            raise RuntimeError()
        report["stage"] = "done"
    finally:
        report["seconds"] = round(time.monotonic() - start, 2)


def replace(view, report, target):
    report["stage"] = "replace"
    view.replace(target)
    wait(view, report, "edited", lambda lines: document(lines, target) and not find(lines, SEED))


def save(view, doc, report, target):
    report["stage"] = "save"
    view.save()
    for _ in range(20):
        time.sleep(.25)
        if matches(doc, target):
            report["checks"].append("save")
            return
    raise TimeoutError()


def persisted(doc, report, target):
    if not matches(doc, target):
        raise ValueError()
    report["checks"].append("persisted")


def trial(root, reader, output, editing):
    phase, expected = ("edit", SEED) if editing else ("reopen", TARGET)
    with opened(root, reader, output, phase, expected) as (view, doc, report):
        if editing:
            replace(view, report, TARGET)
            save(view, doc, report, TARGET)
    persisted(doc, report, TARGET)


@contextmanager
def workspace():
    with tempfile.TemporaryDirectory() as work:
        reader = Path(work) / "read"
        subprocess.run(["swiftc", Path(__file__).with_name("read.swift"), "-o", reader],
                       timeout=120, capture_output=True, check=True)
        root = (Path(work) / "exchange").resolve()
        if ":" in str(root):
            raise ValueError()
        (root / "ledger").mkdir(parents=True)
        (root / "ledger" / "sample.txt").write_text(SEED)
        yield root, reader


def interrupt(*_):
    raise InterruptedError()


def main():
    output = dict(mode="foreground-calibration", claraScreen="untested", trials=[], ok=False)
    if sys.argv[1:] != ["--run"]:
        print(json.dumps({**output, "usage": "run.py --run"}))
        return 2
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    try:
        from vncdotool import api
        try:
            with workspace() as (root, reader):
                trial(root, reader, output, True)
                trial(root, reader, output, False)
        finally:
            api.shutdown()
        output["ok"] = True
    except BaseException as error:
        output["error"] = type(error).__name__
    print(json.dumps(output))
    return 0 if output["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
