import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ACTION_CLASSES, BUILTIN_PROFILES, HIDDEN_DEFAULTS, POLICY_CONFIG_VERSION, PolicyEngine,
  parsePolicyConfig, refusalFor, serializePolicyConfig,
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
  // A file that holds something else has no rules to fall back on.
  assert.throws(() => parsePolicyConfig([1]), badConfig)
})

test('a section that is not an object, or a file that is not one, stops it: read as empty, a list of apps to hide hid none', () => {
  const said = (input: unknown): string => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); return (error as ScreenRefusal).message } return assert.fail(`read: ${JSON.stringify(input)}`) }
  const effects = BUILTIN_PROFILES.concurrent.effects
  assert.equal(said({ bundles: ['com.example.ledger'] }), 'bundles in the policy file is an object, not ["com.example.ledger"]')
  assert.equal(said('{"callers":"readonly"}'), 'callers in the policy file is an object, not "readonly"')
  assert.equal(said({ trustTiers: 3 }), 'trustTiers in the policy file is an object, not 3')
  assert.equal(said({ profiles: [{ name: 'careful', effects }] }), 'profiles in the policy file is an object, not [{"name":"careful","effects":{"observe.m...')
  assert.equal(said({ apps: ['com.example.ledger'] }), 'apps in the policy file is an object, not ["com.example.ledger"]')
  // And a file that is not an object at all: as text, or as what an embedder parsed from it.
  for (const text of ['[]', '["readonly"]', '"readonly"', '7', 'true']) assert.equal(said(text), `the policy file is an object, not ${text}`)
  for (const parsed of [[], ['readonly'], 7, true]) assert.equal(said(parsed), `the policy file is an object, not ${JSON.stringify(parsed)}`)
  // Left out or null, a section has no rules, as before.
  assert.deepEqual(parsePolicyConfig({ bundles: null, callers: null, trustTiers: null, profiles: null, apps: null }), { config: { defaultProfile: 'concurrent', bundles: {}, callers: {}, trustTiers: {}, profiles: {}, systemChrome: true }, warnings: [], migrated: false })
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
  assert.throws(() => parsePolicyConfig({ apps: 'nope' }), badConfig)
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
    profiles: { half: { name: 'half', effects: { 'observe.metadata': 'allow', 'observe.ax': 'deny', 'observe.pixels': 'deny', 'act.background': 'deny', 'act.foreground': 'deny', 'act.sensitive': 'deny' }, idleOnlyForeground: true } },
    systemChrome: true,
  })
  assert.equal(warnings.length, 13)
  // A restriction that is there and cannot be read is kept: "yes" was read as off, and said nothing.
  assert.ok(warnings.includes('profile half: idleOnlyForeground is true or false, not "yes"; keeping the foreground for when the user is idle'))
  assert.ok(warnings.includes('app com.example.A has unknown access hiden; hiding it'))
  assert.ok(warnings.includes('profile readonly dropped: built-in profiles cannot be redefined'))
  // Whatever the parser returns, the engine accepts, and the real readonly is untouched.
  const engine = new PolicyEngine(config)
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'act.background', bundle: MAIL }).effect, 'deny')
})

test('text that is not JSON is refused rather than read as an empty policy', () => {
  assert.throws(() => parsePolicyConfig('{ apps: '), badConfig)
})

