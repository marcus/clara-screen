/**
 * Porcelain: intent verbs that find their own way through the backends. Each verb has an ordered list of routes
 * (AUTO_ROUTES). A route that cannot apply is skipped without an attempt (no such backend, the pointer model is
 * offline, the target has nothing that route can aim at); a route that is attempted and fails hands over to the
 * next. An explicit strategy pins the route, and then a missing backend is an error the caller sees, most notably
 * `vla_unavailable`, so an eval can tell missing infrastructure from a model that failed.
 *
 * The router holds no policy. A host passes a RouteContext whose gate runs before every attempt.
 */
import { CdpVlaSurface } from '../capabilities/cdp-backend.ts'
import type { CdpBackend, CdpQuery } from '../capabilities/cdp-backend.ts'
import type { EventBackend } from '../capabilities/event-backend.ts'
import { HelperVlaSurface } from '../capabilities/helper-port.ts'
import type { CapabilityRegistry } from '../capabilities/registry.ts'
import { fieldHolds } from '../capabilities/ax-backend.ts'
import { blockerFromError, blockerFromWindow } from '../capabilities/types.ts'
import type { ActResult, ActTarget, BlockerInfo, VlaSurface } from '../capabilities/types.ts'
import type { VlaRunResult } from '../capabilities/vla-backend.ts'
import { ScreenRefusal } from '../types.ts'
import type { Point } from '../types.ts'
import type { Verification } from './session.ts'
import { AUTO_ROUTES } from './types.ts'
import type {
  ClickIntent, DragIntent, Intent, IntentResult, MenuIntent, RouteAttempt, RouteContext, RouteError, RouteErrorCode, RouteSkip, RouteStep,
  ScrollUntilIntent, SetFieldIntent, Strategy, TargetInput, TargetSpec,
} from './types.ts'

export const CDP_ROI_ERROR = 'ROI is unsupported on CDP pages. Use a native helper window or omit roi.'

/** A sequence may have taken focus before the last instruction. Keep an explicit null when no handback was reported. */
export function vlaFocus(results: VlaRunResult[]) {
  const restored = results.findLast(r => typeof r.focusRestored === 'boolean') ?? results.find(r => r.focusRestored === null)
  return {
    ...(results.some(r => r.tookFocus !== undefined) ? { tookFocus: results.some(r => r.tookFocus) } : {}),
    ...(restored ? { focusRestored: restored.focusRestored } : {}),
  }
}

export interface RouterOptions {
  now?(): number
  sleep?(ms: number): Promise<void>
  /** Budget for one pointer model instruction when the intent names none. */
  vlaTimeoutMs?: number
  /** Pause after a scroll step before looking again. */
  scrollSettleMs?: number
  /** Pause after a window is brought forward, before its menu bar is read again. */
  focusSettleMs?: number
}

type Outcome = { ok: true; detail?: Record<string, unknown> } | { ok: false; code: RouteErrorCode; message: string; terminal?: boolean; retryable?: boolean; detail?: Record<string, unknown> }
interface Route {
  step: RouteStep
  /** Why this route cannot apply, or nothing when it can. */
  skip(): Promise<{ reason: string; code?: RouteErrorCode } | undefined> | { reason: string; code?: RouteErrorCode } | undefined
  run(): Promise<Outcome>
}

/**
 * Refusals that no other route gets around. `bad_request` is the request itself being wrong, and `user_denied` is a
 * person saying no to the foreground: neither is a reason to try harder, least of all with the real pointer.
 */
const TERMINAL: ReadonlySet<string> = new Set(['hidden_app', 'look_only', 'locked', 'stopped', 'no_window', 'minimized', 'bad_request', 'user_denied'])
const STRATEGY_STEPS: Readonly<Record<Exclude<Strategy, 'auto'>, readonly RouteStep[]>> = {
  ax: ['ax'], cdp: ['cdp'], vla: ['vla', 'vla+cdp', 'vla+foreground'], event: ['window_event'], foreground: ['foreground'],
}
const FIELD_ROLES = ['textfield', 'textarea', 'searchfield', 'combobox', 'securetextfield']

const spec = (target: TargetInput): TargetSpec => typeof target === 'string' ? { name: target } : target && typeof target === 'object' ? target : {}
const words = (t: TargetSpec): string | undefined => t.name ?? t.text
const named = (t: TargetSpec): boolean => Boolean(t.ref || t.name || t.text || t.role)
const ok = (detail?: Record<string, unknown>): Outcome => ({ ok: true, ...(detail ? { detail } : {}) })
const fail = (code: RouteErrorCode, message: string, extra: { terminal?: boolean; detail?: Record<string, unknown> } = {}): Outcome => ({ ok: false, code, message, ...extra })
const notFound = (what: string): Outcome => fail('not_found', `${what} was not found`)

/**
 * An intent in a few words for a person, such as `drag in PhotoCraft` or `menu File > Export in Numbers`: what the
 * helper shows when it asks for the foreground, and what an approval prompt names.
 */
export function describeIntent(intent: Pick<Intent, 'verb'> & { path?: readonly string[] }, where?: string): string {
  const what = intent.verb === 'menu' && Array.isArray(intent.path) && intent.path.length ? `menu ${intent.path.join(' > ')}` : intent.verb
  return where ? `${what} in ${where}` : what
}

/** How a pointer model is told about a target. */
export function describeTarget(target: TargetInput): string | undefined {
  const t = spec(target)
  if (t.description) return t.description
  const label = words(t)
  if (!label) return undefined
  const role = t.role?.replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  return role ? `the "${label}" ${role}` : `"${label}"`
}

/** A change elsewhere in the window cannot establish that a left click reached its target. */
export function clickEvidence(result: ActResult, button?: string, systemChrome?: boolean): ActResult & { incidentalChange?: true } {
  if (button === 'right' || systemChrome || result.effect !== 'changed') return result
  if (result.raw.window_title === undefined && !result.chromeOpened && !result.chromeClosed) return result
  return { ...result, effect: 'unknown', incidentalChange: true }
}

