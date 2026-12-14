import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CapabilityRegistry } from '../src/capabilities/registry.ts'
import { DesktopSession } from '../src/router/session.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import type { ApprovalRequest, AuditEntry, Effect, HelperEvent, HelperPort, TargetFacts, PolicyConfig } from '../src/index.ts'

const caller = { id: 'fixture', name: 'Test' }
const press = { window: 1, act: 'press', target: { ref: 'e1' } } as const

function fixture(effect: Effect | 'act.sensitive' | undefined, config: PolicyConfig = {}, active = false) {
  const state = {
    ref: 'e1', label: 'Send', generation: 1, missing: false, secure: false, host: 'example.test', approvals: [] as ApprovalRequest[],
    classified: [] as TargetFacts[], audit: [] as AuditEntry[], change: () => {},
    reads: [] as Record<string, unknown>[], acts: [] as Record<string, unknown>[], leases: [] as Record<string, unknown>[],
    emit: (_event: HelperEvent): void => {},
    tree: undefined as (() => string) | undefined,
  }
  const helper: HelperPort = {
    state: () => ({ connected: true, socket: 'fixture', hello: { grants: { ax: true, screen: false }, armed: true } }),
    onEvent: listener => { state.emit = listener; return () => {} },
    async request(op, fields = {}) {
      const window = { window: 1, pid: 2, bundle: 'example.test', frame: { x: 0, y: 0, width: 100, height: 80 } }
      if (op === 'window_info') return { window }
      if (op === 'windows') return { windows: [window] }
      if (op === 'ax_tree') return { window: 1, generation: 1, refs: 1, unique_ref: 'e1', text: state.tree?.() ?? 'e1 AXMenuItem "Send"' }
      if (op === 'describe') {
        state.reads.push(fields)
        if (state.missing) return {}
        return { window: 1, pid: 2, bundle: window.bundle, generation: state.generation, title: 'Compose',
          ...(state.secure ? { role: 'AXSecureTextField', label: '', secure: true } :
            { role: 'AXMenuItem', label: state.label, secure: false, menuPath: ['File', state.label] }),
          ...(fields.target && 'point' in (fields.target as object) ? { pointLabels: ['Envelope', 'Send'] } : {}),
          ...(fields.act === 'keys' ? { keys: fields.keys?.toString() === 'cmd+c' ? ['cmd+c'] : ['cmd+s'] } : {}), ref: state.ref,
          browserHost: state.host, value: 'omitted' }
      }
      if (op === 'clipboard') {
        state.acts.push(fields)
        return { text: 'selection', restoration: 'restored', clipboard_changed: true }
      }
      if (op === 'act') state.acts.push(fields)
      if (op === 'lease_set') state.leases.push(fields)
      return {}
    },
  }
  const policy = new PolicyEngine(config, {
    classify: effect === undefined ? undefined : facts => { state.classified.push(facts); return effect },
    approvals: { async requestApproval(request) {
      state.approvals.push(request)
      state.change()
      return { approved: true, reason: 'Send' }
    } },
    audit: { record(entry) { state.audit.push(entry) } },
  })
  return Object.assign(state, { session: new DesktopSession({ registry: new CapabilityRegistry({ helper }), policy, userActive: () => active }) })
}

test('Send by exact name in a batch exposes only facts to approval and pins delivery', async () => {
  const f = fixture('prompt')
  await f.session.withForegroundHold(caller, () => f.session.act(caller, {
    window: 1, act: 'set_value', target: { exactName: 'Send' }, text: 'sample\n', targetDescription: 'sample',
  }))
  assert.equal(f.approvals.length, 1)
  const facts = f.approvals[0]?.facts
  assert.equal(facts?.label, 'Send')
  assert.equal(facts?.textLength, 7)
  assert.equal(facts?.hasNewline, true)
  assert.equal(facts?.browserHost, 'example.test')
  assert.doesNotMatch(JSON.stringify([f.reads, f.approvals, f.classified]), /sample|omitted/)
  assert.doesNotMatch(JSON.stringify(f.audit), /Send|Compose|sample/)
  assert.equal(f.acts[0]?.generation, 1)
  await f.session.close()
})

