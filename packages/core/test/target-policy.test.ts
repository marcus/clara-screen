import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CapabilityRegistry } from '../src/capabilities/registry.ts'
import { DesktopSession } from '../src/router/session.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import type { ApprovalRequest, AuditEntry, Effect, HelperPort, TargetFacts, PolicyConfig } from '../src/index.ts'
import { describeMenuItem, readMenuBar } from './menu-bar.ts'

const caller = { id: 'fixture', name: 'Test' }
const press = { window: 1, act: 'press', target: { ref: 'e1' } } as const

function fixture(effect: Effect | 'act.sensitive' | undefined, config: PolicyConfig = {}, active = false) {
  const state = {
    ref: 'e1', label: 'Send', generation: 1, missing: false, secure: false, host: 'example.test', approvals: [] as ApprovalRequest[],
    classified: [] as TargetFacts[], audit: [] as AuditEntry[], change: () => {},
    reads: [] as Record<string, unknown>[], acts: [] as Record<string, unknown>[],
  }
  const helper: HelperPort = {
    state: () => ({ connected: true, socket: 'fixture', hello: { grants: { ax: true, screen: false }, armed: true } }),
    onEvent: () => () => {},
    async request(op, fields = {}) {
      const window = { window: 1, pid: 2, bundle: 'example.test', frame: { x: 0, y: 0, width: 100, height: 80 } }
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

test('choose shows the host the control and the option as the caller wrote it, and takes no option text that is not one line', async () => {
  const choose = { window: 1, act: 'action', name: 'choose', target: { ref: 'e1' }, text: 'Delete account' } as const
  const f = fixture('prompt')
  await f.session.act(caller, choose)
  const facts = f.approvals[0]?.facts
  assert.deepEqual([facts?.act, facts?.action, facts?.option, facts?.label, facts?.ref], ['action', 'choose', 'Delete account', 'Send', 'e1'])
  assert.equal(f.classified[0]?.option, 'Delete account')
  assert.equal(f.reads[0]?.text, 'Delete account', 'the helper checks the same text it will be sent')
  // The option is the request's own word, bound by the request: the helper compares what it reads from the screen.
  assert.deepEqual([f.acts[0]?.text, f.acts[0]?.name, 'option' in (f.acts[0]?.expected_facts as object)], ['Delete account', 'choose', false])
  assert.doesNotMatch(JSON.stringify(f.audit), /Delete account|Send|Compose/)

  const intent = fixture('deny')
  const refused = await intent.session.intent(caller, { window: 1, verb: 'choose', target: { ref: 'e1' }, text: 'Delete account' })
  assert.deepEqual([refused.error?.code, intent.classified[0]?.option, intent.acts.length, intent.classified.length], ['policy_denied', 'Delete account', 0, 1])

  // Other semantic verbs say nothing of an option, and one written another way is still choose.
  const other = fixture('allow')
  await other.session.act(caller, { window: 1, act: 'action', name: 'expand', target: { ref: 'e1' } })
  assert.deepEqual([other.classified[0]?.action, 'option' in other.classified[0]!], ['expand', false])
  await other.session.act(caller, { ...choose, name: 'Choose' })
  assert.equal(other.classified[1]?.option, 'Delete account')

  // Option text is text, whatever characters it holds. It is the caller's own word and not read from the screen, so
  // nothing in it is taken for a URL or a path, and nothing in it is split.
  const accented = String.fromCharCode(0xe9)
  for (const text of ['a.m./p.m.', 'ferry.example/timetable', 'https://ferry.example/timetable', '/dev/disk1', 'Decks > Upper', 'C:\\Decks\\Upper', '50% / half', 'x'.repeat(200), accented.repeat(200)]) {
    const fine = fixture('allow')
    await fine.session.act(caller, { ...choose, text })
    assert.deepEqual([fine.classified[0]?.option, fine.acts[0]?.text, fine.reads[0]?.text], [text, text, text], text.slice(0, 30))
    await fine.session.close()
  }
  // One line, and no longer than the helper takes: 200 characters, 800 bytes. Refused before anything is read.
  const stacked = ('e' + String.fromCharCode(0x301).repeat(5)).repeat(100)   // 100 characters, 1,100 bytes
  for (const text of [undefined, '', '   ', 'two\nlines', 'two\rlines', 'a\ttab', 'x'.repeat(201), accented.repeat(401), stacked, 7]) {
    const bad = fixture('allow')
    await assert.rejects(bad.session.act(caller, { ...choose, text } as never), { code: 'bad_request' }, String(text).slice(0, 30))
    assert.deepEqual([bad.acts.length, bad.classified.length, bad.reads.length], [0, 0, 0])
    await bad.session.close()
  }
  await Promise.all([f, intent, other].map(x => x.session.close()))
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

test('a menu path is classified once, as the item its names lead to, and that item is the one pressed', async () => {
  // "Column" is a kind of chart under Insert > Chart before it is a submenu of Format.
  const bar = [
    'm10 AXMenuBarItem "Insert" cancel,press,pick',
    '  m11 AXMenu "Insert" cancel',
    '    m12 AXMenuItem "Chart" cancel,press,pick',
    '      m13 AXMenu "Chart" cancel',
    '        m14 AXMenuItem "Column" cancel,press,pick',
    'm20 AXMenuBarItem "Format" cancel,press,pick',
    '  m21 AXMenu "Format" cancel',
    '    m22 AXMenuItem "Column" cancel,press,pick',
    '      m23 AXMenu "Column" cancel',
    '        m24 AXMenuItem "AutoFit Selection" cancel,press,pick',
  ].join('\n')
  const window = { window: 1, pid: 2, bundle: 'example.test', frame: { x: 0, y: 0, width: 100, height: 80 } }
  const classified: TargetFacts[] = [], acts: Record<string, any>[] = []
  let effect: Effect = 'allow'
  const helper: HelperPort = {
    state: () => ({ connected: true, socket: 'fixture', hello: { grants: { ax: true, screen: false }, armed: true } }),
    onEvent: () => () => {},
    async request(op, fields: Record<string, any> = {}) {
      if (op === 'window_info') return { window }
      if (op === 'windows') return { windows: [window] }
      if (op === 'ax_tree') return { ...readMenuBar(bar, fields), generation: 1 }
      // As the helper does: a menu item is described by the items above it, whatever names led to it.
      if (op === 'describe') return { window: 1, pid: 2, bundle: window.bundle, generation: 1, title: 'Timetable', secure: false, ...describeMenuItem(bar, fields.target.ref), ref: fields.target.ref }
      if (op === 'act') acts.push(fields)
      return {}
    },
  }
  const policy = new PolicyEngine({}, { classify: facts => { classified.push(facts); return effect } })
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper }), policy, userActive: () => false })
  const path = ['Format', 'Column', 'AutoFit Selection']

  const chosen = await session.intent(caller, { window: 1, verb: 'menu', path })
  assert.equal(chosen.ok, true)
  assert.deepEqual(classified.map(f => [f.act, f.ref, f.menuPath]), [['press', 'm24', path]], 'Format and Column are read, not pressed, so there is nothing else to classify')
  assert.deepEqual(acts.map(a => [a.act, a.target.ref, a.expected_facts.menuPath, a.generation]), [['press', 'm24', path, 1]], 'delivery is pinned to the facts of that same item')

  // A name that is not in its menu leads to no item: nothing is described, classified or pressed.
  const typo = await session.intent(caller, { window: 1, verb: 'menu', path: ['Format', 'Colunm', 'AutoFit Selection'] })
  assert.equal(typo.error?.code, 'not_found')
  assert.equal(typo.error?.detail?.pressed, false)
  assert.deepEqual(typo.triedBackends, ['ax'])
  effect = 'deny'
  const denied = await session.intent(caller, { window: 1, verb: 'menu', path })
  assert.equal(denied.error?.code, 'policy_denied')
  assert.equal(classified.length, 2)
  assert.equal(acts.length, 1)
  await session.close()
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
