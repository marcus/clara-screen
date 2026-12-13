"""python -B safari.py --run with exclusive use of the stopped lab (see README).
One disposable foreground VNC trial. Output contains only fixed checks and lifecycle metadata.
"""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

from guest import guest
from run import Display, find, interrupt, wait

SITE = Path(__file__).resolve().parents[4] / "evals/web-navigation/site"


def site_share(work):
    root = work / "exchange"
    folder = root / "ledger"
    folder.mkdir(parents=True)
    for name in ("index.html", "style.css", "app.js"):
        with os.fdopen(os.open(SITE / name, os.O_RDONLY | os.O_NOFOLLOW_ANY), "rb") as src:
            (folder / name).write_bytes(src.read())
    return root


def app(lines, name):
    if name == "finder":
        return find(lines, name, bottom=.06)
    return any(line["x"] < .16 and 0 < line["y"] < .05
               and (line["text"].lower() == "safari"
                    or line["text"].lower().startswith("safari file"))
               for line in lines)


def page(lines):
    return app(lines, "safari") and find(lines, "from lumen pier", top=.1)


def results(lines):
    body = [line["text"].lower() for line in lines if line["y"] > .1]
    return (page(lines) and "to saffron reach" in body and "across the sound" not in body
            and any("june 17, 2030" in text for text in body)
            and all(any(start in text and end in text for text in body)
                    for start, end in (("08:10", "09:05"), ("08:40", "09:15"))))


def navigate(view, report):
    def observe(stage, check, timeout=14):
        def guarded(lines):
            if any(word in line["text"].lower() for line in lines for word in
                   ("welcome", "continue", "get started", "sign in", "password",
                    "not now", "don't", "default browser", "start using")):
                raise PermissionError()
            report["markers"] = [label for label in (
                "finder", "my shared files", "ledger", "index", "index.html", "safari",
                "from lumen pier", "june 2030", "across the sound", "search ports",
                "saffron reach", "17", "find sailings", "to saffron reach")
                if find(lines, label)]
            return check(lines)
        return wait(view, report, stage, guarded, timeout)

    def click(line):
        width, height = view.client.screen.size
        view.client.mouseMove(round(line["x"] * width), round(line["y"] * height))
        time.sleep(.25)
        view.client.mousePress(1)

    view.open(observe("desktop", lambda ls: app(ls, "finder") and not find(ls, "ledger")
                      and find(ls, "my shared files", top=.1), 70))
    view.open(observe("share", lambda ls: app(ls, "finder") and not find(ls, "index.html")
                      and find(ls, "ledger", top=.2)))
    view.open(observe("folder", lambda ls: app(ls, "finder") and find(ls, "ledger", bottom=.2)
                      and find(ls, "index.html", top=.2)))
    observe("safari", lambda ls: app(ls, "safari"))

    def home(lines):
        return page(lines) and find(lines, "across the sound", top=.1)

    observe("home", home)
    click(observe("search", lambda ls: home(ls) and find(ls, "search ports", top=.2)))
    view.client.keyPress("a")
    click(observe("suggestion", lambda ls: page(ls) and find(ls, "across the sound", top=.1)
                  and (find(ls, "saffron reach", top=.2) or find(ls, "saffron reach sr", top=.2))))

    def selected(lines):
        return (page(lines) and find(lines, "saffron reach", top=.2)
                and any("selected" in line["text"].lower() and "sr" in line["text"].lower()
                        for line in lines))

    observe("port", selected)
    click(observe("date", lambda ls: selected(ls) and find(ls, "17", top=.4)))
    click(observe("submit", lambda ls: selected(ls) and find(ls, "across the sound", top=.1)
                  and find(ls, "find sailings", top=.5)))
    observe("sailings", results)


def main():
    report = dict(mode="foreground-vnc", claraScreen="untested", checks=[], ok=False)
    if sys.argv[1:] != ["--run"]:
        print(json.dumps({**report, "usage": "safari.py --run"}))
        return 2
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    try:
        from vncdotool import api
        try:
            with tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp).resolve()
                if ":" in str(work) or max(os.getloadavg()) > 14:
                    raise RuntimeError()
                reader = work / "read"
                subprocess.run(["swiftc", Path(__file__).with_name("read.swift"), "-o", reader],
                               timeout=120, capture_output=True, check=True)
                with guest(site_share(work), report) as client:
                    time.sleep(26)
                    navigate(Display(client, reader), report)
                    report["stage"] = "cleanup"
        finally:
            api.shutdown()
        report["ok"] = report["deleted"] and report["baseStopped"]
    except BaseException as exc:
        report["error"] = type(exc).__name__
    print(json.dumps(report))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