export function unchangedHeader(result: ActResult): ScreenRefusal | undefined {
  if (result.raw.column_header !== true || result.effect !== 'no_effect' || result.blockedBy) return undefined
  return new ScreenRefusal('no_effect', 'The column header press showed no sort change. Inspect the table before trying a foreground click.',
    { retryable: false, detail: { methodUsed: result.methodUsed, ...(result.clipboardChanged ? { clipboardChanged: true } : {}), effect: result.effect, columnHeader: true } })
}

export type CheckedRoute = RouteContext & { guarded?: boolean; verify?: () => Promise<Verification>; systemChrome?: boolean }

/** A retryable transport error may follow a successful socket write. Only a definite miss or an explicit
 * pre-delivery refusal makes another route safe while checking a mutation. */
function possiblyDelivered(outcome: Outcome): boolean {
  if (outcome.ok) return true
  if (outcome.code === 'not_found') return !!outcome.detail
  if (outcome.code === 'needs_foreground' && outcome.retryable === true) return false
  if (outcome.detail?.helper && outcome.retryable === true) return false
  return !TERMINAL.has(outcome.code)
}

export class IntentRouter {
  readonly registry: CapabilityRegistry
  private options: RouterOptions
  constructor(registry: CapabilityRegistry, options: RouterOptions = {}) { this.registry = registry; this.options = options }

  private now(): number { return this.options.now?.() ?? Date.now() }
  private sleep(ms: number): Promise<void> { return ms <= 0 ? Promise.resolve() : this.options.sleep?.(ms) ?? new Promise(r => setTimeout(r, ms)) }

  /** Why a postcondition could not be checked, in words, by `verification.reason`. Any other reason is the code of a refused read. */
  private static readonly UNCHECKED: Readonly<Record<string, (v: Verification) => string>> = {
    omitted: v => `the read left ${v.omitted ?? 'some'} rows unlisted, so it cannot show that the element is gone`,
    truncated: () => 'the read was cut at its size limit, so it cannot show that the element is gone, or that it is the only one',
    cached: () => 'the helper answered from an earlier read',
    timed_out: () => 'the read ran out of time',
    unreadable: () => 'the read came back in a form that cannot be checked',
    another_window: () => 'the read came back for another window',
    changed_under_read: () => 'the window changed between two reads',
    sheet_in_parent_window: v => `the window is a sheet whose controls are listed in window ${v.sheetInParentWindow ?? 'its parent'}: aim the act and its expect there`,
    ambiguous: v => `${v.matches ?? 'several'} elements match and the check needs one: narrow it by role or exactName`,
    inexact_match: () => 'what was found matches the name only loosely',
    not_found: () => 'the element was not found',
    unreadable_value: () => 'the value could not be read in full',
    unreadable_state: () => 'the element does not say whether it is selected',
    no_baseline: () => 'there is no reading of the same element from before the act to compare with',
    no_title: () => 'the window has no title that can be read',
    not_native: () => 'an accessibility check needs a native window',
    window_closed: () => 'the window closed, and nothing can be read off it. What a closed window does verify is {"window":{"closed":true}}, or an ax check with exists false',
    no_window: () => 'the window could not be read: it has no accessibility tree, or it is closing',
    stale_ref: () => 'the ref the check was aimed at is no longer in the window: the element went, or the window was rebuilt. Name the element (exactName, role) in expect.ax to tell which',
    not_held: () => 'the hold on the window ended before the check',
    read_failed: () => 'the read failed',
  }

  /**
   * The refusal for an act or intent that was delivered and whose `expect` did not verify. A check that was made and
   * does not hold is a failed postcondition: `no_effect`, as it always was, with the checks named. A check that
   * could not be made is `inconclusive`: nothing is known against the act, so the reply says why it could not be
   * checked and does not call it a miss. Neither is retryable: the input went out once.
   */
  static notVerified(verification: Verification, receipt: { what: string; how?: unknown; effect?: unknown }): ScreenRefusal {
    if (verification.outcome !== 'inconclusive') {
      const failed = Object.entries(verification.checks).filter(([, verdict]) => verdict === 'failed').map(([check]) => check)
      return new ScreenRefusal('no_effect', `Postcondition failed${failed.length ? ` (${failed.join(', ')})` : ''}. Inspect the result before sending more input.`, { retryable: false })
    }
    const reason = verification.reason ?? 'read_failed'
    const why = IntentRouter.UNCHECKED[reason]?.(verification) ?? `the read was refused (${reason})`
    const how = typeof receipt.how === 'string' && receipt.how !== 'unknown' ? ` by ${receipt.how}` : ''
    const did = receipt.effect === 'no_effect' ? ' and showed no effect of its own' : `${typeof receipt.effect === 'string' ? ` (effect ${receipt.effect})` : ''} and may have worked`
    return new ScreenRefusal('inconclusive', `Postcondition not checked: ${why}. The ${receipt.what} was delivered${how}${did}: ${verification.closed ? 'list the windows' : 'read the window'} again before sending more input.`,
      { retryable: false, detail: { reason } })
  }

  // Verbs

