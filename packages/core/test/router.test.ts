import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { CapabilityRegistry, CdpBackend, VlaBackend } from '../src/capabilities/index.ts'
import type { CdpLocated, CdpQuery, HelperEvent, HelperPort, HelperReply, HelperState } from '../src/capabilities/index.ts'
import { pointerModel } from './pointer-model.ts'
import { Leases } from '../src/leases.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import type { PolicyConfig } from '../src/policy/index.ts'
import { AUTO_ROUTES, DesktopSession, IntentRouter, describeIntent, describeTarget } from '../src/router/index.ts'
import type { SessionOptions } from '../src/router/index.ts'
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
  tree: string | ((window: number, fields: Record<string, any>) => string) = TREE
  /** How many elements a read says it left outside the visible part of the window. */
  outside = 0
  menubar: string[] | (() => string) = ['m1 AXMenuBarItem "File"', 'm1 AXMenuBarItem "File"\n  m5 AXMenuItem "Export"', 'm1 AXMenuBarItem "File"\n  m5 AXMenuItem "Export"\n    m8 AXMenuItem "PNG"']
  private menuReads = 0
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
        const text = f.menubar ? (typeof this.menubar === 'function' ? this.menubar() : this.menubar[Math.min(this.menuReads++, this.menubar.length - 1)]!) : typeof this.tree === 'function' ? this.tree(f.window, f) : this.tree
        // Like the helper: a query keeps the lines that contain it.
        const lines = f.query ? text.split('\n').filter(l => l.toLowerCase().includes(String(f.query).toLowerCase())) : text.split('\n')
        // What a read of the visible part left outside it, as the helper counts it.
        const outside = this.outside && !f.offscreen && !f.menubar ? { offscreen: this.outside } : {}
        // And an exact name keeps the elements whose whole label it is, and names the one that is alone.
        if (f.exact_name) {
          const role = (r: unknown) => String(r).replace(/^AX/, '').toLowerCase()
          const named = text.split('\n').map(l => l.trim()).filter(l => l.split('"')[1] === f.exact_name && (!f.role || role(l.split(' ')[1]) === role(f.role)))
          return { text: named.join('\n'), refs: named.length, truncated: false, cached: false, window: f.window, generation: 1, ...(named.length === 1 ? { unique_ref: named[0]!.split(' ')[0] } : {}), ...outside }
        }
        return { text: lines.join('\n'), refs: lines.length, truncated: false, window: f.window, generation: 1, ...outside }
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

// A ferry timetable: two tabs and the window each have a button that closes something, and every sailing has a Book button.
const TIMETABLE = [
  'e1 AXWindow "Timetable"',
  '  e10 AXButton "Close" press @328,6 16×16',
  '  e11 AXButton "Close" press @566,6 16×16',
  '  e12 AXButton "close" press @12,13 14×14',
  '  e20 AXButton "Close all tabs" press @700,6 90×16',
  '  e30 AXRow "Harbour line"',
  '    e31 AXStaticText "Harbour line"',
  '  e40 AXTextField "From" value="" @20,60 200×24',
  '  e41 AXTextField "To" value="" @240,60 200×24',
  '  e50 AXButton "Search" press @460,60 70×24',
  '  e51 AXButton "Search again" press @540,60 110×24',
].join('\n')
const CLOSERS = ['e10 AXButton "Close" press @328,6 16×16', 'e11 AXButton "Close" press @566,6 16×16', 'e12 AXButton "close" press @12,13 14×14']

test('a name that fits several elements of one kind stops the intent with their lines, and no route guesses', async () => {
  const { model, vla } = pointerModel()
  const page = fakePage()
  const { desktop, router } = setup({ vla, page: page.cdp })
  desktop.tree = TIMETABLE
  const several = await router.click(MAIL, 'Close')
  assert.deepEqual([several.ok, several.error?.code, several.triedBackends, several.backendUsed], [false, 'not_found', ['ax'], undefined])
  assert.equal(several.error?.message, '3 AXButton elements match "Close". Aim at one by its ref.')
  assert.deepEqual(several.error?.detail, { matches: 3, candidates: CLOSERS })
  assert.equal(desktop.of('act').length, 0, 'the first of the three is not pressed')
  assert.deepEqual([model.instructions, page.log], [[], []], 'and neither the page nor the pointer model is asked to pick one')
  // Every route that reads the tree answers the same way, whichever is pinned.
  for (const strategy of ['ax', 'event', 'foreground'] as const) {
    const pinned = await router.click(MAIL, { name: 'Close', role: 'AXButton' }, { strategy })
    assert.deepEqual([pinned.error?.code, pinned.triedBackends.length, pinned.error?.detail?.matches], ['not_found', 1, 3], strategy)
  }
  assert.equal(desktop.of('act').length, 0)
  // A candidate's ref can be used at once.
  const [second] = (several.error!.detail!.candidates as string[])[1]!.split(' ')
  assert.equal((await router.click(MAIL, { ref: second })).ok, true)
  assert.deepEqual(desktop.of('act'), [{ act: 'press', window: MAIL, target: { ref: 'e11' }, method: 'ax' }])

  // What a name meant before, it still means when one element is best.
  desktop.calls = []
  const pressed = async (target: Parameters<typeof router.click>[1]) => { const r = await router.click(MAIL, target); return [r.ok, desktop.of('act').at(-1)?.target.ref] }
  assert.deepEqual(await pressed('Search'), [true, 'e50'], 'an exact label wins over one that holds the words, and is not called ambiguous')
  assert.deepEqual(await pressed('again'), [true, 'e51'], 'words that only one label holds')
  assert.deepEqual(await pressed('Harbour line'), [true, 'e30'], 'a row and the text in it are one thing: the row, as before')
  assert.deepEqual(await pressed({ role: 'AXWindow' }), [true, 'e1'], 'a role that one element has')

  // The same for a field, for both ends of a drag and for what a scroll is aimed at.
  desktop.calls = []
  const fields = await router.setField(MAIL, { role: 'AXTextField' }, 'Quay 4')
  assert.deepEqual([fields.ok, fields.error?.code, fields.triedBackends], [false, 'not_found', ['ax']])
  assert.equal(fields.error?.message, '2 elements have role AXTextField. Aim at one by its ref, or add a name.')
  assert.deepEqual(fields.error?.detail, { matches: 2, candidates: ['e40 AXTextField "From" value="" @20,60 200×24', 'e41 AXTextField "To" value="" @240,60 200×24'] })
  const drag = await router.drag(MAIL, 'Harbour line', 'Close', { strategy: 'foreground' })
  assert.deepEqual([drag.error?.code, drag.error?.detail?.matches], ['not_found', 3])
  const scroll = await router.scrollUntil(MAIL, 'Close', 'Sailing 40', { strategy: 'event' })
  assert.deepEqual([scroll.error?.code, scroll.error?.detail?.matches], ['not_found', 3])
  assert.equal(desktop.of('act').length, 0)
  assert.equal((await router.setField(MAIL, { role: 'AXTextField', name: 'To' }, 'Quay 4')).ok, true)
  assert.deepEqual(desktop.of('act').map(f => [f.act, f.target.ref]), [['set_value', 'e41']])

  // More than eight: eight lines, and how many there are.
  desktop.tree = Array.from({ length: 12 }, (_, i) => `e${60 + i} AXButton "Book" press @700,${90 + i * 30} 60×22`).join('\n')
  const many = await router.click(MAIL, 'Book')
  assert.deepEqual([many.error?.detail?.matches, (many.error?.detail?.candidates as string[]).length, (many.error?.detail?.candidates as string[])[7]], [12, 8, 'e67 AXButton "Book" press @700,300 60×22'])
})

