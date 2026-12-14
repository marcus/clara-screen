import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ACTION_CLASSES, BUILTIN_PROFILES, CHROMIUM_BUNDLES, HIDDEN_DEFAULTS, POLICY_CONFIG_VERSION, PolicyEngine, UNIDENTIFIED_BROWSER,
  isChromiumBundle, parsePolicyConfig, refusalFor, serializePolicyConfig,
} from '../src/policy/index.ts'
import type { ActionClass, Effect, PolicyConfig, RiskProfile } from '../src/policy/index.ts'
import { ScreenRefusal } from '../src/types.ts'
import type { ApprovalRequest, AuditEntry, Caller } from '../src/types.ts'

const agent: Caller = { id: 'agent-1', name: 'Agent One' }
const MAIL = 'com.apple.Mail'
const effects = (engine: PolicyEngine, caller = agent, extra: { bundle?: string; userActive?: boolean } = { bundle: MAIL, userActive: false }): Effect[] =>
  ACTION_CLASSES.map(actionClass => engine.evaluate({ caller, actionClass, ...extra }).effect)
const withProfile = (defaultProfile: string, config: PolicyConfig = {}) => new PolicyEngine({ ...config, defaultProfile })
const badConfig = (error: unknown) => error instanceof ScreenRefusal && error.code === 'bad_config'

// Profiles

test('there are seven action classes and every built-in profile covers them all', () => {
  assert.deepEqual([...ACTION_CLASSES], ['observe.metadata', 'observe.ax', 'observe.pixels', 'act.background', 'act.foreground', 'act.sensitive', 'clipboard'])
  assert.deepEqual(Object.keys(BUILTIN_PROFILES), ['readonly', 'supervised', 'concurrent', 'unattended'])
  for (const [name, profile] of Object.entries(BUILTIN_PROFILES)) {
    assert.equal(profile.name, name)
    assert.deepEqual(Object.keys(profile.effects), [...ACTION_CLASSES])
  }
})

test('the built-in profiles have the documented effects', () => {
  assert.deepEqual(effects(withProfile('readonly')), ['allow', 'allow', 'allow', 'deny', 'deny', 'deny', 'deny'])
  assert.deepEqual(effects(withProfile('supervised')), ['allow', 'allow', 'allow', 'allow', 'prompt', 'prompt', 'prompt'])
  assert.deepEqual(effects(withProfile('concurrent')), ['allow', 'allow', 'allow', 'allow', 'allow', 'prompt', 'prompt'])
  assert.deepEqual(effects(withProfile('unattended')), ['allow', 'allow', 'allow', 'allow', 'allow', 'allow', 'allow'])
  assert.equal(BUILTIN_PROFILES.concurrent.idleOnlyForeground, true)
  for (const name of ['readonly', 'supervised', 'unattended'] as const) assert.equal(BUILTIN_PROFILES[name].idleOnlyForeground, undefined)
})

test('built-in profiles cannot be mutated', () => {
  assert.throws(() => { (BUILTIN_PROFILES.readonly.effects as Record<ActionClass, Effect>)['act.sensitive'] = 'allow' }, TypeError)
})

test('the default profile is concurrent (trust-first personal workstation default)', () => {
  const idle = new PolicyEngine().evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, userActive: false })
  assert.deepEqual(idle, { effect: 'allow', reason: 'the default profile (concurrent) allows act.foreground', profile: 'concurrent', matchedRule: 'profile:concurrent:act.foreground', requireApproval: false })
  const sensitive = new PolicyEngine().evaluate({ caller: agent, actionClass: 'act.sensitive', bundle: MAIL })
  assert.deepEqual(sensitive, { effect: 'prompt', reason: 'the default profile (concurrent) needs approval for act.sensitive', profile: 'concurrent', matchedRule: 'profile:concurrent:act.sensitive', requireApproval: true })
})

test('a decision names its rule, and a denial carries a code', () => {
  const d = withProfile('readonly').evaluate({ caller: agent, actionClass: 'act.background', bundle: MAIL })
  assert.deepEqual(d, { effect: 'deny', reason: 'the default profile (readonly) denies act.background', profile: 'readonly', matchedRule: 'profile:readonly:act.background', requireApproval: false, code: 'policy_denied' })
  const allowed = withProfile('readonly').evaluate({ caller: agent, actionClass: 'observe.ax', bundle: MAIL })
  assert.equal(allowed.code, undefined)
  assert.equal(allowed.matchedRule, 'profile:readonly:observe.ax')
})

test('concurrent allows the foreground only when the user is known to be idle', () => {
  const engine = withProfile('concurrent')
  const ask = (userActive?: boolean) => engine.evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, ...(userActive === undefined ? {} : { userActive }) })
  assert.equal(ask(false).effect, 'allow')
  for (const d of [ask(true), ask()]) {
    assert.equal(d.effect, 'deny')
    assert.equal(d.code, 'user_active')
    assert.equal(d.retryable, true)
    assert.equal(d.matchedRule, 'profile:concurrent:idleOnlyForeground')
  }
  // Only the foreground yields: background work carries on beside the user.
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'act.background', bundle: MAIL, userActive: true }).effect, 'allow')
  // Other profiles ignore activity.
  assert.equal(withProfile('unattended').evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, userActive: true }).effect, 'allow')
})

test('an unknown action class is denied', () => {
  const d = withProfile('unattended').evaluate({ caller: agent, actionClass: 'act.everything' as ActionClass, bundle: MAIL })
  assert.equal(d.effect, 'deny')
  assert.equal(d.code, 'bad_request')
})

// App rules

test('password managers and payment sheets are hidden by default, under every profile', () => {
  const labels = Object.values(HIDDEN_DEFAULTS)
  for (const label of ['1Password', 'Keychain Access', 'Passwords', 'Apple Pay sheet', 'App Store payment sheet', 'Wallet']) assert.ok(labels.includes(label), label)
  for (const profile of Object.keys(BUILTIN_PROFILES)) for (const bundle of Object.keys(HIDDEN_DEFAULTS)) {
    const engine = withProfile(profile)
    assert.deepEqual(effects(engine, agent, { bundle, userActive: false }), Array(7).fill('deny'), `${profile} ${bundle}`)
    assert.equal(engine.evaluate({ caller: agent, actionClass: 'observe.metadata', bundle }).code, 'hidden_app')
  }
  const d = new PolicyEngine().evaluate({ caller: agent, actionClass: 'observe.pixels', bundle: 'com.1password.1password' })
  assert.equal(d.matchedRule, 'default:com.1password.1password:hidden')
  assert.equal(d.reason, '1Password is hidden from agents')
})

test('bundle ids match case-insensitively', () => {
  assert.equal(new PolicyEngine().access('COM.APPLE.passwords'), 'hidden')
  assert.equal(new PolicyEngine({ bundles: { 'com.Example.App': 'look' } }).access('com.example.app'), 'look')
})

test('a user rule overrides a hidden default', () => {
  const engine = withProfile('unattended', { bundles: { 'com.apple.passwords': 'drive' } })
  assert.equal(engine.access('com.apple.Passwords'), 'drive')
  assert.deepEqual(effects(engine, agent, { bundle: 'com.apple.Passwords' }), Array(7).fill('allow'))
  assert.ok(!engine.hiddenBundles().includes('com.apple.Passwords'))
})

