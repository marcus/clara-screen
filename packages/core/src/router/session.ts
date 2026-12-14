/**
 * One desktop, many callers. DesktopSession binds the capability registry to policy, leases, shots and the audit
 * trail, and is the only thing a host needs to hold. Every observe and act call is authorized by the PolicyEngine
 * first. Input holds a per-window lease, so two callers on two windows never wait for each other, and two callers
 * on one window take turns; only the real pointer (the foreground lease) is shared by everyone.
 *
 * Porcelain is `intent()`, `open()` and `quit()`. Plumbing is `windows`, `look`, `ax`, `act`, `vla`, `cdp` and `health`.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normaliseRole, parseAxText } from '../capabilities/ax-backend.ts'
import { CdpVlaSurface } from '../capabilities/cdp-backend.ts'
import type { AxTreeOptions } from '../capabilities/helper-port.ts'
import { HelperVlaSurface, windowFromHelper } from '../capabilities/helper-port.ts'
import { CapabilityRegistry, type HealthReport } from '../capabilities/registry.ts'
import type { ActMethod, ActRequest, ActResult, ActTarget, BlockerInfo, SurfaceTarget, VlaSurface } from '../capabilities/types.ts'
import type { VlaEndRule, VlaRunResult } from '../capabilities/vla-backend.ts'
import { Leases } from '../leases.ts'
import type { Lease, LeaseKey } from '../leases.ts'
import { PolicyEngine, refusalFor } from '../policy/index.ts'
import { guardedHelper, pinAction } from './target-facts.ts'
import type { ActionClass, PolicyConfig, TargetFacts } from '../policy/index.ts'
import { Shots, windowPoint } from '../shots.ts'
import type { Shot } from '../shots.ts'
import { ScreenRefusal } from '../types.ts'
import type { ApprovalHandler, AuditSink, Caller, Frame, Point, ShotPoint, WindowInfo } from '../types.ts'
import { CDP_ROI_ERROR, IntentRouter, clickEvidence, describeIntent, unchangedHeader } from './router.ts'
import type { CheckedRoute } from './router.ts'
import { replyLost } from './router.ts'
import type { Intent, IntentResult, RouteStep, TargetInput, TargetSpec, VlaControls } from './types.ts'

export interface SessionOptions {
  registry: CapabilityRegistry
  /** A ready engine, or a config to build one from. Default: the built-in `concurrent` profile. */
  policy?: PolicyEngine | PolicyConfig
  approvals?: ApprovalHandler
  audit?: AuditSink
  leases?: Leases
  shots?: Shots
  router?: IntentRouter
  /** Whether a person is using the desktop right now. Default: the helper's input events; never on a surface with no person. */
  userActive?(): boolean | undefined
  /** How long after the last input the person counts as idle. */
  userIdleMs?: number
  /** How long a call waits for a window another caller holds. */
  leaseTimeoutMs?: number
  /** Whether macOS's own windows (menu bar extras, the Dock, Control Center) are listed and driven. Default: the policy's preference, which is on. */
  systemChrome?: boolean
  /** Whether the helper asks the person before it hands the foreground over. Unset leaves it to the helper. */
  promptForeground?: boolean
  /**
   * Apps where every act is `act.sensitive`. Default: `SENSITIVE_BUNDLES`, the system's own password and
   * authentication prompts. Starting an app is never sensitive on this account: `open` is a background or a
   * foreground act, and an app a person wants asked about first is `prompt` in the policy's `bundles`.
   */
  sensitiveBundles?: readonly string[]
  /**
   * A JSON file shots are also kept in, so a shot one process took resolves in the next (a `look`, then an `act`
   * on `shot:<id>:x,y`). Unset: memory only. Ignored when `shots` is given.
   */
  shotsPath?: string
  /**
   * How long `open` watches a just-started app's first window before it answers, so a splash screen that is about
   * to close is not handed back as the app's window. Default 350; 0 answers with the first window listed.
   */
  openSettleMs?: number
  /** Where page screenshots go. Helper shots go where the helper puts them. */
  shotDir?: string
  /** How `open` and `quit` find, start and stop apps. Default: Launch Services on this Mac (`osascript`, `/usr/bin/open`). */
  launcher?: AppLauncher
  now?(): number
}

export interface Expectation {
  ax?: { exactName?: string; role?: string; value?: string | number | boolean; valueChanged?: boolean; selected?: boolean; focused?: boolean; exists?: boolean }
  window?: { opened?: boolean; closed?: boolean; titleContains?: string; titleChanged?: boolean }
  waitMs?: number
}
type Verdict = 'verified' | 'failed' | 'inconclusive'
export interface Verification {
  outcome: Verdict
  reads: number
  waitedMs: number
  checks: Record<string, Verdict>
  matches?: number
  ref?: string
  opened?: number[]
  reason?: string
}

type AxObservation = { matches: number; ref?: string; generation?: number; value?: string; selected?: boolean; focused?: boolean }
type OwnerSnapshot = { owner: WindowInfo; windows: WindowInfo[] }
const sameOwner = (a: WindowInfo, b: WindowInfo) => a.pid === b.pid && a.bundle === b.bundle && !!a.systemChrome === !!b.systemChrome && a.panelFor === b.panelFor
const openedSince = (before: OwnerSnapshot, after: WindowInfo[]) => {
  const { owner, windows } = before
  const known = new Set(windows.map(w => w.window))
  return after.filter(w => !known.has(w.window) && !w.minimized && w.onScreen !== false && (
    (owner.bundle && owner.bundle === w.bundle && owner.pid === w.pid && owner.panelFor === w.panelFor && (owner.pid !== undefined || owner.app === w.app))
    || (w.bundle?.toLowerCase() === PANEL_SERVICE_BUNDLE && owner.app && w.panelFor === owner.app)
  ))
}

export function waitBudget(value: unknown = 1000): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 30_000) throw new ScreenRefusal('bad_request', 'waitMs must be an integer from 0 to 30000')
  return value
}

export function validateExpectation(value: unknown): asserts value is Expectation {
  const invalid = (message: string): never => { throw new ScreenRefusal('bad_request', 'expect ' + message) }
  if (!isObject(value) || Object.keys(value).some(k => !['ax', 'window', 'waitMs'].includes(k))
      || (value.ax === undefined && value.window === undefined)) return invalid('needs ax or window and optional waitMs')
  waitBudget(value.waitMs)
  for (const [section, keys] of [['ax', ['exactName', 'role', 'value', 'valueChanged', 'selected', 'focused', 'exists']],
    ['window', ['opened', 'closed', 'titleContains', 'titleChanged']]] as const) {
    const obj = value[section]
    if (obj === undefined) continue
    if (!isObject(obj) || !Object.keys(obj).length) return invalid(section + ' must be a nonempty object')
    for (const [key, field] of Object.entries(obj)) {
      if (!(keys as readonly string[]).includes(key)) invalid('does not support ' + section + '.' + key)
      if (['exactName', 'role', 'titleContains'].includes(key)) {
        if (typeof field !== 'string' || !field.trim()) invalid(key + ' must be a nonempty string')
      } else if (key === 'value') {
        if (typeof field !== 'string' && typeof field !== 'boolean' && !Number.isFinite(field)) invalid('value must be text, a number or a boolean')
      } else if (typeof field !== 'boolean') invalid(key + ' must be a boolean')
    }
    if (obj.exists === false && Object.keys(obj).some(k => !['exactName', 'role', 'exists'].includes(k))) invalid('cannot test the state of an absent element')
  }
}

function compare<T>(actual: T | undefined, wanted: T): Verdict {
  return actual === undefined ? 'inconclusive' : actual === wanted ? 'verified' : 'failed'
}
function changed<T>(before: T | undefined, after: T | undefined): boolean | undefined {
  return before === undefined || after === undefined ? undefined : before !== after
}

/** The budget limits starting new reads. An in-flight helper operation has its own deadline. */
async function poll<T>(ms: number, read: () => Promise<T>, done: (result: T) => boolean) {
  const start = performance.now()
  let reads = 0
  let result: T
  do {
    result = await read()
    reads++
    const left = ms - (performance.now() - start)
    if (done(result) || left <= 0) break
    await sleep(Math.min(100, Math.max(5, left / 2)))
  } while (performance.now() - start < ms)
  return { result, reads, waitedMs: Math.round(performance.now() - start) }
}

export type PointInput = ActTarget | ShotPoint
export type ClipboardRequest =
  | { action: 'read'; includeTypes?: boolean }
  | { action: 'write'; text: string }
  | { action: 'copy'; window: number; includeTypes?: boolean }

export interface ClipboardResult {
  restoration: 'notRequested' | 'restored'
  text?: string
  types?: string[]
  clipboardChanged?: boolean
}

export interface SessionActRequest extends Omit<ActRequest, 'lease' | 'target' | 'to' | 'path' | 'method'> {
  /** A named target must resolve to one live AX ref in a fresh, complete read. */
  target?: PointInput | { exactName: string; role?: string }
  to?: PointInput
  path?: PointInput[]
  /** `cdp` sends the act to the page attached to the window. */
  method?: ActMethod | 'cdp'
  /** Marks the act as one that needs the strictest class, whatever the app. */
  sensitive?: boolean
  targetDescription?: string
  expect?: Expectation
}
export interface SessionActResult extends ActResult {
  /** Advice, not a refusal: the act was sent as asked. Set when a bare point may have been read off a picture whose pixels are not window points. */
  hint?: string
  matchedMenu?: string
  incidentalChange?: true
  verification?: Verification
  ok?: boolean
  error?: ReturnType<ScreenRefusal['toJSON']>
}
export interface LookOptions {
  window: number; out?: string; quality?: number; annotate?: boolean
  /** The image's longest side in pixels. The helper has a ceiling of its own; the result says when it applied. */
  edge?: number
  /** Only this part of the window, in window points from its top left. */
  crop?: Frame
}
export interface LookResult {
  shot: string; path: string; size: { width: number; height: number }; scale: number; window: number; generation?: number; ax?: string
  /** Other windows fully cover this image's region. Pixels may be stale even when AX is live. */
  occluded?: boolean
  occludedBy?: number[]
  /** Set when an edge was asked for: what came back, and whether it is smaller than asked (the helper's ceiling, or a window with fewer pixels). */
  edge?: { requested: number; longest: number; clamped: boolean; max?: number }
  /** Set when a crop was asked for. `applied: false` means the image is the whole window; shot pixels map correctly either way. */
  crop?: { requested: Frame; applied: boolean; rect?: Frame }
}
export interface WindowFrameRequest extends Partial<Frame> {
  window: number
  display?: 'main' | 'secondary' | number
}
export interface WindowFrameResult {
  window: number; ok: boolean; before: Frame; after: Frame; requested: Frame
  moved: boolean; resized: boolean; effect: 'changed' | 'no_effect'
}
export interface AxOptions extends AxTreeOptions {
  /** Poll fresh reads for a match. The budget limits starting another read, never interrupts an in-flight one. */
  waitMs?: number
}
export interface AxResult {
  /** Read this same-process window for the actual sheet controls. */
  sheetInParentWindow?: number
  window: number; text: string; refs: number; truncated: boolean; generation?: number; uniqueRef?: string
  cached?: boolean; timedOut?: boolean; reads?: number; waitedMs?: number
}
export interface VlaRequest extends VlaControls { window: number; instruction?: string; instructions?: string[]; endRule?: VlaEndRule; timeoutMs?: number; foreground?: boolean; warmup?: boolean }
export interface OpenRequest {
  /** The app's name as Launch Services knows it (`Numbers`), or a path to its bundle. */
  app: string
  /** Bring it forward. Default: it opens behind whatever is in front. */
  activate?: boolean
  /** How long to wait for a window of it to be listed. */
  timeoutMs?: number
}
export interface OpenResult {
  app: string; bundle: string
  /** Whether activation was asked for. What happened is `front`. */
  activated: boolean
  /** Whether one of the app's windows is the frontmost one now, from the window list. True with `activated: false` means the app or macOS brought it forward by itself. Missing when the list does not say. */
  front?: boolean
  unexpectedActivation?: true
  tookFocus?: boolean
  focusRestored?: boolean
  windows: WindowInfo[]; waitedMs: number; timedOut?: boolean
  /** Set with `timedOut` when the launcher can say: whether the app's process runs. True with no window means it started cold and shows none yet (Numbers wants `activate`). */
  running?: boolean
  /** True when the first window listed (a splash screen) was gone or joined by another after the settle wait; `windows` is what was there after it. */
  settled?: boolean
}
export interface QuitRequest {
  /** The app's name as Launch Services knows it (`TextEdit`), or a path to its bundle. */
  app: string
  /** How long to wait for it to stop and its windows to go. */
  timeoutMs?: number
}
export interface QuitResult {
  app: string; bundle: string
  /** Whether the app is gone. False when it is still there at the deadline, usually behind a sheet asking about unsaved changes. */
  quit: boolean
  /** Whether its process is still running. Missing when the launcher cannot say, and `quit` goes by its windows alone. */
  running?: boolean
  /** The windows it still shows, a save sheet among them: what to act on when `quit` is false. */
  windows: WindowInfo[]; waitedMs: number; timedOut?: boolean
}
export interface AppLauncher {
  /** The bundle id of an app, by name or by the path of its bundle, without starting it. Undefined: no such app. */
  bundleOf(app: string): Promise<string | undefined>
  /** Starts it, or brings it forward when it runs already and `activate` is set. */
  launch(app: string, options: { activate: boolean }): Promise<void>
  /** Asks the app with this bundle id to quit, without waiting for it: it may stop to ask about unsaved changes. */
  quit?(bundle: string): Promise<void>
  /** Whether the app with this bundle id is running. Asking does not start it. */
  isRunning?(bundle: string): Promise<boolean>
}
export interface SessionHealth { surface: SurfaceTarget; backends: HealthReport; blocker?: BlockerInfo; leases: { key: LeaseKey; caller: string; since: number }[]; profile: string }

