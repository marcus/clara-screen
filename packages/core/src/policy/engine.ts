/**
 * Decides every request before a capability runs it. Order, first match wins:
 *   1. the app's access. An app on the built-in hidden list is hidden, and no rule opens it: the helper hides it
 *      whatever a client states, so a rule that seemed to open it would only make this answer differ from the
 *      helper's. For any other app the most specific of the user's rules that matches its bundle id decides, else
 *      drive; no bundle id means look-only. An exact id comes before a family (an id prefix ending in `*`), then
 *      the longest family. hidden denies everything, look denies every act class
 *   2. the caller's profile (caller binding, else trust-tier binding, else the default) and its effect for the class
 *   3. the profile's idle-only foreground rule
 *   4. an app's `prompt` rule, which turns an allowed act into one that needs approval
 * Bundle ids compare case-insensitively, as macOS does. The helper reads rules the same way (AppRules.swift).
 */
import { ScreenRefusal, auditCaller } from '../types.ts'
import type { ApprovalHandler, ApprovalResponse, AuditSink, Caller, ScreenErrorCode } from '../types.ts'
import { ACTION_CLASSES, BUILTIN_PROFILES, BUNDLE_ACCESS, DEFAULT_PROFILE, EFFECTS, HIDDEN_DEFAULTS, bundlePattern, insideHiddenDefaults, isActClass, stricter } from './profiles.ts'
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

/** A rule ready to match. Two rules with the same `key` name the same apps, however each was capitalised. */
interface Rule extends BundleRule { key: string; text: string; family: boolean }

/** Whether `a` names fewer apps than `b`: an exact id before any family, then the family with more of the id spelled out. */
const narrower = (a: Rule, b: Rule): boolean => a.family !== b.family ? b.family : a.family && a.text.length > b.text.length

/** The rule that decides for a lower-cased bundle id: the most specific one that matches; of two as specific, the one listed first. */
function decisive(rules: readonly Rule[], id: string): Rule | undefined {
  let best: Rule | undefined
  for (const rule of rules) if ((rule.family ? id.startsWith(rule.text) : id === rule.text) && (!best || narrower(rule, best))) best = rule
  return best
}

const HIDDEN: readonly Rule[] = Object.entries(HIDDEN_DEFAULTS).map(([bundle, label]) => {
  const { text, family } = bundlePattern(bundle)!
  return { bundle, access: 'hidden', source: 'default', label, key: family ? `${text}*` : text, text, family }
})

export class PolicyEngine {
  private profileMap = new Map<string, RiskProfile>(Object.entries(BUILTIN_PROFILES))
  /** The user's rules. The built-in hidden list is asked before them, so one that names only apps on it decides nothing. */
  private rules: Rule[]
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
    const set = new Map<string, Rule>()
    for (const [bundle, access] of Object.entries(config.bundles ?? {})) {
      if (!BUNDLE_ACCESS.includes(access)) throw bad(`app ${bundle} has unknown access ${String(access)}`)
      const pattern = bundlePattern(bundle)
      if (!pattern) throw bad(`app rule ${bundle} cannot be read: a * goes once, at the end of a bundle id`)
      const key = pattern.family ? `${pattern.text}*` : pattern.text
      // One app written twice, in two cases: the stricter rule holds, whichever was read first.
      const twin = set.get(key)
      if (!twin || stricter(access, twin.access) !== twin.access) set.set(key, { bundle, access, source: 'set', key, ...pattern })
    }
    this.rules = [...set.values()]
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

  /** An app without a bundle id can be seen but never driven: there is no identity to allow or check it by. */
  access(bundle: string | undefined): BundleAccess { return this.rule(bundle).access }

  /**
   * Apps and families the capability layer must exclude from capture, including shots of a whole display: the
   * built-in list and the user's hidden rules. The helper keeps the built-in list itself, and is sent it all the
   * same: a helper from before the list grew hides the apps it is told by id.
   */
  hiddenBundles(): string[] {
    const hidden = new Map([...this.rules.filter(r => r.access === 'hidden'), ...HIDDEN].map(r => [r.key, r.bundle]))
    return [...hidden.values()].sort((a, b) => a.localeCompare(b))
  }

  /**
   * The user's rules that keep an app visible (drive, look, prompt). The helper is told these with the hidden ones,
   * because there, as here, one of them wins over a less specific hidden rule of the user's. A rule that names only
   * apps on the built-in list is left out: the helper would not honour it.
   */
  visibleBundles(): string[] {
    return this.rules.filter(r => r.access !== 'hidden' && !insideHiddenDefaults(r)).map(r => r.bundle).sort((a, b) => a.localeCompare(b))
  }

  /** Every rule: the user's, as written, and the built-in hidden list. An app no rule matches is `drive`. */
  bundleRules(): BundleRule[] {
    return [...this.rules, ...HIDDEN].map(({ bundle, access, source, label }) => ({ bundle, access, source, ...(label ? { label } : {}) })).sort((a, b) => a.bundle.localeCompare(b.bundle))
  }

