"""Synthetic AX transport checks and deliberate failures for the frozen judge."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import actor
import judge


def tree(*entries, value=""):
    ref, (role, label) = entries[0]
    text = "".join(f'e{i} {r} "{s}" press,menu\n' for i, (r, s) in entries)
    return dict(refs=len(entries), text=text, element=dict(
        ref=f"e{ref}", role=role, label=label, value=value, focused=True, enabled=True,
        valueTruncated=False, actions=["press"]))


class Control(unittest.TestCase):
    def setUp(self):
        self.candidates = [(3, actor.PORTS), (4, actor.DECOY), (5, actor.OPTION)]
        self.full = tree((1, actor.AREA), (2, actor.FIELD), *self.candidates)
        self.scopes = dict(e2=tree((2, actor.FIELD), value="Wisp"),
                           e3=tree(*self.candidates), e5=tree(self.candidates[-1]))

    def option(self):
        return actor.bind("o", actor.outline(self.full), lambda ref: self.scopes[ref], "e2")

    def test_option(self):
        self.assertEqual(self.option(), "e5")
        duplicate = tree((1, actor.AREA), (2, actor.FIELD), *self.candidates,
                         (6, ("AXGroup", actor.OPTION[1])))
        with patch.dict(self.full, duplicate):
            self.assertRaises(actor.Missing, self.option)
        for field, value in [("enabled", False), ("actions", []), ("secure", True),
                             ("valueTruncated", True), ("ref", "e9")]:
            with patch.dict(self.scopes["e5"]["element"], {field: value}):
                self.assertRaises(actor.Missing, self.option)
        for entries in [self.candidates[::2], self.candidates + [(6, actor.OPTION)],
                        [self.candidates[0], (6, actor.DECOY), self.candidates[-1]]]:
            with patch.dict(self.scopes, e3=tree(*entries)):
                self.assertRaises(actor.Missing, self.option)
        self.scopes["e2"]["element"]["value"] = "Wis"
        self.assertRaises(actor.Missing, self.option)

    def test_plans(self):
        cards = json.loads(judge.fixture()["cards.json"])
        self.assertEqual([card["id"] for card in cards], list(actor.PLANS))
        others = [(6, actor.TARGET["d"]), (7, actor.TARGET["t"]), (8, actor.TARGET["r"]),
                  (9, actor.TARGET["c"]), (10, ("AXStaticText", "Service M4")),
                  (11, ("AXStaticText", "H7 · Direct")), (12, ("AXStaticText", "08:40 → 09:15"))]
        full = tree((1, actor.AREA), (2, actor.FIELD), *self.candidates, *others)
        self.scopes.update({f"e{i}": tree((i, target)) for i, target in others})

        def read(ref=None):
            if not ref:
                return full
            return self.scopes[ref]

        for card in cards:
            self.scopes["e2"]["element"]["value"] = ""
            refs = []
            for key, request in actor.actions(card["id"], read):
                refs.append(request["target"]["ref"])
                if key == "s":
                    self.assertEqual(request["text"], "Wisp")
                    self.scopes["e2"]["element"]["value"] = request["text"]
            self.assertEqual(refs, ["e" + i for i in dict(port="225", day="6", details="7",
                             choose="9", journey="225689", arrival="")[card["id"]]])

    @patch("actor.time.sleep")
    def test_readiness(self, sleep):
        cold = tree((1, ("AXGroup", "")))
        ambiguous = tree((1, actor.AREA), (2, actor.TARGET["d"]), (3, actor.TARGET["d"]))
        self.assertRaises(actor.Missing, next, actor.actions("day", lambda: cold))
        self.assertEqual(sleep.call_count, 3)
        self.assertRaises(actor.Missing, next, actor.actions("day", lambda: ambiguous))

    def test_covered_witness_and_conflicting_lease(self):
        from run import BUNDLE, Stop, preview, windows
        ready = dict(pid=2, window=8, target=3)
        witness = dict(pid=2, window=8, front=True, onscreen=True, bundle="witness")
        view = dict(pid=3, window=9, front=False, onscreen=True, bundle=BUNDLE, title="Skerry", held_by="mine")
        with patch.object(preview, "call", return_value=({"windows": [witness, view]}, (0, 1))) as call:
            rows = windows("mine", 9)
            call.assert_called_once_with("windows", system_chrome=False, on_screen_only=True)
            args = rows, ready, BUNDLE, Path("Skerry"), 2
            self.assertEqual(preview.owned(*args), 9)
            witness["front"] = False
            self.assertRaisesRegex(Stop, "sentinel", preview.owned, *args)
            self.assertRaisesRegex(Stop, "leaseConflict", windows, "other", 9)

    def test_verifier(self):
        before = judge.initial("", 1)
        query = dict(before, query="Wisp", closed=False)
        selected = dict(before, query="Wisp Quay", selection=["Selected · WQ"],
                        form=dict(port="WQ", date=""), events=[["route", ""], ["port", "WQ"]])
        self.assertTrue(judge.transition("s", before, query))
        self.assertTrue(judge.transition("o", query, selected))
        self.assertFalse(judge.transition("o", query, query))
        for state, status in [(selected, "pass"), (query, "fail"),
                              (dict(selected, form=before["form"]), "fail"),
                              (dict(selected, events=selected["events"] + [["port", "WQ"]]), "fail")]:
            self.assertEqual(judge.verify("port", before, state)["status"], status)
        self.assertRaises(KeyError, judge.verify, "port", before, dict(selected, epoch=2))


def check():
    result = unittest.TestResult()
    unittest.defaultTestLoader.loadTestsFromTestCase(Control).run(result)
    if not result.wasSuccessful():
        raise AssertionError()


if __name__ == "__main__":
    unittest.main()