test('menu denial is terminal across routes', async () => {
  const f = fixture('deny')
  const result = await f.session.intent(caller, { window: 1, verb: 'menu', path: ['Send'] })
  assert.equal(result.error?.code, 'policy_denied')
  assert.deepEqual(f.classified[0]?.menuPath, ['File', 'Send'])
  assert.equal(f.acts.length, 0)
  assert.equal(f.classified.length, 1)
  await f.session.close()
})

test('hidden windows never reach describe', async () => {
  const f = fixture('allow', { bundles: { 'example.test': 'hidden' } })
  await assert.rejects(f.session.act(caller, press), { code: 'hidden_app' })
  assert.equal(f.reads.length, 0)
  await f.session.close()
})

test('missing describe and changed targets refuse before act', async () => {
  for (const change of ['missing', 'generation', 'ref', 'label']) {
    const f = fixture('prompt')
    f.missing = change === 'missing'
    f.change = () => {
      if (change === 'generation') f.generation++
      else if (change === 'ref') f.ref = 'e2'
      else f.label = 'Delete'
    }
    await assert.rejects(f.session.act(caller, press))
    assert.equal(f.approvals.length, f.missing ? 0 : 1)
    assert.equal(f.acts.length, 0)
    await f.session.close()
  }
})

test('an AX denial prevents description and approval', async () => {
  const f = fixture('prompt', { defaultProfile: 'limited', profiles: { limited: { name: 'limited', effects: {
    'act.background': 'allow', 'act.foreground': 'allow', 'act.sensitive': 'prompt',
    'observe.metadata': 'allow', 'observe.ax': 'deny', 'observe.pixels': 'deny',
  } } } })
  await assert.rejects(f.session.act(caller, press), { code: 'policy_denied' })
  assert.equal(f.reads.length, 0)
  assert.equal(f.approvals.length, 0)
  await f.session.close()
})

test('allow preserves the bundle prompt and passes only canonical key names and menu path', async () => {
  const f = fixture('allow', { bundles: { 'example.test': 'prompt' } })
  await f.session.act(caller, { window: 1, act: 'keys', keys: ['command+s'] })
  assert.deepEqual(f.approvals[0]?.facts?.keys, ['cmd+s'])
  assert.deepEqual(f.approvals[0]?.facts?.menuPath, ['File', 'Send'])
  assert.equal(f.acts.length, 1)
  await f.session.close()
})

test('secure targets keep sensitive and foreground gates', async () => {
  const f = fixture('allow', {}, true)
  f.secure = true
  await f.session.act(caller, press)
  assert.equal(f.approvals[0]?.actionClass, 'act.sensitive')
  assert.equal(f.approvals[0]?.facts?.secure, true)
  await assert.rejects(f.session.act(caller, { ...press, method: 'foreground' }), { code: 'user_active' })
  assert.equal(f.acts.length, 1)
  await f.session.close()
})

test('a full URL or an opaque delivery cannot bypass classification', async () => {
  const f = fixture('allow')
  f.host = 'https://example.test/path'
  await assert.rejects(f.session.act(caller, press), { code: 'policy_denied' })
  await assert.rejects(f.session.act(caller, { ...press, method: 'cdp' }), { code: 'policy_denied' })
  assert.equal(f.classified.length, 0)
  assert.equal(f.acts.length, 0)
  await f.session.close()
})

test('no classifier keeps the original delivery path with an older helper', async () => {
  const f = fixture(undefined)
  f.missing = true
  await f.session.act(caller, press)
  assert.equal(f.reads.length, 0)
  assert.equal(f.acts.length, 1)
  assert.equal(f.acts[0]?.expected_facts, undefined)
  await f.session.close()
})

test('point labels and a sensitive classification reach the approval handler', async () => {
  const f = fixture('act.sensitive')
  await f.session.act(caller, { window: 1, act: 'click', target: { point: { x: 4, y: 4 } } })
  assert.equal(f.approvals.length, 1)
  assert.equal(f.approvals[0]?.actionClass, 'act.sensitive')
  assert.deepEqual(f.approvals[0]?.facts?.pointLabels, ['Envelope', 'Send'])
  assert.equal(f.acts.length, 1)
  await f.session.close()
})