test('look allows observation and denies every act class', () => {
  const engine = withProfile('unattended', { bundles: { [MAIL]: 'look' } })
  assert.deepEqual(effects(engine), ['allow', 'allow', 'allow', 'deny', 'deny', 'deny', 'deny'])
  const d = engine.evaluate({ caller: agent, actionClass: 'act.background', bundle: MAIL })
  assert.equal(d.code, 'look_only')
  assert.equal(d.matchedRule, `bundle:${MAIL}:look`)
})

test('hidden set by the user denies everything', () => {
  const engine = withProfile('unattended', { bundles: { [MAIL]: 'hidden' } })
  assert.deepEqual(effects(engine), Array(7).fill('deny'))
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'observe.ax', bundle: MAIL }).matchedRule, `bundle:${MAIL}:hidden`)
})

test('prompt turns allowed acts into approvals but never loosens a profile', () => {
  const rule = { bundles: { [MAIL]: 'prompt' } } as const
  assert.deepEqual(effects(withProfile('unattended', rule)), ['allow', 'allow', 'allow', 'prompt', 'prompt', 'prompt', 'prompt'])
  assert.equal(withProfile('unattended', rule).evaluate({ caller: agent, actionClass: 'act.background', bundle: MAIL }).matchedRule, `bundle:${MAIL}:prompt`)
  assert.deepEqual(effects(withProfile('readonly', rule)), ['allow', 'allow', 'allow', 'deny', 'deny', 'deny', 'deny'])
  // The idle-only rule still refuses before anyone is asked.
  assert.equal(withProfile('concurrent', rule).evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, userActive: true }).code, 'user_active')
})

test('drive leaves the profile in charge', () => {
  assert.deepEqual(effects(withProfile('supervised', { bundles: { [MAIL]: 'drive' } })), ['allow', 'allow', 'allow', 'allow', 'prompt', 'prompt', 'prompt'])
  // So `drive` on a system prompt, where the session asks about act.sensitive, does not turn that prompt into an allow.
  const CONSENT = 'com.apple.UserNotificationCenter'
  assert.deepEqual(effects(withProfile('concurrent', { bundles: { [CONSENT]: 'drive' } }), agent, { bundle: CONSENT, userActive: false }), ['allow', 'allow', 'allow', 'allow', 'allow', 'prompt', 'prompt'])
})

test('without a bundle id, observation follows the profile and acting is look-only', () => {
  const engine = withProfile('unattended')
  assert.equal(engine.access(undefined), 'look')
  assert.deepEqual(effects(engine, agent, {}), ['allow', 'allow', 'allow', 'deny', 'deny', 'deny', 'allow'])
  const d = engine.evaluate({ caller: agent, actionClass: 'act.background' })
  assert.equal(d.code, 'look_only')
  assert.equal(d.matchedRule, 'bundle:unidentified:look')
})

test('hiddenBundles and bundleRules list defaults and user rules', () => {
  const engine = new PolicyEngine({ bundles: { [MAIL]: 'hidden', 'com.apple.Passbook': 'look', 'com.example.Notes': 'prompt' } })
  const hidden = engine.hiddenBundles()
  assert.ok(hidden.includes(MAIL) && hidden.includes('com.1password.1password') && !hidden.includes('com.apple.Passbook'))
  const rules = engine.bundleRules()
  assert.deepEqual(rules.find(r => r.bundle === 'com.apple.Passbook'), { bundle: 'com.apple.Passbook', access: 'look', source: 'set', label: 'Wallet' })
  assert.deepEqual(rules.find(r => r.bundle === 'com.apple.keychainaccess'), { bundle: 'com.apple.keychainaccess', access: 'hidden', source: 'default', label: 'Keychain Access' })
  assert.equal(rules.length, Object.keys(HIDDEN_DEFAULTS).length + 2)
})

// Bindings and custom profiles

test('a caller binding wins over a trust-tier binding, which wins over the default', () => {
  const engine = new PolicyEngine({ defaultProfile: 'readonly', callers: { 'agent-1': 'unattended' }, trustTiers: { trusted: 'concurrent', new: 'readonly' } })
  const tiered: Caller = { id: 'agent-2', name: 'Two', trustTier: 'trusted' }
  assert.deepEqual([engine.profileFor(agent).profile.name, engine.profileFor(agent).source], ['unattended', 'caller'])
  assert.deepEqual([engine.profileFor({ ...agent, trustTier: 'new' }).profile.name, engine.profileFor({ ...agent, trustTier: 'new' }).source], ['unattended', 'caller'])
  assert.deepEqual([engine.profileFor(tiered).profile.name, engine.profileFor(tiered).source], ['concurrent', 'trustTier'])
  assert.deepEqual([engine.profileFor({ id: 'x', name: 'X', trustTier: 'other' }).profile.name, engine.profileFor({ id: 'x', name: 'X' }).source], ['readonly', 'default'])
  const d = engine.evaluate({ caller: tiered, actionClass: 'act.background', bundle: MAIL })
  assert.equal(d.profile, 'concurrent')
  assert.match(d.reason, /bound to this trust tier/)
})

test('caller ids that are Object.prototype names are not bindings', () => {
  const engine = new PolicyEngine({ defaultProfile: 'readonly' })
  assert.equal(engine.profileFor({ id: 'constructor', name: 'C', trustTier: 'toString' }).source, 'default')
})

const careful: RiskProfile = {
  name: 'careful',
  effects: { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'prompt', 'act.background': 'prompt', 'act.foreground': 'deny', 'act.sensitive': 'deny' },
}

test('custom profiles can be the default or bound, including an idle-only one', () => {
  const idle: RiskProfile = { name: 'idle', effects: { ...BUILTIN_PROFILES.unattended.effects }, idleOnlyForeground: true }
  const engine = new PolicyEngine({ defaultProfile: 'careful', profiles: { careful, idle }, callers: { night: 'idle' } })
  assert.deepEqual(effects(engine), ['allow', 'allow', 'prompt', 'prompt', 'deny', 'deny', 'deny'])
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'observe.pixels', bundle: MAIL }).matchedRule, 'profile:careful:observe.pixels')
  const night: Caller = { id: 'night', name: 'Night' }
  assert.equal(engine.evaluate({ caller: night, actionClass: 'act.foreground', bundle: MAIL, userActive: true }).code, 'user_active')
  assert.equal(engine.evaluate({ caller: night, actionClass: 'act.foreground', bundle: MAIL, userActive: false }).effect, 'allow')
  assert.deepEqual(engine.profiles().map(p => p.name), ['readonly', 'supervised', 'concurrent', 'unattended', 'careful', 'idle'])
})

test('the engine rejects a config it cannot honour', () => {
  assert.throws(() => new PolicyEngine({ defaultProfile: 'nope' }), badConfig)
  assert.throws(() => new PolicyEngine({ callers: { a: 'nope' } }), badConfig)
  assert.throws(() => new PolicyEngine({ trustTiers: { a: 'nope' } }), badConfig)
  assert.throws(() => new PolicyEngine({ profiles: { readonly: { ...BUILTIN_PROFILES.unattended, name: 'readonly' } } }), badConfig)
  assert.throws(() => new PolicyEngine({ profiles: { other: careful } }), badConfig)
  assert.throws(() => new PolicyEngine({ profiles: { careful: { name: 'careful', effects: { 'observe.ax': 'allow' } } as unknown as RiskProfile } }), badConfig)
  assert.throws(() => new PolicyEngine({ bundles: { [MAIL]: 'everything' } } as unknown as PolicyConfig), badConfig)
})

// authorize

