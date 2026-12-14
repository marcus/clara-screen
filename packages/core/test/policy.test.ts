import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  ACTION_CLASSES, BUILTIN_PROFILES, HIDDEN_DEFAULTS, POLICY_CONFIG_VERSION, PolicyEngine,
  parsePolicyConfig, refusalFor, serializePolicyConfig,
} from '../src/policy/index.ts'
import type { ActionClass, Effect, PolicyConfig, RiskProfile } from '../src/policy/index.ts'
import { ScreenRefusal, refuseUnknownKeys } from '../src/types.ts'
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
  for (const label of ['1Password', 'Bitwarden', 'Dashlane', 'LastPass', 'Keychain Access', 'Passwords', 'Apple Pay sheet', 'App Store payment sheet', 'Wallet']) assert.ok(labels.includes(label), label)
  // An id each default covers: the id itself, or one that starts with what a rule ending in * names.
  const covered = (rule: string): string => rule.endsWith('*') ? `${rule.slice(0, -1)}x` : rule
  for (const profile of Object.keys(BUILTIN_PROFILES)) for (const bundle of Object.keys(HIDDEN_DEFAULTS).map(covered)) {
    const engine = withProfile(profile)
    assert.deepEqual(effects(engine, agent, { bundle, userActive: false }), Array(7).fill('deny'), `${profile} ${bundle}`)
    assert.equal(engine.evaluate({ caller: agent, actionClass: 'observe.metadata', bundle }).code, 'hidden_app')
  }
  const d = new PolicyEngine().evaluate({ caller: agent, actionClass: 'observe.pixels', bundle: 'com.1password.1password' })
  assert.equal(d.matchedRule, 'default:com.1password.*:hidden')
  assert.equal(d.reason, '1Password is hidden from agents')
})

test('a default covers a whole family of apps, and nothing that only looks like one', () => {
  const engine = new PolicyEngine()
  for (const bundle of [
    'com.1password.1password', 'com.1password.safari', 'com.agilebits.onepassword7', 'com.agilebits.onepassword-osx', 'com.bitwarden.desktop',
    'com.dashlane.Dashlane', 'com.lastpass.LastPass', 'com.yubico.ykman', 'com.apple.Passwords.MenuBarExtra', 'com.apple.PassbookUIService',
    'com.apple.AuthenticationServicesCore.AuthenticationServicesAgent',
  ]) assert.equal(engine.access(bundle), 'hidden', bundle)
  // A family ends where its rule says: the dot is part of it, and a name that merely contains it is another app.
  for (const bundle of ['com.1passwords.app', 'com.example.1password', 'com.example.bitwarden.desktop', 'com.apple.TextEdit']) assert.equal(engine.access(bundle), 'drive', bundle)
})

test('the helper keeps the same built-in list, so a default means the same thing on both sides', () => {
  const swift = readFileSync(new URL('../../../native/Sources/ScreenCore/AppRules.swift', import.meta.url), 'utf8')
  const list = /static let builtin: \[String\] = \[([^\]]*)\]/.exec(swift)?.[1] ?? ''
  assert.deepEqual([...list.matchAll(/"([^"]+)"/g)].map(m => m[1]).sort(), Object.keys(HIDDEN_DEFAULTS).sort())
})

test('bundle ids match case-insensitively', () => {
  assert.equal(new PolicyEngine().access('COM.APPLE.passwords'), 'hidden')
  assert.equal(new PolicyEngine({ bundles: { 'com.Example.App': 'look' } }).access('com.example.app'), 'look')
  assert.equal(new PolicyEngine({ bundles: { 'com.Example.*': 'look' } }).access('COM.EXAMPLE.Editor'), 'look')
})