test('an intent target takes exactName as a named act does: the whole label of one element, in a fresh read', async () => {
  const { model, vla } = pointerModel()
  const page = fakePage()
  const { desktop, router } = setup({ vla, page: page.cdp })
  desktop.tree = TIMETABLE
  // The window's own button, which a name could not tell from the two on the tabs.
  const one = await router.click(MAIL, { exactName: 'close', role: 'AXButton' })
  assert.deepEqual([one.ok, one.backendUsed, one.detail?.ref], [true, 'ax', 'e12'])
  assert.deepEqual(desktop.of('ax_tree').map(f => [f.exact_name, f.role, f.fresh, f.query]), [['close', 'AXButton', true, undefined]])
  assert.deepEqual(desktop.of('act'), [{ act: 'press', window: MAIL, target: { ref: 'e12' }, method: 'ax' }])
  // The words alone are not enough: "Close all tabs" holds them, and is not named them.
  const two = await router.click(MAIL, { exactName: 'Close' })
  assert.deepEqual([two.ok, two.error?.code, two.triedBackends], [false, 'not_found', ['ax']])
  assert.equal(two.error?.message, '2 elements are named "Close". Aim at one by its ref, or narrow by role.')
  assert.deepEqual(two.error?.detail, { matches: 2, truncated: false, candidates: CLOSERS.slice(0, 2) })
  const none = await router.click(MAIL, { exactName: 'Clos', role: 'button' })
  assert.deepEqual([none.ok, none.error?.code, none.triedBackends], [false, 'not_found', ['ax']], 'no other route reads the same tree again')
  assert.equal(none.error?.message, 'No element is named "Clos" with role button. An exact name is the whole label, in the same case. Read the window for what is there.')
  assert.deepEqual(none.error?.detail, { matches: 0, truncated: false })
  assert.equal(desktop.of('act').length, 1)

  // On every verb and every route that aims through the tree.
  desktop.calls = []
  desktop.only('event', 'foreground')
  const viaEvent = await router.click(MAIL, { exactName: 'Search' })
  assert.deepEqual([viaEvent.ok, viaEvent.backendUsed, viaEvent.triedBackends], [true, 'window_event', ['ax', 'window_event']])
  desktop.onAct = f => ({ method_used: f.method ?? 'auto' })
  assert.equal((await router.setField(MAIL, { exactName: 'To', role: 'AXTextField' }, 'Quay 4')).ok, true)
  assert.equal((await router.drag(MAIL, { exactName: 'From' }, { exactName: 'To' })).backendUsed, 'foreground')
  assert.equal((await router.scrollUntil(MAIL, { exactName: 'Harbour line', role: 'AXRow' }, 'Sailing 40', { strategy: 'event', maxSteps: 1 })).error?.detail?.reason, 'max_steps')
  assert.deepEqual(desktop.of('act').map(f => [f.act, f.method, f.target.ref, f.path?.[0]?.ref]), [
    ['press', 'ax', 'e50', undefined], ['click', 'event', 'e50', undefined], ['set_value', 'ax', 'e41', undefined], ['drag', 'foreground', 'e40', 'e41'], ['scroll', 'event', 'e30', undefined],
  ])
  assert.ok(desktop.of('ax_tree').filter(f => f.exact_name).every(f => f.fresh === true))

  // An exact name is the whole aim. Beside another one, which of the two a route took would depend on the route.
  desktop.calls = []
  for (const target of [{ exactName: 'close', name: 'close' }, { exactName: 'close', ref: 'e12' }, { exactName: 'close', point: { x: 1, y: 2 } }, { exactName: 'close', description: 'the red dot' }, { exactName: ' ' }, { exactName: 7 }, { exactName: 'close', role: ' ' }, { exactName: 'close', role: 7 }] as never[]) {
    const bad = await router.click(MAIL, target)
    assert.deepEqual([bad.error?.code, bad.error?.message, bad.triedBackends], ['bad_request', 'target: exactName goes with role and nothing else. It is the whole label of one element in the accessibility tree', []], JSON.stringify(target))
  }
  assert.equal((await router.drag(MAIL, 'Harbour line', { exactName: 'To', text: 'To' } as never)).error?.message, 'to: exactName goes with role and nothing else. It is the whole label of one element in the accessibility tree')
  assert.equal(desktop.calls.length, 0)
  assert.deepEqual([model.instructions, page.log], [[], []], 'a page and a pointer model are never asked for an exact name')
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

test('menu walks the menu bar by accessibility, hands page menus to the model, and brings the app forward last', async () => {
  const a = setup()
  const viaAx = await a.router.menu(MAIL, ['File', 'Export', 'PNG'])
  assert.deepEqual([viaAx.ok, viaAx.backendUsed, viaAx.triedBackends], [true, 'ax', ['ax']])
  assert.deepEqual(a.desktop.of('act').map(x => [x.act, x.target.ref, x.method]), [['press', 'm1', 'ax'], ['press', 'm5', 'ax'], ['press', 'm8', 'ax']])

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
  assert.deepEqual(b.desktop.of('act').map(x => [x.act, x.method, x.target?.ref ?? null]), [['press', 'ax', 'm1'], ['focus', 'foreground', null], ['press', 'ax', 'm1'], ['press', 'ax', 'm5'], ['press', 'ax', 'm8']])

  // A page's own nested menu: one instruction per level over one connection.
  const page = fakePage()
  const c = setup({ vla: healthy.vla, page: page.cdp })
  c.desktop.menubar = ['m1 AXMenuBarItem "Chrome"']
  const viaModel = await c.router.menu(MAIL, ['File', 'Export', 'PNG'])
  assert.deepEqual([viaModel.ok, viaModel.backendUsed, viaModel.triedBackends], [true, 'vla', ['ax', 'vla']])
  assert.deepEqual(healthy.model.instructions, ['Click "File" in the menu bar', 'Click "Export" in the menu', 'Click "PNG" in the menu'])
  assert.equal(healthy.model.connections, 2, 'one health probe, then one connection for the whole path')
  assert.equal(viaModel.attempts[0]!.code, 'stale_ref')

  // With the model offline the same intent goes on to the foreground and reports the missing item.
  const d = setup({ vla: pointerModel({ down: true }).vla, page: fakePage().cdp })
  d.desktop.menubar = ['m1 AXMenuBarItem "Chrome"']
  const missing = await d.router.menu(MAIL, ['File', 'Export'])
  assert.deepEqual([missing.ok, missing.triedBackends, missing.error?.code], [false, ['ax', 'foreground'], 'not_found'])
  assert.deepEqual(missing.skipped.map(s => s.backend), ['vla'])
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
      'press:ax:m1', ...(flagged ? [] : ['press:ax:m5']),
      `focus:foreground:${MAIL}`, 'press:ax:m1', 'press:ax:m5', `focus:foreground:${NOTES}`,
    ], 'forward, the same accessibility walk, then the app that was in front gets its place back')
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
  assert.deepEqual([refused.ok, refused.error?.code, refused.error?.detail?.reason], [false, 'needs_foreground', 'disabled'])
  assert.deepEqual(pinned.acts(), ['press:ax:m1'], 'nothing came forward')

  // While the person is working the foreground is not ours to take: no focus is sent at all.
  const busy = scene(true)
  const waiting = sessionFor({ userActive: () => true })
  waiting.desktop.windows = busy.desktop.windows
  waiting.desktop.menubar = busy.desktop.menubar
  waiting.desktop.onAct = busy.desktop.onAct
  const denied = await waiting.session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Duplicate'] })
  assert.deepEqual([denied.ok, denied.error?.code], [false, 'user_active'])
  assert.ok(waiting.desktop.of('act').every(a => a.act !== 'focus'))

  // An item that stays disabled in front as well (nothing is selected): the failure is reported, and focus still goes back.
  const stuck = scene(true, false)
  const still = await stuck.session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Duplicate'] })
  assert.deepEqual([still.ok, still.error?.code, still.triedBackends], [false, 'needs_foreground', ['ax', 'foreground']])
  assert.deepEqual(stuck.acts().slice(-2), ['press:ax:m1', `focus:foreground:${NOTES}`])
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

test('a named target that is not in view is looked for past it and scrolled into view before the act, and the result says so', async () => {
  const below = '  e9 AXButton "Send order" press offscreen @20,860 120×24'
  const far = () => {
    const rig = setup()
    rig.desktop.tree = (_window, f) => f.offscreen ? `${TREE}\n${below}\n  e10 AXTextField "Berth" value="" offscreen @20,900 300×24` : TREE
    rig.desktop.outside = 5
    rig.desktop.hello = { ...rig.desktop.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
    rig.desktop.onAct = f => ({ method_used: f.method, ...(f.name === 'scroll_to' ? { visible: true } : {}) })
    return rig
  }
  // By accessibility: one more read, a scroll, then the press.
  const a = far()
  const pressed = await a.router.click(MAIL, { name: 'Send order', role: 'button' })
  assert.deepEqual([pressed.ok, pressed.backendUsed, pressed.detail?.ref, pressed.detail?.offscreen, pressed.detail?.scrolledIntoView], [true, 'ax', 'e9', true, true])
  assert.deepEqual(a.desktop.of('ax_tree').map(t => t.offscreen ?? false), [false, true])
  assert.deepEqual(a.desktop.of('act').map(x => [x.act, x.name, x.target.ref, x.method]), [['action', 'scroll_to', 'e9', 'ax'], ['press', undefined, 'e9', 'ax']])

  // What is in view is found by the first read and gets no scroll and no word about it, as before.
  const b = far()
  const near = await b.router.click(MAIL, { name: 'Save', role: 'button' })
  assert.deepEqual([near.ok, near.detail?.ref, 'offscreen' in near.detail!, 'scrolledIntoView' in near.detail!], [true, 'e3', false, false])
  assert.equal(b.desktop.of('ax_tree').length, 1)
  assert.deepEqual(b.desktop.acts(), ['press:ax'])

  // An element that cannot scroll itself into view is pressed where it is, and the result says it stayed there.
  const c = far()
  c.desktop.onAct = f => {
    if (f.name === 'scroll_to') throw new ScreenRefusal('unavailable', 'button cannot scroll itself into view (no AXScrollToVisible); scroll its container instead', { retryable: false, detail: { helper: true, helperCode: 'failed', reason: 'unsupported_action' } })
    return { method_used: f.method }
  }
  const stayed = await c.router.click(MAIL, { name: 'Send order' })
  assert.deepEqual([stayed.ok, stayed.backendUsed, stayed.detail?.offscreen, stayed.detail?.scrolledIntoView], [true, 'ax', true, false])
  assert.deepEqual(c.desktop.acts(), ['action:ax', 'press:ax'])

  // A pointer route aims at the same ref once it is in view.
  const d = far()
  const event = await d.router.click(MAIL, { name: 'Send order' }, { strategy: 'event' })
  assert.deepEqual([event.ok, event.backendUsed, event.detail?.offscreen, event.detail?.scrolledIntoView], [true, 'window_event', true, true])
  assert.deepEqual(d.desktop.of('act').map(x => [x.act, x.target.ref, x.method]), [['action', 'e9', 'ax'], ['click', 'e9', 'event']])

  // A field is set the same way.
  const e = far()
  const set = await e.router.setField(MAIL, { name: 'Berth' }, '12')
  assert.deepEqual([set.ok, set.backendUsed, set.detail?.ref, set.detail?.offscreen, set.detail?.scrolledIntoView], [true, 'ax', 'e10', true, true])
  assert.deepEqual(e.desktop.of('act').map(x => [x.act, x.target.ref]), [['action', 'e10'], ['set_value', 'e10']])

  // Under a target policy every helper act is approved on its own, so no scroll is slipped in ahead of the one asked for.
  const g = far()
  const guarded = await g.router.run({ verb: 'click', window: MAIL, target: { name: 'Send order' } }, { guarded: true })
  assert.deepEqual([guarded.ok, guarded.detail?.offscreen, guarded.detail?.scrolledIntoView], [true, true, false])
  assert.deepEqual(g.desktop.acts(), ['press:ax'])

  // A scroll that fails for a reason of its own ends the route with that reason, and nothing is pressed.
  const k = far()
  k.desktop.onAct = f => { if (f.name === 'scroll_to') throw new ScreenRefusal('not_leased', 'window 11 is not held'); return { method_used: f.method } }
  const refused = await k.router.click(MAIL, { name: 'Send order' }, { strategy: 'ax' })
  assert.deepEqual([refused.ok, refused.error?.code], [false, 'not_leased'])
  assert.deepEqual(k.desktop.acts(), ['action:ax'])

  // Nothing by that name anywhere: not found, after the one extra read.
  const h = far()
  const missing = await h.router.click(MAIL, { name: 'Refund' }, { strategy: 'ax' })
  assert.deepEqual([missing.ok, missing.error?.code], [false, 'not_found'])
  assert.deepEqual(h.desktop.of('ax_tree').map(t => t.offscreen ?? false), [false, true])
  assert.equal(h.desktop.of('act').length, 0)
  // And when the read left nothing outside the window, it is the only read.
  h.desktop.outside = 0
  h.desktop.calls = []
  assert.equal((await h.router.click(MAIL, { name: 'Refund' }, { strategy: 'ax' })).error?.code, 'not_found')
  assert.equal(h.desktop.of('ax_tree').length, 1)
})

test('out of view a name stands for one element or none, as in view: several alike are listed and none is acted on', async () => {
  const far = (...lines: string[]) => {
    const rig = setup()
    rig.desktop.tree = (_window, f) => f.offscreen ? [TREE, ...lines].join('\n') : TREE
    rig.desktop.outside = 5
    rig.desktop.hello = { ...rig.desktop.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
    rig.desktop.onAct = f => ({ method_used: f.method, ...(f.name === 'scroll_to' ? { visible: true } : {}) })
    return rig
  }
  const twins = ['  e9 AXButton "Send order" press offscreen @20,860 120×24', '  e19 AXButton "Send order" press offscreen @20,1460 120×24']
  const candidates = twins.map(line => line.trim())

  // By name. The first of the two would be a guess, below the fold as above it.
  const a = far(...twins)
  const several = await a.router.click(MAIL, 'Send order')
  assert.deepEqual([several.ok, several.error?.code, several.triedBackends, several.backendUsed], [false, 'not_found', ['ax'], undefined])
  assert.equal(several.error?.message, '2 AXButton elements match "Send order". Aim at one by its ref.')
  assert.deepEqual(several.error?.detail, { matches: 2, candidates, offscreen: true }, 'the lines say where they are, and so does the detail')
  assert.deepEqual(a.desktop.of('ax_tree').map(t => t.offscreen ?? false), [false, true])
  assert.equal(a.desktop.of('act').length, 0, 'nothing is scrolled and nothing is pressed')
  // Every route that reads the tree answers the same way.
  for (const strategy of ['ax', 'event', 'foreground'] as const) {
    const pinned = await a.router.click(MAIL, { name: 'Send order', role: 'button' }, { strategy })
    assert.deepEqual([pinned.error?.code, pinned.triedBackends.length, pinned.error?.detail?.matches, pinned.error?.detail?.offscreen], ['not_found', 1, 2, true], strategy)
  }
  assert.equal(a.desktop.of('act').length, 0)
  // A candidate's ref is the way on.
  assert.equal((await a.router.click(MAIL, { ref: candidates[1]!.split(' ')[0]! })).ok, true)
  assert.deepEqual(a.desktop.of('act'), [{ act: 'press', window: MAIL, target: { ref: 'e19' }, method: 'ax' }])

  // By exact name. One element out of view is the target and is brought into view, as on a named act.
  const b = far(twins[0]!)
  const one = await b.router.click(MAIL, { exactName: 'Send order', role: 'AXButton' })
  assert.deepEqual([one.ok, one.backendUsed, one.detail?.ref, one.detail?.offscreen, one.detail?.scrolledIntoView], [true, 'ax', 'e9', true, true])
  assert.deepEqual(b.desktop.of('ax_tree').map(t => [t.exact_name, t.role, t.fresh, t.offscreen ?? false]), [['Send order', 'AXButton', true, false], ['Send order', 'AXButton', true, true]])
  assert.deepEqual(b.desktop.of('act').map(x => [x.act, x.name, x.target.ref]), [['action', 'scroll_to', 'e9'], ['press', undefined, 'e9']])
  // Two of that name are not one element.
  const c = far(...twins)
  const two = await c.router.click(MAIL, { exactName: 'Send order' })
  assert.deepEqual([two.ok, two.error?.code, two.triedBackends], [false, 'not_found', ['ax']])
  assert.equal(two.error?.message, '2 elements are named "Send order". Aim at one by its ref, or narrow by role.')
  assert.deepEqual(two.error?.detail, { matches: 2, truncated: false, candidates, offscreen: true })
  assert.equal(c.desktop.of('act').length, 0)
  // No element of that name anywhere: the answer of a whole read, after the one look past view.
  const none = await c.router.click(MAIL, { exactName: 'Send orders' })
  assert.equal(none.error?.message, 'No element is named "Send orders". An exact name is the whole label, in the same case. Read the window for what is there.')
  assert.deepEqual(none.error?.detail, { matches: 0, truncated: false, offscreen: true })

  // A field is still taken before the text that labels it: they are not alike, so the name is one element.
  const d = far('  e30 AXStaticText "Berth" offscreen @20,900 60×24', '  e31 AXTextField "Berth" value="" offscreen @90,900 300×24')
  const set = await d.router.setField(MAIL, { name: 'Berth' }, '12')
  assert.deepEqual([set.ok, set.backendUsed, set.detail?.ref, set.detail?.offscreen, set.detail?.scrolledIntoView], [true, 'ax', 'e31', true, true])
  assert.deepEqual(d.desktop.of('act').map(x => [x.act, x.target.ref]), [['action', 'e31'], ['set_value', 'e31']])
  // Two fields of one name there are candidates, like two in view.
  const e = far('  e31 AXTextField "Berth" value="" offscreen @90,900 300×24', '  e32 AXTextField "Berth" value="" offscreen @90,940 300×24')
  const fields = await e.router.setField(MAIL, { name: 'Berth' }, '12')
  assert.deepEqual([fields.ok, fields.error?.code, fields.error?.detail?.matches, fields.error?.detail?.offscreen], [false, 'not_found', 2, true])
  assert.equal(e.desktop.of('act').length, 0)

  // What is in view is never outvoted by what is not: one Save in view is the target, whatever lies outside.
  const g = far('  e50 AXButton "Save" press offscreen @20,860 120×24', '  e51 AXButton "Save" press offscreen @20,900 120×24')
  const near = await g.router.click(MAIL, { name: 'Save', role: 'button' })
  assert.deepEqual([near.ok, near.detail?.ref, 'offscreen' in near.detail!], [true, 'e3', false])
  assert.equal(g.desktop.of('ax_tree').length, 1)
})

test('a weak match in view does not hide the element of that very name below the fold: a name is looked for past the view unless its match in view is exact', async () => {
  const far = (view: string[], below: string[], capable = true) => {
    const rig = setup()
    const top = ['e1 AXWindow "Orders"', ...view].join('\n')
    rig.desktop.tree = (_window, f) => f.offscreen ? [top, ...below].join('\n') : top
    rig.desktop.outside = capable ? 5 : 0
    rig.desktop.hello = { ...rig.desktop.hello, capabilities: { skylight_post: true, ...(capable ? { ax_offscreen: true } : {}) } }
    rig.desktop.onAct = f => ({ method_used: f.method, ...(f.name === 'scroll_to' ? { visible: true } : {}) })
    return rig
  }
  const reads = (rig: ReturnType<typeof far>) => rig.desktop.of('ax_tree').map(t => t.offscreen ?? false)
  const later = '  e3 AXButton "Send order later" press @20,60 160×24', now = '  e4 AXButton "Send order now" press @20,90 160×24'
  const exact = '  e40 AXButton "Send order" press offscreen @20,860 120×24', form = '  e41 AXButton "Send order form" press offscreen @20,900 160×24'

  // In view a button whose label only holds the words, below the fold the button of that name: the name means the second.
  const a = far([later], [exact])
  const hit = await a.router.click(MAIL, 'Send order')
  assert.deepEqual([hit.ok, hit.backendUsed, hit.detail?.ref, hit.detail?.offscreen, hit.detail?.scrolledIntoView], [true, 'ax', 'e40', true, true])
  assert.deepEqual(reads(a), [false, true])
  assert.deepEqual(a.desktop.of('act').map(x => [x.act, x.name, x.target.ref]), [['action', 'scroll_to', 'e40'], ['press', undefined, 'e40']])

  // The element of that name is in view: it is the target, and nothing is read past it, whatever is there.
  const b = far(['  e3 AXButton "Send order" press @20,60 160×24', now], [exact])
  const near = await b.router.click(MAIL, 'Send order')
  assert.deepEqual([near.ok, near.detail?.ref, 'offscreen' in near.detail!], [true, 'e3', false])
  assert.deepEqual(reads(b), [false])

  // Nothing past the view has the very name either: what was the target in view still is, whatever else holds the words there.
  const c = far([later], [form])
  const weak = await c.router.click(MAIL, 'Send order')
  assert.deepEqual([weak.ok, weak.detail?.ref, 'offscreen' in weak.detail!], [true, 'e3', false])
  assert.deepEqual(reads(c), [false, true])

  // Two in view that only hold the words were candidates. With the very name below the fold, that one is the target.
  const d = far([later, now], [exact, form])
  const settled = await d.router.click(MAIL, 'Send order')
  assert.deepEqual([settled.ok, settled.detail?.ref, settled.detail?.offscreen], [true, 'e40', true])
  // Without it they still are, as the lines in view, and what holds the words below the fold is not added to them.
  const e = far([later, now], [form])
  const open = await e.router.click(MAIL, 'Send order')
  assert.deepEqual([open.ok, open.error?.code, open.error?.message], [false, 'not_found', '2 AXButton elements match "Send order". Aim at one by its ref.'])
  assert.deepEqual(open.error?.detail, { matches: 2, candidates: [later.trim(), now.trim()] })
  assert.equal(e.desktop.of('act').length, 0)

  // Two of the very name below the fold are not one element: they are the candidates, and the weak match in view is not pressed in their place.
  const twin = '  e44 AXButton "Send order" press offscreen @20,1460 120×24'
  const f = far([later], [exact, twin])
  const two = await f.router.click(MAIL, 'Send order')
  assert.deepEqual([two.ok, two.error?.code, two.error?.message], [false, 'not_found', '2 AXButton elements match "Send order". Aim at one by its ref.'])
  assert.deepEqual(two.error?.detail, { matches: 2, candidates: [exact.trim(), twin.trim()], offscreen: true })
  assert.equal(f.desktop.of('act').length, 0)

  // The order of kinds holds across the fold as in view: a field that holds the words is taken before a text of that name.
  const g = far(['  e5 AXTextField "Berth number" value="" @90,60 300×24'], ['  e30 AXStaticText "Berth" offscreen @20,900 60×24'])
  const set = await g.router.setField(MAIL, { name: 'Berth' }, '12')
  assert.deepEqual([set.ok, set.detail?.ref, 'offscreen' in set.detail!], [true, 'e5', false])

  // A role alone names nothing more exactly than the one element in view that has it.
  const h = far(['  e5 AXTextField "Berth number" value="" @90,60 300×24'], ['  e31 AXTextField "Pier" value="" offscreen @90,900 300×24'])
  const field = await h.router.click(MAIL, { role: 'AXTextField' })
  assert.deepEqual([field.ok, field.detail?.ref], [true, 'e5'])
  assert.deepEqual(reads(h), [false])

  // A helper that does not read past the view is asked once, and the match in view is the target as it was.
  const old = far([later], [exact], false)
  const plain = await old.router.click(MAIL, 'Send order')
  assert.deepEqual([plain.ok, plain.detail?.ref], [true, 'e3'])
  assert.deepEqual(reads(old), [false])
})

test('scroll_until asks text that is in the tree but out of view to show itself, and believes only what is then in view', async () => {
  const rig = setup()
  rig.desktop.tree = (_window, f) => f.offscreen ? `${TREE}\n    e40 AXStaticText "Message 40" offscreen` : TREE
  rig.desktop.outside = 39
  rig.desktop.hello = { ...rig.desktop.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
  let visible = true
  rig.desktop.onAct = f => ({ method_used: f.method, ...(f.name === 'scroll_to' ? { visible } : {}) })
  const found = await rig.router.scrollUntil(MAIL, undefined, 'Message 40')
  assert.deepEqual([found.ok, found.backendUsed, found.detail?.found, found.detail?.steps, found.detail?.ref, found.detail?.offscreen], [true, 'ax', true, 0, 'e40', true])
  assert.deepEqual(rig.desktop.of('act').map(x => [x.act, x.name, x.target.ref]), [['action', 'scroll_to', 'e40']])

  // The scroll ran and the text is still outside the window: the step-by-step route takes over, and its own check
  // looks only at what is on screen.
  visible = false
  rig.desktop.calls = []
  const stepped = await rig.router.scrollUntil(MAIL, undefined, 'Message 40', { maxSteps: 1 })
  assert.deepEqual([stepped.ok, stepped.triedBackends, stepped.error?.detail?.reason], [false, ['ax', 'window_event'], 'max_steps'])
  assert.deepEqual(rig.desktop.of('ax_tree').filter(t => t.offscreen).length, 1, 'only the first search looked past the window')
})

test('a check after an act on a target that stayed out of view looks where the act found it', async () => {
  const below = '  e9 AXButton "Send order" press offscreen @20,860 120×24'
  const expect = { ax: { exactName: 'Send order', role: 'button', exists: true }, waitMs: 0 }
  const far = () => {
    const rig = sessionFor()
    rig.desktop.tree = (_window, f) => f.offscreen ? `${TREE}\n${below}` : TREE
    rig.desktop.outside = 5
    rig.desktop.hello = { ...rig.desktop.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
    return rig
  }
  // The button cannot scroll itself into view, so it is pressed where it is. A check that read only what is in view
  // would call a press that was delivered a failure.
  const a = far()
  a.desktop.onAct = f => {
    if (f.name === 'scroll_to') throw new ScreenRefusal('unavailable', 'button cannot scroll itself into view (no AXScrollToVisible); scroll its container instead', { retryable: false, detail: { helper: true, helperCode: 'failed', reason: 'unsupported_action' } })
    return { method_used: f.method }
  }
  const stayed = await a.session.intent(alice, { window: MAIL, verb: 'click', target: { name: 'Send order' }, strategy: 'ax', expect })
  assert.deepEqual([stayed.ok, stayed.detail?.offscreen, stayed.detail?.scrolledIntoView, stayed.verification?.outcome, stayed.verification?.matches], [true, true, false, 'verified', 1])
  assert.equal(a.desktop.of('ax_tree').at(-1)!.offscreen, true, 'the check read past the visible part')
  assert.deepEqual(a.desktop.acts(), ['action:ax', 'press:ax'])
  await a.session.close()

  // Brought into view, it is checked like anything else: in view.
  const b = far()
  let shown = false
  b.desktop.tree = (_window, f) => shown ? `${TREE}\n  e9 AXButton "Send order" press @20,300 120×24` : f.offscreen ? `${TREE}\n${below}` : TREE
  b.desktop.onAct = f => { if (f.name === 'scroll_to') { shown = true; return { method_used: f.method, visible: true } } return { method_used: f.method } }
  const moved = await b.session.intent(alice, { window: MAIL, verb: 'click', target: { name: 'Send order' }, strategy: 'ax', expect })
  assert.deepEqual([moved.ok, moved.detail?.scrolledIntoView, moved.verification?.outcome], [true, true, 'verified'])
  assert.equal('offscreen' in b.desktop.of('ax_tree').at(-1)!, false)
  await b.session.close()

  // A check that names something else is not widened by this: what is out of view is still not looked at.
  const c = far()
  c.desktop.onAct = f => ({ method_used: f.method })
  const other = await c.session.intent(alice, { window: MAIL, verb: 'click', target: { ref: 'e3' }, expect })
  assert.deepEqual([other.ok, other.verification?.outcome === 'verified', c.desktop.acts()], [false, false, ['press:ax']])
  assert.equal(c.desktop.of('ax_tree').some(t => t.offscreen), false)
  await c.session.close()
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
  assert.deepEqual(desktop.of('windows')[0]!.hidden_bundles?.includes('com.1password.*'), true, 'and the helper is told to keep it out of captures')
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
  assert.ok(denials.every(e => e.detail?.matchedRule === 'default:com.1password.*:hidden'))

  // No rule opens it: the helper would hide it all the same, so the session does not answer otherwise.
  const named = sessionFor({ config: { bundles: { 'com.1password.1password': 'drive', 'com.apple.Notes': 'look' } } })
  assert.deepEqual((await named.session.windows(alice)).map(w => w.window), [MAIL, NOTES, SETTINGS, NAMELESS])
  assert.deepEqual(named.desktop.of('windows')[0]!.visible_bundles, ['com.apple.Notes'], 'and the helper is not asked to open it')
  const refused = await named.session.intent(alice, { verb: 'click', window: VAULT, target: { point: { x: 1, y: 1 } }, strategy: 'event' })
  assert.deepEqual([refused.ok, refused.error?.code, refused.triedBackends], [false, 'hidden_app', []])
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
  // The main window joins a splash that is still up. The look that first shows it is not the answer either: it is
  // looked at again, and by then the splash has gone.
  const joined = await scripted(desktop => {
    desktop.windows.push({ ...main, front: false })
    setTimeout(() => { desktop.windows = desktop.windows.filter(w => w.window !== 70) }, 80)
  }).session.open(alice, { app: 'Audacity' })
  assert.deepEqual([joined.windows.map(w => w.window), joined.settled], [[71], true])

  // A window that stays is returned unchanged, and an app that already had one is not waited on.
  const steady = scripted(() => {})
  const kept = await steady.session.open(alice, { app: 'Audacity' })
  assert.deepEqual([kept.windows.map(w => w.window), kept.settled, kept.front], [[70], undefined, undefined])
  const lists = steady.desktop.of('windows').length
  await steady.session.open(alice, { app: 'Audacity', activate: true })
  assert.equal(steady.desktop.of('windows').length, lists + 2, 'one list before the launch and one after: no settle read')
})

test('open on a window list that never holds still answers when its settle time is used up, and says so', async () => {
  const app = { pid: 9, bundle: 'org.example.reel', app: 'Reel', frame: { x: 0, y: 0, width: 500, height: 400 }, onscreen: true }
  // `launch` puts the first window up, and `onList` runs before every window list after it.
  const scripted = (first: number, onList: (desktop: Desktop, lists: number) => void, openSettleLimitMs = 150) => {
    const made = sessionFor({ openSettleMs: 40, openSettleLimitMs, launcher: { bundleOf: async () => app.bundle, launch: async () => {
      made.desktop.windows.push({ ...app, window: first, title: 'Reel' })
      const request = made.desktop.request.bind(made.desktop)
      let lists = 0
      made.desktop.request = async (op, fields) => {
        if (op === 'windows') onList(made.desktop, ++lists)
        return request(op, fields)
      }
    } } })
    return made.session.open(alice, { app: 'Reel', timeoutMs: 4_000 })
  }
  const without = (desktop: Desktop, window: number): void => { desktop.windows = desktop.windows.filter(w => w.window !== window) }

  // A window that is a different size at every look: the looks stop, and the answer is the last one, marked.
  let looks = 0
  const moving = await scripted(71, (desktop, lists) => { looks = lists; desktop.windows.find(w => w.window === 71)!.frame = { ...app.frame, width: 500 + lists } })
  assert.deepEqual([moving.windows.map(w => w.window), moving.settling, moving.settled, moving.timedOut], [[71], true, undefined, undefined])
  assert.ok(looks > 2 && moving.waitedMs < 2_000, `${looks} looks in ${moving.waitedMs} ms, of the 4,000 it may wait for a window`)
  assert.equal(moving.windows[0]!.frame.width, 500 + looks, 'what the last look showed')

  // Windows that keep coming, one more at every look: all that are listed, and not called settled.
  const more = await scripted(71, (desktop, lists) => { desktop.windows.push({ ...app, window: 71 + lists, title: `Reel ${lists}` }) })
  assert.deepEqual([more.windows[0]!.window, more.windows.length > 2, more.settling, more.settled], [71, true, true, undefined])
  assert.ok(more.waitedMs < 2_000, `answered after ${more.waitedMs} ms`)

  // A window that is there at one look and gone at the next, again and again, uses the settle time up too.
  const blinking = await scripted(71, (desktop, lists) => {
    without(desktop, 71)
    if (lists % 2 === 0) desktop.windows.push({ ...app, window: 71, title: 'Reel' })
  })
  assert.deepEqual([blinking.windows.map(w => w.window), blinking.settling, blinking.settled, blinking.timedOut], [[71], true, undefined, undefined])
  assert.ok(blinking.waitedMs < 3_000, `answered after ${blinking.waitedMs} ms`)

  // A list that changes and then holds still inside that time is an answer like any other.
  const twice = await scripted(71, (desktop, lists) => { if (lists <= 2) desktop.windows.find(w => w.window === 71)!.frame = { ...app.frame, width: 500 + lists } }, 2_000)
  assert.deepEqual([twice.windows.map(w => w.window), twice.windows[0]!.frame.width, twice.settling, twice.settled], [[71], 502, undefined, undefined])

  // The time with no window listed is the wait for a window, not settle time: after a splash screen went, a main
  // window that comes later than the settle time is long is still looked at twice.
  const late = await scripted(70, (desktop, lists) => {
    if (lists !== 2) return
    without(desktop, 70)
    setTimeout(() => desktop.windows.push({ ...app, window: 71, title: 'Reel' }), 700)
  }, 400)
  assert.deepEqual([late.windows.map(w => w.window), late.settled, late.settling], [[71], true, undefined])
  assert.ok(late.waitedMs >= 700, `the main window came 700 ms after the splash went (${late.waitedMs})`)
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

test('a scroll that names no place is the wheel over the middle of the window, on a page as in a native window', async () => {
  const { desktop, session } = sessionFor()
  const aimed = () => desktop.of('act').at(-1)!.target
  // Notes is 600 by 400 points with its corner at 100,100. A target point is the window's own, so the corner does not count.
  await session.act(alice, { act: 'scroll', window: NOTES, dy: 3 })
  assert.deepEqual(aimed(), { point: { x: 300, y: 200 } })
  await session.act(alice, { act: 'scroll', window: NOTES, dy: 3, target: { ref: 'e7' } })
  assert.deepEqual(aimed(), { ref: 'e7' }, 'a place that is named is kept')
  await session.act(alice, { act: 'scroll', window: NOTES, dy: 3, target: { point: { x: 0, y: 0 } } })
  assert.deepEqual(aimed(), { point: { x: 0, y: 0 } }, 'and the corner is a place')
  // Only a scroll has a middle to fall back on: typing with no target still goes to whatever has the focus.
  await session.act(alice, { act: 'type', window: NOTES, text: 'Drink' })
  assert.equal('target' in desktop.of('act').at(-1)!, false)

  // A page with no window of its own is as large as its viewport.
  const { cdp } = fakePage()
  const wheels: number[][] = []
  cdp.wheel = async (x, y, dx, dy) => { wheels.push([x, y, dx, dy]) }
  const registry = new CapabilityRegistry({ surface: 'headless-cdp' })
  const page = registry.attachCdp(cdp)
  await new DesktopSession({ registry }).act(alice, { act: 'scroll', window: page, dy: 3 })
  assert.deepEqual(wheels, [[640, 400, 0, 120]])
})

test('a scroll given its point as to or path is refused and told where the point goes, not sent to the middle', async () => {
  const { desktop, session } = sessionFor()
  const says = (message: string) => (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && e.message === message
  // The middle is for a scroll that names no place. A point in another key is a place the caller named.
  await assert.rejects(session.act(alice, { act: 'scroll', window: NOTES, dy: 3, to: { point: { x: 100, y: 100 } } }), says('scroll takes its point as target, not to'))
  await assert.rejects(session.act(alice, { act: 'scroll', window: NOTES, dy: 3, path: [{ point: { x: 100, y: 100 } }] }), says('scroll takes its point as target, not path'))
  // Nor does the middle stand in for an amount: a scroll by nothing is refused in the helper's words.
  await assert.rejects(session.act(alice, { act: 'scroll', window: NOTES }), says('scroll needs dx or dy'))
  await assert.rejects(session.act(alice, { act: 'scroll', window: NOTES, dx: 0, dy: 0 }), says('scroll needs dx or dy'))
  assert.equal(desktop.of('act').length, 0, 'the helper was sent no wheel')

  // A page is held to the same. Before it had a middle to fall back on, it refused both for the missing target.
  const { cdp } = fakePage()
  const wheels: number[][] = []
  cdp.wheel = async (x, y, dx, dy) => { wheels.push([x, y, dx, dy]) }
  const registry = new CapabilityRegistry({ surface: 'headless-cdp' })
  const page = registry.attachCdp(cdp)
  const pages = new DesktopSession({ registry })
  await assert.rejects(pages.act(alice, { act: 'scroll', window: page, dy: -10, to: { point: { x: 100, y: 100 } } }), says('scroll takes its point as target, not to'))
  await assert.rejects(pages.act(alice, { act: 'scroll', window: page }), says('scroll needs dx or dy'))
  assert.deepEqual(wheels, [], 'and the page none')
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

test('a crop given in the pixels of an earlier look reaches the helper in window points, also from inside a crop', async () => {
  const { session, desktop } = sessionFor()
  // This helper crops: the image is the rectangle asked for, at 4 pixels a point.
  const request = desktop.request.bind(desktop)
  let crops = true
  desktop.request = async (op, fields) => {
    const reply = await request(op, fields)
    const rect = op === 'capture' && crops ? fields?.rect as { x: number; y: number; width: number; height: number } | undefined : undefined
    if (!rect) return reply
    return { ...reply, rect, frame: { ...rect, x: reply.frame.x + rect.x, y: reply.frame.y + rect.y }, window_frame: reply.frame, scale: 4, size: { width: rect.width * 4, height: rect.height * 4 } }
  }
  const captures = () => desktop.of('capture').length
  // The whole window is 800 by 600 points, drawn at 2 pixels a point.
  const whole = await session.look(alice, { window: MAIL })
  const zoom = await session.look(alice, { window: MAIL, crop: { shot: whole.shot, x: 400, y: 300, width: 600, height: 200 } })
  assert.deepEqual(desktop.of('capture').at(-1)!.rect, { x: 200, y: 150, width: 300, height: 100 })
  assert.deepEqual(zoom.crop, { requested: { x: 200, y: 150, width: 300, height: 100 }, applied: true, rect: { x: 200, y: 150, width: 300, height: 100 } })
  assert.deepEqual([zoom.size, zoom.scale], [{ width: 1200, height: 400 }, 4])
  // A rectangle seen in the crop is in the crop's pixels: its corner and its scale are the tool's to apply.
  const closer = await session.look(alice, { window: MAIL, crop: { shot: zoom.shot, x: 400, y: 100, width: 400, height: 200 } })
  assert.deepEqual(desktop.of('capture').at(-1)!.rect, { x: 300, y: 175, width: 100, height: 50 })
  await session.act(alice, { act: 'click', window: MAIL, target: { shot: closer.shot, x: 200, y: 100 }, method: 'event' })
  assert.deepEqual(desktop.of('act').at(-1)!.target, { point: { x: 350, y: 200 } })
  // A rectangle that runs past the image is cut at the image, and the reply says so: requested is what was left of it.
  const past = await session.look(alice, { window: MAIL, crop: { shot: zoom.shot, x: 1000, y: 300, width: 900, height: 900 } })
  assert.deepEqual(desktop.of('capture').at(-1)!.rect, { x: 450, y: 225, width: 50, height: 25 })
  assert.deepEqual(past.crop, { requested: { x: 450, y: 225, width: 50, height: 25 }, applied: true, rect: { x: 450, y: 225, width: 50, height: 25 }, cut: true })
  const edge = await session.look(alice, { window: MAIL, crop: { shot: whole.shot, x: -10, y: 0, width: 110, height: 100 } })
  assert.deepEqual([edge.crop?.requested, edge.crop?.cut], [{ x: 0, y: 0, width: 50, height: 50 }, true])
  // One that reaches the last pixel and no further was not cut, and neither was one given in window points.
  const whole2 = await session.look(alice, { window: MAIL, crop: { shot: whole.shot, x: 1400, y: 1000, width: 200, height: 200 } })
  const points = await session.look(alice, { window: MAIL, crop: { x: 700, y: 500, width: 400, height: 400 } })
  assert.deepEqual(['cut' in whole2.crop!, 'cut' in points.crop!, 'cut' in zoom.crop!], [false, false, false])

  // Refused as a shot point is, before the helper is asked for a picture.
  const taken = captures()
  const other = await session.look(alice, { window: NOTES })
  const crop = (shot: string, x = 0) => session.look(alice, { window: MAIL, crop: { shot, x, y: 0, width: 100, height: 100 } })
  await assert.rejects(crop('shot_nope'), refusal('no_shot'))
  await assert.rejects(crop(whole.shot, 1600), refusal('bad_point'))
  await assert.rejects(crop(other.shot), refusal('bad_point'))
  desktop.windows[0] = { ...desktop.windows[0], frame: { x: 0, y: 0, width: 900, height: 600 } }
  desktop.emit({ event: 'window_changed', window: MAIL, generation: 2 })
  await assert.rejects(crop(whole.shot), refusal('stale_shot'))
  assert.equal(captures(), taken + 1, 'only the look at the other window reached the helper')

  // A helper that cannot crop: the reply says so, with the rectangle in window points.
  crops = false
  const again = await session.look(alice, { window: MAIL })
  const uncut = await session.look(alice, { window: MAIL, crop: { shot: again.shot, x: 20, y: 40, width: 600, height: 80 } })
  assert.deepEqual(uncut.crop, { requested: { x: 10, y: 20, width: 300, height: 40 }, applied: false })
  await session.close()
})

test('a crop with less than a point inside the window is refused with its size, before the helper is asked', async () => {
  const { session, desktop } = sessionFor()
  // 800 by 600 points at 2 pixels a point: one pixel of this picture is half a point.
  const whole = await session.look(alice, { window: MAIL })
  const taken = desktop.of('capture').length
  const small = (text: RegExp) => (error: unknown) => error instanceof ScreenRefusal && error.code === 'bad_request' && text.test(error.message)
  await assert.rejects(session.look(alice, { window: MAIL, crop: { shot: whole.shot, x: 10, y: 10, width: 1, height: 1 } }), small(new RegExp(`^crop is 0\\.5x0\\.5 points inside window ${MAIL}: it needs at least 1 point each way, which is 2 px in shot ${whole.shot}$`)))
  // What the picture's edge left of it counts, not what was asked for.
  await assert.rejects(session.look(alice, { window: MAIL, crop: { shot: whole.shot, x: 1599, y: 0, width: 400, height: 400 } }), small(/^crop is 0\.5x200 points inside window/))
  // In window points too, also when the window's edge is what left less than a point.
  await assert.rejects(session.look(alice, { window: MAIL, crop: { x: 10, y: 10, width: 40, height: 0.5 } }), small(new RegExp(`^crop is 40x0\\.5 points inside window ${MAIL}: it needs at least 1 point each way$`)))
  await assert.rejects(session.look(alice, { window: MAIL, crop: { x: 799.5, y: 10, width: 40, height: 40 } }), small(/^crop is 0\.5x40 points inside window/))
  assert.equal(desktop.of('capture').length, taken)

  // One point is enough. A crop that misses the window altogether is the helper's to answer, as before.
  await session.look(alice, { window: MAIL, crop: { shot: whole.shot, x: 10, y: 10, width: 2, height: 2 } })
  assert.deepEqual(desktop.of('capture').at(-1)!.rect, { x: 5, y: 5, width: 1, height: 1 })
  await session.look(alice, { window: MAIL, crop: { x: 900, y: 10, width: 40, height: 40 } })
  assert.deepEqual(desktop.of('capture').at(-1)!.rect, { x: 900, y: 10, width: 40, height: 40 })
  await session.close()
})

test('a crop read off a picture that cannot be used is refused before anyone is asked to allow the look, and a rule that denies still answers first', async () => {
  const effects = { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'act.background': 'allow', 'act.foreground': 'deny', 'act.sensitive': 'deny' } as const
  const asked: ApprovalRequest[] = []
  const { session, desktop } = sessionFor({
    config: { defaultProfile: 'asks', callers: { 'agent-b': 'blind' }, profiles: { asks: { name: 'asks', effects: { ...effects, 'observe.pixels': 'prompt' } }, blind: { name: 'blind', effects: { ...effects, 'observe.pixels': 'deny' } } } },
    approvals: { requestApproval: async request => { asked.push(request); return { approved: true } } },
  })
  const whole = await session.look(alice, { window: MAIL })
  const other = await session.look(alice, { window: NOTES })
  assert.equal(asked.length, 2)
  const crop = (who: Caller, shot: string, x = 0, width = 100) => session.look(who, { window: MAIL, crop: { shot, x, y: 0, width, height: 100 } })
  await assert.rejects(crop(alice, 'shot_nope'), refusal('no_shot'))
  await assert.rejects(crop(alice, whole.shot, 1600), refusal('bad_point'))
  await assert.rejects(crop(alice, other.shot), refusal('bad_point'))
  await assert.rejects(crop(alice, whole.shot, 0, 1), refusal('bad_request'))
  desktop.windows[0] = { ...desktop.windows[0], frame: { x: 0, y: 0, width: 900, height: 600 } }
  desktop.emit({ event: 'window_changed', window: MAIL, generation: 2 })
  await assert.rejects(crop(alice, whole.shot), refusal('stale_shot'))
  assert.equal(asked.length, 2, 'no question for a look that could not be taken')
  // Whoever may not look is told that, whatever the crop says.
  await assert.rejects(crop(bob, 'shot_nope'), refusal('policy_denied'))
  await assert.rejects(crop(bob, whole.shot), refusal('policy_denied'))
  // A crop that can be taken is asked about once, and taken.
  const again = await session.look(alice, { window: MAIL })
  const zoom = await crop(alice, again.shot)
  assert.deepEqual([asked.length, zoom.crop?.requested], [4, { x: 0, y: 0, width: 50, height: 50 }])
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
  const { desktop, session, audit } = sessionFor()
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
  // An entry says who asked, and the tier that decided for them. The colour their cursor is drawn in is no part of
  // that: it stays out of the trail, though the helper is told it with every call.
  const tiered: Caller = { ...alice, trustTier: 'small-model', metadata: { run: 7 } }
  await session.act(tiered, { act: 'press', window: MAIL, target: { ref: 'e3' } })
  assert.deepEqual(audit.filter(e => !e.caller || 'colour' in e.caller), [])
  assert.deepEqual([audit[0]!.caller, audit.at(-1)!.caller], [{ id: 'agent-a', name: 'Agent A' }, { id: 'agent-a', name: 'Agent A', trustTier: 'small-model', metadata: { run: 7 } }])
  assert.deepEqual([...new Set(desktop.calls.filter(c => c.fields.agent).map(c => c.fields.agent.colour))], ['#e55'])
  assert.equal(tiered.colour, '#e55', 'the caller itself is left as it was given')
  // A sink that throws does not break the call.
  const broken = sessionFor({ audit: { record: () => { throw new Error('disk full') } } })
  assert.equal((await broken.session.intent(alice, { verb: 'click', window: MAIL, target: 'Save' })).ok, true)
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

test('a page outline marks and counts a label it cut, and has no whole-text read to offer', async () => {
  const { cdp } = fakePage()
  // The outline is a script the page runs. Run it here, on elements that answer what it asks of them.
  const element = (tag: string, text: string, top: number) => ({ tagName: tag.toUpperCase(), innerText: text, getAttribute: () => null, getBoundingClientRect: () => ({ left: 10, top, width: 300, height: 20 }) })
  const long = 'quay '.repeat(16) + '.', exact = 'quay '.repeat(15) + 'quay.'
  assert.deepEqual([long.length, exact.length], [81, 80])
  const elements = [element('button', 'Save', 10), element('h1', long, 40), element('h2', exact, 70), element('label', 'Say "when"\n  twice', 100)]
  Object.assign(cdp, { evaluate: async (expression: string) => runInNewContext(expression, { document: { querySelectorAll: () => elements } }) })
  const registry = new CapabilityRegistry({ surface: 'headless-cdp' })
  const page = registry.attachCdp(cdp)
  const session = new DesktopSession({ registry })
  const outline = await session.ax(alice, { window: page })
  assert.deepEqual(outline.text.split('\n'), ['button "Save" 10,10 300x20', `h1 "${long.slice(0, 80)}…" 10,40 300x20`, `h2 "${exact}" 10,70 300x20`, `label "Say 'when' twice" 10,100 300x20`])
  assert.deepEqual([outline.clipped, outline.truncated], [1, false])
  assert.equal('clipped' in await session.ax(alice, { window: page, query: 'save' }), false)
  assert.equal((await session.ax(alice, { window: page, query: 'quay' })).clipped, 1)
  await assert.rejects(session.ax(alice, { window: page, full: true }), (e: unknown) => refusal('bad_request')(e) && /desktop_cdp/.test((e as ScreenRefusal).message))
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

  // Delivered, and what was expected did not follow: a failure too. The intent names the prompt, and the act says
  // it where a refused one does, beside whatever its error already holds.
  const unmet = { ax: { exactName: 'Archive', exists: true }, waitMs: 0 }
  const short = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', expect: unmet })
  assert.deepEqual([short.ok, short.error?.code, short.backendUsed, short.blocker?.kind, short.blocker?.window], [false, 'no_effect', 'ax', 'tcc_modal', 77])
  const pressed = await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' }, expect: unmet })
  assert.deepEqual([pressed.ok, pressed.error?.code, pressed.error?.detail], [false, 'no_effect', { blocker: ok.blocker }])
  desktop.onAct = () => ({ method_used: 'ax_press', effect: 'no_effect', column_header: true })
  const header = await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' } })
  assert.deepEqual([header.ok, header.error?.detail], [false, { methodUsed: 'ax_press', effect: 'no_effect', columnHeader: true, blocker: ok.blocker }])
  desktop.onAct = fields => ({ method_used: fields.method ?? 'auto' })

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

  // Under a host's target classifier a page is refused before any route, and its verification wall is named all the same.
  const { cdp } = fakePage()
  const wall = { kind: 'verification_gate' as const, message: 'a verification gate is waiting for a person', surface: 'headless-cdp' as const, detectedBy: 'page_text' as const }
  const pages = new CapabilityRegistry({ surface: 'headless-cdp' })
  const page = pages.attachCdp(Object.assign(cdp, { blocker: async () => wall }))
  const hosted = new DesktopSession({ registry: pages, policy: new PolicyEngine({}, { classify: () => 'allow' }) })
  const native = await hosted.intent(alice, { verb: 'click', window: page, target: { selector: '#save' } })
  assert.deepEqual([native.ok, native.error?.code, native.triedBackends, native.blocker], [false, 'policy_denied', [], { ...wall, window: page }])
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

// Closing, minimizing and restoring a window

/**
 * A desktop whose windows can be closed, minimized and restored: window_info answers from the list and window_manage
 * changes it, as the helper's do. `script.manage` answers instead when a test wants an app that does something else.
 */
function managing(options: Parameters<typeof sessionFor>[0] = {}) {
  const made = sessionFor(options)
  const known = made.desktop.request.bind(made.desktop)
  const script: { manage?: (fields: Record<string, any>) => HelperReply | undefined } = {}
  made.desktop.request = async (op, fields = {}) => {
    const at = made.desktop.windows.findIndex(w => w.window === fields.window)
    const found = made.desktop.windows[at]
    if (op !== 'window_info' && op !== 'window_manage') {
      if (op === 'ax_tree' && found?.minimized) { made.desktop.calls.push({ op, fields }); throw new ScreenRefusal('minimized', `window ${fields.window} is minimized`) }
      return known(op, fields)
    }
    made.desktop.calls.push({ op, fields })
    if (!found) throw new ScreenRefusal('no_window', `window ${fields.window} is gone`)
    if (op === 'window_info') return { window: found }
    const scripted = script.manage?.(fields as Record<string, any>)
    if (scripted) return scripted
    if (fields.action === 'close') made.desktop.windows.splice(at, 1)
    else found.minimized = fields.action === 'minimize'
    return { window: fields.window, action: fields.action, closed: fields.action === 'close', minimized: fields.action === 'minimize' }
  }
  return { ...made, script }
}

test('a window is minimized, restored and closed in the background under its lease, and what it became decides', async () => {
  const { desktop, session, audit } = managing()
  const minimized = await session.windowAction(alice, { window: MAIL, action: 'minimize' })
  assert.deepEqual(minimized, { window: MAIL, ok: true, action: 'minimize', closed: false, minimized: true, effect: 'changed' })
  const lease = session.leases.get(MAIL)!
  assert.deepEqual(desktop.of('window_manage').map(f => [f.window, f.action, f.lease]), [[MAIL, 'minimize', lease.id]])
  assert.deepEqual(desktop.of('lease_set').map(l => [l.window, l.foreground]), [[MAIL, undefined]], 'the window lease, and never the foreground')
  assert.equal((await session.windows(alice)).find(w => w.window === MAIL)!.minimized, true)
  // Asked again, nothing is left to change: an honest no-op, not an error.
  assert.deepEqual(await session.windowAction(alice, { window: MAIL, action: 'minimize' }), { window: MAIL, ok: true, action: 'minimize', closed: false, minimized: true, effect: 'no_effect' })
  assert.deepEqual(await session.windowAction(alice, { window: MAIL, action: 'restore' }), { window: MAIL, ok: true, action: 'restore', closed: false, minimized: false, effect: 'changed' })
  assert.deepEqual(await session.windowAction(alice, { window: MAIL, action: 'restore' }), { window: MAIL, ok: true, action: 'restore', closed: false, minimized: false, effect: 'no_effect' })
  assert.equal(desktop.of('lease_set').length, 1, 'one lease for the run')
  // What the window was is asked for each time, past the cache: a person may have minimized it since.
  desktop.windows.find(w => w.window === MAIL)!.minimized = true
  assert.equal((await session.windowAction(alice, { window: MAIL, action: 'minimize' })).effect, 'no_effect')
  assert.equal(desktop.of('window_info').filter(f => f.window === MAIL).length, 5)

  const closed = await session.windowAction(alice, { window: MAIL, action: 'close' })
  assert.deepEqual(closed, { window: MAIL, ok: true, action: 'close', closed: true, minimized: false, effect: 'changed' })
  // The lease goes with the window, here and in the helper, and the window is not remembered.
  assert.deepEqual([session.leases.all(), desktop.of('lease_clear').map(c => c.lease)], [[], [lease.id]])
  await assert.rejects(session.ax(alice, { window: MAIL }), refusal('no_window'))
  // A window that is gone is refused before anything is asked of it.
  desktop.calls = []
  await assert.rejects(session.windowAction(alice, { window: MAIL, action: 'close' }), refusal('no_window'))
  assert.deepEqual([desktop.calls.map(c => c.op), session.leases.all()], [['window_info'], []])

  const entries = audit.filter(e => e.event === 'screen.window')
  assert.deepEqual(entries.map(e => [e.actionClass, e.bundle, e.effect, e.detail?.action, e.detail?.ok]), [
    ['act.background', 'com.apple.Mail', 'changed', 'minimize', true], ['act.background', 'com.apple.Mail', 'no_effect', 'minimize', true],
    ['act.background', 'com.apple.Mail', 'changed', 'restore', true], ['act.background', 'com.apple.Mail', 'no_effect', 'restore', true],
    ['act.background', 'com.apple.Mail', 'no_effect', 'minimize', true], ['act.background', 'com.apple.Mail', 'changed', 'close', true],
  ])
  assert.deepEqual(entries.at(-1)!.detail, { window: MAIL, action: 'close', ok: true, closed: true, minimized: false })

  // A window the list leaves out, as it does an untitled one on another Space, is closed all the same: the helper has it.
  const listing = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    const reply = await listing(op, fields)
    return op === 'windows' ? { windows: reply.windows.filter((w: { window: number }) => w.window !== NOTES) } : reply
  }
  assert.deepEqual(await session.windowAction(alice, { window: NOTES, action: 'close' }), { window: NOTES, ok: true, action: 'close', closed: true, minimized: false, effect: 'changed' })
})

test('a minimized window nobody has leased is restored by the call itself, and can be read again', async () => {
  const { desktop, session } = managing()
  desktop.windows.find(w => w.window === MAIL)!.minimized = true
  await assert.rejects(session.ax(alice, { window: MAIL }), refusal('minimized'))
  assert.deepEqual(session.leases.all(), [], 'the refused read holds nothing')
  const restored = await session.windowAction(alice, { window: MAIL, action: 'restore' })
  assert.deepEqual(restored, { window: MAIL, ok: true, action: 'restore', closed: false, minimized: false, effect: 'changed' })
  // No lease to take first: the call took the window's itself, minimized as it was, and then asked for the restore.
  assert.deepEqual(desktop.calls.filter(c => c.op === 'lease_set' || c.op === 'window_manage').map(c => [c.op, c.fields.window]), [['lease_set', MAIL], ['window_manage', MAIL]])
  assert.equal(session.leases.holds(MAIL, alice.id), true)
  assert.equal((await session.ax(alice, { window: MAIL })).text, TREE)
  await session.close()
})

test('a close the app answers with a question is not closed: what it opened is named, and the lease is kept for the answer', async () => {
  const frame = { x: 0, y: 0, width: 400, height: 300 }
  const sheet = { window: 21, pid: 1, bundle: 'com.apple.Mail', app: 'Mail', title: 'Save', frame, onscreen: true }
  const panel = { window: 22, pid: 9, bundle: PANEL, app: 'Open and Save Panel Service', panel_for: 'Mail', title: 'Save', frame, onscreen: true }
  const still = (fields: Record<string, any>): HelperReply => ({ window: fields.window, action: fields.action, closed: false, minimized: false })

  // Unsaved changes: the app puts up a sheet instead, a window of its own.
  const asking = managing()
  asking.script.manage = fields => { asking.desktop.windows.push(sheet, { ...sheet, window: 23, pid: 99, bundle: 'com.example.other' }); return still(fields) }
  const held = await asking.session.windowAction(alice, { window: MAIL, action: 'close' })
  assert.deepEqual([held.ok, held.closed, held.effect, held.windows?.map(w => [w.window, w.title])], [false, false, 'changed', [[21, 'Save']]])
  assert.equal(asking.session.leases.holds(MAIL, alice.id), true)
  assert.deepEqual(asking.desktop.of('lease_clear'), [])
  const entry = asking.audit.find(e => e.event === 'screen.window')!
  assert.deepEqual([entry.effect, entry.detail], ['changed', { window: MAIL, action: 'close', ok: false, closed: false, minimized: false }])
  // The Save panel macOS runs for the app counts as its own, and one opened a moment after the helper answered is waited for.
  const saving = managing()
  saving.script.manage = fields => { setTimeout(() => saving.desktop.windows.push(panel), 80); return still(fields) }
  const panelled = await saving.session.windowAction(alice, { window: MAIL, action: 'close' })
  assert.deepEqual([panelled.ok, panelled.effect, panelled.windows?.map(w => [w.window, w.panelFor])], [false, 'changed', [[22, 'Mail']]])

  // A window slower to go than the helper waits is closed all the same.
  const slow = managing()
  slow.script.manage = fields => { setTimeout(() => { slow.desktop.windows = slow.desktop.windows.filter(w => w.window !== MAIL) }, 80); return still(fields) }
  const late = await slow.session.windowAction(alice, { window: MAIL, action: 'close' })
  assert.deepEqual(late, { window: MAIL, ok: true, action: 'close', closed: true, minimized: false, effect: 'changed' })
  assert.deepEqual(slow.session.leases.all(), [])

  // An app that shows another window as this one goes, a welcome window after its last document, has closed it.
  // Gone is what decides: what opened is no question to answer, and the lease does not stay on a window that is not there.
  for (const after of [0, 80]) {
    const greeting = managing()
    const swap = () => { greeting.desktop.windows = [...greeting.desktop.windows.filter(w => w.window !== MAIL), { ...sheet, window: 24, title: 'Welcome' }] }
    greeting.script.manage = fields => { if (after) setTimeout(swap, after); else swap(); return still(fields) }
    const replaced = await greeting.session.windowAction(alice, { window: MAIL, action: 'close' })
    assert.deepEqual(replaced, { window: MAIL, ok: true, action: 'close', closed: true, minimized: false, effect: 'changed' }, `welcomed after ${after} ms`)
    assert.deepEqual([greeting.session.leases.all(), greeting.desktop.of('lease_clear').length], [[], 1])
    assert.deepEqual(greeting.audit.find(e => e.event === 'screen.window')!.detail, { window: MAIL, action: 'close', ok: true, closed: true, minimized: false })
  }

  // An app that ignores the press: nothing closed and nothing opened, said as it is after the wait.
  const deaf = managing()
  deaf.script.manage = still
  const t0 = Date.now()
  const ignored = await deaf.session.windowAction(alice, { window: MAIL, action: 'close' })
  assert.deepEqual(ignored, { window: MAIL, ok: false, action: 'close', closed: false, minimized: false, effect: 'no_effect', windows: [] })
  assert.ok(Date.now() - t0 >= 900, 'it was watched for a moment first')
  assert.equal(deaf.session.leases.holds(MAIL, alice.id), true)

  // A window that will not minimize or come back is not ok either, and one that closed instead says so.
  const stuck = managing()
  stuck.script.manage = still
  assert.deepEqual(await stuck.session.windowAction(alice, { window: MAIL, action: 'minimize' }), { window: MAIL, ok: false, action: 'minimize', closed: false, minimized: false, effect: 'no_effect' })
  stuck.script.manage = fields => ({ ...still(fields), closed: true, minimized: true })
  assert.deepEqual(await stuck.session.windowAction(alice, { window: MAIL, action: 'restore' }), { window: MAIL, ok: false, action: 'restore', closed: true, minimized: false, effect: 'changed' })
})

test('window actions are refused like any act: by policy, behind another caller, and in the helper\'s own words', async () => {
  const asked: ApprovalRequest[] = []
  const { desktop, session, audit, script } = managing({
    leaseTimeoutMs: 40, config: { bundles: { 'com.apple.Notes': 'look', 'com.apple.systempreferences': 'prompt' }, callers: { 'agent-b': 'readonly' } },
    approvals: { requestApproval: async request => { asked.push(request); return { approved: false } } },
  })
  // A bad request asks nothing of the desktop.
  for (const bad of [{ window: MAIL, action: 'shut' }, { window: MAIL }, { window: -1, action: 'close' }, { window: 0, action: 'close' }, { window: 1.5, action: 'close' }, { action: 'close' }]) {
    await assert.rejects(session.windowAction(alice, bad as never), refusal('bad_request'), JSON.stringify(bad))
  }
  assert.deepEqual(desktop.calls, [])
  // Policy decides as it does for a background act on that window.
  await assert.rejects(session.windowAction(bob, { window: MAIL, action: 'close' }), refusal('policy_denied'))
  await assert.rejects(session.windowAction(alice, { window: NOTES, action: 'minimize' }), refusal('look_only'))
  await assert.rejects(session.windowAction(alice, { window: NAMELESS, action: 'restore' }), refusal('look_only'))
  await assert.rejects(session.windowAction(alice, { window: VAULT, action: 'close' }), refusal('hidden_app'))
  await assert.rejects(session.windowAction(alice, { window: SETTINGS, action: 'close' }), refusal('approval_denied'))
  assert.deepEqual(asked.map(r => [r.actionClass, r.bundle, r.targetDescription]), [['act.background', 'com.apple.systempreferences', 'close window 14 of System Settings']])
  desktop.windows.push({ window: 16, pid: 6, bundle: 'com.apple.SecurityAgent', app: 'SecurityAgent', title: '', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true })
  await assert.rejects(session.windowAction(alice, { window: 16, action: 'close' }), refusal('approval_denied'))
  assert.equal(asked.at(-1)!.actionClass, 'act.sensitive')
  assert.deepEqual([desktop.of('window_manage'), desktop.of('lease_set'), session.leases.all()], [[], [], []], 'none of those reached a window or took a lease')
  // Whether a caller may act on a window at all is answered without asking anyone: an app that prompts may be
  // acted on once approved, a look-only or hidden one may not, nor may a caller that only reads or a window that is gone.
  const may = [[alice, MAIL], [alice, SETTINGS], [alice, 16], [alice, NOTES], [alice, NAMELESS], [alice, VAULT], [bob, MAIL], [alice, 999]] as const
  assert.deepEqual(await Promise.all(may.map(([who, window]) => session.mayAct(who, window))), [true, true, true, false, false, false, false, false])
  assert.deepEqual([asked.length, desktop.of('window_manage'), desktop.of('lease_set')], [2, [], []], 'and nobody was asked')

  // Another caller holds the window: refused as busy after the wait, with the holder named, and nothing sent.
  await session.lease(bob, MAIL)
  await assert.rejects(session.windowAction(alice, { window: MAIL, action: 'close' }), (e: unknown) => refusal('busy')(e) && (e as ScreenRefusal).detail?.holderId === 'agent-b')
  assert.deepEqual(desktop.of('window_manage'), [])
  session.release(bob, MAIL)

  // The helper's refusals arrive as they are: no accessibility window, no close button, a lease it does not know.
  for (const [code, message] of [['no_window', 'Mail exposes no accessibility window for 11'], ['unavailable', 'window 11 has no close button'], ['not_leased', 'window 11 is not leased to this caller'], ['user_active', 'The user is using this window']] as const) {
    script.manage = () => { throw new ScreenRefusal(code, message, { detail: { helper: true } }) }
    await assert.rejects(session.windowAction(alice, { window: MAIL, action: 'close' }), (e: unknown) => refusal(code)(e) && (e as Error).message === message)
  }
  assert.equal(audit.filter(e => e.event === 'screen.window' && e.effect === 'refused' && e.detail?.action === 'close').length, 4)
  // A reply with no readback is not taken for a success.
  script.manage = () => ({ window: MAIL, action: 'close' })
  await assert.rejects(session.windowAction(alice, { window: MAIL, action: 'close' }), (e: unknown) => refusal('unavailable')(e) && /readback/.test((e as Error).message))
  assert.equal(desktop.windows.some(w => w.window === MAIL), true)
  // A page attached over DevTools has no native window to act on.
  const { cdp } = fakePage()
  const paged = sessionFor()
  await assert.rejects(paged.session.windowAction(alice, { window: paged.registry.attachCdp(cdp), action: 'close' }), refusal('bad_request'))
  await session.close()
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
    assert.deepEqual(desktop.acts(), ['set_value:ax'])
  }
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

test('one gone wait authorizes once too, and stops when the window number passes to another app instead of reading it', async () => {
  const { session, desktop, audit } = sessionFor()
  desktop.tree = () => desktop.of('ax_tree').length < 3 ? TREE : 'e1 AXWindow "Inbox"'
  const gone = await session.ax(alice, { window: MAIL, query: 'Save', gone: true, waitMs: 5000 })
  assert.deepEqual([gone.gone, gone.reads, gone.refs, gone.windowClosed], [true, 3, 0, undefined])
  assert.equal(audit.filter(e => e.event === 'policy.decision' && e.actionClass === 'observe.ax').length, 1)
  // The number now names a window of an app the caller was never cleared to read. That is not "gone", and it is not read.
  desktop.calls = []
  desktop.tree = () => {
    desktop.windows[0] = { ...desktop.windows[0], pid: 3, bundle: 'com.1password.1password', app: '1Password' }
    desktop.emit({ event: 'window_changed', window: MAIL })
    return TREE
  }
  await assert.rejects(session.ax(alice, { window: MAIL, query: 'Save', gone: true, waitMs: 5000 }), (e: any) => e.code === 'no_window' && /changed during the AX wait/.test(e.message))
  assert.equal(desktop.of('ax_tree').length, 1)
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
  const menu = () => session.intent(alice, { verb: 'menu', window: MAIL, path: ['File', 'Export'], strategy: 'foreground' })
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

  // An unmet postcondition is one read too, on an intent and on an act, and with nothing up neither names anything.
  const reads = () => desktop.of('windows').filter(f => f.on_screen_only).length
  const unmet = { ax: { exactName: 'Archive', exists: true }, waitMs: 0 }
  const short = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', expect: unmet })
  assert.deepEqual([short.ok, short.blocker?.kind, reads()], [false, 'tcc_modal', 4])
  const pressed = await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' }, expect: unmet })
  assert.deepEqual([pressed.ok, (pressed.error?.detail?.blocker as { kind?: string } | undefined)?.kind, reads()], [false, 'tcc_modal', 5])
  desktop.windows.pop()
  const clear = await session.intent(alice, { verb: 'click', window: MAIL, target: 'Save', expect: unmet })
  assert.deepEqual([clear.ok, clear.error?.code, clear.blocker, reads()], [false, 'no_effect', undefined, 6])
  const plain = await session.act(alice, { act: 'press', window: MAIL, target: { ref: 'e3' }, expect: unmet })
  assert.deepEqual([plain.ok, plain.error?.code, plain.error?.detail, reads()], [false, 'no_effect', undefined, 7])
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

test('a postcondition on selected reads the word on the line, and asks about the element where the line has none', async () => {
  const { session, desktop } = sessionFor()
  // A helper that says the state an element is in: `selected` on the line of one that is, and selected or not on a
  // read of one element. A table keeps its selection on the row, so the helper answers for a cell with its row's.
  const lines = ['e4 AXRow "ledger.csv" press level=1 @0,40 400×20', 'e5 AXRow "tides.txt" press selected level=1 @0,60 400×20', 'e9 AXCell "voyage.log"', 'e10 AXCell "fares.pdf"']
  desktop.tree = lines.join('\n')
  let says: Record<string, boolean> = { e4: false, e5: true, e9: true, e10: false }
  const asked: string[] = []
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    const result = await request(op, fields)
    if (op !== 'ax_tree' || typeof fields?.ref !== 'string') return result
    asked.push(fields.ref)
    const line = lines.find(l => l.startsWith(`${fields.ref} `))!
    return { ...result, text: line, refs: 1, element: { ref: fields.ref, role: line.split(' ')[1], label: line.split('"')[1], ...(fields.ref in says ? { selected: says[fields.ref] } : {}) } }
  }
  const check = async (exactName: string, role: string, selected: boolean) => {
    const result = await session.act(alice, { window: MAIL, act: 'keys', keys: ['down'], expect: { ax: { exactName, role, selected }, waitMs: 0 } })
    return [result.ok, result.verification?.outcome, result.verification?.checks?.selected]
  }
  // The word is on the line: nothing more is asked.
  assert.deepEqual(await check('tides.txt', 'AXRow', true), [true, 'verified', 'verified'])
  assert.deepEqual(await check('tides.txt', 'AXRow', false), [false, 'failed', 'failed'])
  assert.deepEqual(asked, [])
  // No word on the line: the element says whether it is selected, so a row that is not fails the check and passes its opposite.
  assert.deepEqual(await check('ledger.csv', 'AXRow', false), [true, 'verified', 'verified'])
  assert.deepEqual(await check('ledger.csv', 'AXRow', true), [false, 'failed', 'failed'])
  assert.deepEqual(await check('voyage.log', 'AXCell', true), [true, 'verified', 'verified'], 'a cell in the selected row')
  assert.deepEqual(await check('fares.pdf', 'AXCell', true), [false, 'failed', 'failed'])
  assert.deepEqual(asked, ['e4', 'e4', 'e9', 'e10'])
  // A helper that does not say leaves the check open, as it was.
  says = {}
  assert.deepEqual(await check('ledger.csv', 'AXRow', false), [false, 'inconclusive', 'inconclusive'])
  assert.deepEqual(await check('voyage.log', 'AXCell', true), [false, 'inconclusive', 'inconclusive'])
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
  // A title is matched as desktop_windows matches it: by its words, whatever their case.
  desktop.onAct = () => ({ method_used: 'event', effect: 'changed' })
  const titled = (titleContains: string) => session.act(alice, { window: MAIL, act: 'keys', keys: ['tab'], expect: { window: { titleContains }, waitMs: 0 } })
  assert.deepEqual([(await titled('new TITLE')).verification?.outcome, (await titled('Old title')).verification?.outcome], ['verified', 'failed'])
  assert.equal((await titled('new\u00a0  title')).verification?.outcome, 'verified', 'and any kind of space, or a run of them, as one')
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

test('a name that is not one element was never sent, so its postcondition is not read and nothing waits for it', async () => {
  const { session, desktop } = sessionFor()
  desktop.tree = TIMETABLE
  const expect = { ax: { exactName: 'Close all tabs', exists: false }, waitMs: 5000 }
  for (const target of ['Close', { exactName: 'Close' }, { exactName: 'Clos' }]) {
    const t0 = Date.now()
    const result = await session.intent(alice, { window: MAIL, verb: 'click', target, expect })
    assert.deepEqual([result.ok, result.error?.code, result.triedBackends, 'verification' in result, desktop.acts()], [false, 'not_found', ['ax'], false, []], JSON.stringify(target))
    assert.equal(result.error?.retryable, undefined)
    assert.ok(Date.now() - t0 < 2000, 'the wait budget of a postcondition is for an act that was sent')
  }
  // The same target, once it is one element, is checked as before: the exact name is also what expect looks for.
  const one = await session.intent(alice, { window: MAIL, verb: 'click', target: { exactName: 'close' }, expect: { ax: { exists: true }, waitMs: 0 } })
  assert.deepEqual([one.ok, one.verification?.outcome, one.verification?.ref, desktop.acts()], [true, 'verified', 'e12', ['press:ax']])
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

// A window of the app that owns MAIL, as an act in MAIL would open it.
const opened = (window: number, title: string, width = 480, height = 320) => ({ window, pid: 1, bundle: 'com.apple.Mail', app: 'Mail', title, frame: { x: 40, y: 60, width, height }, onscreen: true })
const without = (desktop: Desktop, window: number): void => { desktop.windows = desktop.windows.filter(w => w.window !== window) }

test('a new window is bound when it stays: one that went is passed over, and one still growing is waited for', async () => {
  // A menu on its way out is listed first and the sheet a moment later: the sheet is the window that stays.
  const menu = sessionFor({ openSettleMs: 40 })
  const afterMenu = await menu.session.watchOpened(alice, MAIL)
  menu.desktop.windows.push(opened(70, ''))
  setTimeout(() => { without(menu.desktop, 70); menu.desktop.windows.push(opened(71, 'Save')) }, 15)
  const sheet = await afterMenu(500)
  assert.deepEqual([sheet.window, menu.session.leases.holds(71, alice.id), menu.session.leases.get(70)], [71, true, undefined])
  assert.deepEqual(menu.desktop.of('lease_set').map(l => l.window), [MAIL, 71], 'the window that went was never held')
  await menu.session.close()

  // A panel that is still growing when it is first listed is bound at the size it stops at, not refused as stale.
  const growing = sessionFor({ openSettleMs: 40 })
  const afterPress = await growing.session.watchOpened(alice, MAIL)
  const panel = opened(72, 'Fares', 120, 40)
  growing.desktop.windows.push(panel)
  setTimeout(() => { panel.frame = { ...panel.frame, width: 440, height: 260 } }, 15)
  const grown = await afterPress(500)
  assert.deepEqual([grown.window, grown.frame.width, grown.frame.height], [72, 440, 260])
  await growing.session.close()

  // With no settle time the first window listed is the answer, as before.
  const hasty = sessionFor({ openSettleMs: 0 })
  const atOnce = await hasty.session.watchOpened(alice, MAIL)
  hasty.desktop.windows.push(opened(70, ''))
  const lists = hasty.desktop.of('windows').length
  assert.equal((await atOnce(0)).window, 70)
  assert.equal(hasty.desktop.of('windows').length, lists + 2, 'one list that finds the window and one once it is held')
  await hasty.session.close()
})

test('new windows that do not stay, or are still changing when the wait ends, are a timeout that says which', async () => {
  const { session, desktop } = sessionFor({ openSettleMs: 40 })
  const resolve = await session.watchOpened(alice, MAIL)
  // Nothing was listed at all: the refusal is the one it always was.
  await assert.rejects(resolve(0), (error: ScreenRefusal) => {
    assert.deepEqual([error.code, error.message, error.detail], ['timeout', 'No new window appeared for the owner.', { matches: 0, windows: [], waitedMs: error.detail?.waitedMs }])
    return true
  })
  // A tooltip came and went and nothing followed it.
  desktop.windows.push(opened(77, ''))
  setTimeout(() => without(desktop, 77), 15)
  await assert.rejects(resolve(150), (error: ScreenRefusal) => {
    assert.deepEqual([error.code, error.message, error.detail?.gone, error.detail?.matches], ['timeout', 'No new window stayed for the owner: 77 showed and went.', [77], 0])
    assert.ok(Number(error.detail?.waitedMs) >= 150)
    return true
  })
  // A window that is a different size at every look has not settled: binding it would hand back a stale size.
  const flux = opened(78, 'Export', 200, 100)
  desktop.windows.push(flux)
  const request = desktop.request.bind(desktop)
  desktop.request = async (op, fields) => {
    if (op === 'windows') flux.frame = { ...flux.frame, height: flux.frame.height + 10 }
    return request(op, fields)
  }
  await assert.rejects(resolve(0), (error: ScreenRefusal) => {
    assert.equal(error.code, 'timeout')
    assert.match(error.message, /^New windows were still changing when the wait ended: 78 "Export" 200×\d+\. Use a window number once they settle\.$/)
    assert.deepEqual([error.detail?.settling, error.detail?.windows, (error.detail?.candidates as { title: string }[])[0]!.title], [true, [78], 'Export'])
    return true
  })
  assert.deepEqual(desktop.of('lease_set').map(l => l.window), [MAIL], 'nothing that did not stay was held')
  await session.close()
})

test('two new windows that stay are refused with their numbers, titles and sizes, and a bound window stays the answer', async () => {
  const { session, desktop } = sessionFor({ openSettleMs: 40 })
  const both = await session.watchOpened(alice, MAIL)
  desktop.windows.push(opened(73, 'Routes', 230, 380), opened(74, '', 260, 400))
  await assert.rejects(both(0), (error: ScreenRefusal) => {
    assert.equal(error.code, 'stale_ref')
    assert.equal(error.message, '2 new windows stayed where one was expected: 73 "Routes" 230×380, 74 (no title) 260×400. Use the number of the one you mean.')
    assert.deepEqual([error.detail?.matches, error.detail?.windows, error.detail?.candidates], [2, [73, 74],
      [{ window: 73, title: 'Routes', width: 230, height: 380 }, { window: 74, title: '', width: 260, height: 400 }]])
    return true
  })
  assert.deepEqual([session.leases.get(73), session.leases.get(74)], [undefined, undefined])
  // One of the two closes: the other is the one window that stays.
  without(desktop, 74)
  assert.equal((await both(0)).window, 73)
  // A window that opens beside the bound one later (the menu of a pop-up in it) does not unbind it.
  desktop.windows.push(opened(76, ''))
  const looks = desktop.of('windows').length
  const again = await both(0)
  assert.deepEqual([again.window, session.leases.holds(73, alice.id), session.leases.get(76)], [73, true, undefined])
  assert.equal(desktop.of('windows').length, looks + 2, 'a bound window is found and checked, not settled again')
  // When the bound window closes, the refusal names it and what is new beside it.
  without(desktop, 73)
  await assert.rejects(both(0), (error: ScreenRefusal) => {
    assert.deepEqual([error.code, error.message], ['no_window', 'The new window bound before (73) is gone. New since: 76 (no title) 480×320.'])
    assert.deepEqual([error.detail?.window, error.detail?.candidates], [73, [{ window: 76, title: '', width: 480, height: 320 }]])
    return true
  })
  without(desktop, 76)
  await assert.rejects(both(0), (error: ScreenRefusal) => error.code === 'no_window' && error.message === 'The new window bound before (73) is gone.' && error.detail?.candidates === undefined)
  await session.close()
})

test('a bound new window that has closed is said at once, not when the wait for a new window is over', async () => {
  const { session, desktop } = sessionFor({ openSettleMs: 40 })
  const resolve = await session.watchOpened(alice, MAIL)
  desktop.windows.push(opened(73, 'Routes'))
  assert.equal((await resolve(0)).window, 73)
  without(desktop, 73)
  const lists = desktop.of('windows').length
  await assert.rejects(resolve(3_000), (error: ScreenRefusal) => {
    assert.deepEqual([error.code, error.message, error.detail?.window], ['no_window', 'The new window bound before (73) is gone.', 73])
    assert.ok(Number(error.detail?.waitedMs) < 1_500, `said after ${error.detail?.waitedMs} ms of the 3,000 a new window may take to show`)
    return true
  })
  assert.equal(desktop.of('windows').length, lists + 1, 'one look: a window that was bound and is not listed has closed')
  await session.close()
})

test('a refusal that lists new windows says the layer of one that is not an ordinary window, and so do the two that follow a choice', async () => {
  // An untitled menu and an untitled sheet differ by more than their size: the menu is at the pop-up level.
  const two = sessionFor({ openSettleMs: 40 })
  const both = await two.session.watchOpened(alice, MAIL)
  two.desktop.windows.push({ ...opened(73, '', 230, 380), layer: 101, system_chrome: true }, { ...opened(74, '', 260, 400), layer: 0 })
  await assert.rejects(both(0), (error: ScreenRefusal) => {
    assert.equal(error.message, '2 new windows stayed where one was expected: 73 (no title) 230×380 layer 101, 74 (no title) 260×400. Use the number of the one you mean.')
    assert.deepEqual(error.detail?.candidates, [{ window: 73, title: '', width: 230, height: 380, layer: 101 }, { window: 74, title: '', width: 260, height: 400 }])
    return true
  })
  assert.deepEqual((await two.session.windows(alice, { app: 'Mail' })).map(w => [w.window, w.layer]), [[MAIL, undefined], [73, 101], [74, undefined]], 'a listing says it too, and only when it is not 0')
  await two.session.close()

  // What the helper does as the one window that stayed is taken: `then` runs when its lease is asked for.
  const taking = (then: (desktop: Desktop) => void) => {
    const made = sessionFor({ openSettleMs: 40 })
    const request = made.desktop.request.bind(made.desktop)
    made.desktop.request = async (op, fields) => {
      if (op === 'lease_set' && fields?.window === 75) then(made.desktop)
      return request(op, fields)
    }
    return made
  }
  // A second window opens while the first is being taken: the refusal names both, as the one before a choice does.
  const joined = taking(desktop => { if (!desktop.windows.some(w => w.window === 76)) desktop.windows.push({ ...opened(76, '', 180, 96), layer: 101 }) })
  const one = await joined.session.watchOpened(alice, MAIL)
  joined.desktop.windows.push(opened(75, 'Save'))
  await assert.rejects(one(0), (error: ScreenRefusal) => {
    assert.deepEqual([error.code, error.message], ['stale_ref', 'The set of new windows changed during acquisition: now 75 "Save" 480×320, 76 (no title) 180×96 layer 101.'])
    assert.deepEqual(error.detail, { matches: 2, candidates: [{ window: 75, title: 'Save', width: 480, height: 320 }, { window: 76, title: '', width: 180, height: 96, layer: 101 }] })
    return true
  })
  assert.equal(joined.session.leases.get(75), undefined, 'the window that was being taken is let go')
  await joined.session.close()

  // The window goes while it is being taken, and nothing is left to name.
  const left = taking(desktop => without(desktop, 75))
  const none = await left.session.watchOpened(alice, MAIL)
  left.desktop.windows.push(opened(75, 'Save'))
  await assert.rejects(none(0), (error: ScreenRefusal) => {
    assert.deepEqual([error.code, error.message, error.detail], ['stale_ref', 'The set of new windows changed during acquisition.', { matches: 0 }])
    return true
  })
  await left.session.close()

  // The window changes size while it is being taken: the refusal says which window, and its size now.
  const grew = taking(desktop => { desktop.windows.find(w => w.window === 75)!.frame = { x: 40, y: 60, width: 480, height: 360 } })
  const sized = await grew.session.watchOpened(alice, MAIL)
  grew.desktop.windows.push(opened(75, 'Save'))
  await assert.rejects(sized(0), (error: ScreenRefusal) => {
    assert.deepEqual([error.code, error.message], ['stale_generation', 'The newly opened window changed generation or size: now 75 "Save" 480×360.'])
    assert.deepEqual(error.detail, { candidates: [{ window: 75, title: 'Save', width: 480, height: 360 }] })
    return true
  })
  await grew.session.close()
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