test('a key the file does not take stops it: a misspelt rule has no stricter reading, only the default', () => {
  /** The refusal the file is stopped with. */
  const refused = (input: unknown): ScreenRefusal => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); return error as ScreenRefusal } return assert.fail(`read: ${JSON.stringify(input)}`) }
  const takes = 'It takes version, defaultProfile, systemChrome, bundles, callers, trustTiers, profiles, apps'
  // Read loosely, each of these was the concurrent profile with nothing hidden and no warning.
  assert.deepEqual(refused({ defaultProfle: 'readonly' }).toJSON(), {
    code: 'bad_config', message: `the policy file does not take defaultProfle (did you mean defaultProfile?). ${takes}`,
    detail: { unknown: ['defaultProfle'], suggestions: { defaultProfle: 'defaultProfile' } },
  })
  assert.equal(refused('{"version":1,"bundels":{"com.example.ledger":"hidden"},"caller":{"agent-7":"readonly"}}').message, `the policy file does not take bundels (did you mean bundles?), caller (did you mean callers?). ${takes}`)
  assert.equal(refused({ default_profile: 'readonly', SystemChrome: false, trusttiers: {} }).message, `the policy file does not take default_profile (did you mean defaultProfile?), SystemChrome (did you mean systemChrome?), trusttiers (did you mean trustTiers?). ${takes}`)
  assert.equal(refused({ version: 1, notes: 'agents may not open the ledger' }).message, `the policy file does not take notes. ${takes}`)
  // Inside a profile of the file's own, a misspelt restriction was no restriction.
  const effects = BUILTIN_PROFILES.concurrent.effects
  assert.equal(refused({ profiles: { careful: { effects, idleOnlyForground: true } } }).message, 'profile careful does not take idleOnlyForground (did you mean idleOnlyForeground?). It takes name, description, effects, idleOnlyForeground')
  assert.equal(refused({ profiles: { careful: { effects, idle_only_foreground: true, Description: 'slow' } } }).message, 'profile careful does not take idle_only_foreground (did you mean idleOnlyForeground?), Description (did you mean description?). It takes name, description, effects, idleOnlyForeground')
  // A key that begins with $ or _ is the writer's own and no rule that was meant: a note, an editor's schema, a rule
  // set aside. It is passed over in the file and in a profile, and the rules beside it are read.
  const noted = parsePolicyConfig({ $schema: 'https://policy.example/schema.json', $comment: 'reviewed in spring', _comment: 'agents may not open the ledger', _bundles: { 'com.example.till': 'hidden' }, version: 1, defaultProfile: 'careful', bundles: { 'com.example.ledger': 'hidden' }, profiles: { careful: { _why: 'slow on purpose', $comment: 'x', effects, idleOnlyForeground: true } } })
  assert.deepEqual(noted, { config: { defaultProfile: 'careful', systemChrome: true, bundles: { 'com.example.ledger': 'hidden' }, callers: {}, trustTiers: {}, profiles: { careful: { name: 'careful', effects, idleOnlyForeground: true } } }, warnings: [], migrated: false })
  // Beside one, a key that is neither is still what stops the file, and only it is named.
  assert.deepEqual(refused({ _comment: 'the default', $schema: 'x', defaultProfle: 'readonly' }).detail, { unknown: ['defaultProfle'], suggestions: { defaultProfle: 'defaultProfile' } })
  assert.equal(refused({ profiles: { careful: { _why: 'slow', effects, idleOnlyForground: true } } }).detail?.unknown?.toString(), 'idleOnlyForground')
  // Only the first character makes a key the writer's: a name that merely holds one is a key like any other.
  for (const key of ['comment_', 'schema', 'comment$', '-comment', 'x_comment']) assert.equal(refused({ [key]: 'the default' }).message, `the policy file does not take ${key}. ${takes}`)
  // Every key the file does take is still read, in the current format and the legacy one.
  const whole = { version: 1, defaultProfile: 'careful', systemChrome: false, bundles: { [MAIL]: 'look' }, callers: { 'agent-7': 'readonly' }, trustTiers: { local: 'careful' }, profiles: { careful: { name: 'careful', description: 'slow', effects, idleOnlyForeground: true } }, apps: { 'com.example.ledger': 'hidden' } }
  assert.deepEqual(parsePolicyConfig(whole), {
    config: { defaultProfile: 'careful', systemChrome: false, bundles: { 'com.example.ledger': 'hidden', [MAIL]: 'look' }, callers: { 'agent-7': 'readonly' }, trustTiers: { local: 'careful' }, profiles: { careful: { name: 'careful', description: 'slow', effects, idleOnlyForeground: true } } },
    warnings: [], migrated: false,
  })
  assert.deepEqual(parsePolicyConfig(JSON.parse(serializePolicyConfig(parsePolicyConfig(whole).config))).warnings, [])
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

test('idleOnlyForeground that is there and cannot be read keeps the restriction, with a warning', () => {
  const effects = BUILTIN_PROFILES.concurrent.effects
  // Plain, it is what it says. Left out or null, the profile has none. Anything else was read as off, and said nothing.
  for (const [given, read, warned] of [[true, true, 0], [false, undefined, 0], [undefined, undefined, 0], [null, undefined, 0], ['true', true, 1], ['yes', true, 1], ['false', true, 1], [1, true, 1], [0, true, 1]] as const) {
    const { config, warnings } = parsePolicyConfig({ profiles: { careful: { effects, ...(given !== undefined ? { idleOnlyForeground: given } : {}) } } })
    assert.deepEqual([config.profiles.careful!.idleOnlyForeground, warnings.length], [read, warned], JSON.stringify(given))
  }
  assert.deepEqual(parsePolicyConfig({ profiles: { careful: { effects, idleOnlyForeground: 'false' } } }).warnings, ['profile careful: idleOnlyForeground is true or false, not "false"; keeping the foreground for when the user is idle'])
})
