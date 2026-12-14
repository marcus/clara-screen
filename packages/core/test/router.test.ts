import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CapabilityRegistry, CdpBackend, VlaBackend, refusalFromHelper } from '../src/capabilities/index.ts'
import type { CdpLocated, CdpQuery, HelperEvent, HelperPort, HelperReply, HelperState } from '../src/capabilities/index.ts'
import { readMenuBar } from './menu-bar.ts'
import { pointerModel } from './pointer-model.ts'
import { Leases } from '../src/leases.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import type { PolicyConfig } from '../src/policy/index.ts'
import { AUTO_ROUTES, DesktopSession, IntentRouter, describeIntent, describeTarget } from '../src/router/index.ts'
import type { SessionOptions } from '../src/router/index.ts'
import type { CheckedRoute } from '../src/router/router.ts'
import { ScreenRefusal, nearestKey, refuseUnknownKeys } from '../src/types.ts'
import type { ApprovalRequest, AuditEntry, Caller } from '../src/types.ts'

const refusal = (code: string) => (error: unknown) => error instanceof ScreenRefusal && error.code === code
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const MAIL = 11, NOTES = 12, VAULT = 13, SETTINGS = 14, NAMELESS = 15
const alice: Caller = { id: 'agent-a', name: 'Agent A', colour: '#e55' }
const bob: Caller = { id: 'agent-b', name: 'Agent B', colour: '#55e' }

const TREE = [
  'e1 AXWindow "Inbox"',
  '  e3 AXButton "Save" press 10,20 80x24',
  '  e5 AXTextField "Subject" value="" 10,60 300x24',
  '  e7 AXScrollArea "Messages" 0,100 800x500',
  '    e8 AXStaticText "Message 1"',
].join('\n')

/** A desktop that is not there: windows, trees and acts are scripted, and everything asked of it is remembered. */
class Desktop implements HelperPort {
  calls: { op: string; fields: Record<string, any> }[] = []
  hello: Record<string, unknown> = { helper_version: '1.0.0', grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { skylight_post: true } }
  windows: Record<string, unknown>[] = [
    { window: MAIL, pid: 1, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true },
    { window: NOTES, pid: 2, bundle: 'com.apple.Notes', app: 'Notes', title: 'Notes', frame: { x: 100, y: 100, width: 600, height: 400 }, onscreen: true },
    { window: VAULT, pid: 3, bundle: 'com.1password.1password', app: '1Password', title: 'Vault', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true },
    { window: SETTINGS, pid: 4, bundle: 'com.apple.systempreferences', app: 'System Settings', title: 'Privacy', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true },
    { window: NAMELESS, pid: 5, bundle: '', app: 'tool', title: '', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true },
  ]
  tree: string | ((window: number) => string) = TREE
  /** The app's whole menu bar, as the helper prints it. A function is asked at every read. */
  menubar: string | (() => string) = 'm1 AXMenuBarItem "File"\n  m2 AXMenu "File"\n    m5 AXMenuItem "Export"\n      m6 AXMenu "Export"\n        m8 AXMenuItem "PNG"'
  /** Decides each act: return a reply, or throw a refusal. */
  onAct: (fields: Record<string, any>) => HelperReply = fields => ({ method_used: fields.method ?? 'auto' })
  /** Decides each lease the helper is told about: return a reply, or throw a refusal (a person saying no to the foreground). */
  onLease: (fields: Record<string, any>) => HelperReply = () => ({})
  actDelayMs = 0
  running = new Map<number, number>()
  maxTogether = 0
  maxPerWindow = 0
  maxForeground = 0
  private foregroundNow = 0
  private listeners = new Set<(e: HelperEvent) => void>()
  private seq = 0

  async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    this.calls.push({ op, fields })
    const f = fields as Record<string, any>
    switch (op) {
      case 'hello': return this.hello
      case 'windows': if (this.hello.locked) throw new ScreenRefusal('locked', 'the screen is locked or asleep'); return { windows: this.windows }
      case 'ax_tree': {
        const text = f.menubar ? (typeof this.menubar === 'function' ? this.menubar() : this.menubar) : typeof this.tree === 'function' ? this.tree(f.window) : this.tree
        // A menu path reads the bar a level at a time: its own items, then what is under one of them.
        if (f.menubar && (f.ref !== undefined || f.max_depth !== undefined)) return { ...readMenuBar(text, f), generation: 1 }
        // Like the helper: a query keeps the lines that contain it.
        const lines = f.query ? text.split('\n').filter(l => l.toLowerCase().includes(String(f.query).toLowerCase())) : text.split('\n')
        return { text: lines.join('\n'), refs: lines.length, truncated: false, window: f.window, generation: 1 }
      }
      case 'capture': return { path: `/tmp/shot-${f.target.window}.jpg`, size: { width: 1600, height: 1200 }, scale: 2, frame: this.windows.find(w => w.window === f.target.window)!.frame, window: f.target.window, generation: 1 }
      case 'stream_start': return { roi: f.roi, stream: `S${f.window}`, window: f.window, frame: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600, fps: 15 }
      case 'stream_frame': return { stream: f.stream, seq: ++this.seq, ts_ms: this.seq, width: 800, height: 600, jpeg_base64: '/9j/2Q==' }
      case 'lease_set': return this.onLease(f)
      case 'act': {
        const fg = f.method === 'foreground'
        this.running.set(f.window, (this.running.get(f.window) ?? 0) + 1)
        if (fg) this.foregroundNow += 1
        this.maxPerWindow = Math.max(this.maxPerWindow, this.running.get(f.window)!)
        this.maxTogether = Math.max(this.maxTogether, [...this.running.values()].reduce((a, b) => a + b, 0))
        this.maxForeground = Math.max(this.maxForeground, this.foregroundNow)
        try {
          if (this.actDelayMs) await sleep(this.actDelayMs)
          return this.onAct(f)
        } finally {
          this.running.set(f.window, this.running.get(f.window)! - 1)
          if (fg) this.foregroundNow -= 1
        }
      }
      default: return {}
    }
  }
  state(): HelperState { return { connected: true, socket: 'memory', hello: this.hello } }
  onEvent(listener: (e: HelperEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  emit(event: HelperEvent): void { for (const l of this.listeners) l(event) }
  of(op: string): Record<string, any>[] { return this.calls.filter(c => c.op === op).map(c => c.fields) }
  acts(): string[] { return this.of('act').map(a => `${a.act}:${a.method}`) }
  /** Only the named methods work; the rest are refused the way the helper would. */
  only(...methods: string[]): void {
    this.onAct = f => {
      if (methods.includes(f.method)) return { method_used: f.method }
      throw new ScreenRefusal(f.method === 'event' ? 'needs_foreground' : 'unavailable', `${f.act} by ${f.method} had no effect`, { retryable: f.method === 'event' })
    }
  }
}

/** A page whose answers are scripted. Methods are replaced on a real CdpBackend, so the router sees the real type. */
function fakePage(script: { locate?: (q: CdpQuery) => CdpLocated | undefined; visibleAfter?: number; stuck?: boolean; present?: boolean; bundle?: string } = {}) {
  const log: string[] = []
  let wheels = 0
  const at = (x: number, y: number): CdpLocated => ({ x, y, frame: { x, y, width: 0, height: 0 } })
  const cdp = Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: script.bundle ?? 'com.google.Chrome', title: 'Board', webSocket: () => { throw new Error('the fake page has no socket') } }), {
    locate: async (q: CdpQuery) => { const found = script.locate ? script.locate(q) : q.point ? at(q.point.x, q.point.y) : at(100, 50); log.push(`locate ${q.selector ?? q.name ?? q.text ?? 'point'}${found ? '' : ' (none)'}`); return found },
    click: async (x: number, y: number) => { log.push(`click ${x},${y}`) },
    drag: async (from: { x: number; y: number }, to: { x: number; y: number }) => { log.push(`drag ${from.x},${from.y}>${to.x},${to.y}`) },
    focus: async (q: CdpQuery) => { const found = script.locate ? script.locate(q) : at(1, 1); log.push(`focus ${q.selector ?? q.name ?? q.text}${found ? '' : ' (none)'}`); return Boolean(found) },
    insertText: async (text: string) => { log.push(`insert ${text}`) },
    key: async (key: string) => { log.push(`key ${key}`) },
    wheel: async (_x: number, _y: number, _dx: number, dy: number) => { wheels += 1; log.push(`wheel ${dy}`) },
    textState: async () => ({ present: script.present ?? false, visible: script.visibleAfter !== undefined && wheels >= script.visibleAfter, scrollTop: script.stuck ? 0 : wheels * 400, scrollLeft: 0, x: 640, y: 400 }),
    viewport: async () => ({ width: 1280, height: 800, scale: 1 }),
    pageInfo: async () => ({ title: 'Board', url: 'https://kanban.example/' }),
    screenshot: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    evaluate: async () => 'button "Save" 10,10 80x24\nlink "Help" 10,40 40x16',
    mouse: async (type: string, x: number, y: number) => { log.push(`${type} ${x},${y}`) },
    blocker: async () => undefined,
    send: async (method: string) => { log.push(`send ${method}`); return { ok: true } },
  })
  return { cdp, log }
}

function setup(options: { vla?: VlaBackend; page?: CdpBackend; window?: number } = {}) {
  const desktop = new Desktop()
  const registry = new CapabilityRegistry({ helper: desktop, ...(options.vla ? { vla: options.vla } : {}) })
  if (options.page) registry.attachCdp(options.page, { window: options.window ?? MAIL })
  return { desktop, registry, router: new IntentRouter(registry, { scrollSettleMs: 0, focusSettleMs: 0 }) }
}

function sessionFor(options: Partial<SessionOptions> & { config?: PolicyConfig; vla?: VlaBackend; page?: CdpBackend } = {}) {
  const { config, vla, page, ...rest } = options
  const { desktop, registry } = setup({ ...(vla ? { vla } : {}), ...(page ? { page } : {}) })
  const audit: AuditEntry[] = []
  const session = new DesktopSession({ registry, userActive: () => false, audit: { record: e => { audit.push(e) } }, ...(config ? { policy: config } : {}), ...rest })
  return { desktop, registry, session, audit }
}

// Routing: click

test('the auto routes are the documented ones', () => {
  assert.deepEqual(AUTO_ROUTES.click, ['ax', 'cdp', 'vla', 'window_event', 'foreground'])
  assert.deepEqual(AUTO_ROUTES.drag, ['cdp', 'vla+cdp', 'vla+foreground', 'foreground'])
  assert.deepEqual(AUTO_ROUTES.menu, ['ax', 'vla', 'foreground'])
  assert.deepEqual(AUTO_ROUTES.set_field, ['ax', 'cdp', 'window_event', 'foreground'])
  assert.deepEqual(AUTO_ROUTES.choose, ['ax', 'foreground'], 'the helper picks the quiet way itself; only a menu that must open needs the foreground')
  assert.deepEqual(AUTO_ROUTES.scroll_until, ['ax', 'cdp', 'window_event', 'foreground'])
  assert.equal(AUTO_ROUTES.drag.includes('window_event'), false, 'a drag never goes through background events')
  const { router } = setup()
  assert.deepEqual(router.plan({ verb: 'drag', strategy: 'vla' }), ['vla+cdp', 'vla+foreground'])
  assert.deepEqual(router.plan({ verb: 'click', strategy: 'event' }), ['window_event'])
  assert.deepEqual(router.plan({ verb: 'drag', strategy: 'event' }), [])
  assert.deepEqual(router.plan({ verb: 'scroll_until', strategy: 'vla' }), ['vla'])
  assert.equal(describeTarget({ name: 'Save', role: 'AXButton' }), 'the "Save" button')
  assert.equal(describeTarget('Buy milk'), '"Buy milk"')
  assert.equal(describeTarget({ point: { x: 1, y: 2 } }), undefined)
})

test('click takes the first route that works: accessibility when the element is in the tree', async () => {
  const { model, vla } = pointerModel()
  const { desktop, router } = setup({ vla, page: fakePage().cdp })
  const result = await router.click(MAIL, { name: 'Save', role: 'button' })
  assert.equal(result.ok, true)
  assert.equal(result.backendUsed, 'ax')
  assert.deepEqual(result.triedBackends, ['ax'])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(desktop.of('act'), [{ act: 'press', window: MAIL, target: { ref: 'e3' }, method: 'ax' }])
  assert.equal(result.detail?.ref, 'e3')
  assert.ok(result.elapsedMs >= 0)
  assert.equal(model.connections, 0, 'the pointer model is not even asked when an earlier route works')
})

test('a changed title or a window above the app only unsettles a click whose verdict rests on nothing nearer', async () => {
  const { session, desktop } = sessionFor()
  const click = async (reply: HelperReply, button?: 'right') => {
    desktop.onAct = () => ({ method_used: 'event', effect: 'changed', ...reply })
    return session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 3, y: 5 } }, method: 'event', ...(button ? { button } : {}) })
  }
  const told = (r: { effect?: string; incidentalChange?: true; basis?: string[] }) => [r.effect, r.incidentalChange ?? false, r.basis ?? null]
  // A helper that names nothing is doubted as before.
  assert.deepEqual(told(await click({ chrome_opened: [92] })), ['unknown', true, null])
  assert.deepEqual(told(await click({ window_title: '* Timetable' })), ['unknown', true, null])
  // The picture around the point changed too, or the keyboard moved: the click reached something.
  assert.deepEqual(told(await click({ chrome_opened: [92], basis: ['pixels', 'chrome'] })), ['changed', false, ['pixels', 'chrome']])
  assert.deepEqual(told(await click({ window_title: '* Timetable', basis: ['pixels'] })), ['changed', false, ['pixels']])
  assert.deepEqual(told(await click({ chrome_closed: [92], basis: ['chrome', 'focus'] })), ['changed', false, ['chrome', 'focus']])
  assert.deepEqual(told(await click({ window_title: '* Timetable', basis: ['title'] })), ['changed', false, ['title']])
  // A dialog of the app's own is a window above the app layer and one of its windows: the click raised it.
  assert.deepEqual(told(await click({ chrome_opened: [92], basis: ['chrome', 'windows'] })), ['changed', false, ['chrome', 'windows']])
  // Only a window above the app, or only the picture away from the point beside a new title: still elsewhere.
  assert.deepEqual(told(await click({ chrome_opened: [92], basis: ['chrome'] })), ['unknown', true, ['chrome']])
  assert.deepEqual(told(await click({ window_title: '* Timetable', basis: ['window_pixels'] })), ['unknown', true, ['window_pixels']])
  assert.deepEqual(told(await click({ chrome_opened: [92], basis: ['window_pixels', 'chrome'] })), ['unknown', true, ['window_pixels', 'chrome']])
  // Without a title or a window above the app in play, the picture of the window stands, as it always has.
  assert.deepEqual(told(await click({ basis: ['window_pixels'] })), ['changed', false, ['window_pixels']])
  // A right click is for the menu it opens.
  assert.deepEqual(told(await click({ chrome_opened: [92], basis: ['chrome'] }, 'right')), ['changed', false, ['chrome']])
  await session.close()

  // An intent carries the basis in its detail, and the same rule.
  const { desktop: d, router } = setup()
  d.onAct = () => ({ method_used: 'ax', effect: 'changed', window_title: 'Fares', basis: ['state'] })
  const pressed = await router.click(MAIL, { name: 'Save', role: 'button' })
  assert.deepEqual([pressed.ok, pressed.detail?.effect, pressed.detail?.basis, pressed.detail?.incidentalChange], [true, 'changed', ['state'], undefined])
  d.onAct = () => ({ method_used: 'ax', effect: 'changed', chrome_opened: [92], basis: ['chrome'] })
  const elsewhere = await router.click(MAIL, { name: 'Save', role: 'button' })
  assert.deepEqual([elsewhere.detail?.effect, elsewhere.detail?.basis, elsewhere.detail?.incidentalChange], ['unknown', ['chrome'], true])
})

test('a click that tried more than one way says which, and one that left the control closed goes on to the next route', async () => {
  const { desktop, router } = setup()
  // The helper pressed the control, saw it still closed, and opened it with focus plus its key.
  desktop.onAct = () => ({ method_used: 'ax_focus_key', effect: 'changed', tried: [{ method: 'ax', result: 'still_closed' }] })
  const keyed = await router.click(MAIL, { name: 'Save', role: 'button' })
  assert.deepEqual([keyed.ok, keyed.backendUsed, keyed.detail?.methodUsed, keyed.detail?.effect, keyed.detail?.tried], [true, 'ax', 'ax_focus_key', 'changed', [{ method: 'ax', result: 'still_closed' }]])
  assert.deepEqual(desktop.acts(), ['press:ax'])

  // Nothing opened it through accessibility, nor by a background pointer event. Each refusal is a known miss, so
  // the next route gets its turn, and the real pointer opens it.
  const closed = (error: string, tried: { method: string; result: string }[]) =>
    refusalFromHelper({ error, detail: 'button "Save" still reads closed', retryable: false, reason: 'still_closed', tried })
  const b = setup()
  b.desktop.onAct = f => {
    if (f.method === 'ax') throw closed('failed', [{ method: 'ax', result: 'still_closed' }, { method: 'ax_focus_key', result: 'still_closed' }])
    if (f.method === 'event') throw closed('needs_foreground', [{ method: 'event', result: 'still_closed' }])
    return { method_used: 'foreground', effect: 'changed' }
  }
  const front = await b.router.click(MAIL, { name: 'Save', role: 'button' })
  assert.deepEqual([front.ok, front.backendUsed, front.triedBackends], [true, 'foreground', ['ax', 'window_event', 'foreground']])
  assert.deepEqual(front.attempts.map(a => a.code ?? 'ok'), ['unavailable', 'needs_foreground', 'ok'])
  assert.deepEqual(b.desktop.acts(), ['press:ax', 'click:event', 'click:foreground'])

  // With only the background allowed, the intent ends on the last refusal, which still names what was tried.
  const c = setup()
  c.desktop.onAct = b.desktop.onAct
  const stuck = await c.router.click(MAIL, { name: 'Save', role: 'button' }, { strategy: 'event' })
  assert.deepEqual([stuck.ok, stuck.error?.code, stuck.error?.retryable, stuck.error?.detail?.reason, stuck.error?.detail?.tried],
    [false, 'needs_foreground', false, 'still_closed', [{ method: 'event', result: 'still_closed' }]])

  // With a postcondition the intent checks it and stops, as after any input that was delivered.
  const d = sessionFor()
  d.desktop.onAct = b.desktop.onAct
  const checked = await d.session.intent(alice, { window: MAIL, verb: 'click', target: 'Save', expect: { ax: { role: 'button', exactName: 'Save', focused: true }, waitMs: 0 } })
  assert.deepEqual([checked.ok, checked.triedBackends, checked.verification?.outcome, checked.error?.detail?.reason, d.desktop.acts()],
    [false, ['ax'], 'failed', 'still_closed', ['press:ax']])
  await d.session.close()
})

test('click with Dexter healthy falls back ax > cdp > vla, and past it to events and the foreground when the model fails too', async () => {
  const { model, vla } = pointerModel()
  const { cdp, log } = fakePage({ locate: () => undefined })
  const { desktop, router } = setup({ vla, page: cdp })
  const viaModel = await router.click(MAIL, { name: 'Archive', role: 'button' })
  assert.equal(viaModel.ok, true)
  assert.equal(viaModel.backendUsed, 'vla')
  assert.deepEqual(viaModel.triedBackends, ['ax', 'cdp', 'vla'])
  assert.deepEqual(viaModel.attempts.map(a => [a.backend, a.ok, a.code ?? null]), [['ax', false, 'not_found'], ['cdp', false, 'not_found'], ['vla', true, null]])
  assert.deepEqual(model.instructions, ['Click the "Archive" button'])
  assert.deepEqual(log, ['locate Archive (none)', 'mouseMoved 640,400', 'mouseMoved 640,400', 'mousePressed 640,400', 'mouseMoved 640,400', 'mouseReleased 640,400'], 'the model drove the page, since one is attached')
  assert.equal(desktop.of('act').length, 0)

  // A model that never lets go: its attempt times out and the click goes on to events, then the real pointer.
  const stuck = pointerModel({ rows: () => [[0.5, 0.5, 0, 0, 0]] })
  const b = setup({ vla: stuck.vla })
  b.desktop.only('foreground')
  const viaForeground = await b.router.click(MAIL, { point: { x: 40, y: 30 }, description: 'the red dot' }, { timeoutMs: 30, trace: true })
  assert.equal(viaForeground.ok, true)
  assert.equal(viaForeground.backendUsed, 'foreground')
  assert.deepEqual(viaForeground.triedBackends, ['vla', 'window_event', 'foreground'])
  assert.deepEqual(viaForeground.attempts.map(a => a.code ?? 'ok'), ['timeout', 'needs_foreground', 'ok'])
  const timedOut = viaForeground.attempts[0].vla![0]
  assert.equal(timedOut.outcome, 'timeout')
  assert.equal(timedOut.trace?.length, timedOut.telemetry.observationsSent)
  assert.deepEqual(viaForeground.skipped.map(s => s.backend), ['ax', 'cdp'], 'a bare point is nothing accessibility can aim at, and no page is attached')
  assert.deepEqual(b.desktop.acts(), ['click:event', 'click:foreground'])
  assert.deepEqual(stuck.model.instructions, ['Click the red dot'])
})

test('click with Dexter offline or unconfigured silently skips the model and falls back to events', async () => {
  for (const [label, vla, reason] of [
    ['offline', pointerModel({ down: true }), /not reachable \(unreachable\)/],
    ['unconfigured', { model: undefined, vla: new VlaBackend() }, /no pointer model endpoint is configured/],
    ['absent', { model: undefined, vla: undefined }, /no pointer model endpoint is configured/],
  ] as const) {
    const { cdp } = fakePage({ locate: () => undefined })
    const { desktop, router } = setup({ ...(vla.vla ? { vla: vla.vla } : {}), page: cdp })
    desktop.tree = 'e1 AXWindow "Inbox"'
    const t0 = Date.now()
    const result = await router.click(MAIL, { name: 'Archive', point: { x: 40, y: 30 } })
    assert.equal(result.ok, true, label)
    assert.equal(result.backendUsed, 'window_event', label)
    assert.deepEqual(result.triedBackends, ['ax', 'cdp', 'window_event'], label)
    assert.deepEqual(result.skipped.map(s => s.backend), ['vla'], label)
    assert.match(result.skipped[0]!.reason, reason, label)
    assert.equal(result.error, undefined, label)
    assert.ok(Date.now() - t0 < 1_000, `${label}: no waiting on a model that is not there`)
    assert.deepEqual(desktop.acts(), ['click:event'], label)
    if (vla.model) {
      // The breaker is open now: a second intent does not try the endpoint again.
      const attempts = vla.model.attempts
      assert.equal(attempts, 1, label)
      const again = await router.click(MAIL, { name: 'Archive', point: { x: 40, y: 30 } })
      assert.equal(again.backendUsed, 'window_event')
      assert.match(again.skipped[0]!.reason, /circuit_open/)
      assert.equal(vla.model.attempts, 1)
    }
  }
})

test('an explicit strategy pins the route; vla with no model reachable is a structured vla_unavailable', async () => {
  for (const vla of [pointerModel({ down: true }).vla, new VlaBackend(), undefined]) {
    const { desktop, router } = setup(vla ? { vla } : {})
    const result = await router.click(MAIL, { name: 'Save' }, { strategy: 'vla' })
    assert.equal(result.ok, false)
    assert.equal(result.error?.code, 'vla_unavailable')
    assert.deepEqual(result.triedBackends, [])
    assert.deepEqual(result.skipped.map(s => s.backend), ['vla'])
    assert.equal(result.backendUsed, undefined)
    assert.equal(desktop.of('act').length, 0, 'nothing else is tried in its place')
    const drag = await router.drag(MAIL, 'Buy milk', 'Done', { strategy: 'vla' })
    assert.equal(drag.error?.code, 'vla_unavailable')
    assert.deepEqual(drag.triedBackends, [])
  }

  const { model, vla } = pointerModel()
  const { desktop, router } = setup({ vla })
  const pinned = await router.click(MAIL, { name: 'Save' }, { strategy: 'vla', hint: 'Click the blue Save button' })
  assert.deepEqual([pinned.ok, pinned.backendUsed, pinned.triedBackends], [true, 'vla', ['vla']])
  assert.deepEqual(model.instructions, ['Click the blue Save button'])
  // The model drove the window through a stream and background events.
  assert.deepEqual(desktop.acts(), ['click:event'])
  assert.equal(desktop.of('stream_start').length, 1)
  assert.equal(desktop.of('stream_stop').length, 1)

  desktop.calls = []
  desktop.only('foreground')
  const ax = await router.click(MAIL, { name: 'Save' }, { strategy: 'ax' })
  assert.deepEqual([ax.ok, ax.triedBackends, ax.error?.code], [false, ['ax'], 'unavailable'], 'no fallback from a pinned route')
  const event = await router.click(MAIL, { name: 'Save' }, { strategy: 'event' })
  assert.deepEqual([event.ok, event.triedBackends, event.error?.code, event.error?.retryable], [false, ['window_event'], 'needs_foreground', true])
  const foreground = await router.click(MAIL, { name: 'Save' }, { strategy: 'foreground', button: 'right' })
  assert.deepEqual([foreground.ok, foreground.backendUsed], [true, 'foreground'])
  assert.deepEqual(desktop.of('act').at(-1), { window: MAIL, act: 'click', target: { ref: 'e3' }, button: 'right', method: 'foreground' })
  const cdp = await router.click(MAIL, { name: 'Save' }, { strategy: 'cdp' })
  assert.deepEqual([cdp.ok, cdp.triedBackends, cdp.error?.code], [false, [], 'unavailable'])
  assert.match(cdp.error!.message, /no DevTools target/)
})

test('a request with nothing to aim at is refused before any backend is touched', async () => {
  const { desktop, router } = setup()
  assert.equal((await router.click(MAIL, {})).error?.code, 'bad_request')
  assert.equal((await router.drag(MAIL, 'Card', {})).error?.code, 'bad_request')
  assert.equal((await router.menu(MAIL, [])).error?.code, 'bad_request')
  assert.equal((await router.setField(MAIL, {}, 'x')).error?.code, 'bad_request')
  assert.equal((await router.scrollUntil(MAIL, undefined, ' ')).error?.code, 'bad_request')
  assert.equal((await router.run({ verb: 'click', window: 1.5, target: 'Save' })).error?.code, 'bad_request')
  assert.equal(desktop.calls.length, 0)
})

// Routing: drag

test('drag goes cdp > vla+cdp > vla+foreground > foreground and never through background events', async () => {
  // A page is attached and the model is healthy: DevTools first.
  const healthy = pointerModel({ rows: () => [[0.1, 0.1, 0, 0, 0], [0.1, 0.1, 1, 0, 0], [0.8, 0.8, 1, 0, 0], [0.8, 0.8, 0, 0, 0]] })
  const page = fakePage()
  const a = setup({ vla: healthy.vla, page: page.cdp })
  const direct = await a.router.drag(MAIL, { selector: '#card' }, { selector: '#done' })
  assert.deepEqual([direct.ok, direct.backendUsed, direct.triedBackends], [true, 'cdp', ['cdp']])
  assert.deepEqual(page.log, ['locate #card', 'locate #done', 'drag 100,50>100,50'])

  // The page cannot find the ends: the model drags in the page.
  const blind = fakePage({ locate: () => undefined })
  const b = setup({ vla: healthy.vla, page: blind.cdp })
  const viaModel = await b.router.drag(MAIL, 'Buy milk', 'Done')
  assert.deepEqual([viaModel.ok, viaModel.backendUsed, viaModel.triedBackends], [true, 'vla+cdp', ['cdp', 'vla+cdp']])
  assert.deepEqual(healthy.model.instructions, ['Drag "Buy milk" to "Done"'])
  assert.deepEqual(blind.log.filter(l => l.startsWith('mousePressed') || l.startsWith('mouseReleased')), ['mousePressed 128,80', 'mouseReleased 1024,640'])
  assert.equal(b.desktop.of('act').length, 0)

  // No page: the model drags with the real pointer.
  const c = setup({ vla: healthy.vla })
  const real = await c.router.drag(MAIL, 'Buy milk', 'Done')
  assert.deepEqual([real.ok, real.backendUsed, real.triedBackends], [true, 'vla+foreground', ['vla+foreground']])
  assert.deepEqual(real.skipped.map(s => s.backend), ['cdp', 'vla+cdp'])
  assert.deepEqual(c.desktop.acts(), ['drag:foreground'])

  // No page and no model: straight to the foreground, with one attempt.
  for (const vla of [pointerModel({ down: true }).vla, undefined]) {
    const d = setup(vla ? { vla } : {})
    const plain = await d.router.drag(MAIL, { point: { x: 10, y: 10 } }, { name: 'Save' })
    assert.deepEqual([plain.ok, plain.backendUsed, plain.triedBackends], [true, 'foreground', ['foreground']])
    assert.deepEqual(plain.skipped.map(s => s.backend), ['cdp', 'vla+cdp', 'vla+foreground'])
    assert.deepEqual(d.desktop.of('act'), [{ window: MAIL, act: 'drag', target: { point: { x: 10, y: 10 } }, path: [{ ref: 'e3' }], method: 'foreground' }])
  }

  // Asking for background events is answered without wasting an attempt on something macOS drops.
  const e = setup()
  const refused = await e.router.drag(MAIL, { point: { x: 1, y: 1 } }, { point: { x: 9, y: 9 } }, { strategy: 'event' })
  assert.deepEqual([refused.ok, refused.error?.code, refused.triedBackends], [false, 'needs_foreground', []])
  assert.equal(e.desktop.of('act').length, 0)
  assert.equal((await e.router.drag(MAIL, 'a', 'b', { strategy: 'ax' })).error?.code, 'no_route')
  for (const run of [a, b, c, e]) assert.equal(run.desktop.acts().some(act => act === 'drag:event'), false)
})

// Routing: set_field, menu, scroll_until

test('set_field sets the value through accessibility, else focuses and inserts in the page, else types', async () => {
  const a = setup()
  const viaAx = await a.router.setField(MAIL, 'Subject', 'Hello', { submit: true })
  assert.deepEqual([viaAx.ok, viaAx.backendUsed], [true, 'ax'])
  assert.deepEqual(a.desktop.of('act'), [{ act: 'set_value', window: MAIL, target: { ref: 'e5' }, text: 'Hello', method: 'ax', confirm: true }])

  const page = fakePage()
  const b = setup({ page: page.cdp })
  b.desktop.tree = 'e1 AXWindow "Inbox"'
  const viaPage = await b.router.setField(MAIL, { selector: '#subject', name: 'Subject' }, 'Hello', { submit: true })
  assert.deepEqual([viaPage.ok, viaPage.backendUsed, viaPage.triedBackends], [true, 'cdp', ['ax', 'cdp']])
  assert.deepEqual(page.log, ['focus #subject', 'insert Hello', 'key Enter'])

  const c = setup()
  c.desktop.only('event')
  const typed = await c.router.setField(MAIL, { ref: 'e5' }, 'Hello')
  assert.deepEqual([typed.ok, typed.backendUsed, typed.triedBackends], [true, 'window_event', ['ax', 'window_event']])
  assert.deepEqual(c.desktop.of('act').at(-1), { window: MAIL, act: 'type', text: 'Hello', target: { ref: 'e5' }, method: 'event' })
  assert.equal((await c.router.setField(MAIL, 'Subject', 'x', { strategy: 'vla' })).error?.code, 'no_route')
})