const request = { caller: agent, actionClass: 'act.foreground' as const, bundle: MAIL, targetDescription: 'click "Send" in Mail' }

test('authorize passes allow and deny through without asking', async () => {
  const asked: ApprovalRequest[] = []
  const engine = new PolicyEngine({}, { approvals: { requestApproval: async r => { asked.push(r); return { approved: true } } } })
  const allowed = await engine.authorize({ caller: agent, actionClass: 'act.background', bundle: MAIL })
  assert.deepEqual([allowed.effect, allowed.requireApproval], ['allow', false])
  const denied = await engine.authorize({ caller: agent, actionClass: 'act.background', bundle: 'com.apple.Passbook' })
  assert.deepEqual([denied.effect, denied.code], ['deny', 'hidden_app'])
  assert.equal(asked.length, 0)
})

test('authorize asks the handler on prompt and allows when approved', async () => {
  const asked: ApprovalRequest[] = []
  const engine = new PolicyEngine({ defaultProfile: 'supervised' }, { id: () => 'ap-1', approvals: { requestApproval: async r => { asked.push(r); return { approved: true, by: 'reviewer' } } } })
  const d = await engine.authorize(request)
  assert.deepEqual(d, { effect: 'allow', reason: 'approved by reviewer', profile: 'supervised', matchedRule: 'profile:supervised:act.foreground', requireApproval: true })
  assert.deepEqual(asked, [{ id: 'ap-1', caller: agent, actionClass: 'act.foreground', bundle: MAIL, targetDescription: 'click "Send" in Mail', reason: 'the default profile (supervised) needs approval for act.foreground', profile: 'supervised' }])
})

test('authorize denies when approval is refused', async () => {
  const engine = new PolicyEngine({ defaultProfile: 'supervised' }, { approvals: { requestApproval: async () => ({ approved: false, reason: 'not now' }) } })
  const d = await engine.authorize(request)
  assert.deepEqual([d.effect, d.code, d.reason, d.requireApproval], ['deny', 'approval_denied', 'approval was refused: not now', true])
})

test('authorize denies when there is no handler, when it throws, and when its answer is malformed', async () => {
  const none = await new PolicyEngine({ defaultProfile: 'supervised' }).authorize(request)
  assert.deepEqual([none.effect, none.code, none.requireApproval], ['deny', 'approval_unavailable', true])
  const thrown = await new PolicyEngine({ defaultProfile: 'supervised' }, { approvals: { requestApproval: async () => { throw new Error('socket closed') } } }).authorize(request)
  assert.deepEqual([thrown.effect, thrown.code], ['deny', 'approval_unavailable'])
  assert.match(thrown.reason, /socket closed/)
  for (const answer of [undefined, {}, { approved: 'yes' }]) {
    const d = await new PolicyEngine({ defaultProfile: 'supervised' }, { approvals: { requestApproval: async () => answer as never } }).authorize(request)
    assert.deepEqual([d.effect, d.code], ['deny', 'approval_denied'])
  }
})

test('authorize ids default to a counter', async () => {
  const ids: string[] = []
  const engine = new PolicyEngine({ defaultProfile: 'supervised' }, { approvals: { requestApproval: async r => { ids.push(r.id); return { approved: true } } } })
  await engine.authorize(request)
  await engine.authorize(request)
  assert.deepEqual(ids, ['approval_1', 'approval_2'])
})

test('authorize does not ask again for a class a person approved in the same piece of work, and a remembered yes never outranks a rule', async () => {
  const asked: ApprovalRequest[] = []
  let approve = true
  const engine = new PolicyEngine({ bundles: { [MAIL]: 'prompt' } }, { approvals: { requestApproval: async r => { asked.push(r); return { approved: approve } } } })
  const approvedEarlier = new Set<ActionClass>()
  const idle = { ...request, userActive: false, approvedEarlier }

  const first = await engine.authorize(idle)
  assert.deepEqual([first.effect, first.reason, first.requireApproval, [...approvedEarlier]], ['allow', 'approved', true, ['act.foreground']])
  const again = await engine.authorize(idle)
  assert.deepEqual([again.effect, again.reason, again.requireApproval, again.matchedRule], ['allow', 'approved earlier in the same intent', true, `bundle:${MAIL}:prompt`])
  assert.equal(asked.length, 1)
  assert.equal('approvedEarlier' in asked[0]!, false, 'the handler is shown the question, not the memory')

  // Another class is another question, and without the set every call asks.
  await engine.authorize({ ...idle, actionClass: 'act.background' })
  await engine.authorize({ ...request, userActive: false })
  assert.deepEqual(asked.map(r => r.actionClass), ['act.foreground', 'act.background', 'act.foreground'])

  // The set answers a prompt and nothing else: the idle-only rule and a hidden app still refuse, and evaluate() still says prompt.
  const busy = await engine.authorize({ ...idle, userActive: true })
  assert.deepEqual([busy.effect, busy.code], ['deny', 'user_active'])
  const hidden = await engine.authorize({ ...idle, bundle: 'com.apple.Passwords' })
  assert.deepEqual([hidden.effect, hidden.code], ['deny', 'hidden_app'])
  assert.equal(engine.evaluate(idle).effect, 'prompt')
  assert.equal(asked.length, 3)

  // A no is not remembered: the class is asked about again.
  approve = false
  const fresh = new Set<ActionClass>()
  assert.equal((await engine.authorize({ ...idle, approvedEarlier: fresh })).code, 'approval_denied')
  assert.equal(fresh.size, 0)
  approve = true
  assert.equal((await engine.authorize({ ...idle, approvedEarlier: fresh })).effect, 'allow')
  assert.equal(asked.length, 5)

  // An approval of one target is for that target: a request with facts is asked about whatever the set holds, and its yes adds nothing.
  const facts = { act: 'press', method: 'ax', bundle: MAIL, window: 11, generation: 1, title: 'Compose', role: 'AXButton', label: 'Send', secure: false, ref: 'e3' } as const
  const bound = await engine.authorize({ ...idle, facts })
  assert.deepEqual([bound.effect, asked.length, asked.at(-1)?.facts?.label, approvedEarlier.has('act.foreground')], ['allow', 6, 'Send', true])
  const empty = new Set<ActionClass>()
  await engine.authorize({ ...idle, approvedEarlier: empty, facts })
  assert.deepEqual([asked.length, empty.size], [7, 0])
})

test('authorize records every outcome, and a broken sink cannot break a decision', async () => {
  const entries: AuditEntry[] = []
  const engine = new PolicyEngine({ defaultProfile: 'supervised' }, { now: () => 42, audit: { record: e => { entries.push(e) } }, approvals: { requestApproval: async () => ({ approved: true, by: 'reviewer' }) } })
  await engine.authorize(request)
  await engine.authorize({ caller: agent, actionClass: 'observe.ax', bundle: 'com.apple.Passwords' })
  assert.deepEqual(entries[0], {
    at: 42, event: 'policy.decision', caller: agent, actionClass: 'act.foreground', effect: 'allow', reason: 'approved by reviewer', bundle: MAIL,
    detail: { profile: 'supervised', matchedRule: 'profile:supervised:act.foreground', requireApproval: true, targetDescription: 'click "Send" in Mail', approval: { approved: true, by: 'reviewer' } },
  })
  assert.deepEqual([entries[1]!.effect, entries[1]!.detail?.code], ['deny', 'hidden_app'])
  for (const record of [() => { throw new Error('disk full') }, async () => { throw new Error('disk full') }]) {
    const d = await new PolicyEngine({ defaultProfile: 'supervised' }, { audit: { record } }).authorize({ caller: agent, actionClass: 'act.background', bundle: MAIL })
    assert.equal(d.effect, 'allow')
  }
})

