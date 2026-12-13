"""One synthetic, agent-directed Finder and TextEdit trial on two Tart clones."""
import argparse
from contextlib import ExitStack
import json
import logging
import os
from pathlib import Path
import secrets
import signal
import sys
import warnings

import run as vm

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
from bridge import Choice, Frame, Limits, require, terminal


class Edit:
    def __init__(self):
        self.goal = secrets.choice(("garden", "planet"))
        self.report = dict(mode="foreground-guest", claraScreen="untested", trials=[])
        self.resources = ExitStack()
        self.selected = None
        self.reopened = False

    def observe(self, until):
        self.root, self.reader = self.resources.enter_context(vm.workspace())
        self.first = self.resources.enter_context(ExitStack())
        self.view, self.doc, self.edit = self.first.enter_context(
            vm.opened(self.root, self.reader, self.report, "edit", vm.SEED))
        return Frame(f"TextEdit shows draft in sample.txt. Replace it with {self.goal}, "
                     "save it and report the word observed after reopening.",
                     (Choice("act", "replace-garden"), Choice("act", "replace-planet")))

    def step(self, choice, until):
        # The actor may spend a minute thinking. Recheck the foreground before each input.
        if self.selected is None:
            require(choice in (Choice("act", "replace-garden"), Choice("act", "replace-planet")))
            self.selected = choice.ref.removeprefix("replace-")
            vm.wait(self.view, self.edit, "verify-editor", lambda lines: vm.document(lines, vm.SEED))
            require(vm.matches(self.doc, vm.SEED))
            vm.replace(self.view, self.edit, self.selected)
            return Frame(f"TextEdit now shows {self.selected}. Save to finish.",
                         (Choice("act", "save"),))
        require(choice == Choice("act", "save") and not self.reopened)
        vm.wait(self.view, self.edit, "verify-edit", lambda lines: vm.document(lines, self.selected)
                and not vm.find(lines, vm.SEED))
        require(vm.matches(self.doc, vm.SEED))
        vm.save(self.view, self.doc, self.edit, self.selected)
        self.first.close()
        vm.persisted(self.doc, self.edit, self.selected)
        with vm.opened(self.root, self.reader, self.report, "reopen", self.selected) as (_, doc, report):
            pass
        vm.persisted(doc, report, self.selected)
        self.reopened = True
        return Frame(f"A new guest opened sample.txt in TextEdit and displayed {self.selected}. "
                     "Report the displayed word in lowercase.")

    def close(self, until):
        self.resources.close()
        return all(t.get("deleted") and t.get("baseStopped") for t in self.report["trials"])

    def verify(self, answer, until):
        require(self.reopened)
        return self.goal == self.selected == answer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", action="store_true", required=True)
    parser.add_argument("journal", type=Path)
    args = parser.parse_args()
    # Dedicated process. The PTY can merge library stderr with the protocol.
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 2)
    logs = LogCounter()
    logging.basicConfig(handlers=[logs], force=True)
    with warnings.catch_warnings(record=True) as notices:
        play(args, notices, logs)


class LogCounter(logging.Handler):
    count = 0

    def emit(self, record):
        self.count += 1


def play(args, notices, logs):
    from vncdotool import api
    signal.signal(signal.SIGTERM, vm.interrupt)
    signal.signal(signal.SIGHUP, vm.interrupt)
    adapter = Edit()
    try:
        terminal(args.journal, adapter, adapter.verify,
                 Limits(actor=75, operation=270, cleanup=120, total=900))
    finally:
        api.shutdown()
    adapter.report.update(warningCount=len(notices), logCount=logs.count)
    with (args.journal / "guest.json").open("x") as stream:
        json.dump(adapter.report, stream)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("trial unavailable")
