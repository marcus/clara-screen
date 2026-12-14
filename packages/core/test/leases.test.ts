import assert from 'node:assert/strict'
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

test('endCaller with stopped refuses its waits as stopped', async () => {
  const { leases } = setup()
  await leases.acquire(1, ana)
  const waiting = leases.acquire(1, ben, 5_000)
  leases.endCaller('b', 'stopped')
  await assert.rejects(waiting, refused('stopped'))
  assert.ok(leases.holds(1, 'a'))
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
  const shots = new Shots({ max: 2, keepMs: 100 })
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
