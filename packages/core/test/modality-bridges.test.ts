import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CapabilityRegistry, DecisionBackend, DesktopSession, IntentRouter, PolicyEngine, ScreenRefusal, matchOcrLines } from '../src/index.ts'
import type { AuditEntry, Caller, HelperEvent, HelperPort, HelperReply, HelperState } from '../src/index.ts'

// OCR as a route of its own, `within` held to as a crop or a region of interest, and System One as a resolver for
// click, set_field, choose and scroll_until.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const ALICE: Caller = { id: 'alice', name: 'Alice' }
type Row = [string, number, number, number, number]
type Box = { x: number; y: number; width: number; height: number }

/** A helper with one 800x600 window (11), a tree whose lines may carry frames, text to read off it, and every act recorded. */
class Desktop implements HelperPort {
  tree = 'e1 AXWindow "Canvas"'
  /** Window-local frames of refs, as a read of the ref says them. */
  frames: Record<string, Box> = {}
  lines: Row[] = []
  acts: Record<string, unknown>[] = []
  reads: { rect?: Box }[] = []
  captures: { rect?: Box }[] = []
  streams: { roi?: Box }[] = []
  treeReads = 0
  onAct?: (params: Record<string, unknown>) => void
  readonly shot: string
  readonly capabilities: Record<string, unknown>
  constructor(shot: string, capabilities: Record<string, unknown> = { read_text: true }) { this.shot = shot; this.capabilities = capabilities }
  private hello() { return { protocol_version: 2, helper_version: '0.9.1', armed: true, grants: { ax: true, screen: true }, capabilities: this.capabilities } }
  state(): HelperState { return { connected: true, socket: 'fake', hello: this.hello() } }
  async connect(): Promise<boolean> { return true }
  async close(): Promise<void> {}
  onEvent(_listener: (event: HelperEvent) => void): () => void { return () => {} }
  async request(op: string, params: Record<string, unknown> = {}): Promise<HelperReply> {
    const window = { window: 11, pid: 42, bundle: 'com.example.demo', app: 'Demo', title: 'Demo', frame: { x: 0, y: 0, width: 800, height: 600 }, on_screen: true, generation: 1 }
    if (op === 'hello') return { ok: true, ...this.hello() }
    if (op === 'windows') return { ok: true, windows: [window] }
    if (op === 'window_info') return { ok: true, window }
    if (op === 'ax_tree') {
      this.treeReads++
      const ref = params.ref as string | undefined
      if (!ref) return { ok: true, window: 11, text: this.tree, refs: 1, truncated: false, generation: 1 }
      // A read of a ref: its own line and those indented under it, and the element with its window-local frame.
      const lines = this.tree.split('\n')
      const at = lines.findIndex(l => l.trim().startsWith(`${ref} `))
      if (at < 0) return { ok: false, error: 'stale_ref', detail: `${ref} is not in the window` }
      const depth = lines[at]!.search(/\S/)
      const sub = [lines[at]!]
      for (const l of lines.slice(at + 1)) { if (l.search(/\S/) <= depth) break; sub.push(l) }
      const frame = this.frames[ref]
      return { ok: true, window: 11, text: sub.join('\n'), refs: sub.length, truncated: false, generation: 1, element: { ref, ...(frame ? { localFrame: frame } : {}) } }
    }
    if (op === 'read_text') {
      const rect = params.rect as Box | undefined
      this.reads.push(rect ? { rect } : {})
      const inside = (r: Row) => !rect || (r[1] + r[3] / 2 >= rect.x && r[1] + r[3] / 2 <= rect.x + rect.width && r[2] + r[4] / 2 >= rect.y && r[2] + r[4] / 2 <= rect.y + rect.height)
      return { ok: true, window: 11, rect: rect ?? { x: 0, y: 0, width: 800, height: 600 }, scale: 1, lines: this.lines.filter(inside), generation: 1 }
    }
    if (op === 'capture') {
      const rect = params.rect as Box | undefined
      this.captures.push(rect ? { rect } : {})
      return { ok: true, window: 11, path: this.shot, frame: rect ?? { x: 0, y: 0, width: 800, height: 600 }, size: { width: 800, height: 600 }, scale: 1, generation: 1, ...(rect ? { rect } : {}) }
    }
    if (op === 'stream_start') {
      const roi = params.roi as Box | undefined
      this.streams.push(roi ? { roi } : {})
      return { ok: true, roi, stream: 'S11', window: 11, frame: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600, fps: 15 }
    }
    if (op === 'act') {
      this.acts.push(params)
      this.onAct?.(params)
      return { ok: true, method_used: params.method === 'event' ? 'event' : 'ax', effect: 'changed', input_sent: true }
    }
    return { ok: true }
  }
}

