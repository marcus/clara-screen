import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CapabilityRegistry } from '../src/capabilities/registry.ts'
import { DesktopSession } from '../src/router/session.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import type { ApprovalRequest, AuditEntry, Effect, HelperPort, TargetFacts, PolicyConfig } from '../src/index.ts'

const caller = { id: 'fixture', name: 'Test' }
const press = { window: 1, act: 'press', target: { ref: 'e1' } } as const

function fixture(effect: Effect | 'act.sensitive' | undefined, config: PolicyConfig = {}, active = false, bundle = 'example.test') {
  const state = {
    ref: 'e1', label: 'Send', generation: 1, missing: false, secure: false, host: 'example.test', approvals: [] as ApprovalRequest[],
    classified: [] as TargetFacts[], audit: [] as AuditEntry[], trail: [] as AuditEntry[], change: () => {},
    reads: [] as Record<string, unknown>[], acts: [] as Record<string, unknown>[],
  }
  const helper: HelperPort = {
    state: () => ({ connected: true, socket: 'fixture', hello: { grants: { ax: true, screen: false }, armed: true } }),
    onEvent: () => () => {},
    async request(op, fields = {}) {
      const window = { window: 1, pid: 2, bundle, frame: { x: 0, y: 0, width: 100, height: 80 } }
      if (op === 'window_info') return { window }
      if (op === 'windows') return { windows: [window] }
      if (op === 'ax_tree') return { window: 1, generation: 1, refs: 1, unique_ref: 'e1', text: 'e1 AXMenuItem "Send"' }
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
      if (op === 'act') {
        state.acts.push(fields)
        return { acted: { role: 'menuItem', label: state.label } }
      }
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
  // `audit` is the engine's trail of decisions, `trail` the session's trail of what was done.
  const audit = { record(entry: AuditEntry) { state.trail.push(entry) } }
  return Object.assign(state, { session: new DesktopSession({ registry: new CapabilityRegistry({ helper }), policy, audit, userActive: () => active }) })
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

test('an act line names its target in an ordinary session and holds no screen text in a guarded one', async () => {
  const byName = { window: 1, act: 'press', target: { exactName: 'Send', role: 'AXMenuItem' }, targetDescription: 'sample' } as const
  const lines = (f: ReturnType<typeof fixture>) => f.trail.filter(e => e.event === 'screen.act').map(e => e.detail)
  const open = fixture(undefined)
  await open.session.act(caller, byName)
  assert.deepEqual(lines(open), [{ window: 1, act: 'press', methodUsed: 'auto', target: { exactName: 'Send', role: 'AXMenuItem' }, acted: { role: 'menuItem', label: 'Send' } }])
  // An exact name is a label too: one that reads like a path is recorded as `true`.
  await open.session.act(caller, { window: 1, act: 'press', target: { exactName: '~/Desktop/Tax Return 2025.pdf', role: 'AXMenuItem' } })
  assert.deepEqual(lines(open).at(-1)?.target, { exactName: true, role: 'AXMenuItem' })
  await open.session.close()

  // With a classifier the facts stay out of the trail, and so does everything else that names what is on screen.
  const f = fixture('allow')
  await f.session.act(caller, byName)
  await f.session.act(caller, { window: 1, act: 'set_value', target: { ref: 'e1' }, text: 'sample\n' })
  await f.session.act(caller, { window: 1, act: 'click', target: { point: { x: 5, y: 6 } } })
  await f.session.act(caller, { window: 1, act: 'keys', keys: ['command+s', 's'] })
  assert.equal(f.classified.length, 4)
  assert.deepEqual(lines(f), [
    { window: 1, act: 'press', methodUsed: 'auto', target: { exactName: true } },
    { window: 1, act: 'set_value', methodUsed: 'auto', target: { ref: 'e1' }, textLength: 7 },
    { window: 1, act: 'click', methodUsed: 'auto', target: { point: { x: 5, y: 6 } } },
    { window: 1, act: 'keys', methodUsed: 'auto', keys: ['cmd+s', 'char'] },
  ])
  assert.doesNotMatch(JSON.stringify(f.trail), /Send|Compose|sample|MenuItem|Envelope/i)
  await f.session.close()
})

test('target facts still take a label that the audit leaves out for reading like an address', async () => {
  // The audit applies a wider test than the one target facts refuse on. A guarded session acts on these as before.
  for (const label of ['token=abc123', 'Day/Week/Month', 'Desktop/Tax Return 2025.pdf', 'mailto:alex@bakery.example', '~/Desktop']) {
    const f = fixture('allow')
    f.label = label
    await f.session.act(caller, press)
    assert.equal(f.classified[0]?.label, label)
    assert.equal(f.acts.length, 1)
    await f.session.close()
  }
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

test('a system prompt window stays sensitive whatever the classifier returns', async () => {
  const CONSENT = 'com.apple.UserNotificationCenter'
  // The classifier sees an ordinary control and allows it. The window is one of the system's own prompts, so the
  // session still asks about act.sensitive, with the same facts the classifier saw.
  const f = fixture('allow', {}, false, CONSENT)
  await f.session.act(caller, press)
  assert.deepEqual(f.approvals.map(a => [a.actionClass, a.bundle, a.facts?.label]), [['act.sensitive', CONSENT, 'Send']])
  assert.equal(f.classified.length > 0, true)
  assert.equal(f.acts.length, 1)
  await f.session.close()
  // The same control in an ordinary app is not asked about.
  const ordinary = fixture('allow')
  await ordinary.session.act(caller, press)
  assert.deepEqual([ordinary.approvals.length, ordinary.acts.length], [0, 1])
  await ordinary.session.close()
  // A profile that denies sensitive acts refuses before the prompt is described or classified.
  const strict = fixture('allow', { defaultProfile: 'strict', profiles: { strict: { name: 'strict', effects: {
    'act.background': 'allow', 'act.foreground': 'allow', 'act.sensitive': 'deny',
    'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow',
  } } } }, false, CONSENT)
  await assert.rejects(strict.session.act(caller, press), { code: 'policy_denied' })
  assert.deepEqual([strict.reads.length, strict.classified.length, strict.acts.length], [0, 0, 0])
  await strict.session.close()
  // A profile that allows them asks nobody, as before.
  const unattended = fixture('allow', { defaultProfile: 'unattended' }, false, CONSENT)
  await unattended.session.act(caller, press)
  assert.deepEqual([unattended.approvals.length, unattended.acts.length], [0, 1])
  await unattended.session.close()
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
