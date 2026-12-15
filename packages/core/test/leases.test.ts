import assert from 'node:assert/strict'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FOREGROUND_MAX_MS, LEASE_IDLE_MS, LEASE_MAX_MS, Leases } from '../src/leases.ts'
import type { EndReason, Lease } from '../src/leases.ts'
import { Shots, globalRegion, shotRegion, windowPoint, windowRegion } from '../src/shots.ts'
import type { Shot } from '../src/shots.ts'
import { ScreenRefusal } from '../src/types.ts'
import type { Caller } from '../src/types.ts'

const ana: Caller = { id: 'a', name: 'Ana' }
const ben: Caller = { id: 'b', name: 'Ben' }
const cy: Caller = { id: 'c', name: 'Cy' }

function setup(options: { idleMs?: number; maxMs?: number; foregroundMaxMs?: number } = {}) {
  const clock = { now: 1_000 }
  const granted: Lease[] = [], ended: [Lease, EndReason][] = []
  const leases = new Leases({ now: () => clock.now, onGrant: l => granted.push(l), onEnd: (l, r) => ended.push([l, r]), ...options })
  return { clock, leases, granted, ended }
}

const refused = (code: string) => (error: unknown) => error instanceof ScreenRefusal && error.code === code

test('a free window is granted at once and re-acquiring returns the same lease', async () => {
  const { leases, granted } = setup()
  const lease = await leases.acquire(7, ana)
  assert.equal(lease.key, 7)
  assert.equal(lease.caller.id, 'a')
  assert.equal(lease.since, 1_000)
  assert.equal(await leases.acquire(7, ana), lease)
  assert.equal(granted.length, 1)
  assert.equal(leases.get(7), lease)
  assert.ok(leases.holds(7, 'a'))
  assert.deepEqual(leases.heldBy('a'), [lease])
})

test('leases get distinct ids by default and windows are independent', async () => {
  const { leases } = setup()
  const one = await leases.acquire(1, ana), two = await leases.acquire(2, ben)
  assert.notEqual(one.id, two.id)
  assert.equal(leases.all().length, 2)
})

test('a busy window refuses with holder and position once the timeout passes', async () => {
  const { leases } = setup()
  await leases.acquire(7, ana)
  await assert.rejects(leases.acquire(7, ben, 5), (error: unknown) => {
    assert.ok(error instanceof ScreenRefusal)
    assert.equal(error.code, 'busy')
    assert.equal(error.retryable, true)
    assert.deepEqual(error.detail, { holder: 'Ana', holderId: 'a', position: 1 })
    return true
  })
  assert.deepEqual(leases.waiting(7), [])
  assert.ok(leases.holds(7, 'a'))
})

test('waiters are granted in arrival order as leases are released', async () => {
  const { leases, ended } = setup()
  await leases.acquire(7, ana)
  const second = leases.acquire(7, ben, 5_000), third = leases.acquire(7, cy, 5_000)
  assert.deepEqual(leases.waiting(7).map(c => c.id), ['b', 'c'])
  leases.release(7, 'a')
  assert.equal((await second).caller.id, 'b')
  assert.deepEqual(leases.waiting(7).map(c => c.id), ['c'])
  leases.release(7, 'b')
  assert.equal((await third).caller.id, 'c')
  assert.deepEqual(ended.map(([l, r]) => [l.caller.id, r]), [['a', 'released'], ['b', 'released']])
})

test('a caller cannot queue twice for the same window', async () => {
  const { leases } = setup()
  await leases.acquire(7, ana)
  const waiting = leases.acquire(7, ben, 5_000)
  await assert.rejects(leases.acquire(7, ben, 5_000), refused('busy'))
  leases.release(7, 'a')
  await waiting
})

test('only the holder can release or renew', async () => {
  const { leases } = setup()
  await leases.acquire(7, ana)
  assert.throws(() => leases.release(7, 'b'), refused('not_held'))
  assert.throws(() => leases.renew(7, 'b'), refused('not_held'))
  assert.throws(() => leases.release(8, 'a'), refused('not_held'))
  assert.ok(leases.holds(7, 'a'))
})

test('idle timeout ends a lease, and touch restarts the idle clock', async () => {
  const { leases, clock, ended } = setup()
  await leases.acquire(7, ana)
  clock.now += LEASE_IDLE_MS - 1
  assert.deepEqual(leases.sweep(), [])
  leases.touch(7)
  clock.now += LEASE_IDLE_MS - 1
  assert.deepEqual(leases.sweep(), [])
  clock.now += 1
  assert.equal(leases.sweep().length, 1)
  assert.equal(ended[0]![1], 'idle')
  assert.equal(leases.get(7), undefined)
})

