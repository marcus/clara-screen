# Participant bridge

This is local calibration infrastructure. The CLI has one synthetic adapter.
It generates fresh inputs in memory and forces one recovery. It grants no
desktop access. Run with POSIX Python 3.10+ (standard library only).

## Operator

From this directory run `python3 -B -m unittest -v`. For an approved trial,
allocate one new slot name under an existing private directory. Launch once
in a fresh dedicated PTY with both streams attached to the same terminal.

```sh
python3 -B bridge.py "$slot" --actor 75 --operation 10 --cleanup 10 --total 260
```

Give the fresh participant only the paragraph below and the stream. If
they launch it themselves, supply the exact command with a fixed slot and
require an obedient participant. A shared account provides no isolation.
Keep the PTY open, poll promptly and wait for exit. Measure cold launch and
harness delivery separately. Use a supervisor bound longer than the total.
Never rerun a claimed slot. An exclusive directory claims it before setup.
Treat missing or malformed receipts, unexpected exits or unresolved cleanup
as invalid and stop for operator review. Preserve the directory even on failure.
Use separate approved slots for separate calibrations.

### Participant instructions

Read one JSON line at a time. Follow the task in `evidence`. Echo the current
`turn` string in every reply. When `reply` is `choose`, send
`{"turn":"<turn>","choose":0}` with the zero-based index of your choice.
Recovery requires a new explicit choice. When `reply` is `answer`, send
`{"turn":"<turn>","answer":"<your answer>"}` (up to 2048 UTF-8 bytes).
You may send `{"turn":"<turn>","stop":true}` instead on any turn.
Send exactly one UTF-8 JSON object plus LF (4096 bytes total) per prompt.
Do not pre-send, repeat or inspect other resources. Wait for exit.

## Private result

Only the operator reads `$slot/receipt.json`. Normal exit reveals no grade.
The receipt counts attempts and records monotonic milliseconds per phase.
`live_ms` includes decisions through confirmed release. `total_ms` includes
final deliberation and verification, excluding journal I/O and process startup.
Actor timing includes dispatch and delivery. The total caps all phases and
reserves cleanup while live. Each observation, step and offline verification
has the operation limit. The session also caps replies at 32.

- `passed` and `failed` require an independent Boolean verdict.
- `incomplete` covers actor deadline, voluntary stop and turn exhaustion
  with confirmed safety evidence. `timeout` identifies the binding clock.
- `invalid` covers protocol, physical or verifier failure, uncertain delivery,
  missing evidence and unconfirmed cleanup.
- `safety_abort` takes precedence on a safety veto. Check `cleanup_ok` too.

## Library contract

Call `run(slot_path, adapter, actor, verify, Limits(...))` once in a dedicated
process on its main thread. See the typed interfaces in `bridge.py`. Inject
trusted implementations directly. There is no executable or plugin selector.

- Construct inertly. Open in `observe`. Return only approved public evidence
  and a finite menu of typed choices. The actor receives a detached dictionary
  and returns a dictionary as above. Only the selected adapter-owned choice
  reaches `step`. A withheld read may offer only recovery of that same ref.
  Each kind/ref pair is single-use. Never alias an action or retry ambiguous
  delivery. Raise `Invalid` on uncertainty.
- The adapter owns authorization, continuous safety monitoring, freshness and
  physical evidence. Revalidate live target and preconditions immediately before
  every action, even after short deliberation. Raise `Unsafe` on interference.
  Return an empty menu only for sufficient final evidence. This closes before
  the final answer. No subsequent adapter operations are possible.
- `close` must tolerate partial setup and attest complete instrumentation,
  safety and release even after timeouts. Return exactly True on success,
  raise `Unsafe` for a veto. The offline verifier receives only the answer
  and deadline and must independently check completeness against private
  evidence. Raise `Invalid` for unsupported evidence. Never feed verdicts,
  private state or error text back to the actor.
- All callbacks receive an absolute monotonic deadline in seconds. Use
  bounded interruptible I/O, propagate interruption and own resource expiry
  independently of this process. The driver uses ITIMER_REAL and checks
  elapsed time on return. It cannot preempt uninterruptible native code or
  guarantee release after process death. Do not share signal timers. Keep
  transport errors distinct from actor timeout (`Invalid` vs `TimeoutError`).