test('a profile that denies a class whatever the app is says so before any app is known', () => {
  const entries: AuditEntry[] = []
  const engine = new PolicyEngine(
    { defaultProfile: 'readonly', profiles: { careful }, callers: { 'agent-2': 'concurrent', night: 'careful' }, bundles: { [MAIL]: 'hidden', 'com.apple.Passwords': 'drive' } },
    { now: () => 42, audit: { record: e => { entries.push(e) } } },
  )
  // What an app with no rule of its own would be told, with no app in it.
  const denied = engine.deniedWhateverApp(agent, 'act.background', 'quit Harbor Ledger')
  assert.deepEqual(denied, { effect: 'deny', reason: 'the default profile (readonly) denies act.background', profile: 'readonly', matchedRule: 'profile:readonly:act.background', requireApproval: false, code: 'policy_denied' })
  assert.deepEqual(denied, engine.evaluate({ caller: agent, actionClass: 'act.background', bundle: 'org.example.ferry-timetable' }))
  // It is on the audit trail as any denial is, with what was asked for in the caller's words. There is no bundle id
  // on the line: that is what a lookup finds, and none was made.
  assert.deepEqual(entries, [{
    at: 42, event: 'policy.decision', caller: agent, actionClass: 'act.background', effect: 'deny', reason: 'the default profile (readonly) denies act.background',
    detail: { profile: 'readonly', matchedRule: 'profile:readonly:act.background', requireApproval: false, code: 'policy_denied', targetDescription: 'quit Harbor Ledger' },
  }])
  // A profile that allows the class or asks about it waits for the app, and so does one that only keeps the
  // foreground for a person who is active: that is decided when the act is.
  const two: Caller = { id: 'agent-2', name: 'Agent Two' }, night: Caller = { id: 'night', name: 'Night' }
  for (const actionClass of ['act.background', 'act.foreground', 'act.sensitive'] as const) assert.equal(engine.deniedWhateverApp(two, actionClass), undefined, actionClass)
  assert.equal(engine.deniedWhateverApp(night, 'act.background'), undefined)
  // It goes by the caller's own profile, and by nothing an app's rule says.
  assert.equal(engine.deniedWhateverApp(night, 'act.foreground')?.reason, 'the profile bound to this caller (careful) denies act.foreground')
  // Looking is not denied by any built-in profile, and a class nobody knows is refused where the act is.
  assert.equal(engine.deniedWhateverApp(agent, 'observe.metadata'), undefined)
  assert.equal(engine.deniedWhateverApp(agent, 'act.everything' as ActionClass), undefined)
  assert.equal(entries.length, 2, 'only the two denials were recorded')
  assert.equal('targetDescription' in entries[1]!.detail!, false, 'and a denial asked about with no words has none on its line')
})

test('refusalFor turns a decision into a ScreenRefusal', async () => {
  const idle = refusalFor(withProfile('concurrent').evaluate({ ...request, userActive: true }))
  assert.ok(idle instanceof ScreenRefusal && idle instanceof Error)
  assert.deepEqual(idle.toJSON(), { code: 'user_active', message: 'the user is active; the foreground is only available while they are idle', retryable: true, detail: { profile: 'concurrent', matchedRule: 'profile:concurrent:idleOnlyForeground' } })
  assert.equal(refusalFor(withProfile('readonly').evaluate(request)).code, 'policy_denied')
  assert.equal(refusalFor(withProfile('supervised').evaluate(request)).code, 'approval_unavailable')
  assert.equal(refusalFor(await withProfile('supervised').authorize(request)).retryable, undefined)
})

// Config

test('an empty or missing config parses to the defaults', () => {
  for (const input of [undefined, null, {}, '{}']) {
    assert.deepEqual(parsePolicyConfig(input), { config: { defaultProfile: 'concurrent', bundles: {}, callers: {}, trustTiers: {}, profiles: {}, systemChrome: true }, warnings: [], migrated: false })
  }
  assert.equal(parsePolicyConfig([1]).warnings.length, 1)
})

test('a full config round-trips through serialize and parse', () => {
  const config: Required<PolicyConfig> = {
    defaultProfile: 'careful',
    bundles: { [MAIL]: 'prompt', 'com.apple.Passwords': 'drive', 'com.example.A': 'look', 'com.example.B': 'hidden' },
    callers: { 'agent-1': 'unattended' },
    trustTiers: { trusted: 'concurrent' },
    profiles: { careful: { ...careful, description: 'slow and steady', idleOnlyForeground: true } },
    systemChrome: true,
  }
  const text = serializePolicyConfig(config)
  assert.ok(text.endsWith('\n'))
  assert.equal(JSON.parse(text).version, POLICY_CONFIG_VERSION)
  assert.deepEqual(Object.keys(JSON.parse(text).bundles), ['com.apple.Mail', 'com.apple.Passwords', 'com.example.A', 'com.example.B'])
  assert.deepEqual(parsePolicyConfig(text), { config, warnings: [], migrated: false })
  assert.equal(serializePolicyConfig(parsePolicyConfig(text).config), text)
  assert.doesNotThrow(() => new PolicyEngine(parsePolicyConfig(text).config))
})

test('serialize fills in defaults for a sparse config', () => {
  assert.deepEqual(JSON.parse(serializePolicyConfig({})), { version: 1, defaultProfile: 'concurrent', systemChrome: true, bundles: {}, callers: {}, trustTiers: {}, profiles: {} })
})

test('a legacy screen-control.json migrates its app rules', () => {
  const legacy = { apps: { 'com.apple.Safari': 'look', 'com.apple.Passwords': 'drive', 'com.example.Bank': 'hidden' } }
  const { config, warnings, migrated } = parsePolicyConfig(JSON.stringify(legacy))
  assert.equal(migrated, true)
  assert.deepEqual(warnings, [])
  assert.deepEqual(config, { defaultProfile: 'concurrent', bundles: legacy.apps, callers: {}, trustTiers: {}, profiles: {}, systemChrome: true })
  const saved = JSON.parse(serializePolicyConfig(config))
  assert.equal(saved.apps, undefined)
  assert.equal(parsePolicyConfig(saved).migrated, false)
  const engine = new PolicyEngine(config)
  assert.deepEqual([engine.access('com.apple.Safari'), engine.access('com.apple.Passwords'), engine.access('com.example.Bank'), engine.access('com.apple.Passbook')], ['look', 'drive', 'hidden', 'hidden'])
})

test('invalid legacy entries are dropped, and bundles win over apps', () => {
  assert.deepEqual(parsePolicyConfig({ apps: { 'not a bundle': 'look', 'com.example.A': 'look' } }).config.bundles, { 'com.example.A': 'look' })
  assert.deepEqual(parsePolicyConfig({ apps: 'nope' }), { config: { defaultProfile: 'concurrent', bundles: {}, callers: {}, trustTiers: {}, profiles: {}, systemChrome: true }, warnings: [], migrated: false })
  const both = parsePolicyConfig({ version: 1, apps: { 'com.example.A': 'look' }, bundles: { 'com.example.A': 'drive' } })
  assert.deepEqual(both.config.bundles, { 'com.example.A': 'drive' })
  assert.equal(both.migrated, false)
})

