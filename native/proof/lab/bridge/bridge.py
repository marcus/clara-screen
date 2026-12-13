"""One approved trial per private journal. POSIX, dedicated main thread."""
import argparse
import json
import math
import os
from pathlib import Path
import secrets
import select
import signal
import sys
import termios
from dataclasses import dataclass
from time import monotonic
from typing import Callable, Literal, Protocol


class Unsafe(Exception):
    """Independent safety veto, including interference."""


class Invalid(Exception):
    """Missing instrumentation, bad framing or uncertain delivery."""


class Expired(BaseException):
    """Interrupt blocking I/O even through ordinary exception handlers."""


@dataclass(frozen=True)
class Limits:
    actor: float = 75
    operation: float = 10
    total: float = 260
    cleanup: float = 10

    def __post_init__(self):
        if (not all(math.isfinite(x) and 0 < x <= 86400 for x in vars(self).values())
                or self.cleanup + self.operation >= self.total):
            raise ValueError


@dataclass(frozen=True)
class Choice:
    kind: Literal["read", "recover", "act"]
    ref: str


@dataclass(frozen=True)
class Frame:
    public: str
    choices: tuple[Choice, ...] = ()  # Empty seals the live phase.
    withheld: str | None = None


class Adapter(Protocol):
    def observe(self, until: float) -> Frame: ...
    def step(self, choice: Choice, until: float) -> Frame: ...
    def close(self, until: float) -> bool: ...  # attests trace, safety and release


Actor = Callable[[dict, float], dict]
Verifier = Callable[[str, float], bool]


def require(ok):
    if not ok:
        raise Invalid


def interrupt(*_):
    raise Expired


def run(journal: Path, adapter: Adapter, actor: Actor, verify: Verifier,
        limits: Limits = Limits()) -> dict:
    """Claim before opening. Every callback receives an absolute monotonic deadline."""
    require(not signal.getitimer(signal.ITIMER_REAL)[0])
    journal.mkdir(mode=0o700)
    start = monotonic()
    end = start + limits.total
    cutoff = end - limits.cleanup
    stats = dict(read=0, recover=0, act=0, turns=0, actor_ms=[], operation_ms=[],
                 cleanup_ms=[], verify_ms=[], cleanup_ok=False)
    previous = signal.signal(signal.SIGALRM, interrupt)

    def timed(phase, fn, *args):
        begin = monotonic()
        cap = dict(actor=limits.actor, operation=limits.operation,
                   verify=limits.operation, cleanup=limits.cleanup)[phase]
        stop = end if phase in ("cleanup", "verify") else cutoff
        until = min(stop, begin + cap)
        try:
            if until <= begin:
                raise Expired
            signal.setitimer(signal.ITIMER_REAL, until - begin)
            result = fn(*args, until)
            if monotonic() >= until:
                raise Expired
            return result
        except (Expired, TimeoutError):
            stats["timeout"] = "total" if until == stop else phase
            raise Expired from None
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            stats[phase + "_ms"].append(round((monotonic() - begin) * 1000))

    closed = False

    def release():
        nonlocal closed, cutoff
        closed = True  # never replay a release with uncertain outcome
        stats["cleanup_ok"] = timed("cleanup", adapter.close) is True
        stats["live_ms"] = round((monotonic() - start) * 1000)
        require(stats["cleanup_ok"])
        cutoff = end

    def dialogue():
        frame = timed("operation", adapter.observe)
        used = set()
        selected = None
        for _ in range(32):
            require(isinstance(frame.public, str) and frame.public.strip())
            choices = frame.choices
            require(all(type(c.ref) is str and 0 < len(c.ref) <= 128 for c in choices))
            if frame.withheld is not None:
                require(selected == Choice("read", frame.withheld))
                require(choices == (Choice("recover", frame.withheld),))
            else:
                require(all(c.kind in ("read", "act") for c in choices))
            require(len(set(choices)) == len(choices) and not used.intersection(choices))
            if not choices:
                release()
            nonce = secrets.token_hex(6)
            prompt = dict(turn=nonce, evidence=frame.public,
                          choices=[vars(c).copy() for c in choices],
                          reply="choose" if choices else "answer", can_stop=True)
            stats["turns"] += 1
            try:
                reply = timed("actor", actor, prompt)
            except Expired:
                return "incomplete", "actor_timeout"
            require(type(reply) is dict and reply.get("turn") == nonce)
            if reply == dict(turn=nonce, stop=True) and reply["stop"] is True:
                return "incomplete", "stopped"
            if not choices:
                require(set(reply) == {"turn", "answer"})
                answer = reply["answer"]
                require(type(answer) is str and 0 < len(answer.encode()) <= 2048)
                passed = timed("verify", verify, answer)
                require(type(passed) is bool)
                return ("passed" if passed else "failed"), "verified"
            require(set(reply) == {"turn", "choose"} and type(reply["choose"]) is int)
            require(0 <= reply["choose"] < len(choices))
            selected = choices[reply["choose"]]
            used.add(selected)
            stats[selected.kind] += 1
            frame = timed("operation", adapter.step, selected)
        return "incomplete", "turn_limit"

    status, reason = "invalid", "session"
    try:
        try:
            status, reason = dialogue()
        except Unsafe:
            status, reason = "safety_abort", "veto"
        except (Expired, Exception, KeyboardInterrupt):
            pass
        finally:
            if not closed:
                try:
                    release()
                except Unsafe:
                    status, reason = "safety_abort", "veto"
                except (Expired, Exception, KeyboardInterrupt):
                    pass
            if not stats["cleanup_ok"] and status != "safety_abort":
                status, reason = "invalid", "cleanup"
    finally:
        signal.signal(signal.SIGALRM, previous)
    if monotonic() >= end and status in ("passed", "failed"):
        status, reason = "invalid", "total"
    stats.update(status=status, reason=reason, total_ms=round((monotonic() - start) * 1000))
    with (journal / "receipt.json").open("x") as output:
        print(json.dumps(stats), file=output)
    return stats


