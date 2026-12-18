import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  ACTION_CLASSES, BUILTIN_PROFILES, CHROMIUM_BUNDLES, HIDDEN_DEFAULTS, POLICY_CONFIG_VERSION, PolicyEngine, UNIDENTIFIED_BROWSER,
  isChromiumBundle, parsePolicyConfig, refusalFor, serializePolicyConfig,
} from '../src/policy/index.ts'
import type { ActionClass, Effect, PolicyConfig, RiskProfile } from '../src/policy/index.ts'
import { ScreenRefusal, refuseUnknownKeys } from '../src/types.ts'
import { CONSENT_BUNDLE_IDS } from '../src/capabilities/types.ts'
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
  // A consent click follows the ordinary class. Explicitly sensitive acts and clipboard still need approval.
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
  // A decision names who asked, and their tier. The colour their cursor is drawn in is left out.
  await engine.authorize({ caller: { ...agent, colour: '#2f6fd0', trustTier: 'trusted' }, actionClass: 'observe.ax', bundle: MAIL })
  assert.deepEqual(entries[2]!.caller, { ...agent, trustTier: 'trusted' })
  for (const record of [() => { throw new Error('disk full') }, async () => { throw new Error('disk full') }]) {
    const d = await new PolicyEngine({ defaultProfile: 'supervised' }, { audit: { record } }).authorize({ caller: agent, actionClass: 'act.background', bundle: MAIL })
    assert.equal(d.effect, 'allow')
  }
})

test('a decision\'s line keeps a description on one line and as far as 256 characters, and the person who approves is handed it as it came', async () => {
  const entries: AuditEntry[] = [], shown: (string | undefined)[] = []
  const engine = new PolicyEngine({ defaultProfile: 'supervised' }, { audit: { record: e => { entries.push(e) } }, approvals: { requestApproval: async asked => { shown.push(asked.targetDescription); return { approved: true } } } })
  const kept = async (targetDescription: string | undefined, auditDescription?: string): Promise<unknown> => {
    await engine.authorize({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, ...(targetDescription !== undefined ? { targetDescription } : {}), ...(auditDescription !== undefined ? { auditDescription } : {}) })
    return entries.at(-1)!.detail?.targetDescription
  }
  // A description that fits is on the line as it came, one of exactly 256 characters included.
  assert.deepEqual([await kept('click "Send" in Mail'), await kept('x'.repeat(256))], ['click "Send" in Mail', 'x'.repeat(256)])
  // One line: a break, a tab and a run of spaces are each one space, and none stands at either end. The person who
  // approves is handed the words as they came.
  const broken = '  click\n"Send"\r\n\tin   Mail \n'
  assert.deepEqual([await kept(broken), shown.at(-1)], ['click "Send" in Mail', broken])
  // A description of any length is a line of 256 characters and a mark, whoever wrote it and whatever it is made
  // of. One character over is cut too.
  assert.equal(await kept('Ledger '.repeat(149_797)), `${'Ledger '.repeat(37).slice(0, 256)}…`)
  assert.equal(await kept('x'.repeat(257)), `${'x'.repeat(256)}…`)
  assert.ok(entries.every(e => JSON.stringify(e).length < 2048), String(entries.map(e => JSON.stringify(e).length)))
  // Characters are counted, not the places they take in a string, and half of one is never kept: here the part that
  // is read ends in the middle of a character.
  const ship = '\u{1F6A2}'
  assert.equal(await kept(ship.repeat(300)), `${ship.repeat(256)}…`)
  const halved = await kept(`x${' '.repeat(1000)}${'y'.repeat(22)}${ship}${'z'.repeat(50)}`)
  assert.deepEqual([halved, /[\uD800-\uDFFF]/.test(String(halved))], [`x ${'y'.repeat(22)}…`, false])

  // Whoever asks may hand the line a text of its own. The line keeps that one, held the same way, and the person
  // who approves is shown the other and never this one.
  assert.deepEqual([await kept('reload in Timetable for the north pier', 'reload in Harbor Browser'), shown.at(-1)], ['reload in Harbor Browser', 'reload in Timetable for the north pier'])
  assert.equal(await kept('reload in Timetable for the north pier', `reload in ${'Harbor '.repeat(100)}`), `${`reload in ${'Harbor '.repeat(100)}`.slice(0, 256)}…`)
  assert.equal(await kept(undefined, 'reload in Harbor Browser'), 'reload in Harbor Browser')
  assert.equal(shown.at(-1), undefined)
  // An empty one: the line has no description, and does not fall back on what the person was shown.
  assert.equal(await kept('reload in Timetable for the north pier', ''), undefined)
  assert.deepEqual(['targetDescription' in entries.at(-1)!.detail!, shown.at(-1)], [false, 'reload in Timetable for the north pier'])
  assert.equal(entries.some(e => 'auditDescription' in e.detail! || JSON.stringify(e).includes('auditDescription')), false, 'the line has one key for it, the one it always had')

  // A request with target facts has no description on its line, whichever text it came with: there a line keeps
  // no words about the target at all.
  const facts = { act: 'press', method: 'ax', bundle: MAIL, window: 11, generation: 1, title: 'Compose', role: 'AXButton', label: 'Send', secure: false, ref: 'e3' } as const
  await engine.authorize({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, targetDescription: 'press "Send" in Compose', auditDescription: 'press in Mail', facts })
  assert.deepEqual([entries.at(-1)!.effect, 'targetDescription' in entries.at(-1)!.detail!], ['allow', false])

  // A denial that was made before any app was looked up is held the same way: what was asked for is on its line as
  // it was typed, as far as a line goes.
  const looking = new PolicyEngine({ defaultProfile: 'readonly' }, { audit: { record: e => { entries.push(e) } } })
  const path = `/Applications/${'Harbor Ledger '.repeat(40)}.app`
  looking.deniedWhateverApp(agent, 'act.background', 'open /Applications/Calculator.app')
  looking.deniedWhateverApp(agent, 'act.background', `open ${path}`)
  assert.deepEqual(entries.slice(-2).map(e => e.detail?.targetDescription), ['open /Applications/Calculator.app', `${`open ${path}`.slice(0, 256)}…`])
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
  // A file that holds something else has no rules to fall back on.
  assert.throws(() => parsePolicyConfig([1]), badConfig)
})

test('a section that is not an object, or a file that is not one, stops it: read as empty, a list of apps to hide hid none', () => {
  const said = (input: unknown): string => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); return (error as ScreenRefusal).message } return assert.fail(`read: ${JSON.stringify(input)}`) }
  const effects = BUILTIN_PROFILES.concurrent.effects
  assert.equal(said({ bundles: ['com.example.ledger'] }), 'bundles in the policy file is an object, not a list')
  assert.equal(said('{"callers":"readonly"}'), 'callers in the policy file is an object, not a text')
  assert.equal(said({ trustTiers: 3 }), 'trustTiers in the policy file is an object, not a number')
  assert.equal(said({ profiles: [{ name: 'careful', effects }] }), 'profiles in the policy file is an object, not a list')
  assert.equal(said({ apps: ['com.example.ledger'] }), 'apps in the policy file is an object, not a list')
  // And a file that is not an object at all: as text, or as what an embedder parsed from it. What stands there
  // instead is named by its kind, and not repeated.
  for (const [text, what] of [['[]', 'a list'], ['["readonly"]', 'a list'], ['"readonly"', 'a text'], ['7', 'a number'], ['true', 'true or false']] as const) assert.equal(said(text), `the policy file is an object, not ${what}`)
  for (const [parsed, what] of [[[], 'a list'], [['readonly'], 'a list'], [7, 'a number'], [true, 'true or false']] as const) assert.equal(said(parsed), `the policy file is an object, not ${what}`)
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
    // In the order the file keeps them, which is sorted.
    protectedHosts: ['10.0.0.0/8', 'intranet.example'],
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

