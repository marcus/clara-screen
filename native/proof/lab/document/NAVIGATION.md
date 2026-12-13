# Forward navigation in Preview

This development benchmark has its own initial condition. [The strict zero
probe](README.md) retains its original verdict. Neither is a reserve case.

From this directory, Python 3.10+ runs the pure tests and offline JSON check.
The second command needs Poppler's `pdftotext`.

```sh
python3 -B -m unittest -v
python3 -B preview.py
```

Only on an authorized isolated Mac laptop with an unused, unlocked console,
AC power, open lid, over 60 seconds idle, no Preview process, no other leases,
Swift tools and signed Clara Screen 0.1.4 build 145 already armed with both
grants, the operator may run once in a dedicated process.

```sh
python3 -B preview.py --authorized-isolated-mac
```

This temporarily takes the foreground for a local typing sentinel and opens
a fresh background Preview instance on a unique generated file. No supplied
file, global keys, pointer input, clipboard, screenshots, preferences or grant
changes. The helper lists windows for isolation. Keep the JSONL log private.
Stop on interference, missing evidence, nonzero exit or missing final
`complete`. Inspect cleanup on any failure. Never retry uncertain delivery.

## Protocol

Poppler checks three ordered printed lines on US Letter pages before setup.
The first fresh outline must contain just the first marker, once. Rebind the
exact static text by ref and verify its label or value, trimming surrounding
whitespace. Query and scope a single enabled vertical document scrollbar next
to the text. Require a decimal in [0, 0.5) before writing 0.5, then exactly
0.5 before writing 1. Both writes require explicit AX, the background lease,
current generation, changed effect and no focus transfer. After each 500 ms
settle discard prior bindings and repeat the independent line check for the
next page. Only the current marker may appear. Generation can advance across
writes. File extraction and delivery receipts cannot earn printed-line credit.

The trusted adapter rechecks the helper PID, console, power, idle, file,
window and lease before each measured call. All 12 reads and writes require
overlapping local foreground typing, an exact sequence and heartbeat gaps at
most 350 ms. Setup, guard and release calls are outside that measurement.
The sentinel expires at 24 s, the supervisor at 90 s after preparation, each
helper call at 4 s. Require lease release, byte equality, tracked target and
sentinel exit, restored foreground and temporary file removal. This measures
one layout with default settings. It grants no general access to PDF files
and does not establish a page mapping for other zoom levels.

## Trusted API

`navigation.navigate` drives injected calls. Only `preview.qualify` owns
release and can return verified lines to a trusted operator. In a dedicated
process with this directory and its parent on the Python path, use the
[bridge](../bridge/README.md) after successful release as follows.

```python
from bridge import bridge
from navigation import PRINT, collect
from pages import offline
from preview import qualify

# Authorized isolated Mac only. Keep operator stdout separate from the actor.
lines = qualify(offline(PRINT)["sha256"])
receipt = collect(bridge, new_slot, lines, actor)
```

The actor sees only the three fixture lines and an answer instruction.
Use a fresh slot and a dedicated actor transport. Answer verification checks
the ordered final words. The operator controls provenance. A tuple alone
cannot attest release. Bridge timing covers answer collection separately.