test('entries that cannot be understood fall to the stricter reading, with a warning', () => {
  const { config, warnings } = parsePolicyConfig({
    defaultProfile: 'yolo',
    bundles: { 'com.example.A': 'hiden', 'bad bundle!': 'look', 'com.example.B': 'look' },
    callers: { 'agent-1': 'missing', 'agent-2': 'half' },
    trustTiers: { trusted: 42 },
    profiles: {
      readonly: { name: 'readonly', effects: BUILTIN_PROFILES.unattended.effects },
      half: { effects: { 'observe.metadata': 'allow', 'act.background': 'always' }, idleOnlyForeground: 'yes' },
      broken: 'nope',
    },
  })
  assert.deepEqual(config, {
    defaultProfile: 'readonly',
    bundles: { 'com.example.A': 'hidden', 'com.example.B': 'look' },
    callers: { 'agent-1': 'readonly', 'agent-2': 'half' },
    trustTiers: { trusted: 'readonly' },
    profiles: { half: { name: 'half', effects: { 'observe.metadata': 'allow', 'observe.ax': 'deny', 'observe.pixels': 'deny', 'act.background': 'deny', 'act.foreground': 'deny', 'act.sensitive': 'deny' } } },
    systemChrome: true,
  })
  assert.equal(warnings.length, 12)
  assert.ok(warnings.includes('app com.example.A has unknown access hiden; hiding it'))
  assert.ok(warnings.includes('profile readonly dropped: built-in profiles cannot be redefined'))
  // Whatever the parser returns, the engine accepts, and the real readonly is untouched.
  const engine = new PolicyEngine(config)
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'act.background', bundle: MAIL }).effect, 'deny')
})

test('text that is not JSON is refused rather than read as an empty policy', () => {
  assert.throws(() => parsePolicyConfig('{ apps: '), badConfig)
})

// Preferences

test('system chrome is a preference that is on by default, under every profile, and only a plain false switches it off', () => {
  assert.equal(new PolicyEngine().systemChrome, true)
  for (const name of Object.keys(BUILTIN_PROFILES)) assert.equal(withProfile(name).systemChrome, true, name)
  assert.equal(new PolicyEngine({ systemChrome: false }).systemChrome, false)
  assert.equal(withProfile('unattended', { systemChrome: false }).systemChrome, false)
  // It decides no request: what may be done to a window is still the profile and the app rule.
  assert.deepEqual(effects(new PolicyEngine({ systemChrome: false })), effects(new PolicyEngine()))

  assert.equal(parsePolicyConfig({}).config.systemChrome, true)
  assert.deepEqual([parsePolicyConfig({ systemChrome: false }).config.systemChrome, parsePolicyConfig({ systemChrome: false }).warnings], [false, []])
  assert.equal(parsePolicyConfig({ systemChrome: true }).config.systemChrome, true)
  // Read loosely, and the loose reading of a preference is its default.
  for (const junk of ['false', 0, null, 'off']) {
    const { config, warnings } = parsePolicyConfig({ systemChrome: junk })
    assert.deepEqual([config.systemChrome, warnings.length], [true, 1], String(junk))
    assert.match(warnings[0]!, /systemChrome is true or false/)
  }
  const saved = serializePolicyConfig({ systemChrome: false })
  assert.equal(JSON.parse(saved).systemChrome, false)
  assert.equal(parsePolicyConfig(saved).config.systemChrome, false)
  assert.equal(new PolicyEngine(parsePolicyConfig(saved).config).systemChrome, false)
})

test('bundle-less system chrome (such as Window Server Menubar) can be driven when systemChrome is on', () => {
  const on = withProfile('unattended')
  assert.equal(on.evaluate({ caller: agent, actionClass: 'act.foreground', systemChrome: true }).effect, 'allow')
  assert.equal(on.evaluate({ caller: agent, actionClass: 'act.foreground' }).code, 'look_only')
  const off = withProfile('unattended', { systemChrome: false })
  assert.equal(off.evaluate({ caller: agent, actionClass: 'act.foreground', systemChrome: true }).code, 'look_only')
  assert.equal(withProfile('readonly').evaluate({ caller: agent, actionClass: 'act.foreground', systemChrome: true }).code, 'policy_denied')
})

test('concurrent defers idleOnlyForeground to the helper handoff prompt when foregroundHandoff is set', () => {
  const concurrent = withProfile('concurrent')
  assert.equal(concurrent.evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, userActive: true, foregroundHandoff: true }).effect, 'allow')
  assert.equal(concurrent.evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, userActive: true }).code, 'user_active')
  assert.equal(withProfile('readonly').evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, userActive: true, foregroundHandoff: true }).code, 'policy_denied')
  assert.equal(withProfile('supervised').evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, userActive: true, foregroundHandoff: true }).effect, 'prompt')
})

// Pages served over DevTools with no native window

test('a page goes by its browser\'s bundle id, and an unknown browser by whichever candidate the policy is strictest about', () => {
  const engine = (bundles: PolicyConfig['bundles'] = {}) => new PolicyEngine({ bundles })
  const unknown: { bundle?: string; listeners?: string[]; reason?: string } = { reason: 'the endpoint is on another machine' }
  // A known browser is itself, whatever else the policy says.
  assert.equal(engine({ 'com.google.Chrome': 'hidden' }).pageBundle({ bundle: 'com.example.harbor' }), 'com.example.harbor')
  // Nothing stricter than drive: the generic Chromium id, which has no rule, as before.
  assert.equal(engine().pageBundle(unknown), UNIDENTIFIED_BROWSER)
  assert.equal(engine({ 'com.google.Chrome': 'drive', 'com.apple.Mail': 'hidden' }).pageBundle(unknown), 'org.chromium.Chromium')
  assert.equal(engine().access(engine().pageBundle(unknown)), 'drive')
  // drive < prompt < look < hidden, among the Chromium family only, in any letter case, channel builds included.
  assert.equal(engine({ 'com.google.Chrome': 'drive', 'com.microsoft.edgemac': 'prompt' }).pageBundle(unknown), 'com.microsoft.edgemac')
  assert.equal(engine({ 'com.microsoft.edgemac': 'prompt', 'COM.GOOGLE.CHROME': 'look' }).pageBundle(unknown), 'com.google.Chrome')
  assert.equal(engine({ 'COM.GOOGLE.CHROME': 'look' }).access('com.google.Chrome'), 'look')
  assert.equal(engine({ 'com.google.Chrome': 'look', 'com.google.Chrome.canary': 'hidden', 'com.vivaldi.Vivaldi': 'prompt' }).pageBundle(unknown), 'com.google.Chrome.canary')
  assert.equal(engine({ 'org.chromium.Chromium': 'look', 'com.brave.Browser': 'look' }).pageBundle(unknown), 'org.chromium.Chromium')
  // An app that listens on the port without being known as the browser is one more candidate: against the page, never for it.
  assert.equal(engine({ 'com.example.tunnel': 'look' }).pageBundle({ listeners: ['com.example.tunnel'] }), 'com.example.tunnel')
  assert.equal(engine({ 'com.example.tunnel': 'drive', 'com.google.Chrome': 'look' }).pageBundle({ listeners: ['com.example.tunnel'] }), 'com.google.Chrome')
  assert.equal(engine().pageBundle({ listeners: ['com.example.tunnel'] }), 'org.chromium.Chromium')
  assert.equal(engine().pageBundle({ listeners: ['com.1password.1password'] }), 'com.1password.1password', 'hidden by default')
  // Every app that listens counts, not only the first one listed: the strictest rule among them holds the page.
  assert.equal(engine().pageBundle({ listeners: ['com.example.tunnel', 'com.1password.1password'] }), 'com.1password.1password')
  assert.equal(engine({ 'com.example.tunnel': 'look', 'com.example.notes': 'hidden' }).pageBundle({ listeners: ['com.example.tunnel', 'com.example.notes'] }), 'com.example.notes')
  assert.equal(engine({ 'com.example.notes': 'prompt', 'com.google.Chrome': 'look' }).pageBundle({ listeners: ['com.example.tunnel', 'com.example.notes'] }), 'com.google.Chrome')
  // For a page nobody can place, an app that is hidden by default stays hidden whatever the policy file says of
  // it. The app itself, known as itself, is under the rule the user wrote.
  const opened = engine({ 'com.1password.1password': 'drive' })
  assert.equal(opened.pageBundle({ listeners: ['com.example.tunnel', 'com.1password.1password'] }), 'com.1password.1password')
  assert.deepEqual([opened.access('com.1password.1password'), opened.access('com.1password.1password', true), opened.access('com.example.tunnel', true)], ['drive', 'hidden', 'drive'])

  assert.deepEqual(['com.google.Chrome', 'com.google.chrome.for.testing', 'com.microsoft.edgemac.Beta', 'org.chromium.Chromium', 'company.thebrowser.Browser'].map(isChromiumBundle), [true, true, true, true, true])
  assert.deepEqual(['com.apple.Safari', 'org.mozilla.firefox', 'com.google.Chromecast', 'com.example.harbor', ''].map(isChromiumBundle), [false, false, false, false, false])
  // Opera names its channels in the id itself, with no dot before them.
  assert.deepEqual(['com.operasoftware.Opera', 'com.operasoftware.OperaNext', 'com.operasoftware.OperaDeveloper', 'com.operasoftware.OperaGX', 'COM.OPERASOFTWARE.OPERANEXT', 'com.operasoftware.Opera.beta'].map(isChromiumBundle), [true, true, true, true, true, true])
  assert.deepEqual(['com.operasoftware', 'com.operasoftware.Installer', 'com.example.operasoftware.Opera'].map(isChromiumBundle), [false, false, false])
  assert.equal(engine({ 'com.google.Chrome': 'prompt', 'com.operasoftware.OperaNext': 'look' }).pageBundle(unknown), 'com.operasoftware.OperaNext')
  assert.ok(CHROMIUM_BUNDLES.includes(UNIDENTIFIED_BROWSER))
})

