/**
 * Decides every request before a capability runs it. Order, first match wins:
 *   1. the app's access (user rule, else built-in hidden default, else drive; no bundle id means look-only)
 *      hidden denies everything, look denies every act class
 *   2. the caller's profile (caller binding, else trust-tier binding, else the default) and its effect for the class
 *   3. the profile's idle-only foreground rule
 *   4. an app's `prompt` rule, which turns an allowed act into one that needs approval
 * Bundle ids compare case-insensitively, as macOS does.
 */
import { ScreenRefusal } from '../types.ts'
import type { ApprovalHandler, ApprovalResponse, AuditSink, Caller, ScreenErrorCode } from '../types.ts'
import { ACTION_CLASSES, BUILTIN_PROFILES, BUNDLE_ACCESS, CHROMIUM_BUNDLES, DEFAULT_PROFILE, EFFECTS, HIDDEN_DEFAULTS, UNIDENTIFIED_BROWSER, isActClass, isChromiumBundle } from './profiles.ts'
import type { BundleAccess, PolicyConfig, PolicyDecision, PolicyRequest, RiskProfile } from './types.ts'

export interface PolicyPorts {
  /** Trusted code only. May tighten a decision, never relax it. */
  classify?(facts: Readonly<import('./types.ts').TargetFacts>): import('./types.ts').Effect | 'act.sensitive'
  approvals?: ApprovalHandler
  audit?: AuditSink
  now?(): number
  id?(): string
}

export interface BundleRule { bundle: string; access: BundleAccess; source: 'default' | 'set'; label?: string }
export interface ProfileBinding { profile: RiskProfile; source: 'caller' | 'trustTier' | 'default' }

const HIDDEN = new Map(Object.entries(HIDDEN_DEFAULTS).map(([bundle, label]) => [bundle.toLowerCase(), { bundle, label }]))
const STRICTEST_LAST: readonly BundleAccess[] = ['drive', 'prompt', 'look', 'hidden']

export class PolicyEngine {
  private profileMap = new Map<string, RiskProfile>(Object.entries(BUILTIN_PROFILES))
  private bundles = new Map<string, { bundle: string; access: BundleAccess }>()
  private callers: Record<string, string>
  private trustTiers: Record<string, string>
  private defaultProfile: RiskProfile
  /** Whether macOS's own windows are listed and driven. A preference: on unless the config says `false`. */
  readonly systemChrome: boolean
  private ports: PolicyPorts
  private count = 0

  /** Throws `bad_config` for anything it cannot honour. parsePolicyConfig() output never throws here. */
  constructor(config: PolicyConfig = {}, ports: PolicyPorts = {}) {
    this.ports = ports
    this.systemChrome = config.systemChrome !== false
    for (const [name, p] of Object.entries(config.profiles ?? {})) {
      if (Object.hasOwn(BUILTIN_PROFILES, name)) throw bad(`profile ${name} is built in and cannot be redefined`)
      if (p.name !== name) throw bad(`profile ${name} is named ${String(p.name)} inside`)
      for (const c of ACTION_CLASSES) {
        const effect = p.effects?.[c]
        if (c === 'clipboard' && effect === undefined) continue
        if (!effect || !EFFECTS.includes(effect)) throw bad(`profile ${name} has no valid effect for ${c}`)
      }
      this.profileMap.set(name, p)
    }
    for (const [bundle, access] of Object.entries(config.bundles ?? {})) {
      if (!BUNDLE_ACCESS.includes(access)) throw bad(`app ${bundle} has unknown access ${String(access)}`)
      this.bundles.set(bundle.toLowerCase(), { bundle, access })
    }
    this.callers = { ...config.callers }
    this.trustTiers = { ...config.trustTiers }
    for (const name of [...Object.values(this.callers), ...Object.values(this.trustTiers)]) this.profile(name)
    this.defaultProfile = this.profile(config.defaultProfile ?? DEFAULT_PROFILE)
  }

  get requiresFacts(): boolean { return this.ports.classify !== undefined }

  profiles(): RiskProfile[] { return [...this.profileMap.values()] }