class Synthetic:
    """An ephemeral read with a single explicit recovery."""
    def observe(self, until):
        self.values = [secrets.randbelow(900) + 100 for _ in range(3)]
        self.complete = False
        return Frame("Give the sum of the three readings in decimal. "
                     "Choose the zero-based index to request a reading.",
                     (Choice("read", "panel"),))

    def step(self, choice, until):
        if choice == Choice("read", "panel"):
            return Frame("Reading withheld. Request recovery for the same panel.",
                         (Choice("recover", "panel"),), "panel")
        require(choice == Choice("recover", "panel"))
        self.complete = True
        return Frame("Readings: " + ", ".join(map(str, self.values)))

    def close(self, until):
        return True

    def verify(self, answer, until):
        require(self.complete)
        return answer == str(sum(self.values))


def unique(pairs):
    require(len(dict(pairs)) == len(pairs))
    return dict(pairs)


def exchange(prompt, until):
    require(not select.select([0], [], [], 0)[0])
    packet = (json.dumps(prompt, separators=(",", ":")) + "\n").encode()
    try:
        require(len(packet) <= 65536 and os.write(1, packet) == len(packet))
    except Expired:
        raise Invalid from None  # no confirmed dispatch
    data = bytearray()
    while len(data) < 4096:
        part = os.read(0, 4097 - len(data))
        require(part)
        data.extend(part)
        if b"\n" in data:
            require(len(data) <= 4096 and data.count(b"\n") == 1 and data.endswith(b"\n"))
            return json.loads(data.decode(), object_pairs_hook=unique)
    raise Invalid


def main():
    parser = argparse.ArgumentParser(description="One synthetic JSONL calibration in a dedicated PTY")
    parser.add_argument("journal", type=Path, help="new slot directory in an existing private root")
    for name, default in vars(Limits()).items():
        parser.add_argument("--" + name, type=float, default=default, help="seconds")
    args = vars(parser.parse_args())
    journal = args.pop("journal")
    limits = Limits(**args)
    task = Synthetic()
    terminal(journal, task, task.verify, limits)


def terminal(journal: Path, task: Adapter, verify: Verifier, limits: Limits):
    """Use the same terminal protocol with an operator-selected adapter."""
    require(os.isatty(0) and os.isatty(1) and os.ttyname(0) == os.ttyname(1))
    saved = termios.tcgetattr(0)
    mode = termios.tcgetattr(0)
    mode[0] &= ~(termios.IXON | termios.IXOFF)
    mode[3] &= ~(termios.ECHO | termios.ECHONL | termios.ICANON | termios.ISIG | termios.IEXTEN)
    mode[6][termios.VMIN] = 1
    mode[6][termios.VTIME] = 0
    try:
        termios.tcsetattr(0, termios.TCSANOW, mode)
        return run(journal, task, exchange, verify, limits)
    finally:
        termios.tcsetattr(0, termios.TCSAFLUSH, saved)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt):
        sys.exit("bridge unavailable")