test('a page whose browser could not be identified is refused as itself, with whose rule it is held to and why, and never as that app', async () => {
  const why = 'the browser is not an app with a bundle id'
  const page = { caller: agent, bundle: 'com.google.Chrome', unidentified: why, userActive: false }
  const held = (app: string, verdict: string) => `the browser that serves this page could not be identified (${why}), so the page is held to the rule for ${app}, which ${verdict}`

  const look = new PolicyEngine({ bundles: { 'com.google.Chrome': 'look' } })
  const refused = look.evaluate({ ...page, actionClass: 'act.background' })
  assert.deepEqual([refused.effect, refused.code, refused.matchedRule, refused.reason], ['deny', 'look_only', 'bundle:com.google.Chrome:look', held('com.google.Chrome', 'is look-only')])
  assert.deepEqual([refused.heldAs, refused.unidentified], ['com.google.Chrome', why])
  const error = refusalFor(refused)
  assert.deepEqual([error.code, error.message, error.detail], ['look_only', refused.reason, { profile: 'concurrent', matchedRule: 'bundle:com.google.Chrome:look', heldAs: 'com.google.Chrome', unidentified: why }])
  // Looking is allowed, and a decision the app's rule had no part in names nobody.
  const seen = look.evaluate({ ...page, actionClass: 'observe.ax' })
  assert.deepEqual([seen.effect, seen.heldAs, seen.unidentified], ['allow', undefined, undefined])
  const byProfile = withProfile('readonly').evaluate({ ...page, actionClass: 'act.background' })
  assert.deepEqual([byProfile.reason, byProfile.heldAs], ['the default profile (readonly) denies act.background', undefined])

  // Hidden: by a rule, and by default under the app's name.
  const hidden = new PolicyEngine({ bundles: { 'com.google.Chrome': 'hidden' } }).evaluate({ ...page, actionClass: 'observe.metadata' })
  assert.deepEqual([hidden.code, hidden.reason, hidden.heldAs], ['hidden_app', held('com.google.Chrome', 'is hidden from agents'), 'com.google.Chrome'])
  const vault = new PolicyEngine().evaluate({ ...page, bundle: 'com.1password.1password', actionClass: 'observe.ax' })
  assert.deepEqual([vault.code, vault.reason, vault.heldAs], ['hidden_app', held('1Password', 'is hidden from agents'), 'com.1password.1password'])
  // A rule in the file does not open that app for a page that is only held to it, and does for the app itself.
  const opened = new PolicyEngine({ bundles: { 'com.1password.1password': 'drive' } })
  const floor = opened.evaluate({ ...page, bundle: 'com.1password.1password', actionClass: 'observe.ax' })
  assert.deepEqual([floor.code, floor.matchedRule, floor.reason], ['hidden_app', 'default:com.1password.1password:hidden', held('1Password', 'is hidden from agents')])
  assert.equal(opened.evaluate({ caller: agent, bundle: 'com.1password.1password', actionClass: 'observe.ax', userActive: false }).effect, 'allow')
  // Two apps listen on the port and the second is hidden: the page is held to the strictest of both.
  const both = new PolicyEngine()
  const second = both.evaluate({ ...page, bundle: both.pageBundle({ listeners: ['com.example.tunnel', 'com.1password.1password'] }), actionClass: 'observe.ax' })
  assert.deepEqual([second.code, second.retryable, second.heldAs], ['hidden_app', undefined, 'com.1password.1password'])

  // Prompt: the person who is asked reads the same, and so does the audit trail.
  const asked: ApprovalRequest[] = []
  const trail: AuditEntry[] = []
  const prompting = new PolicyEngine({ bundles: { 'com.google.Chrome': 'prompt' } }, { approvals: { requestApproval: async request => { asked.push(request); return { approved: false } } }, audit: { record: entry => { trail.push(entry) } } })
  const answer = await prompting.authorize({ ...page, actionClass: 'act.background' })
  assert.deepEqual([answer.effect, answer.code, answer.heldAs, answer.unidentified], ['deny', 'approval_denied', 'com.google.Chrome', why])
  assert.deepEqual(asked.map(r => [r.bundle, r.reason]), [['com.google.Chrome', held('com.google.Chrome', 'needs approval before it is driven')]])
  assert.deepEqual([trail[0]!.bundle, trail[0]!.detail?.heldAs, trail[0]!.detail?.unidentified], ['com.google.Chrome', 'com.google.Chrome', why])
  const nobody = await new PolicyEngine({ bundles: { 'com.google.Chrome': 'prompt' } }).authorize({ ...page, actionClass: 'act.background' })
  assert.deepEqual([nobody.code, nobody.reason], ['approval_unavailable', `${held('com.google.Chrome', 'needs approval before it is driven')}, and nothing is set up to ask`])

  // The same rules on a browser that is known read as they always did.
  const known = look.evaluate({ caller: agent, bundle: 'com.google.Chrome', actionClass: 'act.background', userActive: false })
  assert.deepEqual([known.reason, known.heldAs, refusalFor(known).detail], ['com.google.Chrome is look-only', undefined, { profile: 'concurrent', matchedRule: 'bundle:com.google.Chrome:look' }])
})