test('max TTL ends an active lease unless renewed, and renewal is refused while others wait', async () => {
  const { leases, clock, ended } = setup()
  await leases.acquire(7, ana)
  const active = (ms: number) => { for (let t = 0; t < ms; t += 30_000) { clock.now += 30_000; leases.touch(7) } }
  active(LEASE_MAX_MS - 30_000)
  leases.renew(7, 'a')
  active(LEASE_MAX_MS - 30_000)
  assert.deepEqual(leases.sweep(), [])
  const waiting = leases.acquire(7, ben, 5_000)
  assert.throws(() => leases.renew(7, 'a'), (error: unknown) => refused('others_waiting')(error) && (error as ScreenRefusal).detail?.waiting === 1)
  active(30_000)
  assert.equal(leases.sweep().length, 1)
  assert.equal(ended[0]![1], 'expired')
  const next = await waiting
  assert.equal(next.caller.id, 'b')
  assert.equal(next.since, clock.now)
})

test('the foreground lease has its own shorter cap', async () => {
  const { leases, clock, ended } = setup()
  await leases.acquire('foreground', ana)
  await leases.acquire(7, ana)
  for (let t = 0; t < FOREGROUND_MAX_MS; t += 30_000) { clock.now += 30_000; leases.touch('foreground'); leases.touch(7) }
  assert.deepEqual(leases.sweep().map(l => l.key), ['foreground'])
  assert.equal(ended[0]![1], 'expired')
  assert.ok(leases.holds(7, 'a'))
})

test('limits are configurable', async () => {
  const { leases, clock } = setup({ idleMs: 10, maxMs: 1_000, foregroundMaxMs: 20 })
  await leases.acquire(7, ana)
  clock.now += 10
  assert.equal(leases.sweep().length, 1)
})

test('a sweep does not end the lease it just handed to a waiter', async () => {
  const { leases, clock } = setup()
  await leases.acquire(7, ana)
  const waiting = leases.acquire(7, ben, 5_000)
  clock.now += LEASE_IDLE_MS
  assert.deepEqual(leases.sweep().map(l => l.caller.id), ['a'])
  assert.equal((await waiting).caller.id, 'b')
  assert.ok(leases.holds(7, 'b'))
})

test('endCaller ends what a caller holds and withdraws what it waits for', async () => {
  const { leases, ended } = setup()
  await leases.acquire(1, ana)
  await leases.acquire(2, ben)
  const waiting = leases.acquire(2, ana, 5_000)
  const benWaits = leases.acquire(1, ben, 5_000)
  assert.deepEqual(leases.endCaller('a').map(l => l.key), [1])
  await assert.rejects(waiting, refused('busy'))
  assert.equal((await benWaits).key, 1)
  assert.deepEqual(ended.map(([l, r]) => [l.key, r]), [[1, 'caller_ended']])
  assert.deepEqual(leases.waiting(2), [])
})

test('a wait that endCaller withdraws says why, and that it can be asked for again: its caller gave everything back, or its caller ended', async () => {
  const { leases } = setup()
  await leases.acquire(1, ana)
  await leases.acquire('foreground', ana)
  const said = (waiting: Promise<unknown>): Promise<unknown> => waiting.then(() => 'granted', (e: unknown) => e instanceof ScreenRefusal ? [e.code, e.retryable, e.detail, e.message] : String(e))
  const released = said(leases.acquire(1, ben, 5_000))
  const behind = leases.acquire(1, cy, 5_000)
  leases.endCaller('b', 'released')
  assert.deepEqual(await released, ['not_held', true, { reason: 'released' }, 'this caller gave back everything it holds while this call waited for window 1, which ended the wait. Nothing was sent'])
  const ended = said(leases.acquire('foreground', ben, 5_000))
  leases.endCaller('b')
  assert.deepEqual(await ended, ['busy', true, { reason: 'caller_ended' }, 'the caller ended while waiting for the foreground. Nothing was sent'])
  // The line goes on without it, and the holder is where it was.
  assert.deepEqual([leases.waiting(1).map(c => c.id), leases.holds(1, 'a'), leases.waiting('foreground')], [['c'], true, []])
  leases.release(1, 'a')
  assert.equal((await behind).caller.id, 'c')
})

test('endCaller with stopped refuses its waits as stopped', async () => {
  const { leases } = setup()
  await leases.acquire(1, ana)
  const waiting = leases.acquire(1, ben, 5_000)
  leases.endCaller('b', 'stopped')
  await assert.rejects(waiting, refused('stopped'))
  assert.ok(leases.holds(1, 'a'))
})

test('a caller that ends is told to whoever listens, whether it held a lease or not', async () => {
  const { leases } = setup()
  const left: [string, EndReason][] = []
  const stop = leases.onCallerEnd((id, reason) => left.push([id, reason]))
  await leases.acquire(1, ana)
  // Ana's lease has ended by the time her going is told.
  leases.onCallerEnd(id => { if (id === 'a') assert.deepEqual(leases.heldBy('a'), []) })
  leases.endCaller('a')
  leases.endCaller('b', 'stopped')
  assert.deepEqual(left, [['a', 'caller_ended'], ['b', 'stopped']])
  stop()
  leases.endCaller('c')
  assert.equal(left.length, 2)
})