test('a rule in the file for apps on the built-in hidden list is kept, opens none of them and is named in warnings', () => {
  const { config, warnings } = parsePolicyConfig({ bundles: {
    'com.1password.1password': 'drive', 'COM.Bitwarden.*': 'prompt', 'com.agilebits.onepassword7*': 'look', 'com.apple.Passbook': 'nonsense',
    'com.apple.Passwords*': 'drive', 'com.apple.*': 'look', 'com.example.Notes': 'drive',
  } })
  const stays = (rule: string): string => `app ${rule} stays hidden: it is on the built-in hidden list, which no rule opens`
  // A family that reaches past the list decides for the other apps it names, and the ones on the list are named:
  // `com.apple.Passwords*: drive` drives PasswordsHelper and leaves Passwords hidden.
  const underApple = ['com.apple.keychainaccess', 'com.apple.Passwords', 'com.apple.Passwords.MenuBarExtra', 'com.apple.AuthenticationServices*',
    'com.apple.PassKit.PaymentAuthorizationUIExtension', 'com.apple.AMSUIPaymentViewService', 'com.apple.Passbook', 'com.apple.PassbookUIService']
  assert.deepEqual(warnings, [
    stays('com.1password.1password'), stays('COM.Bitwarden.*'), stays('com.agilebits.onepassword7*'), 'app com.apple.Passbook has an access that is not drive, look, prompt or hidden; hiding it',
    'app com.apple.Passwords* does not open com.apple.Passwords, com.apple.Passwords.MenuBarExtra: they are on the built-in hidden list, which no rule opens',
    // A broad family names the first three and counts the rest: the warning is in every status reply.
    `app com.apple.* does not open ${underApple.slice(0, 3).join(', ')} and ${underApple.length - 3} more: they are on the built-in hidden list, which no rule opens`,
  ])
  assert.equal(underApple.length, 8)
  // One app under it is named as one, a vendor's whole family as the list writes it, and in any case. A family
  // that hides, and one that reaches nothing on the list, say nothing.
  const covering = parsePolicyConfig({ bundles: { 'COM.APPLE.KEYCHAIN*': 'prompt', 'com.1pass*': 'look', 'com.apple.Pass*': 'hidden', 'com.example.*': 'drive', 'com.apple.Passwordsx*': 'drive' } })
  assert.deepEqual(covering.warnings, [
    'app COM.APPLE.KEYCHAIN* does not open com.apple.keychainaccess: it is on the built-in hidden list, which no rule opens',
    'app com.1pass* does not open com.1password.*: it is on the built-in hidden list, which no rule opens',
  ])
  assert.deepEqual(Object.keys(HIDDEN_DEFAULTS).filter(key => key.toLowerCase().startsWith('com.apple.')), underApple, 'every built-in under com.apple. is counted')
  // Every vendor's apps on the list are under `com.*`: the warning stays one line of a few names.
  const broad = parsePolicyConfig({ bundles: { 'com.*': 'prompt' } }).warnings
  assert.equal(broad.length, 1)
  assert.match(broad[0]!, /^app com\.\* does not open [^,]+, [^,]+, [^,]+ and \d+ more: they are on the built-in hidden list, which no rule opens$/)
  assert.ok(broad[0]!.length < 200, `${broad[0]!.length} characters`)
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
    defaultProfile: 'half',
    bundles: { 'com.example.A': 'hiden', 'com.example.B': 'look' },
    callers: { 'agent-2': 'half' },
    profiles: {
      half: { effects: { 'observe.metadata': 'allow', 'act.background': 'always' }, idleOnlyForeground: 'yes' },
    },
  })
  assert.deepEqual(config, {
    defaultProfile: 'half',
    bundles: { 'com.example.A': 'hidden', 'com.example.B': 'look' },
    callers: { 'agent-2': 'half' },
    trustTiers: {},
    profiles: { half: { name: 'half', effects: { 'observe.metadata': 'allow', 'observe.ax': 'deny', 'observe.pixels': 'deny', 'act.background': 'deny', 'act.foreground': 'deny', 'act.sensitive': 'deny' }, idleOnlyForeground: true } },
    systemChrome: true,
  })
  assert.equal(warnings.length, 7)
  // A restriction that is there and cannot be read is kept: "yes" was read as off, and said nothing.
  assert.ok(warnings.some(warning => warning.startsWith('profile half: idleOnlyForeground is true or false')))
  assert.ok(warnings.some(warning => /^app com\.example\.A has .*; hiding it$/.test(warning)))
  // Whatever the parser returns, the engine accepts.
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
  // Made of the right characters and still no bundle id: the period left behind when a final * is deleted, and two
  // periods together. Each names no app, so read as written it is a rule that never applies, with nothing said.
  const period = 'app rule "com.example.bank." cannot be read: a bundle id does not end in ".". For the one app, drop the period. For every app whose id starts with the key, end it in "*": that family does not cover the one app'
  assert.equal(refused({ 'com.example.bank.': 'hidden' }), period)
  // The sentence says both, because the family alone is not the app: `com.example.bank.*` leaves `com.example.bank` as it was.
  assert.deepEqual(['com.example.bank', 'com.example.bank.vault'].map(id => new PolicyEngine({ bundles: { 'com.example.bank.*': 'hidden' } }).access(id)), ['drive', 'hidden'])
  for (const key of ['com.example..app', 'com..example.*', 'com.example..', 'com.example..*']) {
    assert.equal(refused({ [key]: 'hidden' }), `app rule ${JSON.stringify(key)} cannot be read: a bundle id has no ".." in it`, key)
  }
  assert.equal(refused({ 'com.example.Bank': 'hidden', 'com.example.bank.': 'drive' }), period)
  assert.equal(refused({ 'com.example.bank.*': 'hidden', 'com.example.bank': 'look', 'a.*': 'look', 'a.b': 'look' }), 'read', 'a family ends in a period before its *')
  // The other rules in the file do not make up for it, and neither does a rule that would only have opened an app.
  assert.notEqual(refused({ 'com.example.Bank': 'hidden', 'com.*.vault': 'drive' }), 'read')
  assert.equal(refused({ ['com.example.' + 'a'.repeat(250)]: 'hidden' }).length < 180, true, 'a long key is cut in the message')
  // The engine reads a key as the file does. It took these, so an embedder that saved the config it was running
  // wrote a file that stopped.
  for (const key of ['com.example.bank.', 'com.example..app', 'com..example.*', 'bad bundle!', '.com.example', 'com.ex\u00e4mple.app']) {
    assert.throws(() => new PolicyEngine({ bundles: { [key]: 'hidden' } }), (error: unknown) => badConfig(error) && (error as ScreenRefusal).message.startsWith(`app rule ${key} cannot be read: `), key)
  }
  const taken = { 'com.example.bank.*': 'hidden', 'com.example.my_app': 'look', '9com.example.-app': 'drive' } as const
  assert.equal(new PolicyEngine({ bundles: taken }).access('com.example.bank.vault'), 'hidden')
  assert.deepEqual(parsePolicyConfig(serializePolicyConfig({ bundles: taken })).config.bundles, taken, 'what the engine takes, the file reads back')
})

test('a key that is unlikely to be the bundle id that was meant is read as written, with a warning: a name, a file name, an id with a team or a group in front', () => {
  // The likeliest slips. Each is a key that reads, and a rule that never applies: nothing said so.
  const slips = { Bank: 'hidden', 'Bank.app': 'hidden', 'ABCDE12345.com.example.bank': 'hidden', 'group.com.example.bank': 'look', 'ABCDE12345.com.example.*': 'prompt', 'Group.com.example.*': 'hidden' } as const
  const { config, warnings } = parsePolicyConfig({ bundles: slips })
  const one = 'The rule applies only to an app whose id is exactly so', family = 'The rule applies only to apps whose id begins exactly so'
  const team = 'begins with ten capitals and digits and a ".", which reads like a team id in front of a bundle id. An app\'s bundle id is what follows it'
  const group = 'begins with "group.", which reads like the id of an app group. An app\'s bundle id is usually what follows it'
  assert.deepEqual(warnings, [
    `app Bank has no "." in it, which reads like an app's name and not its bundle id (such as com.example.bank). ${one}`,
    `app Bank.app reads like the name of an app's file and not its bundle id (such as com.example.bank). ${one}`,
    `app ABCDE12345.com.example.bank ${team}. ${one}`,
    `app group.com.example.bank ${group}. ${one}`,
    `app ABCDE12345.com.example.* ${team}. ${family}`,
    `app Group.com.example.* ${group}. ${family}`,
  ])
  // Such ids can exist, so the rule is kept and holds for an app that has one. The app that was meant is as it was.
  assert.deepEqual(config.bundles, slips)
  const engine = new PolicyEngine(config)
  assert.deepEqual(['Bank', 'bank.APP', 'abcde12345.com.example.bank', 'com.example.bank'].map(id => engine.access(id)), ['hidden', 'hidden', 'hidden', 'drive'])
  // What reads like a bundle id says nothing: periods inside, a family of any breadth, nine or eleven characters
  // in front, lower case in front, a last name that is `app`.
  const fine = ['com.example.bank', 'com.example.*', 'com*', 'bank*', 'org.example-tools.Bank', 'ABCDE1234.com.example.bank', 'ABCDE123456.com.example.bank', 'abcde12345.com.example.bank', 'groups.example.bank', 'com.example.app', 'a.b']
  assert.deepEqual(parsePolicyConfig({ bundles: Object.fromEntries(fine.map(key => [key, 'hidden'])) }).warnings, [])
  // The legacy section is read the same way.
  assert.equal(parsePolicyConfig({ apps: { Bank: 'hidden' } }).warnings.length, 1)
})