/**
 * The system's own password and Touch ID prompts. System Settings is not here: it is driven like any app, macOS
 * guards the settings that matter with its own authentication and privacy prompts, and a person who wants to be
 * asked first sets `"com.apple.systempreferences": "prompt"` in the policy's `bundles`.
 */
export const SENSITIVE_BUNDLES: readonly string[] = ['com.apple.SecurityAgent', 'com.apple.LocalAuthentication.UIAgent']
const OPEN_SETTLE_MS = 350
const OPEN_TIMEOUT_MS = 8_000
const QUIT_TIMEOUT_MS = 3_000
const APP_POLL_MS = 150
/** AppKit's out-of-process Open and Save panels: windows of this service, shown under the name of the app that asked. */
const PANEL_SERVICE_BUNDLE = 'com.apple.appkit.xpc.openandsavepanelservice'
const HELPER_LEASE_MS = 60_000
const WINDOW_CACHE_MS = 1_500
const USED_WINDOWS_MAX = 256

/** Interactive elements of a page, one per line, in the shape of an AX read. */
const DOM_OUTLINE = `(() => Array.from(document.querySelectorAll('a,button,input,select,textarea,[role],[contenteditable=true],h1,h2,h3,label')).filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 }).slice(0, 400).map(e => { const r = e.getBoundingClientRect(); const label = (e.getAttribute('aria-label') || e.innerText || e.value || e.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim().slice(0, 80); return (e.getAttribute('role') || e.tagName.toLowerCase()) + ' "' + label.replace(/"/g, "'") + '" ' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) }).join('\\n'))()`

const isShotPoint = (p: PointInput): p is ShotPoint => 'shot' in p
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