async function systemOne(answer: (body: { state: Record<string, unknown>; questions: Record<string, { criteria?: Record<string, string> }> }) => string) {
  const seen: { state: Record<string, unknown>; questions: Record<string, { criteria?: Record<string, string> }> }[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seen.push(body)
      const choice = body.questions.target_ref ? answer(body) : 'none'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ model: 'systemone-test', answers: { target_ref: { choice, probabilities: { [choice]: 0.95 }, confidence: 0.95 } } }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { seen, decision: new DecisionBackend({ endpoint: { url: `${url}/v1/systemone`, model: 'systemone-test' } }), close: () => new Promise<void>(r => server.close(() => r())) }
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-bridges-'))
  const shot = join(dir, 'frame.png')
  writeFileSync(shot, PNG)
  return { shot, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const pixelsDenied = new PolicyEngine({
  defaultProfile: 'no_pixels',
  profiles: { no_pixels: { name: 'no_pixels', effects: { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'deny', 'act.background': 'allow', 'act.foreground': 'deny', 'act.sensitive': 'deny' } } },
})

/** Two product cards side by side, each with the same button drawn in it and nothing of it in the tree. */
const CARDS = ['e1 AXWindow "Shop"', '  e2 AXGroup "Yogurt card"', '    e3 AXStaticText "Yogurt"', '  e4 AXGroup "Milk card"', '    e5 AXStaticText "Milk"', '    e6 AXImage "Milk carton"'].join('\n')
const CARD_FRAMES = { e2: { x: 0, y: 0, width: 400, height: 300 }, e4: { x: 400, y: 0, width: 400, height: 300 } }
const CARD_LINES: Row[] = [['Add to cart', 50, 250, 100, 30], ['Add to cart', 450, 250, 100, 30]]

test('OCR lines match exactly before in part, by whole words, in any case, and several are never guessed at', () => {
  const lines: Row[] = [['Unsaved changes', 0, 0, 150, 20], ['save', 10, 40, 40, 20], ['Save draft', 10, 80, 100, 20]]
  const exact = matchOcrLines(lines, 'Save')
  assert.equal(exact.kind, 'one')
  assert.deepEqual(exact.kind === 'one' && [exact.match, exact.point], ['exact', { x: 30, y: 50 }])
  // In part: "Save" as a word of a longer line, and its point is where the word sits along the line.
  const part = matchOcrLines([['Unsaved changes', 0, 0, 150, 20], ['Save draft', 10, 80, 100, 20]], 'save')
  assert.equal(part.kind === 'one' && part.match, 'partial')
  assert.equal(part.kind === 'one' && part.point.x, 30)
  const several = matchOcrLines([['OK', 10, 10, 30, 20], ['ok', 100, 10, 30, 20]], 'OK')
  assert.equal(several.kind, 'several')
  assert.deepEqual(several.kind === 'several' && several.candidates.map(c => c.point), [{ x: 25, y: 20 }, { x: 115, y: 20 }])
  // A box whose middle is outside the container is not looked at.
  assert.equal(matchOcrLines(CARD_LINES, 'add to cart', CARD_FRAMES.e4).kind, 'one')
  assert.equal(matchOcrLines(lines, 'Load').kind, 'none')
})

test('a click by words the tree does not have goes by OCR, after the tree and before every model, as one background event', async () => {
  const { shot, done } = scratch()
  try {
    const desktop = new Desktop(shot)
    desktop.lines = [['Launch Demo', 100, 200, 120, 40], ['Cancel', 260, 200, 80, 40]]
    const audit: AuditEntry[] = []
    const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: desktop }), audit: { record: e => { audit.push(e) } } })
    const router = new IntentRouter(new CapabilityRegistry({ helper: desktop }))
    assert.deepEqual(router.plan({ verb: 'click' }), ['ax', 'cdp', 'ocr', 'vla', 'window_event', 'foreground'])
    assert.deepEqual(router.plan({ verb: 'click', strategy: 'ocr' }), ['ocr'])
    assert.deepEqual(router.plan({ verb: 'set_field', strategy: 'ocr' }), [])
    // A helper that cannot read text keeps the documented order.
    assert.deepEqual(new IntentRouter(new CapabilityRegistry({ helper: new Desktop(shot, {}) })).plan({ verb: 'click' }), ['ax', 'cdp', 'vla', 'window_event', 'foreground'])

    const clicked = await session.intent(ALICE, { verb: 'click', window: 11, target: 'launch demo', button: 'right' })
    assert.equal(clicked.ok, true)
    assert.equal(clicked.backendUsed, 'ocr')
    assert.deepEqual(clicked.triedBackends, ['ax', 'ocr'])
    assert.deepEqual(clicked.detail?.point, { x: 160, y: 220 })
    assert.equal((clicked.detail?.ocr as { match?: string }).match, 'exact')
    assert.deepEqual(desktop.acts.map(a => [a.act, a.target, a.button]), [['click', { point: { x: 160, y: 220 } }, 'right']])
    // The read is on the audit trail as a count, never as the text.
    const read = audit.filter(e => e.event === 'screen.read_text')
    assert.equal(read.length, 1)
    assert.equal(JSON.stringify(read).includes('Launch'), false)

    // Words drawn twice: nothing is clicked, and the boxes are the way on.
    desktop.acts = []
    desktop.lines = [['OK', 100, 200, 40, 20], ['OK', 300, 200, 40, 20]]
    const twice = await session.intent(ALICE, { verb: 'click', window: 11, target: 'OK' })
    assert.equal(twice.ok, false)
    assert.equal(twice.sent, false)
    assert.equal(twice.error?.detail?.reason, 'target_ambiguous')
    assert.equal((twice.error?.detail?.candidates as string[]).length, 2)
    assert.deepEqual(desktop.acts, [])

    // A description, a hint or an exact name is not literal text to read: OCR stands aside and reads nothing.
    desktop.reads = []
    const described = await session.intent(ALICE, { verb: 'click', window: 11, target: { description: 'the rocket icon' }, hint: 'Click the rocket icon' })
    assert.ok(described.skipped.some(s => s.backend === 'ocr' && /description or a hint is for a model/.test(s.reason)), JSON.stringify(described.skipped))
    // An exact name is the tree's to settle, before any route.
    const exact = await session.intent(ALICE, { verb: 'click', window: 11, target: { exactName: 'Launch Demo' } })
    assert.equal(exact.sent, false)
    assert.equal(exact.triedBackends.includes('ocr'), false)
    assert.equal(desktop.reads.length, 0)
    assert.deepEqual(desktop.acts, [])

    // A click that went and was not confirmed is not sent again by another route.
    desktop.lines = [['Launch Demo', 100, 200, 120, 40]]
    desktop.onAct = () => { throw new ScreenRefusal('timeout', 'Clara Screen did not answer the act within 30 s', { retryable: false, detail: { reason: 'delivery_unknown', op: 'act' } }) }
    const lost = await session.intent(ALICE, { verb: 'click', window: 11, target: 'Launch Demo' })
    assert.equal(lost.ok, false)
    assert.equal(lost.sent, true)
    assert.deepEqual(lost.triedBackends, ['ax', 'ocr'])
    assert.match(lost.error?.message ?? '', /strategy "ocr"/)
    assert.equal(desktop.acts.length, 1)
    await session.close()

    // A caller who may not read the pixels gets no OCR: nothing is read and nothing is clicked.
    const denied = new Desktop(shot)
    denied.lines = [['Launch Demo', 100, 200, 120, 40]]
    const guarded = new DesktopSession({ registry: new CapabilityRegistry({ helper: denied }), policy: pixelsDenied })
    const refused = await guarded.intent(ALICE, { verb: 'click', window: 11, target: 'Launch Demo' })
    assert.equal(refused.ok, false)
    assert.equal(denied.reads.length, 0)
    assert.deepEqual(denied.acts, [])
    assert.equal(refused.attempts.find(a => a.backend === 'ocr')?.code, 'policy_denied')
    await guarded.close()
  } finally { done() }
})