test('a lease that is given back unused says so to whoever listens, and no other ending does', async () => {
  const { leases, clock } = setup({ idleMs: 1_000 })
  const told: [number | 'foreground', EndReason, boolean][] = []
  leases.onEnd((lease, reason, unused) => told.push([lease.key, reason, unused]))
  // Taken by a call that then sent nothing, and given back by it: the window is as it was.
  assert.equal(leases.returnUnused(await leases.acquire(1, ana)), true)
  // Given back by its holder, ended with its caller, and ended by time: each may have been used.
  await leases.acquire(2, ana)
  leases.release(2, 'a')
  await leases.acquire(3, ana)
  leases.endCaller('a')
  await leases.acquire(4, ana)
  clock.now += 1_000
  leases.sweep()
  assert.deepEqual(told, [[1, 'released', true], [2, 'released', false], [3, 'caller_ended', false], [4, 'idle', false]])
  // One that an earlier call of the caller still uses stays: nothing ended, so nothing is told.
  const held = await leases.acquire(5, ana)
  assert.equal(leases.returnUnused(await leases.acquire(5, ana)), false)
  assert.deepEqual([leases.get(5), told.length], [held, 4])
  // The last use given back ends it, with someone waiting too: that is told as unused, and the next in line has it.
  const waiting = leases.acquire(5, ben)
  assert.equal(leases.returnUnused(held), true)
  assert.deepEqual([(await waiting).caller.id, told.at(-1)], ['b', [5, 'released', true]])
})

test('what is left of a lease is the sooner of its time without input and its term', async () => {
  const { leases, clock } = setup({ idleMs: 1_000, maxMs: 5_000, foregroundMaxMs: 1_500 })
  assert.equal(leases.remaining(1), undefined)
  await leases.acquire(1, ana)
  await leases.acquire('foreground', ana)
  assert.deepEqual([leases.remaining(1), leases.remaining('foreground')], [1_000, 1_000])
  clock.now += 400
  assert.deepEqual([leases.remaining(1), leases.remaining('foreground')], [600, 600])
  // Input starts the idle time again, and the term goes on: the front has 1,100 of its 1,500 left.
  leases.touch(1)
  leases.touch('foreground')
  clock.now += 300
  assert.deepEqual([leases.remaining(1), leases.remaining('foreground')], [700, 700])
  clock.now += 300
  leases.touch('foreground')
  assert.equal(leases.remaining('foreground'), 500)
  // Asking takes nothing and gives nothing: the sweep ends the lease where it said it would.
  clock.now += 499
  assert.equal(leases.remaining('foreground'), 1)
  assert.deepEqual(leases.sweep().map(l => l.key), [1])
  clock.now += 1
  assert.equal(leases.remaining('foreground'), 0)
  assert.deepEqual(leases.sweep().map(l => l.key), ['foreground'])
  assert.equal(leases.remaining('foreground'), undefined)
})

test('a wait that is cancelled leaves the line at once, and the line goes on without it', async () => {
  const { leases } = setup()
  const held = await leases.acquire(1, ana)
  const stop = new AbortController()
  const waiting = leases.acquire(1, ben, 60_000, stop.signal)
  const behind = leases.acquire(1, cy, 60_000)
  assert.deepEqual(leases.waiting(1).map(c => c.id), ['b', 'c'])
  stop.abort()
  await assert.rejects(waiting, (e: unknown) => refused('stopped')(e) && (e as ScreenRefusal).retryable === true)
  assert.deepEqual([leases.waiting(1).map(c => c.id), leases.get(1)], [['c'], held], 'the holder and the other waiter are where they were')
  leases.release(1, 'a')
  assert.equal((await behind).caller.id, 'c')
  // Nothing is left listening once a wait has ended another way, and a wait that starts cancelled never queues.
  const granted = leases.acquire(1, ben, 60_000, stop.signal)
  await assert.rejects(granted, refused('stopped'))
  const live = new AbortController()
  const next = leases.acquire(1, ben, 60_000, live.signal)
  leases.release(1, 'c')
  assert.equal((await next).caller.id, 'b')
  live.abort()
  assert.ok(leases.holds(1, 'b'), 'a cancel after the grant takes nothing back')
  // The holder asking again is answered at once, cancelled or not: it waits for nothing.
  assert.equal((await leases.acquire(1, ben, 0, stop.signal)).caller.id, 'b')
})

test('a listener hears why each lease ended', async () => {
  const { leases, clock } = setup()
  const heard: [unknown, EndReason][] = []
  const off = leases.onEnd((lease, reason) => heard.push([lease.key, reason]))
  await leases.acquire(1, ana); await leases.acquire('foreground', ana); await leases.acquire(2, ben)
  leases.release(1, 'a')
  clock.now += FOREGROUND_MAX_MS
  leases.touch('foreground'); leases.touch(2)
  leases.sweep()
  leases.endCaller('b', 'stopped')
  off()
  await leases.acquire(3, ana); leases.release(3, 'a')
  assert.deepEqual(heard, [[1, 'released'], ['foreground', 'expired'], [2, 'stopped']])
})

