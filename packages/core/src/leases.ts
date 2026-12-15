/**
 * Window leases and the one foreground lease. One caller per window; others queue in arrival order and wait up to
 * their timeout. A lease ends when released or revoked, after a minute without input, after ten minutes unless
 * renewed with nobody waiting, or when its caller ends. The foreground lease is capped at two minutes. The clock is
 * injected and the host calls sweep() on a tick (once a second is enough).
 */
import { ScreenRefusal } from './types.ts'
import type { Caller } from './types.ts'

export type LeaseKey = number | 'foreground'
export interface Lease { id: string; key: LeaseKey; caller: Caller; since: number; lastInput: number; renewed: number }
export type EndReason = 'released' | 'revoked' | 'idle' | 'expired' | 'caller_ended' | 'stopped'

export interface LeaseOptions {
  now?(): number
  id?(): string
  onGrant?(lease: Lease): void
  onEnd?(lease: Lease, reason: EndReason): void
  idleMs?: number
  maxMs?: number
  foregroundMaxMs?: number
}

interface Waiter { caller: Caller; resolve(lease: Lease): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

export const LEASE_IDLE_MS = 60_000
export const LEASE_MAX_MS = 10 * 60_000
export const FOREGROUND_MAX_MS = 2 * 60_000

export const leaseLabel = (key: LeaseKey): string => key === 'foreground' ? 'the foreground' : `window ${key}`

/**
 * A caller's name or id as another caller is told it: what it has of printable characters, on one line, `limit` at
 * most, with no double quotation mark of its own. Both are free text from the caller's own client, and a refusal or
 * a list of windows that carries them is read by another agent. There it is data: a sentence that names a holder
 * puts the name in quotation marks. The helper tells other clients in the same way (`Agent.shown` in Leases.swift).
 */
export function shown(text: string, limit = 40): string {
  let out = '', count = 0, gap = false
  for (const ch of text) {
    // Any run of spaces, tabs and line ends is one space, and none begins or ends the line.
    if (/\p{White_Space}/u.test(ch)) { gap = count > 0; continue }
    if (/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u.test(ch)) continue
    if (count + (gap ? 2 : 1) > limit) break
    if (gap) { out += ' '; count += 1; gap = false }
    out += ch === '"' ? "'" : ch
    count += 1
  }
  return out
}
/** The name a refusal gives a holder: its name, else its id, each as `shown`. Never empty. */
export const shownName = (caller: Pick<Caller, 'id' | 'name'>): string => shown(caller.name) || shown(caller.id) || 'another caller'
/** A caller as the helper's list of windows names the holder of a window: its id as `shown`, else its name. */
export const listedAs = (caller: Pick<Caller, 'id' | 'name'>): string => shown(caller.id) || shown(caller.name) || 'another agent'

/**
 * What a call that waited in line for a lease is told when its caller's wait is withdrawn. Nothing was sent in any
 * of the three. After a stop the session says which stop it was. A caller that gave back everything it holds, with
 * a release that names no window, took its own waits back with it, and one whose session ended had them taken back.
 * Either is said with its reason, and as every wait that ends without the lease is: the call can be made again, and
 * waits again.
 */
function withdrawn(key: LeaseKey, reason: EndReason): ScreenRefusal {
  if (reason === 'stopped') return new ScreenRefusal('stopped', 'screen control was stopped for this caller')
  if (reason === 'released') return new ScreenRefusal('not_held', `this caller gave back everything it holds while this call waited for ${leaseLabel(key)}, which ended the wait. Nothing was sent`, { retryable: true, detail: { reason: 'released' } })
  return new ScreenRefusal('busy', `the caller ended while waiting for ${leaseLabel(key)}. Nothing was sent`, { retryable: true, detail: { reason: 'caller_ended' } })
}

export class Leases {
  private held = new Map<LeaseKey, Lease>()
  private queues = new Map<LeaseKey, Waiter[]>()
  private options: LeaseOptions
  private endings = new Set<(lease: Lease, reason: EndReason, unused: boolean) => void>()
  private departures = new Set<(callerId: string, reason: EndReason) => void>()
  // One claim per acquisition, including joins before either caller resumes after await.
  // Successful calls keep their claims until explicit release or expiry.
  private claims = new WeakMap<Lease, number>()
  private count = 0
  constructor(options: LeaseOptions = {}) { this.options = options }