test('within holds OCR, the decision model and the pointer model to the one container it names, and refuses when there is not one', async () => {
  const { shot, done } = scratch()
  const model = await systemOne(body => Object.keys(body.questions.target_ref?.criteria ?? {}).find(k => k.startsWith('e')) ?? 'none')
  try {
    const desktop = new Desktop(shot)
    desktop.tree = CARDS
    desktop.frames = { ...CARD_FRAMES }
    desktop.lines = CARD_LINES
    const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: desktop }) })

    // The same button in two cards: by OCR the read is cut to the card named, and the click lands in it.
    const milk = await session.intent(ALICE, { verb: 'click', window: 11, target: { name: 'Add to cart', within: 'Milk card' } })
    assert.equal(milk.ok, true, JSON.stringify(milk.error))
    assert.equal(milk.backendUsed, 'ocr')
    assert.deepEqual(desktop.reads.at(-1), { rect: CARD_FRAMES.e4 })
    assert.deepEqual(desktop.acts.at(-1)?.target, { point: { x: 500, y: 265 } })
    assert.equal((milk.detail?.ocr as { within?: string }).within, 'e4')

    // A scope that names both cards, none, or one outside the window ends the intent with nothing read or sent.
    desktop.acts = []
    desktop.reads = []
    const both = await session.intent(ALICE, { verb: 'click', window: 11, target: { name: 'Add to cart', within: 'card' } })
    assert.equal(both.error?.detail?.reason, 'scope_ambiguous')
    const none = await session.intent(ALICE, { verb: 'click', window: 11, strategy: 'ocr', target: { name: 'Add to cart', within: 'Bread card' } })
    assert.equal(none.error?.detail?.reason, 'scope_not_found')
    desktop.frames.e4 = { x: 0, y: 900, width: 400, height: 300 }
    const away = await session.intent(ALICE, { verb: 'click', window: 11, strategy: 'ocr', target: { name: 'Add to cart', within: { ref: 'e4' } } })
    assert.equal(away.error?.detail?.reason, 'scope_offscreen')
    desktop.frames.e4 = CARD_FRAMES.e4
    assert.deepEqual(desktop.reads, [])
    assert.deepEqual(desktop.acts, [])
    for (const result of [both, none, away]) assert.equal(result.sent, false)
    await session.close()

    // System One is shown the container alone: a picture cut to it, and only the elements inside it.
    const decided = new DesktopSession({ registry: new CapabilityRegistry({ helper: desktop, decision: model.decision }) })
    const picked = await decided.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'the milk carton picture', within: { ref: 'e4' } } })
    assert.equal(picked.ok, true, JSON.stringify(picked.error))
    assert.equal(picked.detail?.decision?.ref, 'e5')
    assert.deepEqual(desktop.captures.at(-1), { rect: CARD_FRAMES.e4 })
    const offered = Object.keys(model.seen.at(-1)?.questions.target_ref?.criteria ?? {})
    assert.deepEqual(offered.filter(k => k.startsWith('e')), ['e5', 'e6'])
    await decided.close()

    // The pointer model gets the container as its region of interest, or the part of the caller's own it shares.
    let ran = 0
    const vla = { configured: true, health: async () => ({ available: true }), runSequence: async (surface: { close?(): Promise<void> }, instructions: string[]) => { ran++; return instructions.map(instruction => ({ ok: true, instruction, outcome: 'complete' })) } }
    const pointed = new DesktopSession({ registry: new CapabilityRegistry({ helper: new Desktop(shot, {}), vla: vla as never }) })
    const helper = (pointed as unknown as { registry: { helper: { port: Desktop } } }).registry.helper.port
    helper.tree = CARDS
    helper.frames = { ...CARD_FRAMES }
    const scoped = await pointed.intent(ALICE, { verb: 'click', window: 11, strategy: 'vla', target: { name: 'Add to cart', within: 'Milk card' } })
    assert.equal(scoped.ok, true, JSON.stringify(scoped.error))
    assert.deepEqual(helper.streams.at(-1), { roi: CARD_FRAMES.e4 })
    await pointed.intent(ALICE, { verb: 'click', window: 11, strategy: 'vla', target: { name: 'Add to cart', within: 'Milk card' }, roi: { x: 300, y: 100, width: 300, height: 100 } })
    assert.deepEqual(helper.streams.at(-1), { roi: { x: 400, y: 100, width: 200, height: 100 } })
    const outside = await pointed.intent(ALICE, { verb: 'click', window: 11, strategy: 'vla', target: { name: 'Add to cart', within: 'Milk card' }, roi: { x: 0, y: 0, width: 100, height: 100 } })
    assert.equal(outside.error?.detail?.reason, 'roi_outside_scope')
    assert.equal(ran, 2)
    await pointed.close()
  } finally { await model.close(); done() }
})

