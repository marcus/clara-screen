/**
 * Whether a call put input into an app: what an act or an intent answers as `sent`.
 *
 * One call can go through several backends and many requests, and what it answers at the end does not say what the
 * earlier ones did. So whatever writes input says so here as it writes it, and the call that runs under
 * `countingSent` reads it when it ends. Input is what changes something in an app: a key, a pointer event, a
 * scroll, an accessibility action, a menu command, a write of a value, text or a selection, the answer to a page's
 * dialog. A window brought forward is not, and neither is a read.
 *
 * `false` is a promise: nothing was sent. `true` is input that went out, or a request whose reply was lost and may
 * have been carried out. A request that the app or the browser answered with proof that nothing came of it is not
 * input: an answer to a dialog that the browser no longer had. Nothing here changes what a call does: it is what
 * the answer says.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** What one counting call knows so far, and the call it is part of: an act inside an intent, a step inside a batch. */
interface Tally { sent: boolean; within?: Tally }

const tallies = new AsyncLocalStorage<Tally>()

/**
 * Runs `run` and counts the input it sends. `said` answers whether any went out so far, or may have. A call that
 * counts inside another one is counted by both.
 */
export function countingSent<T>(run: (said: () => boolean) => Promise<T>): Promise<T> {
  const within = tallies.getStore()
  const tally: Tally = { sent: false, ...(within ? { within } : {}) }
  return tallies.run(tally, () => run(() => tally.sent))
}

/**
 * Whether input went out so far in the call that is counting here, or may have: what its `said` answers, for code
 * that runs inside the call and was not handed that. Outside a counting call nothing is known to have gone.
 */
export function sentSoFar(): boolean {
  return tallies.getStore()?.sent === true
}

/**
 * Says that input went out, or that a request to send some may have been carried out. For a backend to call as it
 * writes the input, before it knows what came of it. Outside a counting call it does nothing.
 */
export function noteSent(): void {
  for (let tally = tallies.getStore(); tally; tally = tally.within) tally.sent = true
}

/**
 * Runs `run` and counts the input it sends apart from the call it is part of, which is told nothing by it. For one
 * request whose answer can prove that nothing came of it: whoever asked waits for `run` to end, and calls `noteSent`
 * itself unless the answer was that proof. Nothing else may leave the call it is part of before then.
 */
export function countingApart<T>(run: (said: () => boolean) => Promise<T>): Promise<T> {
  const tally: Tally = { sent: false }
  return tallies.run(tally, () => run(() => tally.sent))
}