test('a click in picture pixels is described, approved and sent at one window point, and a stale picture is refused before describe', async () => {
  const f = fixture('act.sensitive')
  // A picture of the 100 by 80 point window at 2 pixels a point, as a look would have recorded it a second ago.
  f.session.shots.add({ id: 'shot_a', caller: caller.id, kind: 'window', window: 1, frame: { x: 0, y: 0, width: 100, height: 80 }, scale: 2, size: { width: 200, height: 160 }, at: Date.now() - 1_000 })
  const click = { window: 1, act: 'click', target: { shot: 'shot_a', x: 50, y: 40 } } as const
  await f.session.act(caller, click)
  // The pixel became a window point once, before the facts were read: the facts, the approval and the click are about that point.
  const point = { point: { x: 25, y: 20 } }
  assert.deepEqual(f.reads.map(r => r.target), [point, point])
  assert.deepEqual([f.approvals.length, f.approvals[0]?.facts?.pointLabels, f.acts.map(a => a.target)], [1, ['Envelope', 'Send'], [point]])
  // The owner uses the window. The picture is refused before anything is described, so nobody is asked about a click that cannot be sent.
  f.emit({ event: 'user_input', kind: 'scroll', window: 1, pid: 2 })
  await assert.rejects(f.session.act(caller, click), { code: 'stale_shot' })
  assert.deepEqual([f.reads.length, f.approvals.length, f.acts.length], [2, 1, 1])
  // A window point is not the picture's, and goes through as before.
  await f.session.act(caller, { window: 1, act: 'click', target: point })
  assert.deepEqual([f.reads.length, f.approvals.length, f.acts.length], [4, 2, 2])
  // The owner uses the window while the approval is up. The yes was for a picture that no longer holds: nothing is sent.
  // A new picture, taken after his earlier input and a moment before the next.
  await new Promise(r => setTimeout(r, 5))
  f.session.shots.add({ id: 'shot_b', caller: caller.id, kind: 'window', window: 1, frame: { x: 0, y: 0, width: 100, height: 80 }, scale: 2, size: { width: 200, height: 160 }, at: Date.now() - 2 })
  f.change = () => f.emit({ event: 'user_input', kind: 'scroll', window: 1, pid: 2 })
  await assert.rejects(f.session.act(caller, { ...click, target: { shot: 'shot_b', x: 50, y: 40 } }), { code: 'stale_shot' })
  assert.deepEqual([f.approvals.length, f.acts.length], [3, 2])
  // An intent is held to the same, and tries no other route with that picture.
  await new Promise(r => setTimeout(r, 5))
  f.session.shots.add({ id: 'shot_c', caller: caller.id, kind: 'window', window: 1, frame: { x: 0, y: 0, width: 100, height: 80 }, scale: 2, size: { width: 200, height: 160 }, at: Date.now() - 2 })
  const intent = await f.session.intent(caller, { verb: 'click', window: 1, target: { shotPoint: { shot: 'shot_c', x: 50, y: 40 } } })
  assert.deepEqual([intent.ok, intent.error?.code, intent.attempts.length, f.approvals.length, f.acts.length], [false, 'stale_shot', 1, 4, 2])
  await f.session.close()
})

test('under a classifier a picture that went stale during the question is refused before the foreground is asked for', async () => {
  const f = fixture('act.sensitive')
  const foreground = () => f.leases.filter(l => l.foreground === true).length
  const picture = (id: string) => f.session.shots.add({ id, caller: caller.id, kind: 'window', window: 1, frame: { x: 0, y: 0, width: 100, height: 80 }, scale: 2, size: { width: 200, height: 160 }, at: Date.now() - 2 })
  const click = (shot: string) => f.session.act(caller, { window: 1, act: 'click', target: { shot, x: 50, y: 40 }, method: 'foreground' })
  // With nobody touching the window, the foreground is asked for after the yes, and the click goes out.
  picture('shot_a')
  await click('shot_a')
  assert.deepEqual([f.approvals.length, foreground(), f.acts.length], [1, 1, 1])
  // The owner scrolls the window while the question is up: the helper is not asked for the foreground at all.
  await new Promise(r => setTimeout(r, 5))
  picture('shot_b')
  f.change = () => f.emit({ event: 'user_input', kind: 'scroll', window: 1, pid: 2 })
  await assert.rejects(click('shot_b'), { code: 'stale_shot' })
  assert.deepEqual([f.approvals.length, foreground(), f.acts.length], [2, 1, 1])
  // An intent is held to the same.
  await new Promise(r => setTimeout(r, 5))
  picture('shot_c')
  const intent = await f.session.intent(caller, { verb: 'click', window: 1, target: { shotPoint: { shot: 'shot_c', x: 50, y: 40 } }, strategy: 'foreground' })
  assert.deepEqual([intent.ok, intent.error?.code, f.approvals.length, foreground(), f.acts.length], [false, 'stale_shot', 3, 1, 1])
  await f.session.close()
})