test('System One resolves the target for click, set_field and choose, and the act goes as the tree route or a window event sends it', async () => {
  const { shot, done } = scratch()
  let pick = 'none'
  const model = await systemOne(() => pick)
  try {
    const desktop = new Desktop(shot)
    const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: desktop, decision: model.decision }) })
    const router = new IntentRouter(new CapabilityRegistry({ helper: desktop, decision: model.decision }))
    assert.deepEqual(router.plan({ verb: 'click' }), ['ax', 'cdp', 'ocr', 'decision', 'vla', 'window_event', 'foreground'])
    assert.deepEqual(router.plan({ verb: 'set_field' }), ['ax', 'cdp', 'decision', 'window_event', 'foreground'])
    assert.deepEqual(router.plan({ verb: 'choose' }), ['ax', 'decision', 'foreground'])

    // Click: OCR reads the words twice and does not guess. System One is offered both boxes and picks one point.
    desktop.lines = [['OK', 100, 200, 40, 20], ['OK', 300, 200, 40, 20]]
    pick = 'ocr_2'
    const clicked = await session.intent(ALICE, { verb: 'click', window: 11, target: 'OK' })
    assert.equal(clicked.ok, true, JSON.stringify(clicked.error))
    assert.equal(clicked.backendUsed, 'decision')
    assert.deepEqual(clicked.triedBackends, ['ax', 'ocr', 'decision'])
    assert.equal(clicked.detail?.decision?.source, 'ocr')
    assert.deepEqual(desktop.acts.map(a => [a.act, a.target]), [['click', { point: { x: 320, y: 210 } }]])
    assert.deepEqual(Object.keys(model.seen.at(-1)?.questions.target_ref?.criteria ?? {}).filter(k => k.startsWith('ocr')), ['ocr_1', 'ocr_2'])

    // set_field: no field of that name in the tree. System One picks the field, and the tree's own write fills it.
    desktop.tree = ['e1 AXWindow "Sign in"', '  e2 AXTextField ""', '  e3 AXButton "Continue"'].join('\n')
    desktop.acts = []
    pick = 'e2'
    const filled = await session.intent(ALICE, { verb: 'set_field', window: 11, target: 'Email address', text: 'a@example.com' })
    assert.equal(filled.ok, true, JSON.stringify(filled.error))
    assert.equal(filled.backendUsed, 'decision')
    assert.equal(filled.detail?.decision?.ref, 'e2')
    assert.deepEqual(desktop.acts.map(a => [a.act, a.target]), [['set_value', { ref: 'e2' }]])

    // choose: the same for a dropdown.
    desktop.tree = ['e1 AXWindow "Order"', '  e2 AXPopUpButton "" value="Medium"', '  e3 AXButton "Buy"'].join('\n')
    desktop.acts = []
    const chosen = await session.intent(ALICE, { verb: 'choose', window: 11, target: 'Size', text: 'Large' })
    assert.equal(chosen.ok, true, JSON.stringify(chosen.error))
    assert.equal(chosen.backendUsed, 'decision')
    assert.deepEqual(desktop.acts.map(a => [a.act, a.name, a.target]), [['action', 'choose', { ref: 'e2' }]])

    // A target the tree named is not handed to the model again when its act fails.
    desktop.tree = ['e1 AXWindow "Order"', '  e2 AXButton "Buy"'].join('\n')
    desktop.acts = []
    const asked = model.seen.length
    desktop.onAct = params => { if (params.act === 'press') throw new ScreenRefusal('unavailable', 'AXPress is not supported here (e2)', { retryable: false, detail: { helper: true, reason: 'unsupported_action' } }) }
    const named = await session.intent(ALICE, { verb: 'click', window: 11, target: 'Buy' })
    assert.ok(named.skipped.some(s => s.backend === 'decision' && /only resolves targets/.test(s.reason)), JSON.stringify(named.skipped))
    assert.equal(model.seen.length, asked)
    desktop.onAct = undefined
    await session.close()
  } finally { await model.close(); done() }
})