test('set_field does not answer ok for a field that ignored the write: the helper may repair it, the next route types it, and the field is read', async () => {
  // A field (e5) that holds `held`. `on` says what each act does to it, and a read of that ref gives its value in full.
  // The router waits through `waits`, so a second look costs the test no time.
  const wire = <T extends { desktop: Desktop; registry: CapabilityRegistry }>(made: T, held: string, on: (f: Record<string, any>, field: { value: string }) => HelperReply, element: Record<string, unknown> = {}) => {
    const field = { value: held }, waits: number[] = []
    const request = made.desktop.request.bind(made.desktop)
    made.desktop.request = async (op, fields) => {
      const reply = await request(op, fields)
      return op === 'ax_tree' && fields?.ref === 'e5' ? { ...reply, element: { ref: 'e5', role: 'AXTextField', value: field.value, valueTruncated: false, ...element } } : reply
    }
    made.desktop.onAct = f => on(f, field)
    const router = new IntentRouter(made.registry, { scrollSettleMs: 0, focusSettleMs: 0, sleep: async ms => { waits.push(ms) } })
    return { ...made, router, field, waits, reads: () => made.desktop.of('ax_tree').filter(f => f.ref).length }
  }
  // A web field as WebKit serves it: the write is acknowledged and changes nothing. Keys reach it, at the caret.
  const ignoresWrites = (f: Record<string, any>, field: { value: string }): HelperReply => {
    if (f.act === 'set_value') return { method_used: 'ax', effect: 'no_effect' }
    field.value += f.text
    return { method_used: f.method, effect: 'changed' }
  }

  // The write goes out with the helper's repairs on (method auto), so a field that ignores it can be put right within
  // the same act. A write that changed the field is not read again. A caller that pins strategy ax gets the plain write.
  const repaired = wire(setup(), '', (f, field) => { field.value = f.text; return { method_used: 'event', fallback: 'events', effect: 'changed' } })
  const viaRepair = await repaired.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([viaRepair.ok, viaRepair.backendUsed, viaRepair.detail?.methodUsed, repaired.desktop.acts(), repaired.reads()], [true, 'ax', 'event', ['set_value:auto'], 0])
  await repaired.router.setField(MAIL, 'Subject', 'Ada Harbour', { strategy: 'ax' })
  assert.deepEqual(repaired.desktop.acts(), ['set_value:auto', 'set_value:ax'])

  // No repair could run and the empty field still ignored the write. That is a miss, not a success: the next route
  // types the text, and what the field holds then decides.
  const empty = wire(setup(), '', ignoresWrites)
  const typed = await empty.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([typed.ok, typed.backendUsed, typed.triedBackends, empty.desktop.acts(), empty.field.value], [true, 'window_event', ['ax', 'window_event'], ['set_value:auto', 'type:event'], 'Ada Harbour'])
  // The miss is believed after three looks at the field, a moment apart. The route that types looks once more
  // before it does, and the typed text is there at the first look after.
  assert.deepEqual([typed.attempts[0]?.code, empty.reads(), empty.waits], ['no_effect', 5, [150, 150]])

  // An app that shows the write late is not typed into: the text is there at the second look. The field did not
  // hold it at the first, so the write changed it, and the result says that in place of the helper's early verdict.
  const late = wire(setup(), '', () => ({ method_used: 'ax', effect: 'no_effect' }))
  late.router = new IntentRouter(late.registry, { sleep: async ms => { late.waits.push(ms); late.field.value = 'Ada Harbour' } })
  const slow = await late.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([slow.ok, slow.backendUsed, slow.detail, late.desktop.acts(), late.waits, late.reads()], [true, 'ax', { methodUsed: 'ax', effect: 'changed', ref: 'e5' }, ['set_value:auto'], [150], 2])

  // A field that already held the text reports no change too, and that is success: one act, nothing typed. The
  // result says `already`, so nobody takes it for a write that was sent and changed nothing.
  for (const [held, text] of [['Ferry Aurora', 'Ferry Aurora'], ['one\r\ntwo', 'one\ntwo'], ['Cafe\u0301 Aurora', 'Caf\u00e9 Aurora']] as const) {
    const same = wire(setup(), held, ignoresWrites)
    const kept = await same.router.setField(MAIL, 'Subject', text)
    assert.deepEqual([kept.ok, kept.backendUsed, kept.detail, same.desktop.acts(), same.reads()], [true, 'ax', { methodUsed: 'ax', effect: 'no_effect', ref: 'e5', already: true }, ['set_value:auto'], 1])
  }
  // A write the helper had to repair did not find the text there, whatever its verdict: that is not `already`.
  for (const reply of [{ method_used: 'ax', fallback: 'selected_text' }, { method_used: 'event', fallback: 'events' }, { method_used: 'ax_menu', fallback: 'paste' }]) {
    const mended = wire(setup(), '', (f, field) => { field.value = f.text; return { ...reply, effect: 'no_effect' } })
    const set = await mended.router.setField(MAIL, 'Subject', 'Ada Harbour')
    assert.deepEqual([set.ok, set.detail, mended.desktop.acts(), mended.reads()], [true, { methodUsed: reply.method_used, effect: 'changed', ref: 'e5' }, ['set_value:auto'], 1], reply.fallback)
  }

  // Pinned to accessibility there is no other route, so the answer is the miss: in words, with lengths, never the text.
  // The same call would be ignored again, so it is not retryable: the reason says what happened, which is not what
  // happened to a field that changed, and the message names what works.
  const pinned = wire(setup(), 'Ferry Aurora', ignoresWrites)
  const missed = await pinned.router.setField(MAIL, 'Subject', 'Ferry Borealis', { strategy: 'ax' })
  assert.deepEqual([missed.ok, missed.error?.code, missed.error?.retryable, missed.triedBackends, pinned.desktop.acts()], [false, 'no_effect', false, ['ax'], ['set_value:ax']])
  assert.deepEqual(missed.error?.detail, { reason: 'write_ignored', effect: 'no_effect', methodUsed: 'ax', ref: 'e5', expectedLength: 14, actualLength: 12 })
  assert.match(missed.error!.message, /^The field ignored the write: /)
  assert.ok(!/Borealis|Aurora/.test(JSON.stringify(missed)))
  // On an empty field what works is a route that types, and the pin is what keeps the intent from it.
  const bare = wire(setup(), '', ignoresWrites)
  const unfilled = await bare.router.setField(MAIL, 'Subject', 'Ada Harbour', { strategy: 'ax' })
  assert.deepEqual([unfilled.ok, unfilled.error?.code, unfilled.error?.retryable, unfilled.error?.detail?.reason, bare.desktop.acts(), bare.field.value], [false, 'no_effect', false, 'write_ignored', ['set_value:ax'], ''])
  assert.match(unfilled.error!.message, / Another route can type it: send this set_field without strategy ax\.$/)

  // Typing lands at the caret, beside what a field holds. So a field that holds text after a write it ignored is not
  // typed into by any route: both texts would be in it. The intent ends at the miss, as it does pinned to
  // accessibility, the typing routes are not attempted, and the message names what does replace a field's text.
  const mixed = wire(setup(), 'Ferry Aurora', ignoresWrites)
  const wrong = await mixed.router.setField(MAIL, 'Subject', 'Ferry Borealis')
  assert.deepEqual([wrong.ok, wrong.error?.code, wrong.error?.retryable, wrong.error?.detail, wrong.triedBackends, mixed.desktop.acts(), mixed.field.value],
    [false, 'no_effect', false, missed.error?.detail, ['ax'], ['set_value:auto'], 'Ferry Aurora'])
  assert.deepEqual(wrong.skipped.slice(-2), ['window_event', 'foreground'].map(backend => ({ backend, reason: `the field holds text, and ${backend} types at the caret, which would add to it` })))
  assert.match(wrong.error!.message, /^The field ignored the write: .* Nothing was typed, because typing adds to the text a field holds\. .* bring this window forward \(act focus with method foreground\) and send this set_field again\.$/)
  // Pinned to accessibility the helper's repairs are off, so the same call again would not replace it either.
  assert.match(missed.error!.message, / and send this set_field again without strategy ax\.$/)
  // A field that takes the write and shows it in its own form reads the same way, as a write that changed nothing:
  // one that trims, and a date. Neither is typed into.
  const inItsOwnForm = (form: (s: string) => string) => (f: Record<string, any>, field: { value: string }): HelperReply => {
    const before = field.value
    field.value = form(f.act === 'set_value' ? f.text : before + f.text)
    return { method_used: f.act === 'set_value' ? 'ax' : f.method, effect: before === field.value ? 'no_effect' : 'changed' }
  }
  const isoDate = (s: string) => s.replace(/^(\d\d)\/(\d\d)\/(\d{4})$/, '$3-$1-$2')
  for (const [held, text, form] of [['Ada Harbour', 'Ada Harbour ', (s: string) => s.trim()], ['2026-12-14', '12/14/2026', isoDate]] as const) {
    const shown = wire(setup(), held, inItsOwnForm(form))
    const kept = await shown.router.setField(MAIL, 'Subject', text)
    assert.deepEqual([kept.ok, kept.error?.code, kept.triedBackends, shown.desktop.acts(), shown.field.value], [false, 'no_effect', ['ax'], ['set_value:auto'], held], text)
  }

  // An approval can lie between the miss and the route that types, so that route looks at the field once more. `at`
  // is what the field shows from the fourth read on, after the three that found it empty.
  const by = (at: (field: { value: string }) => void, on = ignoresWrites) => {
    const made = wire(setup(), '', on)
    const read = made.desktop.request.bind(made.desktop)
    made.desktop.request = async (op, fields) => { if (op === 'ax_tree' && fields?.ref && made.reads() === 3) at(made.field); return read(op, fields) }
    return made
  }
  // The write showed after all: nothing is typed, and the answer is ok.
  const landed = by(field => { field.value = 'Ada Harbour' })
  const after = await landed.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([after.ok, after.backendUsed, after.detail, landed.desktop.acts(), landed.field.value], [true, 'window_event', { ref: 'e5', effect: 'changed' }, ['set_value:auto'], 'Ada Harbour'])
  // The field holds something else by then, so it changed after the write: a mismatch, as the helper calls a field
  // that changed without the text. Nothing is typed, and no further route is tried.
  const edited = by(field => { field.value = 'Ada H' })
  const stopped = await edited.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([stopped.ok, stopped.error?.code, stopped.error?.retryable, stopped.error?.detail, stopped.triedBackends, edited.desktop.acts(), edited.field.value],
    [false, 'unavailable', false, { reason: 'value_mismatch', methodUsed: 'ax', ref: 'e5', expectedLength: 11, actualLength: 5 }, ['ax', 'window_event'], ['set_value:auto'], 'Ada H'])
  assert.match(stopped.error!.message, /^The text was written, and the field changed without holding it \(5 characters now, 11 sent\)\. /)
  // The field cannot be read by then: empty is not known, so nothing is typed. A read can work the next time, so
  // this one is safe to send again as it is, and its reason is its own.
  const unread = by(() => { throw new ScreenRefusal('stale_ref', 'e5 is no longer in the window; read it again') })
  const left = await unread.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([left.ok, left.error?.code, left.error?.retryable, left.error?.detail, left.triedBackends, unread.desktop.acts(), unread.field.value],
    [false, 'unavailable', true, { reason: 'value_unknown', methodUsed: 'ax', ref: 'e5' }, ['ax', 'window_event'], ['set_value:auto'], ''])
  assert.match(left.error!.message, / could not be read again before typing, so nothing was typed\. /)

  // With submit the helper reads the field itself and refuses to submit one that did not take the text. The same
  // holds then: a field that holds text is not typed into, and nothing is submitted. An empty one is typed into and
  // submitted, and not read afterwards, since a submit can take the field away.
  const refusesToSubmit = (f: Record<string, any>, field: { value: string }): HelperReply => {
    if (f.act === 'set_value') throw new ScreenRefusal('unavailable', 'the field did not accept the text; nothing was submitted', { retryable: false, detail: { helper: true, helperCode: 'failed' } })
    field.value += f.text
    return { method_used: f.method, effect: 'unknown', confirmed: 'return' }
  }
  const search = wire(setup(), 'tide tables', refusesToSubmit)
  const unsent = await search.router.setField(MAIL, 'Subject', 'ferry times', { submit: true })
  assert.deepEqual([unsent.ok, unsent.error?.code, unsent.error?.message, unsent.triedBackends, unsent.skipped.slice(-2).map(s => s.backend), search.desktop.acts(), search.field.value],
    [false, 'unavailable', 'the field did not accept the text; nothing was submitted', ['ax'], ['window_event', 'foreground'], ['set_value:ax'], 'tide tables'])
  const blank = wire(setup(), '', refusesToSubmit)
  const went = await blank.router.setField(MAIL, 'Subject', 'ferry times', { submit: true })
  assert.deepEqual([went.ok, went.backendUsed, blank.desktop.acts(), blank.desktop.of('act').at(-1)?.confirm, blank.field.value, blank.reads()],
    [true, 'window_event', ['set_value:ax', 'type:event'], true, 'ferry times', 4])
  // The write shows after all, before the route that types: nothing is typed. Nothing was submitted either, so that
  // is not ok. The same call again submits what the field holds.
  const tardy = by(field => { field.value = 'ferry times' }, refusesToSubmit)
  const held = await tardy.router.setField(MAIL, 'Subject', 'ferry times', { submit: true })
  assert.deepEqual([held.ok, held.error?.code, held.error?.retryable, held.error?.detail, held.triedBackends, tardy.desktop.acts(), tardy.field.value],
    [false, 'unavailable', true, { reason: 'not_submitted', methodUsed: 'ax', ref: 'e5' }, ['ax', 'window_event'], ['set_value:ax'], 'ferry times'])
  assert.equal(held.error!.message, 'The field holds the text now, later than its write was checked, and nothing was submitted. Send this set_field again: it submits what the field holds.')
  // The same when it shows at one of the looks that follow the helper's refusal: no route is asked to type.
  const dawdles = wire(setup(), '', refusesToSubmit)
  dawdles.router = new IntentRouter(dawdles.registry, { sleep: async ms => { dawdles.waits.push(ms); dawdles.field.value = 'ferry times' } })
  const pending = await dawdles.router.setField(MAIL, 'Subject', 'ferry times', { submit: true })
  assert.deepEqual([pending.ok, pending.error?.code, pending.error?.retryable, pending.error?.detail, pending.error?.message, pending.triedBackends, dawdles.desktop.acts()],
    [false, 'unavailable', true, held.error?.detail, held.error?.message, ['ax'], ['set_value:ax']])

  // Text that went out and is not in the field ends the intent: no other route types on top of it. The code does not
  // say that nothing happened, and the same call is not to be sent again, since what it sent would land on top. The
  // helper refuses the same two cases itself when it sees them, and the code, the reason and the fields are its own.
  // A field that reads as it did before: where the text went is not known. Here the helper's repair had typed it
  // into a field that shows a number in its own form.
  const formats = wire(setup(), '5.00', () => ({ method_used: 'event', fallback: 'events', effect: 'no_effect' }))
  const shown = await formats.router.setField(MAIL, 'Subject', '5')
  assert.deepEqual([shown.ok, shown.error?.code, shown.error?.retryable, shown.error?.detail, shown.triedBackends, formats.desktop.acts()],
    [false, 'unavailable', false, { reason: 'delivery_unknown', methodUsed: 'event', ref: 'e5' }, ['ax'], ['set_value:auto']])
  assert.match(shown.error!.message, /^Keys were sent for the text, and the field reads as it did before\. /)
  // The same after a route typed into an empty field that stayed empty.
  const deaf = wire(setup(), '', f => ({ method_used: f.method, effect: 'no_effect' }))
  const nothing = await deaf.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([nothing.ok, nothing.error?.code, nothing.error?.retryable, nothing.error?.detail, nothing.triedBackends, deaf.desktop.acts()],
    [false, 'unavailable', false, { reason: 'delivery_unknown', methodUsed: 'event', ref: 'e5' }, ['ax', 'window_event'], ['set_value:auto', 'type:event']])
  // Keys that show late are found at a later look. The field read empty before them and holds the text now, so the
  // result says changed, whatever the helper saw when it answered.
  const sluggish = wire(setup(), '', f => ({ method_used: f.act === 'set_value' ? 'ax' : f.method, effect: 'no_effect' }))
  sluggish.router = new IntentRouter(sluggish.registry, { sleep: async ms => { sluggish.waits.push(ms); if (sluggish.desktop.acts().includes('type:event')) sluggish.field.value = 'Ada Harbour' } })
  const arrived = await sluggish.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([arrived.ok, arrived.backendUsed, arrived.detail, sluggish.desktop.acts(), sluggish.waits], [true, 'window_event', { methodUsed: 'event', effect: 'changed' }, ['set_value:auto', 'type:event'], [150, 150, 150]])
  // A field that changed and does not hold the text is a mismatch, with both lengths: one that shows the digits it is
  // given as a formatted number. Those keys landed. The same call again does not type them on top: the field holds
  // text now, so it ends at the ignored write.
  const masked = wire(setup(), '', (f, field) => {
    if (f.act === 'set_value') return { method_used: 'ax', effect: 'no_effect' }
    field.value = (field.value + f.text).replace(/^(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3')
    return { method_used: f.method, effect: 'changed' }
  })
  const formatted = await masked.router.setField(MAIL, 'Subject', '5551234567')
  assert.deepEqual([formatted.ok, formatted.error?.code, formatted.error?.retryable, formatted.error?.detail, masked.field.value],
    [false, 'unavailable', false, { reason: 'value_mismatch', methodUsed: 'event', ref: 'e5', expectedLength: 10, actualLength: 14 }, '(555) 123-4567'])
  assert.match(formatted.error!.message, /^Keys were sent for the text, and the field changed without holding it \(14 characters now, 10 sent\)\. /)
  const again = await masked.router.setField(MAIL, 'Subject', '5551234567')
  assert.deepEqual([again.ok, again.error?.detail?.reason, again.error?.retryable, masked.desktop.acts(), masked.field.value], [false, 'write_ignored', false, ['set_value:auto', 'type:event', 'set_value:auto'], '(555) 123-4567'])

  // The helper's repair can paste: it stages the text on the pasteboard and puts back what was there. A refusal the
  // router builds from that act keeps what the act said about the pasteboard, as the act's own result would.
  const pastes = wire(setup(), '5.00', () => ({ method_used: 'ax_menu', fallback: 'paste', effect: 'no_effect', clipboard_changed: true, restoration: 'restored' }))
  const lost = await pastes.router.setField(MAIL, 'Subject', '5')
  assert.deepEqual([lost.ok, lost.error?.code, lost.error?.detail], [false, 'unavailable', { reason: 'delivery_unknown', methodUsed: 'ax_menu', ref: 'e5', restoration: 'restored', clipboardChanged: true }])
  assert.match(lost.error!.message, /^The text was pasted, and the field reads as it did before\. /)
  // The foreground route pastes a text that keys would not type as it is. That is told as a paste too.
  const front = wire(setup(), '', f => {
    if (f.act === 'set_value') return { method_used: 'ax', effect: 'no_effect' }
    if (f.method === 'event') throw new ScreenRefusal('needs_foreground', 'the window is not the key window of its app', { retryable: true })
    return { method_used: 'foreground', fallback: 'paste', effect: 'no_effect', clipboard_changed: true, restoration: 'restored' }
  })
  const mailed = await front.router.setField(MAIL, 'Subject', 'ada@harbour.example')
  assert.deepEqual([mailed.ok, mailed.error?.detail, mailed.triedBackends],
    [false, { reason: 'delivery_unknown', methodUsed: 'foreground', ref: 'e5', restoration: 'restored', clipboardChanged: true }, ['ax', 'window_event', 'foreground']])
  assert.match(mailed.error!.message, /^The text was pasted, and the field reads as it did before\. /)
  // An attempt that touched the pasteboard says so in its own entry, since another route can end the intent.
  const staged = wire(setup(), '', (f, field) => {
    if (f.act === 'set_value') return { method_used: 'ax', effect: 'no_effect', clipboard_changed: true, restoration: 'skippedChanged' }
    field.value += f.text
    return { method_used: f.method, effect: 'changed' }
  })
  const onward = await staged.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([onward.ok, onward.backendUsed, onward.attempts[0]?.detail, onward.attempts[1]?.detail, onward.detail?.clipboardChanged],
    [true, 'window_event', { restoration: 'skippedChanged', clipboardChanged: true }, undefined, undefined])

  // What cannot be known keeps the answer it had: a password field, a value cut short, another kind of element, a
  // read of another element, a read that fails, and a helper that sends no element at all. None of it is `already`.
  for (const element of [{ secure: true }, { valueTruncated: true }, { role: 'AXSlider' }, { ref: 'e9' }]) {
    const unknown = wire(setup(), '', ignoresWrites, element)
    const kept = await unknown.router.setField(MAIL, 'Subject', 'Ada Harbour')
    assert.deepEqual([kept.ok, kept.backendUsed, kept.detail?.already, unknown.desktop.acts()], [true, 'ax', undefined, ['set_value:auto']], JSON.stringify(element))
  }
  const gone = wire(setup(), '', ignoresWrites)
  const read = gone.desktop.request.bind(gone.desktop)
  gone.desktop.request = async (op, fields) => { if (op === 'ax_tree' && fields?.ref) throw new ScreenRefusal('stale_ref', 'e5 is no longer in the window; read it again'); return read(op, fields) }
  assert.deepEqual([(await gone.router.setField(MAIL, 'Subject', 'Ada Harbour')).backendUsed, gone.desktop.acts()], ['ax', ['set_value:auto']])
  const plain = setup()
  plain.desktop.onAct = () => ({ method_used: 'ax', effect: 'no_effect' })
  assert.deepEqual([(await plain.router.setField(MAIL, 'Subject', 'Ada Harbour')).backendUsed, plain.desktop.acts()], ['ax', ['set_value:auto']])

  // With submit the helper checks the field itself before it submits, and the field may be gone afterwards: the
  // plain write as before, and no read.
  const sent = wire(setup(), '', () => ({ method_used: 'ax', effect: 'no_effect' }))
  const submitted = await sent.router.setField(MAIL, 'Subject', 'Ada Harbour', { submit: true })
  assert.deepEqual([submitted.ok, submitted.backendUsed, sent.desktop.acts(), sent.reads()], [true, 'ax', ['set_value:ax'], 0])

  // A repair that left other text in the field is the helper's own mismatch. No other route types on top of it.
  const pasted = wire(setup(), '', () => { throw new ScreenRefusal('unavailable', 'the field value did not match expected text (9 chars vs 11 expected); macOS Text Replacement or input formatting may have altered it', { retryable: false, detail: { helper: true, helperCode: 'failed', reason: 'value_mismatch' } }) })
  const altered = await pasted.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([altered.ok, altered.error?.code, altered.error?.retryable, altered.error?.detail?.reason, altered.triedBackends, pasted.desktop.acts()], [false, 'unavailable', false, 'value_mismatch', ['ax'], ['set_value:auto']])

  // With a postcondition a write that was sent is never replayed by another route: the miss ends the intent, with the check.
  const watched = wire(sessionFor(), '', ignoresWrites)
  const checked = await watched.session.intent(alice, { verb: 'set_field', window: MAIL, target: 'Subject', text: 'Ada Harbour', expect: { ax: { exactName: 'Subject', value: 'Ada Harbour' }, waitMs: 0 } })
  assert.deepEqual([checked.ok, checked.error?.code, checked.triedBackends, checked.verification?.outcome, watched.desktop.acts()], [false, 'no_effect', ['ax'], 'failed', ['set_value:auto']])
  await watched.session.close()

  // A host with target policy is asked once for each delivery, as before: the reads in between ask nothing.
  const asked: ApprovalRequest[] = []
  const guarded = wire(sessionFor({ policy: new PolicyEngine({}, { classify: () => 'prompt', approvals: { requestApproval: async request => { asked.push(request); return { approved: true } } } }) }), '', ignoresWrites)
  const answer = guarded.desktop.request.bind(guarded.desktop)
  guarded.desktop.request = async (op, fields) => op === 'describe'
    ? { window: MAIL, pid: 1, bundle: 'com.apple.Mail', generation: 1, title: 'Inbox', role: 'AXTextField', label: 'Subject', secure: false, ref: 'e5' }
    : answer(op, fields)
  const twice = await guarded.session.intent(alice, { verb: 'set_field', window: MAIL, target: 'Subject', text: 'Ada Harbour' })
  assert.deepEqual([twice.ok, twice.backendUsed, asked.map(r => [r.facts?.act, r.facts?.method])], [true, 'window_event', [['set_value', 'auto'], ['type', 'event']]])
  await guarded.session.close()
})

test('set_field replaces by keys where the helper can, and stops when a value went into another field', async () => {
  const able = () => { const made = setup(); made.desktop.hello = { ...made.desktop.hello, capabilities: { skylight_post: true, set_value_keys: true } }; return made }
  // A helper that replaces a field's text by keys is sent set_value on the typing routes: typing would add to what
  // the field holds. Its own read of the field decides ok, so the router reads nothing more.
  const a = able()
  a.desktop.only('event')
  const replaced = await a.router.setField(MAIL, { ref: 'e5' }, 'Hello')
  assert.deepEqual([replaced.ok, replaced.backendUsed, replaced.triedBackends, a.desktop.acts()], [true, 'window_event', ['ax', 'window_event'], ['set_value:auto', 'set_value:event']])
  assert.deepEqual(a.desktop.of('act').at(-1), { window: MAIL, act: 'set_value', target: { ref: 'e5' }, text: 'Hello', method: 'event' })
  assert.equal(a.desktop.of('ax_tree').filter(f => f.ref).length, 0)
  const b = able()
  b.desktop.only('foreground')
  const inFront = await b.router.setField(MAIL, 'Subject', 'Hello', { submit: true })
  assert.deepEqual([inFront.ok, inFront.backendUsed, b.desktop.acts()], [true, 'foreground', ['set_value:ax', 'set_value:event', 'set_value:foreground']])
  assert.deepEqual(b.desktop.of('act').at(-1), { window: MAIL, act: 'set_value', target: { ref: 'e5' }, text: 'Hello', confirm: true, method: 'foreground' })
  // A point has no element to replace the text of: it is clicked and typed into, as before.
  const c = able()
  await c.router.setField(MAIL, { point: { x: 20, y: 70 } }, 'Hello', { strategy: 'event' })
  assert.deepEqual(c.desktop.acts(), ['click:event', 'type:event'])
  // An older helper answers set_value with a plain accessibility write whatever the method, so it is typed into.
  const old = setup()
  old.desktop.only('event')
  await old.router.setField(MAIL, { ref: 'e5' }, 'Hello')
  assert.deepEqual(old.desktop.acts(), ['set_value:auto', 'type:event'])

  // The helper found the value in another field than the one named. Nothing else is sent: the other field has lost
  // what it held, and the caller has to see that first.
  const d = able()
  d.desktop.onAct = () => { throw new ScreenRefusal('unavailable', 'the value went into textField "Name", which has the page\'s focus, and not into textField "Subject"', { retryable: false, detail: { helper: true, helperCode: 'failed', reason: 'wrong_field', landedIn: { role: 'textField', label: 'Name' } } }) }
  const elsewhere = await d.router.setField(MAIL, 'Subject', 'Hello')
  assert.deepEqual([elsewhere.ok, elsewhere.error?.retryable, elsewhere.error?.detail?.reason, elsewhere.error?.detail?.landedIn, elsewhere.triedBackends, d.desktop.acts()],
    [false, false, 'wrong_field', { role: 'textField', label: 'Name' }, ['ax'], ['set_value:auto']])

  // A write the helper saw the field ignore changed nothing, and it says so as a refusal that is safe to send again.
  // The next route replaces the text by keys, with a postcondition too: nothing was delivered that could double.
  const e = sessionFor()
  e.desktop.hello = { ...e.desktop.hello, capabilities: { skylight_post: true, set_value_keys: true } }
  let held = ''
  const request = e.desktop.request.bind(e.desktop)
  e.desktop.request = async (op, fields) => {
    const reply = await request(op, fields)
    return op === 'ax_tree' ? { ...reply, text: String(reply.text).replace('value=""', `value="${held}"`) } : reply
  }
  e.desktop.onAct = f => {
    if (f.method !== 'event') throw new ScreenRefusal('unavailable', 'textField "Subject" did not take the value: it reads as it did before, and nothing else was sent', { retryable: true, detail: { helper: true, helperCode: 'failed', reason: 'write_ignored' } })
    held = f.text
    return { method_used: 'event', effect: 'changed' }
  }
  const checked = await e.session.intent(alice, { verb: 'set_field', window: MAIL, target: 'Subject', text: 'Ada Harbour', expect: { ax: { exactName: 'Subject', value: 'Ada Harbour' }, waitMs: 0 } })
  assert.deepEqual([checked.ok, checked.backendUsed, checked.triedBackends, checked.verification?.outcome, e.desktop.acts()], [true, 'window_event', ['ax', 'window_event'], 'verified', ['set_value:auto', 'set_value:event']])
  await e.session.close()
})

test('set_field does not type after a write that may have happened: the text would be in the field twice', async () => {
  // A field that takes the write when `lands`, and a helper that then answers with `refusal`. Keys land at the caret.
  const after = <T extends { desktop: Desktop }>(refusal: ScreenRefusal, made: T, lands = true) => {
    const field = { value: '' }
    made.desktop.onAct = f => {
      if (f.act === 'set_value') { if (lands) field.value = f.text; throw refusal }
      field.value += f.text
      return { method_used: f.method, effect: 'changed' }
    }
    return { ...made, field }
  }
  const failed = 'writing the value failed (AXError -25204); it may have happened, so read the element before retrying'
  // The app answered the write with an error after it was sent. The helper names that as a reason, one up to 0.1.6
  // in words only, and a client whose reply was lost names it too. Each ends the intent: nothing is typed.
  for (const refusal of [
    new ScreenRefusal('unavailable', failed, { retryable: false, detail: { helper: true, helperCode: 'failed', reason: 'delivery_unknown' } }),
    new ScreenRefusal('unavailable', failed, { retryable: false, detail: { helper: true, helperCode: 'failed' } }),
    new ScreenRefusal('unavailable', 'Clara Screen went away: closed. The act may have taken effect: read the window again before sending it again', { retryable: false, detail: { reason: 'delivery_unknown', op: 'act' } }),
  ]) {
    const unsure = after(refusal, setup())
    const result = await unsure.router.setField(MAIL, 'Subject', 'Ada Harbour')
    assert.deepEqual([result.ok, result.error?.code, result.error?.retryable, result.error?.detail, result.triedBackends, unsure.desktop.acts(), unsure.field.value],
      [false, 'unavailable', false, { ...refusal.detail, reason: 'delivery_unknown' }, ['ax'], ['set_value:auto'], 'Ada Harbour'], JSON.stringify(refusal.detail))
    assert.equal(result.error!.message, `${refusal.message}. No other route was tried: the text may have been delivered, and another route would send it a second time.`)
  }
  // So does a submit that may have happened.
  const confirm = after(new ScreenRefusal('unavailable', 'confirm failed (AXError -25204); it may have happened, so read the element before retrying', { retryable: false, detail: { helper: true, helperCode: 'failed' } }), setup())
  const submitted = await confirm.router.setField(MAIL, 'Subject', 'Ada Harbour', { submit: true })
  assert.deepEqual([submitted.ok, submitted.error?.detail?.reason, submitted.error?.retryable, confirm.desktop.acts()], [false, 'delivery_unknown', false, ['set_value:ax']])
  // With a postcondition the check is read and attached, as for any input that was sent.
  const watched = after(new ScreenRefusal('unavailable', failed, { retryable: false, detail: { helper: true, helperCode: 'failed' } }), sessionFor())
  const checked = await watched.session.intent(alice, { verb: 'set_field', window: MAIL, target: 'Subject', text: 'Ada Harbour', expect: { ax: { exactName: 'Subject', exists: true }, waitMs: 0 } })
  assert.deepEqual([checked.ok, checked.error?.detail?.reason, checked.triedBackends, checked.verification?.outcome, watched.desktop.acts()], [false, 'delivery_unknown', ['ax'], 'verified', ['set_value:auto']])
  await watched.session.close()
  // A refusal that says the value was never written is no such thing: the next route types, as before.
  const refused = after(new ScreenRefusal('unavailable', 'the element refused the value (AXError -25205)', { retryable: false, detail: { helper: true, helperCode: 'failed' } }), setup(), false)
  const typed = await refused.router.setField(MAIL, 'Subject', 'Ada Harbour')
  assert.deepEqual([typed.ok, typed.backendUsed, refused.desktop.acts(), refused.field.value], [true, 'window_event', ['set_value:auto', 'type:event'], 'Ada Harbour'])
})

test('set_field with an empty text sends no keys: typing nothing cannot empty a field', async () => {
  // Emptying a field is a write, and the accessibility route sends it as before.
  const a = setup()
  const cleared = await a.router.setField(MAIL, 'Subject', '')
  assert.deepEqual([cleared.ok, cleared.backendUsed, a.desktop.acts()], [true, 'ax', ['set_value:auto']])

  // When that write is refused, the routes that type have nothing to send for it. They stand aside and are named as
  // skipped, and the refusal of the write is the answer. With submit too: a Return alone would submit what the field
  // still holds.
  const stoodAside = ['window_event', 'foreground'].map(backend => ({ backend, reason: `${backend} types the text, and an empty text types nothing: it cannot empty a field` }))
  for (const submit of [false, true]) {
    const b = setup()
    b.desktop.onAct = () => { throw new ScreenRefusal('unavailable', 'the element refused the value (AXError -25205)', { retryable: false, detail: { helper: true, helperCode: 'failed' } }) }
    const refused = await b.router.setField(MAIL, 'Subject', '', { submit })
    assert.deepEqual([refused.ok, refused.error?.message, refused.triedBackends, refused.skipped.slice(-2), b.desktop.of('act').map(f => f.act)],
      [false, 'the element refused the value (AXError -25205)', ['ax'], stoodAside, ['set_value']], String(submit))
  }

  // Pinned to a route that types there is nothing to attempt, and the answer says why. A point is not clicked either.
  for (const [strategy, backend] of [['event', 'window_event'], ['foreground', 'foreground']] as const) {
    for (const target of ['Subject', { point: { x: 20, y: 70 } }]) {
      const c = setup()
      const pinned = await c.router.setField(MAIL, target, '', { strategy })
      assert.deepEqual([pinned.ok, pinned.error, pinned.triedBackends, c.desktop.of('act')],
        [false, { code: 'bad_request', message: `${backend} types the text, and an empty text types nothing: it cannot empty a field` }, [], []], `${strategy} ${JSON.stringify(target)}`)
    }
  }
  // A point with no page behind it is only for the routes that type: no route is left.
  const d = setup()
  const nowhere = await d.router.setField(MAIL, { point: { x: 20, y: 70 } }, '')
  assert.deepEqual([nowhere.ok, nowhere.error?.code, nowhere.triedBackends, d.desktop.of('act')], [false, 'no_route', [], []])
})

const DECK = TREE + '\n  e9 AXPopUpButton "Deck" value="Main deck" press 10,90 120x24'
/** What the helper answers when it chose "Upper deck". */
const chose = (extra: Record<string, unknown> = {}): HelperReply => ({ method_used: 'ax', effect: 'changed', took_focus: false, chosen: 'Upper deck', value_after: 'Upper deck', verified: true, delivery: 'ax_press', ...extra })
/** A refusal as the helper port hands it on. */
const helperSaid = (code: string, message: string, reason: string, extra: Record<string, unknown> = {}, retryable = false) =>
  new ScreenRefusal(code as 'unavailable', message, { retryable, detail: { helper: true, helperCode: code === 'unavailable' ? 'failed' : code, reason, ...extra } })

test('choose brings a dropdown to an option with the helper\'s own verb, and takes the foreground only when the helper says a menu has to open', async () => {
  const a = setup()
  a.desktop.tree = DECK
  a.desktop.onAct = () => chose()
  const quiet = await a.router.choose(MAIL, 'Deck', 'upper')
  assert.deepEqual([quiet.ok, quiet.backendUsed, quiet.triedBackends], [true, 'ax', ['ax']])
  // No method: the helper picks between a press, a row selected, a click and a refusal. method ax would forbid it
  // a click and the text it types into a combo box's field.
  assert.deepEqual(a.desktop.of('act'), [{ act: 'action', window: MAIL, target: { ref: 'e9' }, name: 'choose', text: 'upper' }])
  assert.deepEqual(quiet.detail, { methodUsed: 'ax', tookFocus: false, effect: 'changed', ref: 'e9', chosen: 'Upper deck', valueAfter: 'Upper deck', verified: true, delivery: 'ax_press' })

  const b = setup()
  b.desktop.tree = DECK
  b.desktop.onAct = f => {
    if (f.method !== 'foreground') throw helperSaid('needs_foreground', 'its list opens as a menu that takes the whole desktop\'s keyboard', 'opens_menu')
    return chose({ method_used: 'foreground', took_focus: true, opened: 'ax_press' })
  }
  const loud = await b.router.choose(MAIL, { ref: 'e9' }, 'Upper deck')
  assert.deepEqual([loud.ok, loud.backendUsed, loud.triedBackends], [true, 'foreground', ['ax', 'foreground']])
  assert.deepEqual(b.desktop.of('act').at(-1), { act: 'action', name: 'choose', window: MAIL, target: { ref: 'e9' }, text: 'Upper deck', method: 'foreground' })
  assert.deepEqual([loud.detail?.opened, loud.detail?.tookFocus, loud.detail?.methodUsed], ['ax_press', true, 'foreground'])

  // Already on the option: ok, and it says that nothing was sent.
  const c = setup()
  c.desktop.tree = DECK
  c.desktop.onAct = () => chose({ effect: 'no_effect', chosen: 'Main deck', value_after: 'Main deck', delivery: 'none', already: true })
  const already = await c.router.choose(MAIL, 'Deck', 'Main deck')
  assert.deepEqual([already.ok, already.detail?.already, already.detail?.effect, already.detail?.delivery], [true, true, 'no_effect', 'none'])

  // What it aims at is a dropdown first: a label of the same name is not the control.
  const d = setup()
  d.desktop.tree = TREE + '\n  e8 AXStaticText "Deck"\n  e9 AXPopUpButton "Deck" value="Main deck" press 10,90 120x24'
  d.desktop.onAct = () => chose()
  assert.equal((await d.router.choose(MAIL, 'Deck', 'Upper deck')).detail?.ref, 'e9')
  assert.equal((await d.router.choose(MAIL, 'Cabin', 'Upper deck')).error?.code, 'not_found')
  assert.equal(d.desktop.of('act').length, 1, 'nothing is sent for a dropdown that is not there')
  // A table used as a list is one too.
  const rows = setup()
  rows.desktop.tree = TREE + '\n  e8 AXStaticText "Extras"\n  e9 AXTable "Extras" 10,90 200x80'
  rows.desktop.onAct = () => chose({ chosen: 'Pet', value_after: 'Pet', delivery: 'ax_select' })
  assert.equal((await rows.router.choose(MAIL, 'Extras', 'Pet')).detail?.ref, 'e9')
  assert.equal((await d.router.choose(MAIL, 'Deck', 'x', { strategy: 'cdp' })).error?.code, 'no_route')
  // Pinned to accessibility the helper is told so, and then it sends no key: a press, a row selected, or a refusal.
  await d.router.choose(MAIL, { ref: 'e9' }, 'Upper deck', { strategy: 'ax' })
  assert.deepEqual(d.desktop.of('act').at(-1), { act: 'action', window: MAIL, target: { ref: 'e9' }, name: 'choose', text: 'Upper deck', method: 'ax' })
  const pinned = await d.router.choose(MAIL, { ref: 'e9' }, 'Upper deck', { strategy: 'foreground' })
  assert.deepEqual([pinned.triedBackends, d.desktop.of('act').at(-1)!.method], [['foreground'], 'foreground'])
})

test('choose aims at a dropdown or at nothing: a name that fits no dropdown, or two alike, sends no act', async () => {
  const run = async (lines: string[], target: string | { name?: string; role?: string; ref?: string } = 'Deck') => {
    const { desktop, router } = setup()
    desktop.tree = [TREE, ...lines.map(l => '  ' + l)].join('\n')
    desktop.onAct = () => chose()
    const result = await router.choose(MAIL, target, 'Car deck')
    return { result, acts: desktop.of('act') }
  }
  // What the name used to be resolved to when no dropdown carried it: the first match, which was then pressed.
  for (const line of ['e9 AXCheckBox "Deck chair" press', 'e9 AXLink "Deck plan" press', 'e9 AXRadioButton "Main deck" press', 'e9 AXButton "Deck" press', 'e9 AXStaticText "Deck"', 'e9 AXTextField "Deck" value=""']) {
    const { result, acts } = await run([line])
    assert.deepEqual([result.ok, result.error?.code, result.triedBackends, acts.length], [false, 'not_found', ['ax'], 0], line)
    assert.match(result.error!.message, /^Nothing that matches "Deck" holds options: choose acts on a pop-up button, a menu button, a combo box or a list\./)
    assert.deepEqual(result.error?.detail, { matches: 1, candidates: [line] }, 'what the name fits comes back, each line starting with a ref')
  }
  // Two dropdowns of one kind that the name fits alike: the first is not taken for the one that was meant.
  const twins = await run(['e9 AXPopUpButton "Deck" value="Main deck" press', 'e10 AXStaticText "Deck"', 'e11 AXPopUpButton "Deck" value="Car deck" press'])
  assert.deepEqual([twins.result.ok, twins.result.error?.code, twins.result.triedBackends, twins.acts.length], [false, 'not_found', ['ax'], 0])
  assert.equal(twins.result.error?.message, '2 AXPopUpButton elements match "Deck". Aim at one by its ref.')
  assert.deepEqual(twins.result.error?.detail, { matches: 2, candidates: ['e9 AXPopUpButton "Deck" value="Main deck" press', 'e11 AXPopUpButton "Deck" value="Car deck" press'] })
  // By its ref either one is chosen in.
  const byRef = await run(['e9 AXPopUpButton "Deck" value="Main deck" press', 'e11 AXPopUpButton "Deck" value="Car deck" press'], { ref: 'e11' })
  assert.deepEqual([byRef.result.ok, byRef.acts.map(a => a.target)], [true, [{ ref: 'e11' }]])
  // A ref is handed to the helper as it is. What it points at is the helper's to judge, and it refuses before a press.
  const { desktop, router } = setup()
  desktop.tree = TREE
  desktop.onAct = () => { throw new ScreenRefusal('bad_request', 'choose acts on a control that holds options: a pop-up button, a menu button, a combo box or a list. e3 is a button "Save"; nothing was sent', { retryable: false, detail: { helper: true, helperCode: 'bad_request', reason: 'not_a_dropdown', role: 'AXButton' } }) }
  const button = await router.choose(MAIL, { ref: 'e3' }, 'Car deck')
  assert.deepEqual([button.ok, button.error?.code, button.error?.detail?.role, button.triedBackends, desktop.of('act').length], [false, 'bad_request', 'AXButton', ['ax'], 1])
})

test('choose stops where the option is not there, is not one option, or was pressed and nothing moved', async () => {
  const run = async (onAct: (f: Record<string, any>) => HelperReply, text = 'Lower') => {
    const { desktop, router } = setup()
    desktop.tree = DECK
    desktop.onAct = onAct
    const result = await router.choose(MAIL, 'Deck', text)
    return { result, acts: desktop.of('act').length }
  }
  const offered = ['Main deck', 'Upper deck']
  const none = await run(() => { throw helperSaid('unavailable', 'no option matches "Lower": it offers Main deck, Upper deck. Nothing was chosen.', 'option_not_found', { options: offered }) })
  assert.deepEqual([none.result.ok, none.result.error?.code, none.result.triedBackends, none.acts], [false, 'not_found', ['ax'], 1])
  assert.deepEqual(none.result.error?.detail?.options, offered, 'what is on offer comes back with the miss')
  assert.match(none.result.error!.message, /it offers Main deck, Upper deck/)

  // Several options fit the text: not found as named, with the candidates, the way a name that fits several
  // controls comes back. It says what was opened to see them, and that it is closed again.
  const two = await run(() => { throw helperSaid('unavailable', '"deck" matches 2 options: Main deck, Upper deck. Name one in full. The list was closed again. Nothing was chosen.', 'option_ambiguous', { matches: 2, candidates: offered, opened: 'ax_press' }) }, 'deck')
  assert.deepEqual([two.result.error?.code, two.result.error?.retryable, two.result.triedBackends, two.acts], ['not_found', false, ['ax'], 1])
  assert.deepEqual([two.result.error?.detail?.matches, two.result.error?.detail?.candidates, two.result.error?.detail?.opened, two.result.error?.detail?.closed], [2, offered, 'ax_press', undefined])
  assert.match(two.result.error!.message, /Name one in full\. The list was closed again\./)
  // Options that read the same: the positions come back, and the sentence does not ask for a name.
  const same = await run(() => { throw helperSaid('unavailable', '2 options read "Main deck" and cannot be told apart by their text: they are number 1 and 3 of the 3 that were read. choose takes no position. Read the control and press the one that is meant by its ref. Nothing was sent.', 'option_ambiguous', { matches: 2, candidates: ['Main deck', 'Main deck'], positions: [1, 3] }) }, 'Main deck')
  assert.deepEqual([same.result.error?.code, same.result.error?.detail?.positions, same.result.triedBackends], ['not_found', [1, 3], ['ax']])
  // Part of a name, where the name is needed in full: the option that holds the text comes back the same way.
  const part = await run(() => { throw helperSaid('unavailable', 'no option is exactly "Upper", and here an option is named in full. One holds the text: Upper deck. Name it in full. Nothing was sent.', 'option_inexact', { matches: 1, candidates: ['Upper deck'] }) }, 'Upper')
  assert.deepEqual([part.result.error?.code, part.result.error?.detail?.candidates, part.result.triedBackends, part.acts], ['not_found', ['Upper deck'], ['ax'], 1])

  const off = await run(() => { throw helperSaid('unavailable', 'option "Upper deck" is disabled: it cannot be chosen until the control enables it. Nothing was sent.', 'disabled') }, 'Upper deck')
  assert.deepEqual([off.result.error?.code, off.result.error?.retryable, off.result.error?.detail?.reason, off.result.triedBackends], ['unavailable', false, 'disabled', ['ax']])

  // Sent, and the control still shows what it showed: not done, and not sent again another way.
  const still = await run(() => chose({ effect: 'no_effect', verified: false, value_after: 'Main deck' }), 'Upper deck')
  assert.deepEqual([still.result.ok, still.result.error?.code, still.result.error?.retryable, still.result.triedBackends, still.acts], [false, 'no_effect', false, ['ax'], 1])
  assert.equal(still.result.error!.message, '"Upper deck" was sent once and nothing was seen to change: the control shows "Main deck". It is not sent again. Read the control before choosing again.')
  assert.deepEqual([still.result.error?.detail?.verified, still.result.error?.detail?.valueAfter], [false, 'Main deck'])

  // Pressed, and something changed that the control does not show (an action menu): done, and marked unverified.
  const mute = await run(() => chose({ effect: 'changed', verified: false, value_after: '' }), 'Upper deck')
  assert.deepEqual([mute.result.ok, mute.result.detail?.verified, mute.result.detail?.effect], [true, false, 'changed'])

  const { router } = setup()
  for (const bad of [{ target: 'Deck' }, { target: 'Deck', text: '  ' }, { target: {}, text: 'Upper deck' }]) {
    const refused = await router.run({ verb: 'choose', window: MAIL, ...bad } as never)
    assert.deepEqual([refused.error?.code, refused.error?.message], ['bad_request', 'choose needs a target and text: the option to choose'])
  }
})

test('choose sends an option once: the foreground route follows only a refusal that says no option was sent and that it may do better', async () => {
  const run = async (onAct: (f: Record<string, any>) => HelperReply, ctx: CheckedRoute = {}) => {
    const { desktop, router } = setup()
    desktop.tree = DECK
    desktop.onAct = onAct
    const result = await router.run({ verb: 'choose', window: MAIL, target: 'Deck', text: 'Upper deck' }, ctx)
    return { result, acts: desktop.of('act').length }
  }
  const inFront = (f: Record<string, any>) => f.method === 'foreground'
  const menu = 'its list opens as a menu that takes the whole desktop\'s keyboard, so it is left closed in the background. Send choose again with method foreground. Nothing was sent.'

  // The helper says by its reason that no option was sent and what the window in front would change: a menu can
  // open there, keys reach the control, a list that could not be read may be read. `retryable` is false on each:
  // the same call would be refused again.
  const goesOn: [code: string, message: string, reason: string, extra?: Record<string, unknown>][] = [
    ['needs_foreground', menu, 'opens_menu'],
    ['needs_foreground', 'keys sent in the background would not be sure to reach window 7. So nothing was typed into the control. Send choose again with method foreground. Nothing was chosen.', 'key_window'],
    ['unavailable', 'no option matches "Upper deck": the control listed no options, so what it offers could not be read. Nothing was chosen.', 'options_unread', { options: [], read: 0 }],
    ['unavailable', 'no option matches "Upper deck" among the 1000 entries that could be read, and the list was not read in full, so the option may be in the rest.', 'options_unread', { options: ['Main deck'], read: 1000 }],
  ]
  for (const [code, message, reason, extra] of goesOn) {
    const quiet = await run(f => { if (!inFront(f)) throw helperSaid(code, message, reason, extra); return chose({ method_used: 'foreground' }) })
    assert.deepEqual([quiet.result.ok, quiet.result.backendUsed, quiet.result.triedBackends, quiet.acts], [true, 'foreground', ['ax', 'foreground'], 2], reason)
    // With a postcondition to check too: a refusal that sent no option is not taken for a delivery.
    let checks = 0
    const checked = await run(f => { if (!inFront(f)) throw helperSaid(code, message, reason, extra); return chose({ method_used: 'foreground' }) },
      { verify: async () => { checks++; return { outcome: 'verified' as const, reads: 1, waitedMs: 0, checks: {} } } })
    assert.deepEqual([checked.result.ok, checked.result.triedBackends, checked.acts, checks], [true, ['ax', 'foreground'], 2, 1], reason)
  }
  // Nothing at all was sent, and the helper says the same call may work: the next route may send it.
  const changed = await run(f => { if (!inFront(f)) throw helperSaid('unavailable', 'the list of options changed while choosing; read the window again. Nothing was sent.', 'options_changed', {}, true); return chose({ method_used: 'foreground' }) })
  assert.deepEqual([changed.result.ok, changed.result.triedBackends, changed.acts], [true, ['ax', 'foreground'], 2])

  // A list that was read in part by both routes: what comes back is that, with what was read, and not "no such option".
  const partly = await run(() => { throw helperSaid(...goesOn[3]!) })
  assert.deepEqual([partly.result.ok, partly.result.error?.code, partly.result.error?.detail?.reason, partly.result.error?.detail?.read, partly.result.error?.detail?.options, partly.result.triedBackends, partly.acts],
    [false, 'unavailable', 'options_unread', 1000, ['Main deck'], ['ax', 'foreground'], 2])

  // The helper says that a step that may have chosen went out: no route sends the option again.
  const unknown = await run(() => { throw helperSaid('unavailable', 'the option went away. The option may have been chosen: it was sent once and is not sent again.', 'delivery_unknown') })
  assert.deepEqual([unknown.result.error?.code, unknown.result.error?.retryable, unknown.result.error?.detail?.reason, unknown.result.triedBackends, unknown.acts], ['unavailable', false, 'delivery_unknown', ['ax'], 1])

  // Every other refusal of the helper ends the intent: the window in front would change nothing about it. One that
  // names no reason at all is read as "may have been delivered", whatever its code.
  const ends: [code: string, message: string, reason: string][] = [
    ['unavailable', 'option "Upper deck" takes no press, no selection and no click here. Read the control and act on the option by its ref. Nothing was sent.', 'unsupported_action'],
    ['unavailable', 'the field holds text that could not be replaced, so nothing was typed into it.', 'unsupported_action'],
    ['unavailable', 'option "Upper deck" is disabled: it cannot be chosen until the control enables it. Nothing was sent.', 'disabled'],
    ['unavailable', 'keyboard focus is in a password field, so typing stopped; nothing more was typed. Nothing was chosen.', 'secure_field'],
    ['unavailable', 'keyboard focus left window 7 during input, so no more keys were sent. Nothing was chosen.', 'focus_changed'],
    ['unavailable', 'the option went away before it was pressed; read the window again. The list was closed again. Nothing was chosen.', 'options_changed'],
    ['needs_foreground', 'a refusal of a helper that names no reason', ''],
  ]
  for (const [code, message, reason] of ends) {
    const ended = await run(() => { throw helperSaid(code, message, reason) })
    assert.deepEqual([ended.result.ok, ended.result.error?.retryable, ended.result.triedBackends, ended.acts], [false, false, ['ax'], 1], message)
  }

  // No answer came back for a request that was written: it may have been done.
  const lost = [
    new ScreenRefusal('timeout', 'Clara Screen did not answer act within 10 s', { retryable: true }),
    new ScreenRefusal('unavailable', 'the helper connection was closed', { retryable: true }),
    new ScreenRefusal('unavailable', 'Clara Screen went away: read ECONNRESET', { retryable: true }),
    new Error('socket hang up'),
  ]
  for (const thrown of lost) {
    const gone = await run(() => { throw thrown })
    assert.deepEqual([gone.result.ok, gone.result.error?.retryable, gone.result.error?.detail?.reason, gone.result.error?.detail?.ref, gone.result.triedBackends, gone.acts],
      [false, false, 'delivery_unknown', 'e9', ['ax'], 1], thrown.message)
    assert.match(gone.result.error!.message, /^The option may have been chosen: ax sent the request once and no answer came back\. No other route was tried\./)
  }
  assert.equal((await run(() => { throw lost[0]! })).result.error?.code, 'timeout')

  // A helper that was never written to is not a lost answer: the next route may still reach it.
  const down = await run(f => { if (!inFront(f)) throw new ScreenRefusal('unavailable', 'Clara Screen is not connected', { retryable: true }); return chose({ method_used: 'foreground' }) })
  assert.deepEqual([down.result.ok, down.result.triedBackends, down.acts], [true, ['ax', 'foreground'], 2])
})

test('a session carries choose to the helper once, under the window lease, and asks for the foreground only on the route that needs it', async () => {
  const foreground = (desktop: Desktop) => desktop.of('lease_set').filter(l => l.foreground).map(l => l.reason)
  const quiet = sessionFor()
  quiet.desktop.tree = DECK
  quiet.desktop.onAct = () => chose()
  const done = await quiet.session.intent(alice, { verb: 'choose', window: MAIL, target: 'Deck', text: 'Upper deck' })
  assert.deepEqual([done.ok, done.backendUsed, foreground(quiet.desktop)], [true, 'ax', []])
  assert.equal(typeof quiet.desktop.of('act')[0]!.lease, 'string')

  const loud = sessionFor()
  loud.desktop.tree = DECK
  loud.desktop.onAct = f => {
    if (f.method !== 'foreground') throw helperSaid('needs_foreground', 'its list opens as a menu', 'opens_menu')
    return chose({ method_used: 'foreground', took_focus: true, opened: 'ax_press' })
  }
  const front = await loud.session.intent(alice, { verb: 'choose', window: MAIL, target: 'Deck', text: 'Upper deck' })
  assert.deepEqual([front.ok, front.backendUsed, foreground(loud.desktop)], [true, 'foreground', ['choose in Mail']])

  // The plumbing says the same things: what was chosen survives a compact receipt, and a miss keeps its list.
  const act = await quiet.session.act(alice, { act: 'action', name: 'choose', window: MAIL, target: { ref: 'e9' }, text: 'Upper deck' })
  assert.deepEqual(act.choice, { chosen: 'Upper deck', valueAfter: 'Upper deck', verified: true, delivery: 'ax_press' })
  quiet.desktop.onAct = () => chose({ opened: 'ax_press', closed: false, filtered: true, already: true })
  assert.deepEqual((await quiet.session.act(alice, { act: 'action', name: 'choose', window: MAIL, target: { ref: 'e9' }, text: 'Upper deck' })).choice,
    { chosen: 'Upper deck', valueAfter: 'Upper deck', verified: true, delivery: 'ax_press', already: true, opened: 'ax_press', closed: false, filtered: true })
  quiet.desktop.onAct = f => ({ method_used: f.method ?? 'auto' })
  assert.equal('choice' in await quiet.session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } }), false)
})