  /**
   * Sessions also need lease endings, and why, when a host supplies its own lease table. `unused`: the lease was
   * taken by a call that then sent nothing and is given back by it (`returnUnused`), so its window is as it was.
   */
  onEnd(listener: (lease: Lease, reason: EndReason, unused: boolean) => void): () => void {
    this.endings.add(listener)
    return () => { this.endings.delete(listener) }
  }

  /**
   * Hears of every caller whose leases are ended together (`endCaller`), whether it held one or not: what a session
   * keeps for a caller beside its leases goes when the caller does.
   */
  onCallerEnd(listener: (callerId: string, reason: EndReason) => void): () => void {
    this.departures.add(listener)
    return () => { this.departures.delete(listener) }
  }

  get(key: LeaseKey): Lease | undefined { return this.held.get(key) }
  all(): Lease[] { return [...this.held.values()] }
  heldBy(callerId: string): Lease[] { return this.all().filter(l => l.caller.id === callerId) }
  holds(key: LeaseKey, callerId: string): boolean { return this.held.get(key)?.caller.id === callerId }
  waiting(key: LeaseKey): Caller[] { return (this.queues.get(key) ?? []).map(w => w.caller) }

  /**
   * The caller's lease on `key`: granted now, after the ones ahead of it, or refused as `busy` at the timeout. A
   * caller that waits leaves the line at once, refused as `stopped`, when `cancelled` aborts.
   */
  acquire(key: LeaseKey, caller: Caller, timeoutMs = 0, cancelled?: AbortSignal): Promise<Lease> {
    const current = this.held.get(key)
    if (current?.caller.id === caller.id) {
      this.claims.set(current, (this.claims.get(current) ?? 1) + 1)
      return Promise.resolve(current)
    }
    const queue = this.queues.get(key) ?? []
    const queued = queue.findIndex(w => w.caller.id === caller.id)
    if (queued >= 0) return Promise.reject(new ScreenRefusal('busy', `${leaseLabel(key)} is already being waited for by this caller`, { retryable: true, detail: { holder: current && shownName(current.caller), position: queued + 1 } }))
    if (!current && !queue.length) return Promise.resolve(this.grant(key, caller))
    const left = (): ScreenRefusal => new ScreenRefusal('stopped', `the wait for ${leaseLabel(key)} was cancelled`, { retryable: true })
    if (cancelled?.aborted) return Promise.reject(left())
    return new Promise<Lease>((resolve, reject) => {
      const leave = () => { this.drop(key, waiter); reject(left()) }
      const settled = <T>(settle: (value: T) => void) => (value: T) => { cancelled?.removeEventListener('abort', leave); settle(value) }
      const waiter: Waiter = {
        caller, resolve: settled(resolve), reject: settled(reject),
        timer: setTimeout(() => {
          const position = (this.queues.get(key) ?? []).indexOf(waiter) + 1
          this.drop(key, waiter)
          const by = this.held.get(key)?.caller
          // Another caller reads who holds it. It is told a name, in quotation marks, not whatever that caller put in one.
          waiter.reject(new ScreenRefusal('busy', `${leaseLabel(key)} is held by ${by ? `"${shownName(by)}"` : 'another caller'}; still queued at position ${position} after ${Math.round(timeoutMs / 1000)} s`, { retryable: true, detail: { holder: by && shownName(by), holderId: by && shown(by.id), position } }))
        }, Math.max(0, timeoutMs)),
      }
      queue.push(waiter)
      this.queues.set(key, queue)
      cancelled?.addEventListener('abort', leave, { once: true })
    })
  }

  /**
   * How long the lease on `key` has before a sweep ends it, by whichever of its two limits comes first: the time
   * without input, or its whole term. Undefined when nobody holds it. For work under a lease that must end where
   * the lease would, and that neither counts as input nor renews anything.
   */
  remaining(key: LeaseKey): number | undefined {
    const lease = this.held.get(key)
    if (!lease) return undefined
    const now = this.now()
    const max = key === 'foreground' ? this.options.foregroundMaxMs ?? FOREGROUND_MAX_MS : this.options.maxMs ?? LEASE_MAX_MS
    return Math.max(0, Math.min(lease.lastInput + (this.options.idleMs ?? LEASE_IDLE_MS), lease.renewed + max) - now)
  }

  /** Input happened under this lease: the idle clock starts again. */
  touch(key: LeaseKey): void { const lease = this.held.get(key); if (lease) lease.lastInput = this.now() }

