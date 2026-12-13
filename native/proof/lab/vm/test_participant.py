"""Offline state transitions, including a wrong edit followed by an accurate answer."""
from contextlib import contextmanager
from pathlib import Path
import tempfile
import subprocess
import sys
import unittest
from unittest.mock import patch

from participant import Edit, vm
from bridge import run


class Workflow(unittest.TestCase):
    def exercise(self, word, *, stale=False, abort=False):
        class View:
            def observe(self):
                return [dict(text="Finder" if stale else "TextEdit", y=.01),
                        dict(text="sample.txt", y=.1), dict(text=self.text, y=.2)]
            def replace(self, value):
                self.text = value
            def save(self):
                self.doc.write_text(self.text)

        @contextmanager
        def fake(root, reader, report, phase, expected):
            t = dict(checks=[], phase=phase)
            report["trials"].append(t)
            view = View()
            view.doc = root / "sample.txt"
            view.text = view.doc.read_text()
            self.assertEqual(view.text, expected)
            try:
                yield view, view.doc, t
            finally:
                t.update(deleted=True, baseStopped=True)

        def wait(view, report, stage, check):
            if not check(view.observe()):
                raise ValueError()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "sample.txt").write_text("draft")
            task = Edit()
            task.goal = "garden"
            def reply(prompt, until):
                if abort:
                    return dict(turn=prompt["turn"], stop=True)
                if prompt["reply"] == "answer":
                    self.assertTrue(task.reopened)
                    return dict(turn=prompt["turn"], answer=word)
                return dict(turn=prompt["turn"], choose=next(
                    i for i, c in enumerate(prompt["choices"]) if c["ref"] in ("replace-" + word, "save")))
            with patch.object(vm, "workspace", return_value=tempfile_context(root)), \
                 patch.object(vm, "opened", fake), patch.object(vm, "wait", wait):
                result = run(root / "slot", task, reply, task.verify)
            self.assertTrue(result["cleanup_ok"])
            return result

    def test_library_errors_never_reach_participant(self):
        code = """
import participant, logging, warnings, os
def disconnect(args, notices, logs):
    logging.getLogger('twisted').error('Unhandled error in Deferred')
    os.write(2, b'private native error')
    warnings.warn("library warning")
    assert logs.count == 1 and len(notices) == 1
    print('{"ok":true}')
participant.play = disconnect
participant.main()
"""
        proc = subprocess.run([sys.executable, "-B", "-c", code, "--run", "test"],
                              cwd=Path(__file__).parent, capture_output=True, timeout=5)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stderr, b"")
        self.assertEqual(proc.stdout.strip(), b'{"ok":true}')

    def test_persist_and_reopen(self):
        self.assertEqual(self.exercise("garden")["status"], "passed")

    def test_wrong_word_even_if_reported_accurately(self):
        self.assertEqual(self.exercise("planet")["status"], "failed")

    def test_stale_editor(self):
        self.assertEqual(self.exercise("garden", stale=True)["status"], "invalid")

    def test_abstain(self):
        self.assertEqual(self.exercise("garden", abort=True)["status"], "incomplete")


@contextmanager
def tempfile_context(root):
    yield root, None