test('menu walks the menu bar by accessibility, hands page menus to the model, and brings the app forward last', async () => {
  const a = setup()
  const viaAx = await a.router.menu(MAIL, ['File', 'Export', 'PNG'])
  assert.deepEqual([viaAx.ok, viaAx.backendUsed, viaAx.triedBackends], [true, 'ax', ['ax']])
  assert.deepEqual(a.desktop.of('act').map(x => [x.act, x.target.ref, x.method]), [['press', 'm8', 'ax']], 'the path is read down to its last item, and only that is pressed')
  assert.deepEqual(viaAx.detail, { methodUsed: 'ax', path: ['File', 'Export', 'PNG'] })

  // Accessibility presses do nothing until the app is in front. For a native window the model is passed over (it
  // cannot see the menu bar), and the foreground route brings the window forward and walks the bar again.
  const healthy = pointerModel()
  const b = setup({ vla: healthy.vla })
  let forward = false
  b.desktop.onAct = f => {
    if (f.act === 'focus') { forward = true; return { method_used: 'foreground', took_focus: true } }
    if (!forward) throw new ScreenRefusal('unavailable', `${f.act} by ${f.method} had no effect`)
    return { method_used: f.method }
  }
  const viaForeground = await b.router.menu(MAIL, ['File', 'Export', 'PNG'])
  assert.deepEqual([viaForeground.ok, viaForeground.backendUsed, viaForeground.triedBackends], [true, 'foreground', ['ax', 'foreground']])
  assert.match(viaForeground.skipped[0]!.reason, /menu bar/)
  assert.equal(healthy.model.instructions.length, 0)
  assert.deepEqual(b.desktop.of('act').map(x => [x.act, x.method, x.target?.ref ?? null]), [['press', 'ax', 'm8'], ['focus', 'foreground', null], ['press', 'ax', 'm8']])

  // A page's own nested menu: one instruction per level over one connection.
  const page = fakePage()
  const c = setup({ vla: healthy.vla, page: page.cdp })
  c.desktop.menubar = 'm1 AXMenuBarItem "Chrome"'
  const viaModel = await c.router.menu(MAIL, ['File', 'Export', 'PNG'])
  assert.deepEqual([viaModel.ok, viaModel.backendUsed, viaModel.triedBackends], [true, 'vla', ['ax', 'vla']])
  assert.deepEqual(healthy.model.instructions, ['Click "File" in the menu bar', 'Click "Export" in the menu', 'Click "PNG" in the menu'])
  assert.equal(healthy.model.connections, 2, 'one health probe, then one connection for the whole path')
  assert.equal(viaModel.attempts[0]!.code, 'not_found')

  // With the model offline the same intent ends there and reports the missing item in the walk's own words, with
  // what the menu bar has instead in the detail. A name that is not in the menus is no reason to take the foreground.
  const d = setup({ vla: pointerModel({ down: true }).vla, page: fakePage().cdp })
  d.desktop.menubar = 'm1 AXMenuBarItem "Chrome"'
  const missing = await d.router.menu(MAIL, ['File', 'Export'])
  assert.deepEqual([missing.ok, missing.triedBackends, missing.error?.code], [false, ['ax'], 'not_found'])
  assert.deepEqual(missing.skipped.map(s => s.backend), ['vla', 'foreground'])
  assert.equal(missing.skipped[1]!.reason, 'a name that is not in its menu is not sought again in front')
  assert.equal(missing.error?.message, 'no menu item "File" in the menu bar; its items are in detail.available. Nothing was pressed.')
  assert.deepEqual(missing.error?.detail, { reason: 'missing', path: ['File', 'Export'], index: 0, found: [], missing: 'File', available: ['Chrome'], pressed: false })
  assert.deepEqual(d.desktop.acts(), [], 'nothing came forward, and no menu item was pressed')
})

test('a menu path is resolved under each parent on every route, and a name that leads to no one command ends the intent', async () => {
  // "Column" is a kind of chart under Insert before it is a submenu of Format, and Format > Row Height has "Standard" twice.
  const bar = (disabled = false) => [
    'm1 AXMenuBarItem "Apple"', '  m2 AXMenu "Apple"', '    m3 AXMenuItem "Restart…"',
    'm10 AXMenuBarItem "Insert"', '  m11 AXMenu "Insert"', '    m12 AXMenuItem "Chart"', '      m13 AXMenu "Chart"', '        m14 AXMenuItem "Column"',
    'm20 AXMenuBarItem "Format"', '  m21 AXMenu "Format"', '    m22 AXMenuItem "Column"', '      m23 AXMenu "Column"', `        m24 AXMenuItem "AutoFit Selection"${disabled ? ' disabled' : ''}`,
    '    m25 AXMenuItem "Row Height"', '      m26 AXMenu "Row Height"', '        m27 AXMenuItem "Standard"', '        m28 AXMenuItem "Standard"',
  ].join('\n')
  const path = ['Format', 'Column', 'AutoFit Selection']
  const refs = (desktop: Desktop) => desktop.of('act').map(a => `${a.act}:${a.method}:${a.target?.ref ?? a.window}`)

  const a = setup()
  a.desktop.menubar = bar()
  assert.equal((await a.router.menu(MAIL, path)).backendUsed, 'ax')
  assert.deepEqual(refs(a.desktop), ['press:ax:m24'], 'not the Column under Insert > Chart, and no menu pressed open on the way')

  // Disabled in the background: the refusal names the item the path means, and the foreground route presses that same one.
  const b = setup()
  let forward = false
  b.desktop.menubar = () => bar(!forward)
  b.desktop.onAct = f => { if (f.act === 'focus') forward = true; return { method_used: f.method, ...(f.act === 'focus' ? { took_focus: true } : {}) } }
  const recovered = await b.router.menu(MAIL, path)
  assert.deepEqual([recovered.ok, recovered.backendUsed, recovered.triedBackends], [true, 'foreground', ['ax', 'foreground']])
  assert.deepEqual([recovered.attempts[0]!.code, recovered.attempts[0]!.message], ['needs_foreground', 'menu item "Format > Column > AutoFit Selection" is disabled; an app in the background disables some of its menu items, so choose the path with strategy foreground. Nothing was pressed.'])
  assert.deepEqual(refs(b.desktop), [`focus:foreground:${MAIL}`, 'press:ax:m24'])

  // Two items of one menu have the title. The request is what is wrong, so nothing comes forward to try again.
  const c = setup()
  c.desktop.menubar = bar()
  const twice = await c.router.menu(MAIL, ['Format', 'Row Height', 'Standard'])
  assert.deepEqual([twice.ok, twice.triedBackends, twice.error?.code, twice.error?.retryable, twice.error?.detail?.reason], [false, ['ax'], 'bad_request', false, 'ambiguous'])
  assert.deepEqual(twice.error?.detail?.candidates, [{ ref: 'm27', label: 'Standard', position: 1 }, { ref: 'm28', label: 'Standard', position: 2 }])
  assert.deepEqual(refs(c.desktop), [])

  // The Apple menu ends the intent the same way, on the foreground route as well. Asked for by name, that route
  // reads the path before it brings the window forward, so nothing comes forward for a path it refuses anyway.
  for (const strategy of ['auto', 'foreground'] as const) {
    const d = setup()
    d.desktop.menubar = bar()
    const apple = await d.router.menu(MAIL, ['Apple', 'Restart…'], { strategy })
    assert.deepEqual([apple.ok, apple.triedBackends, apple.error?.code, apple.error?.detail?.reason, apple.error?.detail?.pressed], [false, [strategy === 'auto' ? 'ax' : 'foreground'], 'bad_request', 'apple_menu', false])
    assert.deepEqual(refs(d.desktop), [], `${strategy}: no press, and no focus taken`)
    assert.equal(d.desktop.of('ax_tree').some(t => t.ref !== undefined), false, 'nothing under the Apple menu was read')
  }

  // The same for a path that ends at a menu: it is not pressed open, on any route, and nothing comes forward for it.
  for (const strategy of ['auto', 'foreground'] as const) {
    const d = setup()
    d.desktop.menubar = bar()
    const menu = await d.router.menu(MAIL, ['Format', 'Column'], { strategy })
    assert.deepEqual([menu.ok, menu.error?.code, menu.error?.detail?.reason, menu.error?.detail?.available, menu.error?.detail?.ref], [false, 'bad_request', 'submenu', ['AutoFit Selection'], 'm22'])
    assert.equal(menu.error?.message, '"Format > Column" is a menu, not a command, and a menu path ends at the item to choose; its items are in detail.available. Nothing was pressed.')
    assert.deepEqual(refs(d.desktop), [], `${strategy}: no press, and no focus taken`)
  }
  // And for a name that is only an ellipsis, which names nothing.
  const nameless = setup()
  nameless.desktop.menubar = bar()
  const dots = await nameless.router.menu(MAIL, ['Format', '...'], { strategy: 'foreground' })
  assert.deepEqual([dots.ok, dots.error?.code, dots.error?.message, refs(nameless.desktop), nameless.desktop.of('ax_tree')], [false, 'bad_request', 'every item of a menu path needs a name', [], []])

  // What the app in front can change is still walked in front: an item that is disabled in the background, and a
  // command like any other, which is read before the window comes forward and again once it has.
  const g = setup()
  let ahead = false
  g.desktop.menubar = () => bar(!ahead)
  g.desktop.onAct = f => { if (f.act === 'focus') ahead = true; return { method_used: f.method, ...(f.act === 'focus' ? { took_focus: true } : {}) } }
  const asked = await g.router.menu(MAIL, path, { strategy: 'foreground' })
  assert.deepEqual([asked.ok, asked.backendUsed, asked.triedBackends, refs(g.desktop)], [true, 'foreground', ['foreground'], [`focus:foreground:${MAIL}`, 'press:ax:m24']])

  // A path that stopped before its command delivered nothing, so a postcondition is not checked for it. A name
  // that is not in its menu is not a reason to bring the app forward either: a part of a title, or a slip of the
  // keys, ends the intent where the menus were read, with what the menu has in the detail and once.
  for (const name of ['Colunm', 'Col']) {
    const e = setup()
    e.desktop.menubar = bar()
    let checks = 0
    const verify = async () => { checks += 1; return { outcome: 'verified' as const, reads: 1, waitedMs: 0, checks: {} } }
    const typo = await e.router.run({ verb: 'menu', window: MAIL, path: ['Format', name, 'AutoFit Selection'] }, { verify })
    assert.deepEqual([typo.ok, typo.triedBackends, typo.error?.code, typo.error?.retryable, typo.verification], [false, ['ax'], 'not_found', false, undefined])
    assert.equal(typo.error?.message, `no menu item "${name}" in Format; its items are in detail.available. Nothing was pressed.`)
    assert.deepEqual(typo.error?.detail, { reason: 'missing', path: ['Format', name, 'AutoFit Selection'], index: 1, found: ['Format'], missing: name, available: ['Column', 'Row Height'], pressed: false })
    assert.deepEqual(typo.attempts.map(a => [a.backend, a.code, a.message]), [['ax', 'not_found', typo.error?.message]])
    assert.deepEqual(typo.skipped.map(s => s.backend), ['vla', 'foreground'])
    assert.equal(checks, 0)
    assert.deepEqual(refs(e.desktop), [], 'no focus was taken')
  }

  // Asked to walk the menus with the app in front, the router does, and the answer is the same.
  const f = setup()
  f.desktop.menubar = bar()
  const front = await f.router.menu(MAIL, ['Format', 'Colunm', 'AutoFit Selection'], { strategy: 'foreground' })
  assert.deepEqual([front.ok, front.triedBackends, front.error?.code, front.error?.detail?.available], [false, ['foreground'], 'not_found', ['Column', 'Row Height']])
  assert.equal(refs(f.desktop)[0], `focus:foreground:${MAIL}`)
})

test('a menu item disabled in the background is recovered by bringing the app forward and walking the menu bar again', async () => {
  // Finder's Duplicate and New Folder, and Numbers' Insert > Chart: enabled only while the app is active. `flagged`
  // is whether the tree already says so, or only the helper's refusal of the press does.
  const scene = (flagged: boolean, enabledOnceActive = true) => {
    const s = sessionFor({ vla: pointerModel().vla })
    const d = s.desktop
    // Notes is in front; Mail, the target, is behind it.
    d.windows.find(w => w.window === NOTES)!.front = true
    const state = { active: false, focusLeases: [] as (string | undefined)[] }
    const enabled = () => state.active && enabledOnceActive
    d.menubar = () => `m1 AXMenuBarItem "File"\n  m5 AXMenuItem "Duplicate" [cmd+d] press${flagged && !enabled() ? ' disabled' : ''}`
    d.onAct = f => {
      if (f.act === 'focus' && f.method === 'foreground') { state.active = f.window === MAIL; state.focusLeases.push(f.lease); return { method_used: 'foreground', took_focus: true } }
      if (f.act === 'press' && f.target.ref === 'm5' && !enabled()) throw new ScreenRefusal('unavailable', 'm5 (MenuItem "Duplicate") is disabled; nothing was done', { retryable: false, detail: { helper: true, helperCode: 'failed', reason: 'disabled' } })
      return { method_used: f.method }
    }
    const acts = () => d.of('act').map(a => `${a.act}:${a.method}:${a.target?.ref ?? a.window}`)
    return { ...s, state, acts }
  }

  for (const flagged of [true, false]) {
    const { desktop, session, state, acts } = scene(flagged)
    const result = await session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Duplicate'] })
    assert.equal(result.error, undefined)
    assert.deepEqual([result.ok, result.backendUsed, result.triedBackends], [true, 'foreground', ['ax', 'foreground']])
    // In the background the walk stops at the disabled item: unpressed when the tree says so, refused by the helper when not.
    assert.deepEqual([result.attempts[0]!.ok, result.attempts[0]!.code], [false, flagged ? 'needs_foreground' : 'unavailable'])
    assert.deepEqual(result.skipped.map(s => s.backend), ['vla'], 'a pointer model cannot see the menu bar of a native window')
    assert.deepEqual(acts(), [
      ...(flagged ? [] : ['press:ax:m5']),
      `focus:foreground:${MAIL}`, 'press:ax:m5', `focus:foreground:${NOTES}`,
    ], 'forward, the same accessibility walk, then the app that was in front gets its place back: File itself is never pressed open')
    assert.ok(desktop.of('act').every(a => a.act !== 'click' && a.target?.point === undefined), 'the menu bar is never clicked at a window point')
    assert.deepEqual(result.detail, { methodUsed: 'ax', path: ['File', 'Duplicate'], focused: true, focusRestored: true })
    assert.equal(state.active, false, 'Mail is behind Notes again')
    // The real pointer was held for the attempt and given back. Putting Notes back is covered by that lease, not Mail's.
    const foregroundLease = desktop.of('lease_set').find(l => l.foreground)!.lease
    const windowLease = desktop.of('lease_set').find(l => l.window === MAIL)!.lease
    assert.deepEqual(state.focusLeases, [windowLease, foregroundLease])
    assert.equal(session.leases.get('foreground'), undefined)
  }

  // Pinned to accessibility it stays in the background and says what it needs.
  const pinned = scene(true)
  const refused = await pinned.session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Duplicate'], strategy: 'ax' })
  assert.deepEqual([refused.ok, refused.error?.code, refused.error?.retryable, refused.error?.detail?.reason], [false, 'needs_foreground', false, 'disabled'])
  assert.match(refused.error!.message, /, so choose the path with strategy foreground\. Nothing was pressed\.$/)
  assert.deepEqual(pinned.acts(), [], 'nothing came forward, and nothing was pressed')

  // While the person is working the foreground is not ours to take: no focus is sent at all.
  const busy = scene(true)
  const waiting = sessionFor({ userActive: () => true })
  waiting.desktop.windows = busy.desktop.windows
  waiting.desktop.menubar = busy.desktop.menubar
  waiting.desktop.onAct = busy.desktop.onAct
  const denied = await waiting.session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Duplicate'] })
  assert.deepEqual([denied.ok, denied.error?.code], [false, 'user_active'])
  assert.ok(waiting.desktop.of('act').every(a => a.act !== 'focus'))

  // An item that stays disabled in front as well (nothing is selected): that is the app's own state, so the answer is
  // no longer that it needs the foreground. Nothing is pressed, and focus still goes back.
  const stuck = scene(true, false)
  const still = await stuck.session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Duplicate'] })
  assert.deepEqual([still.ok, still.error?.code, still.error?.retryable, still.triedBackends], [false, 'unavailable', false, ['ax', 'foreground']])
  assert.match(still.error!.message, /^menu item "File > Duplicate" is disabled with the app in front/)
  assert.deepEqual(still.error?.detail, { reason: 'disabled', path: ['File', 'Duplicate'], index: 1, found: ['File'], item: 'Duplicate', front: true, pressed: false })
  assert.deepEqual(stuck.acts(), [`focus:foreground:${MAIL}`, `focus:foreground:${NOTES}`])
  assert.equal(stuck.state.active, false)

  // With the target's own app already in front there is nothing to put back.
  const front = scene(true)
  front.desktop.windows.find(w => w.window === NOTES)!.front = false
  front.desktop.windows.find(w => w.window === MAIL)!.front = true
  const same = await front.session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Duplicate'] })
  assert.equal(same.ok, true)
  assert.deepEqual(front.acts().filter(a => a.startsWith('focus')), [`focus:foreground:${MAIL}`])
  assert.equal(same.detail?.focusRestored, undefined)
})