test('text that is not JSON is refused rather than read as an empty policy', () => {
  assert.throws(() => parsePolicyConfig('{ apps: '), badConfig)
})

test('a key the file does not take stops it: a misspelt rule has no stricter reading, only the default', () => {
  /** The refusal the file is stopped with. */
  const refused = (input: unknown): ScreenRefusal => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); return error as ScreenRefusal } return assert.fail(`read: ${JSON.stringify(input)}`) }
  const takes = 'It takes version, defaultProfile, systemChrome, bundles, callers, trustTiers, profiles, protectedHosts, apps'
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

test('a key written twice in one object stops the file: the parser kept the last of two, and nothing said so', () => {
  /** The refusal the text of a file is stopped with. */
  const refused = (text: string): ScreenRefusal => { try { parsePolicyConfig(text) } catch (error) { assert.ok(badConfig(error), String(error)); return error as ScreenRefusal } return assert.fail(`read: ${text.slice(0, 200)}`) }
  const all = (effect: Effect): string => JSON.stringify(Object.fromEntries(ACTION_CLASSES.map(actionClass => [actionClass, effect])))
  const tail = 'only the last would be read. Write it once'

  // A second `bundles` replaced the first: the till that the first one hides was open. A file given as the object
  // the parser makes of this text still reads so, since the object has the key once.
  const sections = '{\n  "version": 1,\n  "bundles": { "com.example.till": "hidden" },\n  "defaultProfile": "readonly",\n  "bundles": { "com.example.roster": "look" }\n}\n'
  assert.deepEqual(parsePolicyConfig(JSON.parse(sections)).config.bundles, { 'com.example.roster': 'look' })
  assert.deepEqual(refused(sections).toJSON(), {
    code: 'bad_config', message: `the policy file writes "bundles" twice, on lines 3 and 5: ${tail}`,
    detail: { reason: 'key_twice', key: 'bundles', in: [], lines: [3, 5] },
  })

  // Every place a key can stand: the file, a section, a profile, its effects, and any object the file holds beside
  // them. The key is named with the keys it stands under, and with nothing that either copy holds.
  const places: [text: string, key: string, under: (string | number)[]][] = [
    ['{"defaultProfile":"readonly","defaultProfile":"unattended"}', 'defaultProfile', []],
    ['{"version":1,"systemChrome":false,"systemChrome":true}', 'systemChrome', []],
    ['{"protectedHosts":["bank.example"],"protectedHosts":[]}', 'protectedHosts', []],
    ['{"bundles":{"com.example.till":"hidden","com.example.till":"drive"}}', 'com.example.till', ['bundles']],
    ['{"apps":{"com.example.till":"hidden","com.example.till":"drive"}}', 'com.example.till', ['apps']],
    ['{"callers":{"night-desk":"readonly","night-desk":"unattended"}}', 'night-desk', ['callers']],
    ['{"trustTiers":{"local":"readonly","local":"unattended"}}', 'local', ['trustTiers']],
    [`{"defaultProfile":"careful","profiles":{"careful":{"effects":${all('deny')}},"careful":{"effects":${all('allow')}}}}`, 'careful', ['profiles']],
    [`{"defaultProfile":"careful","profiles":{"careful":{"effects":${all('deny')},"effects":${all('allow')}}}}`, 'effects', ['profiles', 'careful']],
    [`{"profiles":{"careful":{"effects":${all('allow')},"idleOnlyForeground":true,"idleOnlyForeground":false}}}`, 'idleOnlyForeground', ['profiles', 'careful']],
    [`{"profiles":{"careful":{"effects":${all('deny').replace('}', ',"act.background":"allow"}')}}}}`, 'act.background', ['profiles', 'careful', 'effects']],
    ['{"protectedHosts":["bank.example",{"host":"till.example","host":"roster.example"}]}', 'host', ['protectedHosts', 1]],
    ['{"callers":{"night-desk":{"profile":"readonly","profile":"unattended"}}}', 'profile', ['callers', 'night-desk']],
  ]
  for (const [text, key, under] of places) {
    const { message, detail } = refused(text)
    assert.equal(message, `the policy file writes "${key}" twice${under.length ? ` in ${under.map(name => JSON.stringify(name)).join(' > ')}` : ''}, on line 1: ${tail}`, text)
    assert.deepEqual(detail, { reason: 'key_twice', key, in: under, lines: [1, 1] }, text)
    assert.doesNotMatch(JSON.stringify([message, detail]), /readonly|unattended|hidden|drive|deny|allow|true|false|(bank|till|roster)\.example/, text)
  }
  // The first key that is written twice is the one named, with the lines of its two copies.
  assert.equal(refused('{\n"version": 1,\n"callers": {},\n"version": 1,\n"callers": {}\n}').message, `the policy file writes "version" twice, on lines 2 and 4: ${tail}`)

  // A key is what the parser reads it as. A letter and its escape are one key, and so are a slash and its escape.
  assert.equal(refused('{"callers":{"night":"readonly","\\u006eight":"unattended"}}').message, `the policy file writes "night" twice in "callers", on line 1: ${tail}`)
  assert.equal(refused('{"trustTiers":{"desk/night":"readonly","desk\\/night":"unattended"}}').message, `the policy file writes "desk/night" twice in "trustTiers", on line 1: ${tail}`)
  // A key that holds a quote, braces and a backslash is read whole, and what follows it is still a value.
  assert.equal(refused('{"callers":{"a\\"}{\\\\":"readonly","b":"readonly","a\\"}{\\\\":"readonly"}}').detail?.key, 'a"}{\\')

  // What is no key written twice is read as it was. The same key in two objects. A text that is a value, though it
  // reads like the key before it or like a key beside it. The entries of a list. Two cases of one name, which the
  // parser keeps apart. And a text that holds what looks like an object with a key written twice.
  const read = (text: string) => parsePolicyConfig(text).config
  const shared = read('{"callers":{"night-desk":"readonly"},"trustTiers":{"night-desk":"supervised"}}')
  assert.deepEqual([shared.callers, shared.trustTiers], [{ 'night-desk': 'readonly' }, { 'night-desk': 'supervised' }])
  assert.deepEqual(read('{"callers":{"readonly":"readonly","supervised":"readonly"}}').callers, { readonly: 'readonly', supervised: 'readonly' })
  assert.deepEqual(read('{"protectedHosts":["bank.example","bank.example","till.example"]}').protectedHosts, ['bank.example', 'till.example'])
  assert.deepEqual(read('{"callers":{"Night":"readonly","night":"supervised"}}').callers, { Night: 'readonly', night: 'supervised' })
  assert.equal(read(`{"defaultProfile":"careful","profiles":{"careful":{"description":"{\\"effects\\": 1, \\"effects\\": 2}","effects":${all('deny')}}}}`).profiles.careful?.description, '{"effects": 1, "effects": 2}')

  // A key of the writer's own is no rule where the file passes it over, which is in the file, in a profile and in
  // its `effects`. Written twice there, with whatever stands under it, it stops nothing.
  const noted = parsePolicyConfig(`{"_comment":"the night desk","_comment":"reviewed in spring","$schema":"a","$schema":"b","_draft":{"bundles":{},"bundles":{}},"version":1,"defaultProfile":"careful","profiles":{"careful":{"_why":"slow","_why":"slower","_tried":{"effects":1,"effects":2},"effects":${all('deny')}}}}`)
  assert.deepEqual([noted.config.defaultProfile, Object.keys(noted.config.profiles), noted.warnings], ['careful', ['careful'], []])
  assert.deepEqual(parsePolicyConfig(`{"profiles":{"careful":{"effects":${all('deny').replace('}', ',"_x":"deny","_x":"allow"}')}}}}`).warnings, [])
  // Anywhere else such a key is a key like any other: a caller, an app, a profile.
  assert.equal(refused('{"callers":{"_x":"readonly","_x":"unattended"}}').message, `the policy file writes "_x" twice in "callers", on line 1: ${tail}`)
  assert.equal(refused('{"bundles":{"$x":"hidden","$x":"drive"}}').message, `the policy file writes "$x" twice in "bundles", on line 1: ${tail}`)
  assert.equal(refused(`{"profiles":{"_p":{"effects":${all('deny')}},"_p":{"effects":${all('allow')}}}}`).message, `the policy file writes "_p" twice in "profiles", on line 1: ${tail}`)
  assert.equal(refused('{"callers":{"night-desk":{"_note":"a","_note":"b"}}}').message, `the policy file writes "_note" twice in "callers" > "night-desk", on line 1: ${tail}`)
  // And beside one that is passed over, a key of the file that is written twice still stops it.
  assert.equal(refused('{"_comment":"a","_comment":"b","version":1,"version":1}').message, `the policy file writes "version" twice, on line 1: ${tail}`)

  // A message names keys, each cut as a text of the file is cut wherever one is shown, and the place of a key by
  // four of the keys above it at most. A file holds what it likes, and none of that makes a message long.
  const long = 'k'.repeat(5000)
  const wide = refused(`{"callers":{"${long}":"readonly","${long}":"readonly"}}`)
  assert.deepEqual([wide.message, wide.detail], [`the policy file writes "${'k'.repeat(39)}... twice in "callers", on line 1: ${tail}`, { reason: 'key_twice', key: `${'k'.repeat(40)}...`, in: ['callers'], lines: [1, 1] }])
  const deep = refused(`{"callers":{"${long}":{"b":{"c":{"d":{"e":{"x":1,"x":2}}}}}}}`)
  assert.deepEqual([deep.message, deep.detail], [`the policy file writes "x" twice in "callers" > "${'k'.repeat(39)}... > "b" > "c" > ..., on line 1: ${tail}`, { reason: 'key_twice', key: 'x', in: ['callers', `${'k'.repeat(40)}...`, 'b', 'c'], lines: [1, 1] }])
  assert.ok(JSON.stringify(deep.toJSON()).length < 400, String(JSON.stringify(deep.toJSON()).length))
  // Nothing that a key holds is in a message, a megabyte of it no more than a word.
  const heavy = refused(`{"defaultProfile":"${'v'.repeat(1_000_000)}","defaultProfile":"readonly"}`)
  assert.deepEqual([heavy.message, JSON.stringify(heavy.toJSON()).length < 300], [`the policy file writes "defaultProfile" twice, on line 1: ${tail}`, true])
})

