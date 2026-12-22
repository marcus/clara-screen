import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CapabilityRegistry } from '../src/capabilities/registry.ts'
import { DesktopSession } from '../src/router/session.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import type { ApprovalRequest, AuditEntry, Effect, HelperEvent, HelperPort, TargetFacts, PolicyConfig } from '../src/index.ts'
import { describeMenuItem, readMenuBar } from './menu-bar.ts'

const caller = { id: 'fixture', name: 'Test' }
const press = { window: 1, act: 'press', target: { ref: 'e1' } } as const

function fixture(effect: Effect | 'act.sensitive' | undefined, config: PolicyConfig = {}, active = false, bundle = 'example.test') {
  const state = {
    ref: 'e1', label: 'Send', generation: 1, missing: false, secure: false, host: 'example.test', approvals: [] as ApprovalRequest[],
    classified: [] as TargetFacts[], audit: [] as AuditEntry[], trail: [] as AuditEntry[], change: () => {},
    reads: [] as Record<string, unknown>[], acts: [] as Record<string, unknown>[], leases: [] as Record<string, unknown>[],
    emit: (_event: HelperEvent): void => {},
    tree: undefined as (() => string) | undefined,
    /** Elements a read leaves outside the visible part of the window: the named target is then found only past it. */
    outside: 0, trees: [] as Record<string, unknown>[],
    /** What the helper says of the target when it is described: out of view, in view, or nothing (an older helper). */
    away: undefined as boolean | undefined,
    /** The same of where a drag ends. */
    endAway: undefined as boolean | undefined,
  }
  const helper: HelperPort = {
    state: () => ({ connected: true, socket: 'fixture', hello: { grants: { ax: true, screen: false }, armed: true, capabilities: { ax_offscreen: true, act_no_paste: true, consent_reach: true } } }),
    onEvent: listener => { state.emit = listener; return () => {} },
    async request(op, fields = {}) {
      const window = { window: 1, pid: 2, bundle, frame: { x: 0, y: 0, width: 100, height: 80 } }
      if (op === 'window_info') return { window }
      if (op === 'windows') return { windows: [window] }
      if (op === 'ax_tree') {
        state.trees.push(fields)
        if (state.outside && !fields.offscreen) return { window: 1, generation: 1, refs: 0, text: '', offscreen: state.outside }
        return { window: 1, generation: 1, refs: 1, unique_ref: 'e1', text: state.tree?.() ?? `e1 AXMenuItem "Send"${state.outside ? ' offscreen' : ''}` }
      }
      if (op === 'describe') {
        state.reads.push(fields)
        if (state.missing) return {}
        return { window: 1, pid: 2, bundle: window.bundle, generation: state.generation, title: 'Compose',
          ...(state.secure ? { role: 'AXSecureTextField', label: '', secure: true } :
            { role: 'AXMenuItem', label: state.label, secure: false, menuPath: ['File', state.label] }),
          ...(fields.target && 'point' in (fields.target as object) ? { pointLabels: ['Envelope', 'Send'] } : {}),
          ...(fields.act === 'keys' ? { keys: fields.keys?.toString() === 'cmd+c' ? ['cmd+c'] : ['cmd+s'] } : {}), ref: state.ref,
          ...(state.away !== undefined ? { offscreen: state.away } : {}),
          ...(fields.to ? { destination: { role: 'AXRow', label: 'Pier 2', secure: false, ref: (fields.to as { ref: string }).ref, ...(state.endAway !== undefined ? { offscreen: state.endAway } : {}) } } : {}),
          browserHost: state.host, value: 'omitted' }
      }
      if (op === 'clipboard') {
        state.acts.push(fields)
        return { text: 'selection', restoration: 'restored', clipboard_changed: true }
      }
      if (op === 'act') {
        state.acts.push(fields)
        return { acted: { role: 'menuItem', label: state.label }, ...(fields.name === 'scroll_to' ? { visible: true } : {}) }
      }
      if (op === 'lease_set') state.leases.push(fields)
      if (op === 'window_manage') {
        state.acts.push(fields)
        return { window: 1, action: fields.action, closed: fields.action === 'close', minimized: fields.action === 'minimize' }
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

test('approval names the actual method when an older helper cannot withhold paste', async () => {
  for (const [act, method] of [['type', 'event'], ['set_value', 'ax']] as const) {
    const f = fixture('prompt')
    const port = f.session.registry.helper!.port
    port.state = () => ({ connected: true, socket: 'fixture', hello: { armed: true, grants: { ax: true, screen: false }, capabilities: {} } })
    await f.session.act(caller, { ...press, act, text: 'test', method: 'auto' })
    assert.deepEqual(f.acts.map(a => a.method), [method])
    assert.deepEqual(f.approvals.map(a => a.facts?.method), [method])
    assert.deepEqual(f.reads.map(a => a.method), [method, method])
    await f.session.close()
  }
})

test('under a target policy the lease of a long text lasts its keys too: the helper is told once the person has answered', async () => {
  const f = fixture('prompt')
  // What the helper had been told of leases by the time the person was asked.
  let before = -1
  f.change = () => { before = f.leases.length }
  await f.session.act(caller, { ...press, act: 'type', text: 'x'.repeat(6_000) })
  // Told once when the lease was taken, and again before the act went, for the minute and the 90 s the keys may take.
  const terms = f.leases.map(l => Number(l.expires))
  assert.deepEqual([f.acts.length, f.approvals.length, before, terms.length], [1, 1, 1, 2])
  assert.ok(terms[1]! - terms[0]! >= 90_000 && terms[1]! - terms[0]! < 100_000, `the second term is ${terms[1]! - terms[0]!} ms longer`)
  await f.session.close()
})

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
  // The two differ in the code alone: the reason, the count and the lines are the same, and neither may be sent again as it is.
  await assert.rejects(f.session.act(caller, { window: 1, act: 'press', target }), { code: 'stale_ref', retryable: false, detail: { window: 1, reason: 'target_ambiguous', matches: 2, truncated: false, candidates: ['e1 AXMenuItem "Send"', 'e2 AXButton "Send"'] } })
  const several = await f.session.intent(caller, { window: 1, verb: 'click', target })
  assert.deepEqual([several.ok, several.error?.code, several.error?.retryable, several.error?.detail], [false, 'not_found', false, { reason: 'target_ambiguous', matches: 2, truncated: false, candidates: ['e1 AXMenuItem "Send"', 'e2 AXButton "Send"'] }])
  assert.deepEqual([f.reads.length, f.classified.length, f.approvals.length, f.acts.length], before)
  // The name is resolved inside the route here, after its gate. It was never sent all the same, so a check that
  // was asked for is not made: a refusal that sent nothing has no effect to look for.
  const checked = await f.session.intent(caller, { window: 1, verb: 'click', target, expect: { ax: { exactName: 'Send', exists: false }, waitMs: 0 } })
  assert.deepEqual([checked.error?.code, checked.triedBackends, 'verification' in checked], ['not_found', ['ax'], false])
  assert.deepEqual([f.reads.length, f.classified.length, f.approvals.length, f.acts.length], before)
  assert.doesNotMatch(JSON.stringify(f.audit), /Send/)
  await f.session.close()
})

test('under a target policy a name is not read ahead of its route: a hard rule refuses before any lookup', async () => {
  // A caller that may act in front and not in the background. A click goes by the background first.
  const f = fixture('allow', { defaultProfile: 'front', profiles: { front: { name: 'front', effects: {
    'act.background': 'deny', 'act.foreground': 'allow', 'act.sensitive': 'prompt',
    'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow',
  } } } })
  const refused = await f.session.intent(caller, { window: 1, verb: 'click', target: 'Send' })
  assert.deepEqual([refused.ok, refused.error?.code, refused.triedBackends], [false, 'policy_denied', ['ax']])
  assert.deepEqual([f.trees.length, f.reads.length, f.acts.length], [0, 0, 0], 'the tree was not read for a route that is not allowed')
  // Pinned to the front, where the caller may act, the name is read by its route and the click is delivered.
  const front = await f.session.intent(caller, { window: 1, verb: 'click', target: 'Send', strategy: 'foreground' })
  assert.deepEqual([front.ok, front.backendUsed, f.acts.map(a => a.target)], [true, 'foreground', [{ ref: 'e1' }]])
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

test('an act line names its target in an ordinary session and holds no screen text in a guarded one', async () => {
  const byName = { window: 1, act: 'press', target: { exactName: 'Send', role: 'AXMenuItem' }, targetDescription: 'sample' } as const
  const lines = (f: ReturnType<typeof fixture>) => f.trail.filter(e => e.event === 'screen.act').map(e => e.detail)
  const open = fixture(undefined)
  await open.session.act(caller, byName)
  assert.deepEqual(lines(open), [{ window: 1, act: 'press', methodUsed: 'auto', target: { exactName: 'Send', role: 'AXMenuItem' }, acted: { role: 'menuItem', label: 'Send' } }])
  // An exact name is a label too: one that reads like a path is recorded as `true`.
  await open.session.act(caller, { window: 1, act: 'press', target: { exactName: '~/Desktop/Tax Return 2025.pdf', role: 'AXMenuItem' } })
  assert.deepEqual(lines(open).at(-1)?.target, { exactName: true, role: 'AXMenuItem' })
  // The words of an intent's target are kept under the key the caller wrote them in, by the same rule.
  await open.session.act(caller, { window: 1, act: 'press', target: { name: 'send', role: 'AXMenuItem' } })
  await open.session.act(caller, { window: 1, act: 'press', target: { role: 'AXMenuItem' } })
  open.tree = () => 'e1 AXMenuItem "~/Desktop/Tax Return 2025.pdf"'
  await open.session.act(caller, { window: 1, act: 'press', target: { text: '~/Desktop/Tax Return 2025.pdf' } })
  assert.deepEqual(lines(open).slice(-3).map(line => line?.target), [{ name: 'send', role: 'AXMenuItem' }, { role: 'AXMenuItem' }, { text: true }])
  // Beside a ref the words are not the aim: the act went to the ref, and the line says the ref.
  await open.session.act(caller, { window: 1, act: 'press', target: { ref: 'e1', name: 'send', role: 'AXMenuItem' } as never })
  assert.deepEqual(lines(open).at(-1)?.target, { ref: 'e1' })
  // Where a name was looked for is on the line beside it, for either kind of name.
  open.tree = undefined
  const port = open.session.registry.helper!.port
  port.state = () => ({ connected: true, socket: 'fixture', hello: { grants: { ax: true, screen: false }, armed: true, capabilities: { ax_offscreen: true, act_no_paste: true, ax_web_scope: true } } })
  await open.session.act(caller, { window: 1, act: 'press', target: { name: 'send', in: 'web' } })
  await open.session.act(caller, { window: 1, act: 'press', target: { exactName: 'Send', in: 'web' } })
  assert.deepEqual(lines(open).slice(-2).map(line => line?.target), [{ name: 'send', in: 'web' }, { exactName: 'Send', in: 'web' }])
  assert.deepEqual(open.trees.slice(-2).map(read => read.in), ['web', 'web'])
  await open.session.close()

  // With a classifier the facts stay out of the trail, and so does everything else that names what is on screen.
  const f = fixture('allow')
  await f.session.act(caller, byName)
  await f.session.act(caller, { window: 1, act: 'press', target: { name: 'send', role: 'AXMenuItem' } })
  await f.session.act(caller, { window: 1, act: 'press', target: { role: 'AXMenuItem' } })
  await f.session.act(caller, { window: 1, act: 'set_value', target: { ref: 'e1' }, text: 'sample\n' })
  await f.session.act(caller, { window: 1, act: 'click', target: { point: { x: 5, y: 6 } } })
  await f.session.act(caller, { window: 1, act: 'keys', keys: ['command+s', 's'] })
  assert.equal(f.classified.length, 6)
  assert.deepEqual(lines(f), [
    { window: 1, act: 'press', methodUsed: 'auto', target: { exactName: true } },
    { window: 1, act: 'press', methodUsed: 'auto', target: { name: true } },
    { window: 1, act: 'press', methodUsed: 'auto', target: { role: true } },
    { window: 1, act: 'set_value', methodUsed: 'auto', target: { ref: 'e1' }, textLength: 7 },
    { window: 1, act: 'click', methodUsed: 'auto', target: { point: { x: 5, y: 6 } } },
    { window: 1, act: 'keys', methodUsed: 'auto', keys: ['cmd+s', 'char'] },
  ])
  assert.doesNotMatch(JSON.stringify(f.trail), /Send|Compose|sample|MenuItem|Envelope/i)
  await f.session.close()
})

test('an approval for an act on a target that is out of view says so, and so does the trail', async () => {
  const decided = (f: ReturnType<typeof fixture>) => f.audit.filter(e => e.event === 'policy.decision' && e.actionClass !== 'observe.ax').map(e => e.detail as Record<string, unknown>)
  const acted = (f: ReturnType<typeof fixture>) => f.trail.filter(e => e.event === 'screen.act').map(e => e.detail)
  const f = fixture('prompt')
  f.away = true
  await f.session.act(caller, press)
  // The person and the classifier are told, the decision is recorded with it, and so is the act.
  assert.deepEqual([f.approvals.map(a => a.facts?.offscreen), f.classified.map(c => c.offscreen)], [[true], [true]])
  assert.deepEqual(decided(f).map(d => [d.offscreen, (d.approval as { approved: boolean }).approved]), [[true, true]])
  assert.deepEqual(acted(f), [{ window: 1, act: 'press', methodUsed: 'auto', offscreen: true, target: { ref: 'e1' } }])
  // The helper holds the act to what it said, so it is sent back as it came.
  assert.equal((f.acts[0]!.expected_facts as { offscreen?: boolean }).offscreen, true)
  // A refusal says what was refused: an act on something nobody could look at.
  const refused = fixture('deny')
  refused.away = true
  await assert.rejects(refused.session.act(caller, press), { code: 'policy_denied' })
  assert.deepEqual([decided(refused).map(d => d.offscreen), acted(refused)], [[true], [{ window: 1, act: 'press', offscreen: true, target: { ref: 'e1' } }]])
  // In view is what saying nothing means: no word to the person or in the trail, and the helper is sent its no.
  const seen = fixture('prompt')
  seen.away = false
  await seen.session.act(caller, press)
  assert.deepEqual(['offscreen' in seen.approvals[0]!.facts!, 'offscreen' in seen.classified[0]!, 'offscreen' in decided(seen)[0]!], [false, false, false])
  assert.deepEqual(acted(seen), [{ window: 1, act: 'press', methodUsed: 'auto', target: { ref: 'e1' } }])
  assert.equal((seen.acts[0]!.expected_facts as { offscreen?: boolean }).offscreen, false)
  // A helper that does not say is sent back nothing of it, and nobody is told anything.
  const older = fixture('prompt')
  await older.session.act(caller, press)
  assert.deepEqual(['offscreen' in older.approvals[0]!.facts!, 'offscreen' in (older.acts[0]!.expected_facts as object)], [false, false])
  assert.doesNotMatch(JSON.stringify([f.audit, f.trail, refused.audit, refused.trail]), /Send|Compose|MenuItem/)
  await Promise.all([f, refused, seen, older].map(x => x.session.close()))
})

test('where a drag ends out of view is said of the destination, to the person and in the trail', async () => {
  const f = fixture('prompt')
  f.away = false
  f.endAway = true
  await f.session.act(caller, { window: 1, act: 'drag', target: { ref: 'e1' }, to: { ref: 'e2' } })
  const facts = f.approvals[0]!.facts!
  assert.deepEqual(['offscreen' in facts, facts.destination], [false, { role: 'AXRow', label: 'Pier 2', secure: false, ref: 'e2', offscreen: true }])
  assert.equal(f.audit.find(e => e.actionClass !== 'observe.ax')!.detail!.destinationOffscreen, true)
  assert.deepEqual(f.trail.filter(e => e.event === 'screen.act').map(e => e.detail), [{ window: 1, act: 'drag', methodUsed: 'auto', destinationOffscreen: true, target: { ref: 'e1' }, to: { ref: 'e2' } }])
  assert.deepEqual(f.acts[0]!.expected_facts, { window: 1, pid: 2, bundle: 'example.test', generation: 1, title: 'Compose', role: 'AXMenuItem', label: 'Send', secure: false, ref: 'e1', menuPath: ['File', 'Send'], offscreen: false, browserHost: 'example.test', destination: { role: 'AXRow', label: 'Pier 2', secure: false, ref: 'e2', offscreen: true } })
  assert.doesNotMatch(JSON.stringify([f.audit, f.trail]), /Pier|Send/)
  await f.session.close()
})

test('an approval that did not say out of view is not used once the target has left the view; one that said it holds wherever the target is', async () => {
  // The page scrolls while the person reads the approval: what was approved in view is out of view now.
  for (const end of [false, true]) {
    const f = fixture('prompt')
    f.away = false
    f.endAway = false
    f.change = () => { if (end) f.endAway = true; else f.away = true }
    const request = { window: 1, act: end ? 'drag' : 'press', target: { ref: 'e1' }, ...(end ? { to: { ref: 'e2' } } : {}) } as const
    await assert.rejects(f.session.act(caller, request), { code: 'stale_ref', message: 'Target changed during approval' })
    assert.deepEqual([f.approvals.length, f.acts.length], [1, 0])
    await f.session.close()
  }
  // The person scrolled to look at it before answering: that does not undo the answer.
  for (const end of [false, true]) {
    const f = fixture('prompt')
    f.away = !end
    f.endAway = end
    f.change = () => { f.away = false; f.endAway = false }
    await f.session.act(caller, { window: 1, act: end ? 'drag' : 'press', target: { ref: 'e1' }, ...(end ? { to: { ref: 'e2' } } : {}) })
    assert.deepEqual([f.approvals.length, f.acts.length], [1, 1])
    // The helper is sent what was approved, and holds the act to that.
    const sent = f.acts[0]!.expected_facts as { offscreen?: boolean; destination?: { offscreen?: boolean } }
    assert.deepEqual([sent.offscreen, sent.destination?.offscreen], end ? [false, true] : [true, undefined])
    await f.session.close()
  }
  // Anything else that changed still refuses, whichever way the view went.
  const f = fixture('prompt')
  f.away = true
  f.change = () => { f.away = false; f.label = 'Delete' }
  await assert.rejects(f.session.act(caller, press), { code: 'stale_ref' })
  assert.equal(f.acts.length, 0)
  await f.session.close()
})

test('the trail says when a named target was found out of view, and whether it came into view before the act', async () => {
  const acted = (f: ReturnType<typeof fixture>) => f.trail.filter(e => e.event === 'screen.act').map(e => e.detail)
  const byName = { window: 1, act: 'press', target: { exactName: 'Send' } } as const
  // An ordinary session scrolls it into view first.
  const open = fixture(undefined)
  open.outside = 4
  const result = await open.session.act(caller, byName)
  assert.deepEqual([result.offscreen, result.scrolledIntoView], [true, true])
  assert.deepEqual(acted(open), [{ window: 1, act: 'press', methodUsed: 'auto', offscreen: true, scrolledIntoView: true, target: { exactName: 'Send' }, acted: { role: 'menuItem', label: 'Send' } }])
  const routed = await open.session.intent(caller, { window: 1, verb: 'click', target: { exactName: 'Send' } })
  const line = open.trail.filter(e => e.event === 'intent.result').at(-1)!.detail as Record<string, unknown>
  assert.deepEqual([routed.ok, line.offscreen, line.scrolledIntoView], [true, true, true])
  // Under a target policy nothing is added to what was asked: it is acted on where it is, and the line says that.
  const f = fixture('allow')
  f.outside = 4
  await f.session.act(caller, byName)
  assert.deepEqual(acted(f), [{ window: 1, act: 'press', methodUsed: 'auto', offscreen: true, scrolledIntoView: false, target: { exactName: true } }])
  // In view, the line is as it was.
  const near = fixture(undefined)
  await near.session.act(caller, byName)
  assert.deepEqual(acted(near), [{ window: 1, act: 'press', methodUsed: 'auto', target: { exactName: 'Send' }, acted: { role: 'menuItem', label: 'Send' } }])
  const plain = await near.session.intent(caller, { window: 1, verb: 'click', target: { exactName: 'Send' } })
  assert.deepEqual([plain.ok, 'offscreen' in (near.trail.filter(e => e.event === 'intent.result').at(-1)!.detail as object)], [true, false])
  await Promise.all([open, f, near].map(x => x.session.close()))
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

test('scroll_to on a named target found past the visible part is the one act that was asked for, and says what that scroll answered', async () => {
  const f = fixture('prompt')
  f.outside = 4
  const scrolled = await f.session.act(caller, { window: 1, act: 'action', name: 'scroll_to', target: { exactName: 'Send' } })
  assert.equal(f.approvals.length, 1, 'one approval, for the scroll')
  assert.deepEqual(f.acts.map(a => [a.act, a.name]), [['action', 'scroll_to']])
  // The helper says the element is in view now. The result says so in both its words for it, and the line too.
  assert.deepEqual([scrolled.offscreen, scrolled.scrolledIntoView, scrolled.visible], [true, true, true])
  const line = f.trail.filter(e => e.event === 'screen.act').at(-1)!.detail as Record<string, unknown>
  assert.deepEqual([line.offscreen, line.scrolledIntoView], [true, true])
  await f.session.close()
})

test('choose approves only the named offscreen control and option, without first revealing it', async () => {
  const f = fixture('prompt')
  f.outside = 1
  f.tree = () => 'e1 AXPopUpButton "Send" offscreen'
  const result = await f.session.intent(caller, { window: 1, verb: 'choose', target: { exactName: 'Send' }, text: 'Later' })
  assert.deepEqual([result.ok, result.detail?.offscreen, result.detail?.scrolledIntoView], [true, true, false])
  assert.deepEqual(f.approvals.map(a => [a.facts?.action, a.facts?.ref, a.facts?.option]), [['choose', 'e1', 'Later']])
  assert.deepEqual(f.acts.map(a => [a.name, a.target]), [['choose', { ref: 'e1' }]])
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

test('an authentication prompt stays sensitive whatever the classifier returns', async () => {
  const AUTH = 'com.apple.SecurityAgent'
  // The classifier sees an ordinary control and allows it. The window is one of the system's own prompts, so the
  // session still asks about act.sensitive, with the same facts the classifier saw.
  const f = fixture('allow', {}, false, AUTH)
  await f.session.act(caller, press)
  assert.deepEqual(f.approvals.map(a => [a.actionClass, a.bundle, a.facts?.label]), [['act.sensitive', AUTH, 'Send']])
  assert.equal(f.classified.length > 0, true)
  assert.equal(f.acts.length, 1)
  await f.session.close()
  // The same control in a consent prompt follows the ordinary rule, by ax and by auto alike.
  for (const method of ['ax', undefined] as const) {
    const ordinary = fixture('allow', {}, false, 'com.apple.UserNotificationCenter')
    await ordinary.session.act(caller, { ...press, ...(method ? { method } : {}) })
    assert.deepEqual([ordinary.approvals.length, ordinary.acts.length, ordinary.classified.length > 0], [0, 1, true], String(method))
    await ordinary.session.close()
  }
  // A classifier that says act.sensitive for a control inside a consent prompt is asked about on the auto path too.
  const raised = fixture('act.sensitive', {}, false, 'com.apple.UserNotificationCenter')
  await raised.session.act(caller, press)
  assert.deepEqual([raised.approvals.map(a => [a.actionClass, a.bundle]), raised.acts.length], [[['act.sensitive', 'com.apple.UserNotificationCenter']], 1])
  await raised.session.close()
  // A profile that denies sensitive acts refuses before the prompt is described or classified.
  const strict = fixture('allow', { defaultProfile: 'strict', profiles: { strict: { name: 'strict', effects: {
    'act.background': 'allow', 'act.foreground': 'allow', 'act.sensitive': 'deny',
    'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow',
  } } } }, false, AUTH)
  await assert.rejects(strict.session.act(caller, press), { code: 'policy_denied' })
  assert.deepEqual([strict.reads.length, strict.classified.length, strict.acts.length], [0, 0, 0])
  await strict.session.close()
  // A profile that allows them asks nobody, as before.
  const unattended = fixture('allow', { defaultProfile: 'unattended' }, false, AUTH)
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