test('under a classifier a scroll_until goes on by the container it took from a picture, step after step, and the picture is stale for the call after', async () => {
  for (const strategy of [undefined, 'foreground'] as const) {
    const f = fixture('allow')
    // "Sailing 40" comes into view after three scroll steps.
    f.tree = () => ['e1 AXWindow "Sailings"', `  e8 AXStaticText "Sailing ${f.acts.length + 1}"`, ...(f.acts.length >= 3 ? ['  e9 AXStaticText "Sailing 40"'] : [])].join('\n')
    f.session.shots.add({ id: 'shot_a', caller: caller.id, kind: 'window', window: 1, frame: { x: 0, y: 0, width: 100, height: 80 }, scale: 2, size: { width: 200, height: 160 }, at: Date.now() - 1_000 })
    const container = { shotPoint: { shot: 'shot_a', x: 50, y: 40 } }
    const result = await f.session.intent(caller, { verb: 'scroll_until', window: 1, targetText: 'Sailing 40', container, ...(strategy ? { strategy } : {}) })
    // Every step is described, checked and sent by itself, at the point the picture gave when the intent began.
    const method = strategy ?? 'event', point = { point: { x: 25, y: 20 } }
    assert.deepEqual([result.ok, result.backendUsed, result.detail?.steps, result.error?.code], [true, strategy ?? 'window_event', 3, undefined])
    assert.deepEqual(f.acts.map(a => [a.act, a.method, a.target]), Array(3).fill(['scroll', method, point]))
    assert.equal(f.reads.length, 6)
    // Its scrolling made the picture stale for what comes next.
    await assert.rejects(f.session.act(caller, { window: 1, act: 'click', target: { shot: 'shot_a', x: 50, y: 40 } }), { code: 'stale_shot', message: /^your own scroll moved the content of window 1 after shot shot_a/ })
    const again = await f.session.intent(caller, { verb: 'scroll_until', window: 1, targetText: 'Sailing 99', container })
    assert.deepEqual([again.ok, again.error?.code, f.acts.length, f.reads.length], [false, 'stale_shot', 3, 6])
    await f.session.close()
  }
})

test('sensitive classification preserves foreground refusal and unattended profile rules', async () => {
  const f = fixture('act.sensitive', {}, true)
  await assert.rejects(f.session.act(caller, { ...press, method: 'foreground' }), { code: 'user_active' })
  assert.equal(f.acts.length, 0)
  await f.session.close()
  const unattended = fixture('act.sensitive', { defaultProfile: 'unattended' })
  await unattended.session.act(caller, press)
  assert.equal(unattended.approvals.length, 0)
  assert.equal(unattended.acts.length, 1)
  await unattended.session.close()
})

test('scoped Copy checks the fixed shortcut and binds approved facts to the clipboard transaction', async () => {
  const f = fixture('prompt', { defaultProfile: 'unattended' })
  const result = await f.session.clipboard(caller, { action: 'copy', window: 1 })
  assert.equal(result.text, 'selection')
  assert.deepEqual(f.approvals[0]?.facts?.keys, ['cmd+c'])
  assert.equal(f.acts.length, 1)
  assert.equal(f.acts[0]?.action, 'copy')
  assert.equal(f.acts[0]?.generation, 1)
  assert.ok(f.acts[0]?.expected_facts)
  assert.ok(f.acts[0]?.lease)
  await f.session.close()
})

test('a classifier refusal or changed target prevents scoped Copy before any clipboard transaction', async () => {
  for (const effect of ['deny', 'prompt'] as const) {
    const f = fixture(effect, { defaultProfile: 'unattended' })
    f.change = () => { f.generation++ }
    await assert.rejects(f.session.clipboard(caller, { action: 'copy', window: 1 }),
      { code: effect === 'deny' ? 'policy_denied' : 'stale_generation' })
    assert.equal(f.acts.length, 0)
    await f.session.close()
  }
})