  /** The profile that applies to a caller, and why. */
  profileFor(caller: Caller): ProfileBinding {
    const byCaller = Object.hasOwn(this.callers, caller.id) ? this.callers[caller.id] : undefined
    if (byCaller) return { profile: this.profile(byCaller), source: 'caller' }
    const byTier = caller.trustTier !== undefined && Object.hasOwn(this.trustTiers, caller.trustTier) ? this.trustTiers[caller.trustTier] : undefined
    if (byTier) return { profile: this.profile(byTier), source: 'trustTier' }
    return { profile: this.defaultProfile, source: 'default' }
  }

  /**
   * An app without a bundle id can be seen but never driven: there is no identity to allow or check it by.
   * `unplaced` is for a page whose browser is not identified, which is held to this app's rule without being known
   * to be the app: an app that is hidden by default then stays hidden, whatever the policy file says of it.
   */
  access(bundle: string | undefined, unplaced = false): BundleAccess { return this.rule(bundle, unplaced).access }

  /**
   * The bundle id whose rule governs a page served over DevTools that has no native window: the browser's own when
   * it is known. Otherwise the strictest rule wins among the Chromium-family browsers, the builds of them the policy
   * names, and every app that listens on the endpoint, so a browser nobody can name is never driven more freely
   * than one the user restricted. With no such rule it is the generic Chromium id, as it was for every page before.
   * Each candidate is asked through access(), so whatever makes a rule apply to an app counts here too, and as for
   * a page nobody can place: a file rule does not open an app that is hidden by default.
   */
  pageBundle(browser: { bundle?: string; listeners?: readonly string[] }): string {
    if (browser.bundle) return browser.bundle
    const named = [...this.bundles.values()].map(rule => rule.bundle).filter(isChromiumBundle)
    return [UNIDENTIFIED_BROWSER, ...(browser.listeners ?? []), ...CHROMIUM_BUNDLES, ...named]
      .reduce((a, b) => STRICTEST_LAST.indexOf(this.access(b, true)) > STRICTEST_LAST.indexOf(this.access(a, true)) ? b : a)
  }

  /**
   * For a page whose browser lookup has not told, held meanwhile to the rule of `heldAs`: a rule that is stricter
   * than that one and would decide this kind of call differently. The lookup may yet find the rule's app behind the
   * page, so the call cannot be decided without it. A rule that hides an app turns every call away. One that makes
   * it look-only, or asks first, matters to an act alone: a page may be read under either. The strictest such rule
   * the user wrote for an app outside the Chromium family is the one given, with its `bundle`. With none of those
   * it is the apps hidden by default, with no bundle: they are a floor that no policy file opens for a page nobody
   * can place, so every call on such a page has a rule to wait for, unless the page is hidden as it is.
   */
  private missableRule(heldAs: string, act: boolean): { bundle?: string; access: BundleAccess } | undefined {
    const strictness = (access: BundleAccess): number => STRICTEST_LAST.indexOf(access)
    const held = strictness(this.access(heldAs, true))
    const written = [...this.bundles.values()]
      .filter(rule => !isChromiumBundle(rule.bundle) && strictness(rule.access) > held && (act || rule.access === 'hidden'))
      .reduce<{ bundle: string; access: BundleAccess } | undefined>((a, b) => a && strictness(a.access) >= strictness(b.access) ? a : b, undefined)
    return written ?? (held < strictness('hidden') ? { access: 'hidden' } : undefined)
  }

  /** Bundles the capability layer must exclude from capture, including shots of a whole display. */
  hiddenBundles(): string[] { return this.bundleRules().filter(r => r.access === 'hidden').map(r => r.bundle) }

  /** Every app with a rule: the defaults, then what the user set. Any app not listed is `drive`. */
  bundleRules(): BundleRule[] {
    const rules = new Map<string, BundleRule>()
    for (const [key, { bundle, label }] of HIDDEN) rules.set(key, { bundle, access: 'hidden', source: 'default', label })
    for (const [key, { bundle, access }] of this.bundles) {
      const label = HIDDEN.get(key)?.label
      rules.set(key, { bundle, access, source: 'set', ...(label ? { label } : {}) })
    }
    return [...rules.values()].sort((a, b) => a.bundle.localeCompare(b.bundle))
  }

