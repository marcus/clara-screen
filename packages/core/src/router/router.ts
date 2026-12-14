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
const named = (t: TargetSpec): boolean => Boolean(t.ref || t.exactName || t.name || t.text || t.role)
const ok = (detail?: Record<string, unknown>): Outcome => ({ ok: true, ...(detail ? { detail } : {}) })
const fail = (code: RouteErrorCode, message: string, extra: { terminal?: boolean; detail?: Record<string, unknown> } = {}): Outcome => ({ ok: false, code, message, ...extra })
const notFound = (what: string): Outcome => fail('not_found', `${what} was not found`)
/** What an exact name may stand beside. A second aim would be read by some routes and not by others. */
const EXACT_NAME_ALONE = 'exactName goes with role and nothing else. It is the whole label of one element in the accessibility tree'

/**
 * A name that is not one element: several elements fit it, or no element has an exact name. Thrown where a route
 * resolves its target, and it ends the intent there. The routes after it would read the same tree and take the
 * first of several, or ask a page or a pointer model to pick one.
 */
class Unresolved extends Error {
  readonly outcome: Outcome
  constructor(message: string, detail: Record<string, unknown>) {
    super(message)
    this.outcome = fail('not_found', message, { terminal: true, detail })
  }
}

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

/** `verify` is the caller's check after an act. `found.offscreen`: the act's target was found out of view and stayed there, so the check looks there too. */
export type CheckedRoute = RouteContext & { guarded?: boolean; verify?: (found?: { offscreen?: boolean }) => Promise<Verification>; systemChrome?: boolean }

/** A target as a ref. `found` is there when it was not in view: it was found past the visible part of the window, and this says whether it was brought into view before the act. */
interface AxHit { ref: string; found?: { offscreen: true; scrolledIntoView: boolean } }

/** A retryable transport error may follow a successful socket write. Only a definite miss or an explicit
 * pre-delivery refusal makes another route safe while checking a mutation. */