const run = (file: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> => new Promise(resolve => {
  // No shell: an app name is one argument, whatever is in it.
  execFile(file, args, { timeout: 15_000 }, (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr).trim() || (error?.message ?? '') }))
})
/** Launch Services on this Mac. Asking for an app's id does not start it. */
export const macLauncher: AppLauncher = {
  async bundleOf(app) {
    const r = await run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'return id of application (item 1 of argv)', '-e', 'end run', app])
    return r.ok && r.stdout.trim() ? r.stdout.trim() : undefined
  },
  async launch(app, options) {
    const r = await run('/usr/bin/open', [...(options.activate ? [] : ['-g']), '-a', app])
    if (!r.ok) throw new ScreenRefusal('unavailable', `could not open ${app}: ${r.stderr}`, { detail: { reason: 'launch_failed' } })
  },
  async quit(bundle) {
    // Not waiting for the app's answer: one that stops to ask about unsaved changes would hold this until it timed out.
    const r = await run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'ignoring application responses', '-e', 'tell application id (item 1 of argv) to quit', '-e', 'end ignoring', '-e', 'end run', bundle])
    if (!r.ok) throw new ScreenRefusal('unavailable', `could not quit ${bundle}: ${r.stderr}`, { detail: { reason: 'quit_failed' } })
  },
  async isRunning(bundle) {
    const r = await run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'return application id (item 1 of argv) is running', '-e', 'end run', bundle])
    return r.stdout.trim() === 'true'
  },
}
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
/** `Numbers` from `Numbers`, `Numbers.app` or `/Applications/Numbers.app`: the name an app's windows are listed under. */
const appNameOf = (app: string): string => app.replace(/\/+$/, '').replace(/^.*\//, '').replace(/\.app$/i, '')
/** An op the helper on the other end does not have: an older helper, which is asked the way it does understand. */
const isUnknownOp = (error: unknown): boolean => error instanceof ScreenRefusal && error.code === 'bad_request' && /unknown op/i.test(error.message)
const isForegroundStep = (step: RouteStep): boolean => step === 'foreground' || step === 'vla+foreground'

function noteVlaHandback(results: VlaRunResult[], restored: boolean | undefined, detail?: Record<string, unknown>): void {
  // Either boolean from lease_clear confirms a take, even if the pointer reply was lost.
  // A held lease or no take leaves the surface's explicit null or earlier evidence intact.
  if (restored === undefined) return
  const focus = { tookFocus: true, focusRestored: restored }
  if (detail) Object.assign(detail, focus)
  const taken = results.filter(result => result.tookFocus)
  if (!taken.length && results.length) taken.push(results.at(-1)!)
  for (const result of taken) Object.assign(result, focus)
}

type LeaveForeground = () => Promise<boolean | undefined>
/** One batch of a caller: the foreground lease it took, and the pictures taken while it runs. */
interface ForegroundHold { depth: number; looks: Set<string>; owned?: Lease }

/** The helper answered the initial focus act but could not focus the target. */
export class InitialFocusRefusal extends ScreenRefusal {
  readonly tookFocus: boolean | null
  constructor(window: number, result: SessionActResult) {
    const rawError = result.raw?.error
    const reason = result.error?.message ?? (isObject(rawError) ? rawError.message : rawError) ?? result.raw?.message
    super(result.error?.code ?? 'no_effect', `Could not focus window ${window} before the first batch step${typeof reason === 'string' ? ': ' + reason : ''}`, {
      detail: { window, ...(result.blockedBy ? { blockedBy: result.blockedBy } : {}) },
    })
    this.tookFocus = result.tookFocus ?? null
  }
}

export class DesktopSession {
  readonly registry: CapabilityRegistry
  readonly policy: PolicyEngine
  readonly leases: Leases
  readonly shots: Shots
  readonly router: IntentRouter
  private audit?: AuditSink
  private options: SessionOptions
  private unsubscribeLeases: () => void
  private clearing = new Map<LeaseKey, { lease: Lease; result: Promise<boolean | undefined> }>()
  private announced = new Map<string, number>()
  private windowCache = new Map<number, { info: WindowInfo; at: number }>()
  private lastUserInput?: number
  /**
   * When the owner last used a window, as far as the helper said: a click, a scroll, a key, or the pointer over it
   * while an agent holds the foreground. A picture from before then is stale. The helper reports this only for a
   * window some agent holds, and only while this session is connected.
   */
  private usedAt = new Map<number, number>()
  private watchingSince?: number
  private unsubscribe?: () => void
  private sensitive: Set<string>
  /** Callers inside `withForegroundHold`: how deep, the pictures taken meanwhile, and whether the hold took the foreground lease and so gives it back. */
  private foregroundHolds = new Map<string, ForegroundHold>()
  /** Caller and window pairs that were told a bare point may be a pixel of a picture. Said once each. */
  private hintedFor = new Set<string>()

  constructor(options: SessionOptions) {
    this.options = options
    this.registry = options.registry
    if (options.audit) this.audit = options.audit
    this.policy = options.policy instanceof PolicyEngine
      ? options.policy
      : new PolicyEngine(options.policy ?? {}, { ...(options.approvals ? { approvals: options.approvals } : {}), ...(options.audit ? { audit: options.audit } : {}), ...(options.now ? { now: options.now } : {}) })
    this.leases = options.leases ?? new Leases({
      ...(options.now ? { now: options.now } : {}),
      // Unique across processes: the helper keys its own table on these.
      id: () => `cs_${randomUUID().slice(0, 12)}`,
    })
    this.unsubscribeLeases = this.leases.onEnd(lease => this.forgetHelperLease(lease))
    this.shots = options.shots ?? new Shots({ ...(options.shotsPath ? { path: options.shotsPath } : {}), ...(options.now ? { now: options.now } : {}) })
    this.router = options.router ?? new IntentRouter(this.registry, options.now ? { now: options.now } : {})
    this.sensitive = new Set((options.sensitiveBundles ?? SENSITIVE_BUNDLES).map(b => b.toLowerCase()))
    const helper = this.registry.helper
    if (helper) {
      helper.hiddenBundles = this.policy.hiddenBundles()
      // A preference that is on by default: only an explicit `false`, here or in the policy file, switches it off.
      if (options.systemChrome !== undefined) helper.systemChrome = options.systemChrome
      else if (!this.policy.systemChrome) helper.systemChrome = false
      this.unsubscribe = helper.port.onEvent(event => {
        if (event.event === 'user_input') {
          this.lastUserInput = this.now()
          if (typeof event.window === 'number') {
            this.usedAt.delete(event.window)
            this.usedAt.set(event.window, this.lastUserInput)
            if (this.usedAt.size > USED_WINDOWS_MAX) this.usedAt.delete(this.usedAt.keys().next().value!)
          }
        }
        if (event.event === 'window_changed' && typeof event.window === 'number') this.windowCache.delete(event.window)
      })
    }
  }

  private now(): number { return this.options.now?.() ?? Date.now() }
  private get idleMs(): number { return this.options.userIdleMs ?? 3_000 }

  /** Stops listening to the helper and gives back every lease. */
  async close(): Promise<void> {
    this.unsubscribe?.()
    this.leases.endAll('released')
    this.unsubscribeLeases()
    await Promise.all(Array.from(this.clearing.values(), clear => clear.result))
  }

  /** True while a person is working, false once they have been idle for `userIdleMs`, undefined when it is not yet known. */
  userActive(): boolean | undefined {
    if (this.options.userActive) return this.options.userActive()
    if (!this.registry.sharedWithUser) return false
    const helper = this.registry.helper
    if (!helper) return undefined
    const now = this.now()
    if (helper.port.state().connected) this.watchingSince ??= now
    if (this.lastUserInput !== undefined && now - this.lastUserInput < this.idleMs) return true
    return this.watchingSince !== undefined && now - this.watchingSince >= this.idleMs ? false : undefined
  }

  private record(event: string, caller: Caller, fields: { actionClass?: ActionClass; bundle?: string; effect?: string; reason?: string; detail?: Record<string, unknown> }): void {
    if (!this.audit) return
    try {
      const done = this.audit.record({ at: this.now(), event, caller, ...fields })
      if (done instanceof Promise) done.catch(() => {})
    } catch { /* the audit trail never breaks a call */ }
  }

  /** Policy says yes, or this throws the refusal. */
  private async authorize(caller: Caller, actionClass: ActionClass, info?: WindowInfo, targetDescription?: string, facts?: TargetFacts, beforeAsking?: () => void): Promise<void> {
    // When the live helper owns foreground handoff prompting, let `lease_set` decide (auto-pass if idle, show the
    // non-activating pill if the user is active) rather than pre-blocking or sleeping idleMs before asking.
    const foregroundHandoff = actionClass === 'act.foreground' && Boolean(this.registry.helper) && this.options.promptForeground !== false && !this.options.userActive
    if (actionClass === 'act.foreground' && !foregroundHandoff && this.userActive() === undefined && this.watchingSince !== undefined && !this.options.userActive) {
      // Just connected: watch for input for the idle window instead of guessing either way.
      await new Promise(r => setTimeout(r, Math.max(0, this.idleMs - (this.now() - this.watchingSince!))))
    }
    const userActive = this.userActive()
    const request = {
      caller, actionClass,
      ...(info?.bundle ? { bundle: info.bundle } : {}),
      ...(info?.systemChrome ? { systemChrome: true } : {}),
      ...(foregroundHandoff ? { foregroundHandoff: true } : {}),
      ...(userActive !== undefined ? { userActive } : {}),
      ...(facts ? { facts } : targetDescription ? { targetDescription } : {}),
    }
    // A rule that denies answers first. What needs no person to refuse is refused before a person is asked.
    if (beforeAsking && this.policy.evaluate(request).effect === 'prompt') beforeAsking()
    const decision = await this.policy.authorize(request)
    if (decision.effect !== 'allow') throw refusalFor(decision)
  }

  private actClass(info: WindowInfo, foreground: boolean, sensitive = false): ActionClass {
    if (sensitive || (info.bundle && this.sensitive.has(info.bundle.toLowerCase()))) return 'act.sensitive'
    return foreground ? 'act.foreground' : 'act.background'
  }

  /** Reject hard rules before any AX lookup. Prompts wait for the actual resolved target. */
  private preflight(caller: Caller, info: WindowInfo, foreground: boolean, sensitive = false) {
    const classes = new Set<ActionClass>([foreground ? 'act.foreground' : 'act.background', this.actClass(info, foreground, sensitive)])
    for (const actionClass of classes) {
      const decision = this.policy.evaluate({ caller, actionClass, bundle: info.bundle, systemChrome: info.systemChrome, userActive: false })
      if (decision.effect === 'deny') throw refusalFor(decision)
    }
  }

  private async authorizeTarget(caller: Caller, info: WindowInfo, facts: TargetFacts, foreground: boolean, sensitive = false) {
    const actionClass = this.actClass(info, foreground, sensitive || facts.secure || facts.destination?.secure)
    if (actionClass === 'act.sensitive') {
      await this.authorize(caller, foreground ? 'act.foreground' : 'act.background', info, undefined, facts)
    }
    await this.authorize(caller, actionClass, info, undefined, facts)
  }

  private unsupportedTarget(): never {
    throw new ScreenRefusal('policy_denied', 'Target policy requires a native action with live facts')
  }

  // Windows

  private async listWindows(options?: { app?: string; ownerBundle?: string; onScreenOnly?: boolean; agent?: Caller }): Promise<WindowInfo[]> {
    const helper = this.registry.helper
    const pages = await this.registry.virtualWindows()
    let real: WindowInfo[] = []
    if (helper) {
      // A host with pages still lists them when the helper is away.
      try { real = await helper.windows(options) } catch (error) { if (!pages.length) throw error }
    }
    const all = [...real, ...pages]
    const at = this.now()
    this.windowCache.clear()
    for (const info of all) this.windowCache.set(info.window, { info, at })
    return all
  }

  private async windowInfo(window: number): Promise<WindowInfo> {
    if (!Number.isInteger(window)) throw new ScreenRefusal('bad_request', 'window must be a window number')
    const cached = this.windowCache.get(window)
    if (cached && this.now() - cached.at < WINDOW_CACHE_MS) return cached.info
    const one = await this.helperWindow(window)
    if (one) return one
    const info = (await this.listWindows()).find(w => w.window === window)
    if (!info) throw new ScreenRefusal('no_window', `there is no window ${window}`)
    return info
  }

  /**
   * The window read again, whatever was read before: after a wait for a person it may have another size, and what
   * is aimed by a picture is judged against the window as it is when the input goes out.
   */
  private windowAgain(window: number): Promise<WindowInfo> {
    this.windowCache.delete(window)
    return this.windowInfo(window)
  }

  /**
   * One window from the helper, without listing them all: a command that names its window starts with nothing
   * cached, and the whole list costs seconds. Undefined when this is not the helper's to answer (a page's window,
   * no helper) or the helper does not have the op, and the list is read instead. A refusal that is about the window
   * or the desktop (`no_window`, `hidden_app`, `locked`) is the answer, and is thrown as it is.
   */
  private async helperWindow(window: number): Promise<WindowInfo | undefined> {
    const helper = this.registry.helper
    if (!helper || window < 0) return undefined
    let reply
    try { reply = await helper.request('window_info', { window }) } catch (error) { if (isUnknownOp(error)) return undefined; throw error }
    if (!isObject(reply.window)) return undefined
    const info = windowFromHelper(reply.window)
    this.windowCache.set(info.window, { info, at: this.now() })
    return info
  }

  /**
   * The windows an app shows: its own that are not minimized, and the Open and Save panels macOS runs for it in
   * another process. Those are listed under the panel service's bundle id and name; the helper says whose each one
   * is (`panelFor`). A listing without it falls back to the window's app name.
   */
  private async appWindows(bundle: string, app: string): Promise<WindowInfo[]> {
    const key = bundle.toLowerCase(), name = appNameOf(app).toLowerCase()
    return (await this.listWindows({ ownerBundle: bundle })).filter(w => {
      if (w.minimized) return false
      const owner = w.bundle?.toLowerCase()
      return owner === key || (owner === PANEL_SERVICE_BUNDLE && (w.panelFor ?? w.app)?.toLowerCase() === name)
    })
  }

  /** Whether macOS's own windows are listed and driven: the helper's setting when there is one, else the option or the policy. */
  get systemChrome(): boolean { return this.registry.helper?.systemChrome ?? this.options.systemChrome ?? this.policy.systemChrome }

  /** Every window the caller may know about. Apps policy hides are left out, and macOS's own windows when `systemChrome` is off. */
  async windows(caller: Caller, options: { app?: string; onScreenOnly?: boolean } = {}): Promise<WindowInfo[]> {
    await this.authorize(caller, 'observe.metadata')
    const chrome = this.systemChrome
    // Case- and accent-insensitive like the helper's filter, so this second pass never drops a window it kept.
    const fold = (v: string): string => v.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    const app = options.app?.trim() ? fold(options.app.trim()) : undefined
    // Filtered here as well as by the helper, so an older helper that ignores `app` answers the same.
    const named = (w: WindowInfo): boolean => !app || [w.app, w.bundle, w.panelFor].some(v => v !== undefined && fold(v).includes(app))
    const windows = await this.listWindows({ ...(app ? { app: options.app!.trim() } : {}), ...(options.onScreenOnly ? { onScreenOnly: true } : {}), agent: caller })
    return windows.filter(w => this.policy.access(w.bundle) !== 'hidden' && (chrome || w.systemChrome !== true) && named(w)
      && (!options.onScreenOnly || (w.onScreen !== false && !w.minimized)))
  }

  async clipboard(caller: Caller, request: ClipboardRequest): Promise<ClipboardResult> {
    const invalid = () => new ScreenRefusal('bad_request', 'Clipboard needs read, write with text, or copy with a native window. Only read and copy accept includeTypes.')
    if (!isObject(request)) throw invalid()
    const { action } = request
    const allowed = action === 'write' ? ['action', 'text'] : action === 'copy' ? ['action', 'window', 'includeTypes'] : ['action', 'includeTypes']
    if (Object.keys(request).some(key => !allowed.includes(key))) throw invalid()
    const fields: Record<string, unknown> = { action }
    let window: number | undefined
    if (action === 'write') {
      if (typeof request.text !== 'string') throw invalid()
      fields.text = request.text
    } else if (action === 'read' || action === 'copy') {
      if (request.includeTypes !== undefined && typeof request.includeTypes !== 'boolean') throw invalid()
      if (request.includeTypes) fields.include_types = true
      if (action === 'copy') {
        window = request.window
        if (!Number.isInteger(window) || window < 1 || window > 0xffffffff) throw invalid()
      }
    } else throw invalid()

    const description = window ? 'Copy selection from window ' + window : action + ' clipboard'
    await this.authorize(caller, 'clipboard', undefined, description)
    if (window) {
      const info = await this.windowInfo(window)
      if (info.systemChrome) throw invalid()
      if (this.policy.requiresFacts) {
        this.preflight(caller, info, false)
        await this.authorize(caller, 'observe.ax', info)
        const shortcut: ActRequest = { window, act: 'keys', keys: ['cmd+c'] }
        Object.assign(fields, await pinAction(this.requireHelper(), info, shortcut,
          facts => this.authorizeTarget(caller, info, facts, false)))
      } else await this.authorize(caller, this.actClass(info, false), info, description)
      fields.window = window
      fields.lease = (await this.lease(caller, window)).id
    }
    const audit = { actionClass: 'clipboard' as const, detail: { action, window } }
    try {
      const reply = await this.requireHelper().request('clipboard', fields)
      const restoration = window ? 'restored' : 'notRequested'
      if (reply.restoration !== restoration) throw new ScreenRefusal('unavailable', 'Missing clipboard receipt')
      const result: ClipboardResult = { restoration }
      if (action !== 'write' && typeof reply.text === 'string') result.text = reply.text
      if (fields.include_types && Array.isArray(reply.types) && reply.types.every((s: unknown) => typeof s === 'string')) result.types = reply.types
      if (reply.clipboard_changed === true) result.clipboardChanged = true
      if (window) this.leases.touch(window)
      this.record('screen.clipboard', caller, { ...audit, effect: restoration })
      return result
    } catch (error) {
      // A lost reply can follow delivery. Never replay or expose helper diagnostics.
      const refusal = error instanceof ScreenRefusal ? error : undefined
      const detail: Record<string, unknown> = {}
      const status = refusal?.detail?.restoration
      const code = refusal?.detail?.clipboardCode
      if (typeof status === 'string' && ['unchanged', 'restored', 'skippedChanged', 'failed', 'notRequested'].includes(status)) detail.restoration = status
      if (typeof code === 'string' && ['busy', 'accessDenied', 'unreadable', 'tooLarge', 'changed', 'sendFailed', 'timeout', 'writeFailed', 'restoreFailed'].includes(code)) detail.clipboardCode = code
      if (refusal?.detail?.clipboardChanged === true) detail.clipboardChanged = true
      this.record('screen.clipboard', caller, { ...audit, effect: 'refused' })
      throw new ScreenRefusal(refusal?.code ?? 'unavailable', 'Clipboard operation failed', { retryable: false, detail })
    } finally {
      if (window) this.windowCache.delete(window)
    }
  }

  /** Move or resize a native window in global points, without raising it. Readback decides success. */
  async windowFrame(caller: Caller, request: WindowFrameRequest): Promise<WindowFrameResult> {
    const { window, x, y, width, height, display } = request
    const id = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 0xffffffff
    const point = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 0x7fffffff
    const dimension = (n: unknown) => point(n) && Number(n) > 0
    if (!id(window) || [x, y, width, height, display].every(v => v === undefined)
      || [x, y].some(v => v !== undefined && !point(v)) || [width, height].some(v => v !== undefined && !dimension(v))
      || (display !== undefined && display !== 'main' && display !== 'secondary' && !id(display))) {
      throw new ScreenRefusal('bad_request', 'Supply a native window and at least one global coordinate, positive dimension or display (main, secondary or numeric id).')
    }
    const info = await this.windowInfo(window)
    const actionClass = this.actClass(info, false)
    await this.authorize(caller, actionClass, info, 'Move or resize window ' + window)
    const lease = await this.lease(caller, window)
    try {
      const reply = await this.requireHelper().request('window_frame', {
        window, x, y, width, height, display, lease: lease.id, pid: info.pid, bundle: info.bundle,
      })
      const frame = (v: unknown): v is Frame => isObject(v) && point(v.x) && point(v.y) && dimension(v.width) && dimension(v.height)
      const { before, after, requested, matched, moved, resized, effect } = reply
      if (reply.window !== window || !frame(before) || !frame(after) || !frame(requested) || typeof matched !== 'boolean'
          || typeof moved !== 'boolean' || typeof resized !== 'boolean' || !['changed', 'no_effect'].includes(effect)) {
        throw new ScreenRefusal('unavailable', 'Missing window frame readback. Inspect the window before retrying.', { retryable: false })
      }
      this.leases.touch(window)
      this.record('screen.window', caller, { actionClass, bundle: info.bundle, effect, detail: { window, matched, moved, resized } })
      return { window, ok: matched, before, after, requested, moved, resized, effect }
    } catch (error) {
      this.record('screen.window', caller, { actionClass, bundle: info.bundle, effect: 'refused', reason: String(error), detail: { window } })
      throw error
    } finally {
      this.windowCache.delete(window)
    }
  }

  /**
   * Starts an app and waits for a window of it to be listed. In the background unless `activate` is set, which is
   * a foreground act. The app's bundle id is found first, without starting it, so policy decides as it does for any
   * act on that app: a hidden or look-only app is refused before it runs, and one the policy file marks `prompt` is
   * asked about. Starting an app is never `act.sensitive` because of which app it is.
   *
   * An app that was not showing a window gets `openSettleMs` after its first one appears, and the list is read
   * again: a splash screen that closed is replaced by the window that followed it. `activated` is what was asked;
   * `front` is what the window list shows afterwards.
   */
  async open(caller: Caller, request: OpenRequest): Promise<OpenResult> {
    const app = typeof request.app === 'string' ? request.app.trim() : ''
    if (!app || app.startsWith('-')) throw new ScreenRefusal('bad_request', 'open needs an app name such as "Numbers"')
    if (this.registry.surface !== 'local-macos' && !this.options.launcher) throw new ScreenRefusal('unavailable', `apps cannot be opened on the ${this.registry.surface} surface from here`)
    const launcher = this.options.launcher ?? macLauncher
    const activate = request.activate === true
    await this.authorize(caller, 'observe.metadata')
    const bundle = await launcher.bundleOf(app)
    if (!bundle) throw new ScreenRefusal('unavailable', `there is no app named ${app} on this Mac`, { detail: { reason: 'no_such_app' } })
    const actionClass: ActionClass = activate ? 'act.foreground' : 'act.background'
    await this.authorize(caller, actionClass, { window: 0, frame: { x: 0, y: 0, width: 0, height: 0 }, bundle }, `open ${app}`)
    const started = this.now()
    const matching = (): Promise<WindowInfo[]> => this.appWindows(bundle, app)
    // Only an app with no window yet can be showing a splash screen next.
    const fresh = !(await matching()).length
    using watch = activate ? undefined : await this.registry.helper?.watchLaunch(bundle, caller)
    let leave: LeaveForeground | undefined
    try {
      if (activate) leave = await this.enterForeground(caller, `open ${app}`)
      await launcher.launch(app, { activate })
    } catch (error) {
      await watch?.cancel()
      this.record('screen.open', caller, { actionClass, bundle, effect: 'refused', reason: error instanceof Error ? error.message : String(error), detail: { app, activate } })
      throw error
    } finally { await leave?.() }
    const deadline = Date.now() + Math.max(0, request.timeoutMs ?? OPEN_TIMEOUT_MS)
    const settleMs = fresh ? Math.max(0, this.options.openSettleMs ?? OPEN_SETTLE_MS) : 0
    let windows = await matching()
    let first: number[] | undefined
    for (;;) {
      while (!windows.length && Date.now() < deadline) {
        await sleep(Math.min(APP_POLL_MS, Math.max(1, deadline - Date.now())))
        windows = await matching()
      }
      if (!windows.length || !settleMs || first) break
      // The first window of a starting app may be its splash screen: give it a moment, then go by what is there.
      // If nothing is, the wait for a window goes on until the deadline.
      first = windows.map(w => w.window)
      await sleep(settleMs)
      windows = await matching()
    }
    const running = windows.length || !launcher.isRunning ? undefined : await launcher.isRunning(bundle).catch(() => undefined)
    const restored = await watch?.check()
    if (restored && windows.some(w => w.front)) windows = await matching()
    const changed = first !== undefined && (first.length !== windows.length || windows.some(w => !first.includes(w.window)))
    const front = windows.some(w => typeof w.front === 'boolean') ? windows.some(w => w.front === true) : undefined
    const activation = {
      ...(front !== undefined ? { front } : {}),
      ...(!activate && (front || restored !== undefined) ? { unexpectedActivation: true as const } : {}),
      ...(restored !== undefined ? { tookFocus: true, focusRestored: restored } : {}),
    }
    this.record('screen.open', caller, { actionClass, bundle, effect: 'ok', detail: { app, activate, windows: windows.map(w => w.window), ...activation } })
    return {
      app, bundle, activated: activate, ...activation, windows, waitedMs: this.now() - started,
      ...(windows.length ? {} : { timedOut: true }), ...(running !== undefined ? { running } : {}), ...(changed ? { settled: true } : {}),
    }
  }

  /**
   * Asks an app to quit and waits for it to stop and its windows to go. A background act on that app, decided by
   * policy exactly as `open` is: a hidden or look-only app is refused, and one marked `prompt` is asked about.
   *
   * The app is asked, never killed. One that stops to ask about unsaved changes is still there at the deadline:
   * `quit` is false, `timedOut` is set, and `windows` holds what it shows (the sheet, or the Save panel macOS runs
   * for it) so the caller can answer it. An app that was not running is `quit: true` at once.
   */
  async quit(caller: Caller, request: QuitRequest): Promise<QuitResult> {
    const app = typeof request.app === 'string' ? request.app.trim() : ''
    if (!app || app.startsWith('-')) throw new ScreenRefusal('bad_request', 'quit needs an app name such as "TextEdit"')
    if (this.registry.surface !== 'local-macos' && !this.options.launcher) throw new ScreenRefusal('unavailable', `apps cannot be quit on the ${this.registry.surface} surface from here`)
    const launcher = this.options.launcher ?? macLauncher
    await this.authorize(caller, 'observe.metadata')
    const bundle = await launcher.bundleOf(app)
    if (!bundle) throw new ScreenRefusal('unavailable', `there is no app named ${app} on this Mac`, { detail: { reason: 'no_such_app' } })
    const actionClass: ActionClass = 'act.background'
    await this.authorize(caller, actionClass, { window: 0, frame: { x: 0, y: 0, width: 0, height: 0 }, bundle }, `quit ${app}`)
    const started = this.now()
    // Without a launcher that can say whether the process runs, the app is there for as long as it shows a window.
    const read = async (): Promise<{ running?: boolean; windows: WindowInfo[] }> => {
      const running = await launcher.isRunning?.(bundle)
      return { ...(running !== undefined ? { running } : {}), windows: await this.appWindows(bundle, app) }
    }
    const there = (state: { running?: boolean; windows: WindowInfo[] }): boolean => state.running === true || state.windows.length > 0
    const before = launcher.isRunning ? { running: await launcher.isRunning(bundle), windows: [] } : await read()
    if (!there(before)) {
      this.record('screen.quit', caller, { actionClass, bundle, effect: 'ok', detail: { app, running: false, already: true } })
      return { app, bundle, quit: true, running: false, windows: [], waitedMs: this.now() - started }
    }
    if (!launcher.quit) throw new ScreenRefusal('unavailable', 'this launcher cannot quit apps', { detail: { reason: 'no_quit' } })
    try { await launcher.quit(bundle) } catch (error) {
      this.record('screen.quit', caller, { actionClass, bundle, effect: 'refused', reason: error instanceof Error ? error.message : String(error), detail: { app } })
      throw error
    }
    const deadline = Date.now() + Math.max(0, request.timeoutMs ?? QUIT_TIMEOUT_MS)
    let state = await read()
    while (there(state) && Date.now() < deadline) {
      await sleep(Math.min(APP_POLL_MS, Math.max(1, deadline - Date.now())))
      state = await read()
    }
    const still = there(state)
    this.record('screen.quit', caller, { actionClass, bundle, effect: still ? 'failed' : 'ok', ...(still ? { reason: 'the app was still there at the deadline' } : {}), detail: { app, ...(state.running !== undefined ? { running: state.running } : {}), windows: state.windows.map(w => w.window) } })
    return {
      app, bundle, quit: !still, ...(state.running !== undefined ? { running: state.running } : {}), windows: state.windows, waitedMs: this.now() - started,
      ...(still ? { timedOut: true } : {}),
    }
  }

  // Leases

  /** The caller's lease on a window, waiting behind whoever holds it. Input calls take it themselves. */
  async lease(caller: Caller, window: LeaseKey, timeoutMs = this.options.leaseTimeoutMs ?? 10_000, reason?: string): Promise<Lease> {
    const previous = this.leases.get(window)
    const lease = await this.leases.acquire(window, caller, timeoutMs)
    try { await this.announce(lease, reason) } catch (error) {
      if (previous !== lease && this.leases.get(window) === lease) this.leases.release(window, caller.id)
      throw error
    }
    return lease
  }
  release(caller: Caller, window: LeaseKey): Promise<boolean | undefined> {
    const released = this.leases.release(window, caller.id)
    const clear = this.clearing.get(window)
    return clear?.lease === released ? clear.result : Promise.resolve(undefined)
  }
  /** Gives back everything a caller holds: its session ended. */
  end(caller: Caller): void { this.leases.endCaller(caller.id) }
  /** Ends idle and expired leases. Call on a tick. */
  sweep(): void { this.leases.sweep(); this.shots.prune(this.now()) }

  /** The helper checks input against its own lease table, so it is told about ours. */
  private async announce(lease: Lease, reason?: string): Promise<void> {
    const helper = this.registry.helper
    if (!helper || (typeof lease.key === 'number' && lease.key < 0)) return
    // Do not race the preceding holder's handback, which can still be restoring focus.
    const pending = this.clearing.get(lease.key)
    if (pending) await pending.result
    if (this.leases.get(lease.key) !== lease) throw new ScreenRefusal('not_held', 'the lease ended before the helper could grant it')
    const now = this.now()
    if ((this.announced.get(lease.id) ?? 0) > now + HELPER_LEASE_MS / 3) return
    const expires = now + HELPER_LEASE_MS
    // The foreground is the person's: the helper may ask them first, and shows them why it is wanted.
    const foreground = { foreground: true, ...(reason ? { reason } : {}), ...(this.options.promptForeground !== undefined ? { promptForeground: this.options.promptForeground } : {}) }
    await helper.leaseSet({ lease: lease.id, agent: lease.caller, expires, ...(lease.key === 'foreground' ? foreground : { window: lease.key }) })
    this.announced.set(lease.id, expires)
    if (this.leases.get(lease.key) !== lease) {
      this.forgetHelperLease(lease)
      throw new ScreenRefusal('not_held', 'the lease ended while waiting for the helper')
    }
  }

  private forgetHelperLease(lease: Lease): void {
    if (!this.announced.delete(lease.id) || !this.registry.helper) return
    const pending = this.registry.helper.leaseClear(lease.id).catch(() => undefined)
    this.clearing.set(lease.key, { lease, result: pending })
    void pending.then(() => { if (this.clearing.get(lease.key)?.result === pending) this.clearing.delete(lease.key) })
  }

  /**
   * The foreground lease for one attempt, with the reason a person is shown. The returned function gives it back
   * unless the caller already held it. A lease the helper refuses (the person said no, another agent has it) is
   * not kept on our side either.
   */
  private async enterForeground(caller: Caller, reason: string, entered?: (lease: Lease) => void): Promise<LeaveForeground> {
    const held = this.leases.holds('foreground', caller.id)
    const hold = this.foregroundHolds.get(caller.id)
    const lease = await this.lease(caller, 'foreground', undefined, reason)
    entered?.(lease)
    if (hold && !held) hold.owned = lease
    return async () => {
      if (!held && !hold && this.leases.get('foreground') === lease) return this.release(caller, 'foreground')
      return undefined
    }
  }

  /**
   * Keep one foreground lease across steps. By default the first foreground step takes it.
   * With focusWindow, authorize and focus before the first step, including a read. The outermost
   * hold releases only a lease it acquired, including on failure.
   */
  async withForegroundHold<T>(caller: Caller, fn: (beforeStep: () => Promise<void>, tookFocus: boolean | null) => Promise<T>,
                              onHandback?: (restored: boolean) => void, focusWindow?: number): Promise<T> {
    const hold: ForegroundHold = this.foregroundHolds.get(caller.id) ?? { depth: 0, looks: new Set() }
    this.foregroundHolds.set(caller.id, hold)
    hold.depth += 1
    try {
      if (focusWindow === undefined) return await fn(async () => {}, null)
      if (!Number.isInteger(focusWindow) || focusWindow <= 0) throw new ScreenRefusal('bad_request', 'holdForeground needs a native window')
      const focus = await this.act(caller, { window: focusWindow, act: 'focus', method: 'foreground', targetDescription: 'Keep window ' + focusWindow + ' focused during a batch' })
      if (focus.ok === false || focus.raw.ok === false || focus.blockedBy) throw new InitialFocusRefusal(focusWindow, focus)
      const foreground = this.leases.get('foreground'), target = this.leases.get(focusWindow)
      return await fn(async () => {
        // Never resume an inline edit under a replacement lease after handback.
        for (const lease of [foreground, target]) {
          if (!lease || lease.caller.id !== caller.id || this.leases.get(lease.key) !== lease ||
              (this.announced.get(lease.id) ?? 0) <= this.now()) {
            throw new ScreenRefusal('not_held', 'The batch lost its foreground or target window lease. Inspect the edit before continuing.')
          }
          await this.announce(lease)
          this.leases.touch(lease.key)
        }
      }, focus.tookFocus ?? null)
    } finally {
      hold.depth -= 1
      if (hold.depth === 0) {
        this.foregroundHolds.delete(caller.id)
        if (hold.owned && this.leases.get('foreground') === hold.owned) {
          const restored = await this.release(caller, 'foreground')
          if (restored !== undefined) onHandback?.(restored)
        }
      }
    }
  }

  /** What the OS has put in the way right now, if anything. Never throws. */
  private async blockerNow(window?: number): Promise<BlockerInfo | undefined> {
    try { return await this.registry.detectBlocker(window) } catch { return undefined }
  }

  /** A refusal with the blocker on the desktop named in its detail, so a failed act says what a person must clear. */
  private async withBlocker(error: unknown, window: number): Promise<unknown> {
    if (!(error instanceof ScreenRefusal) || error.detail?.blocker) return error
    const blocker = await this.blockerNow(window)
    if (!blocker) return error
    return new ScreenRefusal(error.code, error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), detail: { ...error.detail, blocker } })
  }

  // Plumbing: observation

  /** A screenshot of a window, registered as a shot so its pixels can be used as targets. */
  async look(caller: Caller, options: LookOptions): Promise<LookResult> {
    const info = await this.windowInfo(options.window)
    await this.authorize(caller, 'observe.pixels', info)
    const id = `shot_${randomUUID().slice(0, 12)}`
    const page = this.registry.cdpFor(options.window)
    let result: LookResult, shot: Shot
    let edgeMax: number | undefined, clamped: boolean | undefined, cropped: Frame | undefined
    // The picture is as old as the request for it: input that arrives while it is taken counts as after it.
    const at = this.now()
    if (page && (options.window < 0 || !this.registry.helper)) {
      const [jpeg, view] = await Promise.all([page.screenshot({ format: 'jpeg', quality: Math.round((options.quality ?? 0.85) * 100) }), page.viewport()])
      const dir = this.options.shotDir ?? join(tmpdir(), 'clara-screen-shots')
      const path = options.out ?? join(dir, `${id}.jpg`)
      if (!options.out) await mkdir(dir, { recursive: true })
      await writeFile(path, jpeg)
      const size = { width: Math.round(view.width * view.scale), height: Math.round(view.height * view.scale) }
      const frame = { x: 0, y: 0, width: view.width, height: view.height }
      shot = { id, caller: caller.id, kind: 'window', window: options.window, frame, scale: view.scale, size, at, path }
      result = { shot: id, path, size, scale: view.scale, window: options.window }
    } else {
      const helper = this.requireHelper()
      const reply = await helper.capture({ window: options.window, agent: caller, ...(options.out ? { out: options.out } : {}), ...(options.edge ? { edge: options.edge } : {}), ...(options.quality ? { quality: options.quality } : {}), ...(options.annotate ? { annotate: true } : {}), ...(options.crop ? { rect: options.crop } : {}) })
      if (reply.edge !== undefined) edgeMax = reply.edge
      if (reply.clamped !== undefined) clamped = reply.clamped
      if (reply.rect) cropped = reply.rect
      shot = {
        id, caller: caller.id, kind: 'window', window: options.window, frame: reply.frame, scale: reply.scale, size: reply.size, at, path: reply.path,
        ...(reply.windowFrame ? { windowFrame: reply.windowFrame } : {}), ...(reply.generation !== undefined ? { generation: reply.generation } : {}),
      }
      result = { shot: id, path: reply.path, size: reply.size, scale: reply.scale, window: options.window, ...(reply.generation !== undefined ? { generation: reply.generation } : {}), ...(reply.ax ? { ax: reply.ax } : {}) }
      if (reply.raw.occluded === true) {
        result.occluded = true
        const covers = reply.raw.occludedBy ?? reply.raw.occluded_by
        if (Array.isArray(covers)) result.occludedBy = covers.filter(id => Number.isInteger(id) && id > 0 && id !== options.window)
      }
    }
    if (options.edge) {
      const longest = Math.max(result.size.width, result.size.height)
      result.edge = { requested: options.edge, longest, clamped: clamped ?? longest < options.edge, ...(edgeMax !== undefined ? { max: edgeMax } : {}) }
    }
    if (options.crop) result.crop = { requested: options.crop, applied: cropped !== undefined, ...(cropped ? { rect: cropped } : {}) }
    this.shots.add(shot)
    this.foregroundHolds.get(caller.id)?.looks.add(id)
    this.record('screen.look', caller, { actionClass: 'observe.pixels', ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { window: options.window, shot: id } })
    return result
  }

  /** A window's accessibility tree as text with refs; for a page, an outline of what can be acted on. */
  async ax(caller: Caller, options: AxOptions): Promise<AxResult> {
    const { waitMs, ...query } = options
    const readQuery: AxTreeOptions = { ...query, agent: caller }
    if (waitMs === undefined) {
      await this.authorize(caller, 'observe.ax', await this.windowInfo(query.window))
      return this.readAx(readQuery)
    }
    waitBudget(waitMs)
    const filters = [query.query, query.exactName, query.role].filter(v => v !== undefined)
    if (!filters.length || filters.some(v => typeof v !== 'string' || !v.trim()) || query.skeleton) {
      throw new ScreenRefusal('bad_request', 'an AX wait needs a nonempty query, role or exactName without skeleton')
    }
    const outline = this.registry.cdpFor(query.window) && (query.window < 0 || !this.registry.ax)
    if (outline && (query.exactName || query.role || query.ref || query.menubar)) {
      throw new ScreenRefusal('bad_request', 'waiting for a CDP outline supports query only')
    }
    const authorized = await this.windowInfo(query.window)
    await this.authorize(caller, 'observe.ax', authorized)
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    let reads = 0
    for (;;) {
      if (reads) {
        const current = await this.windowInfo(query.window)
        if (current.bundle !== authorized.bundle || current.pid !== authorized.pid || current.systemChrome !== authorized.systemChrome) {
          throw new ScreenRefusal('no_window', 'The target window changed during the AX wait.')
        }
      }
      const result = await this.readAx({ ...readQuery, fresh: true })
      reads++
      if (result.sheetInParentWindow) throw new ScreenRefusal('no_window', 'Read the sheet in its parent window.', {
        detail: { window: query.window, sheetInParentWindow: result.sheetInParentWindow },
      })
      // Open surface headers, truncation notices and omitted rows can all produce text with no matches.
      const matched = outline ? result.text.trim() !== '' : result.refs > 0
      if (matched && !result.cached) return { ...result, reads, waitedMs: elapsed() }
      const left = waitMs - elapsed()
      if (left > 0) await sleep(Math.min(150, left))
      if (elapsed() >= waitMs) throw new ScreenRefusal('timeout', 'No matching element appeared within the AX wait budget.', {
        retryable: true, detail: { window: query.window, reads, waitedMs: elapsed(), truncated: result.truncated },
      })
    }
  }

  private async readAx(options: AxTreeOptions): Promise<AxResult> {
    const page = this.registry.cdpFor(options.window)
    if (page && (options.window < 0 || !this.registry.ax)) {
      const text = String(await page.evaluate(DOM_OUTLINE) ?? '')
      const lines = options.query ? text.split('\n').filter(l => l.toLowerCase().includes(options.query!.toLowerCase())) : text.split('\n')
      return { window: options.window, text: lines.join('\n'), refs: 0, truncated: false }
    }
    if (!this.registry.ax) throw new ScreenRefusal('unavailable', 'no ax backend is registered')
    const reply = await this.registry.ax.tree(options)
    const parent = reply.raw.sheet_in_parent_window
    return {
      ...(Number.isInteger(parent) && parent > 0 && parent !== options.window ? { sheetInParentWindow: parent } : {}),
      window: options.window, text: reply.text, refs: reply.refs, truncated: reply.truncated,
      ...(typeof reply.raw.cached === 'boolean' ? { cached: reply.raw.cached } : {}),
      ...(reply.raw.timed_out === true ? { timedOut: true } : {}),
      ...(reply.generation !== undefined ? { generation: reply.generation } : {}), ...(reply.uniqueRef ? { uniqueRef: reply.uniqueRef } : {}),
    }
  }

  // Postconditions use fresh observations under the caller's policy. Never infer absence from a cached,
  // incomplete or failed read, or from a helper failure hidden by a still-connected CDP page.
  private async ownerWindows(info: WindowInfo): Promise<WindowInfo[]> {
    if (info.window < 0) return this.registry.virtualWindows()
    const reply = await this.requireHelper().request('windows', info.bundle ? { owner_bundle: info.bundle } : {})
    if (!Array.isArray(reply.windows)) throw new ScreenRefusal('unavailable', 'Missing window list')
    return reply.windows.map(windowFromHelper).filter((w: WindowInfo) =>
      this.policy.access(w.bundle) !== 'hidden' && (this.systemChrome || !w.systemChrome))
  }

  private async snapshot(info: WindowInfo): Promise<OwnerSnapshot> {
    const windows = await this.ownerWindows(info)
    const owner = windows.find(w => w.window === info.window)
    if (!owner || !sameOwner(owner, info)) throw new ScreenRefusal('no_window', 'The original window is gone or has changed owner.')
    return { owner, windows }
  }

  /** Take the baseline just before the opening act. Reuse the same binding for later reads and input.
   * Listing never grants input permission. Recheck the live owner and geometry after taking the lease. */
  async watchOpened(caller: Caller, window: number, options: { foreground?: boolean; sensitive?: boolean } = {}): Promise<(waitMs?: number) => Promise<WindowInfo>> {
    await this.authorize(caller, 'observe.metadata')
    const info = await this.windowInfo(window)
    if (window < 0 || !info.bundle || this.policy.access(info.bundle) === 'hidden') throw new ScreenRefusal('no_window', 'A new window needs a visible native owner.')
    await this.authorize(caller, this.actClass(info, options.foreground === true, options.sensitive), info, 'Open a window from ' + window)
    // Do not include windows someone else opened while we waited for the parent.
    const openingLease = await this.lease(caller, window)
    const before = await this.snapshot(info)
    let bound: WindowInfo | undefined
    const candidates = async () => {
      if (this.leases.get(window) !== openingLease) throw new ScreenRefusal('not_held', 'The opening window lease ended.')
      const { owner, windows } = await this.snapshot(info)
      if (changed(before.owner.generation, owner.generation)) throw new ScreenRefusal('stale_generation', 'The opening window changed generation.')
      return openedSince(before, windows)
    }
    const check = (expected: WindowInfo, actual: WindowInfo) => {
      if (actual.window !== expected.window || !sameOwner(expected, actual)) throw new ScreenRefusal('no_window', 'The newly opened window changed owner or was replaced.')
      if (changed(expected.generation, actual.generation) || expected.frame.width !== actual.frame.width || expected.frame.height !== actual.frame.height) {
        throw new ScreenRefusal('stale_generation', 'The newly opened window changed generation or size.')
      }
      if ('heldBy' in actual && actual.heldBy && actual.heldBy !== caller.id) throw new ScreenRefusal('busy', 'Another caller holds the newly opened window.')
    }
    return async waitMs => {
      const { result, waitedMs } = await poll(waitBudget(waitMs), candidates, list => list.length !== 0)
      if (result.length !== 1) throw new ScreenRefusal(result.length ? 'stale_ref' : 'timeout',
        result.length ? 'Several new windows match. Choose a window number.' : 'No new window appeared for the owner.',
        { detail: { matches: result.length, windows: result.map(w => w.window), waitedMs } })
      const child = result[0]!
      check(bound ?? child, child)
      const held = this.leases.holds(child.window, caller.id)
      const lease = await this.lease(caller, child.window, 0)
      try {
        const again = await candidates()
        if (again.length !== 1) throw new ScreenRefusal('stale_ref', 'The set of new windows changed during acquisition.', { detail: { matches: again.length } })
        check(child, again[0]!)
        const live = await this.helperWindow(child.window) ?? again[0]!
        check(child, live)
        // Current native listings give geometry, while a fresh AX read carries the generation.
        let generation = live.generation ?? child.generation
        if (generation === undefined && this.registry.ax) {
          await this.authorize(caller, 'observe.ax', live)
          const tree = await this.registry.ax.tree({ window: child.window, fresh: true, maxBytes: 512, maxDepth: 1 })
          if (tree.raw.cached || tree.window !== child.window) throw new ScreenRefusal('stale_generation', 'No fresh generation for the new window.')
          generation = tree.generation
        }
        if (!Number.isInteger(generation)) throw new ScreenRefusal('stale_generation', 'The new window has no verified generation.')
        if (this.leases.get(child.window) !== lease || this.leases.get(window) !== openingLease) throw new ScreenRefusal('not_held', 'The new window lease ended.')
        const resolved = { ...live, generation }
        if (bound) check(bound, resolved)
        bound = resolved
        this.windowCache.set(child.window, { info: resolved, at: this.now() })
        return resolved
      } catch (error) {
        if (!held && this.leases.get(child.window) === lease) await this.release(caller, child.window)
        throw error
      }
    }
  }

  private async observeAx(info: WindowInfo, query: NonNullable<Expectation['ax']>, ref?: string): Promise<AxObservation | undefined> {
    const ax = this.registry.ax
    if (!ax || info.window < 0) return undefined
    const { exactName, role } = query
    const tree = await ax.tree({ window: info.window, fresh: true, exactName, role, ref, maxBytes: 65536 })
    if (tree.window !== info.window || tree.truncated || tree.raw.sheet_in_parent_window || tree.raw.cached || tree.raw.timed_out) return undefined
    const nodes = parseAxText(tree.text)
    if (!Number.isInteger(tree.raw.refs) || tree.refs < 0 || nodes.length < tree.refs || tree.raw.omitted > 0) return undefined
    const unique = ref ?? tree.uniqueRef
    const matches = nodes.filter(n => unique ? n.ref === unique :
      (!role || normaliseRole(n.role) === normaliseRole(role)) && (!exactName || n.label === exactName))
    // The native exact-name filter also matches folded punctuation and AX subroles.
    if (!matches.length && (tree.refs || ref)) return undefined
    if (matches.length !== 1) return { matches: matches.length }
    const node = matches[0]!
    const flags = node.rest.replace(/"(?:[^"\\]|\\.)*"/g, '').split(/\s+/)
    let value = node.value
    let focused = flags.includes('focused') || flags.includes('focused=true')
    let selected = flags.includes('selected') || flags.includes('selected=true') ? true : flags.includes('selected=false') ? false : undefined
    // Even a complete ref line flattens line breaks. Prefer the original value from the same read.
    const hasRefValue = ref && isObject(tree.raw.element) && 'value' in tree.raw.element
    const needsValue = query.value !== undefined || query.valueChanged !== undefined
    if ((needsValue && (hasRefValue || value === undefined || /[…']/.test(value))) ||
        (query.selected !== undefined && selected === undefined && value === undefined)) {
      const full = ref ? tree : await ax.tree({ window: info.window, ref: node.ref, fresh: true, maxDepth: 1, maxBytes: 65536 })
      const element = full.raw.element
      if (full.raw.cached || full.raw.timed_out || full.generation !== tree.generation || full.window !== info.window) return undefined
      if (isObject(element) && element.ref === node.ref && !element.secure) {
        value = typeof element.value === 'boolean' ? String(element.value)
          : typeof element.value === 'string' && (element.valueTruncated === false ||
            (element.valueTruncated === undefined && element.value.length < 32768)) ? element.value : undefined
        if (typeof element.selected === 'boolean') selected = element.selected
        if (typeof element.focused === 'boolean') focused = element.focused
      } else if (needsValue) value = undefined
    }
    // For binary controls AXValue is the selection state. Ordinary rows without AXSelected are unknown.
    if (selected === undefined && ['radiobutton', 'checkbox', 'switch', 'tab'].includes(normaliseRole(node.role))) {
      if (value === '1' || value === 'true') selected = true
      if (value === '0' || value === 'false') selected = false
    }
    return { matches: 1, ref: node.ref, generation: tree.generation, value, focused, selected }
  }

  private async prepareVerification(caller: Caller, info: WindowInfo, expect: Expectation, target: unknown): Promise<() => Promise<Verification>> {
    validateExpectation(expect)
    const win = expect.window
    let ax = expect.ax
    let ref: string | undefined
    if (ax && !ax.exactName && !ax.role) {
      const spec = isObject(target) ? target : {}
      const name = typeof target === 'string' ? target : spec.exactName ?? spec.name
      if (typeof spec.ref === 'string' && spec.ref) ref = spec.ref
      else if (typeof name === 'string' && name.trim()) ax = { ...ax, exactName: name, ...(typeof spec.role === 'string' ? { role: spec.role } : {}) }
      else throw new ScreenRefusal('bad_request', 'expect.ax needs an exactName or role when the action has no named or ref target.')
    }
    if (ax) await this.authorize(caller, 'observe.ax', info)
    if (win) await this.authorize(caller, 'observe.metadata', info)
    const before = win ? await this.snapshot(info) : undefined
    const prior = ax?.valueChanged !== undefined ? await this.observeAx(info, ax, ref) : undefined
    return async () => {
      const read = async (): Promise<Omit<Verification, 'reads' | 'waitedMs'>> => {
        const checks: Verification['checks'] = {}
        const evidence: Pick<Verification, 'matches' | 'ref' | 'opened'> = {}
        try {
          if (!this.leases.holds(info.window, caller.id)) throw new ScreenRefusal('not_held', 'The target lease ended.')
          if (win && before) {
            const after = await this.ownerWindows(info)
            const current = after.find(w => w.window === info.window)
            if (current && !sameOwner(current, info)) throw new ScreenRefusal('no_window', 'Window ownership changed.')
            if (win.opened !== undefined) {
              evidence.opened = openedSince(before, after).map(w => w.window)
              checks.opened = compare(evidence.opened.length > 0, win.opened)
            }
            if (win.closed !== undefined) checks.closed = compare(!current, win.closed)
            if (win.titleContains !== undefined) checks.titleContains = compare(current?.title?.includes(win.titleContains), true)
            if (win.titleChanged !== undefined) checks.titleChanged = compare(changed(before.owner.title, current?.title), win.titleChanged)
          }
          if (ax) {
            const current = await this.helperWindow(info.window) ?? await this.windowInfo(info.window)
            if (!sameOwner(current, info)) throw new ScreenRefusal('no_window', 'Window ownership changed.')
            const hit = await this.observeAx(info, ax, ref)
            if (hit) Object.assign(evidence, { matches: hit.matches, ref: hit.ref })
            checks.exists = compare(hit && hit.matches > 0, ax.exists ?? true)
            if (ax.value !== undefined) {
              const value = hit?.value
              const binary = value === '1' ? 'true' : value === '0' ? 'false' : value
              checks.value = compare(typeof ax.value === 'boolean' ? binary : value, String(ax.value))
            }
            if (ax.focused !== undefined) checks.focused = compare(hit?.focused, ax.focused)
            if (ax.selected !== undefined) checks.selected = compare(hit?.selected, ax.selected)
            if (ax.valueChanged !== undefined) {
              const same = prior && prior.ref && prior.ref === hit?.ref && prior.generation === hit.generation
              checks.valueChanged = compare(same ? changed(prior.value, hit?.value) : undefined, ax.valueChanged)
            }
          }
        } catch (error) {
          return { outcome: 'inconclusive', checks, ...evidence, reason: error instanceof ScreenRefusal ? error.code : 'read_failed' }
        }
        const values = Object.values(checks)
        const outcome = values.includes('failed') ? 'failed' : values.includes('inconclusive') ? 'inconclusive' : 'verified'
        return { outcome, checks, ...evidence }
      }
      const { result, reads, waitedMs } = await poll(waitBudget(expect.waitMs), read, r => r.outcome === 'verified' || !!r.reason)
      return { ...result, reads, waitedMs }
    }
  }

  // Plumbing: actuation

  private requireHelper() {
    const helper = this.registry.helper
    if (!helper) throw new ScreenRefusal('unavailable', 'no helper is registered on this host')
    return helper
  }

  /**
   * A pixel of an earlier look as a point in the window as it is now, for input that will be sent there. Refused as
   * stale when the window changed since the picture, when its owner used it since as far as the helper said, and when
   * a scroll sent through this tool moved its content since. That last one is certain: it waits for no report.
   * `own` holds the pictures that the intent asking has marked by its own scrolling. It took its aims from them when
   * it began, as the content was then, and goes on by them: scrolling is what it was asked to do. They are stale for
   * every call after it.
   */
  private pixel(p: ShotPoint, info: WindowInfo, caller: Caller, own?: ReadonlySet<string>): Point {
    const shot = this.shots.get(p.shot)
    const point = windowPoint(shot, p, info, this.usedAt.get(info.window), info.generation)
    if (shot.scrolled !== undefined && !own?.has(shot.id)) {
      const whose = shot.scrolled === caller.id ? 'your own scroll' : 'a scroll by another caller'
      throw new ScreenRefusal('stale_shot', `${whose} moved the content of window ${info.window} after shot ${shot.id}; look again`, { retryable: true, detail: { window: info.window, reason: 'scrolled' } })
    }
    return point
  }

  /** A shot pixel as a point in the window; refs and window points pass through. */
  private target(input: PointInput, info: WindowInfo, caller: Caller): ActTarget {
    if (!isObject(input) || !('ref' in input || 'point' in input || 'shot' in input)) throw new ScreenRefusal('bad_request', 'a target is {ref}, {point: {x, y}} or {shot, x, y}')
    if (isShotPoint(input)) return { point: this.pixel(input, info, caller) }
    if ('point' in input) this.notAPixel(input.point, info, caller)
    return input
  }

  private spec(input: TargetInput, info: WindowInfo, caller: Caller, own?: ReadonlySet<string>): TargetInput {
    if (typeof input !== 'object' || input === null) return input
    if (!input.shotPoint) {
      // A point that is all the target says is judged. One given beside a name or a ref is only what a route falls back on.
      if (input.point && Object.keys(input).every(k => k === 'point')) this.notAPixel(input.point, info, caller)
      return input
    }
    const { shotPoint, ...rest } = input
    return { ...rest, point: this.pixel(shotPoint, info, caller, own) } satisfies TargetSpec
  }

  /**
   * The picture a bare point may have been read off: the caller's newest of the window, when its pixels are not
   * window points (it is scaled, or a crop) and the point is inside it. Not a picture taken inside the batch that is
   * running: a point planned in one batch with the look was written before the picture existed.
   */
  private readOff(caller: Caller, info: WindowInfo, point: Point): { shot: Shot; how: string } | undefined {
    const shot = this.shots.newest(caller.id, info.window)
    if (!shot || !(point.x >= 0 && point.y >= 0 && point.x <= shot.size.width && point.y <= shot.size.height)) return undefined
    const whole = shot.windowFrame ?? shot.frame, short = (n: number): number => Math.round(n * 100) / 100
    const x = short(shot.frame.x - whole.x), y = short(shot.frame.y - whole.y), scale = short(shot.scale)
    if (scale === 1 && !x && !y) return undefined
    if (this.foregroundHolds.get(caller.id)?.looks.has(shot.id)) return undefined
    return { shot, how: [x || y ? `starts ${x},${y} into the window` : '', scale !== 1 ? `has ${scale} pixels a point` : ''].filter(Boolean).join(' and ') }
  }

  /**
   * A bare point is in window points. One that lies outside the window and inside the caller's last picture of it
   * can only have been read off that picture, so it is refused with the way to send a pixel, every time. Any other
   * point outside the window is left to the helper, as before.
   */
  private notAPixel(point: unknown, info: WindowInfo, caller: Caller): void {
    if (!isObject(point) || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return
    const p = point as unknown as Point
    if (p.x <= info.frame.width && p.y <= info.frame.height) return
    const read = this.readOff(caller, info, p)
    if (!read) return
    const { id, size } = read.shot
    throw new ScreenRefusal('bad_point', `point ${p.x},${p.y} is outside window ${info.window}, which is ${info.frame.width}x${info.frame.height} points. The numbers fit your last look at it, ${id} (${size.width}x${size.height} pixels): for a pixel of that picture write shot:${id}:${p.x},${p.y}`, { detail: { window: info.window, shot: id } })
  }

  /**
   * A bare point inside both the window and the caller's last picture of it may be either: a window point, as it was
   * sent, or a pixel read off the picture. Say both readings once for that caller and window, on a result of input
   * that was delivered. A point that came out of an element's frame is in window points and looks the same from
   * here, so once is the bound.
   */
  private pointHint(caller: Caller, info: WindowInfo, inputs: unknown[]): string | undefined {
    const key = `${caller.id}\n${info.window}`
    if (this.hintedFor.has(key)) return undefined
    const point = inputs.map(t => isObject(t) && !('shot' in t) && !('shotPoint' in t) ? t.point : undefined).find((p): p is Point => isObject(p) && Number.isFinite(p.x) && Number.isFinite(p.y))
    const read = point && this.readOff(caller, info, point)
    // `hinted` is the same fact carried from picture to picture, for a caller whose every command is a new process.
    if (!read || read.shot.hinted) return undefined
    this.hintedFor.add(key)
    if (this.hintedFor.size > USED_WINDOWS_MAX) this.hintedFor.delete(this.hintedFor.values().next().value!)
    this.shots.noteHint(read.shot)
    return `point ${point.x},${point.y} was sent as window points. If the numbers were read off your last look at this window, they are pixels of that picture, which ${read.how}: write shot:${read.shot.id}:${point.x},${point.y} for that`
  }

  /**
   * One low-level act, delivered the way the request says. Holds the window for the caller. `method: foreground`
   * takes the foreground lease for the length of the act (policy permitting) and gives it back afterwards, so a
   * caller never has to hold it first. A refusal names the blocker on the desktop, when there is one, in its detail.
   */
  async act(caller: Caller, request: SessionActRequest): Promise<SessionActResult> {
    const info = await this.windowInfo(request.window)
    const { sensitive, targetDescription, method, target, to, path, expect, ...rest } = request
    const foreground = method === 'foreground'
    const actionClass = this.actClass(info, foreground, sensitive)
    const describe = targetDescription ?? `${request.act} in ${info.app ?? info.title ?? `window ${request.window}`}`
    const guarded = this.policy.requiresFacts
    // What this act aims by is settled before a person is asked, and the pictures among it are checked again each
    // time something was waited for: the answer, the window's lease, the foreground. What the owner did to the
    // window meanwhile makes them stale. So does another size: the window is read again after a wait for a person,
    // and `current` is the window as last read.
    const aims = [target, to, ...(path ?? [])].filter((t): t is PointInput => isObject(t) && ('shot' in t || 'point' in t))
    const pictures = aims.some(t => 'shot' in t)
    let current = info
    const stillGood = (): void => { for (const aim of aims) this.target(aim, current, caller) }
    let asked = false
    if (guarded) {
      this.preflight(caller, info, foreground, sensitive)
      if (method === 'cdp' || info.window < 0) this.unsupportedTarget()
      await this.authorize(caller, 'observe.ax', info)
    } else {
      // A picture that went stale, or a point that is a pixel of one, is refused before a person is asked to approve the click.
      await this.authorize(caller, actionClass, info, describe, undefined, () => {
        try {
          stillGood()
        } catch (error) {
          this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'refused', reason: error instanceof Error ? error.message : String(error), detail: { window: request.window, act: request.act } })
          throw error
        }
        asked = true
      })
    }
    const lease = await this.lease(caller, request.window)
    let leave: LeaveForeground | undefined
    let result: SessionActResult | undefined
    try {
      // A person may have been asked, and the lease may have been waited for. After an answer the window is read
      // again whatever was read before. Else a reading that is still fresh is used as it is.
      if (pictures && !guarded) current = await (asked ? this.windowAgain(request.window) : this.windowInfo(request.window))
      let resolved: ActTarget | undefined
      if (isObject(target) && 'exactName' in target) {
        if (method === 'cdp' || request.window < 0 || typeof target.exactName !== 'string' || !target.exactName.trim()
            || Object.keys(target).some(k => k !== 'exactName' && k !== 'role')
            || (target.role !== undefined && (typeof target.role !== 'string' || !target.role.trim()))) {
          throw new ScreenRefusal('bad_request', 'an AX target needs an exactName and optional role')
        }
        const lookup = { window: info.window, exactName: target.exactName, role: target.role, fresh: true }
        const tree = guarded ? await this.readAx({ ...lookup, agent: caller }) : await this.ax(caller, lookup)
        if (tree.window !== info.window || !tree.uniqueRef || tree.refs !== 1 || tree.truncated || tree.timedOut || tree.cached || !Number.isInteger(tree.generation)) {
          throw new ScreenRefusal('stale_ref', 'No unique AX target. Read the window and narrow by role or use a ref.', {
            detail: { window: info.window, matches: tree.refs, truncated: tree.truncated },
          })
        }
        resolved = { ref: tree.uniqueRef }
        rest.generation ??= tree.generation
      } else if (target) resolved = this.target(target, current, caller)
      const points = {
        ...(resolved ? { target: resolved } : {}),
        ...(to ? { to: this.target(to, current, caller) } : {}),
        ...(path ? { path: path.map(p => this.target(p, current, caller)) } : {}),
      }
      const verify = expect === undefined ? undefined : await this.prepareVerification(caller, info, expect, target)
      if (foreground && !guarded) {
        const taken = !this.leases.holds('foreground', caller.id)
        leave = await this.enterForeground(caller, describe)
        // The helper may have asked the owner for the foreground: the window is read again after that wait.
        if (taken && pictures) current = await this.windowAgain(request.window)
      }
      // A postcondition may have read the window first, too.
      if (!guarded) stillGood()
      const checked = guarded ? guardedHelper(this.requireHelper(), info, async facts => {
        await this.authorizeTarget(caller, info, facts, foreground, sensitive)
        // A picture that went stale while a person was asked is refused before the foreground is asked for.
        stillGood()
        await this.announce(lease)
        if (foreground) leave = await this.enterForeground(caller, facts.act)
        stillGood()
      }) : undefined
      const page = this.registry.cdpFor(request.window)
      // A scroll, or an accessibility action that scrolls (scroll_to brings an element into view), moves what the window's pictures show.
      const scrolls = request.act === 'scroll' || (request.act === 'action' && /scroll/i.test(rest.name ?? ''))
      try {
        result = method === 'cdp' || (page && request.window < 0)
          ? await this.actOnPage(request.window, { ...rest, ...points })
          : await (checked ?? this.requireHelper()).act({ ...rest, ...points, lease: lease.id, ...(method ? { method } : {}) })
      } catch (error) {
        // A lost reply is not proof of non-delivery, even when the transport permits reconnecting.
        const lost = replyLost(error)
        if (lost && scrolls) this.shots.noteScroll(request.window, caller.id)
        if (!verify || !(error instanceof ScreenRefusal) || !lost) throw error
        result = { methodUsed: 'unknown', raw: {}, error: { ...error.toJSON(), retryable: false } }
      }
      if (scrolls && !result.error && !result.blockedBy) this.shots.noteScroll(request.window, caller.id)
      if ((request.act === 'click' || request.act === 'press') && !request.mods?.some(m => ['ctrl', 'control'].includes(m))) {
        result = clickEvidence(result, request.button, info.systemChrome)
      }
      const missed = unchangedHeader(result)
      if (missed) { result.ok = false; result.error = missed.toJSON() }
      if (verify) {
        result.verification = await verify()
        result.ok = result.verification.outcome === 'verified' && !result.blockedBy && !result.error
        if (!result.ok) result.error ??= new ScreenRefusal('no_effect', result.blockedBy ? 'Another window took the input.' :
          `Postcondition ${result.verification.outcome}. Inspect the result before sending more input.`, { retryable: false }).toJSON()
      }
      if (request.act === 'keys' && result.methodUsed === 'ax_menu') {
        const menu = result.raw.matched_menu ?? (!result.raw.menu_items ? result.raw.menu_item : undefined)
        if (typeof menu === 'string') result.matchedMenu = menu
      }
      const hint = this.pointHint(caller, current, [target, to, ...(path ?? [])])
      if (hint) result.hint = hint
      this.leases.touch(request.window)
      this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: result.verification?.outcome ?? 'ok', detail: { window: request.window, act: request.act, methodUsed: result.methodUsed } })
      return result
    } catch (error) {
      this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'refused', reason: guarded ? 'Action refused' : error instanceof Error ? error.message : String(error), detail: { window: request.window, act: request.act } })
      throw await this.withBlocker(error, request.window)
    } finally {
      const restored = await leave?.()
      if (result && foreground) {
        // Older helpers put a provisional false on every foreground act. Handback happens at lease clear.
        if (restored !== undefined) {
          result.focusRestored = restored
          result.raw = { ...result.raw, focus_restored: restored }
        } else if (result.methodUsed === 'foreground') {
          delete result.focusRestored
          const { focus_restored, ...raw } = result.raw
          result.raw = raw
        }
      }
    }
  }

  private async actOnPage(window: number, request: Omit<ActRequest, 'lease' | 'method'>): Promise<ActResult> {
    const page = this.registry.cdpFor(window)
    if (!page) throw new ScreenRefusal('unavailable', `no DevTools target is attached to window ${window}`)
    const point = (t: ActTarget | undefined, what: string): Point => {
      if (t && 'point' in t) return t.point
      throw new ScreenRefusal('bad_request', `a page ${request.act} needs ${what} as a point; refs belong to the accessibility tree`)
    }
    switch (request.act) {
      case 'click': case 'press': { const p = point(request.target, 'target'); await page.click(p.x, p.y, { ...(request.button ? { button: request.button } : {}), ...(request.count ? { count: request.count } : {}) }); break }
      case 'drag': await page.drag(point(request.target, 'target'), point(request.path?.at(-1) ?? request.to, 'to')); break
      case 'scroll': { const p = point(request.target, 'target'), k = request.unit === 'pixel' ? 1 : 40; await page.wheel(p.x, p.y, (request.dx ?? 0) * k, (request.dy ?? 0) * k); break }
      case 'type': {
        if (request.target) { const p = point(request.target, 'target'); await page.click(p.x, p.y) }
        await page.insertText(request.text ?? '')
        if (request.confirm) await page.key('Enter', { code: 'Enter', keyCode: 13, text: '\r' })
        break
      }
      case 'keys': for (const key of request.keys ?? (request.text ? [request.text] : [])) await page.key(key); break
      default: throw new ScreenRefusal('bad_request', `${request.act} has no page form; use cdp for anything else`)
    }
    return { methodUsed: 'cdp', raw: {} }
  }

  /** Any DevTools method on the page attached to a window. Counted as an act: it can do anything a page can. */
  async cdp(caller: Caller, request: { window: number; method: string; params?: Record<string, unknown> }): Promise<unknown> {
    const info = await this.windowInfo(request.window)
    if (this.policy.requiresFacts) this.unsupportedTarget()
    const page = this.registry.cdpFor(request.window)
    if (!page) throw new ScreenRefusal('unavailable', `no DevTools target is attached to window ${request.window}`)
    const actionClass = this.actClass(info, false)
    await this.authorize(caller, actionClass, info, `${request.method} in ${info.title ?? 'a page'}`)
    await this.lease(caller, request.window)
    const result = await page.send(request.method, request.params ?? {})
    this.leases.touch(request.window)
    this.record('screen.cdp', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { window: request.window, method: request.method } })
    return result
  }

  /** The pointer model, driven directly: one instruction or several. Refuses as `vla_unavailable` when there is none to reach. */
  async vla(caller: Caller, request: VlaRequest): Promise<VlaRunResult[]> {
    if (this.policy.requiresFacts) this.unsupportedTarget()
    const instructions = request.instructions ?? (request.instruction ? [request.instruction] : [])
    if (!instructions.length) throw new ScreenRefusal('bad_request', 'vla needs an instruction')
    const foreground = request.foreground === true
    const page = this.registry.cdpFor(request.window)
    if (request.roi && page) throw new ScreenRefusal('bad_request', CDP_ROI_ERROR)
    const info = await this.windowInfo(request.window)
    const actionClass = this.actClass(info, foreground)
    await this.authorize(caller, 'observe.pixels', info)
    await this.authorize(caller, actionClass, info, `pointer model: ${instructions[0]}`)
    const vla = this.registry.vla
    if (!vla?.configured) throw new ScreenRefusal('vla_unavailable', 'no pointer model endpoint is configured', { detail: { reason: 'unconfigured' } })
    const health = await vla.health()
    if (!health.available) throw new ScreenRefusal('vla_unavailable', `the pointer model is not reachable (${health.reason ?? 'unknown'})`, { retryable: true, detail: { reason: health.reason, ...health.detail } })
    const lease = await this.lease(caller, request.window)
    let foregroundLease: string | undefined
    const leave = foreground ? await this.enterForeground(caller, `pointer model in ${info.app ?? info.title ?? `window ${request.window}`}`, held => { foregroundLease = held.id }) : undefined
    let surface: VlaSurface | undefined
    let refusal: Record<string, unknown> | undefined
    let results: VlaRunResult[] = []
    try {
      // Opened inside the try: a stream the helper refuses must still give the foreground back.
      surface = page && !foreground ? await CdpVlaSurface.open(page) : await HelperVlaSurface.open(this.requireHelper(), {
        window: request.window, lease: lease.id, method: foreground ? 'foreground' : 'event', foregroundLease, roi: request.roi,
      })
      const { endRule, timeoutMs, warmup, trace, noProgress } = request
      results = await vla.runSequence(surface, instructions, { endRule, timeoutMs, warmup, trace, noProgress })
      this.leases.touch(request.window)
      this.record('screen.vla', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: results.every(r => r.ok) ? 'ok' : 'failed', detail: { window: request.window, outcomes: results.map(r => r.outcome) } })
      return results
    } catch (error) {
      if (foreground && error instanceof ScreenRefusal) {
        refusal = { tookFocus: false, focusRestored: null, ...error.detail }
        throw new ScreenRefusal(error.code, error.message, { retryable: error.retryable, detail: refusal })
      }
      throw error
    } finally {
      try { await surface?.close?.() } catch { /* the stream ends on its own when idle */ }
      const restored = await leave?.()
      if (foreground) noteVlaHandback(results, restored, refusal)
    }
  }

  // Porcelain

  /**
   * An intent verb, routed. Always resolves: a refusal (policy, a busy window, a missing backend) comes back as
   * `ok: false` with `error`, so a caller handles one shape.
   */
  async intent(caller: Caller, intent: Intent & { expect?: Expectation }): Promise<IntentResult & { verification?: Verification }> {
    const started = this.now()
    const refused = (error: unknown): IntentResult => {
      const refusal = error instanceof ScreenRefusal ? error : new ScreenRefusal('bad_request', error instanceof Error ? error.message : String(error))
      return { ok: false, verb: intent.verb, triedBackends: [], attempts: [], skipped: [], elapsedMs: this.now() - started, error: refusal.toJSON() }
    }
    let info: WindowInfo
    let lease: Lease
    let routed: Intent
    let verify: (() => Promise<Verification>) | undefined
    try {
      info = await this.windowInfo(intent.window)
      // Nothing an intent does is allowed here: say so once instead of once per route.
      const classes: ActionClass[] = this.actClass(info, false) === 'act.sensitive' ? ['act.sensitive'] : ['act.background', 'act.foreground']
      const verdicts = classes.map(actionClass => this.policy.evaluate({ caller, actionClass, bundle: info.bundle, ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false }))
      if (verdicts.every(v => v.effect === 'deny')) await this.authorize(caller, classes[0]!, info)
      routed = this.withPoints(intent, info, caller)
      lease = await this.lease(caller, intent.window)
      if (intent.expect !== undefined) verify = await this.prepareVerification(caller, info, intent.expect, 'target' in intent ? intent.target : undefined)
    } catch (error) {
      const result = refused(error)
      // A prompt only a person can clear is named even when nothing was attempted.
      const blocker = await this.blockerNow(Number.isInteger(intent.window) ? intent.window : undefined)
      if (blocker) result.blocker = blocker
      this.record('intent.result', caller, { effect: 'refused', reason: this.policy.requiresFacts ? result.error?.code : result.error?.message, detail: { verb: intent.verb, window: intent.window, code: result.error?.code } })
      return result
    }
    const guarded = this.policy.requiresFacts
    let routeForeground = false
    let guardedLeave: LeaveForeground | undefined
    const describe = guarded ? intent.verb : describeIntent(intent, info.app ?? info.title ?? `window ${intent.window}`)
    // The pictures this intent aims by are checked again each time a route waited for a person: what the owner did
    // to the window meanwhile makes them stale. The points were made from them once, above, and stay as they are.
    // Its own scrolling does not end it: the pictures that marks are stale for the calls after this one.
    // Another size makes them stale too: an intent that aims by a picture has the window read again after each
    // wait, and `current` is the window as last read.
    const own = new Set<string>()
    const aims = intent as { target?: unknown; from?: unknown; to?: unknown; container?: unknown }
    const pictures = [aims.target, aims.from, aims.to, aims.container].some(t => isObject(t) && 'shotPoint' in t)
    let current = info
    const stillGood = (): void => { this.withPoints(intent, current, caller, own) }
    const ctx: CheckedRoute = {
      guarded, verify, systemChrome: info.systemChrome, lease: lease.id, frame: info.frame,
      scrolled: () => { for (const id of this.shots.noteScroll(intent.window, caller.id)) own.add(id) },
      gate: async step => {
        const foreground = isForegroundStep(step)
        routeForeground = foreground
        if (guarded) this.preflight(caller, info, foreground)
        if (step.startsWith('vla')) await this.authorize(caller, 'observe.pixels', info)
        else if (step !== 'cdp') await this.authorize(caller, 'observe.ax', info)
        if (!guarded) {
          // The window's lease, or the route before this one, may have been waited for. A reading of the window that
          // is still fresh is used as it is.
          if (pictures) current = await this.windowInfo(intent.window)
          // Before a person is asked, as for an act, and again after the answer, against the window as it is then.
          let asked = false
          await this.authorize(caller, this.actClass(info, foreground), info, describe, undefined, () => { stillGood(); asked = true })
          if (asked && pictures) current = await this.windowAgain(intent.window)
          stillGood()
        }
        await this.announce(lease)
        if (!foreground) return undefined
        // A foreground route may also put the app that was in front back, which only the foreground lease covers.
        const taken = !guarded && !this.leases.holds('foreground', caller.id)
        const leave = guarded ? undefined : await this.enterForeground(caller, describe, held => { ctx.foregroundLease = held.id })
        // The helper may have asked the owner for the foreground. A picture that went stale meanwhile, or a window
        // that has another size now, gives it back.
        try {
          if (taken && pictures) current = await this.windowAgain(intent.window)
          stillGood()
        } catch (error) { ctx.foregroundLease = undefined; await leave?.(); throw error }
        return async receipt => {
          ctx.foregroundLease = undefined
          const restored = await (leave ?? guardedLeave)?.()
          guardedLeave = undefined
          if (step === 'vla+foreground') {
            receipt.detail ??= { tookFocus: false, focusRestored: null }
            noteVlaHandback(receipt.detail.vla ?? [], restored, receipt.detail)
          } else if (restored !== undefined) {
            receipt.detail = { ...receipt.detail, focusRestored: restored }
          }
        }
      },
    }
    // Use the same native routes with a per-call delivery guard. Opaque CDP and model
    // operations cannot bind their next input to the target that was approved.
    if (guarded && (!this.registry.helper || info.window < 0)) {
      return refused(new ScreenRefusal('policy_denied', 'Target policy requires native actions'))
    }
    const router = guarded ? new IntentRouter(new CapabilityRegistry({
      surface: this.registry.surface,
      helper: guardedHelper(this.requireHelper(), info, async facts => {
        await this.authorizeTarget(caller, info, facts, routeForeground)
        // As for an act: stale after the answer is refused before the foreground is asked for.
        stillGood()
        await this.announce(lease)
        if (routeForeground && !guardedLeave) {
          guardedLeave = await this.enterForeground(caller, describe, held => { ctx.foregroundLease = held.id })
        }
        stillGood()
      }),
    }), { now: this.options.now }) : this.router
    const result = await router.run(routed, ctx)
    // A failed intent says nothing about its point and uses nothing up: the hint is for input that went through.
    const hint = result.ok ? this.pointHint(caller, current, [aims.target, aims.from, aims.to, aims.container]) : undefined
    if (hint) result.hint = hint
    // The router already checked a failed plan. Successful actions and refusals before planning need one check too.
    if (!result.blocker && (result.ok || (!result.attempts.length && !result.skipped.length))) {
      const blocker = await this.blockerNow(intent.window)
      if (blocker) result.blocker = blocker
    }
    this.leases.touch(intent.window)
    this.record('intent.result', caller, {
      ...(info.bundle ? { bundle: info.bundle } : {}), effect: result.ok ? 'ok' : 'failed',
      ...(result.error ? { reason: guarded ? result.error.code : result.error.message } : {}),
      detail: { verb: intent.verb, window: intent.window, backendUsed: result.backendUsed, triedBackends: result.triedBackends, elapsedMs: result.elapsedMs, ...(result.blocker ? { blocker: result.blocker.kind } : {}) },
    })
    return result
  }

  private withPoints(intent: Intent, info: WindowInfo, caller: Caller, own?: ReadonlySet<string>): Intent {
    switch (intent.verb) {
      case 'click': case 'set_field': return { ...intent, target: this.spec(intent.target, info, caller, own) }
      case 'drag': return { ...intent, from: this.spec(intent.from, info, caller, own), to: this.spec(intent.to, info, caller, own) }
      case 'scroll_until': return intent.container !== undefined ? { ...intent, container: this.spec(intent.container, info, caller, own) } : intent
      default: return intent
    }
  }

  // Health

  /** What works right now, what is in the way, and who holds what. Reads no screen content, so it needs no caller. */
  async health(options: { force?: boolean } = {}): Promise<SessionHealth> {
    const backends = await this.registry.health(options)
    let blocker: BlockerInfo | undefined
    try { blocker = await this.registry.detectBlocker() } catch { /* nothing to add */ }
    return {
      surface: this.registry.surface, backends, ...(blocker ? { blocker } : {}),
      leases: this.leases.all().map(l => ({ key: l.key, caller: l.caller.name, since: l.since })),
      profile: this.policy.profileFor({ id: '', name: '' }).profile.name,
    }
  }

  /** A blocker on the desktop or on one window's page, if there is one. */
  blocker(window?: number): Promise<BlockerInfo | undefined> { return this.registry.detectBlocker(window) }
}