test('a key in the wrong place stops the file: inside effects a key of the profile restricted nothing, and inside a section a key of the file was a name that nobody has', () => {
  /** The refusal the file is stopped with. */
  const refused = (input: unknown): ScreenRefusal => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); return error as ScreenRefusal } return assert.fail(`read: ${JSON.stringify(input).slice(0, 200)}`) }
  const open = BUILTIN_PROFILES.unattended.effects
  const takes = `It takes ${ACTION_CLASSES.join(', ')}`
  /** What is decided for an act in front while the person is at work. */
  const inFront = (config: PolicyConfig): (string | undefined)[] => { const decision = new PolicyEngine(config).evaluate({ caller: agent, actionClass: 'act.foreground', bundle: MAIL, userActive: true }); return [decision.effect, decision.code] }

  // The restriction that keeps the foreground for when the person is idle, written a brace too late. It was passed
  // over without a word, and an act in front was allowed while the person was at work.
  const late = { defaultProfile: 'careful', profiles: { careful: { effects: { ...open, idleOnlyForeground: true } } } }
  assert.deepEqual(refused(late).toJSON(), { code: 'bad_config', message: 'effects of profile careful holds idleOnlyForeground, which is a key of the profile: it goes beside effects, not in it' })
  // Beside `effects`, where it goes, it is read and it holds.
  assert.deepEqual(inFront(parsePolicyConfig({ defaultProfile: 'careful', profiles: { careful: { effects: open, idleOnlyForeground: true } } }).config), ['deny', 'user_active'])
  for (const key of ['name', 'description', 'effects', 'idleOnlyForeground']) {
    assert.equal(refused({ profiles: { careful: { effects: { ...open, [key]: 'careful' } } } }).message, `effects of profile careful holds ${key}, which is a key of the profile: it goes beside effects, not in it`)
  }

  // A class that is none. The writer denied something, and the class that does decide it stayed as it was: the
  // clipboard was allowed whole. A slip of the hand is named with the class it plainly meant.
  assert.deepEqual(refused({ profiles: { careful: { effects: { ...open, 'clipboard.write': 'deny' } } } }).toJSON(), {
    code: 'bad_config', message: `effects of profile careful does not take clipboard.write. ${takes}`, detail: { unknown: ['clipboard.write'], suggestions: {} },
  })
  assert.deepEqual(refused({ profiles: { careful: { effects: { ...open, 'act.sensative': 'deny', act_foreground: 'deny' } } } }).toJSON(), {
    code: 'bad_config', message: `effects of profile careful does not take act.sensative (did you mean act.sensitive?), act_foreground (did you mean act.foreground?). ${takes}`,
    detail: { unknown: ['act.sensative', 'act_foreground'], suggestions: { 'act.sensative': 'act.sensitive', act_foreground: 'act.foreground' } },
  })
  // What the key holds is in neither, and a key of any length is cut.
  const wide = refused({ profiles: { careful: { effects: { ...open, ['k'.repeat(5000)]: 'v'.repeat(5000) } } } })
  assert.deepEqual([wide.message, wide.detail], [`effects of profile careful does not take ${'k'.repeat(40)}.... ${takes}`, { unknown: [`${'k'.repeat(40)}...`], suggestions: {} }])

  // A key of the writer's own is passed over in `effects`, as in the file and in a profile: no class begins with
  // `$` or `_`, so a note there is taken for none. Written twice, with whatever stands under it, it stops nothing.
  const noted = parsePolicyConfig({ defaultProfile: 'careful', profiles: { careful: { effects: { ...open, _why: 'the night desk drives', $comment: 'reviewed in spring', _tried: { clipboard: 'deny' } } } } })
  assert.deepEqual([noted.config.profiles.careful!.effects, noted.warnings], [open, []])
  const twice = parsePolicyConfig(`{"profiles":{"careful":{"effects":${JSON.stringify(open).replace('}', ',"_why":"a","_why":"b","$tried":{"clipboard":"allow","clipboard":"deny"}}')}}}}`)
  assert.deepEqual([twice.config.profiles.careful!.effects, twice.warnings], [open, []])
  // Under any other key of a profile it is a key like any other.
  assert.deepEqual(refused(`{"profiles":{"careful":{"description":{"_x":1,"_x":2},"effects":${JSON.stringify(open)}}}}`).detail, { reason: 'key_twice', key: '_x', in: ['profiles', 'careful', 'description'], lines: [1, 1] })
  // A class that is there only as a note is a class left out, which is denied. Beside a note, a key that is no class
  // still stops the file, and only the first character makes a key the writer's own.
  assert.equal(parsePolicyConfig({ profiles: { careful: { effects: { ...open, clipboard: undefined, _clipboard: 'allow' } } } }).config.profiles.careful!.effects.clipboard, undefined)
  assert.equal(new PolicyEngine(parsePolicyConfig({ defaultProfile: 'careful', profiles: { careful: { effects: { ...open, 'act.sensitive': undefined, '_act.sensitive': 'allow' } } } }).config).evaluate({ caller: agent, actionClass: 'act.sensitive', bundle: MAIL }).effect, 'deny')
  assert.deepEqual(refused({ profiles: { careful: { effects: { ...open, _why: 'slow', 'clipboard.write': 'deny' } } } }).detail, { unknown: ['clipboard.write'], suggestions: {} })
  assert.equal(refused({ profiles: { careful: { effects: { ...open, why_: 'slow' } } } }).message, `effects of profile careful does not take why_. ${takes}`)

  // A key of the file inside a section, a brace too late. Read as a name there, it was a caller, a tier, an app or a
  // profile that nobody has, and the key that was meant kept its default: the default profile here stayed
  // `concurrent`.
  assert.deepEqual(refused({ callers: { 'night-desk': 'supervised', defaultProfile: 'readonly' } }).toJSON(), { code: 'bad_config', message: 'callers in the policy file holds defaultProfile, which is a key of the file: it goes beside callers, not in it' })
  assert.equal(parsePolicyConfig({ callers: { 'night-desk': 'supervised' }, defaultProfile: 'readonly' }).config.defaultProfile, 'readonly')
  for (const section of ['bundles', 'apps', 'callers', 'trustTiers', 'profiles']) {
    for (const key of ['version', 'defaultProfile', 'systemChrome', 'bundles', 'callers', 'trustTiers', 'profiles', 'protectedHosts', 'apps']) {
      assert.equal(refused({ [section]: { 'com.example.till': 'hidden', [key]: 'v'.repeat(5000) } }).message, `${section} in the policy file holds ${key}, which is a key of the file: it goes beside ${section}, not in it`)
    }
  }
  // Another case is another name, as everywhere in the file.
  assert.deepEqual(parsePolicyConfig({ callers: { Version: 'readonly', profile: 'readonly' } }).config.callers, { Version: 'readonly', profile: 'readonly' })

  // The engine holds the same of a config that is handed to it: a key of `effects` that is no class is never asked
  // about, so a restriction written under one held nothing.
  const said = (profile: object): string => { try { new PolicyEngine({ profiles: { careful: profile as RiskProfile } }) } catch (error) { assert.ok(badConfig(error), String(error)); return (error as ScreenRefusal).message } return assert.fail('taken') }
  assert.equal(said({ name: 'careful', effects: { ...open, idleOnlyForeground: true } }), 'profile careful has an effect for idleOnlyForeground, which is no class')
  assert.equal(said({ name: 'careful', effects: { ...open, ['k'.repeat(5000)]: 'deny' } }), `profile careful has an effect for ${'k'.repeat(40)}..., which is no class`)
  assert.doesNotThrow(() => new PolicyEngine({ profiles: { careful: { name: 'careful', effects: open } } }))
})