test('a menu command whose press may have happened ends the intent, and no other route presses it again', async () => {
  // What a released helper answers when the app met a press with an error, and when a press did not return.
  const errored = { ok: false, error: 'failed', detail: 'press failed (AXError -25204); it may have happened, so read the element before retrying', retryable: false }
  const hung = { ok: false, error: 'timeout', detail: 'press did not return within 2 s; read the element before retrying', retryable: false }
  const path = ['File', 'Export', 'PNG']
  const acts = (desktop: Desktop) => desktop.of('act').map(a => `${a.act}:${a.method}:${a.target?.ref ?? a.window}`)
  const fails = (desktop: Desktop, reply: typeof errored) => {
    desktop.onAct = f => {
      if (f.act === 'press') throw refusalFromHelper(reply)
      return { method_used: f.method, ...(f.act === 'focus' ? { took_focus: true } : {}) }
    }
  }

  // The default strategy. The foreground route is next, and it would walk the path and press PNG a second time.
  const sent: unknown[] = []
  for (const reply of [errored, hung]) {
    const a = setup()
    fails(a.desktop, reply)
    const auto = await a.router.menu(MAIL, path)
    sent.push([reply.error, auto.ok, auto.triedBackends, acts(a.desktop)])
  }
  assert.deepEqual(sent, [['failed', false, ['ax'], ['press:ax:m8']], ['timeout', false, ['ax'], ['press:ax:m8']]],
    'PNG is pressed once, whether the press errored or did not return, and the app is not brought forward to press it again')

  for (const reply of [errored, hung]) {
    const code = reply.error === 'timeout' ? 'timeout' : 'unavailable'
    const message = `"File > Export > PNG" was pressed and the press was not confirmed (${reply.detail}). The command may have run: read the window before choosing it again.`
    const a = setup()
    fails(a.desktop, reply)
    const auto = await a.router.menu(MAIL, path)
    assert.deepEqual([auto.ok, auto.backendUsed, auto.triedBackends, auto.error], [false, undefined, ['ax'],
      { code, message, retryable: false, detail: { helper: true, helperCode: reply.error, reason: 'delivery_unknown', path } }], reply.detail)

    // Asked for in front it ends the same way, and the window that was in front gets its place back.
    const b = setup()
    b.desktop.windows.find(w => w.window === NOTES)!.front = true
    fails(b.desktop, reply)
    const front = await b.router.menu(MAIL, path, { strategy: 'foreground' })
    assert.deepEqual([front.ok, front.triedBackends, front.error?.code, front.error?.message, front.error?.retryable, front.error?.detail?.reason], [false, ['foreground'], code, message, false, 'delivery_unknown'])
    assert.deepEqual(acts(b.desktop), [`focus:foreground:${MAIL}`, 'press:ax:m8', `focus:foreground:${NOTES}`])

    // With a postcondition the window is looked at once, after the one press, and no route follows.
    const c = setup()
    fails(c.desktop, reply)
    let checks = 0
    const verify = async () => { checks += 1; return { outcome: 'failed' as const, reads: 1, waitedMs: 0, checks: {} } }
    const checked = await c.router.run({ verb: 'menu', window: MAIL, path }, { verify })
    assert.deepEqual([checked.ok, checked.triedBackends, checked.error?.code, checked.error?.detail?.reason, checked.verification?.outcome, checks], [false, ['ax'], code, 'delivery_unknown', 'failed', 1])
    assert.deepEqual(acts(c.desktop), ['press:ax:m8'])
  }

  // A press on the way to the command is not this case. It only opens a menu that lists nothing while it is closed,
  // so the next route walks the path again, with or without a postcondition, and the command is still pressed once.
  // The same when the helper itself says that the press may have happened: it means the press, not the command.
  for (const reply of [errored, hung, { ...hung, reason: 'delivery_unknown' }]) {
    for (const expect of [false, true]) {
      const d = setup()
      const state = { forward: false, filled: false, checks: 0 }
      d.desktop.menubar = () => ['m1 AXMenuBarItem "File"', '  m2 AXMenu "File"', '    m5 AXMenuItem "Export"', '      m6 AXMenu "Export"', ...(state.filled ? ['        m8 AXMenuItem "PNG"'] : [])].join('\n')
      d.desktop.onAct = f => {
        if (f.act === 'focus') { state.forward = true; return { method_used: 'foreground', took_focus: true } }
        if (f.act === 'press' && f.target.ref === 'm5') { if (!state.forward) throw refusalFromHelper(reply); state.filled = true }
        return { method_used: f.method }
      }
      const verify = async () => { state.checks += 1; return { outcome: 'verified' as const, reads: 1, waitedMs: 0, checks: {} } }
      const opened = await d.router.run({ verb: 'menu', window: MAIL, path }, expect ? { verify } : {})
      assert.deepEqual([opened.ok, opened.backendUsed, opened.triedBackends, state.checks], [true, 'foreground', ['ax', 'foreground'], expect ? 1 : 0], reply.detail)
      assert.deepEqual([opened.attempts[0]!.code, /^File > Export lists nothing while it is closed, and the press that opens it was not confirmed \(.*\)\. No command was pressed\.$/.test(opened.attempts[0]!.message ?? '')],
        [reply.error === 'timeout' ? 'timeout' : 'unavailable', true])
      assert.deepEqual(acts(d.desktop), ['press:ax:m5', `focus:foreground:${MAIL}`, 'press:ax:m5', 'press:ax:m8'], 'Export is opened twice, which does nothing more, and PNG is pressed once')
    }
  }
})

test('a menu command the helper refuses while another window of its app is the key window is chosen with this one brought forward', async () => {
  // Two documents of one app. A command of the menu bar acts on the app's key window, so while the other document
  // is key the helper refuses the press rather than close the wrong one. Brought forward, this window is the key
  // one. Afterwards the window that was in front is in front again, and that goes for the other document too.
  const DRAFTS = 16
  const refusal = 'Mail\'s key window is another window, so a menu command would act there; within one foreground hold, bring this window forward (act focus, method foreground) and press again'
  const script = (desktop: Desktop, front: number = NOTES) => {
    desktop.windows.push({ window: DRAFTS, pid: 1, bundle: 'com.apple.Mail', app: 'Mail', title: 'Drafts', frame: { x: 40, y: 40, width: 800, height: 600 }, onscreen: true })
    desktop.windows.find(w => w.window === front)!.front = true
    // Mail's key window: its other document at first, then whichever of its windows was brought forward last.
    const state = { key: DRAFTS }
    desktop.menubar = 'm1 AXMenuBarItem "File"\n  m2 AXMenu "File"\n    m5 AXMenuItem "Close" [cmd+w] press'
    desktop.onAct = f => {
      if (f.act === 'focus' && f.method === 'foreground') {
        if (f.window === MAIL || f.window === DRAFTS) state.key = f.window
        return { method_used: 'foreground', took_focus: front === NOTES }
      }
      if (f.act === 'press' && state.key !== MAIL) throw new ScreenRefusal('needs_foreground', refusal, { retryable: true, detail: { helper: true, helperCode: 'needs_foreground', reason: 'key_window' } })
      return { method_used: f.method }
    }
    return { state, acts: () => desktop.of('act').map(a => `${a.act}:${a.method}:${a.target?.ref ?? a.window}`) }
  }
  const path = ['File', 'Close']

  // Another app is in front, and the other document is the key window of Mail behind it.
  const a = sessionFor({ vla: pointerModel().vla })
  const behind = script(a.desktop)
  const closed = await a.session.intent(alice, { verb: 'menu', window: MAIL, path })
  assert.equal(closed.error, undefined)
  assert.deepEqual([closed.ok, closed.backendUsed, closed.triedBackends], [true, 'foreground', ['ax', 'foreground']])
  assert.deepEqual([closed.attempts[0]!.code, closed.attempts[0]!.message], ['needs_foreground', refusal])
  assert.deepEqual(behind.acts(), ['press:ax:m5', `focus:foreground:${MAIL}`, 'press:ax:m5', `focus:foreground:${NOTES}`],
    'the press the helper refused went nowhere; the one that counts is sent with this window in front, and focus goes back')
  assert.equal(closed.detail?.focusRestored, true)

  // The other document is the window in front: the person is in it. It gets its place back as another app's window
  // does, so the command does not leave the two documents swapped.
  const s = sessionFor()
  const sibling = script(s.desktop, DRAFTS)
  const swapped = await s.session.intent(alice, { verb: 'menu', window: MAIL, path })
  assert.deepEqual([swapped.ok, swapped.backendUsed, swapped.triedBackends], [true, 'foreground', ['ax', 'foreground']])
  assert.deepEqual(sibling.acts(), ['press:ax:m5', `focus:foreground:${MAIL}`, 'press:ax:m5', `focus:foreground:${DRAFTS}`])
  assert.deepEqual([sibling.state.key, swapped.detail?.focusRestored], [DRAFTS, true])

  // A helper that owns the hand-back gives the key window back itself when the foreground lease ends (its own tests
  // are ForegroundHandoffTests), so the router sends no focus act of its own that could undo a hold in progress.
  const h = sessionFor()
  h.desktop.hello.capabilities = { foreground_restore: true }
  const held = script(h.desktop, DRAFTS)
  const viaHelper = await h.session.intent(alice, { verb: 'menu', window: MAIL, path })
  assert.deepEqual([viaHelper.ok, viaHelper.backendUsed], [true, 'foreground'])
  assert.deepEqual(held.acts(), ['press:ax:m5', `focus:foreground:${MAIL}`, 'press:ax:m5'])

  // Pinned to accessibility the refusal is the answer, with its reason: the command is not sent to the other document.
  const b = sessionFor()
  const pinnedActs = script(b.desktop).acts
  const pinned = await b.session.intent(alice, { verb: 'menu', window: MAIL, path, strategy: 'ax' })
  assert.deepEqual([pinned.ok, pinned.error?.code, pinned.error?.retryable, pinned.error?.message], [false, 'needs_foreground', true, refusal])
  assert.equal(pinned.error?.detail?.reason, 'key_window')
  assert.deepEqual(pinnedActs(), ['press:ax:m5'])

  // A refused press delivered nothing: a postcondition is checked once, after the press that was sent.
  const c = setup()
  script(c.desktop)
  let checks = 0
  const verify = async () => { checks += 1; return { outcome: 'verified' as const, reads: 1, waitedMs: 0, checks: {} } }
  const checked = await c.router.run({ verb: 'menu', window: MAIL, path }, { verify })
  assert.deepEqual([checked.ok, checked.backendUsed, checks], [true, 'foreground', 1])
})

test('scroll_until scrolls a step, checks for the text itself, and stops at the end of the content', async () => {
  // A page: wheel until the text is in view.
  const page = fakePage({ visibleAfter: 3 })
  const a = setup({ page: page.cdp, window: NOTES })
  a.desktop.tree = 'e1 AXWindow "Notes"'
  const found = await a.router.scrollUntil(NOTES, undefined, 'Chapter 9')
  assert.deepEqual([found.ok, found.backendUsed, found.triedBackends, found.detail], [true, 'cdp', ['ax', 'cdp'], { found: true, steps: 3 }])
  assert.deepEqual(page.log, ['wheel 400', 'wheel 400', 'wheel 400'])

  // A page that stops scrolling: not found is final, no other backend is asked to scroll the same thing.
  const stuck = fakePage({ stuck: true })
  const b = setup({ page: stuck.cdp, window: NOTES })
  b.desktop.tree = 'e1 AXWindow "Notes"'
  const ended = await b.router.scrollUntil(NOTES, undefined, 'Chapter 99', { direction: 'up' })
  assert.deepEqual([ended.ok, ended.error?.code, ended.error?.detail?.reason, ended.triedBackends], [false, 'not_found', 'end_reached', ['ax', 'cdp']])
  assert.deepEqual(stuck.log, ['wheel -400', 'wheel -400'])
  assert.equal(b.desktop.of('act').length, 0)

  // A native window: scroll events, with the accessibility tree as the check.
  const c = setup()
  let scrolls = 0
  c.desktop.onAct = f => { if (f.act === 'scroll') scrolls += 1; return { method_used: f.method } }
  c.desktop.tree = () => ['e1 AXWindow "Inbox"', `  e8 AXStaticText "Message ${scrolls + 1}"`, ...(scrolls >= 3 ? ['  e9 AXStaticText "Message 40"'] : [])].join('\n')
  const native = await c.router.scrollUntil(MAIL, { ref: 'e7' }, 'Message 40', { step: 8 })
  assert.deepEqual([native.ok, native.backendUsed, native.triedBackends, native.detail], [true, 'window_event', ['ax', 'window_event'], { found: true, steps: 3 }])
  assert.deepEqual(c.desktop.of('act').map(x => [x.act, x.target, x.dy, x.method]), Array(3).fill(['scroll', { ref: 'e7' }, 8, 'event']))

  // Already in the tree: one accessibility action brings it into view.
  const d = setup()
  const direct = await d.router.scrollUntil(MAIL, undefined, 'Message 1')
  assert.deepEqual([direct.ok, direct.backendUsed], [true, 'ax'])
  assert.deepEqual(d.desktop.of('act'), [{ act: 'action', window: MAIL, target: { ref: 'e8' }, name: 'scroll_to', method: 'ax' }])

  // Nothing changes when scrolling: the end is reported after two still steps.
  const e = setup()
  e.desktop.tree = 'e1 AXWindow "Inbox"\n  e8 AXStaticText "Message 1"'
  const still = await e.router.scrollUntil(MAIL, undefined, 'Message 40')
  assert.deepEqual([still.ok, still.error?.detail?.reason, still.triedBackends], [false, 'end_reached', ['ax', 'window_event']])
  assert.deepEqual(e.desktop.of('act').map(x => x.target), [{ point: { x: 400, y: 300 } }, { point: { x: 400, y: 300 } }], 'with no container the middle of the window is scrolled')
})

test('a pointer model saying it is done scrolling is not believed without the check', async () => {
  const { vla, model } = pointerModel({ rows: () => [[0.5, 0.5, 0, 0, -1]], status: 'complete' })
  const hidden = fakePage({ visibleAfter: 99 })
  const a = setup({ vla, page: hidden.cdp })
  const unconfirmed = await a.router.scrollUntil(MAIL, undefined, 'Chapter 9', { strategy: 'vla' })
  assert.deepEqual([unconfirmed.ok, unconfirmed.triedBackends, unconfirmed.error?.code], [false, ['vla'], 'not_found'])
  assert.match(unconfirmed.error!.message, /status:complete.*not visible/)
  assert.deepEqual(model.instructions, ['Scroll down until "Chapter 9" is visible'])

  const shown = fakePage({ visibleAfter: 0 })
  const b = setup({ vla, page: shown.cdp })
  const confirmed = await b.router.scrollUntil(MAIL, undefined, 'Chapter 9', { strategy: 'vla' })
  assert.deepEqual([confirmed.ok, confirmed.backendUsed], [true, 'vla'])
})

test('a scroll that may have happened does not end scroll_until: the next route reads first and goes on from there', async () => {
  // The helper's own lines for showing an element when the app did not confirm it. Showing it twice is the same as
  // showing it once, so they keep their words and name no reason, and the events route takes over.
  for (const [error, detail] of [
    ['failed', 'scrolltovisible failed (AXError -25204); it may have happened, so read the element before retrying'],
    ['timeout', 'scrolltovisible did not return within 2 s; read the element before retrying'],
  ] as const) {
    const { desktop, router } = setup()
    desktop.onAct = f => {
      if (f.name === 'scroll_to') throw new ScreenRefusal(error === 'timeout' ? 'timeout' : 'unavailable', detail, { retryable: false, detail: { helper: true, helperCode: error } })
      return { method_used: f.method }
    }
    const shown = await router.scrollUntil(MAIL, undefined, 'Message 1')
    assert.deepEqual([shown.ok, shown.backendUsed, shown.triedBackends, shown.detail, desktop.acts()], [true, 'window_event', ['ax', 'window_event'], { found: true, steps: 0 }, ['action:ax']], detail)
  }

  // A page that did not answer a wheel event: its backend does not name a reason for a scroll either, and events
  // scroll on from wherever the page is now.
  const lost = new ScreenRefusal('timeout', 'CDP Input.dispatchMouseEvent did not answer within 10 s. The input may have reached the page: read the page again before sending it again',
    { retryable: false, detail: { method: 'Input.dispatchMouseEvent' } })
  const page = setup({ page: Object.assign(fakePage().cdp, { wheel: async () => { throw lost } }), window: NOTES })
  let scrolls = 0
  page.desktop.onAct = f => { if (f.act === 'scroll') scrolls += 1; return { method_used: f.method } }
  page.desktop.tree = () => ['e1 AXWindow "Notes"', ...(scrolls >= 2 ? ['  e9 AXStaticText "Chapter 9"'] : [])].join('\n')
  const read = await page.router.scrollUntil(NOTES, undefined, 'Chapter 9')
  assert.deepEqual([read.ok, read.backendUsed, read.triedBackends, read.detail, page.desktop.acts()], [true, 'window_event', ['ax', 'cdp', 'window_event'], { found: true, steps: 2 }, ['scroll:event', 'scroll:event']])
})

// Blockers

test('a blocker is surfaced at once instead of working through every route', async () => {
  const a = setup({ vla: pointerModel().vla })
  a.desktop.onAct = () => { throw new ScreenRefusal('locked', 'the screen is locked or asleep') }
  const locked = await a.router.click(MAIL, 'Save')
  assert.deepEqual([locked.ok, locked.triedBackends, locked.error?.code], [false, ['ax'], 'locked'])
  assert.deepEqual(locked.blocker, { kind: 'locked', message: 'the screen is locked or asleep', surface: 'local-macos', detectedBy: 'refusal' })

  // An auth sheet took the input: named as the blocker, and no further route is tried against it.
  const b = setup()
  b.desktop.onAct = f => ({ method_used: f.method, blocked_by: { window: 99, title: 'Mail wants to make changes', app: 'SecurityAgent', bundle: 'com.apple.SecurityAgent' } })
  const sheet = await b.router.click(MAIL, 'Save')
  assert.deepEqual([sheet.ok, sheet.triedBackends, sheet.error?.code, sheet.blocker?.kind, sheet.blocker?.window], [false, ['ax'], 'blocked', 'auth_sheet', 99])

  // An ordinary dialog in front is reported as what took the input, not as a blocker.
  const c = setup()
  c.desktop.onAct = f => ({ method_used: f.method, blocked_by: { window: 98, title: 'Save changes?', app: 'Mail', bundle: 'com.apple.Mail' } })
  const dialog = await c.router.click(MAIL, 'Save')
  assert.deepEqual([dialog.ok, dialog.error?.code, dialog.blocker, (dialog.error?.detail?.blockedBy as { window: number }).window], [false, 'blocked', undefined, 98])

  // Every route failed for no stated reason: the window list is checked for a prompt nobody mentioned.
  const d = setup()
  d.desktop.only()
  d.desktop.windows.push({ window: 77, pid: 9, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true })
  const consent = await d.router.click(MAIL, 'Save')
  assert.deepEqual([consent.ok, consent.triedBackends, consent.blocker?.kind, consent.blocker?.detectedBy], [false, ['ax', 'window_event', 'foreground'], 'tcc_modal', 'window_list'])
})

// Session: policy before every call

test('a hidden app is refused everywhere and never reaches the helper', async () => {
  const { desktop, session, audit } = sessionFor()
  const windows = await session.windows(alice)
  assert.deepEqual(windows.map(w => w.window), [MAIL, NOTES, SETTINGS, NAMELESS], '1Password is not even listed')
  assert.deepEqual(desktop.of('windows')[0]!.hidden_bundles?.includes('com.1password.1password'), true, 'and the helper is told to keep it out of captures')
  desktop.calls = []
  await assert.rejects(session.look(alice, { window: VAULT }), refusal('hidden_app'))
  await assert.rejects(session.ax(alice, { window: VAULT }), refusal('hidden_app'))
  await assert.rejects(session.act(alice, { act: 'click', window: VAULT, target: { point: { x: 1, y: 1 } } }), refusal('hidden_app'))
  await assert.rejects(session.vla(alice, { window: VAULT, instruction: 'Click "Copy"' }), refusal('hidden_app'))
  const intent = await session.intent(alice, { verb: 'click', window: VAULT, target: 'Copy' })
  assert.deepEqual([intent.ok, intent.error?.code, intent.triedBackends], [false, 'hidden_app', []])
  assert.deepEqual(desktop.calls.map(c => c.op).filter(op => op !== 'windows'), [], 'nothing was captured, read or sent')
  assert.equal(session.leases.all().length, 0)
  const denials = audit.filter(e => e.event === 'policy.decision' && e.effect === 'deny')
  assert.equal(denials.length, 5)
  assert.ok(denials.every(e => e.detail?.matchedRule === 'default:com.1password.1password:hidden'))

  // The user can open it up, and then it behaves like any app.
  const opened = sessionFor({ config: { bundles: { 'com.1password.1password': 'drive' } } })
  assert.equal((await opened.session.windows(alice)).length, 5)
  assert.equal((await opened.session.intent(alice, { verb: 'click', window: VAULT, target: { point: { x: 1, y: 1 } }, strategy: 'event' })).ok, true)
})

test('the readonly profile observes but denies every act', async () => {
  const { desktop, session } = sessionFor({ config: { defaultProfile: 'readonly' } })
  assert.equal((await session.windows(alice)).length, 4)
  assert.equal((await session.ax(alice, { window: MAIL })).text, TREE)
  assert.equal((await session.look(alice, { window: MAIL })).window, MAIL)
  await assert.rejects(session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } }), refusal('policy_denied'))
  await assert.rejects(session.act(alice, { act: 'click', window: MAIL, target: { ref: 'e3' }, method: 'foreground' }), refusal('policy_denied'))
  await assert.rejects(session.vla(alice, { window: MAIL, instruction: 'Click "Save"' }), refusal('policy_denied'))
  for (const strategy of ['auto', 'ax', 'event', 'foreground'] as const) {
    const result = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', strategy })
    assert.deepEqual([result.ok, result.error?.code, result.triedBackends], [false, 'policy_denied', []], strategy)
  }
  assert.equal(desktop.of('act').length, 0)
  assert.equal(desktop.of('lease_set').length, 0)
  assert.equal(session.leases.all().length, 0)
})

test('the default concurrent profile allows background work, and the foreground only while the user is idle', async () => {
  let active: boolean | undefined = false
  const { desktop, session } = sessionFor({ userActive: () => active })
  assert.equal((await session.health()).profile, 'concurrent')
  assert.equal((await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } })).methodUsed, 'auto')
  assert.equal((await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })).backendUsed, 'ax')

  // Idle: the real pointer is available, held under the foreground lease for just that attempt.
  const idle = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', strategy: 'foreground' })
  assert.deepEqual([idle.ok, idle.backendUsed], [true, 'foreground'])
  assert.deepEqual(desktop.of('lease_set').map(l => l.foreground ? 'foreground' : l.window), [MAIL, 'foreground'])
  assert.equal(session.leases.get('foreground'), undefined)
  assert.equal(session.leases.holds(MAIL, alice.id), true)

  // The user comes back, or it is not known: the foreground is refused as user_active, retryable, and background work goes on.
  for (const state of [true, undefined]) {
    active = state
    const busy = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', strategy: 'foreground' })
    assert.deepEqual([busy.ok, busy.error?.code, busy.error?.retryable, busy.triedBackends], [false, 'user_active', true, ['foreground']])
    await assert.rejects(session.act(alice, { act: 'drag', window: MAIL, target: { point: { x: 1, y: 1 } }, to: { point: { x: 5, y: 5 } }, method: 'foreground' }), refusal('user_active'))
    assert.equal((await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })).ok, true)
  }
  assert.equal(desktop.of('act').filter(a => a.method === 'foreground').length, 1)

  // In auto, a denied foreground route is one more failed attempt after the ones that were allowed.
  desktop.only('foreground')
  const auto = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })
  assert.deepEqual([auto.ok, auto.triedBackends, auto.attempts.map(a => a.code)], [false, ['ax', 'window_event', 'foreground'], ['unavailable', 'needs_foreground', 'user_active']])
})

test('the supervised profile asks before the foreground, and the answer decides', async () => {
  const asked: ApprovalRequest[] = []
  let approve = true
  const { desktop, session } = sessionFor({ config: { defaultProfile: 'supervised' }, approvals: { requestApproval: async request => { asked.push(request); return { approved: approve, by: 'reviewer' } } } })
  assert.equal((await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })).backendUsed, 'ax')
  assert.equal(asked.length, 0, 'background work needs no approval')

  const approved = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', strategy: 'foreground' })
  assert.deepEqual([approved.ok, approved.backendUsed], [true, 'foreground'])
  assert.equal(asked.length, 1)
  assert.deepEqual([asked[0]!.actionClass, asked[0]!.bundle, asked[0]!.caller.id, asked[0]!.profile, asked[0]!.targetDescription], ['act.foreground', 'com.apple.Mail', 'agent-a', 'supervised', 'click in Mail'])

  approve = false
  const refused = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', strategy: 'foreground' })
  assert.deepEqual([refused.ok, refused.error?.code, refused.triedBackends], [false, 'approval_denied', ['foreground']])
  await assert.rejects(session.act(alice, { act: 'click', window: MAIL, target: { ref: 'e3' }, method: 'foreground' }), refusal('approval_denied'))
  assert.equal(desktop.of('act').filter(a => a.method === 'foreground').length, 1)

  // Nobody to ask: a prompt is a refusal, never a silent yes.
  const alone = sessionFor({ config: { defaultProfile: 'supervised' } })
  await assert.rejects(alone.session.act(alice, { act: 'click', window: MAIL, target: { ref: 'e3' }, method: 'foreground' }), refusal('approval_unavailable'))
  assert.equal(alone.desktop.of('act').length, 0)
})

test('sensitive apps, look-only apps and profile bindings are honoured per call', async () => {
  const asked: ApprovalRequest[] = []
  const { desktop, session } = sessionFor({
    config: { bundles: { 'com.apple.Notes': 'look' }, callers: { 'agent-b': 'readonly' }, trustTiers: { 'small-model': 'supervised' } },
    approvals: { requestApproval: async request => { asked.push(request); return { approved: request.caller.id === 'agent-a' } } },
  })
  // System Settings is driven like any app: nobody is asked.
  assert.equal((await session.act(alice, { act: 'press', window: SETTINGS, target: { ref: 'e3' } })).methodUsed, 'auto')
  assert.equal(asked.length, 0)
  // The system's own password prompt is act.sensitive, which the default profile prompts for.
  desktop.windows.push({ window: 16, pid: 6, bundle: 'com.apple.SecurityAgent', app: 'SecurityAgent', title: '', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true })
  await session.act(alice, { act: 'press', window: 16, target: { ref: 'e3' } })
  assert.deepEqual(asked.map(r => [r.actionClass, r.bundle]), [['act.sensitive', 'com.apple.SecurityAgent']])
  // A caller can mark any act as sensitive.
  await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' }, sensitive: true })
  assert.equal(asked.length, 2)

  // Look-only by rule, and look-only for want of a bundle id.
  await assert.rejects(session.act(alice, { act: 'press', window: NOTES, target: { ref: 'e3' } }), refusal('look_only'))
  assert.equal((await session.ax(alice, { window: NOTES })).window, NOTES)
  assert.equal((await session.intent(alice, { verb: 'click', window: NAMELESS, target: 'OK' })).error?.code, 'look_only')

  // Bob is bound to readonly; a small model is supervised.
  await assert.rejects(session.act(bob, { act: 'press', window: MAIL, target: { ref: 'e3' } }), refusal('policy_denied'))
  const small: Caller = { id: 'agent-c', name: 'Agent C', trustTier: 'small-model' }
  await assert.rejects(session.act(small, { act: 'click', window: SETTINGS, target: { ref: 'e3' }, sensitive: true }), refusal('approval_denied'))
  assert.equal(desktop.of('act').length, 3)
})

test('System Settings opens and is driven under the default profile with nobody to ask; password managers stay hidden and marked acts still prompt', async () => {
  const launches: string[] = []
  const ids: Record<string, string> = { 'System Settings': 'com.apple.systempreferences', '1Password': 'com.1password.1password', SecurityAgent: 'com.apple.SecurityAgent' }
  const launcher = { bundleOf: async (app: string) => ids[app], launch: async (app: string) => { launches.push(app) } }
  // No approval handler at all, as on the standalone CLI.
  const { desktop, session, audit } = sessionFor({ launcher, openSettleMs: 0 })
  assert.equal(session.policy.profileFor(alice).profile.name, 'concurrent')

  const opened = await session.open(alice, { app: 'System Settings' })
  assert.deepEqual([opened.bundle, opened.windows.map(w => w.window), launches], ['com.apple.systempreferences', [SETTINGS], ['System Settings']])
  assert.equal(audit.find(e => e.event === 'screen.open')?.actionClass, 'act.background', 'starting an app is not a sensitive act')
  assert.equal((await session.act(alice, { act: 'press', window: SETTINGS, target: { ref: 'e3' } })).methodUsed, 'auto')
  const toggled = await session.intent(alice, { verb: 'click', window: SETTINGS, target: 'Save' })
  assert.deepEqual([toggled.ok, toggled.backendUsed], [true, 'ax'])
  assert.deepEqual(desktop.of('act').map(a => a.window), [SETTINGS, SETTINGS])
  // Bringing it forward is a foreground act, not a sensitive one.
  await session.open(alice, { app: 'System Settings', activate: true })
  assert.equal(audit.filter(e => e.event === 'screen.open').at(-1)?.actionClass, 'act.foreground')

  // A password manager is hidden: not listed, not opened, not driven.
  assert.equal((await session.windows(alice)).some(w => w.window === VAULT), false)
  await assert.rejects(session.open(alice, { app: '1Password' }), refusal('hidden_app'))
  await assert.rejects(session.act(alice, { act: 'press', window: VAULT, target: { ref: 'e3' } }), refusal('hidden_app'))
  // An act the caller marks sensitive still needs a person, and so does the system's password prompt.
  await assert.rejects(session.act(alice, { act: 'press', window: SETTINGS, target: { ref: 'e3' }, sensitive: true }), refusal('approval_unavailable'))
  desktop.windows.push({ window: 16, pid: 6, bundle: 'com.apple.SecurityAgent', app: 'SecurityAgent', title: '', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true })
  await assert.rejects(session.act(alice, { act: 'type', window: 16, text: 'hunter2' }), refusal('approval_unavailable'))
  assert.deepEqual(launches, ['System Settings', 'System Settings'])
  assert.equal(desktop.of('act').length, 2)

  // A person who wants to be asked about System Settings says so in the policy file, and then the launch asks too.
  const strict = sessionFor({ launcher, openSettleMs: 0, config: { bundles: { 'com.apple.systempreferences': 'prompt' } } })
  await assert.rejects(strict.session.open(alice, { app: 'System Settings' }), refusal('approval_unavailable'))
  await assert.rejects(strict.session.act(alice, { act: 'press', window: SETTINGS, target: { ref: 'e3' } }), refusal('approval_unavailable'))
  assert.equal(launches.length, 2)
})

test('open waits out a splash screen and says what is in front, apart from what was asked', async () => {
  const app = { pid: 9, bundle: 'org.audacityteam.audacity', app: 'Audacity', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }
  const splash = { ...app, window: 70, title: '' }, main = { ...app, window: 71, title: 'Audacity', front: true }
  const scripted = (after: (desktop: Desktop) => void, options: Partial<SessionOptions> = {}) => {
    const made = sessionFor({ openSettleMs: 80, ...options, launcher: { bundleOf: async () => app.bundle, launch: async () => { made.desktop.windows.push(splash); setTimeout(() => after(made.desktop), 30) } } })
    return made
  }
  const swap = (desktop: Desktop): void => { desktop.windows = desktop.windows.filter(w => w.window !== 70).concat(main) }

  // The splash is listed first and is gone a moment later: the window that replaced it is the one returned.
  const replaced = await scripted(swap).session.open(alice, { app: 'Audacity' })
  assert.deepEqual([replaced.windows.map(w => w.window), replaced.settled, replaced.timedOut], [[71], true, undefined])
  // It was started in the background and came forward by itself: both are said.
  assert.deepEqual([replaced.activated, replaced.front], [false, true])

  // With no settle wait the first window listed is the answer, as before.
  const hasty = await scripted(swap, { openSettleMs: 0 }).session.open(alice, { app: 'Audacity' })
  assert.deepEqual([hasty.windows.map(w => w.window), hasty.settled], [[70], undefined])

  // The splash closes before the main window is up: the wait for a window goes on.
  const gap = await scripted(desktop => { desktop.windows = desktop.windows.filter(w => w.window !== 70); setTimeout(() => desktop.windows.push({ ...main, front: false }), 150) }).session.open(alice, { app: 'Audacity' })
  assert.deepEqual([gap.windows.map(w => w.window), gap.settled, gap.front], [[71], true, false])
  // And when none ever comes, that is a timeout, not a dead window number.
  const dead = await scripted(desktop => { desktop.windows = desktop.windows.filter(w => w.window !== 70) }).session.open(alice, { app: 'Audacity', timeoutMs: 200 })
  assert.deepEqual([dead.windows, dead.timedOut], [[], true])

  // A window that stays is returned unchanged, and an app that already had one is not waited on.
  const steady = scripted(() => {})
  const kept = await steady.session.open(alice, { app: 'Audacity' })
  assert.deepEqual([kept.windows.map(w => w.window), kept.settled, kept.front], [[70], undefined, undefined])
  const lists = steady.desktop.of('windows').length
  await steady.session.open(alice, { app: 'Audacity', activate: true })
  assert.equal(steady.desktop.of('windows').length, lists + 2, 'one list before the launch and one after: no settle read')
})

test('an act says what it did apart from how it was delivered, and a look says when its edge was clamped or its crop applied', async () => {
  const { desktop, session } = sessionFor()
  desktop.onAct = f => ({ method_used: f.method ?? 'auto', effect: f.act === 'click' ? 'no_effect' : f.act === 'type' ? 'changed' : 'odd', took_focus: true, focus_restored: f.act === 'type' })
  const click = await session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 98, y: 182 } }, method: 'event' })
  assert.deepEqual([click.methodUsed, click.effect, click.tookFocus, click.focusRestored], ['event', 'no_effect', true, false])
  const typed = await session.act(alice, { act: 'type', window: MAIL, text: 'Drink' })
  assert.deepEqual([typed.effect, typed.focusRestored], ['changed', true])
  assert.equal('effect' in await session.act(alice, { act: 'keys', window: MAIL, keys: ['return'] }), false, 'a verdict the helper did not give is not made up')
  // An intent carries the verdict of the act that did it.
  desktop.onAct = f => ({ method_used: f.method ?? 'auto', effect: 'unknown' })
  assert.equal((await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })).detail?.effect, 'unknown')

  // This helper caps the long side at 1600 pixels and cannot crop.
  const wide = await session.look(alice, { window: MAIL, edge: 3008, crop: { x: 10, y: 20, width: 300, height: 40 } })
  const sent = desktop.of('capture').at(-1)!
  assert.deepEqual([sent.target, sent.edge, sent.rect], [{ window: MAIL }, 3008, { x: 10, y: 20, width: 300, height: 40 }])
  assert.deepEqual(wide.edge, { requested: 3008, longest: 1600, clamped: true })
  assert.deepEqual(wide.crop, { requested: { x: 10, y: 20, width: 300, height: 40 }, applied: false })
  const fits = await session.look(alice, { window: MAIL, edge: 1280 })
  assert.deepEqual([fits.edge, fits.crop], [{ requested: 1280, longest: 1600, clamped: false }, undefined])
  const plain = await session.look(alice, { window: MAIL })
  assert.deepEqual([plain.edge, 'edge' in desktop.of('capture').at(-1)!, 'rect' in desktop.of('capture').at(-1)!], [undefined, false, false])
})

test('look keeps the shot and reports native occlusion only for the captured region', async () => {
  const { session, desktop } = sessionFor()
  const request = desktop.request.bind(desktop)
  let whole = false
  desktop.request = async (op, fields) => {
    const reply = await request(op, fields)
    if (op !== 'capture') return reply
    if (fields?.rect) return { ...reply, rect: fields.rect, occluded: true, occludedBy: [NOTES, SETTINGS] }
    return whole ? { ...reply, occluded: true, occludedBy: [NOTES] } : { ...reply, occluded: false }
  }
  const partial = await session.look(alice, { window: MAIL })
  assert.deepEqual([partial.occluded, partial.occludedBy], [undefined, undefined])
  const cut = await session.look(alice, { window: MAIL, crop: { x: 150, y: 150, width: 50, height: 50 } })
  assert.deepEqual([cut.crop?.applied, cut.occluded, cut.occludedBy], [true, true, [NOTES, SETTINGS]])
  whole = true
  const full = await session.look(alice, { window: MAIL })
  assert.deepEqual([full.occluded, full.occludedBy], [true, [NOTES]])
  assert.ok(full.shot && full.path)
  await session.close()
})

// Session: many agents

