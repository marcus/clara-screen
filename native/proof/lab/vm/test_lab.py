"""Offline checks. No Tart, guest, or desktop access."""
from pathlib import Path
import tempfile
import os
import sys
import guest
import unittest
from unittest.mock import Mock, patch, call

from guest import endpoint
from run import document, find, matches, wait


class TestCalibration(unittest.TestCase):
    def test_reject_foreign_and_low_ports(self):
        for address in ("example.invalid:55000", "localhost:5900", "127.0.0.1:22",
                        "localhost:49151", "localhost:65536", "localhost"):
            with self.assertRaises(ValueError):
                endpoint(("vnc://:dummy@" + address).encode())
        self.assertEqual(endpoint(b"vnc://:dummy@localhost:55000")[0], "127.0.0.1::55000")

    def test_disconnect_cleans_only_owned_clone(self):
        base = guest.BASE
        trial = base + "-trial-example"
        others = {base: "stopped", "other": "running"}
        owned = {**others, trial: "stopped"}
        proc = Mock()
        proc.poll.return_value = None
        report = {}
        with (patch.dict(sys.modules, {"vncdotool": Mock()}),
              patch.dict(os.environ, {"TART_HOME": "/fixture"}),
              patch.object(guest.uuid, "uuid4", return_value=Mock(hex="example")),
              patch.object(guest, "states", side_effect=[others, owned, owned, others]),
              patch.object(guest, "tart") as tart,
              patch.object(guest.sp, "Popen", return_value=proc) as launch,
              patch.object(guest.sp, "run") as stop,
              patch.object(guest, "display", side_effect=TimeoutError)):
            with self.assertRaises(TimeoutError):
                with guest.guest(Path("/fixture"), report):
                    self.fail("no display")
        self.assertEqual(tart.call_args_list, [call("clone", base, trial), call("delete", trial)])
        self.assertEqual(launch.call_args.args[0][:3], ["tart", "run", trial])
        self.assertEqual(stop.call_args.args[0], ["tart", "stop", trial])
        self.assertTrue(report["deleted"] and report["baseStopped"])

    def test_wrong_saved_state(self):
        with tempfile.TemporaryDirectory() as work:
            doc = Path(work).resolve() / "sample.txt"
            for text in ("draft", "garden ", "garden\n", ""):
                doc.write_text(text)
                self.assertFalse(matches(doc, "garden"))
            doc.write_text("garden")
            self.assertTrue(matches(doc, "garden"))
            link = doc.with_suffix(".link")
            link.symlink_to(doc)
            with self.assertRaises(OSError):
                matches(link, "garden")

    def test_stale_or_wrong_frontmost_app(self):
        lines = [dict(text="TextEdit", y=.02), dict(text="sample.txt", y=.13),
                 dict(text="draft", y=.22)]
        self.assertFalse(document(lines, "garden"))
        lines[2]["text"] = "garden"
        lines.append(dict(text="Garden", y=.30))  # spelling suggestion
        self.assertTrue(document(lines, "garden"))
        lines[0]["text"] = "Finder"
        self.assertFalse(document(lines, "garden"))

    def test_ambiguous_target(self):
        self.assertIsNone(find([dict(text="ledger", y=.25)] * 2, "ledger"))

    @patch("run.time.sleep")
    def test_prompt_stops_before_check(self, _):
        view = Mock()
        view.observe.return_value = [dict(text="Don't Allow")]
        check = Mock()
        with self.assertRaises(PermissionError):
            wait(view, {}, "desktop", check)
        check.assert_not_called()