test('a built-in profile written again stops the file, and so does a profile that cannot be read and a reference to one that is not there: each ran a caller under rules the file did not write', () => {
  /** What the file is stopped with: a sentence, and nothing beside it. */
  const said = (input: unknown): string => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); assert.equal((error as ScreenRefusal).detail, undefined); return (error as ScreenRefusal).message } return assert.fail(`read: ${JSON.stringify(input).slice(0, 200)}`) }
  const none = Object.fromEntries(ACTION_CLASSES.map(actionClass => [actionClass, 'deny']))
  const builtins = 'readonly, supervised, concurrent, unattended'
  const looks = (config: PolicyConfig): string => new PolicyEngine(config).evaluate({ caller: agent, actionClass: 'observe.pixels', bundle: MAIL }).effect

  // `readonly` written again to deny looking too. It was dropped with a warning that an agent reads, and the
  // built-in applied, which lets a caller look: the session ran looser than the file. Written looser, it ran
  // stricter. Neither is what the file says.
  for (const name of Object.keys(BUILTIN_PROFILES)) {
    for (const effects of [none, BUILTIN_PROFILES.unattended.effects]) assert.equal(said({ defaultProfile: name, profiles: { [name]: { effects } } }), `profiles in the policy file holds ${name}, which is a built-in profile: a built-in is not written again. Give yours another name`)
  }
  // Under a name of its own the same profile is read, and it denies the look.
  assert.equal(looks(parsePolicyConfig({ defaultProfile: 'blind', profiles: { blind: { effects: none } } }).config), 'deny')
  // Another case is another name, and a profile of the file's own.
  assert.equal(looks(parsePolicyConfig({ defaultProfile: 'Readonly', profiles: { Readonly: { effects: none } } }).config), 'deny')

  // A profile that cannot be read was dropped, and what named it fell to `readonly`.
  const rule = 'a profile\'s name is up to 128 letters, digits, ".", "_", ":", "/" and "-", and starts with a letter or digit'
  assert.equal(said({ profiles: { 'night desk': { effects: none } } }), `profile "night desk" cannot be read: ${rule}`)
  assert.equal(said({ profiles: { _comment: { effects: none } } }), `profile "_comment" cannot be read: ${rule}`)
  assert.equal(said({ profiles: { ['p'.repeat(129)]: { effects: none } } }), `profile "${'p'.repeat(39)}... cannot be read: ${rule}`)
  for (const [value, what] of [['readonly', 'a text'], [null, 'null'], [['deny'], 'a list'], [7, 'a number'], [true, 'true or false']] as const) {
    assert.equal(said({ profiles: { blind: value } }), `profile blind in the policy file is an object, not ${what}`)
  }
  // Its name is its key. Another name inside was passed over, and what named that one fell to `readonly`.
  assert.equal(said({ defaultProfile: 'strict', profiles: { blind: { name: 'strict', effects: none } } }), 'profile blind has another name inside: its name is its key, and name is left out or says the same')
  assert.equal(said({ profiles: { blind: { name: 7, effects: none } } }), 'profile blind has another name inside: its name is its key, and name is left out or says the same')
  assert.equal(parsePolicyConfig({ profiles: { blind: { name: 'blind', effects: none } } }).config.profiles.blind!.name, 'blind')
  assert.equal(said({ profiles: { ['p'.repeat(128)]: 'readonly' } }), `profile ${'p'.repeat(40)}... in the policy file is an object, not a text`)

  // A reference to a profile that is not there fell to `readonly`, which lets a caller look, where the profile that
  // was meant denies it. The profiles there are are listed, and what was written in their place is not.
  const profiles = { blind: { effects: none } }
  assert.equal(looks(parsePolicyConfig({ defaultProfile: 'blind', profiles }).config), 'deny')
  assert.equal(said({ defaultProfile: 'blnd', profiles }), `defaultProfile names a profile that is not there. The profiles are ${builtins}, blind`)
  assert.equal(said({ callers: { 'night-desk': 'Blind' }, profiles }), `caller night-desk names a profile that is not there. The profiles are ${builtins}, blind`)
  assert.equal(said({ trustTiers: { local: 'read-only' } }), `trust tier local names a profile that is not there. The profiles are ${builtins}`)
  for (const [value, what] of [[null, 'null'], [7, 'a number'], [true, 'true or false'], [['readonly'], 'a list'], [{ profile: 'readonly' }, 'an object']] as const) {
    assert.equal(said({ defaultProfile: value }), `defaultProfile takes the name of a profile, not ${what}. The profiles are ${builtins}`)
    assert.equal(said({ callers: { 'night-desk': value } }), `caller night-desk takes the name of a profile, not ${what}. The profiles are ${builtins}`)
    assert.equal(said({ trustTiers: { local: value } }), `trust tier local takes the name of a profile, not ${what}. The profiles are ${builtins}`)
  }
  // A note among the callers is a caller, and its text is no profile.
  assert.equal(said({ callers: { _comment: 'the night desk reads' } }), `caller _comment names a profile that is not there. The profiles are ${builtins}`)
  // The keys of the file's own profiles are listed cut, and eight of them at most with a count of the rest. The key
  // of a caller is cut the same way, and nothing that a reference holds is repeated.
  const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`p${i}-${'x'.repeat(60)}`, { effects: none }]))
  assert.equal(said({ defaultProfile: 'p', profiles: many }), `defaultProfile names a profile that is not there. The profiles are ${builtins}, ${Array.from({ length: 8 }, (_, i) => `p${i}-${'x'.repeat(37)}...`).join(', ')} and 3 more`)
  const long = said({ callers: { ['c'.repeat(5000)]: 'v'.repeat(5000) } })
  assert.equal(long, `caller ${'c'.repeat(40)}... names a profile that is not there. The profiles are ${builtins}`)
})

test('a preference that is not true or false stops the file, and so does a version that is not this reader\'s and a file that holds null: what stands in a wrong place is named by its kind and not repeated', () => {
  const said = (input: unknown): string => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); assert.equal((error as ScreenRefusal).detail, undefined); return (error as ScreenRefusal).message } return assert.fail(`read: ${JSON.stringify(input).slice(0, 200)}`) }
  const kinds = [['false', 'a text'], ['off', 'a text'], [0, 'a number'], [null, 'null'], [[], 'a list'], [{}, 'an object']] as const

  // `systemChrome` written "false" stayed on, with a warning that only an agent reads.
  for (const [value, what] of kinds) assert.equal(said({ systemChrome: value }), `systemChrome in the policy file is true or false, not ${what}`)
  assert.equal(said('{"version":1,"systemChrome":"false"}'), 'systemChrome in the policy file is true or false, not a text')
  assert.deepEqual([true, false].map(value => parsePolicyConfig({ systemChrome: value }).config.systemChrome), [true, false])

  // A file written for another reader was read by this one's rules, whatever it meant by its own.
  const version = 'version in the policy file is 1 or is left out: a file written for another reader is not read by this one\'s rules'
  for (const value of [2, 0, 1.5, '1', null, true, [1]]) assert.equal(said({ version: value, defaultProfile: 'readonly' }), version, JSON.stringify(value))
  assert.equal(said('{"version":2,"bundles":{"com.example.till":"hidden"}}'), version)
  assert.deepEqual([parsePolicyConfig({ version: 1 }).warnings, parsePolicyConfig('{"version":1.0}').warnings, parsePolicyConfig({}).migrated], [[], [], false])
  // What a save writes is read again.
  assert.equal(parsePolicyConfig(serializePolicyConfig({ defaultProfile: 'readonly' })).config.defaultProfile, 'readonly')

  // A file that holds `null` has no rules to read, like one that holds a list. Given nothing at all, as by an
  // embedder that has no file, the reader still answers with the defaults.
  assert.deepEqual([said('null'), said(' null\n')], ['the policy file is an object, not null', 'the policy file is an object, not null'])
  assert.deepEqual([parsePolicyConfig(null).config.defaultProfile, parsePolicyConfig(undefined).config.defaultProfile], ['concurrent', 'concurrent'])

  // Nothing that stands in a wrong place is repeated, a megabyte of it no more than a word.
  const big = 'v'.repeat(1_000_000)
  for (const input of [{ systemChrome: big }, { bundles: big }, { callers: big }, { profiles: big }, { protectedHosts: big }, JSON.stringify(big)]) {
    const message = said(input)
    assert.ok(message.length < 80 && !message.includes('vv'), message.slice(0, 200))
  }
  assert.equal(said({ protectedHosts: 'bank.example' }), 'protectedHosts in the policy file is a list, not a text')
  assert.equal(said({ protectedHosts: { host: 'bank.example' } }), 'protectedHosts in the policy file is a list, not an object')
})