function possiblyDelivered(outcome: Outcome): boolean {
  // A name that fits several elements, or none, was never sent anywhere.
  if (!outcome.ok && outcome.code === 'not_found' && typeof outcome.detail?.matches === 'number') return false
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
        // Only a known pre-delivery miss can try another backend with a postcondition. A timed-out
        // model, a dropped response or a negative effect probe may all have delivered input.
        if (ctx.verify && attempted && possiblyDelivered(outcome)) {
          // A target found out of view that stayed there is checked there: a read of what is in view cannot see it.
          const stayed = outcome.detail?.offscreen === true && outcome.detail.scrolledIntoView === false
          verification = await ctx.verify(stayed ? { offscreen: true } : undefined)
          if (!outcome.ok) outcome = { ...outcome, terminal: true, retryable: false }
        }
      } finally {
        try { await after?.(outcome) } catch { /* a cleanup must not hide the outcome */ }
      }
      if (outcome.ok) {
        attempts.push({ backend: step, ok: true, ms: this.now() - t0 })
        if (verification && verification.outcome !== 'verified') {
          // A postcondition that is not met is a failure like any other: it names what a person must clear.
          try { blocker = await this.registry.detectBlocker(intent.window) } catch { /* nothing to add */ }
          return finish({ ok: false, backendUsed: step, detail: outcome.detail, ...(blocker ? { blocker } : {}),
            error: { code: 'no_effect', retryable: false, message: `Postcondition ${verification.outcome}. Inspect the result before sending more input.` } })
        }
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
    const empty = (t: TargetInput | undefined) => { const s = t === undefined ? {} : spec(t); return !(s.ref || s.exactName || s.name || s.text || s.role || s.selector || s.point || s.description) }
    const filled = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''
    for (const key of ['target', 'from', 'to', 'container'] as const) {
      const aim = (intent as { [K in typeof key]?: TargetInput })[key]
      const s: Record<string, unknown> = aim === undefined ? {} : { ...spec(aim) }
      if (s.exactName === undefined) continue
      if (!filled(s.exactName) || (s.role !== undefined && !filled(s.role)) || Object.keys(s).some(k => k !== 'exactName' && k !== 'role' && s[k] !== undefined)) return `${key}: ${EXACT_NAME_ALONE}`
    }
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
      ...(result.chromeOpened ? { chromeOpened: result.chromeOpened } : {}),
      ...(result.chromeClosed ? { chromeClosed: result.chromeClosed } : {}),
      ...extra,
    })
  }

  /**
   * The one element a target stands for in the accessibility tree. A ref is taken as given. An exact name is the
   * whole label of one element in a fresh read, as on a named act. Words or a role are an element when the best
   * match has no other like it (AxBackend.only), looking among the roles in `prefer` first. Nothing back means
   * that nothing matched, which the next route may still find its own way. A name that fits several elements, or
   * an exact name that is not one element, ends the intent with their lines (Unresolved).
   *
   * A named target is looked for once past the visible part of the window unless its match in view is exact
   * (AxBackend.named, AxBackend.only), by the same rule: one element there is the target, several alike are the
   * candidates. One found there is brought into view before the act where it can scroll itself there. Under a
   * target policy it is not: every helper act is approved on its own there, so none is slipped in ahead of the one
   * asked for, and the act goes to the element where it is.
   */
  private async axRef(window: number, t: TargetSpec, ctx: CheckedRoute, options: { menubar?: boolean; prefer?: readonly string[] } = {}): Promise<AxHit | undefined> {
    if (t.ref) return { ref: t.ref }
    const ax = this.registry.ax
    if (!ax || !(t.exactName || words(t) || t.role)) return undefined
    const found = t.exactName
      ? await ax.named(window, t.exactName, t.role, { offscreen: true })
      : await ax.only(window, { ...(t.role ? { role: t.role } : {}), ...(words(t) ? { name: words(t)! } : {}) }, { ...options, offscreen: true })
    if (found && !('ref' in found)) throw new Unresolved(found.message, found.detail)
    if (!found) return undefined
    if (!found.offscreen) return { ref: found.ref }
    return { ref: found.ref, found: { offscreen: true, scrolledIntoView: ctx.guarded ? false : await ax.reveal(window, found.ref, ctx.lease) } }
  }

  /** What a helper event can aim at: a point as given, a ref, or a ref found by name. */
  private async helperTarget(window: number, t: TargetSpec, ctx: CheckedRoute): Promise<{ target: ActTarget; found?: AxHit['found'] } | undefined> {
    if (t.point) return { target: { point: t.point } }
    const hit = await this.axRef(window, t, ctx)
    return hit ? { target: { ref: hit.ref }, ...(hit.found ? { found: hit.found } : {}) } : undefined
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

  private routes(intent: Intent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const routes = this.verbRoutes(intent, ctx)
    // A name that is not one element is the answer of the route that found it out, and of the intent.
    for (const route of Object.values(routes)) {
      const run = route.run
      route.run = async () => {
        try { return await run() } catch (thrown) {
          if (thrown instanceof Unresolved) return thrown.outcome
          throw thrown
        }
      }
    }
    return routes
  }

  private verbRoutes(intent: Intent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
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
        const aim = await this.helperTarget(window, t, ctx)
        if (!aim) return notFound(describeTarget(t) ?? 'the target')
        return clicked(await backend!.click(window, aim.target, { ...(ctx.lease ? { lease: ctx.lease } : {}), ...(intent.button ? { button: intent.button } : {}), ...(intent.count ? { count: intent.count } : {}) }), aim.found)
      },
    })
    return {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax')
          ?? (named(t) ? undefined : { reason: 'ax needs a ref, a role or a name', code: 'bad_request' as const })
          ?? ((intent.count ?? 1) > 1 ? { reason: 'a multiple click has no accessibility form', code: 'bad_request' as const } : undefined),
        run: async () => {
          const hit = await this.axRef(window, t, ctx)
          if (!hit) return notFound(describeTarget(t) ?? 'the element')
          const { ref, found } = hit
          return clicked(intent.button === 'right' ? await r.ax!.action(window, ref, 'menu', ctx.lease) : await r.ax!.press(window, ref, ctx.lease), { ref, ...found })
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

  private dragRoutes(intent: DragIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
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
          const p = await this.helperTarget(window, from, ctx), q = await this.helperTarget(window, to, ctx)
          if (!p || !q) return notFound(!p ? a ?? 'the start' : b ?? 'the end')
          return this.acted(await r.foreground!.drag(window, p.target, q.target, ctx.lease ? { lease: ctx.lease } : {}), { ...p.found, ...q.found })
        },
      },
    }
  }

  // set_field: ax set value, else focus and insert text in the page, else type

  private setFieldRoutes(intent: SetFieldIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window, text } = intent, t = spec(intent.target), r = this.registry
    const typeRoute = (step: 'window_event' | 'foreground', backend: EventBackend | undefined): Route => ({
      step,
      skip: () => this.noHelper(window, backend, step) ?? (t.point || named(t) ? undefined : { reason: `${step} needs a point, a ref or a name`, code: 'bad_request' }),
      run: async () => {
        const hit = t.point ? undefined : await this.axRef(window, t, ctx, { prefer: FIELD_ROLES })
        const target = t.point ? { point: t.point } : hit ? { ref: hit.ref } : undefined
        if (!target) return notFound(describeTarget(t) ?? 'the field')
        // A point has no element to clear, so the field is clicked first and what is typed lands at the caret.
        if ('point' in target) {
          const click = await backend!.click(window, target, ctx.lease ? { lease: ctx.lease } : {})
          if (click.blockedBy) return this.acted(click)
          // A caret already at this point can leave the pixels unchanged. The helper still checks keyboard focus.
        }
        return this.acted(await backend!.type(window, text, { target, ...(intent.submit ? { confirm: true } : {}), ...(ctx.lease ? { lease: ctx.lease } : {}) }), hit?.found)
      },
    })
    return {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax') ?? (named(t) ? undefined : { reason: 'ax needs a ref, a role or a name', code: 'bad_request' }),
        run: async () => {
          const hit = await this.axRef(window, t, ctx, { prefer: FIELD_ROLES })
          if (!hit) return notFound(describeTarget(t) ?? 'the field')
          const { ref, found } = hit
          return this.acted(await r.ax!.setValue(window, ref, text, { ...(ctx.lease ? { lease: ctx.lease } : {}), ...(intent.submit ? { confirm: true } : {}) }), { ref, ...found })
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

  private scrollRoutes(intent: ScrollUntilIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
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
        const point = container ? (await this.helperTarget(window, container, ctx))?.target : await centre().then(p => p ? { point: p } : undefined)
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
        // The element is in the tree, in view or past it: ask its scroll area to show it. Otherwise, or when it then
        // is still outside the window, the next route scrolls step by step.
        run: async () => {
          const node = await r.ax!.find(window, { text: targetText }, { offscreen: true })
          if (!node) return notFound(`"${targetText}" in the accessibility tree`)
          const scrolled = await r.ax!.scrollTo(window, node.ref, ctx.lease)
          if (node.offscreen && scrolled.raw.visible !== true && !scrolled.blockedBy) return notFound(`"${targetText}" in view after scrolling to it`)
          return this.acted(scrolled, { found: true, steps: 0, ref: node.ref, ...(node.offscreen ? { offscreen: true } : {}) })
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