test('two agents drive two windows at the same time without waiting for each other', async () => {
  const { desktop, session } = sessionFor()
  desktop.actDelayMs = 60
  const [a, b] = await Promise.all([
    session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' }),
    session.intent(bob, { verb: 'click', window: NOTES, target: 'Save' }),
  ])
  assert.deepEqual([a.ok, b.ok, a.backendUsed, b.backendUsed], [true, true, 'ax', 'ax'])
  // Overlap is the proof: the second act began while the first was still running.
  assert.equal(desktop.maxTogether, 2, 'both acts were in flight together')
  assert.equal(session.leases.holds(MAIL, alice.id), true)
  assert.equal(session.leases.holds(NOTES, bob.id), true)
  // Each window is leased to its own agent in the helper too, with that agent's cursor colour.
  assert.deepEqual(desktop.of('lease_set').map(l => [l.window, l.agent.id, l.agent.colour]).sort(), [[MAIL, 'agent-a', '#e55'], [NOTES, 'agent-b', '#55e']])
  const leaseOf = (window: number) => desktop.of('lease_set').find(l => l.window === window)!.lease
  assert.deepEqual(desktop.of('act').map(x => [x.window, x.lease]).sort(), [[MAIL, leaseOf(MAIL)], [NOTES, leaseOf(NOTES)]])
  assert.notEqual(leaseOf(MAIL), leaseOf(NOTES))

  // A longer run: many acts each, interleaved, and never two on one window at once.
  desktop.actDelayMs = 5
  const burst = (who: Caller, window: number) => Promise.all(Array.from({ length: 6 }, () => session.act(who, { act: 'press', window, target: { ref: 'e3' } })))
  await Promise.all([burst(alice, MAIL), burst(bob, NOTES)])
  assert.equal(desktop.of('act').length, 14)
  assert.equal(desktop.of('lease_set').length, 2, 'a held lease is not announced again')
})

test('two agents on the same window take turns: the second waits, is told who holds it, and gets it on release', async () => {
  const { desktop, session } = sessionFor({ leaseTimeoutMs: 40 })
  desktop.actDelayMs = 20
  await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } })

  // Bob wants the same window: refused as busy after his wait, with the holder named, and nothing sent.
  const t0 = Date.now()
  await assert.rejects(session.act(bob, { act: 'press', window: MAIL, target: { ref: 'e3' } }), (e: unknown) => {
    const r = e as ScreenRefusal
    return refusal('busy')(e) && r.retryable === true && r.detail?.holder === 'Agent A' && r.detail?.holderId === 'agent-a'
  })
  assert.ok(Date.now() - t0 >= 35, 'he waited his turn first')
  const viaIntent = await session.intent(bob, { verb: 'click', window: MAIL, target: 'Save' })
  assert.deepEqual([viaIntent.ok, viaIntent.error?.code, viaIntent.error?.retryable, viaIntent.triedBackends], [false, 'busy', true, []])
  assert.equal(desktop.of('act').length, 1)

  // Meanwhile another window is his for the taking: contention is per window.
  assert.equal((await session.act(bob, { act: 'press', window: NOTES, target: { ref: 'e3' } })).methodUsed, 'auto')

  // Alice lets go while Bob is waiting: he gets the window and his act goes through.
  const waiting = session.act(bob, { act: 'press', window: MAIL, target: { ref: 'e3' } })
  await sleep(10)
  assert.deepEqual(session.leases.waiting(MAIL).map(c => c.id), ['agent-b'])
  session.release(alice, MAIL)
  assert.equal((await waiting).methodUsed, 'auto')
  assert.equal(session.leases.holds(MAIL, bob.id), true)
  assert.equal(desktop.maxPerWindow, 1, 'never two agents in one window at once')
  assert.equal(desktop.of('lease_clear').length, 1, 'the helper was told the first lease ended')
  await assert.rejects(async () => session.release(alice, MAIL), refusal('not_held'))

  // Ending a caller gives back everything it holds.
  session.end(bob)
  assert.equal(session.leases.all().length, 0)
  assert.equal(desktop.of('lease_clear').length, 3)
})

test('the real pointer is one for everybody: foreground acts on different windows run one at a time', async () => {
  const { desktop, session } = sessionFor({ leaseTimeoutMs: 500 })
  desktop.actDelayMs = 25
  const [a, b] = await Promise.all([
    session.intent(alice, { verb: 'drag', window: MAIL, from: { point: { x: 1, y: 1 } }, to: { point: { x: 9, y: 9 } } }),
    session.intent(bob, { verb: 'drag', window: NOTES, from: { point: { x: 1, y: 1 } }, to: { point: { x: 9, y: 9 } } }),
  ])
  assert.deepEqual([a.ok, b.ok, a.backendUsed, b.backendUsed], [true, true, 'foreground', 'foreground'])
  assert.equal(desktop.maxForeground, 1)
  assert.equal(session.leases.get('foreground'), undefined, 'and it is given back after each')
  assert.deepEqual(desktop.acts(), ['drag:foreground', 'drag:foreground'])
})

test('concurrent agents share one pointer model through the queue while each drives its own window', async () => {
  const { model, vla } = pointerModel({ delayMs: 3 })
  const { desktop, session } = sessionFor({ vla })
  const [a, b] = await Promise.all([
    session.intent(alice, { verb: 'click', window: MAIL, target: 'the red dot', strategy: 'vla' }),
    session.intent(bob, { verb: 'click', window: NOTES, target: 'the blue dot', strategy: 'vla' }),
  ])
  assert.deepEqual([a.ok, b.ok, a.backendUsed, b.backendUsed], [true, true, 'vla', 'vla'])
  assert.equal(model.maxOccupancy, 1, 'the single-occupant server never saw two clients')
  assert.deepEqual(model.instructions.sort(), ['Click "the blue dot"', 'Click "the red dot"'])
  assert.deepEqual(desktop.of('act').map(x => x.window).sort(), [MAIL, NOTES])
})

// Session: plumbing

test('shot pixels become window points, and a shot goes stale when the window changes', async () => {
  const { desktop, session } = sessionFor()
  const look = await session.look(alice, { window: MAIL, annotate: true })
  assert.deepEqual([look.path, look.size, look.scale, look.generation], ['/tmp/shot-11.jpg', { width: 1600, height: 1200 }, 2, 1])
  assert.equal(session.shots.get(look.shot).caller, 'agent-a')
  await session.act(alice, { act: 'click', window: MAIL, target: { shot: look.shot, x: 400, y: 300 }, method: 'event' })
  assert.deepEqual(desktop.of('act')[0]!.target, { point: { x: 200, y: 150 } })
  const viaIntent = await session.intent(alice, { verb: 'click', window: MAIL, target: { shotPoint: { shot: look.shot, x: 100, y: 50 } }, strategy: 'event' })
  assert.equal(viaIntent.ok, true)
  assert.deepEqual(desktop.of('act')[1]!.target, { point: { x: 50, y: 25 } })
  await assert.rejects(session.act(alice, { act: 'click', window: MAIL, target: { shot: 'shot_nope', x: 1, y: 1 } }), refusal('no_shot'))
  await assert.rejects(session.act(alice, { act: 'click', window: MAIL, target: { shot: look.shot, x: 9999, y: 1 } }), refusal('bad_point'))

  // The window is resized: the old shot's pixels no longer mean anything.
  desktop.windows[0] = { ...desktop.windows[0], frame: { x: 0, y: 0, width: 900, height: 600 } }
  desktop.emit({ event: 'window_changed', window: MAIL, generation: 2 })
  await assert.rejects(session.act(alice, { act: 'click', window: MAIL, target: { shot: look.shot, x: 400, y: 300 } }), refusal('stale_shot'))
  const stale = await session.intent(alice, { verb: 'click', window: MAIL, target: { shotPoint: { shot: look.shot, x: 100, y: 50 } } })
  assert.equal(stale.error?.code, 'stale_shot')
  await assert.rejects(session.act(alice, { act: 'click', window: 999, target: { point: { x: 1, y: 1 } } }), refusal('no_window'))
})

test('the pointer model plumbing refuses as vla_unavailable when there is none, and runs when there is', async () => {
  for (const vla of [undefined, new VlaBackend(), pointerModel({ down: true }).vla]) {
    const { desktop, session } = sessionFor(vla ? { vla } : {})
    await assert.rejects(session.vla(alice, { window: MAIL, instruction: 'Click "Save"' }), refusal('vla_unavailable'))
    assert.equal(desktop.of('act').length, 0)
    // Everything that is not the pointer model carries on.
    assert.equal((await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })).ok, true)
  }
  const { model, vla } = pointerModel()
  const { desktop, session, audit } = sessionFor({ vla })
  const results = await session.vla(alice, { window: MAIL, instructions: ['Click "File"', 'Click "Export"'] })
  assert.deepEqual(results.map(r => [r.ok, r.outcome]), [[true, 'released:left'], [true, 'released:left']])
  assert.deepEqual(model.instructions, ['Click "File"', 'Click "Export"'])
  assert.deepEqual(desktop.acts(), ['click:event', 'click:event'])
  assert.equal(desktop.of('stream_stop').length, 1)
  await session.vla(alice, { window: MAIL, instruction: 'Click "Save"', foreground: true })
  assert.equal(desktop.acts().at(-1), 'click:foreground')
  assert.equal(session.leases.get('foreground'), undefined)
  await assert.rejects(session.vla(alice, { window: MAIL }), refusal('bad_request'))
  // A stream the helper refuses still gives the real pointer back.
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => { if (op === 'stream_start') throw new ScreenRefusal('no_grant', 'screen recording is not granted'); return request(op, fields) }
  await assert.rejects(session.vla(alice, { window: MAIL, instruction: 'Click "Save"', foreground: true }), refusal('no_grant'))
  assert.equal(session.leases.get('foreground'), undefined)
  desktop.request = request
  assert.deepEqual(audit.filter(e => e.event === 'screen.vla').map(e => [e.effect, e.actionClass]), [['ok', 'act.background'], ['ok', 'act.foreground']])
})

test('every call leaves an audit entry: the decision, and what came of it', async () => {
  const { session, audit } = sessionFor()
  await session.windows(alice)
  await session.ax(alice, { window: MAIL })
  await session.look(alice, { window: MAIL })
  await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } })
  await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })
  const decisions = audit.filter(e => e.event === 'policy.decision')
  assert.deepEqual(decisions.map(e => [e.actionClass, e.effect]), [
    ['observe.metadata', 'allow'], ['observe.ax', 'allow'], ['observe.pixels', 'allow'], ['act.background', 'allow'], ['observe.ax', 'allow'], ['act.background', 'allow'],
  ])
  assert.ok(decisions.every(e => e.caller?.id === 'agent-a'))
  const outcome = audit.find(e => e.event === 'intent.result')!
  assert.deepEqual([outcome.effect, outcome.bundle, outcome.detail?.backendUsed, outcome.detail?.triedBackends], ['ok', 'com.apple.Mail', 'ax', ['ax']])
  assert.deepEqual(audit.filter(e => e.event.startsWith('screen.')).map(e => e.event), ['screen.look', 'screen.act'])
  // A sink that throws does not break the call.
  const broken = sessionFor({ audit: { record: () => { throw new Error('disk full') } } })
  assert.equal((await broken.session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })).ok, true)
})

test('the audit says when a type clicked its field or sent keys the app did not confirm', async () => {
  const { session, desktop, audit } = sessionFor()
  const type = () => session.act(alice, { act: 'type', window: MAIL, text: 'Hello', target: { ref: 'e5' } })
  desktop.onAct = () => ({ method_used: 'event', effect: 'changed', focus_click: true, focus_confirmed: false, caret_at_end: true })
  const typed = await type()
  assert.deepEqual([typed.focusClick, typed.focusConfirmed, typed.caretAtEnd], [true, false, true])
  desktop.onAct = () => ({ method_used: 'event', effect: 'changed' })
  await type()
  desktop.onAct = () => { throw refusalFromHelper({ error: 'needs_foreground', retryable: false, reason: 'focus_elsewhere', focus_click: true, detail: 'Mail kept its keyboard focus on textField "Search"' }) }
  await assert.rejects(type(), refusal('needs_foreground'))
  const acts = audit.filter(e => e.event === 'screen.act')
  assert.deepEqual(acts.map(e => [e.effect, e.detail?.focusClick, e.detail?.focusConfirmed]), [['ok', true, false], ['ok', undefined, undefined], ['refused', true, undefined]])
  assert.deepEqual(Object.keys(acts[1]!.detail!).sort(), ['act', 'methodUsed', 'window'], 'a type that did neither adds nothing to its entry')
  assert.equal(JSON.stringify(acts).includes('Hello'), false, 'and the text is never there')
  await session.close()
})

test('an intent says when its type clicked the field, went unconfirmed or left the caret where the click put it', async () => {
  const { router, desktop } = setup()
  let reply: Record<string, unknown> = { method_used: 'event', effect: 'changed', focus_click: true, focus_confirmed: false, caret_at_end: false }
  desktop.onAct = f => {
    if (f.act === 'set_value') throw refusalFromHelper({ error: 'failed', retryable: true, detail: 'the element refused the value; nothing was written' })
    return reply
  }
  const typed = await router.setField(MAIL, { ref: 'e5' }, 'Hello')
  assert.deepEqual([typed.ok, typed.backendUsed, typed.detail?.focusClick, typed.detail?.focusConfirmed, typed.detail?.caretAtEnd], [true, 'window_event', true, false, false])
  reply = { method_used: 'event', effect: 'changed' }
  const plain = await router.setField(MAIL, { ref: 'e5' }, 'Hello')
  assert.deepEqual([plain.ok, 'focusClick' in plain.detail!, 'focusConfirmed' in plain.detail!, 'caretAtEnd' in plain.detail!], [true, false, false, false])
})

test('health names what works, what is in the way and who holds what', async () => {
  const { vla } = pointerModel({ down: true })
  const { desktop, session } = sessionFor({ vla })
  await session.lease(alice, MAIL)
  const health = await session.health()
  assert.equal(health.surface, 'local-macos')
  assert.deepEqual(Object.fromEntries(Object.entries(health.backends).map(([id, h]) => [id, h.available ? 'up' : h.reason])), { ax: 'up', window_event: 'up', foreground_event: 'up', cdp: 'unconfigured', vla: 'unreachable' })
  assert.deepEqual(health.leases.map(l => [l.key, l.caller]), [[MAIL, 'Agent A']])
  assert.equal(health.blocker, undefined)
  desktop.hello = { ...desktop.hello, locked: true }
  const locked = await session.health()
  assert.equal(locked.blocker?.kind, 'locked')
  assert.equal(locked.backends.ax.reason, 'locked')
  assert.equal((await session.blocker())?.kind, 'locked')
  session.close()
  assert.equal(session.leases.all().length, 0)
})

// Session: a headless page with no helper at all

test('a headless page is a window of its own: routed over DevTools, leased, and never waiting on a person', async () => {
  const { cdp, log } = fakePage()
  const registry = new CapabilityRegistry({ surface: 'headless-cdp' })
  const page = registry.attachCdp(cdp)
  const dir = await mkdtemp(join(tmpdir(), 'cs-shots-'))
  try {
    const session = new DesktopSession({ registry, shotDir: dir })
    assert.equal(session.userActive(), false, 'nobody shares a headless surface')
    const windows = await session.windows(alice)
    assert.deepEqual(windows.map(w => [w.window, w.bundle, w.title]), [[-1, 'com.google.Chrome', 'Board']])

    const click = await session.intent(alice, { verb: 'click', window: page, target: { selector: '#save' } })
    assert.deepEqual([click.ok, click.backendUsed, click.triedBackends, click.skipped.map(s => s.backend)], [true, 'cdp', ['cdp'], ['ax']])
    const drag = await session.intent(alice, { verb: 'drag', window: page, from: 'Buy milk', to: 'Done' })
    assert.deepEqual([drag.ok, drag.backendUsed], [true, 'cdp'])
    assert.deepEqual(log, ['locate #save', 'click 100,50', 'locate Buy milk', 'locate Done', 'drag 100,50>100,50'])
    assert.equal(session.leases.holds(page, alice.id), true)

    const look = await session.look(alice, { window: page })
    assert.ok(look.path.startsWith(dir) && existsSync(look.path))
    assert.deepEqual([look.size, look.scale], [{ width: 1280, height: 800 }, 1])
    await session.act(alice, { act: 'click', window: page, target: { shot: look.shot, x: 300, y: 200 } })
    await session.act(alice, { act: 'type', window: page, text: 'hello', confirm: true })
    await session.act(alice, { act: 'scroll', window: page, target: { point: { x: 5, y: 5 } }, dy: 3 })
    assert.deepEqual(log.slice(5), ['click 300,200', 'insert hello', 'key Enter', 'wheel 120'])
    await assert.rejects(session.act(alice, { act: 'click', window: page, target: { ref: 'e3' } }), refusal('bad_request'))
    assert.match((await session.ax(alice, { window: page, query: 'save' })).text, /^button "Save"/)
    assert.equal((await session.ax(alice, { window: page, query: 'save', waitMs: 0 })).reads, 1)
    await assert.rejects(session.ax(alice, { window: page, role: 'button', waitMs: 0 }), refusal('bad_request'))
    await assert.rejects(session.ax(alice, { window: page, query: 'missing', waitMs: 0 }), refusal('timeout'))
    assert.deepEqual(await session.cdp(alice, { window: page, method: 'Page.reload' }), { ok: true })

    // Policy still applies to a page: it has a bundle id like any app.
    const strict = new DesktopSession({ registry, policy: new PolicyEngine({ bundles: { 'com.google.Chrome': 'look' } }) })
    assert.equal((await strict.intent(bob, { verb: 'click', window: page, target: { selector: '#save' } })).error?.code, 'look_only')
    await assert.rejects(strict.cdp(bob, { window: page, method: 'Page.reload' }), refusal('look_only'))
    await assert.rejects(session.cdp(alice, { window: MAIL, method: 'Page.reload' }), refusal('no_window'))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

// Refusals that end an intent, the foreground handoff, and blockers that are always named

const PROMPT = { window: 77, pid: 9, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }
const denyForeground = (desktop: Desktop): void => {
  desktop.onLease = f => { if (f.foreground) throw new ScreenRefusal('user_denied', 'The user declined the foreground', { retryable: false }); return {} }
}

test('a bad request is never escalated: the intent stops where it was refused', async () => {
  // The helper calls the request itself wrong. No other route is a better way to send a wrong request.
  const a = setup({ vla: pointerModel().vla })
  a.desktop.onAct = () => { throw new ScreenRefusal('bad_request', 'count is 1 to 3') }
  const click = await a.router.click(MAIL, 'Save')
  assert.deepEqual([click.ok, click.triedBackends, click.error?.code, click.error?.message], [false, ['ax'], 'bad_request', 'count is 1 to 3'])
  assert.deepEqual(a.desktop.acts(), ['press:ax'], 'no event and no real pointer after it')

  // Through a session: nothing asks for the foreground on the strength of a bad request.
  const b = sessionFor()
  b.desktop.onAct = f => { if (f.method === 'event') throw new ScreenRefusal('bad_request', 'unknown modifier hyper'); throw new ScreenRefusal('unavailable', 'no effect') }
  const field = await b.session.intent(alice, { verb: 'set_field', window: MAIL, target: 'Subject', text: 'Hi' })
  assert.deepEqual([field.ok, field.triedBackends, field.error?.code], [false, ['ax', 'window_event'], 'bad_request'])
  assert.equal(b.desktop.of('lease_set').some(l => l.foreground), false)
  assert.equal(b.desktop.of('act').some(f => f.method === 'foreground'), false)

  // A request the router itself finds wrong still touches nothing.
  const none = await b.session.intent(alice, { verb: 'drag', window: MAIL, from: {}, to: {} })
  assert.deepEqual([none.ok, none.triedBackends, none.error?.code], [false, [], 'bad_request'])
})

test('a click that may have happened ends the intent: no other route clicks the same control again', async () => {
  // The helper's own lines as the refusals the client makes of them: its `failed` has no core code and arrives as `unavailable`.
  type Line = { error: 'failed' | 'timeout'; detail: string; retryable?: boolean; reason?: string }
  const says = (line: Line) => new ScreenRefusal(line.error === 'timeout' ? 'timeout' : 'unavailable', line.detail,
    { ...(line.retryable !== undefined ? { retryable: line.retryable } : {}), detail: { helper: true, helperCode: line.error, ...(line.reason ? { reason: line.reason } : {}) } })
  const failedAfter: Line = { error: 'failed', detail: 'press failed (AXError -25204); it may have happened, so read the element before retrying', retryable: false }
  const late: Line = { error: 'timeout', detail: 'press did not return within 2 s; read the element before retrying', retryable: false }
  const unsupported: Line = { error: 'failed', detail: 'press is not supported here (AXError -25206)', retryable: false, reason: 'unsupported_action' }
  const inWords: Line = { error: 'failed', detail: unsupported.detail, retryable: false }
  const pressSays = (desktop: Desktop, line: Line) => { desktop.onAct = f => { if (f.method === 'ax') throw says(line); return { method_used: f.method } } }
  const theClick = (step: string, strategy: string) => new RegExp(`^The click may have happened: ${step} sent it once and it was not confirmed\\. No other route was tried\\. Read the window again before sending more input\\. If it shows that nothing happened, send the click again with strategy "${strategy}"\\. \\(`)

  // The press went out and the app answered with an error, or not in time because it opened a dialog: the events
  // route would click the same button again, so the intent stops and says what to do. A helper up to 0.1.6 says so
  // in words, this one names it as a reason too, and a failure that does not say whether anything left the helper
  // is not taken for a miss either.
  const unconfirmed: Line[] = [failedAfter, late, { ...failedAfter, reason: 'delivery_unknown' }, { ...late, reason: 'delivery_unknown' }, { error: 'failed', detail: 'The operation could not be completed' }]
  for (const line of unconfirmed) {
    const { desktop, router } = setup()
    pressSays(desktop, line)
    const click = await router.click(MAIL, 'Save')
    assert.deepEqual([click.ok, click.triedBackends, click.error?.code, click.error?.retryable, click.error?.detail?.reason],
      [false, ['ax'], line.error === 'timeout' ? 'timeout' : 'unavailable', false, 'delivery_unknown'], line.detail)
    // The same intent would press it the same way again, so the answer names another way to send it.
    assert.match(click.error!.message, theClick('ax', 'event'))
    assert.ok(click.error!.message.endsWith(`(${line.detail})`), 'the helper\'s own words are kept')
    assert.equal(click.error?.detail?.ref, 'e3', 'what the route knew about its target is in the answer, as after a confirmed press')
    assert.deepEqual(desktop.acts(), ['press:ax'])
  }

  // So is a reply that was lost on its way back, once the client says so, and anything that broke while the press
  // was on its way: neither says that nothing happened.
  for (const [thrown, code] of [
    [new ScreenRefusal('unavailable', 'Clara Screen went away: closed', { retryable: false, detail: { reason: 'delivery_unknown', op: 'act' } }), 'unavailable'],
    [new TypeError('Cannot read properties of undefined'), 'failed'],
  ] as const) {
    const { desktop, router } = setup()
    desktop.onAct = f => { if (f.method === 'ax') throw thrown; return { method_used: f.method } }
    const click = await router.click(MAIL, 'Save')
    assert.deepEqual([click.ok, click.triedBackends, click.error?.code, click.error?.retryable, click.error?.detail?.reason, desktop.acts()], [false, ['ax'], code, false, 'delivery_unknown', ['press:ax']])
    assert.ok(click.error!.message.endsWith(`(${thrown.message})`))
  }

  // A right click is a menu asked for by accessibility: the same rule, one action.
  const menu = setup()
  menu.desktop.onAct = () => { throw says({ ...failedAfter, detail: 'menu failed (AXError -25204); it may have happened, so read the element before retrying' }) }
  const right = await menu.router.click(MAIL, 'Save', { button: 'right' })
  assert.deepEqual([right.ok, right.triedBackends, right.error?.detail?.reason, menu.desktop.acts()], [false, ['ax'], 'delivery_unknown', ['action:ax']])

  // A refusal that is certain still moves on to events: the element has no such action (named by reason, or only in
  // words by a helper up to 0.1.6), it is disabled, or nothing left the helper.
  const certain: Line[] = [
    unsupported,
    inWords,
    { error: 'failed', detail: 'e3 (button "Save") is disabled; nothing was done', retryable: false, reason: 'disabled' },
    { error: 'failed', detail: 'the element has no accessibility action for this click', retryable: true, reason: 'unsupported_action' },
    { error: 'failed', detail: 'Mail is still in front of the target after raising it', retryable: true },
    { error: 'timeout', detail: 'Mail did not answer the accessibility check for e3', retryable: true },
  ]
  for (const line of certain) {
    const { desktop, router } = setup()
    pressSays(desktop, line)
    const click = await router.click(MAIL, 'Save')
    assert.deepEqual([click.ok, click.backendUsed, desktop.acts()], [true, 'window_event', ['press:ax', 'click:event']], line.detail)
  }

  // A click sent as events that the helper cannot confirm is not answered with the real pointer either. One sent
  // with the real pointer has no other way left, so the same one is named: the same intent would start at the top.
  for (const [step, tried, acts] of [
    ['window_event', ['ax', 'window_event'], ['press:ax', 'click:event']],
    ['foreground', ['ax', 'window_event', 'foreground'], ['press:ax', 'click:event', 'click:foreground']],
  ] as const) {
    const { desktop, router } = setup()
    desktop.onAct = f => { throw says(f.method === 'ax' || (step === 'foreground' && f.method === 'event') ? unsupported : { error: 'failed', detail: 'the app stopped answering', retryable: false }) }
    const click = await router.click(MAIL, 'Save')
    assert.deepEqual([click.ok, click.triedBackends, click.error?.detail?.reason, desktop.acts()], [false, [...tried], 'delivery_unknown', [...acts]])
    assert.match(click.error!.message, theClick(step, 'foreground'))
  }

  // A page that does not answer a click it was sent (one that opens an alert holds the reply) was clicked: events do
  // not click the same place again. The page's backend says so itself, and only that is believed: a timeout it does
  // not mark came before anything was written. That one, a page that could not be reached and a helper that is not
  // there are misses.
  const onPage = (methods: Partial<CdpBackend>) => {
    const made = setup({ page: Object.assign(fakePage().cdp, methods) })
    made.desktop.tree = 'e1 AXWindow "Inbox"'
    return made
  }
  const unanswered = (code: 'timeout' | 'unavailable', said: string, method: string) => new ScreenRefusal(code, `${said}. The input may have reached the page: read the page again before sending it again`, { retryable: false, detail: { reason: 'delivery_unknown', method } })
  for (const lost of [
    unanswered('timeout', 'CDP Input.dispatchMouseEvent did not answer within 10 s', 'Input.dispatchMouseEvent'),
    unanswered('unavailable', 'the DevTools connection closed', 'Input.dispatchMouseEvent'),
  ]) {
    const went: { x: number; y: number }[] = []
    const { desktop, router } = onPage({ click: async (x: number, y: number) => { went.push({ x, y }); throw lost } })
    const click = await router.click(MAIL, { name: 'Save', point: { x: 40, y: 30 } })
    assert.deepEqual([click.ok, click.triedBackends, click.error?.code, click.error?.retryable, click.error?.detail?.reason, desktop.acts()], [false, ['ax', 'cdp'], lost.code, false, 'delivery_unknown', []])
    assert.match(click.error!.message, theClick('cdp', 'event'))
    assert.deepEqual([click.error?.detail?.point], went, 'where the click went is in the answer, as after a confirmed click')
  }
  // Events cannot aim at a selector, and a page with no helper window has no events route at all: the strategy named
  // is one that can take the target, which there is the page again.
  const closed = () => { throw unanswered('unavailable', 'the DevTools connection closed', 'Input.dispatchMouseEvent') }
  const bySelector = await onPage({ click: async () => closed() }).router.click(MAIL, { selector: '#save' })
  assert.deepEqual([bySelector.ok, bySelector.triedBackends, bySelector.error?.detail?.reason], [false, ['cdp'], 'delivery_unknown'])
  assert.match(bySelector.error!.message, theClick('cdp', 'cdp'))
  const alone = new CapabilityRegistry({ surface: 'headless-cdp' })
  const tab = alone.attachCdp(Object.assign(fakePage().cdp, { click: async () => closed() }))
  const onTab = await new IntentRouter(alone).click(tab, { name: 'Save' })
  assert.deepEqual([onTab.ok, onTab.triedBackends, onTab.error?.detail?.reason], [false, ['cdp'], 'delivery_unknown'])
  assert.match(onTab.error!.message, theClick('cdp', 'cdp'))
  // The last line is a click whose first pointer move was not answered: nothing was pressed yet.
  for (const miss of [
    new ScreenRefusal('unavailable', 'the DevTools target at ws://page/1 is not reachable: closed', { retryable: true }),
    new ScreenRefusal('timeout', 'the page is not answering DevTools', { retryable: true }),
    new ScreenRefusal('timeout', 'CDP Input.dispatchMouseEvent did not answer within 10 s', { retryable: true }),
  ]) {
    const unreached = onPage({ click: async () => { throw miss } })
    assert.deepEqual([(await unreached.router.click(MAIL, { name: 'Save', point: { x: 40, y: 30 } })).backendUsed, unreached.desktop.acts()], ['window_event', ['click:event']], miss.message)
  }
  const absent = setup()
  absent.desktop.onAct = f => { if (f.method === 'ax') throw new ScreenRefusal('unavailable', 'Clara Screen is not running (ENOENT)', { retryable: true }); return { method_used: f.method } }
  assert.deepEqual([(await absent.router.click(MAIL, 'Save')).backendUsed, absent.desktop.acts()], ['window_event', ['press:ax', 'click:event']])

  // Input whose sender says that it may have landed ends any intent, not only a click: text put into a page whose
  // reply was lost is not typed again by events.
  const form = onPage({ insertText: async () => { throw unanswered('unavailable', 'the DevTools connection closed', 'Input.insertText') } })
  const typed = await form.router.setField(MAIL, { name: 'Subject', point: { x: 40, y: 30 } }, 'Ada Harbour')
  assert.deepEqual([typed.ok, typed.triedBackends, typed.error?.code, typed.error?.retryable, typed.error?.detail?.reason, form.desktop.acts()], [false, ['ax', 'cdp'], 'unavailable', false, 'delivery_unknown', []])

  // A refusal that says what happened is left to the rules it already has: a password field under the point ends the intent with its own words.
  const secure = setup()
  secure.desktop.onAct = () => { throw says({ error: 'failed', detail: 'a password field is under that point; nothing was clicked', retryable: false, reason: 'secure_field' }) }
  const guarded = await secure.router.click(MAIL, 'Save')
  assert.deepEqual([guarded.triedBackends, guarded.error?.detail?.reason, guarded.error?.message], [['ax'], 'secure_field', 'a password field is under that point; nothing was clicked'])

  // With a postcondition the same two rules hold. The unconfirmed press is checked once and ends the intent, and the
  // answer says what the check found, in plain words: what that settles depends on the check. This one asks for a
  // value that only the press can put in the window, so it tells a press that arrived from one that did not. A
  // window that cannot be read afterwards settles nothing. A certain refusal is not a delivery, so events get their
  // turn and are checked.
  const saved = { ax: { exactName: 'Subject', value: 'saved' }, waitMs: 0 }
  for (const [after, outcome, found] of [
    [TREE.replace('value=""', 'value="saved"'), 'verified', 'passed'],
    [TREE, 'failed', 'failed'],
    [() => { throw new ScreenRefusal('timeout', 'Mail did not answer the accessibility read') }, 'inconclusive', 'was inconclusive'],
  ] as const) {
    const unsure = sessionFor()
    unsure.desktop.onAct = f => {
      if (f.method !== 'ax') return { method_used: f.method }
      unsure.desktop.tree = after
      throw says(late)
    }
    const checked = await unsure.session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', expect: saved })
    assert.deepEqual([checked.ok, checked.triedBackends, checked.error?.detail?.reason, checked.verification?.outcome, unsure.desktop.acts()], [false, ['ax'], 'delivery_unknown', outcome, ['press:ax']])
    assert.ok(checked.error!.message.endsWith(`(${late.detail}). The check that was asked for ${found}.`), checked.error!.message)
  }
  const expect = { ax: { exactName: 'Save', exists: true }, waitMs: 0 }
  for (const line of [unsupported, inWords]) {
    const sure = sessionFor()
    pressSays(sure.desktop, line)
    const moved = await sure.session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', expect })
    assert.deepEqual([moved.ok, moved.backendUsed, moved.verification?.outcome, sure.desktop.acts()], [true, 'window_event', 'verified', ['press:ax', 'click:event']])
  }

  // A session with target policy approves each delivery against its own target: the unconfirmed press is one
  // delivery, and no second one is asked for.
  const classified: string[] = []
  const pinned = sessionFor({ policy: new PolicyEngine({}, { classify: facts => { classified.push(`${facts.act}:${facts.method}`); return 'allow' } }) })
  const answer = pinned.desktop.request.bind(pinned.desktop)
  pinned.desktop.request = async (op, fields) => op === 'describe'
    ? { window: MAIL, pid: 1, bundle: 'com.apple.Mail', generation: 1, title: 'Inbox', role: 'AXButton', label: 'Save', secure: false, ref: 'e3' }
    : answer(op, fields)
  pressSays(pinned.desktop, failedAfter)
  const once = await pinned.session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })
  assert.deepEqual([once.ok, once.triedBackends, once.error?.retryable, once.error?.detail?.reason, pinned.desktop.acts(), classified], [false, ['ax'], false, 'delivery_unknown', ['press:ax'], ['press:ax']])
})

test('a press whose reply was lost on the socket is not sent again by another route, once the client says that it was lost', async t => {
  // The real socket client against a scripted helper: the press reaches the app, and the connection goes before the reply does.
  const { createServer } = await import('node:net')
  const { SocketHelperPort } = await import('../src/capabilities/index.ts')
  const dir = await mkdtemp(join(tmpdir(), 'cs-lost-'))
  const got: string[] = []
  const server = createServer(socket => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', chunk => {
      buffer += chunk
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        const reply = (body: object) => socket.write(JSON.stringify({ id: message.id, ok: true, ...body }) + '\n')
        if (message.op === 'hello') reply({ helper_version: '1.0.0', protocol: 1, grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { skylight_post: true } })
        else if (message.op === 'windows') reply({ windows: [{ window: MAIL, pid: 1, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }] })
        else if (message.op === 'ax_tree') reply({ text: TREE, refs: 5, truncated: false, window: MAIL, generation: 1 })
        else if (message.op !== 'act') reply({})
        else {
          got.push(`${message.act}:${message.method}`)
          if (message.method === 'ax') socket.destroy()
          else reply({ method_used: message.method, effect: 'changed' })
        }
      }
    })
  })
  await new Promise<void>(listening => server.listen(join(dir, 's.sock'), listening))
  const port = new SocketHelperPort({ path: join(dir, 's.sock') })
  try {
    // Telling a lost reply to an act from a lost reply to a read is the client's own change. Until it is in, the
    // press comes back as a miss that may be retried, and there is nothing here to hold the router to.
    const lost = await port.request('act', { act: 'press', window: MAIL, target: { ref: 'e3' }, method: 'ax' }).then(() => undefined, (e: unknown) => e as ScreenRefusal)
    if (lost?.detail?.reason !== 'delivery_unknown') return t.skip('the helper client does not yet say when the reply to an act was lost')
    got.length = 0
    const router = new IntentRouter(new CapabilityRegistry({ helper: port }), { scrollSettleMs: 0, focusSettleMs: 0 })
    const click = await router.click(MAIL, 'Save')
    assert.deepEqual([click.ok, click.triedBackends, click.error?.retryable, click.error?.detail?.reason, got], [false, ['ax'], false, 'delivery_unknown', ['press:ax']])
    assert.match(click.error!.message, /^The click may have happened: ax sent it once and it was not confirmed\./)
  } finally {
    port.close()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a person refusing the foreground ends the intent: nothing else is tried, and the lease is not kept', async () => {
  // Click: the background routes fail, the foreground is asked for and refused.
  const a = sessionFor()
  a.desktop.only('foreground')
  denyForeground(a.desktop)
  const click = await a.session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })
  assert.deepEqual([click.ok, click.triedBackends, click.error?.code, click.error?.retryable], [false, ['ax', 'window_event', 'foreground'], 'user_denied', false])
  assert.equal(a.desktop.of('act').some(f => f.method === 'foreground'), false, 'the real pointer never moved')
  assert.equal(a.session.leases.get('foreground'), undefined, 'a lease the helper refused is not held here either')
  assert.equal(a.session.leases.holds(MAIL, alice.id), true)

  // Drag with a pointer model: the first foreground route is refused, so the second is not attempted.
  const b = sessionFor({ vla: pointerModel().vla })
  denyForeground(b.desktop)
  const drag = await b.session.intent(alice, { verb: 'drag', window: MAIL, from: 'Message 1', to: 'Save' })
  assert.deepEqual([drag.ok, drag.triedBackends, drag.error?.code], [false, ['vla+foreground'], 'user_denied'])
  assert.deepEqual(b.desktop.acts(), [])
  assert.equal(b.desktop.of('lease_set').filter(l => l.foreground).length, 1, 'asked once')

  // Menu: the item is disabled in the background, the foreground is refused, and that is the answer.
  const c = sessionFor()
  c.desktop.menubar = () => 'm1 AXMenuBarItem "File"\n  m5 AXMenuItem "Export" disabled'
  denyForeground(c.desktop)
  const menu = await c.session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Export'] })
  assert.deepEqual([menu.ok, menu.triedBackends, menu.attempts.map(x => x.code)], [false, ['ax', 'foreground'], ['needs_foreground', 'user_denied']])
  assert.equal(c.desktop.of('act').some(f => f.act === 'focus'), false)

  // The plumbing says the same, as a refusal.
  await assert.rejects(c.session.act(alice, { act: 'drag', window: MAIL, target: { point: { x: 1, y: 1 } }, to: { point: { x: 9, y: 9 } }, method: 'foreground' }), refusal('user_denied'))
  assert.equal(c.session.leases.get('foreground'), undefined)
  assert.equal(c.desktop.of('act').some(f => f.act === 'drag'), false)
})