test('a caller or a tier bound by a name that nobody has stops the file, and so does an app that is given the name of a profile: each bound no one, and nothing said so', () => {
  const said = (input: unknown): string => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); assert.equal((error as ScreenRefusal).detail, undefined); return (error as ScreenRefusal).message } return assert.fail(`read: ${JSON.stringify(input).slice(0, 200)}`) }
  const forAll = 'The profile for every caller is defaultProfile'

  // `"*": "readonly"` reads as every caller on readonly. A caller is bound by its whole name, so it bound nobody,
  // and every caller ran under the default profile.
  const everyone = { callers: { '*': 'readonly' } }
  assert.equal(said(everyone), `the policy file binds a caller by "*": a caller is bound by its whole name, and a * stands for nothing there. ${forAll}`)
  assert.equal(parsePolicyConfig({ defaultProfile: 'readonly' }).config.defaultProfile, 'readonly')
  assert.equal(said({ callers: { 'agent-*': 'readonly' } }), `the policy file binds a caller by "agent-*": a caller is bound by its whole name, and a * stands for nothing there. ${forAll}`)
  assert.equal(said({ trustTiers: { '*': 'readonly' } }), `the policy file binds a trust tier by "*": a trust tier is bound by its whole name, and a * stands for nothing there. ${forAll}`)
  // An empty name was passed over without a word.
  assert.equal(said({ callers: { '': 'readonly' } }), `the policy file binds a caller by an empty name, which none has. ${forAll}`)
  assert.equal(said({ trustTiers: { '': 'readonly' } }), `the policy file binds a trust tier by an empty name, which none has. ${forAll}`)
  // A space at an end is part of a name that no caller gives itself.
  for (const name of [' night-desk', 'night-desk ', '\tnight-desk', 'night-desk\n', ' ']) {
    assert.equal(said({ callers: { [name]: 'readonly' } }), `the policy file binds a caller by ${JSON.stringify(name)}, a name that begins or ends with a space`)
    assert.equal(said({ trustTiers: { [name]: 'readonly' } }), `the policy file binds a trust tier by ${JSON.stringify(name)}, a name that begins or ends with a space`)
  }
  // The key is cut, and what it is bound to is not looked at first: a name nobody has stops the file by itself.
  assert.equal(said({ callers: { [`*${'k'.repeat(5000)}`]: 'v'.repeat(5000) } }), `the policy file binds a caller by "*${'k'.repeat(38)}...: a caller is bound by its whole name, and a * stands for nothing there. ${forAll}`)
  // Any other name is a name: a space inside, another case, a name that reads like a profile.
  assert.deepEqual(parsePolicyConfig({ callers: { 'night desk': 'readonly', 'Night-Desk': 'supervised', readonly: 'unattended' }, trustTiers: { 'on site': 'supervised' } }).config, {
    defaultProfile: 'concurrent', bundles: {}, callers: { 'night desk': 'readonly', 'Night-Desk': 'supervised', readonly: 'unattended' }, trustTiers: { 'on site': 'supervised' }, profiles: {}, systemChrome: true,
  })

  // A caller written among the apps. Read as an app that nobody has, it was hidden, and the caller that was meant
  // stayed on the default profile.
  const among = 'is given the name of a profile where drive, look, prompt or hidden goes: a caller is bound to a profile in callers'
  assert.equal(said({ bundles: { 'night-desk': 'readonly' } }), `app "night-desk" ${among}`)
  for (const profile of Object.keys(BUILTIN_PROFILES)) assert.equal(said({ apps: { 'com.example.till': profile } }), `app "com.example.till" ${among}`)
  assert.equal(said({ bundles: { 'com.example.till': 'careful' }, profiles: { careful: { effects: BUILTIN_PROFILES.readonly.effects } } }), `app "com.example.till" ${among}`)
  assert.equal(said({ bundles: { [`com.example.${'k'.repeat(200)}`]: 'readonly' } }), `app "com.example.${'k'.repeat(27)}... ${among}`)
  // A profile of the file's own that is named like an access is no slip: the word is the access.
  assert.deepEqual(parsePolicyConfig({ bundles: { 'com.example.till': 'look' }, profiles: { look: { effects: BUILTIN_PROFILES.readonly.effects } } }).config.bundles, { 'com.example.till': 'look' })
  // Any other word that is no access still hides the app, with a warning: no rule for an app is stricter.
  const hidden = parsePolicyConfig({ bundles: { 'com.example.till': 'deny', 'com.example.roster': 'careful' } })
  assert.deepEqual([hidden.config.bundles, hidden.warnings.length], [{ 'com.example.till': 'hidden', 'com.example.roster': 'hidden' }, 2])
})

test('a warning names keys and nothing that a key holds, each key cut, and a file is read with twenty at most and a count of the rest', () => {
  const effects = BUILTIN_PROFILES.concurrent.effects, big = 'v'.repeat(5000)
  const notAccess = 'has an access that is not drive, look, prompt or hidden; hiding it'

  // What a key holds was repeated whole, and the warnings ride every answer that lists them.
  const { config, warnings } = parsePolicyConfig({
    bundles: { 'com.example.till': big, 'com.example.Roster': 'look', 'com.example.roster': 'hidden', 'com.example.safe': 7 },
    profiles: { careful: { effects: { ...effects, 'act.sensitive': big }, idleOnlyForeground: big } },
  })
  assert.deepEqual(warnings, [
    'profile careful: act.sensitive has no valid effect, so it is denied',
    'profile careful: idleOnlyForeground is true or false; keeping the foreground for when the user is idle',
    `app com.example.till ${notAccess}`,
    'app com.example.roster is also written com.example.Roster; keeping the stricter of the two rules, hidden',
    `app com.example.safe ${notAccess}`,
  ])
  assert.deepEqual([config.bundles, config.profiles.careful!.effects['act.sensitive'], config.profiles.careful!.idleOnlyForeground], [{ 'com.example.till': 'hidden', 'com.example.Roster': 'hidden', 'com.example.safe': 'hidden' }, 'deny', true])

  // A key is cut as a stop cuts it, in every warning that names one: a profile, an app, the other spelling of an app.
  const app = `com.example.${'k'.repeat(200)}`, profile = `p${'n'.repeat(100)}`, cut = (key: string): string => `${key.slice(0, 40)}...`
  assert.deepEqual(parsePolicyConfig({
    bundles: { [app]: 'nope', [app.toUpperCase()]: 'look', ['K'.repeat(100)]: 'look', [`com.1password.${'k'.repeat(100)}`]: 'drive', 'com.apple.PassKit.PaymentAuthorizationUIExten*': 'drive' },
    profiles: { [profile]: { effects: { ...effects, 'act.sensitive': 'ask' }, idleOnlyForeground: 'yes' } },
  }).warnings, [
    `profile ${cut(profile)}: act.sensitive has no valid effect, so it is denied`,
    `profile ${cut(profile)}: idleOnlyForeground is true or false; keeping the foreground for when the user is idle`,
    `app ${cut(app)} ${notAccess}`,
    `app ${cut(app.toUpperCase())} is also written ${cut(app)}; keeping the stricter of the two rules, hidden`,
    `app ${cut('K'.repeat(100))} has no "." in it, which reads like an app's name and not its bundle id (such as com.example.bank). The rule applies only to an app whose id is exactly so`,
    `app ${cut(`com.1password.${'k'.repeat(100)}`)} stays hidden: it is on the built-in hidden list, which no rule opens`,
    `app ${cut('com.apple.PassKit.PaymentAuthorizationUIExten*')} does not open com.apple.PassKit.PaymentAuthorizationUIExtension: it is on the built-in hidden list, which no rule opens`,
  ])

  // Each warning is short, and how many there are is the file's to choose: twenty are kept, and the rest counted.
  const apps = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_, i) => [`com.example.app${i}`, 'nope']))
  const many = parsePolicyConfig({ bundles: apps(30) })
  assert.deepEqual([many.warnings.length, many.warnings[19], many.warnings[20], Object.keys(many.config.bundles).length], [21, `app com.example.app19 ${notAccess}`, 'and 10 more', 30])
  assert.deepEqual([parsePolicyConfig({ bundles: apps(20) }).warnings.length, parsePolicyConfig({ bundles: apps(21) }).warnings.at(-1)], [20, 'and 1 more'])
  assert.ok(JSON.stringify(parsePolicyConfig({ bundles: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`com.example.${'k'.repeat(200)}${i}`, big])) }).warnings).length < 3000)
})