test('a rule ending in * covers a family, and the most specific rule decides', () => {
  const engine = withProfile('unattended', { bundles: {
    'com.example.*': 'hidden', 'com.example.editor': 'drive', 'com.example.tools.*': 'look', 'com.example.tools.vault': 'hidden', 'com.example.tools.vault.viewer*': 'prompt',
  } })
  const access = (bundle: string) => engine.access(bundle)
  // An exact id before any family, both ways: the named app is opened and the rest of its family stays hidden.
  assert.deepEqual(['com.example.editor', 'COM.Example.Editor', 'com.example.editor.helper', 'com.example.mail'].map(access), ['drive', 'drive', 'hidden', 'hidden'])
  // Then the longest family.
  assert.deepEqual(['com.example.tools.grep', 'com.example.tools.vault', 'com.example.tools.vault.viewer2', 'com.example.tools.vaults'].map(access), ['look', 'hidden', 'prompt', 'look'])
  // What comes before the * is read as written: it has to start the id, and nothing shorter matches.
  assert.deepEqual(['com.example', 'com.examples.app', 'org.com.example.app'].map(access), ['drive', 'drive', 'drive'])
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'observe.ax', bundle: 'com.example.mail' }).matchedRule, 'bundle:com.example.*:hidden')
  assert.deepEqual(effects(engine, agent, { bundle: 'com.example.tools.grep' }), ['allow', 'allow', 'allow', 'deny', 'deny', 'deny', 'deny'])
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'act.background', bundle: 'com.example.tools.grep' }).matchedRule, 'bundle:com.example.tools.*:look')
})

test('no rule opens an app on the built-in hidden list, however exactly it names the app', () => {
  // The helper hides these whatever a client states, so core answers as the helper will.
  const attempts: [rule: string, bundle: string][] = [
    ['com.apple.passwords', 'com.apple.Passwords'], ['com.1password.1password', 'com.1password.1password'], ['COM.1Password.*', 'com.1password.safari'],
    ['com.bitwarden.desktop*', 'com.bitwarden.desktop'], ['com.apple.Passwords*', 'com.apple.Passwords.MenuBarExtra'], ['com.apple.*', 'com.apple.keychainaccess'],
  ]
  for (const [rule, bundle] of attempts) for (const access of ['drive', 'look', 'prompt'] as const) {
    const engine = withProfile('unattended', { bundles: { [rule]: access } })
    assert.equal(engine.access(bundle), 'hidden', `${rule}: ${access}`)
    assert.deepEqual(effects(engine, agent, { bundle }), Array(7).fill('deny'), `${rule}: ${access}`)
  }
  const engine = withProfile('unattended', { bundles: { 'com.apple.passwords': 'drive', 'com.1password.1password': 'look', 'COM.Bitwarden.*': 'prompt', 'com.example.Notes': 'look' } })
  const d = engine.evaluate({ caller: agent, actionClass: 'observe.pixels', bundle: 'com.1password.1password' })
  assert.deepEqual([d.effect, d.code, d.matchedRule, d.reason], ['deny', 'hidden_app', 'default:com.1password.*:hidden', '1Password is hidden from agents'])
  // The helper is not asked to open what it will not open. A rule for any other app is stated as before.
  assert.deepEqual(engine.visibleBundles(), ['com.example.Notes'])
  for (const hidden of ['com.apple.Passwords', 'com.1password.*', 'com.bitwarden.*']) assert.ok(engine.hiddenBundles().includes(hidden), hidden)
})

test('a rule that also names apps off the built-in list still decides for those', () => {
  const engine = withProfile('unattended', { bundles: { 'com.apple.Passwords*': 'look', 'com.example.*': 'hidden', 'com.example.editor': 'drive' } })
  assert.deepEqual(['com.apple.Passwords', 'com.apple.Passwords.MenuBarExtra', 'com.apple.PasswordsHelper'].map(b => engine.access(b)), ['hidden', 'hidden', 'look'])
  assert.deepEqual(engine.visibleBundles(), ['com.apple.Passwords*', 'com.example.editor'], 'so the helper is told it, with the rule that opens an app in the user\'s own family')
})