test('scroll_until looks for the text off the pixels where the tree is sparse, by OCR when pinned, and not at all without leave to read pixels', async () => {
  const { shot, done } = scratch()
  try {
    const run = async (options: { strategy?: 'ocr'; policy?: PolicyEngine; appearsAfter?: number; maxSteps?: number }) => {
      const desktop = new Desktop(shot)
      let scrolls = 0
      const page = () => scrolls >= (options.appearsAfter ?? Infinity) ? [['Target Row', 10, 300, 100, 20] as Row] : [[`Row ${scrolls}`, 10, 100, 80, 20] as Row]
      desktop.lines = page()
      desktop.onAct = params => { if (params.act === 'scroll') { scrolls++; desktop.lines = page() } }
      const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: desktop }), ...(options.policy ? { policy: options.policy } : {}) })
      const result = await session.intent(ALICE, { verb: 'scroll_until', window: 11, targetText: 'Target Row', maxSteps: options.maxSteps ?? 6, ...(options.strategy ? { strategy: options.strategy } : {}) })
      await session.close()
      return { result, desktop, scrolls }
    }
    // A canvas: the tree has nothing of it, and the text shows on the pixels after two steps.
    const found = await run({ appearsAfter: 2 })
    assert.equal(found.result.ok, true, JSON.stringify(found.result.error))
    assert.equal(found.result.backendUsed, 'window_event')
    assert.equal(found.result.detail?.via, 'ocr')
    assert.equal(found.result.detail?.steps, 2)
    // Pinned, the text is looked for by OCR alone.
    const pinned = await run({ strategy: 'ocr', appearsAfter: 1 })
    assert.equal(pinned.result.backendUsed, 'ocr')
    assert.equal(pinned.result.detail?.steps, 1)
    // The tree stays the same while the drawn text changes: the view is still moving, and the loop goes on to its last step.
    const moving = await run({ maxSteps: 4 })
    assert.equal(moving.result.error?.detail?.reason, 'max_steps')
    assert.equal(moving.scrolls, 4)
    // Without leave to read pixels nothing is read, and an unchanging tree is the end of the content.
    const blind = await run({ policy: pixelsDenied, appearsAfter: 1 })
    assert.equal(blind.result.ok, false)
    assert.equal(blind.result.error?.detail?.reason, 'end_reached')
    assert.equal(blind.desktop.reads.length, 0)
  } finally { done() }
})

