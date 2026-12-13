"""Operator only. Check the exact starting render, veto unexpected transitions,
and leave scoring to the unchanged verifier."""
import hashlib
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILES = "site/app.js site/index.html site/style.css observe.js cards.json verify.mjs expected.json".split()
DIGEST = "16e98645000b83ab9fb55c83c483c5c4c74932fc78cd2338999a2a78b0d14833"
LIST = "#/WQ/2030-06-28"
HOME = "Across the sound Search for Wisp or Saffron to see daily sailings."
SAILINGS = ("To Wisp Quay June 28, 2030 · Lumen Pier 08:10 → 09:05 M2 · Via Mossbell Details Choose › "
            "08:40 → 09:15 H7 · Direct Details Choose › 10:10 → 11:05 M4 · Via Mossbell Details Choose ›")
LATE = "To Saffron Reach June 29, 2030 · Lumen Pier Service M4 10:10 to 11:05 · Via Mossbell All sailings"


def digest(data):
    return hashlib.sha256(b"".join(hashlib.sha256(data[name]).digest() for name in FILES)).hexdigest()


def fixture():
    data = {name: (ROOT / name).read_bytes() for name in FILES}
    if digest(data) != DIGEST:
        raise ValueError()
    return data


def initial(route, epoch):
    query, port, date, panel = {
        "": ("", "", "", HOME), LIST: ("Wisp Quay", "WQ", "2030-06-28", SAILINGS),
        "#/SR/2030-06-29/M4": ("Saffron Reach", "SR", "2030-06-29", LATE),
    }[route]
    return dict(epoch=epoch, title="Skerry Loop | Timetable", hash=route, query=query,
                closed=True, form=dict(port=port, date=date), selection=["Selected · " + port if port else ""],
                days=[date[-2:]] if date else [], panel=[panel], expanded=[], error="", events=[["route", route]])


def transition(key, previous, current):
    if key == "f":
        return current == previous
    if key == "s":
        return current == dict(previous, query="Wisp", closed=False)
    if key == "o":
        want = dict(previous, query="Wisp Quay", closed=True, selection=["Selected · WQ"],
                    form=dict(previous["form"], port="WQ"), events=previous["events"] + [["port", "WQ"]])
    elif key == "d":
        want = dict(previous, days=["28"], form=dict(previous["form"], date="2030-06-28"),
                    events=previous["events"] + [["date", "2030-06-28"]])
    elif key == "r":
        want = dict(initial(LIST, previous["epoch"]),
                    events=previous["events"] + [["search", previous["form"]], ["route", LIST]])
    else:
        return key in "ct"  # Terminal actions are checked by verify.mjs.
    return current == want


def verify(card, before, after, root=ROOT):
    result = subprocess.run(["node", root / "verify.mjs", card], capture_output=True, timeout=5,
                            input=json.dumps(dict(before=before, after=after)).encode())
    verdict = json.loads(result.stdout)
    if result.returncode != {"pass": 0, "fail": 1}[verdict["status"]]:
        raise ValueError()
    return verdict