  /** Pure and synchronous: what policy says, before anyone is asked. */
  evaluate(request: PolicyRequest): PolicyDecision { return this.decideFor(request, this.rule(request.bundle, request.unidentified !== undefined)) }

  /**
   * The denial for a caller whose profile denies a class whatever the app is, or undefined when some app could be
   * allowed and the decision has to wait for it. A caller that may not act at all can be refused before anything is
   * looked up for it, and so learns nothing about what is installed. Recorded like any other denial, with
   * `targetDescription` saying what was asked for in the caller's own words. The app's bundle id is not on that
   * line: it is what a lookup finds, and none was made.
   */
  deniedWhateverApp(caller: Caller, actionClass: PolicyRequest['actionClass'], targetDescription?: string): PolicyDecision | undefined {
    // The profile's own answer: what `evaluate` says of an app that has no rule of its own.
    const decision = this.decideFor({ caller, actionClass, userActive: false }, { bundle: '', access: 'drive', source: 'default' })
    if (decision.effect !== 'deny' || decision.matchedRule !== `profile:${decision.profile}:${actionClass}`) return undefined
    this.audit({ caller, actionClass, ...(targetDescription ? { targetDescription } : {}) }, decision)
    return decision
  }

  private decideFor(request: PolicyRequest, rule: BundleRule): PolicyDecision {
    const { actionClass, bundle } = request
    const { profile, source } = this.profileFor(request.caller)
    const decide = (effect: PolicyDecision['effect'], matchedRule: string, reason: string, code?: ScreenErrorCode, retryable?: boolean): PolicyDecision => ({
      effect, reason, profile: profile.name, matchedRule, requireApproval: effect === 'prompt',
      ...(code ? { code } : {}), ...(retryable !== undefined ? { retryable } : {}),
    })
    if (!ACTION_CLASSES.includes(actionClass)) return decide('deny', 'unknown-action-class', `unknown action class ${String(actionClass)}`, 'bad_request')

    const act = isActClass(actionClass) || (actionClass === 'clipboard' && !!bundle)
    const allowedChrome = !bundle && request.systemChrome === true && this.systemChrome
    const app = rule.label ?? bundle ?? (allowedChrome ? 'system chrome' : 'an app without a bundle id')
    const ruleName = bundle ? `${rule.source === 'default' ? 'default' : 'bundle'}:${rule.bundle}:${rule.access}` : 'bundle:unidentified:look'
    // A page whose browser nobody could identify is held to an app's rule without being known to be that app. What
    // the rule decides is said of the page, with whose rule it is and why, and never of the app. While the lookup
    // has not told, or the browser could not be asked, the next lookup may find another app: a refusal says so,
    // and can be sent again.
    const undecided = bundle && request.unidentified && request.undecided ? { undecided: true as const } : undefined
    const unasked = bundle && request.unidentified && request.unasked && !undecided ? { unasked: true as const } : undefined
    const held = bundle && request.unidentified ? { heldAs: bundle, unidentified: request.unidentified, ...undecided, ...unasked } : undefined
    const again = (undecided || unasked) !== undefined
    const heldBy = (verdict: string, deny: boolean): string => unasked
      ? `the browser that serves this page has not said which app it is (${held!.unidentified}), so until it does the page is held to the rule for ${app}, which ${verdict}${deny ? '. The call was not made: send it again' : ''}`
      : `the browser that serves this page could not be identified (${held!.unidentified}), so the page is held to the rule for ${app}, which ${verdict}`
    const byRule = (effect: PolicyDecision['effect'], verdict: string, code?: ScreenErrorCode): PolicyDecision => ({
      ...decide(effect, ruleName, held ? heldBy(verdict, effect === 'deny') : `${app} ${verdict}`, code, again && effect === 'deny' ? true : undefined),
      ...held,
    })
    if (bundle && rule.access === 'hidden') return byRule('deny', 'is hidden from agents', 'hidden_app')
    if (act && !allowedChrome && rule.access === 'look') return bundle ? byRule('deny', 'is look-only', 'look_only') : decide('deny', ruleName, 'an app without a bundle id is look-only', 'look_only')

    const effect = profile.effects[actionClass] ?? 'deny'
    const profileRule = `profile:${profile.name}:${actionClass}`
    const bound = source === 'default' ? 'the default profile' : `the profile bound to this ${source === 'caller' ? 'caller' : 'trust tier'}`
    if (effect === 'deny') return decide('deny', profileRule, `${bound} (${profile.name}) denies ${actionClass}`, 'policy_denied')
    // The rule the page is held to would let this call through, or ask a person. A rule the user wrote for an app
    // outside the family may be the page's own and would not, and an app that is hidden by default may be the one
    // that serves it: nothing is decided for the page until the lookup tells.
    const missable = undecided ? this.missableRule(bundle!, act) : undefined
    if (missable) {
      const whose = missable.bundle ? `the rule for ${this.rule(missable.bundle).label ?? missable.bundle} may be the page's own` : 'an app that is hidden by default may be the one that serves it'
      return {
        ...decide('deny', `undecided:${missable.bundle ?? 'default'}:${missable.access}`, `the browser that serves this page is not identified yet (${request.unidentified}), and ${whose}. The call was not made: send it again`, 'unavailable', true),
        unidentified: request.unidentified!, undecided: true,
      }
    }
    if (actionClass === 'act.foreground' && profile.idleOnlyForeground && !request.foregroundHandoff && request.userActive !== false) {
      return decide('deny', `profile:${profile.name}:idleOnlyForeground`, request.userActive ? 'the user is active; the foreground is only available while they are idle' : 'user activity is unknown; the foreground is only available while they are idle', 'user_active', true)
    }
    if (act && request.facts && this.requiresFacts) {
      let result: unknown
      try { result = this.ports.classify!(request.facts) } catch { /* deny below */ }
      if (result === 'prompt') return decide('prompt', 'target', 'This action needs approval')
      if (result === 'act.sensitive' && actionClass !== 'act.sensitive') {
        // Keep the original delivery constraints, including a stricter foreground prompt.
        const raised = this.evaluate({ ...request, actionClass: 'act.sensitive', facts: undefined })
        if (raised.effect !== 'allow' || effect !== 'prompt') return { ...raised, classifiedAs: 'act.sensitive' }
      }
      if (result !== 'allow' && result !== 'act.sensitive') return decide('deny', 'target', 'Target policy denied the action', 'policy_denied')
    }
    if (effect === 'prompt') return decide('prompt', profileRule, `${bound} (${profile.name}) needs approval for ${actionClass}`)
    if (act && rule.access === 'prompt') return byRule('prompt', 'needs approval before it is driven')
    return decide('allow', profileRule, `${bound} (${profile.name}) allows ${actionClass}`)
  }