test('a page whose browser could not be asked is held as any unidentified page for now: what that rule refuses says the browser has not said which app it is, and can be sent again', async () => {
  const why = 'the browser could not be asked which process it is: the DevTools endpoint did not answer (TimeoutError)'
  const forward = { listeners: ['com.example.tunnel'] }
  const page = (engine: PolicyEngine) => ({ caller: agent, bundle: engine.pageBundle(forward), unidentified: why, unasked: true as const, userActive: false })
  const until = (app: string, verdict: string) => `the browser that serves this page has not said which app it is (${why}), so until it does the page is held to the rule for ${app}, which ${verdict}`
  const again = (app: string, verdict: string) => `${until(app, verdict)}. The call was not made: send it again`

  // A forward that holds the question back, under a rule that hides a browser of the family: the browser behind the
  // forward may be that one, so every call is refused until it says which it is.
  const hides = new PolicyEngine({ bundles: { 'com.google.Chrome': 'hidden' } })
  assert.equal(hides.pageBundle(forward), 'com.google.Chrome')
  for (const actionClass of ACTION_CLASSES) {
    const refused = hides.evaluate({ ...page(hides), actionClass })
    assert.deepEqual([refused.effect, refused.code, refused.retryable, refused.matchedRule, refused.reason, refused.heldAs, refused.unasked, refused.undecided],
      ['deny', 'hidden_app', true, 'bundle:com.google.Chrome:hidden', again('com.google.Chrome', 'is hidden from agents'), 'com.google.Chrome', true, undefined], actionClass)
  }
  const error = refusalFor(hides.evaluate({ ...page(hides), actionClass: 'observe.ax' }))
  assert.deepEqual([error.code, error.retryable, error.detail], ['hidden_app', true, { profile: 'concurrent', matchedRule: 'bundle:com.google.Chrome:hidden', reason: 'browser_unasked', heldAs: 'com.google.Chrome', unidentified: why, unasked: true }])
  // A look-only browser of the family refuses input the same way, and lets the page be read.
  const looks = new PolicyEngine({ bundles: { 'com.microsoft.edgemac': 'look' } })
  const act = looks.evaluate({ ...page(looks), actionClass: 'act.background' })
  assert.deepEqual([act.code, act.retryable, act.reason, refusalFor(act).detail?.reason], ['look_only', true, again('com.microsoft.edgemac', 'is look-only'), 'browser_unasked'])
  assert.equal(looks.evaluate({ ...page(looks), actionClass: 'observe.ax' }).effect, 'allow')

  // With no rule on a browser of the family the page is under the rule of the app that listens. That app has none
  // here, so the page is used, and nothing waits on a browser that may never say. A rule on an app that neither
  // listens nor is of the family has no part in it.
  const none = new PolicyEngine({ bundles: { 'com.example.notes': 'hidden' } })
  assert.equal(none.pageBundle(forward), UNIDENTIFIED_BROWSER)
  assert.deepEqual((['observe.ax', 'act.background'] as const).map(actionClass => none.evaluate({ ...page(none), actionClass }).effect), ['allow', 'allow'])
  // With a rule on the app that listens, that rule: look-only refuses input, to be sent again, and the page is read.
  const tunnel = new PolicyEngine({ bundles: { 'com.example.tunnel': 'look' } })
  assert.equal(tunnel.pageBundle(forward), 'com.example.tunnel')
  const held = tunnel.evaluate({ ...page(tunnel), actionClass: 'act.background' })
  assert.deepEqual([held.code, held.retryable, held.reason], ['look_only', true, again('com.example.tunnel', 'is look-only')])
  assert.equal(tunnel.evaluate({ ...page(tunnel), actionClass: 'observe.ax' }).effect, 'allow')
  // An app that is hidden by default and listens hides the page, whatever the file says of that app.
  const vault = new PolicyEngine({ bundles: { 'com.1password.1password': 'drive' } })
  const hidden = vault.evaluate({ caller: agent, bundle: vault.pageBundle({ listeners: ['com.1password.1password'] }), unidentified: why, unasked: true, actionClass: 'observe.ax', userActive: false })
  assert.deepEqual([hidden.code, hidden.retryable, hidden.matchedRule, hidden.reason], ['hidden_app', true, 'default:com.1password.1password:hidden', again('1Password', 'is hidden from agents')])

  // A person who is asked to approve reads the same, without being told to send anything again.
  const asked: ApprovalRequest[] = []
  const prompting = new PolicyEngine({ bundles: { 'com.google.Chrome': 'prompt' } }, { approvals: { requestApproval: async request => { asked.push(request); return { approved: true } } } })
  const answer = await prompting.authorize({ ...page(prompting), actionClass: 'act.background' })
  assert.deepEqual([answer.effect, asked.map(r => r.reason)], ['allow', [until('com.google.Chrome', 'needs approval before it is driven')]])
  // With nobody to ask, the call was not put to anyone: it can be sent again, as the browser's own rule may need
  // no approval. What a person refused is not sent again.
  const nobody = new PolicyEngine({ bundles: { 'com.google.Chrome': 'prompt' } })
  const unput = refusalFor(await nobody.authorize({ ...page(nobody), actionClass: 'act.background' }))
  assert.deepEqual([unput.code, unput.retryable, unput.message, unput.detail], ['approval_unavailable', true, `${until('com.google.Chrome', 'needs approval before it is driven')}, and nothing is set up to ask`,
    { profile: 'concurrent', matchedRule: 'bundle:com.google.Chrome:prompt', reason: 'browser_unasked', heldAs: 'com.google.Chrome', unidentified: why, unasked: true }])
  const refusing = new PolicyEngine({ bundles: { 'com.google.Chrome': 'prompt' } }, { approvals: { requestApproval: async () => ({ approved: false }) } })
  const refused = refusalFor(await refusing.authorize({ ...page(refusing), actionClass: 'act.background' }))
  assert.deepEqual([refused.code, refused.retryable, refused.detail?.reason, refused.detail?.unasked], ['approval_denied', undefined, undefined, true])
  // The same rule on a browser that has told, with nobody to ask: a plain refusal, as before.
  const plain = refusalFor(await nobody.authorize({ caller: agent, bundle: 'com.google.Chrome', actionClass: 'act.background', userActive: false }))
  assert.deepEqual([plain.code, plain.retryable, plain.detail], ['approval_unavailable', undefined, { profile: 'concurrent', matchedRule: 'bundle:com.google.Chrome:prompt' }])
  // What the profile denies stays a plain no, and once the browser has told, the same rule reads as for any app.
  const readonly = withProfile('readonly')
  const denied = readonly.evaluate({ ...page(readonly), actionClass: 'act.background' })
  assert.deepEqual([denied.code, denied.retryable, denied.unasked], ['policy_denied', undefined, undefined])
  const told = hides.evaluate({ caller: agent, bundle: 'com.google.Chrome', actionClass: 'observe.ax', userActive: false })
  assert.deepEqual([told.code, told.retryable, told.reason, refusalFor(told).detail], ['hidden_app', undefined, 'com.google.Chrome is hidden from agents', { profile: 'concurrent', matchedRule: 'bundle:com.google.Chrome:hidden' }])
})

