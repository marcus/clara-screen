"""Fixed public plans. Only fresh AX replies enter the actor."""
import re
import time

PLANS = dict(port="fso", day="d", details="t", choose="c", journey="fsodrc", arrival="")
FIELD = ("AXComboBox", "Destination")
OPTION = ("AXStaticText", "Wisp Quay WQ")
DECOY = ("AXStaticText", "Wisp North WN")
PORTS = ("AXList", "Ports")
AREA = ("AXWebArea", "Skerry Loop | Timetable")
TARGET = dict(f=FIELD, s=FIELD, o=OPTION, d=("AXButton", "June 28, 2030"),
              r=("AXButton", "Find sailings"), t=("AXButton", "Details for H7"),
              c=("AXButton", "Choose H7 at 08:40"))


class Missing(Exception):
    pass


def need(condition):
    if not condition:
        raise Missing()


def outline(reply):
    parsed = re.findall(r'^ *(e\d+) (AX\w+) "([^"]*)"(.*)$', reply["text"], re.M)
    need(len(parsed) == reply["refs"] == len(set(row[0] for row in parsed)))
    return parsed


def one(rows, target):
    if target in (OPTION, DECOY, PORTS):
        need(sum(row[2] == target[1] for row in rows) == 1)
    matches = [(ref, tail) for ref, role, label, tail in rows if (role, label) == target]
    need(len(matches) == 1 and " disabled" not in matches[0][1])
    return matches[0]


def scoped(read, ref, target):
    reply = read(ref=ref)
    e = reply.get("element", {})
    rows = outline(reply)
    need(one(rows, target)[0] == ref == e.get("ref"))
    need((e.get("role"), e.get("label")) == target and e.get("enabled") is True
         and not e.get("secure") and e.get("valueTruncated") is False)
    return e, rows


def bind(key, rows, read, field):
    target = TARGET[key]
    ref, tail = one(rows, target)
    if key in "ct":
        one(rows, ("AXStaticText", "H7 · Direct"))
        one(rows, ("AXStaticText", "08:40 → 09:15"))
    if key == "o":
        need(one(rows, FIELD)[0] == field)
        combo, _ = scoped(read, field, FIELD)
        need(combo.get("value") == "Wisp")
        parent = one(rows, PORTS)[0]
        _, children = scoped(read, parent, PORTS)
        need(one(children, OPTION)[0] == ref)
        need(one(children, DECOY)[0] == one(rows, DECOY)[0] != ref)
        need(len(children) == 3)
    e, _ = scoped(read, ref, target)
    if key in "fs":
        need(e.get("value") == "" and not re.search(' value="[^"]+', tail))
        if key == "s":
            need(ref == field and e.get("focused") is True)
    else:
        need("press" in e["actions"] and re.search(r'\bpress\b', tail))
    return ref


def actions(card, read):
    field = None
    for key in PLANS[card] or "-":
        for _ in range(3):
            rows = outline(read())
            if any(row[1:3] == AREA for row in rows):
                break
            time.sleep(.1)
        one(rows, AREA)
        if key == "-":
            need(any("Service M4" == row[2] for row in rows))
            return
        ref = bind(key, rows, read, field)
        if key == "f":
            field = ref
        verb = {"f": "focus", "s": "set_value"}.get(key, "press")
        yield key, dict(act=verb, target={"ref": ref}, **({"text": "Wisp"} if key == "s" else {}))