test('a wider family rule never opens what the built-in list hides', () => {
  const engine = withProfile('unattended', { bundles: { 'com.apple.*': 'drive', 'com.*': 'look' } })
  const hidden = ['com.apple.Passwords', 'com.apple.keychainaccess', 'com.apple.Passwords.MenuBarExtra', 'com.apple.AuthenticationServicesCore.AuthenticationServicesAgent', 'com.1password.1password', 'com.bitwarden.desktop']
  assert.deepEqual(hidden.map(b => engine.access(b)), hidden.map(() => 'hidden'))
  // What the rules were written for still follows them.
  assert.deepEqual(['com.apple.TextEdit', 'com.example.app', 'org.example.app'].map(b => engine.access(b)), ['drive', 'look', 'drive'])
  // The other way round needs no care: a wide hidden rule hides everything under it that is not opened by name.
  const strict = withProfile('unattended', { bundles: { 'com.*': 'hidden', 'com.apple.TextEdit': 'drive' } })
  assert.deepEqual(['com.apple.Safari', 'com.apple.TextEdit', 'com.apple.Passwords'].map(b => strict.access(b)), ['hidden', 'drive', 'hidden'])
})

test('an app rule decides before a target classifier, which can only tighten what the rule left open', () => {
  const asked: string[] = []
  const config: PolicyConfig = { defaultProfile: 'unattended', bundles: { 'com.example.*': 'hidden', 'com.example.tools.*': 'look', 'com.example.forms.*': 'prompt', 'com.example.editor': 'drive' } }
  const decide = (verdict: Effect | 'act.sensitive', bundle: string) => {
    const engine = new PolicyEngine(config, { classify: facts => { asked.push(facts.bundle); return verdict } })
    const d = engine.evaluate({ caller: agent, actionClass: 'act.background', bundle, facts: { act: 'press', method: 'auto', bundle, window: 1, generation: 1, title: '' } })
    return [d.effect, d.code ?? d.matchedRule]
  }
  assert.deepEqual(decide('allow', 'com.example.mail'), ['deny', 'hidden_app'])
  assert.deepEqual(decide('allow', 'com.example.tools.grep'), ['deny', 'look_only'])
  assert.deepEqual(asked, [], 'a hidden or look-only app is refused before its control is described to anyone')
  assert.deepEqual(decide('allow', 'com.example.forms.order'), ['prompt', 'bundle:com.example.forms.*:prompt'])
  assert.deepEqual(decide('allow', 'com.example.editor'), ['allow', 'profile:unattended:act.background'])
  assert.deepEqual(decide('deny', 'com.example.editor'), ['deny', 'policy_denied'])
  assert.deepEqual(decide('prompt', 'com.example.editor'), ['prompt', 'target'])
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

test('hiddenBundles and bundleRules list the built-in list and the user\'s rules', () => {
  const engine = new PolicyEngine({ bundles: { [MAIL]: 'hidden', 'com.apple.passbook': 'look', 'com.example.Notes': 'prompt', 'COM.1Password.*': 'hidden' } })
  const hidden = engine.hiddenBundles()
  assert.ok(hidden.includes(MAIL) && hidden.includes('com.1password.*') && hidden.includes('com.apple.Passbook'))
  assert.equal(hidden.length, Object.keys(HIDDEN_DEFAULTS).length + 1, 'a family the user hides again is stated once')
  assert.deepEqual(engine.visibleBundles(), ['com.example.Notes'])
  const rules = engine.bundleRules()
  // A rule that names a built-in is listed as it was written, beside the entry that decides.
  assert.deepEqual(rules.filter(r => /passbook$/i.test(r.bundle)), [
    { bundle: 'com.apple.passbook', access: 'look', source: 'set' },
    { bundle: 'com.apple.Passbook', access: 'hidden', source: 'default', label: 'Wallet' },
  ])
  assert.deepEqual(rules.find(r => r.bundle === 'com.apple.keychainaccess'), { bundle: 'com.apple.keychainaccess', access: 'hidden', source: 'default', label: 'Keychain Access' })
  assert.equal(rules.length, Object.keys(HIDDEN_DEFAULTS).length + 4)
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
  // A * is read in one place only. Anywhere else the rule would match nothing, and say nothing.
  for (const rule of ['com.*.vault', '*.example', 'com.example.**', '*']) assert.throws(() => new PolicyEngine({ bundles: { [rule]: 'hidden' } }), badConfig, rule)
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
  // A decision names who asked, and their tier. The colour their cursor is drawn in is left out.
  await engine.authorize({ caller: { ...agent, colour: '#2f6fd0', trustTier: 'trusted' }, actionClass: 'observe.ax', bundle: MAIL })
  assert.deepEqual(entries[2]!.caller, { ...agent, trustTier: 'trusted' })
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
  // A rule for a built-in hidden app is kept as it was written, and named each time the file is read.
  assert.deepEqual(parsePolicyConfig(text), { config, warnings: ['app com.apple.Passwords stays hidden: it is on the built-in hidden list, which no rule opens'], migrated: false })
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
  assert.deepEqual(warnings, ['app com.apple.Passwords stays hidden: it is on the built-in hidden list, which no rule opens'])
  assert.deepEqual(config, { defaultProfile: 'concurrent', bundles: legacy.apps, callers: {}, trustTiers: {}, profiles: {}, systemChrome: true })
  const saved = JSON.parse(serializePolicyConfig(config))
  assert.equal(saved.apps, undefined)
  assert.equal(parsePolicyConfig(saved).migrated, false)
  const engine = new PolicyEngine(config)
  assert.deepEqual([engine.access('com.apple.Safari'), engine.access('com.apple.Passwords'), engine.access('com.example.Bank'), engine.access('com.apple.Passbook')], ['look', 'hidden', 'hidden', 'hidden'])
})

test('a rule in the file that names only built-in hidden apps is kept, has no effect and is named in warnings', () => {
  const { config, warnings } = parsePolicyConfig({ bundles: {
    'com.1password.1password': 'drive', 'COM.Bitwarden.*': 'prompt', 'com.agilebits.onepassword7*': 'look', 'com.apple.Passbook': 'nonsense',
    'com.apple.Passwords*': 'drive', 'com.apple.*': 'look', 'com.example.Notes': 'drive',
  } })
  const stays = (rule: string): string => `app ${rule} stays hidden: it is on the built-in hidden list, which no rule opens`
  assert.deepEqual(warnings, [stays('com.1password.1password'), stays('COM.Bitwarden.*'), stays('com.agilebits.onepassword7*'), 'app com.apple.Passbook has unknown access nonsense; hiding it'])
  assert.equal(config.bundles['com.1password.1password'], 'drive', 'what the owner wrote is not rewritten')
  const engine = new PolicyEngine({ ...config, defaultProfile: 'unattended' })
  assert.deepEqual(['com.1password.1password', 'com.bitwarden.desktop', 'com.agilebits.onepassword7', 'com.apple.Passbook', 'com.apple.Passwords'].map(b => engine.access(b)), Array(5).fill('hidden'))
  assert.deepEqual(['com.apple.PasswordsHelper', 'com.apple.TextEdit', 'com.example.Notes'].map(b => engine.access(b)), ['drive', 'look', 'drive'])
})

test('a legacy entry whose key cannot be read stops the file, and bundles win over apps', () => {
  assert.throws(() => parsePolicyConfig({ apps: { 'not a bundle': 'look', 'com.example.A': 'look' } }), badConfig)
  assert.throws(() => parsePolicyConfig({ apps: 'nope' }), badConfig)
  const both = parsePolicyConfig({ version: 1, apps: { 'com.example.A': 'look' }, bundles: { 'com.example.A': 'drive' } })
  assert.deepEqual(both.config.bundles, { 'com.example.A': 'drive' })
  assert.equal(both.migrated, false)
})

test('entries that cannot be understood fall to the stricter reading, with a warning', () => {
  const { config, warnings } = parsePolicyConfig({
    defaultProfile: 'yolo',
    bundles: { 'com.example.A': 'hiden', 'com.example.B': 'look' },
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
  assert.equal(warnings.length, 12)
  // A restriction that is there and cannot be read is kept: "yes" was read as off, and said nothing.
  assert.ok(warnings.includes('profile half: idleOnlyForeground is true or false, not "yes"; keeping the foreground for when the user is idle'))
  assert.ok(warnings.includes('app com.example.A has unknown access hiden; hiding it'))
  assert.ok(warnings.includes('profile readonly dropped: built-in profiles cannot be redefined'))
  // Whatever the parser returns, the engine accepts, and the real readonly is untouched.
  const engine = new PolicyEngine(config)
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'act.background', bundle: MAIL }).effect, 'deny')
})

test('a family rule is read from the file', () => {
  const { config, warnings } = parsePolicyConfig({ bundles: { 'com.example.*': 'look', 'com.example.Notes*': 'hidden' } })
  assert.deepEqual(config.bundles, { 'com.example.*': 'look', 'com.example.Notes*': 'hidden' })
  assert.deepEqual(warnings, [])
  const text = serializePolicyConfig(config)
  assert.deepEqual(parsePolicyConfig(text), { config, warnings: [], migrated: false })
  const engine = new PolicyEngine(config)
  assert.deepEqual([engine.access('com.example.Paint'), engine.access('com.example.NotesHelper'), engine.access('com.example.notes')], ['look', 'hidden', 'hidden'])
})

test('a key takes an underscore, which names itself: the rule is for that app and no other', () => {
  // Real bundle ids carry one, so the file reads it. It is no wildcard, and nothing stands in for it.
  const bundles = { 'com.example.some_app': 'hidden', 'com.example.Tools_*': 'look', 'com.example.tools_grep': 'drive' }
  const { config, warnings } = parsePolicyConfig(JSON.stringify({ version: 1, bundles }))
  assert.deepEqual([config.bundles, warnings], [bundles, []])
  assert.deepEqual(parsePolicyConfig(serializePolicyConfig(config)), { config, warnings: [], migrated: false })
  const engine = new PolicyEngine({ ...config, defaultProfile: 'unattended' })
  const access = (bundle: string) => engine.access(bundle)
  assert.deepEqual(['com.example.some_app', 'COM.Example.Some_App'].map(access), ['hidden', 'hidden'])
  assert.deepEqual(['com.example.someXapp', 'com.example.some-app', 'com.example.some.app', 'com.example.someapp', 'com.example.some_app2', 'com.example.some_ap'].map(access), Array(6).fill('drive'))
  // A family whose text ends in one is a family like any other, with an exact rule inside it.
  assert.deepEqual(['com.example.tools_sort', 'com.example.TOOLS_sort.helper', 'com.example.tools_grep', 'com.example.tools_grep.helper'].map(access), ['look', 'look', 'drive', 'look'])
  assert.deepEqual(['com.example.toolsXsort', 'com.example.tools-sort', 'com.example.tools.sort', 'com.example.tools'].map(access), Array(4).fill('drive'))
  assert.equal(engine.evaluate({ caller: agent, actionClass: 'observe.ax', bundle: 'com.example.some_app' }).matchedRule, 'bundle:com.example.some_app:hidden')
  // The helper is sent each rule as it was written.
  assert.ok(engine.hiddenBundles().includes('com.example.some_app'))
  assert.deepEqual(engine.visibleBundles().sort(), ['com.example.Tools_*', 'com.example.tools_grep'])
  assert.deepEqual(engine.bundleRules().filter(r => r.source === 'set').map(r => r.bundle).sort(), ['com.example.Tools_*', 'com.example.some_app', 'com.example.tools_grep'])
  // The other way round: a rule written with another character does not cover an id that has an underscore there.
  const others = parsePolicyConfig({ bundles: { 'com.example.my-app': 'hidden', 'com.example.my.app': 'hidden', 'com.example.my.*': 'hidden', 'com.example.myXapp': 'hidden' } })
  assert.equal(new PolicyEngine(others.config).access('com.example.my_app'), 'drive')
  // Two keys that differ in an underscore are two apps. Two that differ in case are one, as for any key.
  const two = parsePolicyConfig({ bundles: { 'com.example.my_app': 'hidden', 'com.example.my-app': 'look', 'com.example.My_App': 'drive' } })
  assert.deepEqual(two.config.bundles, { 'com.example.my_app': 'hidden', 'com.example.my-app': 'look' })
  assert.deepEqual(two.warnings, ['app com.example.My_App is also written com.example.my_app; keeping the stricter of the two rules, hidden'])
})

test('one app written twice in two cases keeps the stricter rule, whichever is read first', () => {
  const pairs: [string, string][] = [['hidden', 'drive'], ['look', 'prompt'], ['prompt', 'drive'], ['hidden', 'look'], ['look', 'drive']]
  for (const [strict, loose] of pairs) for (const order of ['strict first', 'loose first']) {
    const written: [string, string][] = [['com.example.App', strict], ['com.example.app', loose]]
    const bundles = Object.fromEntries(order === 'strict first' ? written : written.toReversed()) as PolicyConfig['bundles']
    const first = Object.keys(bundles!)[0]!, second = Object.keys(bundles!)[1]!
    assert.equal(new PolicyEngine({ bundles }).access('com.example.APP'), strict, `the engine, ${strict} and ${loose}, ${order}`)
    const { config, warnings } = parsePolicyConfig({ version: 1, bundles })
    assert.deepEqual(config.bundles, { [first]: strict }, `the file, ${strict} and ${loose}, ${order}`)
    assert.deepEqual(warnings, [`app ${second} is also written ${first}; keeping the stricter of the two rules, ${strict}`])
    // A save writes the app once, so reading the saved file cannot give another answer.
    const saved = parsePolicyConfig(serializePolicyConfig(config))
    assert.deepEqual([saved.config.bundles, saved.warnings], [{ [first]: strict }, []])
    assert.equal(new PolicyEngine(saved.config).access('com.example.app'), strict)
  }
  // A family is one rule too, and three spellings are still one app.
  const family = parsePolicyConfig({ bundles: { 'COM.Example.*': 'drive', 'com.example.*': 'look', 'Com.Example.*': 'prompt', 'com.example.Editor': 'drive' } })
  assert.deepEqual(family.config.bundles, { 'COM.Example.*': 'look', 'com.example.Editor': 'drive' })
  assert.equal(family.warnings.length, 2)
  assert.equal(new PolicyEngine({ bundles: { 'COM.Example.*': 'drive', 'com.example.*': 'look', 'Com.Example.*': 'prompt' } }).access('com.example.paint'), 'look')
  // A current `bundles` entry still replaces a legacy `apps` entry for the same app, in whatever case each is.
  const both = parsePolicyConfig({ version: 1, apps: { 'com.example.App': 'hidden' }, bundles: { 'com.example.app': 'look' } })
  assert.deepEqual([both.config.bundles, both.warnings], [{ 'com.example.app': 'look' }, []])
})

test('an app rule whose key cannot be read stops the file, as it stops the engine', () => {
  // Dropped with a warning, a rule meant to hide an app would leave it open: there is no stricter reading to fall to.
  const refused = (bundles: Record<string, string>): string => {
    try { parsePolicyConfig(JSON.stringify({ version: 1, bundles })) } catch (error) { if (badConfig(error)) return (error as ScreenRefusal).message; throw error }
    return 'read'
  }
  for (const key of ['com.*.vault', '*.example', 'com.example.**', '*', 'com.example.*.*']) {
    assert.equal(refused({ [key]: 'hidden' }), `app rule ${JSON.stringify(key)} cannot be read: a * goes once, at the end of a bundle id`, key)
    assert.throws(() => new PolicyEngine({ bundles: { [key]: 'hidden' } }), badConfig, key)
  }
  // A key that is not made of what a bundle id is made of. One with letters outside ASCII is among them: core and
  // the helper lower-case a few of those differently, and a rule has to read the same on both sides. An underscore
  // is read, but not in front: `__proto__` is no rule, and a plain object would swallow it without a word.
  for (const key of ['bad bundle!', 'com.example.my app', '', '.com.example', '_com.example.app', '__proto__', 'com.example.\u039f\u03a3', 'com.ex\u00e4mple.app', 'com.example.' + 'a'.repeat(250)]) {
    assert.match(refused({ [key]: 'hidden' }), /^app rule ".*cannot be read: a bundle id is up to 255 ASCII letters, digits, "\.", "-" and "_", and starts with a letter or digit$/, key)
  }
  assert.equal(refused({ 'com.example.app': 'hidden', 'com.example.-app.9': 'look', '9com.example.*': 'drive', 'com.example.my_app': 'prompt', 'a_': 'look' }), 'read')
  // The other rules in the file do not make up for it, and neither does a rule that would only have opened an app.
  assert.notEqual(refused({ 'com.example.Bank': 'hidden', 'com.*.vault': 'drive' }), 'read')
  assert.equal(refused({ ['com.example.' + 'a'.repeat(250)]: 'hidden' }).length < 180, true, 'a long key is cut in the message')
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