test('a foreground lease says why it is wanted, in words a person can read', async () => {
  assert.equal(describeIntent({ verb: 'drag' }, 'PhotoCraft'), 'drag in PhotoCraft')
  assert.equal(describeIntent({ verb: 'menu', path: ['File', 'Export'] }, 'Numbers'), 'menu File > Export in Numbers')
  assert.equal(describeIntent({ verb: 'set_field' }, 'Safari'), 'set_field in Safari')
  assert.equal(describeIntent({ verb: 'click' }), 'click')

  const reasons = (desktop: Desktop) => desktop.of('lease_set').filter(l => l.foreground).map(l => l.reason)
  const { desktop, session } = sessionFor()
  assert.equal((await session.intent(alice, { verb: 'drag', window: MAIL, from: { point: { x: 1, y: 1 } }, to: { point: { x: 9, y: 9 } } })).backendUsed, 'foreground')
  assert.equal((await session.intent(alice, { verb: 'set_field', window: MAIL, target: 'Subject', text: 'Hi', strategy: 'foreground' })).ok, true)
  assert.equal((await session.intent(alice, { verb: 'click', window: NOTES, target: { point: { x: 5, y: 5 } }, strategy: 'foreground' })).ok, true)
  desktop.menubar = () => 'm1 AXMenuBarItem "File"\n  m5 AXMenuItem "Export"'
  assert.equal((await session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Export'], strategy: 'foreground' })).ok, true)
  assert.deepEqual(reasons(desktop), ['drag in Mail', 'set_field in Mail', 'click in Notes', 'menu File > Export in Mail'])
  assert.equal(desktop.of('lease_set').some(l => !l.foreground && l.reason !== undefined), false, 'a window lease prompts nobody')
  assert.equal(desktop.of('lease_set').some(l => 'prompt_foreground' in l), false, 'whether to ask is the helper\'s call unless the host says')

  // A host can say whether the person is asked.
  for (const promptForeground of [true, false]) {
    const host = sessionFor({ promptForeground })
    await host.session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground', targetDescription: 'click the canvas in Mail' })
    assert.deepEqual(host.desktop.of('lease_set').filter(l => l.foreground).map(l => [l.reason, l.prompt_foreground]), [['click the canvas in Mail', promptForeground]])
  }
})

test('act by the foreground method takes the foreground itself, for the length of the act, and policy still decides', async () => {
  const { desktop, session } = sessionFor()
  const drag = await session.act(alice, { act: 'drag', window: MAIL, target: { point: { x: 10, y: 20 } }, to: { point: { x: 300, y: 40 } }, method: 'foreground' })
  assert.equal(drag.methodUsed, 'foreground')
  const leases = desktop.calls.filter(c => c.op === 'lease_set' || c.op === 'lease_clear' || c.op === 'act').map(c => c.op === 'act' ? `act:${c.fields.method}` : c.op === 'lease_clear' ? 'clear' : c.fields.foreground ? `foreground:${c.fields.reason}` : `window:${c.fields.window}`)
  assert.deepEqual(leases, [`window:${MAIL}`, 'foreground:drag in Mail', 'act:foreground', 'clear'], 'held before the act, cleared after it')
  assert.equal(session.leases.get('foreground'), undefined)
  assert.equal(desktop.of('act')[0]!.lease, session.leases.get(MAIL)!.id, 'the act goes under the window lease; the foreground lease is the same caller\'s')

  // A failed act gives it back too, and so does a target that cannot be read.
  desktop.onAct = () => { throw new ScreenRefusal('unavailable', 'the drag had no effect') }
  await assert.rejects(session.act(alice, { act: 'drag', window: MAIL, target: { point: { x: 1, y: 1 } }, to: { point: { x: 2, y: 2 } }, method: 'foreground' }), refusal('unavailable'))
  await assert.rejects(session.act(alice, { act: 'click', window: MAIL, target: 'point:1,1' as never, method: 'foreground' }), refusal('bad_request'))
  assert.equal(session.leases.get('foreground'), undefined)
  desktop.onAct = f => ({ method_used: f.method ?? 'auto' })

  // A caller that already holds the foreground keeps it afterwards.
  await session.lease(alice, 'foreground')
  await session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' })
  assert.equal(session.leases.holds('foreground', alice.id), true)
  session.release(alice, 'foreground')

  // Any other method leaves the foreground alone.
  const before = desktop.of('lease_set').filter(l => l.foreground).length
  await session.act(alice, { act: 'click', window: MAIL, target: { ref: 'e3' }, method: 'event' })
  await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } })
  assert.equal(desktop.of('lease_set').filter(l => l.foreground).length, before)

  // Policy first: readonly denies it, supervised asks, and a person at work keeps their pointer under concurrent.
  const readonly = sessionFor({ config: { defaultProfile: 'readonly' } })
  await assert.rejects(readonly.session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' }), refusal('policy_denied'))
  const supervised = sessionFor({ config: { defaultProfile: 'supervised' } })
  await assert.rejects(supervised.session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' }), refusal('approval_unavailable'))
  const busy = sessionFor({ userActive: () => true })
  await assert.rejects(busy.session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' }), refusal('user_active'))
  for (const s of [readonly, supervised, busy]) assert.deepEqual([s.desktop.of('lease_set').length, s.desktop.of('act').length, s.session.leases.all().length], [0, 0, 0])
})

test('a prompt only a person can clear is named on every intent result, and on a refused act', async () => {
  // The press went through, and a consent prompt is up all the same.
  const { desktop, session } = sessionFor()
  const clear = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })
  assert.deepEqual([clear.ok, clear.blocker], [true, undefined])
  desktop.windows.push(PROMPT)
  const ok = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })
  assert.deepEqual([ok.ok, ok.backendUsed, ok.blocker?.kind, ok.blocker?.app, ok.blocker?.window, ok.blocker?.detectedBy], [true, 'ax', 'tcc_modal', 'UserNotificationCenter', 77, 'window_list'])

  // No effect anywhere: the blocker is the first thing to read.
  desktop.only()
  const failed = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })
  assert.deepEqual([failed.ok, failed.error?.code, failed.blocker?.kind], [false, 'unavailable', 'tcc_modal'])

  // A refused act carries it in the refusal's detail.
  await assert.rejects(session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } }), (error: unknown) => {
    assert.ok(error instanceof ScreenRefusal)
    assert.deepEqual([error.code, (error.detail?.blocker as { kind: string }).kind, error.retryable], ['unavailable', 'tcc_modal', false])
    return true
  })
  desktop.windows.pop()
  await assert.rejects(session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } }), (error: unknown) => error instanceof ScreenRefusal && error.detail?.blocker === undefined)

  // An intent refused before any route: policy says no, and an auth sheet is up.
  const strict = sessionFor({ config: { defaultProfile: 'readonly' } })
  strict.desktop.windows.push({ ...PROMPT, window: 78, bundle: 'com.apple.SecurityAgent', app: 'SecurityAgent' })
  const refused = await strict.session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })
  assert.deepEqual([refused.ok, refused.error?.code, refused.triedBackends, refused.blocker?.kind, refused.blocker?.window], [false, 'policy_denied', [], 'auth_sheet', 78])

  // A bad request and a person's refusal say it too.
  const denied = sessionFor()
  denied.desktop.windows.push(PROMPT)
  denyForeground(denied.desktop)
  const drag = await denied.session.intent(alice, { verb: 'drag', window: MAIL, from: { point: { x: 1, y: 1 } }, to: { point: { x: 9, y: 9 } } })
  assert.deepEqual([drag.error?.code, drag.blocker?.kind], ['user_denied', 'tcc_modal'])

  // The lock screen, from the helper's hello.
  const locked = sessionFor()
  locked.desktop.hello = { ...locked.desktop.hello, locked: true }
  const result = await locked.session.intent(alice, { verb: 'click', window: 999, target: 'Save' })
  assert.deepEqual([result.ok, result.blocker?.kind, result.blocker?.detectedBy], [false, 'locked', 'helper.hello'])
})

test('system chrome is listed and driven unless the policy or the host switches it off', async () => {
  const chrome = { window: 3, pid: 7, bundle: 'com.apple.controlcenter', app: 'Control Center', title: 'Wi-Fi', frame: { x: 900, y: 0, width: 30, height: 24 }, onscreen: true, system_chrome: true }
  const on = sessionFor()
  on.desktop.windows.push(chrome)
  assert.equal(on.session.systemChrome, true)
  const listed = await on.session.windows(alice)
  assert.deepEqual(listed.filter(w => w.systemChrome).map(w => w.window), [3])
  assert.equal((await on.session.act(alice, { act: 'press', window: 3, target: { ref: 'e3' } })).methodUsed, 'auto', 'driven like any other window')
  assert.equal(on.desktop.calls.some(c => 'system_chrome' in c.fields), false)

  // The policy file is where a person opts out; every request then says so, and such windows are left out.
  const off = sessionFor({ config: { systemChrome: false } })
  off.desktop.windows.push(chrome)
  assert.equal(off.session.systemChrome, false)
  assert.equal((await off.session.windows(alice)).some(w => w.window === 3), false)
  await off.session.ax(alice, { window: MAIL })
  assert.equal(off.desktop.calls.filter(c => c.op !== 'hello').every(c => c.fields.system_chrome === false), true)

  // A host's own option wins over the policy, either way.
  assert.equal(sessionFor({ config: { systemChrome: false }, systemChrome: true }).session.systemChrome, true)
  assert.equal(sessionFor({ systemChrome: false }).session.systemChrome, false)
  // It is a preference, not a permission: no profile changes it.
  for (const defaultProfile of ['readonly', 'supervised', 'concurrent', 'unattended']) assert.equal(sessionFor({ config: { defaultProfile } }).session.systemChrome, true, defaultProfile)
})

test('a window named in a call is asked for by itself, cached, and listed only when the helper cannot say', async () => {
  // A helper with the op: one window_info, no list, and the answer serves the calls that follow.
  const fast = sessionFor({ config: { bundles: { 'com.apple.Notes': 'look' } } })
  const known = fast.desktop.request.bind(fast.desktop)
  let refuse: ScreenRefusal | undefined
  fast.desktop.request = async (op, fields = {}) => {
    if (op !== 'window_info') return known(op, fields)
    fast.desktop.calls.push({ op, fields })
    if (refuse) throw refuse
    const found = fast.desktop.windows.find(w => w.window === fields.window)
    if (!found) throw new ScreenRefusal('no_window', `there is no window ${fields.window}`)
    return { window: found }
  }
  const tree = await fast.session.ax(alice, { window: MAIL })
  assert.equal(tree.window, MAIL)
  assert.deepEqual([fast.desktop.of('window_info').map(f => f.window), fast.desktop.of('windows').length], [[MAIL], 0])
  await fast.session.look(alice, { window: MAIL })
  await fast.session.act(alice, { window: MAIL, act: 'press', target: { ref: 'e3' } })
  assert.deepEqual([fast.desktop.of('window_info').length, fast.desktop.of('windows').length], [1, 0], 'the cached answer served the next calls')
  // What it learned is what policy goes by: a look-only app is still look-only.
  await assert.rejects(fast.session.act(alice, { window: NOTES, act: 'press', target: { ref: 'e3' } }), refusal('look_only'))
  // The window changing drops it, and it is asked for again.
  fast.desktop.emit({ event: 'window_changed', window: MAIL })
  await fast.session.ax(alice, { window: MAIL })
  assert.equal(fast.desktop.of('window_info').filter(f => f.window === MAIL).length, 2)
  // A real refusal is the answer: thrown as it is, with no list read after it.
  await assert.rejects(fast.session.ax(alice, { window: 999 }), refusal('no_window'))
  for (const code of ['hidden_app', 'locked', 'no_grant', 'unavailable'] as const) {
    refuse = new ScreenRefusal(code, `refused as ${code}`)
    await assert.rejects(fast.session.ax(alice, { window: SETTINGS }), refusal(code))
  }
  // A bad request that is not about the op is a refusal too.
  refuse = new ScreenRefusal('bad_request', 'window must be a number')
  await assert.rejects(fast.session.ax(alice, { window: SETTINGS }), refusal('bad_request'))
  assert.equal(fast.desktop.of('windows').length, 0, 'no refusal cost a second round trip')
  // A hidden app's window never reaches a tree read, whichever way its window was found.
  refuse = undefined
  await assert.rejects(fast.session.ax(alice, { window: VAULT }), refusal('hidden_app'))
  assert.equal(fast.desktop.of('ax_tree').some(f => f.window === VAULT), false)

  // An older helper refuses the op by name: the list is read instead, and caches every window as before.
  const old = sessionFor()
  const before = old.desktop.request.bind(old.desktop)
  old.desktop.request = async (op, fields = {}) => {
    if (op !== 'window_info') return before(op, fields)
    old.desktop.calls.push({ op, fields })
    throw new ScreenRefusal('bad_request', 'unknown op "window_info"')
  }
  assert.equal((await old.session.ax(alice, { window: MAIL })).window, MAIL)
  assert.deepEqual([old.desktop.of('window_info').length, old.desktop.of('windows').length], [1, 1])
  await old.session.ax(alice, { window: SETTINGS })
  assert.deepEqual([old.desktop.of('window_info').length, old.desktop.of('windows').length], [1, 1], 'the list cached the other windows too')
  await assert.rejects(old.session.ax(alice, { window: 999 }), refusal('no_window'))

  // A helper that answers the op with nothing (a test fake) is treated the same way.
  const blank = sessionFor()
  assert.equal((await blank.session.ax(alice, { window: MAIL })).window, MAIL)
  assert.deepEqual([blank.desktop.of('window_info').length, blank.desktop.of('windows').length], [1, 1])

  // A page's window is not the helper's to answer for.
  const { cdp } = fakePage()
  const paged = sessionFor()
  const pageWindow = paged.registry.attachCdp(cdp)
  await paged.session.ax(alice, { window: pageWindow })
  assert.equal(paged.desktop.of('window_info').length, 0)
  await assert.rejects(paged.session.ax(alice, { window: 1.5 }), refusal('bad_request'))
})

const PANEL = 'com.apple.appkit.xpc.openAndSavePanelService'

test('open counts the Open panel macOS runs for a document app as that app\'s window', async () => {
  const frame = { x: 0, y: 0, width: 600, height: 400 }
  const ids: Record<string, string> = { TextEdit: 'com.apple.TextEdit', Numbers: 'com.apple.iWork.Numbers', '/Applications/Numbers.app': 'com.apple.iWork.Numbers', '/System/Applications/TextEdit.app/': 'com.apple.TextEdit' }
  const scripted = (shown: Record<string, unknown>[]) => {
    const made = sessionFor({ openSettleMs: 0, launcher: { bundleOf: async app => ids[app], launch: async () => { setTimeout(() => made.desktop.windows.push(...shown), 30) } } })
    return made
  }
  // A cold TextEdit shows no window of its own, only the panel, under the panel service's bundle id.
  const textedit = await scripted([{ window: 80, pid: 9, bundle: PANEL, app: 'TextEdit', title: 'Open', frame, onscreen: true }]).session.open(alice, { app: 'TextEdit' })
  assert.deepEqual([textedit.bundle, textedit.timedOut, textedit.windows.map(w => [w.window, w.bundle, w.app])], ['com.apple.TextEdit', undefined, [[80, PANEL, 'TextEdit']]])
  // As the helper really lists one: under the service's own name, with the app it is shown for in panel_for.
  const real = await scripted([{ window: 79, pid: 9, bundle: PANEL, app: 'Open and Save Panel Service', panel_for: 'TextEdit', title: 'Open', frame, onscreen: true }]).session.open(alice, { app: 'TextEdit' })
  assert.deepEqual([real.timedOut, real.windows.map(w => [w.window, w.panelFor])], [undefined, [[79, 'TextEdit']]])
  const foreign = await scripted([{ window: 78, pid: 9, bundle: PANEL, app: 'Open and Save Panel Service', panel_for: 'Preview', title: 'Open', frame, onscreen: true }]).session.open(alice, { app: 'TextEdit', timeoutMs: 200 })
  assert.deepEqual([foreign.windows, foreign.timedOut], [[], true], 'another app\'s panel, named as the helper names it')
  // By path, in any letter case, and beside the app's own window.
  const numbers = await scripted([{ window: 81, pid: 9, bundle: PANEL.toLowerCase(), app: 'numbers', title: 'Open', frame, onscreen: true }, { window: 82, pid: 8, bundle: 'com.apple.iWork.Numbers', app: 'Numbers', title: 'Untitled', frame, onscreen: true }]).session.open(alice, { app: '/Applications/Numbers.app' })
  assert.deepEqual(numbers.windows.map(w => w.window), [81, 82])
  const slashed = await scripted([{ window: 83, pid: 9, bundle: PANEL, app: 'TextEdit', title: 'Open', frame, onscreen: true }]).session.open(alice, { app: '/System/Applications/TextEdit.app/' })
  assert.deepEqual(slashed.windows.map(w => w.window), [83])
  // Another app's panel, a minimized one, and a panel with no app named are not it.
  const others = await scripted([
    { window: 84, pid: 9, bundle: PANEL, app: 'Numbers', title: 'Open', frame, onscreen: true },
    { window: 85, pid: 9, bundle: PANEL, app: 'TextEdit', title: 'Open', frame, minimized: true },
    { window: 86, pid: 9, bundle: PANEL, title: 'Open', frame, onscreen: true },
    { window: 87, pid: 7, bundle: 'com.example.other', app: 'TextEdit', title: 'Impostor', frame, onscreen: true },
  ]).session.open(alice, { app: 'TextEdit', timeoutMs: 200 })
  assert.deepEqual([others.windows, others.timedOut], [[], true])
})

test('quit asks an app to stop, waits for it to go, and says what is left when it does not', async () => {
  const frame = { x: 0, y: 0, width: 600, height: 400 }
  const ids: Record<string, string> = { TextEdit: 'com.apple.TextEdit', Notes: 'com.apple.Notes', '1Password': 'com.1password.1password', Mail: 'com.apple.Mail' }
  const doc = { window: 90, pid: 9, bundle: 'com.apple.TextEdit', app: 'TextEdit', title: 'Untitled', frame, onscreen: true }
  const sheet = { window: 91, pid: 10, bundle: PANEL, app: 'Open and Save Panel Service', panel_for: 'TextEdit', title: 'Save', frame, onscreen: true }
  /** An app that is running with `shown`, and does `onQuit` a moment after it is asked. */
  const scripted = (shown: Record<string, unknown>[], onQuit: (app: { running: boolean; desktop: Desktop }) => void, options: Partial<SessionOptions> & { config?: PolicyConfig; probe?: boolean } = {}) => {
    const { probe = true, ...rest } = options
    const app = { running: true, quits: [] as string[], asked: 0, desktop: undefined as unknown as Desktop }
    const made = sessionFor({
      ...rest,
      launcher: {
        bundleOf: async name => ids[name], launch: async () => {},
        quit: async bundle => { app.quits.push(bundle); setTimeout(() => onQuit(app), 40) },
        ...(probe ? { isRunning: async () => { app.asked += 1; return app.running } } : {}),
      },
    })
    app.desktop = made.desktop
    made.desktop.windows.push(...shown)
    return { ...made, app }
  }
  const gone = (app: { running: boolean; desktop: Desktop }): void => { app.running = false; app.desktop.windows = app.desktop.windows.filter(w => w.window !== 90 && w.window !== 91) }

  // It goes: asked by bundle id, polled until the process and its windows are gone.
  const clean = scripted([doc], gone)
  const done = await clean.session.quit(alice, { app: ' TextEdit ' })
  assert.deepEqual([done.app, done.bundle, done.quit, done.running, done.windows, done.timedOut], ['TextEdit', 'com.apple.TextEdit', true, false, [], undefined])
  assert.deepEqual(clean.app.quits, ['com.apple.TextEdit'])
  assert.ok(done.waitedMs >= 0 && clean.app.asked >= 2)
  const entry = clean.audit.find(e => e.event === 'screen.quit')!
  assert.deepEqual([entry.actionClass, entry.bundle, entry.effect], ['act.background', 'com.apple.TextEdit', 'ok'])

  // The process ending is not enough while a window of it is still listed.
  const lingering = scripted([doc], app => { app.running = false; setTimeout(() => gone(app), 200) })
  const late = await lingering.session.quit(alice, { app: 'TextEdit' })
  assert.deepEqual([late.quit, late.windows], [true, []])
  assert.ok(lingering.desktop.of('windows').length >= 2)

  // It was not running: nothing is asked of it, and no window list is read to find that out.
  const stopped = scripted([], gone)
  stopped.app.running = false
  const already = await stopped.session.quit(alice, { app: 'TextEdit' })
  assert.deepEqual([already.quit, already.running, already.windows, already.timedOut, stopped.app.quits, stopped.desktop.of('windows').length], [true, false, [], undefined, [], 0])
  assert.equal(stopped.audit.find(e => e.event === 'screen.quit')!.effect, 'ok')

  // It stops to ask about unsaved changes: still there at the deadline, with the sheet to answer.
  const unsaved = scripted([doc], app => { app.desktop.windows.push(sheet) })
  const held = await unsaved.session.quit(alice, { app: 'TextEdit', timeoutMs: 400 })
  assert.deepEqual([held.quit, held.running, held.timedOut, held.windows.map(w => [w.window, w.bundle])], [false, true, true, [[90, 'com.apple.TextEdit'], [91, PANEL]]])
  assert.ok(held.waitedMs >= 0)
  const failed = unsaved.audit.find(e => e.event === 'screen.quit')!
  assert.deepEqual([failed.effect, failed.detail?.windows], ['failed', [90, 91]])
  // A deadline of nothing still asks, and reports what it sees.
  const instant = await scripted([doc], () => {}).session.quit(alice, { app: 'TextEdit', timeoutMs: 0 })
  assert.deepEqual([instant.quit, instant.timedOut], [false, true])

  // A launcher that cannot say whether the process runs goes by the windows alone.
  const blind = scripted([doc], gone, { probe: false })
  const byWindows = await blind.session.quit(alice, { app: 'TextEdit' })
  assert.deepEqual([byWindows.quit, 'running' in byWindows, byWindows.windows], [true, false, []])
  const blindHeld = await scripted([doc], () => {}, { probe: false }).session.quit(alice, { app: 'TextEdit', timeoutMs: 200 })
  assert.deepEqual([blindHeld.quit, 'running' in blindHeld, blindHeld.timedOut, blindHeld.windows.map(w => w.window)], [false, false, true, [90]])
  const blindGone = scripted([], gone, { probe: false })
  assert.deepEqual([(await blindGone.session.quit(alice, { app: 'TextEdit' })).quit, blindGone.app.quits], [true, []])

  // Policy decides as it does for open: hidden and look-only apps are refused before anything is asked of them.
  const guarded = scripted([], gone, { config: { bundles: { 'com.apple.Notes': 'look' } } })
  await assert.rejects(guarded.session.quit(alice, { app: '1Password' }), refusal('hidden_app'))
  await assert.rejects(guarded.session.quit(alice, { app: 'Notes' }), refusal('look_only'))
  const asked: ApprovalRequest[] = []
  const prompting = scripted([], gone, { config: { bundles: { 'com.apple.Mail': 'prompt' } }, approvals: { requestApproval: async r => { asked.push(r); return { approved: false } } } })
  await assert.rejects(prompting.session.quit(alice, { app: 'Mail' }))
  assert.match(asked[0]?.targetDescription ?? '', /quit Mail/)
  const readonly = scripted([doc], gone, { config: { defaultProfile: 'readonly' } })
  await assert.rejects(readonly.session.quit(alice, { app: 'TextEdit' }), refusal('policy_denied'))
  assert.deepEqual([guarded.app.quits, guarded.app.asked, prompting.app.quits, readonly.app.quits], [[], 0, [], []])

  // Bad names never reach a command line; an unknown app and a launcher that cannot quit are unavailable.
  for (const bad of ['', '   ', '-e quit']) await assert.rejects(guarded.session.quit(alice, { app: bad }), refusal('bad_request'))
  await assert.rejects(guarded.session.quit(alice, { app: 'Ghost' }), (e: unknown) => refusal('unavailable')(e) && (e as ScreenRefusal).detail?.reason === 'no_such_app')
  const mute = sessionFor({ launcher: { bundleOf: async name => ids[name], launch: async () => {} } })
  mute.desktop.windows.push(doc)
  await assert.rejects(mute.session.quit(alice, { app: 'TextEdit' }), (e: unknown) => refusal('unavailable')(e) && (e as ScreenRefusal).detail?.reason === 'no_quit')
  // A launcher that fails says so, and the failure is on the audit trail.
  const broken = sessionFor({ launcher: { bundleOf: async name => ids[name], launch: async () => {}, isRunning: async () => true, quit: async () => { throw new ScreenRefusal('unavailable', 'could not quit: not permitted') } } })
  await assert.rejects(broken.session.quit(alice, { app: 'TextEdit' }), /not permitted/)
  assert.equal(broken.audit.find(e => e.event === 'screen.quit')!.effect, 'refused')
})

// Round 4: batch-scoped foreground hold, windows --app, open's running

const foregroundLeases = (desktop: Desktop) => desktop.calls.filter(c => c.op === 'lease_set' && c.fields.foreground === true).length
const clears = (desktop: Desktop) => desktop.calls.filter(c => c.op === 'lease_clear').length
const settle = () => new Promise(r => setTimeout(r, 5))

test('a foreground hold reports only the initial focus change and stops on a refused or intercepted focus', async () => {
  const { desktop, session } = sessionFor()
  for (const taken of [true, false, undefined]) {
    desktop.onAct = () => ({ took_focus: taken })
    await session.withForegroundHold(alice, async (check, actual) => {
      await check()
      assert.equal(actual, taken ?? null)
    }, undefined, MAIL)
  }
  for (const reply of [{ ok: false }, { blocked_by: { window: NOTES } }]) {
    desktop.onAct = () => reply
    await assert.rejects(session.withForegroundHold(alice, async () => assert.fail('ran before focus'), undefined, MAIL), /Could not focus/)
    assert.equal(session.leases.holds('foreground', alice.id), false)
  }
  assert.equal(clears(desktop), 5)
  await session.close()
})

test('a foreground hold takes the foreground lease once for many steps and gives it back once', async () => {
  const { desktop, session } = sessionFor()
  const fg = (window = MAIL) => session.act(alice, { act: 'click', window, target: { point: { x: 1, y: 1 } }, method: 'foreground' })
  // Without a hold every step takes and gives back its own.
  await fg(); await fg(); await settle()
  const before = [foregroundLeases(desktop), session.leases.holds('foreground', alice.id)]
  assert.deepEqual(before, [2, false])
  const clearsBefore = clears(desktop)

  await session.withForegroundHold(alice, async () => {
    await fg(); await settle()
    assert.equal(session.leases.holds('foreground', alice.id), true)
    await fg(NOTES); await session.intent(alice, { verb: 'click', window: MAIL, target: { point: { x: 2, y: 2 } }, strategy: 'foreground' })
    await settle()
    assert.equal(session.leases.holds('foreground', alice.id), true, 'still held between steps, so focus is not handed back')
    assert.equal(clears(desktop) - clearsBefore, 0)
  })
  await settle()
  assert.equal(session.leases.holds('foreground', alice.id), false)
  assert.equal(foregroundLeases(desktop) - 2, 1, 'one lease for the whole hold')
  assert.equal(desktop.calls.filter(c => c.op === 'act' && c.fields.method === 'foreground').length >= 5, true)
})