test('stop-all ends every lease and refuses every waiter without granting anything', async () => {
  const { leases, granted, ended } = setup()
  await leases.acquire(1, ana)
  await leases.acquire('foreground', ana)
  const waiting = leases.acquire(1, ben, 5_000)
  assert.equal(leases.endAll().length, 2)
  await assert.rejects(waiting, refused('stopped'))
  assert.deepEqual(leases.all(), [])
  assert.equal(granted.length, 2)
  assert.deepEqual(ended.map(([, r]) => r), ['stopped', 'stopped'])
  assert.equal((await leases.acquire(1, ben)).caller.id, 'b')
})

test('revoking hands the window to the next in line', async () => {
  const { leases, ended } = setup()
  await leases.acquire(1, ana)
  const waiting = leases.acquire(1, ben, 5_000)
  leases.end(1, 'revoked')
  assert.equal((await waiting).caller.id, 'b')
  assert.equal(ended[0]![1], 'revoked')
  assert.equal(leases.end(99, 'revoked'), undefined)
})

test('works with no options at all', async () => {
  const leases = new Leases()
  const lease = await leases.acquire(1, ana)
  assert.ok(lease.since > 0)
  assert.equal(leases.release(1, 'a'), lease)
})

// Shots

const shot = (over: Partial<Shot> = {}): Shot => ({ id: 's1', caller: 'a', kind: 'window', window: 7, frame: { x: 100, y: 50, width: 400, height: 300 }, scale: 2, size: { width: 800, height: 600 }, at: 1_000, ...over })
const win = { window: 7, frame: { x: 100, y: 50, width: 400, height: 300 } }

test('Shots stores, refuses unknown ids, caps its size and prunes by age', () => {
  let now = 95
  const shots = new Shots({ max: 2, keepMs: 100, now: () => now })
  shots.add(shot({ id: 'a', at: 0 }))
  shots.add(shot({ id: 'b', at: 50 }))
  shots.add(shot({ id: 'c', at: 90 }))
  assert.equal(shots.size, 2)
  assert.throws(() => shots.get('a'), refused('no_shot'))
  assert.throws(() => shots.get(42), refused('no_shot'))
  assert.equal(shots.get('b').id, 'b')
  shots.prune(151)
  assert.throws(() => shots.get('b'), refused('no_shot'))
  assert.equal(shots.get('c').id, 'c')
})

test('a picture past its age is gone by its id as it is for newest, and the next look sweeps it, with nobody calling prune', () => {
  let now = 1_000
  const shots = new Shots({ keepMs: 100, now: () => now })
  shots.add(shot({ id: 'early', at: 1_000 }))
  shots.add(shot({ id: 'late', at: 1_060 }))
  now = 1_100
  assert.deepEqual([shots.get('early').id, shots.newest('a', 7)?.id, shots.size], ['early', 'late', 2])
  // One rule for both: at 101 ms the early one cannot be aimed by, and it is not kept for later.
  now = 1_101
  assert.throws(() => shots.get('early'), refused('no_shot'))
  assert.deepEqual([shots.newest('a', 7)?.id, shots.get('late').id, shots.size], ['late', 'late', 1])
  // A long-lived process does not collect them: each new picture drops the ones that expired.
  now = 5_000
  assert.equal(shots.size, 1)
  shots.add(shot({ id: 'now', at: 5_000 }))
  assert.equal(shots.size, 1)
  assert.throws(() => shots.get('late'), refused('no_shot'))
})

test('the newest picture a caller took of a window is found by time, among live window shots of that caller', () => {
  let now = 1_000
  const shots = new Shots({ keepMs: 100, now: () => now })
  assert.equal(shots.newest('a', 7), undefined)
  shots.add(shot({ id: 'newer', at: 960 }))
  shots.add(shot({ id: 'older', at: 950 }))
  shots.add(shot({ id: 'theirs', caller: 'b', at: 990 }))
  shots.add(shot({ id: 'elsewhere', window: 8, at: 990 }))
  shots.add(shot({ id: 'screen', kind: 'display', display: 1, at: 990 }))
  assert.deepEqual([shots.newest('a', 7)?.id, shots.newest('b', 7)?.id, shots.newest('a', 8)?.id, shots.newest('a', 9)], ['newer', 'theirs', 'elsewhere', undefined])
  // What the caller was told about a picture stays on it.
  shots.noteHint(shots.get('newer'))
  assert.equal(shots.newest('a', 7)?.hinted, true)
  // A picture that has expired is nobody's newest.
  now = 1_055
  assert.deepEqual([shots.newest('a', 7)?.id, shots.newest('b', 7)?.id], ['newer', 'theirs'])
  now = 1_061
  assert.deepEqual([shots.newest('a', 7), shots.newest('b', 7)?.id], [undefined, 'theirs'])
})

