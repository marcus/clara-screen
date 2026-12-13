import json
import os
from pathlib import Path
import pty
import select
import subprocess
import sys
import tempfile
import termios
import time
import unittest

from bridge import Choice, Frame, Limits, Synthetic, Unsafe, run


def solve(prompt, until):
    if prompt["choices"]:
        return dict(turn=prompt["turn"], choose=0)
    readings = prompt["evidence"].split(": ")[1].split(", ")
    return dict(turn=prompt["turn"], answer=str(sum(map(int, readings))))


def stall(*args):
    time.sleep(3)


class Trial(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.slot = Path(root.name) / "once"
        self.task = Synthetic()

    def trial(self, status, participant=solve, **options):
        receipt = run(self.slot, self.task, participant, self.task.verify, Limits(**options))
        self.assertEqual(receipt, json.loads((self.slot / "receipt.json").read_text()))
        self.assertEqual(receipt["status"], status, receipt)
        return receipt

    def test_release_before_answer_and_one_shot(self):
        calls = []
        self.task.close = lambda until: calls.append("release") is None

        def reply(prompt, until):
            calls.append(prompt["reply"])
            return solve(prompt, until)

        result = self.trial("passed", reply)
        self.assertEqual(calls, ["choose", "choose", "release", "answer"])
        self.assertEqual((result["read"], result["recover"]), (1, 1))
        with self.assertRaises(FileExistsError):
            self.trial("passed")

    def test_failed_answer_redacted(self):
        def wrong(prompt, until):
            if prompt["choices"]:
                return solve(prompt, until)
            return dict(turn=prompt["turn"], answer="private-value")
        self.assertNotIn("private-value", json.dumps(self.trial("failed", wrong)))

    def test_actor_timeout(self):
        self.assertEqual(self.trial("incomplete", stall, actor=.05)["timeout"], "actor")

    def test_actor_stop(self):
        result = self.trial("incomplete", lambda p, _: {"turn": p["turn"], "stop": True})
        self.assertEqual(result["turns"], 1)
        self.assertTrue(result["cleanup_ok"])

    def test_lost_final_reply(self):
        def late(prompt, until):
            if not prompt["choices"]:
                raise TimeoutError
            return solve(prompt, until)
        result = self.trial("incomplete", late)
        self.assertEqual(result["timeout"], "actor")
        self.assertEqual(len(result["cleanup_ms"]), 1)
        self.assertEqual(result["verify_ms"], [])

    def test_total_reserves_cleanup(self):
        result = self.trial("incomplete", stall, total=.3, operation=.1, cleanup=.1)
        self.assertTrue(result["cleanup_ok"])
        self.assertEqual(result["timeout"], "total")
        self.assertLess(result["total_ms"], 1500)

    def test_uncertain_action_no_replay(self):
        self.task.observe = lambda until: Frame("fresh", (Choice("act", "one"),))
        self.task.step = stall
        result = self.trial("invalid", operation=.05)
        self.assertEqual((result["act"], result["timeout"]), (1, "operation"))

    def test_missing_trace_overrides_timeout(self):
        self.task.close = lambda until: False
        self.trial("invalid", stall, actor=.05)

    def test_cleanup_deadline(self):
        self.task.close = stall
        result = self.trial("invalid", cleanup=.05)
        self.assertEqual(result["timeout"], "cleanup")
        self.assertEqual(result["turns"], 2)

    def test_interference(self):
        def veto(*args):
            raise Unsafe("private")
        self.task.step = veto
        self.assertTrue(self.trial("safety_abort")["cleanup_ok"])

    def test_missing_evidence(self):
        self.task.step = lambda *args: Frame("")
        self.trial("invalid")

    def test_missing_verdict(self):
        self.task.verify = lambda *_: None
        self.trial("invalid")

    def test_cleanup_veto_overrides_stop(self):
        def unsafe(until):
            raise Unsafe
        self.task.close = unsafe
        self.trial("safety_abort", lambda p, _: {"turn": p["turn"], "stop": True})

    def test_wrong_recovery(self):
        self.task.step = lambda *args: Frame("partial", (Choice("recover", "other"),), "panel")
        self.trial("invalid")

    def test_repeated_action(self):
        self.task.observe = lambda until: Frame("fresh", (Choice("act", "one"),))
        self.task.step = lambda choice, until: self.task.observe(until)
        self.assertEqual(self.trial("invalid")["act"], 1)

    def test_stale_turn(self):
        self.trial("invalid", lambda *_: {"turn": "old", "choose": 0})

    def test_closed_action(self):
        def late(prompt, until):
            return dict(turn=prompt["turn"], choose=0)
        self.trial("invalid", late)

    def command(self):
        return [sys.executable, "-B", str(Path(__file__).with_name("bridge.py")), str(self.slot)]

    def test_pipe_refused(self):
        result = subprocess.run(self.command(), input=b"", capture_output=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.slot.exists())

    def terminal(self, bad=False):
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        saved = termios.tcgetattr(slave)
        proc = subprocess.Popen(self.command(), stdin=slave, stdout=slave, stderr=slave)
        try:
            for _ in range(3):
                line = b""
                while not line.endswith(b"\n"):
                    self.assertTrue(select.select([master], [], [], 3)[0])
                    line += os.read(master, 4096)
                prompt = json.loads(line)
                reply = json.dumps(solve(prompt, 0)).encode() + b"\n"
                os.write(master, reply * (2 if bad else 1))
                if bad:
                    break
            self.assertEqual(proc.wait(3), 0)
            self.assertFalse(select.select([master], [], [], .05)[0])
            self.assertEqual(termios.tcgetattr(slave), saved)
            result = json.loads((self.slot / "receipt.json").read_text())
            self.assertEqual(result["status"], "invalid" if bad else "passed")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(3)

    def test_pty(self):
        self.terminal()

    def test_pipelining(self):
        self.terminal(True)


if __name__ == "__main__":
    unittest.main()