test('a hold with no foreground step never takes the foreground, and holds nest and clean up after an error', async () => {
  const { desktop, session } = sessionFor()
  await session.withForegroundHold(alice, async () => {
    await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } })
    await session.windows(alice)
  })
  assert.equal(foregroundLeases(desktop), 0)
  assert.equal(session.leases.holds('foreground', alice.id), false)

  // Nested: only the outermost gives it back.
  await session.withForegroundHold(alice, async () => {
    await session.withForegroundHold(alice, async () => { await session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' }) })
    assert.equal(session.leases.holds('foreground', alice.id), true, 'the inner hold ending does not give it back')
  })
  assert.equal(session.leases.holds('foreground', alice.id), false)
  assert.equal(foregroundLeases(desktop), 1)

  // A throwing body still gives it back, once, and leaves no hold behind.
  await assert.rejects(session.withForegroundHold(alice, async () => {
    await session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' })
    throw new Error('boom')
  }), /boom/)
  assert.equal(session.leases.holds('foreground', alice.id), false)
  await session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' })
  assert.equal(session.leases.holds('foreground', alice.id), false, 'later steps are not held by a finished hold')

  // A foreground lease the caller held before the hold is not the hold's to give back.
  await session.lease(alice, 'foreground')
  await session.withForegroundHold(alice, async () => { await session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' }) })
  assert.equal(session.leases.holds('foreground', alice.id), true)
  // Another caller's hold is its own.
  const bob: Caller = { id: 'agent-b', name: 'Agent B' }
  await session.withForegroundHold(bob, async () => { assert.equal(session.leases.holds('foreground', bob.id), false) })
})

test('a live pointer is keyed by the foreground lease in session.vla and in the vla+foreground route, never the window lease', async () => {
  const check = (desktop: Desktop) => {
    const foregroundIds = new Set(desktop.of('lease_set').filter(f => f.foreground === true).map(f => f.lease))
    const windowIds = new Set(desktop.of('lease_set').filter(f => f.foreground !== true).map(f => f.lease))
    const steps = desktop.of('pointer_step'), releases = desktop.of('pointer_release')
    assert.ok(steps.length > 0, 'the live pointer was used')
    assert.ok(releases.length > 0, 'and lifted at the end')
    for (const f of [...steps, ...releases]) {
      assert.ok(foregroundIds.has(f.lease), `${f.lease} is the foreground lease`)
      assert.equal(windowIds.has(f.lease), false)
    }
    assert.equal(desktop.acts().length, 0, 'nothing went through buffered acts')
  }
  // Direct, with the foreground.
  const direct = sessionFor({ vla: pointerModel().vla })
  direct.desktop.hello = { ...direct.desktop.hello, capabilities: { skylight_post: true, pointer_step: true } }
  const results = await direct.session.vla(alice, { window: MAIL, instruction: 'Click "Save"', foreground: true })
  assert.deepEqual(results.map(r => r.ok), [true])
  check(direct.desktop)
  // Routed: a drag with no page goes to the model on the real pointer.
  const drag = pointerModel({ rows: () => [[0.1, 0.1, 0, 0, 0], [0.1, 0.1, 1, 0, 0], [0.8, 0.8, 1, 0, 0], [0.8, 0.8, 0, 0, 0]] })
  const routed = sessionFor({ vla: drag.vla })
  routed.desktop.hello = { ...routed.desktop.hello, capabilities: { skylight_post: true, pointer_step: true } }
  const result = await routed.session.intent(alice, { verb: 'drag', window: MAIL, from: 'Buy milk', to: 'Done', strategy: 'vla' })
  assert.deepEqual([result.ok, result.backendUsed], [true, 'vla+foreground'])
  check(routed.desktop)
})

test('a foreground lease the helper refuses inside a hold is not kept on our side', async () => {
  const { desktop, session } = sessionFor()
  desktop.onLease = f => { if (f.foreground) throw new ScreenRefusal('not_leased', 'The user said no'); return {} }
  await session.withForegroundHold(alice, async () => {
    await assert.rejects(session.act(alice, { act: 'click', window: MAIL, target: { point: { x: 1, y: 1 } }, method: 'foreground' }), refusal('not_leased'))
    assert.equal(session.leases.holds('foreground', alice.id), false, 'given back at once, not at the end of the hold')
  })
  assert.equal(session.leases.holds('foreground', alice.id), false)
})

test('the windows app filter ignores accents like the helper does', async () => {
  const { desktop, session } = sessionFor()
  desktop.windows.push({ window: 41, pid: 10, bundle: 'com.example.sheets', app: 'Números', title: 'Hoja', frame: { x: 0, y: 0, width: 10, height: 10 }, onscreen: true })
  assert.deepEqual((await session.windows(alice, { app: 'numeros' })).map(w => w.window), [41])
  assert.deepEqual((await session.windows(alice, { app: 'NÚMEROS' })).map(w => w.window), [41])
})

test('windows takes an app filter: sent to the helper, and applied here too so an older helper answers the same', async () => {
  const { desktop, session } = sessionFor()
  const named = await session.windows(alice, { app: 'MAIL' })
  assert.deepEqual(named.map(w => w.window), [MAIL])
  assert.equal(desktop.calls.filter(c => c.op === 'windows').at(-1)!.fields.app, 'MAIL', 'the helper is asked to filter')
  assert.deepEqual((await session.windows(alice, { app: 'apple.notes' })).map(w => w.window), [NOTES], 'a bundle id matches too')
  assert.deepEqual((await session.windows(alice, { app: 'nothing' })).map(w => w.window), [])
  desktop.windows.push({ window: 40, pid: 9, bundle: 'com.apple.appkit.xpc.openandsavepanelservice', app: 'Open and Save Panel Service', panel_for: 'Numbers', title: 'Open', frame: { x: 0, y: 0, width: 10, height: 10 }, onscreen: true })
  assert.deepEqual((await session.windows(alice, { app: 'numbers' })).map(w => w.window), [40], 'a panel is listed under the app that asked')
  assert.ok((await session.windows(alice)).length >= 5, 'no filter lists everything, and sends none')
  assert.equal('app' in desktop.calls.filter(c => c.op === 'windows').at(-1)!.fields, false)
})

test('open says whether the app is running when no window appeared by the deadline', async () => {
  const mk = (isRunning?: (b: string) => Promise<boolean>) => sessionFor({ openSettleMs: 0, launcher: { bundleOf: async () => 'com.apple.iWork.Numbers', launch: async () => {}, ...(isRunning ? { isRunning } : {}) } }).session
  const cold = await mk(async () => true).open(alice, { app: 'Numbers', timeoutMs: 30 })
  assert.deepEqual([cold.timedOut, cold.running, cold.windows.length], [true, true, 0])
  assert.equal((await mk(async () => false).open(alice, { app: 'Numbers', timeoutMs: 30 })).running, false)
  const unknown = await mk().open(alice, { app: 'Numbers', timeoutMs: 30 })
  assert.deepEqual([unknown.timedOut, 'running' in unknown], [true, false], 'a launcher that cannot say leaves it out')
  const shown = await sessionFor({ openSettleMs: 0, launcher: { bundleOf: async () => 'com.apple.Mail', launch: async () => {}, isRunning: async () => { throw new Error('not asked') } } }).session.open(alice, { app: 'Mail', timeoutMs: 30 })
  assert.deepEqual([shown.timedOut, 'running' in shown], [undefined, false], 'with a window, running is not asked')
})

test('set_field types once at an unchanged caret but stops on an intercepted point click', async () => {
  for (const reply of [{ effect: 'no_effect' }, { blocked_by: { window: 77 }, effect: 'changed' }]) {
    const { router, desktop } = setup()
    desktop.onAct = () => ({ method_used: 'event', ...reply })
    const result = await router.setField(MAIL, { point: { x: 10, y: 20 } }, 'Hello')
    assert.deepEqual([result.ok, result.error?.code], reply.blocked_by ? [false, 'blocked'] : [true, undefined])
    assert.deepEqual(desktop.acts(), reply.blocked_by ? ['click:event'] : ['click:event', 'type:event'])
  }
})

test('partial typing, a secure field and takeover refusals never fall through to another input route', async () => {
  for (const error of [
    new ScreenRefusal('needs_foreground', 'another key window', { retryable: false, detail: { typedChars: 2 } }),
    new ScreenRefusal('unavailable', 'password', { detail: { reason: 'secure_field' } }),
    new ScreenRefusal('unavailable', 'lost focus', { detail: { reason: 'focus_changed' } }),
    new ScreenRefusal('user_active', 'user input'),
    new ScreenRefusal('not_leased', 'revoked'),
  ]) {
    const { router, desktop } = setup()
    desktop.onAct = () => { throw error }
    const result = await router.setField(MAIL, 'Subject', 'A\tB')
    assert.deepEqual([result.ok, result.error?.code, result.error?.detail], [false, error.code, error.detail])
    assert.deepEqual(desktop.acts(), ['set_value:auto'])
  }
})

test('a type refused after a click for focus is checked before another route, and one that sent nothing goes on', async () => {
  // What the helper answers when the app goes on naming another element: with nothing sent, and after the one click.
  const elsewhere = (clicked: boolean) => refusalFromHelper({ error: 'needs_foreground', retryable: !clicked, reason: 'focus_elsewhere', ...(clicked ? { focus_click: true } : {}),
    detail: 'Mail kept its keyboard focus on textField "Search", not on textField "Subject", so nothing was typed' })
  const run = async (clicked: boolean, expect: boolean) => {
    const { session, desktop } = sessionFor()
    let value = ''
    const request = desktop.request.bind(desktop)
    desktop.request = async (op, fields) => op === 'ax_tree' && fields?.ref === 'e5'
      ? { text: `e5 AXTextField "Subject" value="${value}"`, refs: 1, generation: 1, element: { ref: 'e5', value, valueTruncated: false } }
      : request(op, fields)
    desktop.onAct = f => {
      // The accessibility write is refused before anything is sent, so the next route may be tried.
      if (f.act === 'set_value') throw refusalFromHelper({ error: 'failed', retryable: true, detail: 'the element refused the value; nothing was written' })
      if (f.method === 'event') throw elsewhere(clicked)
      value = 'Hello'
      return { method_used: 'foreground', effect: 'changed' }
    }
    const result = await session.intent(alice, { window: MAIL, verb: 'set_field', target: { ref: 'e5' }, text: 'Hello', ...(expect ? { expect: { ax: { value: 'Hello' }, waitMs: 0 } } : {}) })
    await session.close()
    return { result, acts: desktop.acts() }
  }
  // Nothing was sent: the real pointer is the next route, with or without something to check.
  for (const expect of [false, true]) {
    const { result, acts } = await run(false, expect)
    assert.deepEqual([result.ok, result.backendUsed, result.triedBackends, acts], [true, 'foreground', ['ax', 'window_event', 'foreground'], ['set_value:auto', 'type:event', 'type:foreground']])
    assert.equal(result.verification?.outcome, expect ? 'verified' : undefined)
  }
  // A click went. What was asked for is checked before anything else is tried, and the intent ends there: the click
  // is input that was delivered, so the caller reads the window, with the click named in the detail.
  const checked = await run(true, true)
  assert.deepEqual([checked.result.ok, checked.result.triedBackends, checked.acts], [false, ['ax', 'window_event'], ['set_value:auto', 'type:event']])
  assert.deepEqual([checked.result.error?.code, checked.result.error?.retryable, checked.result.error?.detail?.reason, checked.result.error?.detail?.focusClick, checked.result.verification?.outcome],
    ['needs_foreground', false, 'focus_elsewhere', true, 'failed'])
  // With nothing to check, the next route is the real pointer, as the refusal says.
  const unchecked = await run(true, false)
  assert.deepEqual([unchecked.result.ok, unchecked.result.backendUsed, unchecked.acts], [true, 'foreground', ['set_value:auto', 'type:event', 'type:foreground']])
  assert.deepEqual(unchecked.result.attempts.map(a => a.code), ['unavailable', 'needs_foreground', undefined])
})

test('waits and exact-name acts require AX permission even when driving the window is allowed', async () => {
  const effects = { ...new PolicyEngine().profileFor(alice).profile.effects, 'observe.ax': 'deny' as const }
  const { desktop, session } = sessionFor({ config: { profiles: { blind: { name: 'blind', description: 'No AX', effects } }, defaultProfile: 'blind' } })
  await assert.rejects(session.ax(alice, { window: MAIL, role: 'button', waitMs: 5000 }), refusal('policy_denied'))
  await assert.rejects(session.act(alice, { act: 'press', window: MAIL, target: { exactName: 'Save' } }), refusal('policy_denied'))
  assert.equal(desktop.of('ax_tree').length + desktop.of('act').length, 0)
})

test('one AX wait authorizes and audits once across fresh reads', async () => {
  const { session, desktop, audit } = sessionFor()
  desktop.tree = () => desktop.of('ax_tree').length === 1 ? 'Loading' : TREE
  const result = await session.ax(alice, { window: MAIL, query: 'Save', waitMs: 5000 })
  assert.equal(result.reads, 2)
  assert.equal(audit.filter(e => e.event === 'policy.decision' && e.actionClass === 'observe.ax').length, 1)
})

test('releasing a grant still waiting on the previous caller never returns their handback', async () => {
  const { session, desktop } = sessionFor()
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => op === 'lease_clear' ? { focus_restored: true } : request(op, fields)
  await session.lease(alice, 'foreground')
  const waiting = session.lease(bob, 'foreground')
  const first = session.release(alice, 'foreground')
  const second = session.release(bob, 'foreground')
  await assert.rejects(waiting, refusal('not_held'))
  assert.equal(await first, true)
  assert.equal(await second, undefined)
})

test('an activating launch needs a foreground grant and gives it back even if launching fails', async () => {
  const launched: boolean[] = []
  const { session, desktop, audit } = sessionFor({ launcher: {
    bundleOf: async () => 'com.apple.Mail',
    launch: async (_, options) => {
      launched.push(options.activate)
      if (options.activate) throw new Error('launch failed')
    },
  } })
  denyForeground(desktop)
  await session.open(alice, { app: 'Mail' })
  assert.equal(foregroundLeases(desktop), 0)
  await assert.rejects(session.open(alice, { app: 'Mail', activate: true }), refusal('user_denied'))
  const denied = audit.filter(e => e.event === 'screen.open' && e.effect === 'refused')
  assert.deepEqual(denied.map(e => [e.actionClass, e.bundle]), [['act.foreground', 'com.apple.Mail']])
  assert.deepEqual(launched, [false])
  assert.equal(session.leases.get('foreground'), undefined)
  assert.equal(desktop.of('lease_set').at(-1)?.reason, 'open Mail')
  desktop.onLease = () => ({})
  await assert.rejects(session.open(alice, { app: 'Mail', activate: true }), /launch failed/)
  assert.deepEqual(launched, [false, true])
  assert.equal(session.leases.get('foreground'), undefined)
  assert.equal(desktop.of('lease_clear').length, 1)
})

test('a helper with handback keeps a menu in front across the batch, then returns focus once', async () => {
  const { session, desktop } = sessionFor()
  desktop.hello.capabilities = { foreground_restore: true }
  desktop.windows[1]!.front = true
  desktop.onAct = f => ({ method_used: f.method, ...(f.act === 'focus' ? { took_focus: true } : {}) })
  const request = desktop.request.bind(desktop)
  let returned = 0
  desktop.request = async (op, fields) => {
    const result = await request(op, fields)
    if (op !== 'lease_clear') return result
    await new Promise(resolve => setImmediate(resolve))
    returned++
    return { focus_restored: true }
  }
  const menu = () => session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Export', 'PNG'], strategy: 'foreground' })
  await session.withForegroundHold(alice, async () => {
    const result = await menu()
    assert.equal(result.ok, true)
    assert.equal(result.detail?.tookFocus, true)
    assert.equal(result.detail?.focusRestored, undefined)
    assert.equal(desktop.of('lease_clear').length, 0)
    assert.deepEqual(desktop.of('act').filter(a => a.act === 'focus').map(a => a.window), [MAIL])
  })
  assert.equal(returned, 1)
  const result = await menu()
  assert.equal(result.detail?.focusRestored, true)
  assert.equal(returned, 2)
  const act = await session.act(alice, { act: 'focus', window: MAIL, method: 'foreground' })
  assert.equal(act.focusRestored, true)
})

test('lease grants wait for helper handback, including with a supplied lease table and at shutdown', async () => {
  const { session, desktop } = sessionFor({ leases: new Leases() })
  const events: string[] = []
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    const result = await request(op, fields)
    if (op === 'lease_clear') await new Promise(resolve => setImmediate(resolve))
    events.push(op)
    return result
  }
  await session.lease(alice, 'foreground')
  const next = session.lease(bob, 'foreground')
  const release = session.release(alice, 'foreground')
  await next
  assert.deepEqual(events, ['lease_set', 'lease_clear', 'lease_set'])
  await release
  await session.close()
  assert.deepEqual(events, ['lease_set', 'lease_clear', 'lease_set', 'lease_clear'])
})

test('a lease that ends during approval cannot authorize a late action', async () => {
  const { session, desktop } = sessionFor()
  desktop.onLease = f => { if (f.foreground) session.end(alice); return {} }
  await assert.rejects(session.act(alice, { act: 'focus', window: MAIL, method: 'foreground' }), refusal('not_held'))
  assert.deepEqual(desktop.acts(), [])
  assert.equal(desktop.of('lease_clear').length, 2)
  assert.equal(session.leases.get('foreground'), undefined)
})

test('launch polls restrict helper reads by bundle and still reject panels owned by other apps', async () => {
  const { session, desktop } = sessionFor({ launcher: { bundleOf: async () => 'com.apple.Mail', launch: async () => {} } })
  const panel = { bundle: 'com.apple.appkit.xpc.openAndSavePanelService', frame: desktop.windows[0]!.frame }
  desktop.windows.push({ ...panel, window: 41, panel_for: 'Mail' }, { ...panel, window: 42, panel_for: 'Notes' })
  const opened = await session.open(alice, { app: '/Applications/Mail.app' })
  assert.deepEqual(opened.windows.map(w => w.window), [MAIL, 41])
  assert.deepEqual(desktop.of('windows').map(f => f.owner_bundle), ['com.apple.Mail', 'com.apple.Mail'])
})

test('one visible blocker read per intent, including a missed target and scroll without a container', async () => {
  const { session, desktop } = sessionFor()
  await session.windows(alice)
  desktop.calls = []
  const miss = await session.intent(alice, { verb: 'click', window: MAIL, target: { name: 'missing' }, strategy: 'ax' })
  assert.equal(miss.ok, false)
  assert.deepEqual(desktop.of('windows').map(f => f.on_screen_only), [true])
  desktop.windows.push(PROMPT)
  const found = await session.intent(alice, { verb: 'scroll_until', window: MAIL, targetText: 'Message 1', strategy: 'event' })
  assert.equal(found.ok, true)
  assert.equal(found.blocker?.kind, 'tcc_modal')
  assert.deepEqual(desktop.of('windows').map(f => f.on_screen_only), [true, true])
  const invalid = await session.intent(alice, { verb: 'menu', window: MAIL, path: [] })
  assert.equal(invalid.blocker?.kind, 'tcc_modal')
  assert.deepEqual(desktop.of('windows').map(f => f.on_screen_only), [true, true, true])
})

test('foreground restoration is reported only on handback, including older act replies and VLA runs', async () => {
  for (const restored of [true, false]) {
    const { session, desktop } = sessionFor({ vla: pointerModel().vla })
    desktop.hello.capabilities = { pointer_step: true, foreground_restore: true }
    desktop.onAct = () => ({ method_used: 'foreground', took_focus: true, focus_restored: !restored })
    const request = desktop.request.bind(desktop)
    desktop.request = async (op, fields) => {
      const reply = await request(op, fields)
      if (op === 'pointer_step') return { took_focus: true }
      if (op === 'lease_clear') return { focus_restored: restored }
      return reply
    }
    const act = () => session.act(alice, { window: MAIL, act: 'keys', keys: ['cmd+w'], method: 'foreground' })
    const one = await act()
    assert.deepEqual([one.focusRestored, one.raw.focus_restored], [restored, restored])
    await session.withForegroundHold(alice, async () => {
      const pending = await act()
      assert.deepEqual([pending.focusRestored, pending.raw.focus_restored], [undefined, undefined])
    })
    const [run] = await session.vla(alice, { window: MAIL, instruction: 'Click Save', foreground: true })
    assert.deepEqual([run.tookFocus, run.focusRestored], [true, restored])
    const routed = await session.intent(alice, { window: MAIL, verb: 'drag', from: 'A', to: 'B', strategy: 'vla' })
    assert.deepEqual([routed.backendUsed, routed.detail?.tookFocus, routed.detail?.focusRestored], ['vla+foreground', true, restored])
    assert.equal((routed.detail?.vla as any[])[0].focusRestored, restored)
    assert.equal(session.leases.get('foreground'), undefined)
    assert.equal(desktop.of('lease_clear').length, 4)
    await session.close()
  }
})

test('menu shortcut receipts keep the resolved path and background launch reports unexpected activation', async () => {
  const { desktop, session } = sessionFor({ launcher: { bundleOf: async () => 'com.apple.Mail', launch: async () => {} } })
  desktop.onAct = () => ({ method_used: 'ax_menu', matched_menu: 'Edit > Undo' })
  assert.equal((await session.act(alice, { act: 'keys', keys: ['cmd+z'], window: MAIL })).matchedMenu, 'Edit > Undo')
  desktop.windows[0].front = true
  assert.equal((await session.open(alice, { app: 'Mail' })).unexpectedActivation, true)
  assert.equal((await session.open(alice, { app: 'Mail', activate: true })).unexpectedActivation, undefined)
  desktop.windows[0].front = false
  assert.equal((await session.open(alice, { app: 'Mail' })).unexpectedActivation, undefined)
  await session.close()
})

test('postconditions poll fresh AX state across one mutation, including a value change on the same ref', async () => {
  const { session, desktop } = sessionFor()
  desktop.tree = () => desktop.of('ax_tree').length < 3
    ? 'e5 AXTextField "Subject" value="Before"' : 'e5 AXTextField "Subject" value="After" focused'
  const result = await session.act(alice, { window: MAIL, act: 'type', text: 'After',
    expect: { ax: { exactName: 'Subject', role: 'textField', focused: true, value: 'After', valueChanged: true }, waitMs: 1500 } })
  assert.deepEqual([result.ok, result.verification?.outcome, result.verification?.reads], [true, 'verified', 2])
  assert.equal(desktop.of('act').length, 1)
  assert.equal(desktop.of('act')[0].expect, undefined)
  assert.ok(desktop.of('ax_tree').every(f => f.fresh && f.exact_name === 'Subject' && f.role === 'textField'))
  desktop.tree = 'e8 AXRadioButton "Second" value="1"'
  const selected = await session.intent(alice, { window: MAIL, verb: 'click', target: { ref: 'e8' },
    expect: { ax: { exactName: 'Second', selected: true }, waitMs: 0 } })
  assert.deepEqual([selected.ok, selected.verification?.outcome], [true, 'verified'])
  desktop.tree = 'e8 AXRow "Second" value="selected focused"'
  const unknown = await session.act(alice, { window: MAIL, act: 'keys', keys: ['tab'], expect: { ax: { role: 'row', selected: false }, waitMs: 0 } })
  assert.deepEqual([unknown.ok, unknown.verification?.outcome, unknown.error?.retryable], [false, 'inconclusive', false])
  await session.close()
})

test('window postconditions check same-owner openings, title transitions and closure using fresh lists', async () => {
  const { session, desktop } = sessionFor()
  desktop.onAct = () => {
    desktop.windows[0].title = 'New title'
    desktop.windows.push({ ...desktop.windows[0], window: 21 }, { ...desktop.windows[0], window: 22, pid: 99 })
    return { method_used: 'event', window_title: 'New title', effect: 'changed' }
  }
  const opened = await session.intent(alice, { window: MAIL, verb: 'click', target: { point: { x: 3, y: 5 } },
    expect: { window: { opened: true, closed: false, titleContains: 'New', titleChanged: true }, waitMs: 0 } })
  assert.deepEqual([opened.ok, opened.verification?.opened, opened.verification?.outcome], [true, [21], 'verified'])
  desktop.onAct = () => { desktop.windows.shift(); return { method_used: 'ax_menu' } }
  const closed = await session.act(alice, { window: MAIL, act: 'keys', keys: ['cmd+w'], expect: { window: { closed: true }, waitMs: 0 } })
  assert.deepEqual([closed.ok, closed.verification?.outcome], [true, 'verified'])
  await session.close()
})

test('incomplete, stale and ambiguous AX samples are inconclusive, never a fallback or proof of disappearance', async () => {
  for (const partial of [{ cached: true }, { timed_out: true }, { truncated: true }, { refs: 1, text: 'not a node' }]) {
    const { session, desktop } = sessionFor()
    const request = desktop.request.bind(desktop)
    desktop.request = async (op, fields) => {
      const result = await request(op, fields)
      return op === 'ax_tree' ? { ...result, refs: 0, text: '', ...partial } : result
    }
    const result = await session.intent(alice, { window: MAIL, verb: 'click', target: { ref: 'e3' },
      expect: { ax: { exactName: 'Save', exists: false }, waitMs: 0 } })
    assert.deepEqual([result.ok, result.verification?.outcome, result.error?.retryable, desktop.acts()], [false, 'inconclusive', false, ['press:ax']])
    await session.close()
  }
  const { session, desktop } = sessionFor()
  desktop.tree = 'e1 AXButton "Accept" focused\ne2 AXButton "Accept"'
  const expect = { ax: { exactName: 'Accept', focused: true }, waitMs: 0 }
  const result = await session.intent(alice, { window: MAIL, verb: 'click', target: { ref: 'e3' }, expect })
  assert.deepEqual([result.verification?.outcome, result.verification?.matches, desktop.acts().length], ['inconclusive', 2, 1])
  desktop.onAct = () => { throw new ScreenRefusal('timeout', 'lost response', { retryable: true }) }
  const lost = await session.intent(alice, { window: MAIL, verb: 'click', target: { ref: 'e3' }, expect })
  assert.deepEqual([lost.error?.code, lost.error?.retryable, lost.verification?.outcome, desktop.acts().length], ['timeout', false, 'inconclusive', 2])
  const act = await session.act(alice, { window: MAIL, act: 'click', target: { ref: 'e3' }, expect })
  assert.deepEqual([act.error?.code, act.error?.retryable, act.verification?.outcome, desktop.acts().length], ['timeout', false, 'inconclusive', 3])
  await session.close()
})

test('a checked pointer model miss cannot automatically replay the click via window events', async () => {
  const { session, desktop } = sessionFor({ vla: pointerModel().vla })
  desktop.onAct = () => ({ method_used: 'event', effect: 'no_effect' })
  const result = await session.intent(alice, { window: MAIL, verb: 'click', target: { point: { x: 10, y: 10 } }, hint: 'Click Save',
    expect: { ax: { role: 'button', exactName: 'Save', focused: true }, waitMs: 0 } })
  assert.deepEqual([result.ok, result.triedBackends, result.verification?.outcome, desktop.acts()], [false, ['vla'], 'failed', ['click:event']])
  await session.close()
})

test('AX postconditions require observation permission before either mutation path', async () => {
  const effects = { ...new PolicyEngine().profileFor(alice).profile.effects, 'observe.ax': 'deny' as const }
  const { desktop, session } = sessionFor({ config: { profiles: { blind: { name: 'blind', description: 'No AX', effects } }, defaultProfile: 'blind' } })
  const expect = { ax: { exactName: 'Save' }, waitMs: 0 }
  await assert.rejects(session.act(alice, { window: MAIL, act: 'keys', keys: ['tab'], expect }), refusal('policy_denied'))
  const intent = await session.intent(alice, { window: MAIL, verb: 'click', target: 'Save', expect })
  assert.equal(intent.error?.code, 'policy_denied')
  assert.equal(desktop.of('act').length + desktop.of('ax_tree').length, 0)
  await session.close()
})

test('postconditions can inspect the original ref, use full values and reject a changed generation', async () => {
  const { session, desktop } = sessionFor()
  const request = desktop.request.bind(desktop)
  let generation = 1
  desktop.request = async (op, fields) => {
    const result = await request(op, fields)
    if (op !== 'ax_tree') return result
    assert.equal(fields?.ref, 'e5')
    return { text: 'e5 AXTextField "Subject" focused', refs: 1, generation,
      element: { ref: 'e5', value: desktop.acts().length ? 'sent' : '', focused: true } }
  }
  const act = () => session.act(alice, { window: MAIL, act: 'type', text: 'sent', target: { ref: 'e5' },
    expect: { ax: { value: 'sent', valueChanged: true, focused: true }, waitMs: 0 } })
  assert.equal((await act()).verification?.outcome, 'verified')
  desktop.onAct = () => { generation++; return {} }
  assert.equal((await act()).verification?.outcome, 'inconclusive')
  await session.close()
})

test('ref postconditions compare the original multiline value, not its single-line outline', async () => {
  const { session, desktop } = sessionFor()
  const request = desktop.request.bind(desktop)
  const value = 'paragraph '.repeat(8) + 'one\ntwo\rthree\u2028four\u2029five'
  const flat = value.replace(/[\n\r\u2028\u2029]/g, ' ')
  desktop.request = async (op, fields) => {
    if (op !== 'ax_tree') return request(op, fields)
    assert.equal(fields?.ref, 'e5')
    return { text: `e5 AXTextArea "Notes" value="${flat}"`, refs: 1, generation: 1,
      element: { ref: 'e5', value, valueTruncated: false } }
  }
  const check = (expected: string) => session.act(alice, { window: MAIL, act: 'type', text: value, target: { ref: 'e5' },
    expect: { ax: { value: expected }, waitMs: 0 } })
  assert.equal((await check(value)).verification?.outcome, 'verified')
  assert.equal((await check(flat)).verification?.outcome, 'failed')
  await session.close()
})

test('an AX value cut at the byte budget cannot prove an exact match', async () => {
  const { session, desktop } = sessionFor()
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    if (op !== 'ax_tree') return request(op, fields)
    return { text: 'e5 AXTextField "Subject" value="prefix…"', refs: 1, generation: 1,
      element: { ref: 'e5', value: 'prefix', valueTruncated: true } }
  }
  const result = await session.act(alice, { window: MAIL, act: 'type', text: 'prefix', target: { ref: 'e5' },
    expect: { ax: { value: 'prefix' }, waitMs: 0 } })
  assert.equal(result.verification?.outcome, 'inconclusive')
  await session.close()
})

/** A desktop whose helper answers for one window at a time, as the app does: a window that has gone is `no_window`. */
function withWindowInfo(desktop: Desktop): void {
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    if (op !== 'window_info') return request(op, fields)
    desktop.calls.push({ op, fields: fields ?? {} })
    const found = desktop.windows.find(w => w.window === fields?.window)
    if (!found) throw new ScreenRefusal('no_window', `there is no window ${fields?.window}`)
    return { window: found }
  }
}

test('a postcondition that could not be checked is inconclusive, not no_effect, and says why; one that was checked and does not hold is still no_effect', async () => {
  const { session, desktop } = sessionFor()
  const request = desktop.request.bind(desktop)
  let shape: Record<string, unknown> = {}
  desktop.request = async (op, fields) => {
    const reply = await request(op, fields)
    return op === 'ax_tree' ? { ...reply, ...shape } : reply
  }
  desktop.onAct = () => ({ method_used: 'ax', effect: 'changed' })
  const press = (expect: object) => session.act(alice, { window: MAIL, act: 'press', target: { ref: 'e3' }, method: 'ax', expect: { ...expect, waitMs: 0 } })
  const told = (r: Awaited<ReturnType<typeof press>>) => [r.ok, r.verification?.outcome, r.verification?.reason, r.error?.code, r.error?.retryable, r.error?.detail?.reason]

  // A long list leaves rows unread. Nothing was found, and the rows not listed could hold it: absence is not shown.
  shape = { refs: 0, text: '', omitted: 14 }
  const absent = await press({ ax: { exactName: 'Draft', exists: false } })
  assert.deepEqual(told(absent), [false, 'inconclusive', 'omitted', 'inconclusive', false, 'omitted'])
  assert.deepEqual([absent.verification?.omitted, absent.verification?.checks, absent.effect], [14, { exists: 'inconclusive' }, 'changed'])
  assert.match(absent.error!.message, /^Postcondition not checked: the read left 14 rows unlisted, so it cannot show that the element is gone\. The press was delivered by ax \(effect changed\) and may have worked: read the window again before sending more input\.$/)

  // The same read does show what it found: presence and state hold whatever was left out.
  desktop.tree = 'e5 AXTextField "Subject" value="Harbour" focused'
  shape = { omitted: 14 }
  const found = await press({ ax: { exactName: 'Subject', value: 'Harbour', focused: true } })
  assert.deepEqual([found.ok, found.verification?.outcome, found.verification?.checks, found.error], [true, 'verified', { exists: 'verified', value: 'verified', focused: 'verified' }, undefined])
  // A read cut at its size limit shows that the element is there, and not that it is the only one.
  shape = { truncated: true }
  assert.deepEqual([(await press({ ax: { exactName: 'Subject' } })).verification?.outcome, told(await press({ ax: { exactName: 'Subject', focused: true } }))],
    ['verified', [false, 'inconclusive', 'truncated', 'inconclusive', false, 'truncated']])

  // Each read that settles nothing says which kind it was.
  shape = { cached: true }
  assert.deepEqual(told(await press({ ax: { exactName: 'Subject' } })), [false, 'inconclusive', 'cached', 'inconclusive', false, 'cached'])
  shape = { timed_out: true, truncated: true }
  assert.deepEqual(told(await press({ ax: { exactName: 'Subject' } })).slice(1, 4), ['inconclusive', 'timed_out', 'inconclusive'])
  shape = { refs: 0, text: '', truncated: true, sheet_in_parent_window: MAIL }
  const sheet = await press({ ax: { exactName: 'Subject' } })
  assert.deepEqual([...told(sheet).slice(1, 4), sheet.verification?.sheetInParentWindow], ['inconclusive', 'sheet_in_parent_window', 'inconclusive', MAIL])
  assert.match(sheet.error!.message, new RegExp(`controls are listed in window ${MAIL}`))
  shape = {}
  desktop.tree = 'e1 AXButton "Accept" focused\ne2 AXButton "Accept"'
  const two = await press({ ax: { exactName: 'Accept', focused: true } })
  assert.deepEqual([...told(two), two.verification?.matches, two.error?.detail], [false, 'inconclusive', 'ambiguous', 'inconclusive', false, 'ambiguous', 2, { reason: 'ambiguous' }])
  assert.match(two.error!.message, /2 elements match/)

  // An intent says the same, with the route that delivered it.
  const routed = await session.intent(alice, { window: MAIL, verb: 'click', target: { ref: 'e1' }, expect: { ax: { exactName: 'Accept', focused: true }, waitMs: 0 } })
  assert.deepEqual([routed.ok, routed.backendUsed, routed.verification?.reason, routed.error?.code, routed.error?.retryable, routed.error?.detail?.reason], [false, 'ax', 'ambiguous', 'inconclusive', false, 'ambiguous'])
  assert.match(routed.error!.message, /The click was delivered by ax \(effect changed\) and may have worked/)

  // A check that was made and does not hold is a failed postcondition, named, under the code it had.
  desktop.tree = 'e5 AXTextField "Subject" value="Before"'
  const wrong = await press({ ax: { exactName: 'Subject', value: 'After', focused: true } })
  assert.deepEqual([wrong.ok, wrong.verification?.outcome, wrong.verification?.reason, wrong.error?.code, wrong.error?.retryable], [false, 'failed', undefined, 'no_effect', false])
  assert.equal(wrong.error!.message, 'Postcondition failed (value, focused). Inspect the result before sending more input.')
  // A wait goes on past a read that settles nothing, and its reason is the last read's.
  let reads = 0
  desktop.tree = () => ++reads < 3 ? 'e1 AXButton "Accept"\ne2 AXButton "Accept"' : 'e2 AXButton "Accept" focused'
  const later = await session.act(alice, { window: MAIL, act: 'press', target: { ref: 'e3' }, method: 'ax', expect: { ax: { exactName: 'Accept', focused: true }, waitMs: 1500 } })
  assert.deepEqual([later.ok, later.verification?.outcome, later.verification?.reason, later.verification!.reads >= 3], [true, 'verified', undefined, true])
  await session.close()
})

test('a window that closed verifies a check for an element gone from it; a check that needs the element says the window closed', async () => {
  for (const helperHasWindowInfo of [true, false]) {
    const { session, desktop } = sessionFor()
    if (helperHasWindowInfo) withWindowInfo(desktop)
    else {
      // An older helper is asked for the tree of a window that has gone, and refuses that.
      const request = desktop.request.bind(desktop)
      desktop.request = async (op, fields) => {
        if (op === 'ax_tree' && !desktop.windows.some(w => w.window === fields?.window)) throw new ScreenRefusal('no_window', `there is no window ${fields?.window}`)
        return request(op, fields)
      }
    }
    const SHEET = 31
    const sheet = { ...desktop.windows[0]!, window: SHEET, title: 'Unsaved changes' }
    const press = (expect: object) => {
      if (!desktop.windows.some(w => w.window === SHEET)) desktop.windows.push(sheet)
      return session.act(alice, { window: SHEET, act: 'press', target: { ref: 'e3' }, method: 'ax', expect: { ...expect, waitMs: 0 } })
    }
    // The press closes the sheet it was sent to.
    desktop.onAct = f => { if (f.window === SHEET) desktop.windows = desktop.windows.filter(w => w.window !== SHEET); return { method_used: 'ax', effect: 'changed' } }

    const gone = await press({ ax: { exactName: 'Save', exists: false } })
    assert.deepEqual([gone.ok, gone.verification?.outcome, gone.verification?.closed, gone.verification?.checks, gone.error], [true, 'verified', true, { exists: 'verified' }, undefined], `window_info ${helperHasWindowInfo}`)
    const both = await press({ ax: { exactName: 'Save', exists: false }, window: { closed: true } })
    assert.deepEqual([both.ok, both.verification?.checks], [true, { closed: 'verified', exists: 'verified' }])

    // A value or a title cannot be read off a window that is not there. That is not a miss: the reply says what happened.
    const state = await press({ ax: { exactName: 'Subject', value: 'Harbour' } })
    assert.deepEqual([state.ok, state.verification?.outcome, state.verification?.reason, state.verification?.closed, state.error?.code, state.error?.retryable, state.error?.detail?.reason],
      [false, 'inconclusive', 'window_closed', true, 'inconclusive', false, 'window_closed'])
    assert.equal(state.error!.message, 'Postcondition not checked: the window closed, and nothing can be read off it. What a closed window does verify is {"window":{"closed":true}}, or an ax check with exists false. The press was delivered by ax (effect changed) and may have worked: list the windows again before sending more input.')
    const title = await press({ window: { titleContains: 'Saved' } })
    assert.deepEqual([title.ok, title.verification?.outcome, title.verification?.reason, title.error?.code], [false, 'inconclusive', 'window_closed', 'inconclusive'])
    // Asked to stay open, it did not: that check was made.
    const stayed = await press({ window: { closed: false } })
    assert.deepEqual([stayed.ok, stayed.verification?.outcome, stayed.error?.code, stayed.error?.message], [false, 'failed', 'no_effect', 'Postcondition failed (closed). Inspect the result before sending more input.'])

    // A wait ends at once on a window that has gone: it does not come back.
    const t0 = Date.now()
    const waited = await session.act(alice, { window: (desktop.windows.push(sheet), SHEET), act: 'press', target: { ref: 'e3' }, method: 'ax', expect: { ax: { exactName: 'Subject', value: 'Harbour' }, waitMs: 3000 } })
    assert.deepEqual([waited.verification?.reason, waited.verification?.reads, Date.now() - t0 < 1000], ['window_closed', 1, true])

    // An intent sent to the sheet is verified the same way.
    desktop.windows.push(sheet)
    const routed = await session.intent(alice, { window: SHEET, verb: 'click', target: { ref: 'e3' }, expect: { ax: { exactName: 'Save', exists: false }, waitMs: 0 } })
    assert.deepEqual([routed.ok, routed.verification?.outcome, routed.verification?.closed], [true, 'verified', true])

    // The window that follows a closed one may take a moment: the wait goes on for it.
    let lists = 0
    const request = desktop.request.bind(desktop)
    desktop.request = async (op, fields) => {
      if (op === 'windows' && fields?.owner_bundle && !desktop.windows.some(w => w.window === SHEET) && ++lists === 3) desktop.windows.push({ ...sheet, window: 32, title: 'Saved' })
      return request(op, fields)
    }
    desktop.windows.push(sheet)
    const next = await session.act(alice, { window: SHEET, act: 'press', target: { ref: 'e3' }, method: 'ax', expect: { window: { opened: true, closed: true }, waitMs: 3000 } })
    assert.deepEqual([next.ok, next.verification?.checks, next.verification?.opened, next.verification!.reads > 1], [true, { opened: 'verified', closed: 'verified' }, [32], true])
    desktop.request = request
    await session.close()
  }
})

