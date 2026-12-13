"""Synthetic frames only. No Tart or desktop access."""
import tempfile
from pathlib import Path
import unittest
from unittest.mock import Mock, call, patch

import safari


def frame(*labels):
    return [dict(text=label, x=.07, y=.02 if i == 0 else .55)
            for i, label in enumerate(labels)]


class TestSafari(unittest.TestCase):
    def test_share(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = safari.site_share(Path(tmp).resolve())
            files = {p.name: p.read_bytes() for p in root.rglob("*") if p.is_file()}
            self.assertEqual(files, {name: (safari.SITE / name).read_bytes()
                                     for name in ("index.html", "app.js", "style.css")})

    def test_results(self):
        body = ["From Lumen Pier", "To Saffron Reach",
                "June 17, 2030 · Lumen Pier", "08:10 → 09:05", "08:40 → 09:15"]
        self.assertTrue(safari.results(frame("Safari", *body)))
        self.assertFalse(safari.results(frame("Chrome", "Safari", *body)))
        self.assertFalse(safari.results(frame("Safari", "Skerry Loop | Timetable")))
        self.assertFalse(safari.results(frame("Safari", *body, "Across the sound")))
        for i in range(len(body)):
            self.assertFalse(safari.results(frame("Safari", *body[:i], *body[i+1:])))

    def test_single_sailing_is_not_a_list(self):
        self.assertFalse(safari.results(frame(
            "Safari", "From Lumen Pier", "To Saffron Reach", "June 17, 2030 · Lumen Pier",
            "Service H7", "08:40 to 09:15 · Direct", "All sailings")))

    @patch("run.time.sleep")
    def test_stop_at_prompt(self, sleep):
        for prompt in ("Welcome to Safari", "Allow access", "Password"):
            view = Mock()
            view.observe.return_value = frame("Finder", "My Shared Files", prompt)
            with self.assertRaises(PermissionError):
                safari.navigate(view, dict(checks=[]))
            view.open.assert_not_called()
            self.assertFalse(view.client.mock_calls)

    @patch("run.time.sleep")
    def test_navigation(self, sleep):
        view = Mock()
        view.client.screen.size = (1280, 900)
        folder = frame("Finder", "ledger", "index.html")
        folder[1]["y"] = .14
        page = ["Safari", "From Lumen Pier", "June 2030"]
        home = [*page, "Across the sound"]
        search = frame(*home, "Search ports")
        search[-1].update(x=.25, y=.35)
        view.observe.side_effect = [
            frame("Finder", "My Shared Files"), frame("Finder", "ledger"), folder,
            frame("Safari"), frame(*home), search, frame(*home, "Saffron Reach"),
            frame(*home, "Saffron Reach", "Selected · SR"),
            frame(*home, "Saffron Reach", "Selected · SR", "17"),
            frame(*home, "Saffron Reach", "Selected · SR", "Find sailings"),
            frame(*page, "To Saffron Reach", "June 17, 2030", "08:10 → 09:05", "08:40 → 09:15")]
        report = dict(checks=[])
        safari.navigate(view, report)
        self.assertEqual(report["checks"][-1], "sailings")
        self.assertEqual(view.open.call_count, 3)
        self.assertEqual(view.client.mousePress.call_count, 4)
        self.assertEqual(view.client.mouseMove.call_args_list,
                         [call(320, 315), call(90, 495), call(90, 495), call(90, 495)])
        view.client.keyPress.assert_called_once_with("a")
