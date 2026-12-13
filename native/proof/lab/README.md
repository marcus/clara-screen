# Mac workflow lab

Start with `make lab-test` at repository root. The offline controls need
Python 3.10 or later on macOS. They do not boot a VM or drive the desktop.

| Question | Entry point | Evidence |
| --- | --- | --- |
| Can a participant recover a missing observation and finish after resources are released? | [Terminal calibration](bridge/README.md) | Random readings, explicit recovery and independent answer check |
| Does an edit survive a reboot into a clean environment? | [Two disposable Macs](vm/README.md) | Finder navigation, TextEdit save, exact bytes and fresh visual readback |
| Can Clara Screen read beyond the first page? | [Preview navigation](document/NAVIGATION.md) | Background scrollbar writes, scoped printed text on each page, foreground typing and cleanup |

The VM benchmark uses foreground input on a virtual display. The Preview
benchmark exercises the signed helper on a dedicated Mac. Do not combine
these as one success rate. File extraction is an independent control for
the generated PDF and never substitutes for a missing desktop observation.

## Qualify before measuring

1. Check the exact fixture, permissions, observer, answer format and cleanup
   on a disposable example of each workload. Reserve only supported cases.
2. Run a fresh participant through the intended terminal, including a slow
   answer and a withheld observation. Measure cold start and per-turn time.
3. Pin the build, trial limits, comparison order and independent outcome
   check before scoring. Keep each journal private and use it only once.
4. Report incomplete answers, missing evidence and safety stops separately.
   Keep the cost of failed attempts. Never repeat an uncertain input to
   improve a score.