test('a window that is still listed and cannot be read is not called closed, and the wait goes on for it', async () => {
  const { session, desktop } = sessionFor()
  withWindowInfo(desktop)
  // The dialog is on its way out: its tree is refused first, and its owner still lists it for one more look.
  let reads = 0
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    if (op === 'ax_tree' && ++reads <= 2) {
      if (reads === 2) desktop.windows = desktop.windows.filter(w => w.window !== MAIL)
      throw new ScreenRefusal('no_window', `there is no window ${fields?.window}`)
    }
    return request(op, fields)
  }
  desktop.onAct = () => ({ method_used: 'ax', effect: 'changed' })
  const closing = await session.act(alice, { window: MAIL, act: 'press', target: { ref: 'e3' }, method: 'ax', expect: { ax: { exactName: 'Save', exists: false }, waitMs: 3000 } })
  assert.deepEqual([closing.ok, closing.verification?.outcome, closing.verification?.closed, closing.verification?.reads], [true, 'verified', true, 2])

  // A window that stays listed and has no tree to read is not closed, however long the wait.
  const still = sessionFor()
  withWindowInfo(still.desktop)
  const base = still.desktop.request.bind(still.desktop)
  still.desktop.request = async (op, fields) => {
    if (op === 'ax_tree') throw new ScreenRefusal('no_window', 'the window has no accessibility elements')
    return base(op, fields)
  }
  const blank = await still.session.act(alice, { window: MAIL, act: 'press', target: { ref: 'e3' }, method: 'ax', expect: { ax: { exactName: 'Save', exists: false }, waitMs: 120 } })
  assert.deepEqual([blank.ok, blank.verification?.outcome, blank.verification?.reason, blank.verification?.closed, blank.error?.code, blank.verification!.reads > 1], [false, 'inconclusive', 'no_window', undefined, 'inconclusive', true])
  assert.match(blank.error!.message, /^Postcondition not checked: the window could not be read: it has no accessibility tree, or it is closing\. The press was delivered by ax and may have worked/)
  // A refused read of another kind ends the wait at once, with the refusal's code for the reason.
  still.desktop.request = async (op, fields) => {
    if (op === 'ax_tree') throw new ScreenRefusal('stale_ref', 'e3 is not in the window any more')
    return base(op, fields)
  }
  const t0 = Date.now()
  const stale = await still.session.act(alice, { window: MAIL, act: 'press', target: { ref: 'e3' }, method: 'ax', expect: { ax: { exists: false }, waitMs: 3000 } })
  assert.deepEqual([stale.verification?.outcome, stale.verification?.reason, stale.verification?.reads, stale.error?.code, Date.now() - t0 < 1500], ['inconclusive', 'stale_ref', 1, 'inconclusive', true])
  assert.match(stale.error!.message, /the ref the check was aimed at is no longer in the window: the element went, or the window was rebuilt/)
  await session.close(); await still.session.close()
})

test('a submit is looked at: one that shows says so, and one that shows nothing is inconclusive, never called a miss', async () => {
  const { desktop, registry } = setup()
  withWindowInfo(desktop)
  desktop.tree = 'e5 AXTextField "Go to" value="Harbour"'
  const session = new DesktopSession({ registry, userActive: () => false, router: new IntentRouter(registry, { sleep: async () => {} }) })
  // What the field and its window look like after the submit, from the look numbered `late` on (the first, unless set).
  let after: { element?: Record<string, unknown>; gone?: boolean; title?: string; late?: number } = {}
  let confirmed = 'ax_confirm'
  let submitted = false
  const looks = () => desktop.of('ax_tree').filter(f => f.ref === 'e5' && f.max_depth === 1).length
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    if (op === 'ax_tree' && fields?.ref === 'e5' && fields.max_depth === 1) {
      desktop.calls.push({ op, fields })
      const shows = submitted && looks() >= (after.late ?? 1)
      if (shows && after.gone) throw new ScreenRefusal('stale_ref', 'e5 is not in the window any more')
      return { text: 'e5 AXTextField "Go to"', refs: 1, truncated: false, window: MAIL, generation: 1,
        element: { ref: 'e5', role: 'AXTextField', value: 'Harbour', focused: true, ...(shows ? after.element : {}) } }
    }
    return request(op, fields)
  }
  desktop.onAct = f => {
    if (f.confirm) { submitted = true; if (after.title) desktop.windows[0]!.title = after.title }
    return { method_used: 'ax', effect: 'unknown', ...(f.confirm ? { confirmed } : {}) }
  }
  const submit = async (seen: typeof after, how = 'ax_confirm', extra: object = {}) => {
    after = seen; confirmed = how; submitted = false; desktop.windows[0]!.title = 'Inbox'; desktop.calls = []
    return session.intent(alice, { verb: 'set_field', window: MAIL, target: { ref: 'e5' }, text: 'Harbour', submit: true, ...extra })
  }

  // The app took the confirm and nothing shows it: same text, same window, same title. That is not known to be a
  // miss (a search field looks the same after its search), and it is not ok either.
  const unseen = await submit({})
  assert.deepEqual([unseen.ok, unseen.backendUsed, unseen.triedBackends, unseen.error?.code, unseen.error?.retryable, unseen.error?.detail, unseen.detail?.submitted, unseen.detail?.confirmed, unseen.detail?.effect],
    [false, 'ax', ['ax'], 'inconclusive', false, { reason: 'submit_not_seen', confirmed: 'ax_confirm' }, undefined, 'ax_confirm', 'unknown'])
  assert.equal(unseen.error!.message, 'Submit not seen: it was sent (the confirm action) and nothing shows that the app took it. The field still holds the text, and its window is open under the same title. It may have worked: read the window before sending it again, or give the step an expect that tells.')
  assert.deepEqual(desktop.acts(), ['set_value:ax'], 'no other route wrote the text again')
  assert.equal(looks(), 4, 'four looks before it says so')
  // After Return the keyboard is part of what stayed.
  assert.match((await submit({}, 'return')).error!.message, /^Submit not seen: it was sent \(Return\) and nothing shows that the app took it\. The field still holds the text and the keyboard, /)

  // Each sign that it was taken.
  for (const [seen, how, sign] of [[{ gone: true }, 'ax_confirm', 'field_gone'], [{ element: { value: '' } }, 'ax_confirm', 'value_changed'], [{ title: 'Harbour' }, 'ax_confirm', 'title_changed'], [{ element: { focused: false } }, 'return', 'focus_left']] as const) {
    const taken = await submit(seen, how)
    assert.deepEqual([taken.ok, taken.detail?.submitted, taken.detail?.sign, taken.detail?.confirmed, taken.detail?.effect, taken.error], [true, true, sign, how, 'changed', undefined], sign)
    assert.equal(looks(), sign === 'title_changed' ? 0 : 1, 'one look is enough, and a new title is seen before the field is read')
  }
  // The confirm action goes to a field whether or not it has the keyboard, so where the keyboard is says nothing.
  assert.equal((await submit({ element: { focused: false } })).error?.detail?.reason, 'submit_not_seen')
  // A value with other line ends is the same text, as it is for the helper.
  assert.equal((await submit({ element: { value: 'Harbour\r' } }, 'ax_confirm', { text: 'Harbour\n' })).error?.detail?.reason, 'submit_not_seen')
  // A sign may take a moment to show.
  const slow = await submit({ element: { value: '' }, late: 3 })
  assert.deepEqual([slow.ok, slow.detail?.sign, looks()], [true, 'value_changed', 3])
  // The window the field was in closed.
  desktop.windows.push({ ...desktop.windows[0]!, window: 31, title: 'Go to the folder' })
  desktop.onAct = f => { if (f.confirm) desktop.windows = desktop.windows.filter(w => w.window !== 31); return { method_used: 'ax', effect: 'unknown', confirmed: 'return' } }
  const closed = await session.intent(alice, { verb: 'set_field', window: 31, target: { ref: 'e7' }, text: 'Harbour', submit: true })
  assert.deepEqual([closed.ok, closed.detail?.submitted, closed.detail?.sign, closed.detail?.confirmed], [true, true, 'window_closed', 'return'])

  // A field that does not give its value shows no sign and is not said to hold the text: nothing is claimed.
  desktop.onAct = f => { if (f.confirm) submitted = true; return { method_used: f.method ?? 'ax', effect: 'unknown', ...(f.confirm ? { confirmed } : {}) } }
  const secret = await submit({ element: { secure: true, value: undefined } })
  assert.deepEqual([secret.ok, secret.detail?.submitted, secret.detail?.confirmed, secret.error, looks()], [true, undefined, 'ax_confirm', undefined, 1])
  // With expect the caller's own check decides, and nothing more is read.
  const checked = await submit({}, 'ax_confirm', { expect: { ax: { exactName: 'Go to', exists: true }, waitMs: 0 } })
  assert.deepEqual([checked.ok, checked.verification?.outcome, checked.detail?.submitted, looks()], [true, 'verified', undefined, 0])
  // A helper without replacement support inserts at the caret. The field may also hold other text.
  const typed = await submit({}, 'return', { strategy: 'event' })
  assert.deepEqual([typed.ok, typed.backendUsed, typed.detail?.confirmed, typed.detail?.submitted, looks()], [true, 'window_event', 'return', undefined, 0])
  // With replacement support the whole field is known, even on the event route.
  desktop.hello = { ...desktop.hello, capabilities: { skylight_post: true, set_value_keys: true } }
  const replaced = await submit({}, 'return', { strategy: 'event' })
  assert.deepEqual([replaced.ok, replaced.backendUsed, replaced.error?.detail?.reason, looks(), desktop.acts()],
    [false, 'window_event', 'submit_not_seen', 4, ['set_value:event']])
  // Without submit nothing is watched, and a helper that does not say it confirmed is taken at its word.
  desktop.calls = []
  const plain = await session.intent(alice, { verb: 'set_field', window: MAIL, target: { ref: 'e5' }, text: 'Harbour' })
  assert.deepEqual([plain.ok, plain.detail?.submitted, plain.detail?.confirmed, desktop.of('ax_tree').length], [true, undefined, undefined, 0])
  desktop.onAct = () => ({ method_used: 'ax', effect: 'unknown' })
  const silent = await submit({})
  assert.deepEqual([silent.ok, silent.detail?.submitted, looks()], [true, undefined, 0])
  await session.close()
})

test('an act that had nothing to do says already: the element is selected, has the keyboard, or holds the text', async () => {
  const { session, desktop } = sessionFor()
  let element: Record<string, unknown> = {}
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => op === 'ax_tree' && fields?.ref && fields.max_depth === 1
    ? (desktop.calls.push({ op, fields }), { text: '', refs: 1, truncated: false, window: MAIL, generation: 1, element: { ref: fields.ref, ...element } })
    : request(op, fields)
  desktop.onAct = () => ({ method_used: 'ax', effect: 'no_effect' })
  const press = (act: 'press' | 'click' = 'press') => session.act(alice, { window: MAIL, act, target: { ref: 'e3' }, method: 'ax' })
  const said = (r: Awaited<ReturnType<typeof press>>) => [r.effect, r.already, r.selected, r.focused]

  element = { role: 'AXRadioButton', value: '1', focused: false }
  assert.deepEqual(said(await press()), ['no_effect', true, true, undefined])
  element = { role: 'AXTextField', value: 'Harbour', focused: true }
  assert.deepEqual(said(await press('click')), ['no_effect', true, undefined, true])
  // Not so: a tab that is not selected, a box a press would have toggled, a button that merely has the keyboard.
  for (const other of [{ role: 'AXRadioButton', value: '0' }, { role: 'AXCheckBox', value: '1' }, { role: 'AXButton', focused: true }, { role: 'AXTextField', focused: false }, {}]) {
    element = other
    assert.deepEqual(said(await press()), ['no_effect', undefined, undefined, undefined], JSON.stringify(other))
  }
  // Only a press that changed nothing is looked into, and only one aimed at an element.
  desktop.calls = []
  desktop.onAct = () => ({ method_used: 'ax', effect: 'changed' })
  element = { role: 'AXRadioButton', value: '1' }
  assert.deepEqual([said(await press()), desktop.of('ax_tree').length], [['changed', undefined, undefined, undefined], 0])
  desktop.onAct = () => ({ method_used: 'event', effect: 'no_effect' })
  await session.act(alice, { window: MAIL, act: 'click', target: { point: { x: 4, y: 4 } } })
  assert.equal(desktop.of('ax_tree').length, 0)

  // An intent says it in its detail.
  desktop.onAct = () => ({ method_used: 'ax', effect: 'no_effect' })
  const routed = await session.intent(alice, { window: MAIL, verb: 'click', target: { ref: 'e3' }, strategy: 'ax' })
  assert.deepEqual([routed.ok, routed.detail?.effect, routed.detail?.already, routed.detail?.selected], [true, 'no_effect', true, true])
  // A right click asks for a menu: one that showed nothing did not have nothing to do.
  const menu = await session.intent(alice, { window: MAIL, verb: 'click', target: { ref: 'e3' }, button: 'right', strategy: 'ax' })
  assert.deepEqual([menu.detail?.effect, menu.detail?.already], ['no_effect', undefined])

  // A write that changed nothing: the field already held the text. Not so when it holds something else.
  element = { role: 'AXTextField', value: 'Harbour' }
  const write = (text: string) => session.act(alice, { window: MAIL, act: 'set_value', target: { ref: 'e5' }, text, method: 'ax' })
  assert.deepEqual([said(await write('Harbour')), said(await write('Quay'))], [['no_effect', true, undefined, undefined], ['no_effect', undefined, undefined, undefined]])
  const field = await session.intent(alice, { window: MAIL, verb: 'set_field', target: { ref: 'e5' }, text: 'Harbour', strategy: 'ax' })
  assert.deepEqual([field.ok, field.detail?.effect, field.detail?.already], [true, 'no_effect', true])
  // A secure field does not give its value, so it is not said to hold the text.
  element = { role: 'AXSecureTextField', secure: true }
  assert.deepEqual(said(await write('Harbour')), ['no_effect', undefined, undefined, undefined])
  // A caller that may not read the tree is told nothing more than before.
  const effects = { ...new PolicyEngine().profileFor(alice).profile.effects, 'observe.ax': 'deny' as const }
  const blind = sessionFor({ config: { profiles: { blind: { name: 'blind', description: 'No AX', effects } }, defaultProfile: 'blind' } })
  blind.desktop.onAct = () => ({ method_used: 'ax', effect: 'no_effect' })
  const unread = await blind.session.act(alice, { window: MAIL, act: 'press', target: { ref: 'e3' }, method: 'ax' })
  assert.deepEqual([unread.effect, unread.already, blind.desktop.of('ax_tree').length], ['no_effect', undefined, 0])
  await session.close(); await blind.session.close()
})

test('a listing that only attached pages could answer says why the native windows are missing, and a lookup of an app or a native window gets the refusal', async () => {
  // The launcher is a fake, and the app it is asked for is one that cannot exist: nothing here reaches a real app.
  const started: string[] = []
  const { session, desktop, registry } = sessionFor({ launcher: { bundleOf: async () => 'test.nosuchapp.harbour', launch: async () => { started.push('launch') }, quit: async () => { started.push('quit') } } })
  const page = registry.attachCdp(fakePage().cdp)
  assert.ok(page < 0)
  // The helper is there and lists: nothing is missing.
  const whole = await session.listing(alice)
  assert.deepEqual([whole.windows.some(w => w.window === MAIL), whole.windows.some(w => w.window === page), whole.nativeError], [true, true, undefined])

  desktop.hello.locked = true
  const locked = await session.listing(alice)
  assert.deepEqual([locked.windows.map(w => w.window), locked.nativeError?.code, locked.nativeError?.message], [[page], 'locked', 'the screen is locked or asleep'])
  assert.deepEqual((await session.windows(alice)).map(w => w.window), [page], 'the pages are still listed')
  // An app's windows are native ones. A page is no answer to whether the app opened, went, or has window 11.
  desktop.calls = []
  await assert.rejects(session.open(alice, { app: 'NoSuchApp-Harbour', timeoutMs: 50 }), refusal('locked'))
  await assert.rejects(session.quit(alice, { app: 'NoSuchApp-Harbour', timeoutMs: 50 }), refusal('locked'))
  assert.deepEqual(started, [], 'the refusal comes before anything is started or asked to quit')
  // This helper has no window_info, so a window by number is looked up in the list.
  await assert.rejects(session.ax(alice, { window: MAIL }), refusal('locked'))
  assert.equal((await session.ax(alice, { window: page })).window, page, 'a page is still found')

  // A filter no native window matches is not a missing half.
  desktop.hello.locked = false
  const none = await session.listing(alice, { app: 'Board' })
  assert.deepEqual([none.windows.map(w => w.window), none.nativeError], [[], undefined])
  // No page attached: the refusal is thrown as it always was.
  const bare = sessionFor()
  bare.desktop.hello.locked = true
  await assert.rejects(bare.session.listing(alice), refusal('locked'))
  await session.close(); await bare.session.close()
})

test('once an app was started or asked to quit, a helper that stops listing does not put its refusal in place of what the launcher did', async () => {
  // The launcher is a fake that starts and quits nothing. It records what it was asked and says whether "the app" runs.
  const asked: string[] = []
  let running = true
  const { session, desktop, registry } = sessionFor({ launcher: {
    bundleOf: async () => 'test.nosuchapp.harbour',
    launch: async () => { asked.push('launch'); desktop.hello.locked = true },
    quit: async () => { asked.push('quit'); running = false },
    isRunning: async () => running,
  } })
  registry.attachCdp(fakePage().cdp)

  // A launcher that can say whether the app runs is asked to quit it with nothing listed first, as before. The
  // helper cannot list afterwards: the reply is still that the app was asked and has gone, as it was when the pages'
  // list stood in.
  desktop.hello.locked = true
  const quit = await session.quit(alice, { app: 'NoSuchApp-Harbour', timeoutMs: 50 })
  assert.deepEqual([asked, quit.quit, quit.running, quit.windows, quit.timedOut], [['quit'], true, false, [], undefined])

  // The helper lists before the launch and stops listing after it: the reply says that the app runs and shows no window.
  desktop.hello.locked = false; asked.length = 0; running = true
  const opened = await session.open(alice, { app: 'NoSuchApp-Harbour', timeoutMs: 50 })
  assert.deepEqual([asked, opened.timedOut, opened.windows, opened.running], [['launch'], true, [], true])
  await session.close()
})

test('owner-linked panels require a fresh generation and cannot change identity after the first read', async () => {
  const { session, desktop } = sessionFor()
  const resolve = await session.watchOpened(alice, MAIL)
  const service = { bundle: 'com.apple.appkit.xpc.openandsavepanelservice', pid: 9, app: 'Service', frame: desktop.windows[0].frame }
  desktop.windows.push({ ...service, window: 71, panel_for: 'Other' }, { ...service, window: 72, panel_for: 'Mail' })
  const child = await resolve(0)
  assert.deepEqual([child.window, child.generation, session.leases.holds(72, alice.id)], [72, 1, true])
  assert.equal(desktop.of('ax_tree').at(-1)?.fresh, true)
  desktop.windows.at(-1)!.window = 73
  await assert.rejects(resolve(0), refusal('no_window'))
  await session.release(alice, MAIL)
  await assert.rejects(resolve(0), refusal('not_held'))
  await session.close()
})

test('CDP ROI fails before any model probe, page input or fallback, including attached native windows', async () => {
  const roi = { x: 2, y: 3, width: 80, height: 60 }
  const { model, vla } = pointerModel()
  const page = fakePage()
  const { session, registry, desktop } = sessionFor({ page: page.cdp, vla })
  const virtual = registry.attachCdp(page.cdp)
  for (const window of [MAIL, virtual]) {
    for (const foreground of [false, true]) await assert.rejects(session.vla(alice, { window, instruction: 'Click Save', roi, foreground }), (error: ScreenRefusal) =>
      error.code === 'bad_request' && /ROI.*CDP/.test(error.message))
    for (const strategy of ['auto', 'cdp', 'vla', 'foreground'] as const) {
      const result = await session.intent(alice, { window, strategy, verb: 'click', target: 'Save', roi })
      assert.equal(result.error?.code, 'bad_request')
      assert.match(result.error!.message, /ROI.*CDP/)
      assert.deepEqual(result.triedBackends, [])
    }
  }
  assert.deepEqual([model.attempts, page.log, desktop.acts(), desktop.of('stream_start')], [0, [], [], []])
  await session.close()
})

test('foreground view refusal keeps the reason and explicit no-take receipt through lease clear', async () => {
  const { session, desktop } = sessionFor({ vla: pointerModel({ refuseView: true }).vla })
  const expected = { endpoint: 'ws://pointer/ws', reason: 'view_refused', tookFocus: false, focusRestored: null }
  await assert.rejects(session.vla(alice, { window: MAIL, foreground: true, instruction: 'Click Save' }), (error: ScreenRefusal) => {
    assert.equal(error.code, 'vla_unavailable')
    assert.deepEqual(error.detail, expected)
    return true
  })
  const routed = await session.intent(alice, { window: MAIL, verb: 'drag', from: 'A', to: 'B', strategy: 'vla' })
  assert.deepEqual(routed.error?.detail, expected)
  assert.deepEqual([desktop.of('lease_clear').length, desktop.of('stream_frame').length], [2, 0])
  await session.close()
})

test('a lost first pointer reply keeps its view and takes focus evidence from handback, even before a press', async () => {
  for (const press of [false, true]) for (const restored of [true, false, undefined]) {
    const { vla } = pointerModel({ rows: () => [[0.5, 0.5, press ? 1 : 0, 0, 0]] })
    const { session, desktop } = sessionFor({ vla })
    desktop.hello.capabilities = { pointer_step: true, foreground_restore: true }
    const request = desktop.request.bind(desktop)
    desktop.request = async (op, fields) => {
      const reply = await request(op, fields)
      if (op === 'pointer_step') throw new ScreenRefusal('timeout', 'Lost first reply', { retryable: true, detail: { reason: 'lost_reply' } })
      if (op === 'lease_clear') return { focus_restored: restored }
      return reply
    }
    const roi = { x: 120, y: 50, width: 400, height: 200 }
    const check = (detail: Record<string, unknown>) => {
      assert.deepEqual([detail.reason, detail.partialDelivery, detail.tookFocus, detail.focusRestored],
        ['lost_reply', press || undefined, restored === undefined ? null : true, restored ?? null])
      assert.deepEqual((detail.view as { requestedRoi: unknown }).requestedRoi, roi)
    }
    await assert.rejects(session.vla(alice, { window: MAIL, foreground: true, instruction: 'Drag', roi }), (error: ScreenRefusal) => {
      assert.deepEqual([error.code, error.retryable], ['timeout', !press])
      check(error.detail!)
      return true
    })
    const drag = { window: MAIL, verb: 'drag', from: { point: { x: 200, y: 100 } }, to: { point: { x: 300, y: 200 } }, hint: 'Drag', roi } as const
    const routed = await session.intent(alice, { ...drag, strategy: 'vla' })
    assert.deepEqual([routed.error?.code, routed.error?.retryable], ['timeout', !press])
    check(routed.error!.detail!)
    if (!press) {
      const fallback = await session.intent(alice, drag)
      assert.equal(fallback.backendUsed, 'foreground')
      check(fallback.attempts[0].detail!)
    }
    assert.equal(session.leases.get('foreground'), undefined)
    await session.close()
  }
})

test('a stalled model keeps its own handback when a second foreground attempt takes over', async () => {
  const { connect } = pointerModel({ rows: () => [[0.5, 0.5, 0, 0, 0]] })
  let now = 0
  const vla = new VlaBackend({ endpoints: ['ws://test/ws'], connect, now: () => now,
    sleep: async ms => { now += ms; await new Promise<void>(resolve => setImmediate(resolve)) } })
  const { session, desktop } = sessionFor({ vla })
  desktop.hello.capabilities = { pointer_step: true, foreground_restore: true }
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    const reply = await request(op, fields)
    return op === 'lease_clear' ? { focus_restored: desktop.of(op).length === 2 } : reply
  }
  const result = await session.intent(alice, { window: MAIL, verb: 'drag', hint: 'Drag card',
    from: { point: { x: 100, y: 100 } }, to: { point: { x: 200, y: 100 } }, timeoutMs: 50, noProgress: { windowMs: 4, minCalls: 2 } })
  const run = result.attempts[0].vla![0]
  assert.deepEqual([run.outcome, run.tookFocus, run.focusRestored], ['no_progress', true, false])
  assert.deepEqual([result.backendUsed, result.detail?.focusRestored], ['foreground', true])
  await session.close()
})

test('interrupted live drags stop automatic routing, release first and report real focus handback', async () => {
  const roi = { x: 120, y: 50, width: 400, height: 200 }
  const { connect } = pointerModel({ rows: () => [[0.25, 0.75, 1, 0, 0], [0.75, 0.25, 1, 0, 0], [0.75, 0.25, 0, 0, 0]] })
  for (const interruption of ['timeout', 'release', 'firstMove']) {
    const thrown = interruption !== 'timeout'
    const firstMove = interruption === 'firstMove'
    let now = 0
    const vla = new VlaBackend({ endpoints: ['ws://test/ws'], connect, now: () => now,
      sleep: async ms => { now += ms; await new Promise<void>(resolve => setImmediate(resolve)) } })
    const { desktop, session } = sessionFor({ vla })
    desktop.hello.capabilities = { pointer_step: true, foreground_restore: true }
    const request = desktop.request.bind(desktop)
    desktop.request = async (op, fields) => {
      const reply = await request(op, fields)
      if (op === 'pointer_step') {
        if ((firstMove && fields?.x === 420) || (interruption === 'release' && !fields?.left)) {
          throw new ScreenRefusal('timeout', 'Lost pointer reply', { retryable: true })
        }
        return { took_focus: true }
      }
      if (op === 'lease_clear') return { focus_restored: !thrown }
      return reply
    }
    const opts = { window: MAIL, roi, trace: true, timeoutMs: thrown ? 100 : 3 }
    const result = await session.intent(alice, { ...opts, verb: 'drag', from: { point: { x: 220, y: 200 } }, to: { point: { x: 420, y: 100 } }, hint: 'Drag card' })
    assert.deepEqual([result.ok, result.triedBackends, result.error?.code, result.error?.retryable], [false, ['vla+foreground'], 'timeout', false])
    const detail = result.error!.detail!
    assert.deepEqual([detail.partialDelivery, detail.dragStart, detail.dragEnd, detail.displacement],
      [true, { x: 220, y: 200 }, firstMove ? { x: 220, y: 200 } : { x: 420, y: 100 }, firstMove ? { dx: 0, dy: 0 } : { dx: 200, dy: -100 }])
    assert.equal(detail.focusRestored, !thrown)
    if (!thrown) {
      const run = detail.vla![0]
      assert.deepEqual([run.focusRestored, run.telemetry.observationsSent, run.trace?.length], [true, 3, 3])
    }
    assert.deepEqual(desktop.of('stream_start').map(o => o.roi), [roi])
    assert.deepEqual(desktop.acts(), [])
    const ops = desktop.calls.map(c => c.op)
    assert.ok(ops.indexOf('pointer_release') > ops.lastIndexOf('pointer_step'))
    assert.ok(ops.lastIndexOf('pointer_release') < ops.indexOf('stream_stop'))
    assert.ok(ops.indexOf('stream_stop') < ops.indexOf('lease_clear'))
    assert.equal(session.leases.get('foreground'), undefined)
    const direct = session.vla(alice, { ...opts, foreground: true, instruction: 'Drag card' })
    if (thrown) await assert.rejects(direct, (e: ScreenRefusal) => e.detail?.partialDelivery === true && e.detail.focusRestored === false)
    else {
      const [run] = await direct
      assert.deepEqual([run.partialDelivery, run.focusRestored, run.trace?.length], [true, true, 3])
    }
    await session.close()
  }
})

test('a pinned model returns no_progress with telemetry when both custom thresholds are met', async () => {
  const { connect } = pointerModel({ rows: () => [[0.5, 0.5, 0, 0, 0]] })
  let now = 0
  const vla = new VlaBackend({ endpoints: ['ws://test/ws'], connect, now: () => now,
    sleep: async ms => { now += ms; await new Promise<void>(resolve => setImmediate(resolve)) } })
  const { router } = setup({ vla })
  const result = await router.click(MAIL, 'Save', { strategy: 'vla', timeoutMs: 50, noProgress: { windowMs: 4, minCalls: 2 } })
  assert.equal(result.error?.detail?.reason, 'no_progress')
  const run = result.error!.detail!.vla![0]
  assert.ok(run.telemetry.observationsSent >= 4)
  assert.equal(run.trace, undefined)
})

test('boolean AX expectations understand binary AX strings without coercing literal strings or mixed states', async () => {
  const { session, desktop } = sessionFor()
  for (const [value, expected, verified] of [['1', true, true], ['0', false, true], ['true', true, true], ['false', false, true],
    ['0', true, false], ['2', false, false], ['1', 'true', false]] as const) {
    desktop.tree = 'e8 AXCheckBox "Mode" value="' + value + '"'
    const act = await session.act(alice, { window: MAIL, act: 'keys', keys: ['tab'],
      expect: { ax: { exactName: 'Mode', value: expected }, waitMs: 0 } })
    assert.equal(act.verification?.checks.value, verified ? 'verified' : 'failed')
  }
  await session.close()
})

test('background open watches the authorized bundle even without windows and reports only its own activation', async () => {
  const agent = { id: 'test', name: 'Test' }
  const bundle = 'com.example.timer'
  const { session, desktop } = sessionFor({ launcher: {
    bundleOf: async () => bundle,
    isRunning: async () => true,
    launch: async (_, { activate }) => {
      if (activate) return
      const [watch] = desktop.of('watch_launch')
      assert.equal(watch?.bundle, bundle)
      desktop.emit({ event: 'took_focus', launch: watch!.launch, restored: true })
      desktop.emit({ event: 'took_focus', launch: 'unrelated', restored: false })
    },
  } })
  desktop.hello.capabilities = { watch_launch: true }
  const opened = await session.open(agent, { app: 'Timer', timeoutMs: 0 })
  assert.deepEqual([opened.running, opened.windows, opened.unexpectedActivation, opened.tookFocus, opened.focusRestored], [true, [], true, true, true])
  await session.open(agent, { app: 'Timer', timeoutMs: 0, activate: true })
  assert.equal(desktop.of('watch_launch').length, 1)
})

test('a failed launch cancels its focus watch', async () => {
  const { session, desktop } = sessionFor({ launcher: {
    bundleOf: async () => 'com.example.timer',
    launch: async () => { throw new Error('launch failed') },
  } })
  desktop.hello.capabilities = { watch_launch: true }
  await assert.rejects(session.open({ id: 'test', name: 'Test' }, { app: 'Timer' }), /launch failed/)
  const [watch, cancel] = desktop.of('watch_launch')
  assert.ok(watch?.launch)
  assert.deepEqual([cancel?.launch, cancel?.cancel], [watch.launch, true])
})

test('a background act reports an already-front target without claiming a new steal', async () => {
  const { session, desktop } = sessionFor()
  desktop.onAct = () => ({ method_used: 'ax', took_focus: false, target_already_front: true })
  const reply = await session.act({ id: 'test', name: 'Test' }, { window: MAIL, act: 'press', target: { ref: 'e3' } })
  assert.deepEqual([reply.targetAlreadyFront, reply.tookFocus, reply.focusRestored], [true, false, undefined])
})

test('a key a request does not take is refused by name, with the one plainly meant and the ones it takes', () => {
  const ax = ['window', 'query', 'role', 'exactName', 'exact_name', 'wait_ms', 'max_bytes', 'ref', 'fresh', 'waitMs', 'maxBytes']
  // The same letters whatever the case and separators. The documented spelling wins over its snake_case alias.
  for (const [key, meant] of [['exactname', 'exactName'], ['Exact-Name', 'exactName'], ['WAIT_MS', 'waitMs'], ['max bytes', 'maxBytes'], ['Window', 'window']]) assert.equal(nearestKey(key!, ax), meant, key)
  assert.equal(nearestKey('on_screen_only', ['app', 'onScreenOnly']), 'onScreenOnly')
  assert.equal(nearestKey('exactName', ['exact_name']), 'exact_name', 'an alias is still better than nothing')
  // One letter added, dropped, changed or swapped with its neighbour, or two for six letters and more.
  for (const [key, meant] of [['apps', 'app'], ['windows', 'window'], ['wnidwo', 'window'], ['quer', 'query'], ['qeury', 'query'], ['rol', 'role'], ['refresh', 'fresh'], ['waitM', 'waitMs'], ['exactNam', 'exactName']]) assert.equal(nearestKey(key!, [...ax, 'app']), meant, key)
  assert.equal(nearestKey('timeout', ['app', 'timeoutMs']), 'timeoutMs')
  // Too short or too far to guess: a wrong suggestion would send the caller somewhere else.
  for (const key of ['x', 'to', 'id', 'name', 'left', 'wait', 'selector', 'colour']) assert.equal(nearestKey(key, [...ax, 'text', 'dx', 'dy']), undefined, key)

  const refused = (run: () => void): ScreenRefusal => { try { run() } catch (error) { assert.ok(error instanceof ScreenRefusal); return error } throw new Error('not refused') }
  assert.doesNotThrow(() => refuseUnknownKeys('lookup', { app: 'Timetable' }, ['app', 'onScreenOnly']))
  assert.doesNotThrow(() => refuseUnknownKeys('lookup', {}, []))
  const typo = refused(() => refuseUnknownKeys('lookup', { apps: 'Timetable', onScreenOnly: true }, ['app', 'onScreenOnly']))
  assert.deepEqual(typo.toJSON(), {
    code: 'bad_request', message: 'lookup does not take apps (did you mean app?). It takes app, onScreenOnly',
    detail: { unknown: ['apps'], suggestions: { apps: 'app' } },
  })
  // What spelling cannot tell is given: a ref beside target is the target. Several keys are all named.
  const several = refused(() => refuseUnknownKeys('press', { ref: 'e5', methd: 'ax', colour: null }, ['target', 'method'], { ref: 'target' }))
  assert.equal(several.message, 'press does not take ref (did you mean target?), methd (did you mean method?), colour. It takes target, method')
  assert.deepEqual(several.detail, { unknown: ['ref', 'methd', 'colour'], suggestions: { ref: 'target', methd: 'method' } })
  // A suggestion can be kept to some of the keys: the ones that would make sense beside what is already there.
  assert.equal(refused(() => refuseUnknownKeys('aim', { ref: 'e5', rol: 'button' }, ['ref', 'role'], {}, ['ref'])).message, 'aim does not take rol. It takes ref, role')
  // The caller's keys are echoed, and there can be thousands of any length: eight are named, each cut short.
  const many = refused(() => refuseUnknownKeys('lookup', Object.fromEntries([['apps', 1], ['q'.repeat(5000), 2], ...Array.from({ length: 4998 }, (_, i) => [`stray${i}`, i])]), ['app']))
  assert.equal(many.message, `lookup does not take apps (did you mean app?), ${'q'.repeat(40)}..., stray0, stray1, stray2, stray3, stray4, stray5 and 4992 more. It takes app`)
  assert.deepEqual(many.detail, { unknown: ['apps', `${'q'.repeat(40)}...`, 'stray0', 'stray1', 'stray2', 'stray3', 'stray4', 'stray5'], more: 4992, suggestions: { apps: 'app' } })
  assert.equal(nearestKey('app' + 'x'.repeat(100000), ['app']), undefined)
  // A key that is also a name every object has is still only a key.
  const inherited = refused(() => refuseUnknownKeys('lookup', JSON.parse('{"constructor":1,"__proto__":2,"toString":3}'), ['app'], {}))
  assert.deepEqual([inherited.detail!.unknown, inherited.detail!.suggestions], [['constructor', '__proto__', 'toString'], {}])
})