test('review fixes: a scoped pointer model asks for the tree, a target the tree named is not re-aimed by OCR, and boxes System One declined stay the answer', async () => {
  const { shot, done } = scratch()
  const model = await systemOne(() => 'none')
  try {
    // 1. A pointer model held to a `within` reads the tree for its container: with observe.ax denied and pixels
    //    allowed, it is refused before any read, and no container's line reaches the caller.
    let ran = 0
    const vla = { configured: true, health: async () => ({ available: true }), runSequence: async (_surface: unknown, instructions: string[]) => { ran++; return instructions.map(instruction => ({ ok: true, instruction, outcome: 'complete' })) } }
    const noTree = new PolicyEngine({
      defaultProfile: 'no_tree',
      profiles: { no_tree: { name: 'no_tree', effects: { 'observe.metadata': 'allow', 'observe.ax': 'deny', 'observe.pixels': 'allow', 'act.background': 'allow', 'act.foreground': 'deny', 'act.sensitive': 'deny' } } },
    })
    const blind = new Desktop(shot, {})
    blind.tree = CARDS
    blind.frames = { ...CARD_FRAMES }
    const scoped = new DesktopSession({ registry: new CapabilityRegistry({ helper: blind, vla: vla as never }), policy: noTree })
    const refused = await scoped.intent(ALICE, { verb: 'click', window: 11, strategy: 'vla', target: { name: 'Add to cart', within: 'card' } })
    assert.equal(refused.ok, false)
    assert.equal(refused.error?.code, 'policy_denied')
    assert.equal(refused.sent, false)
    assert.equal(blind.treeReads, 0)
    assert.equal(ran, 0)
    assert.equal(JSON.stringify(refused).includes('Milk card'), false)
    // The refusal names the tree read as what was denied.
    assert.equal(refused.error?.detail?.matchedRule, 'profile:no_tree:observe.ax')
    await scoped.close()

    // 2. The tree named the button and its press was refused with nothing sent: the click goes to that element by a
    //    window event, and the same words drawn elsewhere are not read or clicked.
    const desktop = new Desktop(shot)
    desktop.tree = ['e1 AXWindow "Order"', '  e2 AXButton "Buy"'].join('\n')
    desktop.lines = [['Buy', 600, 500, 40, 20]]
    desktop.onAct = params => { if (params.act === 'press') throw new ScreenRefusal('unavailable', 'AXPress is not supported here (e2)', { retryable: false, detail: { helper: true, reason: 'unsupported_action' } }) }
    const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: desktop }) })
    const named = await session.intent(ALICE, { verb: 'click', window: 11, target: 'Buy' })
    assert.equal(named.ok, true, JSON.stringify(named.error))
    assert.equal(named.backendUsed, 'window_event')
    assert.ok(named.skipped.some(s => s.backend === 'ocr' && /accessibility tree named one element/.test(s.reason)), JSON.stringify(named.skipped))
    assert.deepEqual(desktop.acts.at(-1)?.target, { ref: 'e2' })
    assert.equal(desktop.reads.length, 0)
    await session.close()

    // 3. OCR reads the words twice and System One picks none: the boxes, with their points, are still the answer.
    const drawn = new Desktop(shot)
    drawn.lines = [['OK', 100, 200, 40, 20], ['OK', 300, 200, 40, 20]]
    const decided = new DesktopSession({ registry: new CapabilityRegistry({ helper: drawn, decision: model.decision }) })
    const asked = model.seen.length
    const declined = await decided.intent(ALICE, { verb: 'click', window: 11, target: 'OK' })
    assert.equal(declined.ok, false)
    assert.equal(declined.sent, false)
    assert.ok(declined.triedBackends.includes('decision'))
    assert.equal(model.seen.length, asked + 1)
    assert.equal(declined.error?.detail?.reason, 'target_ambiguous')
    const candidates = declined.error?.detail?.candidates as string[]
    assert.equal(candidates.length, 2)
    assert.match(candidates[0]!, /point=\(120,210\)/)
    assert.match(candidates[1]!, /point=\(320,210\)/)
    assert.equal(declined.error?.detail?.decision?.choice, 'none')
    assert.deepEqual(drawn.acts, [])
    await decided.close()
  } finally { await model.close(); done() }
})