  /** Another full term, refused while anyone is waiting. */
  renew(key: LeaseKey, callerId: string): Lease {
    const lease = this.held.get(key)
    if (!lease || lease.caller.id !== callerId) throw new ScreenRefusal('not_held', `this caller does not hold ${leaseLabel(key)}`)
    const waiting = this.queues.get(key)?.length ?? 0
    if (waiting) throw new ScreenRefusal('others_waiting', `${waiting} waiting for ${leaseLabel(key)}; release it when done instead`, { detail: { waiting } })
    lease.renewed = this.now()
    return lease
  }

  /** Undo one acquisition that sent nothing. A concurrent or earlier user still owns the same lease. */
  returnUnused(lease: Lease): boolean {
    if (this.held.get(lease.key) !== lease) return false
    const remaining = (this.claims.get(lease) ?? 1) - 1
    if (remaining > 0) {
      this.claims.set(lease, remaining)
      return false
    }
    this.end(lease.key, 'released', true)
    return true
  }

  /** The holder gives a lease back. Refused as `not_held` for anyone else, so one caller cannot free another's window. */
  release(key: LeaseKey, callerId: string): Lease {
    if (!this.holds(key, callerId)) throw new ScreenRefusal('not_held', `this caller does not hold ${leaseLabel(key)}`)
    return this.end(key, 'released')!
  }

  /** Ends whatever lease is on `key`, whoever holds it, and grants it to the next in line. `unused` is told to whoever listens (`onEnd`). */
  end(key: LeaseKey, reason: EndReason, unused = false): Lease | undefined {
    const lease = this.held.get(key)
    if (!lease) return undefined
    this.held.delete(key)
    this.options.onEnd?.(lease, reason)
    for (const listener of this.endings) listener(lease, reason, unused)
    this.next(key)
    return lease
  }

  /** Ends what a caller holds and withdraws what it waits for: its session ended, it was stopped, or it gave everything back. */
  endCaller(callerId: string, reason: EndReason = 'caller_ended'): Lease[] {
    for (const [key, queue] of this.queues) for (const w of [...queue]) if (w.caller.id === callerId) {
      this.drop(key, w)
      w.reject(withdrawn(key, reason))
    }
    const ended = this.heldBy(callerId).map(l => this.end(l.key, reason)).filter(l => l !== undefined)
    for (const listener of this.departures) listener(callerId, reason)
    return ended
  }

  /** Stop everything: every waiter is refused as `stopped` first, so no ended lease is handed on. */
  endAll(reason: EndReason = 'stopped'): Lease[] {
    for (const [key, queue] of this.queues) for (const w of [...queue]) { this.drop(key, w); w.reject(new ScreenRefusal('stopped', 'screen control was stopped')) }
    return [...this.held.keys()].map(k => this.end(k, reason)).filter(l => l !== undefined)
  }

  /** Ends leases past their idle or total limit. */
  sweep(): Lease[] {
    const now = this.now(), ended: Lease[] = []
    // Only leases held when the sweep began: one granted to a waiter during it is new and has its full term.
    for (const lease of this.all()) {
      if (this.held.get(lease.key) !== lease) continue
      const max = lease.key === 'foreground' ? this.options.foregroundMaxMs ?? FOREGROUND_MAX_MS : this.options.maxMs ?? LEASE_MAX_MS
      const reason: EndReason | undefined = now - lease.lastInput >= (this.options.idleMs ?? LEASE_IDLE_MS) ? 'idle' : now - lease.renewed >= max ? 'expired' : undefined
      if (reason && this.end(lease.key, reason)) ended.push(lease)
    }
    return ended
  }

  private now(): number { return this.options.now?.() ?? Date.now() }

  private grant(key: LeaseKey, caller: Caller): Lease {
    const now = this.now()
    const lease: Lease = { id: this.options.id?.() ?? `lease_${++this.count}`, key, caller: { ...caller }, since: now, lastInput: now, renewed: now }
    this.held.set(key, lease)
    this.options.onGrant?.(lease)
    return lease
  }

  private next(key: LeaseKey): void {
    const queue = this.queues.get(key)
    const waiter = queue?.shift()
    if (!queue?.length) this.queues.delete(key)
    if (!waiter) return
    clearTimeout(waiter.timer)
    waiter.resolve(this.grant(key, waiter.caller))
  }

  private drop(key: LeaseKey, waiter: Waiter): void {
    clearTimeout(waiter.timer)
    const queue = (this.queues.get(key) ?? []).filter(w => w !== waiter)
    if (queue.length) this.queues.set(key, queue)
    else this.queues.delete(key)
  }
}