test('a note among the profiles is passed over and said, by its key alone: nothing can name it, and among the callers the same key is a caller, which stops the file', () => {
  const refused = (input: unknown): ScreenRefusal => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); return error as ScreenRefusal } return assert.fail(`read: ${JSON.stringify(input).slice(0, 200)}`) }
  const said = (input: unknown): string => refused(input).message
  const none = Object.fromEntries(ACTION_CLASSES.map(actionClass => [actionClass, 'deny']))
  const builtins = 'readonly, supervised, concurrent, unattended'
  const passed = (key: string): string => `profiles: ${key} is a key of your own that holds no profile; passing it over`

  // A key that begins with `$` or `_` and holds no object is a note. It stopped the file as a profile whose name
  // cannot be read. Whatever it holds that is no object, it is passed over, and what it holds is in no warning.
  const noted = parsePolicyConfig({ defaultProfile: 'blind', profiles: { _comment: 'the night desk reads nothing '.repeat(200), $schema: 7, _reviewed: null, _by: ['a', 'b'], _done: true, blind: { effects: none } } })
  assert.deepEqual(noted.warnings, ['_comment', '$schema', '_reviewed', '_by', '_done'].map(passed))
  assert.deepEqual([Object.keys(noted.config.profiles), noted.config.defaultProfile], [['blind'], 'blind'])
  // Its key is cut as every key is.
  assert.deepEqual(parsePolicyConfig({ profiles: { [`_${'k'.repeat(5000)}`]: 'v'.repeat(5000) } }).warnings, [passed(`_${'k'.repeat(39)}...`)])
  // It is never read looser. It is no profile, so what names it names a profile that is not there.
  assert.equal(said({ defaultProfile: '_comment', profiles: { _comment: 'strict' } }), `defaultProfile names a profile that is not there. The profiles are ${builtins}`)
  assert.equal(said({ callers: { 'night-desk': '_comment' }, profiles: { _comment: 'strict', blind: { effects: none } } }), `caller night-desk names a profile that is not there. The profiles are ${builtins}, blind`)
  // An object under such a key reads like a profile, and stops the file as one whose name cannot be read.
  const rule = 'a profile\'s name is up to 128 letters, digits, ".", "_", ":", "/" and "-", and starts with a letter or digit'
  assert.equal(said({ profiles: { _strict: { effects: none } } }), `profile "_strict" cannot be read: ${rule}`)
  assert.equal(said({ profiles: { $draft: {} } }), `profile "$draft" cannot be read: ${rule}`)
  // Only its first character makes a key the writer's own, and any other name that holds a text stops as it did.
  assert.equal(said({ profiles: { 'night desk': 'a note' } }), `profile "night desk" cannot be read: ${rule}`)
  assert.equal(said({ profiles: { note_: 'a note' } }), 'profile note_ in the policy file is an object, not a text')
  // Written twice it stops the file. Among the profiles such a key is looked at, where the file, a profile and its
  // effects pass theirs over unread.
  assert.deepEqual(refused('{"profiles":{"_comment":"a","_comment":"b"}}').detail, { reason: 'key_twice', key: '_comment', in: ['profiles'], lines: [1, 1] })

  // Among the callers and the tiers a note is a caller or a tier, as it was. A caller's name is free, and a binding
  // that is passed over is a caller left on the default profile.
  assert.equal(said({ callers: { _comment: 'the night desk reads' } }), `caller _comment names a profile that is not there. The profiles are ${builtins}`)
  assert.equal(said({ trustTiers: { $note: 'callers on site' } }), `trust tier $note names a profile that is not there. The profiles are ${builtins}`)
  const bound = parsePolicyConfig({ callers: { _agent: 'readonly' }, trustTiers: { $site: 'supervised' } }).config
  assert.deepEqual([bound.callers, bound.trustTiers], [{ _agent: 'readonly' }, { $site: 'supervised' }])
})

test('a class written as a name among the apps stops the file: read as an app it was one that nobody has, and nothing said so', () => {
  const said = (input: unknown): string => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); assert.equal((error as ScreenRefusal).detail, undefined); return (error as ScreenRefusal).message } return assert.fail(`read: ${JSON.stringify(input).slice(0, 200)}`) }
  const held = (section: string, actionClass: string): string => `${section} in the policy file holds ${actionClass}, which is a class: a class is given allow, prompt or deny in the effects of a profile, and an app is named by its bundle id`

  // The writer asked that a sensitive act be put to a person. Among the apps the line was a rule for an app called
  // act.sensitive, with no warning, and the act went by the profile, which allows it here.
  assert.equal(said({ defaultProfile: 'unattended', bundles: { 'act.sensitive': 'prompt' } }), held('bundles', 'act.sensitive'))
  // Each class, in `bundles` and in the legacy `apps`, whatever it is given.
  for (const section of ['bundles', 'apps']) {
    for (const actionClass of ACTION_CLASSES) {
      for (const value of ['prompt', 'deny', 'hidden', 'v'.repeat(5000), 7]) assert.equal(said({ [section]: { 'com.example.till': 'look', [actionClass]: value } }), held(section, actionClass), `${section} ${actionClass}`)
    }
  }
  // Where a class goes, it decides.
  const careful = { ...BUILTIN_PROFILES.unattended.effects, 'act.sensitive': 'prompt' }
  assert.equal(new PolicyEngine(parsePolicyConfig({ defaultProfile: 'careful', profiles: { careful: { effects: careful } } }).config).evaluate({ caller: agent, actionClass: 'act.sensitive', bundle: MAIL }).effect, 'prompt')
  // A class is its whole name in its own case. A family that begins like one, an id that ends in one, another case
  // and a slip of the hand are apps, as before.
  const apps = parsePolicyConfig({ bundles: { 'act.*': 'look', 'com.example.act.sensitive': 'look', 'Act.Sensitive': 'look', 'observe.axe': 'look' } })
  assert.deepEqual([apps.config.bundles, apps.warnings], [{ 'act.*': 'look', 'com.example.act.sensitive': 'look', 'Act.Sensitive': 'look', 'observe.axe': 'look' }, []])
})