  /** Pure and synchronous: what policy says, before anyone is asked. */
  evaluate(request: PolicyRequest): PolicyDecision {
    const { actionClass, bundle } = request
    const { profile, source } = this.profileFor(request.caller)
    const decide = (effect: PolicyDecision['effect'], matchedRule: string, reason: string, code?: ScreenErrorCode, retryable?: boolean): PolicyDecision => ({
      effect, reason, profile: profile.name, matchedRule, requireApproval: effect === 'prompt',
      ...(code ? { code } : {}), ...(retryable !== undefined ? { retryable } : {}),
    })
    if (!ACTION_CLASSES.includes(actionClass)) return decide('deny', 'unknown-action-class', `unknown action class ${String(actionClass)}`, 'bad_request')

    const act = isActClass(actionClass) || (actionClass === 'clipboard' && !!bundle)
    const rule = this.rule(bundle)
    const allowedChrome = !bundle && request.systemChrome === true && this.systemChrome
    const app = rule.label ?? bundle ?? (allowedChrome ? 'system chrome' : 'an app without a bundle id')
    const ruleName = bundle ? `${rule.source === 'default' ? 'default' : 'bundle'}:${rule.bundle}:${rule.access}` : 'bundle:unidentified:look'
    if (bundle && rule.access === 'hidden') return decide('deny', ruleName, `${app} is hidden from agents`, 'hidden_app')
    if (act && !allowedChrome && rule.access === 'look') return decide('deny', ruleName, bundle ? `${app} is look-only` : 'an app without a bundle id is look-only', 'look_only')

    const effect = profile.effects[actionClass] ?? 'deny'
    const profileRule = `profile:${profile.name}:${actionClass}`
    const bound = source === 'default' ? 'the default profile' : `the profile bound to this ${source === 'caller' ? 'caller' : 'trust tier'}`
    if (effect === 'deny') return decide('deny', profileRule, `${bound} (${profile.name}) denies ${actionClass}`, 'policy_denied')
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
    if (act && rule.access === 'prompt') return decide('prompt', ruleName, `${app} needs approval before it is driven`)
    return decide('allow', profileRule, `${bound} (${profile.name}) allows ${actionClass}`)
  }

  /**
   * evaluate(), then the ApprovalHandler when the answer is `prompt`. Always resolves to `allow` or `deny`: with no
   * handler, a refusal, or a handler that throws, a prompt becomes a deny. Records the outcome to the AuditSink.
   */
  async authorize(request: PolicyRequest): Promise<PolicyDecision> {
    const first = this.evaluate(request)
    let decision = first
    let response: ApprovalResponse | undefined
    if (first.effect === 'prompt') {
      const deny = (code: ScreenErrorCode, reason: string): PolicyDecision => ({ ...first, effect: 'deny', reason, code })
      if (!this.ports.approvals) decision = deny('approval_unavailable', `${first.reason}, and nothing is set up to ask`)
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
        } catch (error) {
          decision = deny('approval_unavailable', `asking for approval failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    if (request.facts && first.effect === 'prompt') {
      decision = { ...decision, reason: decision.effect === 'allow' ? 'approved' : 'Target approval failed or was refused' }
    }
    this.audit(request, decision, response)
    return decision
  }

  private rule(bundle: string | undefined): BundleRule {
    if (!bundle) return { bundle: '', access: 'look', source: 'default' }
    const id = bundle.toLowerCase()
    // The built-in list first: it holds against every rule, however exactly that rule names the app.
    const rule = decisive(HIDDEN, id) ?? decisive(this.rules, id)
    if (!rule) return { bundle, access: 'drive', source: 'default' }
    return { bundle: rule.bundle, access: rule.access, source: rule.source, ...(rule.label ? { label: rule.label } : {}) }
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
        at: this.ports.now?.() ?? Date.now(), event: 'policy.decision', caller: auditCaller(request.caller), actionClass: decision.classifiedAs ?? request.actionClass,
        effect: decision.effect, reason: decision.reason,
        ...(request.bundle ? { bundle: request.bundle } : {}),
        detail: {
          profile: decision.profile, matchedRule: decision.matchedRule, requireApproval: decision.requireApproval,
          ...(decision.code ? { code: decision.code } : {}),
          ...(!request.facts && request.targetDescription ? { targetDescription: request.targetDescription } : {}),
          ...(response ? { approval: request.facts ? { approved: response.approved === true } : response } : {}),
        },
      })
      if (done instanceof Promise) done.catch(() => {})
    } catch { /* see above */ }
  }
}

/** A decision that is not `allow`, as the error a capability call throws. */
export function refusalFor(decision: PolicyDecision): ScreenRefusal {
  return new ScreenRefusal(decision.code ?? (decision.effect === 'prompt' ? 'approval_unavailable' : 'policy_denied'), decision.reason, {
    detail: { profile: decision.profile, matchedRule: decision.matchedRule },
    ...(decision.retryable !== undefined ? { retryable: decision.retryable } : {}),
  })
}

const bad = (message: string): ScreenRefusal => new ScreenRefusal('bad_config', message)