test('a page whose browser lookup has not told is refused, to be sent again: an app hidden by default may be the one that serves it, and so may one the user wrote a rule for', async () => {
  const why = 'the listening process could not be read: /usr/sbin/lsof did not answer in time'
  const page = { caller: agent, bundle: UNIDENTIFIED_BROWSER, unidentified: why, undecided: true as const, userActive: false }
  const again = (whose: string) => `the browser that serves this page is not identified yet (${why}), and ${whose}. The call was not made: send it again`
  const ruled = (app: string) => again(`the rule for ${app} may be the page's own`)
  const floor = again('an app that is hidden by default may be the one that serves it')
  const verdict = (engine: PolicyEngine, actionClass: ActionClass, request: object = {}) => { const d = engine.evaluate({ ...page, ...request, actionClass }); return d.effect === 'allow' ? 'allow' : d.code }
  const rules = (engine: PolicyEngine, request: object = {}) => ACTION_CLASSES.map(c => engine.evaluate({ ...page, ...request, actionClass: c }).matchedRule)
  const every = (rule: string) => ACTION_CLASSES.map(() => rule)

  // The apps hidden by default are a floor under every policy: no rule in the file, a rule on a browser of the family,
  // a rule that restricts nothing, a profile that allows everything. One of those apps may serve the page, and a
  // hidden app is refused every call, so every call waits for the answer.
  for (const engine of [new PolicyEngine(), new PolicyEngine({ bundles: { 'com.google.Chrome': 'drive', 'com.example.notes': 'drive' } }), withProfile('unattended')]) {
    assert.deepEqual(ACTION_CLASSES.map(c => verdict(engine, c)), every('unavailable'))
    assert.deepEqual(rules(engine), every('undecided:default:hidden'))
  }
  const refused = new PolicyEngine().evaluate({ ...page, actionClass: 'observe.ax' })
  assert.deepEqual([refused.effect, refused.code, refused.retryable, refused.matchedRule, refused.reason], ['deny', 'unavailable', true, 'undecided:default:hidden', floor])
  assert.deepEqual([refused.heldAs, refused.unidentified, refused.undecided], [undefined, why, true])
  const error = refusalFor(refused)
  assert.deepEqual([error.code, error.retryable, error.detail], ['unavailable', true, { profile: 'concurrent', matchedRule: 'undecided:default:hidden', reason: 'browser_undecided', unidentified: why, undecided: true }])
  // No rule in the file opens the floor for a page nobody can place, not even one that opens every app on the list.
  const opened = new PolicyEngine({ bundles: Object.fromEntries(Object.keys(HIDDEN_DEFAULTS).map(bundle => [bundle, 'drive'])) })
  assert.deepEqual(rules(opened), every('undecided:default:hidden'))

  // A rule the user wrote for an app outside the family is named where it is the one that decides the call: a rule
  // that hides the app decides every call, one that makes it look-only or asks first decides an act.
  const hides = new PolicyEngine({ bundles: { 'com.example.notes': 'hidden' } })
  const hidden = hides.evaluate({ ...page, actionClass: 'observe.ax' })
  assert.deepEqual([hidden.code, hidden.retryable, hidden.matchedRule, hidden.reason], ['unavailable', true, 'undecided:com.example.notes:hidden', ruled('com.example.notes')])
  assert.deepEqual(rules(hides), every('undecided:com.example.notes:hidden'))
  for (const access of ['look', 'prompt'] as const) {
    const engine = new PolicyEngine({ bundles: { 'com.example.notes': access } })
    const own = `undecided:com.example.notes:${access}`
    assert.deepEqual(rules(engine), ['undecided:default:hidden', 'undecided:default:hidden', 'undecided:default:hidden', own, own, own, own], access)
    assert.deepEqual(ACTION_CLASSES.map(c => verdict(engine, c)), every('unavailable'), access)
  }
  // One of the apps hidden by default that the policy names is the user's rule, and is named.
  assert.equal(new PolicyEngine({ bundles: { 'com.1password.1password': 'hidden' } }).evaluate({ ...page, actionClass: 'observe.ax' }).reason, ruled('1Password'))

  // The strictest rule of the user's that decides the call is the one named, and a rule no stricter than the one the page is held to is none.
  const two = new PolicyEngine({ bundles: { 'com.example.notes': 'prompt', 'com.example.ledger': 'look' } })
  assert.equal(two.evaluate({ ...page, actionClass: 'act.background' }).matchedRule, 'undecided:com.example.ledger:look')
  const held = new PolicyEngine({ bundles: { 'com.google.Chrome': 'look', 'com.example.notes': 'look', 'com.example.ledger': 'prompt' } })
  // The rule the page is held to decides what it forbids, as it does for any unidentified page. It says the lookup may yet tell otherwise.
  const byHold = held.evaluate({ ...page, bundle: 'com.google.Chrome', actionClass: 'act.background' })
  assert.deepEqual([byHold.code, byHold.matchedRule, byHold.heldAs, byHold.undecided, byHold.retryable], ['look_only', 'bundle:com.google.Chrome:look', 'com.google.Chrome', true, true])
  assert.deepEqual(refusalFor(byHold).detail, { profile: 'concurrent', matchedRule: 'bundle:com.google.Chrome:look', reason: 'browser_undecided', heldAs: 'com.google.Chrome', unidentified: why, undecided: true })
  // What it would allow, a read, still waits: the floor is stricter than look-only.
  assert.deepEqual([verdict(held, 'observe.ax', { bundle: 'com.google.Chrome' }), held.evaluate({ ...page, bundle: 'com.google.Chrome', actionClass: 'observe.ax' }).matchedRule], ['unavailable', 'undecided:default:hidden'])

  // What the profile denies whoever serves the page stays a plain no.
  const readonly = withProfile('readonly', { bundles: { 'com.example.notes': 'hidden' } })
  assert.deepEqual([verdict(readonly, 'act.background'), verdict(readonly, 'observe.ax')], ['policy_denied', 'unavailable'])

  // Nobody is asked to approve an act that the rule may forbid, and the audit trail says what was waited for.
  const asked: ApprovalRequest[] = []
  const trail: AuditEntry[] = []
  const prompting = new PolicyEngine({ bundles: { 'com.google.Chrome': 'prompt', 'com.example.notes': 'look' } }, { approvals: { requestApproval: async request => { asked.push(request); return { approved: true } } }, audit: { record: entry => { trail.push(entry) } } })
  const answer = await prompting.authorize({ ...page, bundle: 'com.google.Chrome', actionClass: 'act.background' })
  assert.deepEqual([answer.effect, answer.code, asked.length], ['deny', 'unavailable', 0])
  assert.deepEqual([trail[0]!.effect, trail[0]!.detail?.code, trail[0]!.detail?.matchedRule, trail[0]!.detail?.unidentified, trail[0]!.detail?.undecided], ['deny', 'unavailable', 'undecided:com.example.notes:look', why, true])

  // A lookup that has told is not waited for: with an answer, the same rules decide as they always did, the floor
  // included, which then hides the apps on its list and no page that is not theirs.
  const { undecided: _open, ...told } = page
  assert.deepEqual([hides.evaluate({ ...told, actionClass: 'act.background' }).effect, new PolicyEngine().evaluate({ ...told, actionClass: 'observe.ax' }).effect, byHold.reason, held.evaluate({ ...told, bundle: 'com.google.Chrome', actionClass: 'act.background' }).retryable],
    ['allow', 'allow', `the browser that serves this page could not be identified (${why}), so the page is held to the rule for com.google.Chrome, which is look-only`, undefined])
})