test('a picture taken after an act is the first to go from a full index, in memory and in the file, and is nobody\'s newest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shots-'))
  const store = () => new Shots({ max: 3, path: join(dir, 'shots.json'), now: () => 1_000 })
  try {
    const shots = store()
    shots.add(shot({ id: 'look', at: 900 }))
    for (const [i, id] of ['after1', 'after2', 'after3'].entries()) shots.add(shot({ id, at: 910 + i, after: true }))
    // The look a caller still aims by outlives the pictures taken since, and it is the one its points are read off.
    assert.deepEqual([shots.size, shots.get('look').id, shots.newest('a', 7)?.id], [3, 'look', 'look'])
    assert.throws(() => shots.get('after1'), refused('no_shot'))
    // The next process reads the same from the file, and knows which pictures were taken after an act.
    const next = store()
    assert.deepEqual([next.get('look').id, next.get('after3').after, next.newest('a', 7)?.id], ['look', true, 'look'])
    assert.throws(() => next.get('after1'), refused('no_shot'))
    // With none of those left, looks go oldest first, as they did.
    for (const id of ['look2', 'look3', 'look4']) shots.add(shot({ id, at: 950 }))
    assert.deepEqual([shots.size, shots.get('look4').id, shots.newest('a', 7)?.id === 'look'], [3, 'look4', false])
    assert.throws(() => shots.get('look'), refused('no_shot'))
    assert.throws(() => shots.get('after3'), refused('no_shot'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a scroll marks the window shots of its window as showing content that has moved, and no other picture', () => {
  const shots = new Shots({ now: () => 1_000 })
  for (const s of [shot({ id: 'mine' }), shot({ id: 'theirs', caller: 'b' }), shot({ id: 'elsewhere', window: 8 }), shot({ id: 'screen', kind: 'display', display: 1, window: undefined })]) shots.add(s)
  shots.noteScroll(7, 'a')
  assert.deepEqual(['mine', 'theirs', 'elsewhere', 'screen'].map(id => shots.get(id).scrolled), ['a', 'a', undefined, undefined])
  // The first scroll after a picture is the one it names, and a picture taken after a scroll is not marked by it.
  shots.add(shot({ id: 'after' }))
  assert.equal(shots.get('after').scrolled, undefined)
  shots.noteScroll(7, 'b')
  assert.deepEqual([shots.get('mine').scrolled, shots.get('after').scrolled], ['a', 'b'])
})

test('a scroll mark reaches the shots file from the process that holds the picture, and from one that does not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shots-'))
  const store = () => new Shots({ path: join(dir, 'shots.json'), now: () => 1_000 })
  try {
    // The process that took the picture scrolls: the mark is on its copy, and in the file for the next process.
    const taker = store()
    taker.add(shot({ id: 'mine' }))
    assert.deepEqual(taker.noteScroll(7, 'a'), ['mine'])
    assert.deepEqual([taker.get('mine').scrolled, store().get('mine').scrolled], ['a', 'a'])
    // A process that never held the picture scrolls: it says which pictures its scroll marked, once.
    taker.add(shot({ id: 'next' }))
    const other = store()
    assert.deepEqual(other.noteScroll(7, 'b'), ['next'])
    assert.deepEqual(other.noteScroll(7, 'b'), [])
    assert.deepEqual(['mine', 'next'].map(id => store().get(id).scrolled), ['a', 'b'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a mark says when it is of a DevTools method and not of a scroll: in the file, and to a process that already holds the picture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shots-'))
  const store = () => new Shots({ path: join(dir, 'shots.json'), now: () => 1_000 })
  try {
    const server = store()
    server.add(shot({ id: 'mine' }))
    // Another process sends a method to the window's page. The one that holds the picture has the mark, and what it is of.
    assert.deepEqual(store().noteScroll(7, 'b', true), ['mine'])
    assert.deepEqual([server.get('mine').scrolled, server.get('mine').byMethod, store().get('mine').byMethod], ['b', true, true])
    // A scroll's mark says nothing of the kind. The first mark on a picture stays what it was, whatever comes after.
    server.add(shot({ id: 'next' }))
    assert.deepEqual(server.noteScroll(7, 'a'), ['next'])
    assert.deepEqual(store().noteScroll(7, 'b', true), [])
    assert.deepEqual([server.get('next').scrolled, server.get('next').byMethod, store().get('next').byMethod], ['a', undefined, undefined])
    assert.deepEqual(server.noteScroll(7, 'a'), [])
    assert.deepEqual([server.get('mine').scrolled, server.get('mine').byMethod], ['b', true])
    // In memory alone the same.
    const lone = new Shots({ now: () => 1_000 })
    lone.add(shot({ id: 'mine' }))
    assert.deepEqual([lone.noteScroll(7, 'a', true), lone.get('mine').scrolled, lone.get('mine').byMethod], [['mine'], 'a', true])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/** Counts every stat and read of the file system until `restore`, and gives one moment right after the next read. */
function watchFiles() {
  const io = { stat: 0, read: 0, afterRead: undefined as (() => void) | undefined }
  const stat = fs.statSync, read = fs.readFileSync
  fs.statSync = ((...args: unknown[]) => { io.stat += 1; return (stat as (...a: unknown[]) => unknown)(...args) }) as typeof fs.statSync
  fs.readFileSync = ((...args: unknown[]) => {
    io.read += 1
    const out = (read as (...a: unknown[]) => unknown)(...args)
    const then = io.afterRead
    io.afterRead = undefined
    then?.()
    return out
  }) as typeof fs.readFileSync
  syncBuiltinESMExports()
  const during = <T>(body: () => T): [T, number, number] => { io.stat = 0; io.read = 0; return [body(), io.stat, io.read] }
  return Object.assign(io, { during, restore: () => { fs.statSync = stat; fs.readFileSync = read; syncBuiltinESMExports() } })
}

test('a mark another process made reaches a process that already holds the picture, at the cost of one stat when nothing changed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shots-'))
  const store = () => new Shots({ path: join(dir, 'shots.json'), now: () => 1_000 })
  const io = watchFiles()
  try {
    const server = store()
    server.add(shot({ id: 'mine' }))
    // Nothing changed since its own write: a picture is judged with one stat and no read, by its id and as the newest.
    assert.deepEqual(io.during(() => server.get('mine').scrolled), [undefined, 1, 0])
    assert.deepEqual(io.during(() => server.newest('a', 7)?.id), ['mine', 1, 0])
    // Another process scrolls the window. The one that holds the picture reads the file once and has the mark.
    const line = store()
    assert.deepEqual(line.noteScroll(7, 'b'), ['mine'])
    const [mark, , reads] = io.during(() => server.get('mine').scrolled)
    assert.deepEqual([mark, reads], ['b', 1])
    assert.deepEqual(io.during(() => server.get('mine').scrolled), ['b', 1, 0])
    // Its own scroll after that marks what is not marked yet, and leaves the first mark as it is.
    server.add(shot({ id: 'next' }))
    assert.deepEqual(server.noteScroll(7, 'a'), ['next'])
    assert.deepEqual(io.during(() => [server.get('mine').scrolled, server.get('next').scrolled]), [['b', 'a'], 2, 0])
    assert.deepEqual(['mine', 'next'].map(id => store().get(id).scrolled), ['b', 'a'])
    // A scroll here right after one there, with no picture judged in between: the first mark stays, and this scroll
    // does not count the picture as one it marked.
    server.add(shot({ id: 'third' }))
    assert.deepEqual(line.noteScroll(7, 'b'), ['third'])
    assert.deepEqual(server.noteScroll(7, 'a'), [])
    assert.equal(server.get('third').scrolled, 'b')
    // The hint a caller was given travels the same way.
    line.noteHint(line.get('third'))
    assert.deepEqual([server.newest('a', 7)?.id, server.newest('a', 7)?.hinted], ['third', true])
    // No file: nothing to stat.
    const alone = new Shots({ now: () => 1_000 })
    alone.add(shot({ id: 'kept' }))
    assert.deepEqual(io.during(() => alone.get('kept').id), ['kept', 0, 0])
  } finally { io.restore(); rmSync(dir, { recursive: true, force: true }) }
})

test('writing a picture again never drops a mark another process made, and a write that another process got ahead of starts over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shots-'))
  const store = () => new Shots({ path: join(dir, 'shots.json'), now: () => 1_000 })
  const io = watchFiles()
  try {
    // The copy held here is written again (the caller was given the hint) after another process marked the picture.
    const server = store()
    const held = server.add(shot({ id: 'mine' }))
    store().noteScroll(7, 'b')
    server.noteHint(held)
    assert.deepEqual([held.scrolled, held.hinted], ['b', true])
    assert.deepEqual([store().get('mine').scrolled, store().get('mine').hinted], ['b', true])
    // The same for a copy of the picture that the store writing it does not hold.
    const copy = shot({ id: 'mine' })
    store().noteHint(copy)
    assert.deepEqual([copy.scrolled, store().get('mine').scrolled], ['b', 'b'])

    // Another process writes between this one's read and its rename: this one starts over, and both changes are in the file.
    const line = store()
    io.afterRead = () => { line.add(shot({ id: 'theirs', caller: 'b', window: 8 })) }
    server.add(shot({ id: 'next' }))
    assert.equal(io.afterRead, undefined, 'the other process wrote in between')
    assert.deepEqual(['mine', 'theirs', 'next'].map(id => store().get(id).id), ['mine', 'theirs', 'next'])
    // The same for a scroll mark: the picture the other process added in between is marked too.
    io.afterRead = () => { line.add(shot({ id: 'late', caller: 'b' })) }
    assert.deepEqual(server.noteScroll(7, 'a').sort(), ['late', 'next'])
    assert.deepEqual(['next', 'late', 'theirs'].map(id => store().get(id).scrolled), ['a', 'a', undefined])
  } finally { io.restore(); rmSync(dir, { recursive: true, force: true }) }
})