  /**
   * evaluate(), then the ApprovalHandler when the answer is `prompt`. Always resolves to `allow` or `deny`: with no
   * handler, a refusal, or a handler that throws, a prompt becomes a deny. Records the outcome to the AuditSink.
   * A class in the request's `approvedEarlier` is not asked about again, and a person's yes adds its class there.
   * A request with target facts neither reads nor fills it: that approval is for one target.
   */
  async authorize(request: PolicyRequest): Promise<PolicyDecision> {
    const first = this.evaluate(request)
    let decision = first
    let response: ApprovalResponse | undefined
    if (first.effect === 'prompt') {
      const deny = (code: ScreenErrorCode, reason: string): PolicyDecision => ({ ...first, effect: 'deny', reason, code })
      // Nobody was asked. A page whose browser could not be asked which app it is may need no approval under its
      // own rule, so that call can be sent again. What a person refused is not sent again.
      const unasked = (reason: string): PolicyDecision => ({ ...deny('approval_unavailable', reason), ...(first.unasked ? { retryable: true } : {}) })
      if (!request.facts && request.approvedEarlier?.has(request.actionClass)) decision = { ...first, effect: 'allow', reason: 'approved earlier in the same intent' }
      else if (!this.ports.approvals) decision = unasked(`${first.reason}, and nothing is set up to ask`)
      else {
        try {
          response = await this.ports.approvals.requestApproval({
            id: this.ports.id?.() ?? `approval_${++this.count}`,
            caller: request.caller, actionClass: first.classifiedAs ?? request.actionClass, reason: first.reason, profile: first.profile,
            ...(request.bundle ? { bundle: request.bundle } : {}),
            ...(request.facts ? { facts: request.facts } : request.targetDescription ? { targetDescription: request.targetDescription } : {}),
          })
          const by = response?.by ? ` by ${response.by}` : ''
          decision = response?.approved === true
            ? { ...first, effect: 'allow', reason: `approved${by}${response.reason ? `: ${response.reason}` : ''}` }
            : deny('approval_denied', `approval was refused${by}${response?.reason ? `: ${response.reason}` : ''}`)
          if (decision.effect === 'allow' && !request.facts) request.approvedEarlier?.add(request.actionClass)
        } catch (error) {
          decision = unasked(`asking for approval failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    if (request.facts && first.effect === 'prompt') {
      decision = { ...decision, reason: decision.effect === 'allow' ? 'approved' : 'Target approval failed or was refused' }
    }
    this.audit(request, decision, response)
    return decision
  }

  private rule(bundle: string | undefined, unplaced = false): BundleRule {
    if (!bundle) return { bundle: '', access: 'look', source: 'default' }
    const key = bundle.toLowerCase(), set = this.bundles.get(key), hidden = HIDDEN.get(key)
    if (set && !(hidden && unplaced)) return { bundle: set.bundle, access: set.access, source: 'set', ...(hidden ? { label: hidden.label } : {}) }
    if (hidden) return { bundle: hidden.bundle, access: 'hidden', source: 'default', label: hidden.label }
    return { bundle, access: 'drive', source: 'default' }
  }

  private profile(name: string): RiskProfile {
    const p = this.profileMap.get(name)
    if (!p) throw bad(`no profile named ${name}`)
    return p
  }

  /** The audit trail must never break or delay a decision. */
  private audit(request: PolicyRequest, decision: PolicyDecision, response?: ApprovalResponse): void {
    if (!this.ports.audit) return
    try {
      const done = this.ports.audit.record({
        at: this.ports.now?.() ?? Date.now(), event: 'policy.decision', caller: request.caller, actionClass: decision.classifiedAs ?? request.actionClass,
        effect: decision.effect, reason: decision.reason,
        ...(request.bundle ? { bundle: request.bundle } : {}),
        detail: {
          profile: decision.profile, matchedRule: decision.matchedRule, requireApproval: decision.requireApproval,
          ...(decision.code ? { code: decision.code } : {}),
          ...pageFacts(decision),
          ...(!request.facts && request.targetDescription ? { targetDescription: request.targetDescription } : {}),
          ...(response ? { approval: request.facts ? { approved: response.approved === true } : response } : {}),
        },
      })
      if (done instanceof Promise) done.catch(() => {})
    } catch { /* see above */ }
  }
}

/**
 * A decision that is not `allow`, as the error a capability call throws. One made while the page's browser lookup
 * has not told, or while the browser could not be asked, may be made differently when the call is sent again: its
 * `reason` says which in a word.
 */
export function refusalFor(decision: PolicyDecision): ScreenRefusal {
  const reason = decision.retryable !== true ? undefined : decision.undecided ? 'browser_undecided' : decision.unasked ? 'browser_unasked' : undefined
  return new ScreenRefusal(decision.code ?? (decision.effect === 'prompt' ? 'approval_unavailable' : 'policy_denied'), decision.reason, {
    detail: { profile: decision.profile, matchedRule: decision.matchedRule, ...(reason ? { reason } : {}), ...pageFacts(decision) },
    ...(decision.retryable !== undefined ? { retryable: decision.retryable } : {}),
  })
}

/** What a decision about a page whose browser is not known says of that, for a refusal and for the audit trail. */
const pageFacts = (decision: PolicyDecision): { heldAs?: string; unidentified?: string; undecided?: true; unasked?: true } => ({
  ...(decision.heldAs ? { heldAs: decision.heldAs } : {}),
  ...(decision.unidentified ? { unidentified: decision.unidentified } : {}),
  ...(decision.undecided ? { undecided: true } : {}),
  ...(decision.unasked ? { unasked: true } : {}),
})

const bad = (message: string): ScreenRefusal => new ScreenRefusal('bad_config', message)