test('text that is no JSON and a protected host that cannot be read are named by their place, and nothing that stands there is repeated', () => {
  const said = (input: unknown): string => { try { parsePolicyConfig(input) } catch (error) { assert.ok(badConfig(error), String(error)); assert.equal((error as ScreenRefusal).detail, undefined); return (error as ScreenRefusal).message } return assert.fail(`read: ${JSON.stringify(input).slice(0, 200)}`) }
  // A token of the test's own making, written where each of the two stops repeated what stood there.
  const token = 'tok-7f3a9c41-made-up'

  // The parser's own sentence quoted the text around the place, and a short text whole. The stop says where the text
  // goes wrong when the parser gives a position, and nothing of the text.
  const broken: [text: string, where: string][] = [
    // A comma that is missing, a comment, a quote of the wrong kind, a comma too many.
    [`{\n  "version": 1,\n  "bundles": { "com.example.till": "hidden" "com.example.safe": "${token}" }\n}`, 'it goes wrong at line 3 column 45'],
    [`{\n  "version": 1, // ${token}\n  "defaultProfile": "readonly"\n}`, 'it goes wrong at line 2 column 17'],
    [`{ "callers": { '${token}': "readonly" } }`, 'it goes wrong at line 1 column 16'],
    [`{ "callers": { "${token}": "readonly", } }`, 'it goes wrong at line 1 column 52'],
    // More after the one object of the file, a number that JSON has none of, a tab inside a text.
    [`{}\n${token}`, 'it goes wrong at line 2 column 1'],
    ['{ "version": 01 }', 'it goes wrong at line 1 column 15'],
    [`{ "a": "${token}\tx" }`, 'it goes wrong at line 1 column 29'],
    // A text that ends too soon goes wrong at its end.
    ['{ "version": 1, ', 'it goes wrong at line 1 column 17, where the text ends'],
    [`{ "defaultProfile": "${token}`, 'it goes wrong at line 1 column 42, where the text ends'],
    ['', 'it goes wrong at line 1 column 1, where the text ends'],
    ['  \n', 'it goes wrong at line 2 column 1, where the text ends'],
    // For a word where a value goes the parser gives no position, and its sentence is not passed on.
    [`{ "callers": { "night-desk": ${token} } }`, 'the parser names no place for it'],
    ['{ "systemChrome": True }', 'the parser names no place for it'],
    [token, 'the parser names no place for it'],
    // What the text itself says of a position is not taken for the parser's word.
    ['x JSON at position 3', 'the parser names no place for it'],
  ]
  for (const [text, where] of broken) {
    const message = said(text)
    assert.equal(message, `the policy file is not valid JSON: ${where}`, JSON.stringify(text))
    assert.ok(!/tok|7f3a|made/.test(message), JSON.stringify(text))
  }
  // A megabyte of it makes the sentence no longer.
  assert.equal(said(`{ "bundles": ${'v'.repeat(1_000_000)}`), 'the policy file is not valid JSON: the parser names no place for it')
  assert.equal(said(`{ "bundles": "${'v'.repeat(1_000_000)}`), 'the policy file is not valid JSON: it goes wrong at line 1 column 1000015, where the text ends')

  // A protected host that cannot be read was named by what it held, up to 60 characters of it. It is named by its
  // place in the list and by what is wrong with it.
  const unread: [entry: unknown, why: string][] = [
    [`*.${token}.example`, 'a name already covers the names under it: write example.com for *.example.com'],
    [`https://${token}.example/`, 'only an address takes a /: a block is written 192.0.2.0/24, and a name has no path'],
    [`${token}@intranet.example`, 'it is a host name alone, with no scheme, port, user name or path'],
    [`${token} ${token}`, 'it is a host name alone, with no scheme, port, user name or path'],
    ['10.0.0.0/999', 'a block ends in / and the number of leading bits, 0 to 32'],
    [`-${token}-.example`, 'it is not a host name'],
    [{ host: token }, 'it is a host name, an address or a block of addresses such as 192.0.2.0/24'],
    [7, 'it is a host name, an address or a block of addresses such as 192.0.2.0/24'],
  ]
  for (const [entry, why] of unread) {
    const message = said({ protectedHosts: ['intranet.example', '10.0.0.0/8', entry] })
    assert.equal(message, `entry 3 of protectedHosts in the policy file cannot be read: ${why}`, JSON.stringify(entry))
    assert.ok(!/tok|7f3a|made/.test(message), JSON.stringify(entry))
  }
  // The first that cannot be read is the one that is named, in the text of a file as in an object.
  assert.equal(said(JSON.stringify({ protectedHosts: ['intranet.example', `${token}:8080`, `*.${token}`] })), 'entry 2 of protectedHosts in the policy file cannot be read: it is a host name alone, with no scheme, port, user name or path')
  assert.equal(said({ protectedHosts: [`*.${token}`] }), 'entry 1 of protectedHosts in the policy file cannot be read: a name already covers the names under it: write example.com for *.example.com')
  // The engine names an entry of a config that is handed to it by what it holds, as it did.
  assert.throws(() => new PolicyEngine({ protectedHosts: ['intranet.example', '*.example.com'] }), (error: unknown) => badConfig(error) && (error as ScreenRefusal).message === 'protected host "*.example.com" cannot be read: a name already covers the names under it: write example.com for *.example.com')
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
  // Anything else stops the file. Read loosely it was the default, and "false" in quotes left the preference on.
  for (const junk of ['false', 0, null, 'off']) {
    assert.throws(() => parsePolicyConfig({ systemChrome: junk }), (error: unknown) => badConfig(error) && (error as ScreenRefusal).message.startsWith('systemChrome in the policy file is true or false, not '), String(junk))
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
  // Built-in restrictions hold both for the app itself and for an unidentified page.
  const opened = engine({ 'com.1password.1password': 'drive' })
  assert.equal(opened.pageBundle({ listeners: ['com.example.tunnel', 'com.1password.1password'] }), 'com.1password.1password')
  assert.deepEqual([opened.access('com.1password.1password'), opened.access('com.1password.1password', true), opened.access('com.example.tunnel', true)], ['hidden', 'hidden', 'drive'])

  assert.deepEqual(['com.google.Chrome', 'com.google.chrome.for.testing', 'com.microsoft.edgemac.Beta', 'org.chromium.Chromium', 'company.thebrowser.Browser'].map(isChromiumBundle), [true, true, true, true, true])
  assert.deepEqual(['com.apple.Safari', 'org.mozilla.firefox', 'com.google.Chromecast', 'com.example.harbor', ''].map(isChromiumBundle), [false, false, false, false, false])
  // Opera names its channels in the id itself, with no dot before them.
  assert.deepEqual(['com.operasoftware.Opera', 'com.operasoftware.OperaNext', 'com.operasoftware.OperaDeveloper', 'com.operasoftware.OperaGX', 'COM.OPERASOFTWARE.OPERANEXT', 'com.operasoftware.Opera.beta'].map(isChromiumBundle), [true, true, true, true, true, true])
  assert.deepEqual(['com.operasoftware', 'com.operasoftware.Installer', 'com.example.operasoftware.Opera'].map(isChromiumBundle), [false, false, false])
  assert.equal(engine({ 'com.google.Chrome': 'prompt', 'com.operasoftware.OperaNext': 'look' }).pageBundle(unknown), 'com.operasoftware.OperaNext')
  // An exception for one build leaves the other channels under the family rule.
  const stable = { 'COM.Google.*': 'hidden', 'com.google.Chrome': 'drive' } as const
  const family = engine(stable)
  assert.equal(family.access(family.pageBundle({ bundle: 'com.google.Chrome' })), 'drive')
  assert.equal(family.pageBundle(unknown), 'COM.Google.*')
  assert.equal(family.access(family.pageBundle(unknown)), 'hidden')
  assert.equal(engine({ ...stable, 'com.google.Chrome.*': 'look' }).pageBundle(unknown), 'com.google.Chrome.*')
  assert.equal(engine({ ...stable, 'com.google.Chrome.*': 'drive' }).pageBundle(unknown), UNIDENTIFIED_BROWSER)
  assert.equal(engine({ 'com.operasoftware.*': 'look', 'com.operasoftware.Opera': 'drive', 'com.operasoftware.OperaGX': 'drive' }).pageBundle(unknown), 'com.operasoftware.*')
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
  // A rule in the file cannot open either the app or a page held to its rule.
  const opened = new PolicyEngine({ bundles: { 'com.1password.1password': 'drive' } })
  const floor = opened.evaluate({ ...page, bundle: 'com.1password.1password', actionClass: 'observe.ax' })
  assert.deepEqual([floor.code, floor.matchedRule, floor.reason], ['hidden_app', 'default:com.1password.*:hidden', held('1Password', 'is hidden from agents')])
  assert.equal(opened.evaluate({ caller: agent, bundle: 'com.1password.1password', actionClass: 'observe.ax', userActive: false }).code, 'hidden_app')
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
  assert.deepEqual([hidden.code, hidden.retryable, hidden.matchedRule, hidden.reason], ['hidden_app', true, 'default:com.1password.*:hidden', again('1Password', 'is hidden from agents')])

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
  const ignored = new PolicyEngine({ bundles: { 'com.1password.1password': 'look', 'com.bitwarden.*': 'prompt' } })
  assert.deepEqual(rules(ignored), every('undecided:default:hidden'))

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

test('idleOnlyForeground that is there and cannot be read keeps the restriction, with a warning', () => {
  const effects = BUILTIN_PROFILES.concurrent.effects
  // Plain, it is what it says. Left out or null, the profile has none. Anything else was read as off, and said nothing.
  for (const [given, read, warned] of [[true, true, 0], [false, undefined, 0], [undefined, undefined, 0], [null, undefined, 0], ['true', true, 1], ['yes', true, 1], ['false', true, 1], [1, true, 1], [0, true, 1]] as const) {
    const { config, warnings } = parsePolicyConfig({ profiles: { careful: { effects, ...(given !== undefined ? { idleOnlyForeground: given } : {}) } } })
    assert.deepEqual([config.profiles.careful!.idleOnlyForeground, warnings.length], [read, warned], JSON.stringify(given))
  }
  assert.deepEqual(parsePolicyConfig({ profiles: { careful: { effects, idleOnlyForeground: 'false' } } }).warnings, ['profile careful: idleOnlyForeground is true or false; keeping the foreground for when the user is idle'])
})

test('the helper and the library name the same consent prompt apps', () => {
  // The helper checks the live bundle of a window an act calls a prompt (WindowInfo.consentPrompt). A prompt app
  // added on one side alone would be refused there or answered as an ordinary window here: this fails first.
  const swift = readFileSync(new URL('../../../native/Sources/ScreenCore/Runner.swift', import.meta.url), 'utf8')
  const body = swift.slice(swift.indexOf('var consentPrompt: Bool {'))
  const line = body.slice(0, body.indexOf('return true')).split('\n').find(l => l.trim().startsWith('case '))
  assert.ok(line, 'the case line of WindowInfo.consentPrompt')
  assert.deepEqual([...line.matchAll(/"([^"]+)"/g)].map(m => m[1]).sort(), [...CONSENT_BUNDLE_IDS].sort())
})