test('a window shot maps pixels to window points and survives a move', () => {
  assert.deepEqual(windowPoint(shot(), { shot: 's1', x: 200, y: 100 }, win), { x: 100, y: 50 })
  const moved = { window: 7, frame: { ...win.frame, x: 900, y: 700 } }
  assert.deepEqual(windowPoint(shot(), { shot: 's1', x: 800, y: 600 }, moved), { x: 400, y: 300 })
})

test('a partial window shot offsets by where it starts inside the window', () => {
  const partial = shot({ frame: { x: 150, y: 80, width: 350, height: 270 }, windowFrame: win.frame, size: { width: 700, height: 540 } })
  assert.deepEqual(windowPoint(partial, { shot: 's1', x: 0, y: 0 }, win), { x: 50, y: 30 })
})

test('stale and mismatched shots are refused', () => {
  const p = { shot: 's1', x: 10, y: 10 }
  assert.throws(() => windowPoint(shot(), p, { window: 7, frame: { ...win.frame, width: 500 } }), refused('stale_shot'))
  assert.throws(() => windowPoint(shot({ generation: 1 }), p, win, 0, 2), refused('stale_shot'))
  assert.throws(() => windowPoint(shot(), p, win, 1_001), refused('stale_shot'))
  assert.throws(() => windowPoint(shot(), p, { ...win, window: 8 }), refused('bad_point'))
  // A picture of another window is the wrong picture, not a stale one, even when this window was used since.
  assert.throws(() => windowPoint(shot(), p, { ...win, window: 8 }, 1_001), refused('bad_point'))
  assert.deepEqual(windowPoint(shot({ generation: 1 }), p, win, 1_000, 1), { x: 5, y: 5 })
})

