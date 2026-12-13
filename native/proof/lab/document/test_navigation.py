import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import preview
from navigation import PRINT, Stop, collect, navigate


def responses():
    replies = []
    for i, line in enumerate(PRINT):
        gen = i + 1
        read = dict(window=9, generation=gen, cached=False, truncated=False, ok=True, refs=1)
        text = f'e{gen} AXStaticText "{line} "'
        item = dict(role="AXStaticText", ref=f"e{gen}", label=line+"\n", valueTruncated=False,
                    localFrame=dict(x=22, y=80, width=120, height=20))
        replies.extend([read | dict(text=text), read | dict(text=text, element=item)])
        if i < 2:
            bar = dict(ref=f"e{gen+5}", role="AXScrollBar", enabled=True, valueTruncated=False,
                       value="0.5" if i else "0.01226276049579129",
                       localFrame=dict(x=400, y=0, width=10, height=500))
            query = read | dict(text=f'e{gen+5} AXScrollBar ""')
            replies.extend([query, query | dict(element=bar),
                            dict(ok=True, method_used="ax", took_focus=False, effect="changed",
                                 generation=gen+1, acted=dict(role="scrollBar"))])
    return replies


class Navigation(unittest.TestCase):
    def drive(self, replies):
        self.measure = Mock(side_effect=replies)
        self.wait = Mock()
        return navigate(9, "lease", self.measure, self.wait, Mock())

    def test_order_binding_and_delivery(self):
        self.assertEqual(self.drive(responses()), PRINT)
        expected = []
        for i in (1, 2, 3):
            expected.extend([("ax_tree", {}), ("ax_tree", dict(ref=f"e{i}"))])
            if i < 3:
                ref = f"e{i+5}"
                expected.extend([("ax_tree", dict(role="AXScrollBar")), ("ax_tree", dict(ref=ref)),
                                 ("act", dict(act="set_value", method="ax", generation=i, lease="lease",
                                              target=dict(ref=ref), text="0.5" if i == 1 else "1"))])
        self.assertEqual([(c.args[0], c.kwargs) for c in self.measure.call_args_list], expected)
        self.assertEqual([c.args for c in self.wait.call_args_list], [(.5,), (.5,)])

    def test_stop_at_first_bad_reply(self):
        cases = [
            (0, dict(text=f'e1 AXStaticText "{PRINT[1]}"')),
            (0, dict(text=responses()[0]["text"] + "\n" + responses()[5]["text"], refs=2)),
            (2, dict(text='e6 AXScrollBar ""\ne7 AXScrollBar ""', refs=2)),
            (4, dict(ok=False)), (4, dict(took_focus=True)), (4, dict(method_used="events")),
            (4, dict(effect="unchanged")), (5, dict(generation=1)), (5, dict(cached=True)),
            (5, dict(text=responses()[0]["text"])), (5, dict(text="", refs=0)),
            (5, dict(text=responses()[5]["text"] * 2, refs=2)),
            (6, dict(element=responses()[1]["element"])), (7, dict(window=8)),
            (10, dict(truncated=True)), (11, dict(generation=4)),
        ]
        for index, edits in [(3, dict(value=x)) for x in ("-0.1", "0.5", "nan", "1", "0.51")] + [
            (8, dict(value="0.499")), (8, dict(ref="e6")), (3, dict(enabled=False)),
            (11, dict(label=PRINT[2]+"0")),
        ]:
            cases.append((index, dict(element=responses()[index]["element"] | edits)))
        for index, edits in cases:
            with self.subTest(index=index, edits=edits):
                replies = responses()
                replies[index].update(edits)
                with self.assertRaises(Stop):
                    self.drive(replies)
                self.assertEqual(self.measure.call_count, index + 1)

    def test_release_on_transport_failure(self):
        call = Mock(side_effect=[({"armed": True}, None), ({}, None)])
        with patch.object(preview, "call", call), patch.object(preview, "mark"):
            with self.assertRaises(TimeoutError), preview.leased(9, "lease"):
                self.drive([TimeoutError()])
        self.assertEqual([c.args[0] for c in call.call_args_list], ["lease_set", "lease_clear"])

    def test_overlap_and_integrity(self):
        log = [dict(kind="pulse", t=1), dict(kind="key", t=1.1, value=1),
               dict(kind="pulse", t=1.2), dict(kind="exact", value=1)]
        self.assertFalse(preview.integrity(log, [(1, 1.2)], True)["invalid"])
        self.assertEqual(preview.integrity(log, [(1, 1.2), (2, 3)], False)["invalid"],
                         ["overlap", "interference"])
        log[2]["t"] = 1.4
        log[-1]["value"] = 2
        self.assertEqual(preview.integrity(log, [(1, 1.2)], True)["invalid"], ["heartbeat", "input"])

    def test_bridge_after_release(self):
        with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1]), *sys.path]):
            from bridge import bridge

        with tempfile.TemporaryDirectory() as d:
            for answer, verdict in (("WILLOW426 BASIN759 CORAL813", "passed"),
                                    ("BASIN759 WILLOW426 CORAL813", "failed")):
                def actor(prompt, until, answer=answer):
                    self.assertEqual(prompt["reply"], "answer")
                    self.assertEqual(prompt["evidence"].splitlines()[1:], list(PRINT))
                    return dict(turn=prompt["turn"], answer=answer)
                result = collect(bridge, Path(d)/verdict, self.drive(responses()), actor)
                self.assertEqual(result["status"], verdict)
