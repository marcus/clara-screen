import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CapabilityRegistry } from '../src/capabilities/registry.ts'
import { DesktopSession } from '../src/router/session.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import type { ApprovalRequest, AuditEntry, Effect, HelperPort, TargetFacts, PolicyConfig } from '../src/index.ts'

const caller = { id: 'fixture', name: 'Test' }
const press = { window: 1, act: 'press', target: { ref: 'e1' } } as const

function fixture(effect: Effect | 'act.sensitive' | undefined, config: PolicyConfig = {}, active = false) {
  const state = {
    ref: 'e1', label: 'Send', generation: 1, missing: false, secure: false, host: 'example.test', approvals: [] as ApprovalRequest[],
    classified: [] as TargetFacts[], audit: [] as AuditEntry[], change: () => {},
    reads: [] as Record<string, unknown>[], acts: [] as Record<string, unknown>[],
    /** Elements a read leaves outside the visible part of the window: the named target is then found only past it. */
    outside: 0, trees: [] as Record<string, unknown>[],
  }
  const helper: HelperPort = {
    state: () => ({ connected: true, socket: 'fixture', hello: { grants: { ax: true, screen: false }, armed: true, capabilities: { ax_offscreen: true } } }),
    onEvent: () => () => {},
    async request(op, fields = {}) {
      const window = { window: 1, pid: 2, bundle: 'example.test', frame: { x: 0, y: 0, width: 100, height: 80 } }
      if (op === 'window_info') return { window }
      if (op === 'windows') return { windows: [window] }
      if (op === 'ax_tree') {
        state.trees.push(fields)
        if (state.outside && !fields.offscreen) return { window: 1, generation: 1, refs: 0, text: '', offscreen: state.outside }
        return { window: 1, generation: 1, refs: 1, unique_ref: 'e1', text: `e1 AXMenuItem "Send"${state.outside ? ' offscreen' : ''}` }
      }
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
      if (op === 'window_manage') {
        state.acts.push(fields)
        return { window: 1, action: fields.action, closed: fields.action === 'close', minimized: fields.action === 'minimize' }
      }
      if (op === 'act') state.acts.push(fields)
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

test('an exact name is the same element to an act, an intent and the classifier, and several reach none of them', async () => {
  const f = fixture('prompt')
  const target = { exactName: 'Send' }
  const act = await f.session.act(caller, { window: 1, act: 'press', target })
  const intent = await f.session.intent(caller, { window: 1, verb: 'click', target })
  assert.deepEqual([act.found, intent.ok, intent.backendUsed, intent.detail?.ref], [{ ref: 'e1', line: 'e1 AXMenuItem "Send"' }, true, 'ax', 'e1'])
  assert.deepEqual(f.approvals.map(a => [a.facts?.act, a.facts?.ref, a.facts?.label]), [['press', 'e1', 'Send'], ['press', 'e1', 'Send']])
  assert.deepEqual(f.acts.map(a => a.target), [{ ref: 'e1' }, { ref: 'e1' }])
  // Two elements with the name: neither is described to the host, approved or pressed, by either way in.
  const port = f.session.registry.helper!.port, read = port.request.bind(port)
  port.request = async (op, fields) => op === 'ax_tree' ? { window: 1, generation: 1, refs: 2, text: 'e1 AXMenuItem "Send"\ne2 AXButton "Send"' } : read(op, fields)
  const before = [f.reads.length, f.classified.length, f.approvals.length, f.acts.length]
  await assert.rejects(f.session.act(caller, { window: 1, act: 'press', target }), { code: 'stale_ref', detail: { window: 1, matches: 2, truncated: false, candidates: ['e1 AXMenuItem "Send"', 'e2 AXButton "Send"'] } })
  const several = await f.session.intent(caller, { window: 1, verb: 'click', target })
  assert.deepEqual([several.ok, several.error?.code, several.error?.detail], [false, 'not_found', { matches: 2, truncated: false, candidates: ['e1 AXMenuItem "Send"', 'e2 AXButton "Send"'] }])
  assert.deepEqual([f.reads.length, f.classified.length, f.approvals.length, f.acts.length], before)
  assert.doesNotMatch(JSON.stringify(f.audit), /Send/)
  await f.session.close()
})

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

test('a named target found past the visible part is approved and acted on where it is: no scroll is added to what was asked', async () => {
  const f = fixture('prompt')
  f.outside = 4
  const result = await f.session.act(caller, { window: 1, act: 'press', target: { exactName: 'Send' } })
  assert.deepEqual(f.trees.map(t => t.offscreen ?? false), [false, true], 'one more read, past the visible part')
  assert.deepEqual([result.offscreen, result.scrolledIntoView], [true, false])
  assert.equal(f.approvals.length, 1, 'one approval, for the press')
  assert.deepEqual(f.acts.map(a => a.act), ['press'])
  // A check on that target reads where the act found it, so a press that was delivered is not called a failure.
  const checked = await f.session.act(caller, { window: 1, act: 'press', target: { exactName: 'Send' }, expect: { ax: { exists: true }, waitMs: 0 } })
  assert.deepEqual([checked.ok, checked.verification?.outcome, checked.scrolledIntoView], [true, 'verified', false])
  assert.equal(f.trees.at(-1)!.offscreen, true)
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

test('a guarded delivery states the same app rules as every other request', async () => {
  const f = fixture('allow', { bundles: { 'com.example.*': 'hidden', 'com.example.Notes': 'look' } })
  await f.session.act(caller, press)
  assert.equal(f.reads.length, 2)
  assert.equal(f.acts.length, 1)
  for (const sent of [...f.reads, ...f.acts]) {
    assert.deepEqual(sent.visible_bundles, ['com.example.Notes'])
    assert.ok((sent.hidden_bundles as string[]).includes('com.example.*') && (sent.hidden_bundles as string[]).includes('com.1password.*'))
  }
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

test('a window close is refused under a classifier, and minimize and restore stay with window geometry', async () => {
  for (const effect of ['allow', 'prompt', 'act.sensitive', 'deny'] as const) {
    const f = fixture(effect)
    // The helper presses the close button itself: it is never described, so nothing could be classified or pinned.
    await assert.rejects(f.session.windowAction(caller, { window: 1, action: 'close' }),
      { code: 'policy_denied', message: 'Target policy requires a native action with live facts' })
    assert.deepEqual([f.acts, f.reads, f.classified, f.approvals, f.session.leases.all()], [[], [], [], [], []], effect)
    // Nothing is pressed to minimize or restore a window.
    assert.equal((await f.session.windowAction(caller, { window: 1, action: 'minimize' })).ok, true, effect)
    assert.equal((await f.session.windowAction(caller, { window: 1, action: 'restore' })).ok, true, effect)
    assert.deepEqual([f.acts.map(a => a.action), f.reads, f.classified], [['minimize', 'restore'], [], []], effect)
    await f.session.close()
  }
  // A rule that denies outright answers first, as it does for an act.
  const hidden = fixture('allow', { bundles: { 'example.test': 'hidden' } })
  await assert.rejects(hidden.session.windowAction(caller, { window: 1, action: 'close' }), { code: 'hidden_app' })
  const looking = fixture('allow', { bundles: { 'example.test': 'look' } })
  await assert.rejects(looking.session.windowAction(caller, { window: 1, action: 'close' }), { code: 'look_only' })
  // With no classifier a close is a background act under the bundle and profile policy.
  const plain = fixture(undefined)
  assert.equal((await plain.session.windowAction(caller, { window: 1, action: 'close' })).closed, true)
  assert.deepEqual(plain.acts.map(a => a.action), ['close'])
  for (const f of [hidden, looking, plain]) await f.session.close()
})