test('points outside the image are refused', () => {
  for (const [x, y] of [[-1, 0], [801, 0], [0, 601], [Number.NaN, 0], [0, Number.POSITIVE_INFINITY]] as const) {
    assert.throws(() => windowPoint(shot(), { shot: 's1', x, y }, win), refused('bad_point'))
  }
})

test('a display shot maps through global points and must land inside the window', () => {
  const display = shot({ kind: 'display', window: undefined, display: 1, frame: { x: 0, y: 0, width: 1000, height: 800 }, size: { width: 2000, height: 1600 } })
  assert.deepEqual(windowPoint(display, { shot: 's1', x: 300, y: 200 }, win), { x: 50, y: 50 })
  assert.throws(() => windowPoint(display, { shot: 's1', x: 10, y: 10 }, win), refused('bad_point'))
})

test('a shot of a page says so, through the file too, and its pixels are never read as a real window\'s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-page-shot-'))
  try {
    const file = join(dir, 'shots.json')
    // A page 400 by 300 as window -1, looked at over DevTools: the image is the page and nothing else.
    const view = { window: -1, frame: { x: 0, y: 0, width: 400, height: 300 } }
    const taken = new Shots({ path: file, now: () => 1_000 })
    taken.add(shot({ id: 'p1', window: -1, frame: view.frame, page: true }))
    taken.add(shot({ id: 'w1' }))
    const later = new Shots({ path: file, now: () => 1_000 })
    assert.deepEqual([later.get('p1').page, later.get('w1').page], [true, undefined])
    assert.deepEqual(windowPoint(later.get('p1'), { shot: 'p1', x: 200, y: 100 }, view), { x: 100, y: 50 }, 'in a virtual window a page point is a window point')
    // Bound to a real window the page starts below the toolbar, so the same pixels would land too low.
    assert.throws(() => windowPoint(shot({ page: true }), { shot: 's1', x: 200, y: 100 }, win), (error: unknown) => refused('bad_point')(error) && /of the page in window 7/.test((error as Error).message))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a rectangle in shot pixels becomes window points, through the shot\'s scale and the corner it starts at', () => {
  const region = (x: number, y: number, width: number, height: number) => ({ shot: 's1', x, y, width, height })
  assert.deepEqual(windowRegion(shot(), region(200, 100, 300, 80), win), { x: 100, y: 50, width: 150, height: 40 })
  // The window moved since: a window shot is in the window's own points, so the rectangle is where it was.
  assert.deepEqual(windowRegion(shot(), region(0, 0, 800, 600), { window: 7, frame: { ...win.frame, x: 900, y: 700 } }), { x: 0, y: 0, width: 400, height: 300 })
  // A crop of a crop: the first one starts 50,30 into the window and is drawn at 3 pixels a point.
  const crop = shot({ frame: { x: 150, y: 80, width: 200, height: 100 }, windowFrame: win.frame, scale: 3, size: { width: 600, height: 300 } })
  assert.deepEqual(windowRegion(crop, region(30, 60, 150, 90), win), { x: 60, y: 50, width: 50, height: 30 })
  // A picture scaled down, as a look of a wide window is: 0.8 pixels a point.
  const wide = shot({ frame: { x: 0, y: 0, width: 1600, height: 1000 }, scale: 0.8, size: { width: 1280, height: 800 } })
  assert.deepEqual(windowRegion(wide, region(640, 400, 320, 160), { window: 7, frame: wide.frame }), { x: 800, y: 500, width: 400, height: 200 })
})