  click(window: number, target: TargetInput, options: Omit<ClickIntent, 'verb' | 'window' | 'target'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'click', window, target, ...options }, ctx)
  }
  drag(window: number, from: TargetInput, to: TargetInput, options: Omit<DragIntent, 'verb' | 'window' | 'from' | 'to'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'drag', window, from, to, ...options }, ctx)
  }
  setField(window: number, target: TargetInput, text: string, options: Omit<SetFieldIntent, 'verb' | 'window' | 'target' | 'text'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'set_field', window, target, text, ...options }, ctx)
  }
  menu(window: number, path: string[], options: Omit<MenuIntent, 'verb' | 'window' | 'path'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'menu', window, path, ...options }, ctx)
  }
  scrollUntil(window: number, container: TargetInput | undefined, targetText: string, options: Omit<ScrollUntilIntent, 'verb' | 'window' | 'container' | 'targetText'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'scroll_until', window, targetText, ...(container !== undefined ? { container } : {}), ...options }, ctx)
  }

  /** The routes an intent would consider, in order, before any is found inapplicable. */
  plan(intent: Pick<Intent, 'verb' | 'strategy'>): RouteStep[] {
    const strategy = intent.strategy ?? 'auto'
    if (strategy === 'auto') return [...AUTO_ROUTES[intent.verb]]
    const steps = STRATEGY_STEPS[strategy]
    // An explicit pointer model strategy may scroll too; the check afterwards stays deterministic.
    const pool: readonly RouteStep[] = intent.verb === 'scroll_until' ? [...AUTO_ROUTES.scroll_until, 'vla'] : AUTO_ROUTES[intent.verb]
    return pool.filter(s => steps.includes(s))
  }

  async run(intent: Intent, ctx: CheckedRoute = {}): Promise<IntentResult & { verification?: Verification }> {
    const started = this.now()
    const attempts: RouteAttempt[] = [], skipped: RouteSkip[] = []
    const strategy = intent.strategy ?? 'auto'
    let verification: Verification | undefined
    const finish = (result: Partial<IntentResult> & { ok: boolean }): IntentResult => ({
      verb: intent.verb, triedBackends: attempts.map(a => a.backend), attempts, skipped, elapsedMs: this.now() - started, ...result, ...(verification ? { verification } : {}),
    })

    const bad = this.invalid(intent)
    if (bad) return finish({ ok: false, error: { code: 'bad_request', message: bad } })
    const plan = this.plan(intent)
    if (!plan.length) {
      return finish({
        ok: false,
        error: intent.verb === 'drag' && strategy === 'event'
          ? { code: 'needs_foreground', message: 'macOS does not deliver a drag to a background window; use strategy cdp, vla or foreground, or send the drag yourself through act' }
          : { code: 'no_route', message: `${intent.verb} has no ${strategy} route; it can use ${AUTO_ROUTES[intent.verb].join(', ')}` },
      })
    }

    const routes = this.routes(intent, ctx)
    // A submit the caller gave no expect for is looked at here (see submitSeen), against the title from before it.
    const submit = intent.verb === 'set_field' && intent.submit === true && !ctx.verify ? { intent, title: await this.titleOf(intent.window) } : undefined
    let unseen: ScreenRefusal | undefined
    let blocker: BlockerInfo | undefined
    let error: RouteError | undefined
    let skipError: RouteError | undefined
    for (const step of plan) {
      const route = routes[step]
      if (!route) continue
      const skip = await route.skip()
      if (skip) {
        skipped.push({ backend: step, reason: skip.reason })
        // What an explicit strategy reports when its route cannot even be attempted.
        if (!skipError || skip.code === 'vla_unavailable') skipError = { code: skip.code ?? 'unavailable', message: skip.reason }
        continue
      }
      // Keep each trace once, even when another backend takes over the result.
      if (error?.detail?.vla) attempts.at(-1)!.vla = error.detail.vla
      else if (error?.detail && attempts.at(-1)?.backend === 'vla+foreground') attempts.at(-1)!.detail = error.detail
      const t0 = this.now()
      let outcome: Outcome
      let attempted = false
      let after: void | ((receipt: Outcome) => void | Promise<void>) = undefined
      try {
        after = await ctx.gate?.(step, intent)
        attempted = true
        outcome = await route.run()
      } catch (thrown) {
        outcome = this.fromThrown(thrown)
        blocker ??= blockerFromError(thrown, this.registry.surface)
      }
      // Both a returned timeout and a thrown refusal can carry an interrupted drag.
      if (!outcome.ok && outcome.detail?.partialDelivery === true) outcome = { ...outcome, terminal: true, retryable: false }
      try {
        // What the accessibility route left is looked at before the route gives back what it took.
        if (outcome.ok && step === 'ax') {
          if (submit) unseen = await this.submitSeen(submit.intent, outcome.detail, submit.title)
          await this.markAlready(intent, outcome.detail)
        }
        // Only a known pre-delivery miss can try another backend with a postcondition. A timed-out
        // model, a dropped response or a negative effect probe may all have delivered input.
        if (ctx.verify && attempted && possiblyDelivered(outcome)) {
          verification = await ctx.verify()
          if (!outcome.ok) outcome = { ...outcome, terminal: true, retryable: false }
        }
      } finally {
        try { await after?.(outcome) } catch { /* a cleanup must not hide the outcome */ }
      }
      if (outcome.ok) {
        attempts.push({ backend: step, ok: true, ms: this.now() - t0 })
        if (verification && verification.outcome !== 'verified') {
          return finish({ ok: false, backendUsed: step, detail: outcome.detail,
            error: IntentRouter.notVerified(verification, { what: intent.verb, how: step, effect: outcome.detail?.effect }).toJSON() })
        }
        if (unseen) return finish({ ok: false, backendUsed: step, detail: outcome.detail, error: unseen.toJSON() })
        return finish({ ok: true, backendUsed: step, ...(outcome.detail ? { detail: outcome.detail } : {}) })
      }
      attempts.push({ backend: step, ok: false, ms: this.now() - t0, code: outcome.code, message: outcome.message })
      error = { code: outcome.code, message: outcome.message, ...(outcome.retryable !== undefined ? { retryable: outcome.retryable } : {}), ...(outcome.detail ? { detail: outcome.detail } : {}) }
      const by = outcome.detail?.blockedBy
      if (!blocker && by && typeof by === 'object') blocker = blockerFromWindow(by, this.registry.surface, 'blocked_by')
      if (ctx.guarded && ['policy_denied', 'approval_denied', 'approval_unavailable', 'stale_ref', 'stale_generation', 'no_grant', 'timeout'].includes(outcome.code)) break
      if (blocker || outcome.terminal || TERMINAL.has(outcome.code)) break
    }

    if (!blocker) { try { blocker = await this.registry.detectBlocker(intent.window) } catch { /* nothing to add */ } }
    error ??= strategy === 'auto'
      ? { code: 'no_route', message: `nothing could attempt this ${intent.verb}: ${skipped.map(s => `${s.backend} (${s.reason})`).join('; ') || 'no backend is registered'}` }
      : skipError ?? { code: 'no_route', message: `no ${strategy} backend is registered` }
    return finish({ ok: false, error, ...(blocker ? { blocker } : {}) })
  }

  private invalid(intent: Intent): string | undefined {
    if (!Number.isInteger(intent.window)) return 'window must be a window number'
    if (intent.roi && (intent.strategy === 'cdp' || this.registry.cdpFor(intent.window))) return CDP_ROI_ERROR
    const empty = (t: TargetInput | undefined) => { const s = t === undefined ? {} : spec(t); return !(s.ref || s.name || s.text || s.role || s.selector || s.point || s.description) }
    if (intent.verb === 'click' && empty(intent.target) && !intent.hint) return 'click needs a target: a ref, a name, text, a selector, a point, or a hint for a pointer model'
    if (intent.verb === 'drag' && (empty(intent.from) || empty(intent.to)) && !intent.hint) return 'drag needs from and to, or a hint for a pointer model'
    if (intent.verb === 'set_field' && (empty(intent.target) || typeof intent.text !== 'string')) return 'set_field needs a target and text'
    if (intent.verb === 'menu' && (!Array.isArray(intent.path) || !intent.path.length || intent.path.some(p => typeof p !== 'string' || !p.trim()))) return 'menu needs a path of item names'
    if (intent.verb === 'scroll_until' && !intent.targetText?.trim()) return 'scroll_until needs targetText'
    return undefined
  }

  private fromThrown(thrown: unknown): Outcome {
    if (thrown instanceof ScreenRefusal) {
      // A different route cannot safely replay partial text or overrule a keyboard safety check.
      const terminal = TERMINAL.has(thrown.code) || thrown.code === 'user_active' || thrown.code === 'not_leased'
        || thrown.detail?.reason === 'secure_field' || thrown.detail?.reason === 'focus_changed'
        || (typeof thrown.detail?.combosSent === 'number' && thrown.detail.combosSent > 0)
        || (typeof thrown.detail?.typedChars === 'number' && thrown.detail.typedChars > 0)
      return { ok: false, code: thrown.code, message: thrown.message, ...(terminal ? { terminal: true } : {}), ...(thrown.retryable !== undefined ? { retryable: thrown.retryable } : {}), ...(thrown.detail ? { detail: thrown.detail } : {}) }
    }
    return fail('failed', thrown instanceof Error ? thrown.message : String(thrown))
  }

  // Shared pieces

  private helperWindow(window: number): boolean { return window >= 0 && this.registry.helper !== undefined }

  /**
   * What an accessibility route that reported `no_effect` had nothing to do for, marked on its receipt: a click on
   * the tab that is already selected or the field that already has the keyboard, a write of the text a field already
   * holds. The route was let read the tree before it acted. A read that fails leaves the receipt as it is.
   */
  private async markAlready(intent: Intent, detail: Record<string, unknown> | undefined): Promise<void> {
    if (!detail || detail.effect !== 'no_effect' || typeof detail.ref !== 'string') return
    const press = intent.verb === 'click' && intent.button !== 'right'
    if (!press && !(intent.verb === 'set_field' && !intent.submit)) return
    try {
      const so = await this.registry.ax?.alreadySo(intent.window, detail.ref, press ? undefined : (intent as SetFieldIntent).text)
      if (so) Object.assign(detail, { already: true }, so)
    } catch { /* the act was delivered, and its receipt stands */ }
  }

  /** A window's title as the helper has it now. Undefined when it does not say: an older helper, a window that has gone. */
  private async titleOf(window: number): Promise<string | undefined> {
    if (!this.helperWindow(window)) return undefined
    try {
      const reply = await this.registry.helper!.request('window_info', { window })
      const title = reply.window && typeof reply.window === 'object' ? reply.window.title : undefined
      return typeof title === 'string' ? title : undefined
    } catch { return undefined }
  }

  /**
   * Whether a submit showed. The helper says how it confirmed a write (`ax_confirm`, or `return`) and leaves the
   * effect `unknown`: a submit may replace the field, or leave it exactly as it was. Some controls take the confirm
   * action and do nothing with it, and `ok` for those would be a guess. So after a write by the accessibility route
   * with no `expect` of the caller's, the field and its window are looked at four times over a second for a sign:
   *   window_closed  the window has gone
   *   title_changed  its title is not what it was before the write
   *   field_gone     the field is no longer in the window
   *   value_changed  the field no longer holds the text (the helper confirms only a field that holds it)
   *   focus_left     the keyboard left the field (after `return` only: Return is sent to a field that has it)
   * A sign is put on the receipt (`submitted`, `sign`, and `effect: changed`) and nothing is returned. With no sign
   * the answer is the refusal to give: `inconclusive`, since a submit can be taken and show none of these. When the
   * field cannot be read nothing is claimed either way.
   */
  private async submitSeen(intent: SetFieldIntent, detail: Record<string, unknown> | undefined, title: string | undefined): Promise<ScreenRefusal | undefined> {
    const ax = this.registry.ax, confirmed = detail?.confirmed, ref = detail?.ref
    if (!ax || !detail || typeof confirmed !== 'string' || typeof ref !== 'string') return undefined
    const { window, text } = intent
    const look = async (): Promise<string | false | undefined> => {
      try {
        const reply = await this.registry.helper!.request('window_info', { window })
        const now = reply.window && typeof reply.window === 'object' ? reply.window.title : undefined
        if (title !== undefined && typeof now === 'string' && now !== title) return 'title_changed'
      } catch (error) {
        if (error instanceof ScreenRefusal && error.code === 'no_window') return 'window_closed'
        // An older helper has no such op, and any other refusal says nothing about the submit: the field decides.
      }
      try {
        const reply = await ax.tree({ window, ref, fresh: true, maxDepth: 1, maxBytes: 4096 })
        const element = reply.raw.element
        if (reply.raw.cached || reply.raw.timed_out || reply.window !== window || !element || typeof element !== 'object' || element.ref !== ref) return undefined
        if (confirmed === 'return' && element.focused === false) return 'focus_left'
        const holds = fieldHolds(element, text)
        return holds === undefined ? undefined : holds ? false : 'value_changed'
      } catch (error) {
        if (error instanceof ScreenRefusal && error.code === 'stale_ref') return 'field_gone'
        if (error instanceof ScreenRefusal && error.code === 'no_window') return 'window_closed'
        return undefined
      }
    }
    for (const rest of [0, 150, 300, 450]) {
      await this.sleep(rest)
      const sign = await look()
      if (sign === undefined) return undefined
      if (sign) { Object.assign(detail, { submitted: true, sign, effect: 'changed' }); return undefined }
    }
    return new ScreenRefusal('inconclusive', `Submit not seen: it was sent (${confirmed === 'return' ? 'Return' : 'the confirm action'}) and nothing shows that the app took it. The field still holds the text${confirmed === 'return' ? ' and the keyboard' : ''}, and its window is open${title !== undefined ? ' under the same title' : ''}. It may have worked: read the window before sending it again, or give the step an expect that tells.`,
      { retryable: false, detail: { reason: 'submit_not_seen', confirmed } })
  }

  /** An act's reply as an outcome: input another window took did not reach its target. */
  private acted(result: ActResult, extra: Record<string, unknown> = {}): Outcome {
    if (result.blockedBy) return fail('blocked', `a window in front took the input${result.blockedBy.title ? `: ${result.blockedBy.title}` : ''}`, { terminal: true, detail: { blockedBy: result.blockedBy, ...(result.clipboardChanged ? { clipboardChanged: true } : {}) } })
    const missed = unchangedHeader(result)
    if (missed) return { ok: false, ...missed.toJSON(), terminal: true }
    return ok({
      methodUsed: result.methodUsed,
      ...(result.restoration ? { restoration: result.restoration } : {}),
      ...(result.clipboardChanged ? { clipboardChanged: true } : {}),
      ...(result.acted ? { acted: result.acted } : {}),
      ...(result.tookFocus !== undefined ? { tookFocus: result.tookFocus } : {}),
      ...(result.targetAlreadyFront ? { targetAlreadyFront: true } : {}),
      ...(result.tookFocus && result.methodUsed !== 'foreground' && result.focusRestored !== undefined ? { focusRestored: result.focusRestored } : {}),
      ...(result.effect ? { effect: result.effect } : {}),
      // How the helper sent a submit: the field's own confirm action (`ax_confirm`), or Return (`return`).
      ...(typeof result.raw.confirmed === 'string' ? { confirmed: result.raw.confirmed } : {}),
      ...(result.chromeOpened ? { chromeOpened: result.chromeOpened } : {}),
      ...(result.chromeClosed ? { chromeClosed: result.chromeClosed } : {}),
      ...extra,
    })
  }

  private async axRef(window: number, t: TargetSpec, options: { menubar?: boolean; prefer?: readonly string[] } = {}): Promise<string | undefined> {
    if (t.ref) return t.ref
    const ax = this.registry.ax
    if (!ax || !(words(t) || t.role)) return undefined
    const found = await ax.findAll(window, { ...(t.role ? { role: t.role } : {}), ...(words(t) ? { name: words(t)! } : {}) }, options)
    const preferred = options.prefer ? found.find(n => options.prefer!.includes(n.role.replace(/^AX/, '').toLowerCase())) : undefined
    return (preferred ?? found[0])?.ref
  }

  /** What a helper event can aim at: a point as given, a ref, or a ref found by name. */
  private async helperTarget(window: number, t: TargetSpec): Promise<ActTarget | undefined> {
    if (t.point) return { point: t.point }
    const ref = await this.axRef(window, t)
    return ref ? { ref } : undefined
  }

  private cdpQuery(t: TargetSpec): CdpQuery {
    return { ...(t.selector ? { selector: t.selector } : {}), ...(t.name ? { name: t.name } : {}), ...(t.text ? { text: t.text } : {}), ...(t.role ? { role: t.role } : {}), ...(t.point ? { point: t.point } : {}) }
  }

  private vlaSkip(): Promise<{ reason: string; code: RouteErrorCode } | undefined> {
    const vla = this.registry.vla
    const state = !vla?.configured
      ? Promise.resolve({ available: false, reason: 'no pointer model endpoint is configured' })
      : vla.health().then(h => ({ available: h.available, reason: `the pointer model is not reachable (${h.reason ?? 'unknown'})` }))
    return state.then(s => s.available ? undefined : { reason: s.reason, code: 'vla_unavailable' as const })
  }

  private async vlaRun(surface: VlaSurface, instructions: string[], intent: Intent, endRule: 'release' | 'status' = 'release'): Promise<{ results: VlaRunResult[]; done: boolean }> {
    try {
      const results = await this.registry.vla!.runSequence(surface, instructions, {
        endRule, timeoutMs: intent.timeoutMs ?? this.options.vlaTimeoutMs ?? 8_000, trace: intent.trace, noProgress: intent.noProgress,
      })
      return { results, done: results.length === instructions.length && results.every(r => r.ok) }
    } finally {
      // A close error must never replace a partial delivery receipt and allow replay.
      try { await surface.close?.() } catch { /* best effort, as in DesktopSession.vla */ }
    }
  }

  private vlaOutcome(run: { results: VlaRunResult[]; done: boolean }): Outcome {
    const last = run.results.at(-1)
    // What the surface said the model's last act did, where it can tell (a helper window).
    const detail = { vla: run.results, ...(last?.effect ? { effect: last.effect } : {}), ...vlaFocus(run.results), ...(last?.reason ? { reason: last.reason } : {}) }
    const partial = run.results.find(r => r.partialDelivery)
    if (partial) {
      const { partialDelivery, dragStart, dragEnd, displacement } = partial
      return fail(partial.outcome === 'timeout' ? 'timeout' : 'failed', `Drag interrupted (${partial.outcome}). Inspect the window before sending more input.`,
        { detail: { ...detail, partialDelivery, dragStart, dragEnd, displacement } })
    }
    // Delivered, and the app took no notice (some ignore background events): the next route gets its turn.
    if (run.done && last?.effect === 'no_effect') return fail('no_effect', `the pointer model finished "${last.instruction}" and it changed nothing`, { detail })
    return run.done
      ? ok(detail)
      : fail(last?.outcome === 'timeout' ? 'timeout' : 'failed', `the pointer model did not finish "${last?.instruction ?? ''}" (${last?.outcome ?? 'no result'})`, { detail })
  }

  /** A live pointer is keyed by the foreground lease, never the window's. */
  private surfaceFor(intent: Intent, mode: 'cdp' | 'event' | 'foreground', ctx: RouteContext): Promise<VlaSurface> {
    const { window, roi } = intent
    if (mode === 'cdp') {
      if (roi) throw new ScreenRefusal('bad_request', CDP_ROI_ERROR)
      return CdpVlaSurface.open(this.registry.cdpFor(window)!)
    }
    return HelperVlaSurface.open(this.registry.helper!, { window, roi, method: mode, lease: ctx.lease, foregroundLease: ctx.foregroundLease })
  }

  private routes(intent: Intent, ctx: RouteContext): Partial<Record<RouteStep, Route>> {
    switch (intent.verb) {
      case 'click': return this.clickRoutes(intent, ctx)
      case 'drag': return this.dragRoutes(intent, ctx)
      case 'set_field': return this.setFieldRoutes(intent, ctx)
      case 'menu': return this.menuRoutes(intent, ctx)
      default: return this.scrollRoutes(intent, ctx)
    }
  }

  /** The window in front right now, when it belongs to another app than `window` does: what to put back afterwards. */
  private async frontWindow(window: number): Promise<number | undefined> {
    try {
      const all = await this.registry.helper!.windows()
      const target = all.find(w => w.window === window), front = all.find(w => w.front)
      if (!front || front.window === window) return undefined
      const sameApp = target !== undefined && (target.pid !== undefined ? target.pid === front.pid : Boolean(target.bundle) && target.bundle === front.bundle)
      return sameApp ? undefined : front.window
    } catch { return undefined }
  }

  private noHelper(window: number, backend: unknown, name: string): { reason: string } | undefined {
    if (!backend) return { reason: `no ${name} backend is registered` }
    if (!this.helperWindow(window)) return { reason: `window ${window} is a page, not a helper window` }
    return undefined
  }
  private noCdp(window: number): { reason: string } | undefined {
    return this.registry.cdpFor(window) ? undefined : { reason: `no DevTools target is attached to window ${window}` }
  }

  // click: ax -> cdp -> vla (only when healthy) -> window_event -> foreground

  private clickRoutes(intent: ClickIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window } = intent, t = spec(intent.target), r = this.registry
    const clicked = (result: ActResult, extra?: Record<string, unknown>) => {
      const checked = clickEvidence(result, intent.button, ctx.systemChrome)
      return this.acted(checked, { ...extra, ...(checked.incidentalChange ? { incidentalChange: true } : {}) })
    }
    const instruction = intent.hint ?? (describeTarget(t) ? `${intent.button === 'right' ? 'Right-click' : (intent.count ?? 1) > 1 ? 'Double-click' : 'Click'} ${describeTarget(t)}` : undefined)
    const eventRoute = (step: 'window_event' | 'foreground', backend: EventBackend | undefined): Route => ({
      step,
      skip: () => this.noHelper(window, backend, step) ?? (t.point || named(t) ? undefined : { reason: `${step} needs a point, a ref or a name`, code: 'bad_request' }),
      run: async () => {
        const target = await this.helperTarget(window, t)
        if (!target) return notFound(describeTarget(t) ?? 'the target')
        return clicked(await backend!.click(window, target, { ...(ctx.lease ? { lease: ctx.lease } : {}), ...(intent.button ? { button: intent.button } : {}), ...(intent.count ? { count: intent.count } : {}) }))
      },
    })
    return {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax')
          ?? (named(t) ? undefined : { reason: 'ax needs a ref, a role or a name', code: 'bad_request' as const })
          ?? ((intent.count ?? 1) > 1 ? { reason: 'a multiple click has no accessibility form', code: 'bad_request' as const } : undefined),
        run: async () => {
          const ref = await this.axRef(window, t)
          if (!ref) return notFound(describeTarget(t) ?? 'the element')
          return clicked(intent.button === 'right' ? await r.ax!.action(window, ref, 'menu', ctx.lease) : await r.ax!.press(window, ref, ctx.lease), { ref })
        },
      },
      cdp: {
        step: 'cdp',
        skip: () => this.noCdp(window) ?? (t.selector || words(t) || t.point ? undefined : { reason: 'cdp needs a selector, text or a point', code: 'bad_request' }),
        run: async () => {
          const cdp = r.cdpFor(window)!
          const at = await cdp.locate(this.cdpQuery(t))
          if (!at) return notFound(describeTarget(t) ?? 'the element')
          await cdp.click(at.x, at.y, { ...(intent.button ? { button: intent.button } : {}), ...(intent.count ? { count: intent.count } : {}) })
          return ok({ point: { x: at.x, y: at.y } })
        },
      },
      vla: {
        step: 'vla',
        skip: async () => await this.vlaSkip()
          ?? (instruction ? undefined : { reason: 'a pointer model needs words for the target, or a hint', code: 'bad_request' as const })
          ?? (r.cdpFor(window) || this.helperWindow(window) ? undefined : { reason: `nothing can show window ${window} to a pointer model` }),
        run: async () => this.vlaOutcome(await this.vlaRun(await this.surfaceFor(intent, r.cdpFor(window) ? 'cdp' : 'event', ctx), [instruction!], intent)),
      },
      window_event: eventRoute('window_event', r.windowEvent),
      foreground: eventRoute('foreground', r.foreground),
    }
  }

  // drag: cdp -> vla+cdp -> vla+foreground -> foreground

  private dragRoutes(intent: DragIntent, ctx: RouteContext): Partial<Record<RouteStep, Route>> {
    const { window } = intent, from = spec(intent.from), to = spec(intent.to), r = this.registry
    const a = describeTarget(from), b = describeTarget(to)
    const instruction = intent.hint ?? (a && b ? `Drag ${a} to ${b}` : undefined)
    const needWords = (): { reason: string; code: RouteErrorCode } | undefined => instruction ? undefined : { reason: 'a pointer model needs words for both ends, or a hint', code: 'bad_request' }
    const aim = (t: TargetSpec) => t.selector || words(t) || t.point
    return {
      cdp: {
        step: 'cdp',
        skip: () => this.noCdp(window) ?? (aim(from) && aim(to) ? undefined : { reason: 'cdp needs a selector, text or a point for both ends', code: 'bad_request' }),
        run: async () => {
          const cdp = r.cdpFor(window)!
          const p = await cdp.locate(this.cdpQuery(from)), q = await cdp.locate(this.cdpQuery(to))
          if (!p || !q) return notFound(!p ? a ?? 'the start' : b ?? 'the end')
          await cdp.drag(p, q)
          return ok({ from: { x: p.x, y: p.y }, to: { x: q.x, y: q.y } })
        },
      },
      'vla+cdp': {
        step: 'vla+cdp',
        skip: async () => await this.vlaSkip() ?? this.noCdp(window) ?? needWords(),
        run: async () => this.vlaOutcome(await this.vlaRun(await this.surfaceFor(intent, 'cdp', ctx), [instruction!], intent)),
      },
      'vla+foreground': {
        step: 'vla+foreground',
        skip: async () => await this.vlaSkip() ?? this.noHelper(window, r.foreground, 'foreground') ?? needWords(),
        run: async () => this.vlaOutcome(await this.vlaRun(await this.surfaceFor(intent, 'foreground', ctx), [instruction!], intent)),
      },
      foreground: {
        step: 'foreground',
        skip: () => this.noHelper(window, r.foreground, 'foreground') ?? ((from.point || named(from)) && (to.point || named(to)) ? undefined : { reason: 'foreground needs a point, a ref or a name for both ends', code: 'bad_request' }),
        run: async () => {
          const p = await this.helperTarget(window, from), q = await this.helperTarget(window, to)
          if (!p || !q) return notFound(!p ? a ?? 'the start' : b ?? 'the end')
          return this.acted(await r.foreground!.drag(window, p, q, ctx.lease ? { lease: ctx.lease } : {}))
        },
      },
    }
  }

  // set_field: ax set value, else focus and insert text in the page, else type

  private setFieldRoutes(intent: SetFieldIntent, ctx: RouteContext): Partial<Record<RouteStep, Route>> {
    const { window, text } = intent, t = spec(intent.target), r = this.registry
    const typeRoute = (step: 'window_event' | 'foreground', backend: EventBackend | undefined): Route => ({
      step,
      skip: () => this.noHelper(window, backend, step) ?? (t.point || named(t) ? undefined : { reason: `${step} needs a point, a ref or a name`, code: 'bad_request' }),
      run: async () => {
        const target = t.point ? { point: t.point } : await this.axRef(window, t, { prefer: FIELD_ROLES }).then(ref => ref ? { ref } : undefined)
        if (!target) return notFound(describeTarget(t) ?? 'the field')
        // A point has no element to clear, so the field is clicked first and what is typed lands at the caret.
        if ('point' in target) {
          const click = await backend!.click(window, target, ctx.lease ? { lease: ctx.lease } : {})
          if (click.blockedBy) return this.acted(click)
          // A caret already at this point can leave the pixels unchanged. The helper still checks keyboard focus.
        }
        return this.acted(await backend!.type(window, text, { target, ...(intent.submit ? { confirm: true } : {}), ...(ctx.lease ? { lease: ctx.lease } : {}) }))
      },
    })
    return {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax') ?? (named(t) ? undefined : { reason: 'ax needs a ref, a role or a name', code: 'bad_request' }),
        run: async () => {
          const ref = await this.axRef(window, t, { prefer: FIELD_ROLES })
          if (!ref) return notFound(describeTarget(t) ?? 'the field')
          return this.acted(await r.ax!.setValue(window, ref, text, { ...(ctx.lease ? { lease: ctx.lease } : {}), ...(intent.submit ? { confirm: true } : {}) }), { ref })
        },
      },
      cdp: {
        step: 'cdp',
        skip: () => this.noCdp(window) ?? (t.selector || words(t) || t.point ? undefined : { reason: 'cdp needs a selector, text or a point', code: 'bad_request' }),
        run: async () => {
          const cdp = r.cdpFor(window)!
          if (!await cdp.focus({ ...this.cdpQuery(t), ...(t.role ? {} : { role: 'textfield' }) }) && !await cdp.focus(this.cdpQuery(t))) return notFound(describeTarget(t) ?? 'the field')
          await cdp.insertText(text)
          if (intent.submit) await cdp.key('Enter', { code: 'Enter', keyCode: 13, text: '\r' })
          return ok()
        },
      },
      window_event: typeRoute('window_event', r.windowEvent),
      foreground: typeRoute('foreground', r.foreground),
    }
  }

  // menu: ax menu bar -> pointer model, one instruction per level -> the app brought forward and the ax walk again

  private menuRoutes(intent: MenuIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window, path } = intent, r = this.registry
    const explicit = intent.strategy === 'vla'
    return {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax'),
        run: async () => this.acted(await r.ax!.menu(window, path, ctx.lease), { path }),
      },
      vla: {
        step: 'vla',
        skip: async () => await this.vlaSkip()
          // A window stream does not include the menu bar, so on its own a pointer model only sees menus drawn in a page.
          ?? (r.cdpFor(window) ? undefined : explicit && this.helperWindow(window) ? undefined : { reason: 'a pointer model sees the window, not the menu bar above it; only page menus go this way' }),
        run: async () => {
          const instructions = path.map((item, i) => i === 0 ? (intent.hint ?? `Click "${item}" in the menu bar`) : `Click "${item}" in the menu`)
          return this.vlaOutcome(await this.vlaRun(await this.surfaceFor(intent, r.cdpFor(window) ? 'cdp' : 'event', ctx), instructions, intent))
        },
      },
      foreground: {
        step: 'foreground',
        skip: () => this.noHelper(window, r.foreground, 'foreground') ?? (r.ax ? undefined : { reason: 'walking the menu bar needs the ax backend' }),
        // The menu bar is not part of the window, so there is no window point to click. What the foreground adds is
        // an active app: macOS disables some menu items while their app is in the background, and enables them once
        // it is in front. So the window comes forward, the accessibility walk runs again, and focus goes back.
        run: async () => {
          // A helper that owns handback restores once, after the entire hold. An extra focus act here
          // would dismiss menus between steps and could override a user switch.
          const handback = (ctx.foregroundLease || ctx.guarded) && r.helper?.port.state().hello?.capabilities?.foreground_restore === true
          const before = handback ? undefined : await this.frontWindow(window)
          const focus = await r.foreground!.focusWindow(window, ctx.lease)
          if (focus.blockedBy) return this.acted(focus)
          let outcome: Outcome
          let focusRestored: boolean | undefined
          try {
            await this.sleep(this.options.focusSettleMs ?? 150)
            try { outcome = this.acted(await r.ax!.menu(window, path, ctx.lease), { path, focused: true, ...(handback && focus.tookFocus !== undefined ? { tookFocus: focus.tookFocus } : {}) }) }
            catch (thrown) {
              const missing = thrown instanceof ScreenRefusal && thrown.code === 'stale_ref' ? thrown.detail?.missing : undefined
              if (typeof missing !== 'string') throw thrown
              outcome = notFound(`menu item "${missing}"`)
            }
          } finally {
            // Whatever the walk came to, the app that was in front gets its place back.
            if (before !== undefined) focusRestored = await r.foreground!.focusWindow(before, ctx.foregroundLease ?? ctx.lease).then(() => true, () => false)
          }
          return outcome.ok && focusRestored !== undefined ? { ...outcome, detail: { ...outcome.detail, focusRestored } } : outcome
        },
      },
    }
  }

  // scroll_until: scroll a step, look for the text, repeat. The check is always ours, never the model's word.

  private scrollRoutes(intent: ScrollUntilIntent, ctx: RouteContext): Partial<Record<RouteStep, Route>> {
    const { window, targetText } = intent, r = this.registry
    const container = intent.container !== undefined ? spec(intent.container) : undefined
    const maxSteps = Math.max(1, intent.maxSteps ?? 40)
    const sign = intent.direction === 'up' ? -1 : 1
    const settle = this.options.scrollSettleMs ?? 80
    const lease = ctx.lease ? { lease: ctx.lease } : {}

    const visibleInAx = async (): Promise<boolean> => (await r.ax!.findAll(window, { text: targetText }, { fresh: true })).length > 0
    const centre = async (): Promise<Point | undefined> => {
      const frame = ctx.frame ?? (await r.helper!.windows()).find(w => w.window === window)?.frame
      return frame ? { x: Math.round(frame.width / 2), y: Math.round(frame.height / 2) } : undefined
    }

    const eventRoute = (step: 'window_event' | 'foreground', backend: EventBackend | undefined): Route => ({
      step,
      skip: () => this.noHelper(window, backend, step) ?? (r.ax ? undefined : { reason: 'checking for the text needs the ax backend' }),
      run: async () => {
        const point = container ? await this.helperTarget(window, container) : await centre().then(p => p ? { point: p } : undefined)
        if (!point) return notFound(container ? describeTarget(container) ?? 'the container' : `window ${window}`)
        let before = (await r.ax!.tree({ window, fresh: true, maxBytes: 8 * 1024 })).text, still = 0
        for (let steps = 0; steps <= maxSteps; steps++) {
          if (await visibleInAx()) return ok({ found: true, steps })
          if (steps === maxSteps) break
          const result = await backend!.scroll(window, point, 0, sign * (intent.step ?? 5), lease)
          if (result.blockedBy) return this.acted(result)
          await this.sleep(settle)
          const after = (await r.ax!.tree({ window, fresh: true, maxBytes: 8 * 1024 })).text
          still = after === before ? still + 1 : 0
          before = after
          // Two steps that changed nothing: the end of the content.
          if (still >= 2) return fail('not_found', `"${targetText}" did not appear; the scroll reached the end after ${steps + 1} steps`, { terminal: true, detail: { steps: steps + 1, reason: 'end_reached' } })
        }
        return fail('not_found', `"${targetText}" did not appear in ${maxSteps} scroll steps`, { terminal: true, detail: { steps: maxSteps, reason: 'max_steps' } })
      },
    })

    const cdpLoop = async (cdp: CdpBackend, wheel: boolean): Promise<Outcome> => {
      const px = sign * (intent.step ?? 4) * 100
      let still = 0
      for (let steps = 0; steps <= maxSteps; steps++) {
        const state = await cdp.textState(targetText, container?.selector)
        if (state.visible) return ok({ found: true, steps })
        if (steps === maxSteps || !wheel) break
        await cdp.wheel(state.x, state.y, 0, px)
        await this.sleep(settle)
        const after = await cdp.textState(targetText, container?.selector)
        still = after.scrollTop === state.scrollTop ? still + 1 : 0
        if (still >= 2) {
          // The wheel moves nothing more. Text that is in the page but in another scroller can still be brought in.
          if (after.present && await cdp.locate({ text: targetText }) && (await cdp.textState(targetText)).visible) return ok({ found: true, steps: steps + 1, via: 'scrollIntoView' })
          return fail('not_found', `"${targetText}" did not appear; the page stopped scrolling after ${steps + 1} steps`, { terminal: true, detail: { steps: steps + 1, reason: 'end_reached' } })
        }
      }
      return fail('not_found', `"${targetText}" is not visible${wheel ? ` after ${maxSteps} scroll steps` : ''}`, { terminal: wheel, detail: { reason: wheel ? 'max_steps' : 'not_visible' } })
    }

    return {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax'),
        // The element is already in the tree: ask its scroll area to show it. Otherwise the next route scrolls step by step.
        run: async () => {
          const node = await r.ax!.find(window, { text: targetText })
          if (!node) return notFound(`"${targetText}" in the accessibility tree`)
          return this.acted(await r.ax!.scrollTo(window, node.ref, ctx.lease), { found: true, steps: 0, ref: node.ref })
        },
      },
      cdp: { step: 'cdp', skip: () => this.noCdp(window), run: () => cdpLoop(r.cdpFor(window)!, true) },
      window_event: eventRoute('window_event', r.windowEvent),
      foreground: eventRoute('foreground', r.foreground),
      vla: {
        step: 'vla',
        skip: async () => await this.vlaSkip() ?? (r.cdpFor(window) || (this.helperWindow(window) && r.ax) ? undefined : { reason: `nothing can show window ${window} to a pointer model and check the result` }),
        run: async () => {
          const cdp = r.cdpFor(window)
          const run = await this.vlaRun(await this.surfaceFor(intent, cdp ? 'cdp' : 'event', ctx), [intent.hint ?? `Scroll ${intent.direction ?? 'down'} until "${targetText}" is visible`], intent, 'status')
          if (run.results.some(r => r.partialDelivery)) return this.vlaOutcome(run)
          const seen = cdp ? (await cdpLoop(cdp, false)).ok : await visibleInAx()
          return seen ? ok({ found: true, vla: run.results }) : fail('not_found', `the pointer model stopped (${run.results.at(-1)?.outcome ?? 'no result'}) and "${targetText}" is not visible`, { detail: { vla: run.results } })
        },
      },
    }
  }
}