test('a rectangle is held to the checks a point is, cut at the image\'s edge, and refused when none of it is in the image', () => {
  const r = { shot: 's1', x: 10, y: 10, width: 100, height: 50 }
  assert.throws(() => windowRegion(shot(), r, { window: 7, frame: { ...win.frame, width: 500 } }), refused('stale_shot'))
  assert.throws(() => windowRegion(shot({ generation: 1 }), r, win, 0, 2), refused('stale_shot'))
  assert.throws(() => windowRegion(shot(), r, win, 1_001), refused('stale_shot'))
  assert.throws(() => windowRegion(shot(), r, { ...win, window: 8 }), refused('bad_point'))
  // The helper cuts a crop at the window's edge. A rectangle that runs past the image is cut at the image the same way.
  assert.deepEqual(windowRegion(shot(), { shot: 's1', x: 700, y: 500, width: 400, height: 400 }, win), { x: 350, y: 250, width: 50, height: 50 })
  assert.deepEqual(windowRegion(shot(), { shot: 's1', x: -20, y: -10, width: 120, height: 110 }, win), { x: 0, y: 0, width: 50, height: 50 })
  for (const [x, y, width, height] of [[800, 0, 10, 10], [0, 600, 10, 10], [-50, 0, 50, 10], [0, 0, 0, 10], [0, 0, 10, -5], [Number.NaN, 0, 10, 10], [0, 0, Number.POSITIVE_INFINITY, 10]] as const) {
    assert.throws(() => windowRegion(shot(), { shot: 's1', x, y, width, height }, win), (e: unknown) => refused('bad_point')(e) && /shot s1 \(800x600\)/.test((e as Error).message), `${x},${y} ${width}x${height}`)
  }
  // A display shot goes through global points, and both corners must be in the window.
  const display = shot({ kind: 'display', window: undefined, display: 1, frame: { x: 0, y: 0, width: 1000, height: 800 }, size: { width: 2000, height: 1600 } })
  assert.deepEqual(windowRegion(display, { shot: 's1', x: 300, y: 200, width: 200, height: 100 }, win), { x: 50, y: 50, width: 100, height: 50 })
  assert.throws(() => windowRegion(display, { shot: 's1', x: 10, y: 10, width: 400, height: 400 }, win), refused('bad_point'))
})

test('globalRegion converts a pixel rectangle to global points', () => {
  assert.deepEqual(globalRegion(shot(), { x: 20, y: 40, width: 100, height: 50 }), { x: 110, y: 70, width: 50, height: 25 })
})

test('a window rectangle maps back to whole pixels of a shot, the way a pixel rectangle maps to the window', () => {
  assert.deepEqual(windowRegion(shot(), { shot: 's1', x: 20, y: 40, width: 100, height: 50 }, win), { x: 10, y: 20, width: 50, height: 25 })
  assert.deepEqual(shotRegion(shot(), { x: 10, y: 20, width: 50, height: 25 }, win), { x: 20, y: 40, width: 100, height: 50 })
  // A shot of part of the window starts that far into it, both ways.
  const partial = shot({ frame: { x: 150, y: 80, width: 350, height: 270 }, windowFrame: win.frame, size: { width: 700, height: 540 } })
  assert.deepEqual(windowRegion(partial, { shot: 's1', x: 0, y: 0, width: 700, height: 540 }, win), { x: 50, y: 30, width: 350, height: 270 })
  assert.deepEqual(shotRegion(partial, { x: 60, y: 40, width: 30, height: 12 }, win), { x: 20, y: 20, width: 60, height: 24 })
  // A display shot goes through global points.
  const display = shot({ kind: 'display', window: undefined, display: 1, frame: { x: 0, y: 0, width: 1000, height: 800 }, size: { width: 2000, height: 1600 } })
  assert.deepEqual(windowRegion(display, { shot: 's1', x: 300, y: 200, width: 100, height: 40 }, win), { x: 50, y: 50, width: 50, height: 20 })
  assert.deepEqual(shotRegion(display, { x: 50, y: 50, width: 50, height: 20 }, win), { x: 300, y: 200, width: 100, height: 40 })
  // In an image at half size each edge rounds on its own, and a sliver keeps one pixel.
  const half = shot({ scale: 0.5, size: { width: 200, height: 150 } })
  assert.deepEqual(shotRegion(half, { x: 201, y: 41, width: 39, height: 15 }, win), { x: 101, y: 21, width: 19, height: 7 })
  assert.deepEqual(shotRegion(half, { x: 10, y: 10, width: 0.4, height: 0.4 }, win), { x: 5, y: 5, width: 1, height: 1 })
})
