/**
 * The base of DesktopSession: its state, the clock, the audit record, policy and authorization, and the per-caller
 * leases, stops and foreground holds every other part goes through.
 */
import { randomUUID } from 'node:crypto'
import { CONNECTION_LOST } from '../capabilities/helper-port.ts'
import type { TextRow } from '../capabilities/helper-port.ts'
import { CapabilityRegistry } from '../capabilities/registry.ts'
import { blockerFromWindow } from '../capabilities/types.ts'
import type { BlockerInfo } from '../capabilities/types.ts'
import { Leases, leaseLabel, listedAs, shownName } from '../leases.ts'
import type { EndReason, Lease, LeaseKey } from '../leases.ts'
import { PagePictures } from '../page-pictures.ts'
import { PolicyEngine, isActClass, refusalFor } from '../policy/index.ts'
import type { ActionClass, PolicyRequest, TargetFacts } from '../policy/index.ts'
import { Shots } from '../shots.ts'
import { ScreenRefusal, auditCaller } from '../types.ts'
import type { AuditSink, Caller, PageDialog, WindowInfo } from '../types.ts'
import { IntentRouter } from './router.ts'
import { CURSOR_DOWN_MS, FRONT_NOT_SAID, GATED_PROMPT_BUNDLES, HELPER_LEASE_MS, InitialFocusRefusal, LEASE_GONE, SENSITIVE_BUNDLES, USED_WINDOWS_MAX, allStopped, calls, cancelledCall, givenBackUnderCall, heldByAnotherClient, sleep, stopHoldsBatch, stopIsOver, stopRefuses, unidentified, wentOut } from './session-support.ts'
import type { Call, Described, ForegroundHold, HandbackFields, KeptOutline, LateFocus, LeaveForeground, SessionActRequest, SessionActResult, SessionHealth, SessionOptions, Verification } from './session-types.ts'

export abstract class SessionCore {
  readonly registry: CapabilityRegistry
  readonly policy: PolicyEngine
  readonly leases: Leases
  readonly shots: Shots
  readonly router: IntentRouter
  protected audit?: AuditSink
  protected options: SessionOptions
  protected unsubscribeLeases: () => void
  protected clearing = new Map<LeaseKey, { lease: Lease; result: Promise<boolean | undefined> }>()
  protected announced = new Map<string, number>()
  /** The pictures of pages with no window of their own: whose they are, and how long they stay. */
  protected readonly pagePictures = new PagePictures(() => this.now())
  /** Callers the person stopped (Stop on an agent's pill). They get no input until the helper is re-armed. */
  protected stoppedCallers = new Set<string>()
  /** What a watch on the front heard after its act had replied, by caller, until that caller's next reply tells it. */
  protected lateFront = new Map<string, LateFocus>()
  /** The calls running through `during`. */
  protected running = new Set<Call>()
  /** Why each lease that has ended did, and when. */
  protected endings = new WeakMap<Lease, { reason: EndReason; at: number }>()
  /** The leases that the person's stop on their one agent ended, as against a stop of everything. */
  protected agentStops = new WeakSet<Lease>()
  /** How many stops the helper has told of: of everything, and of each agent by its id. A batch counts from where it began (`stopWatch`). */
  protected stopsHeard = { all: 0, agent: new Map<string, number>() }
  /** What the helper said became of focus when it was told to forget a lease. */
  protected handbacks = new WeakMap<Lease, Promise<boolean | undefined>>()
  /** The foreground leases whose end the helper was told of and did not answer: what became of the front is not known. */
  protected unanswered = new WeakSet<Lease>()
  /** The leases that their own caller gave back (`release`, and `end` as `released`), as against one that a call of this session returned unused or was done with. */
  protected givenBack = new WeakSet<Lease>()
  /** The foreground lease each `enterForeground` gave, by the function it returned. */
  protected entered = new WeakMap<LeaveForeground, Lease>()
  protected windowCache = new Map<number, { info: WindowInfo; at: number }>()
  /** Why the helper left the front as it is when a caller's last foreground lease ended, by caller id. */
  protected handbackNotes = new Map<string, string>()
  protected lastUserInput?: number
  /**
   * When the owner last used a window, as far as the helper said: a click, a scroll, a key, or the pointer over it
   * while an agent holds the foreground. A picture from before then is stale. The helper reports this only for a
   * window some agent holds, and only while this session is connected.
   */
  protected usedAt = new Map<number, number>()
  protected watchingSince?: number
  protected unsubscribe?: () => void
  /** What this session gave the helper client to ask before an act that types: see `lastTheKeys`. */
  protected keepLease?: (lease: string, keysMs: number, foreground: boolean) => Promise<void>
  protected sensitive: Set<string>
  /** Prompt apps whose `open` or `quit` is gated, the consent prompts included: see `actionClassFor`. */
  protected gatedPrompts: Set<string>
  protected localDecisionBundles: Set<string>
  /** Last full-window frameHash seen per `${callerId}:${window}` for change-gated looks and decisions. */
  protected lastFrameHash = new Map<string, string>()
  /** Cached Vision OCR lines keyed by `${callerId}:${window}` and invalidated whenever `frameHash` or `generation` changes. */
  protected ocrCache = new Map<string, { frameHash: string; generation?: number; lines: TextRow[] }>()
  /** Monotonic fence bumped per window (and globally via `globalDecisionFence`) on stop, window change, or scroll. */
  protected decisionFences = new Map<number, number>()
  protected globalDecisionFence = 0
  /**
   * The last outline each caller was given of a window, by caller id and window: what `changed` compares with. At
   * most `OUTLINES_PER_CALLER` a caller and `OUTLINE_CALLERS` callers, the one given longest ago going first. One
   * goes when its window is found closed, when the caller's lease on the window ends (unless a call that sent
   * nothing gives it back), and when the caller ends. It is in memory only.
   */
  protected outlines = new Map<string, Map<number, KeptOutline>>()
  /**
   * Last authorized AX ref identities shown to each caller per window, keyed by `${callerId}\n${window}`.
   * Used strictly for safe stale-ref auto-re-resolve when the first action was definitely unsent.
   */
  protected seenRefs = new Map<string, Map<string, { role: string; label: string; titleBar?: boolean; secure?: boolean }>>()
  protected unsubscribeOutlines: (() => void)[]
  /** Callers inside `withForegroundHold`: how deep, the pictures taken meanwhile, and whether the hold took the foreground lease and so gives it back. */
  protected foregroundHolds = new Map<string, ForegroundHold>()
  /** Caller and window pairs that were told a bare point may be a pixel of a picture. Said once each. */
  protected hintedFor = new Set<string>()
  /** Dialogs that a caller's leaving left open, or passed over, with the callers it was so for: looked at once for each (leaveDialogs). */
  protected leftOpen = new WeakMap<PageDialog, Set<string>>()
  /** Dialogs that opened on a page under an act of this session that sent input, to the page or to its window. */
  protected raisedByAct = new WeakSet<PageDialog>()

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
    this.unsubscribeLeases = this.leases.onEnd((lease, reason) => { this.endings.set(lease, { reason, at: this.now() }); this.forgetHelperLease(lease) })
    this.unsubscribeOutlines = [
      // A lease that a refused call took for itself and gives back unused takes no outline with it: the call did
      // nothing in the window, and its caller has what it had before the call.
      this.leases.onEnd((lease, _reason, unused) => { if (lease.key !== 'foreground' && !unused) this.dropOutline(lease.caller.id, lease.key) }),
      this.leases.onCallerEnd(caller => { this.outlines.delete(caller) }),
    ]
    this.shots = options.shots ?? new Shots({ ...(options.shotsPath ? { path: options.shotsPath } : {}), ...(options.now ? { now: options.now } : {}) })
    this.router = options.router ?? new IntentRouter(this.registry, options.now ? { now: options.now } : {})
    this.sensitive = new Set((options.sensitiveBundles ?? SENSITIVE_BUNDLES).map(b => b.toLowerCase()))
    this.gatedPrompts = new Set((options.gatedPromptBundles ?? GATED_PROMPT_BUNDLES).map(b => b.toLowerCase()))
    this.localDecisionBundles = new Set((options.localDecisionBundles ?? []).map(b => b.toLowerCase()))
    const helper = this.registry.helper
    if (helper) {
      helper.hiddenBundles = this.policy.hiddenBundles()
      helper.visibleBundles = this.policy.visibleBundles()
      // A preference that is on by default: only an explicit `false`, here or in the policy file, switches it off.
      if (options.systemChrome !== undefined) helper.systemChrome = options.systemChrome
      else if (!this.policy.systemChrome) helper.systemChrome = false
      this.keepLease = (lease, keysMs, foreground) => this.lastTheKeys(lease, keysMs, foreground)
      helper.keepLease = this.keepLease
      this.unsubscribe = helper.port.onEvent(event => {
        if (event.event === 'user_input') {
          this.lastUserInput = this.now()
          if (typeof event.window === 'number') {
            this.usedAt.delete(event.window)
            this.usedAt.set(event.window, this.lastUserInput)
            if (this.usedAt.size > USED_WINDOWS_MAX) this.usedAt.delete(this.usedAt.keys().next().value!)
            this.bumpDecisionFence(event.window)
          }
        }
        if (event.event === 'window_changed' && typeof event.window === 'number') {
          this.windowCache.delete(event.window)
          this.bumpDecisionFence(event.window)
        }
        // Every stop is counted as it is heard, for a batch that was under way when it came (stopWatch).
        if (event.event === 'stop_key') { this.stopsHeard.all += 1; this.bumpDecisionFence() }
        if (event.event === 'agent_stop' && typeof event.agent === 'string') {
          this.stopsHeard.agent.set(event.agent, (this.stopsHeard.agent.get(event.agent) ?? 0) + 1)
          this.bumpDecisionFence()
        }
        // The person's stop. The helper has dropped these leases. Kept here, they would be announced again.
        if (event.event === 'agent_stop' && typeof event.agent === 'string') {
          this.stoppedCallers.add(event.agent)
          for (const lease of this.leases.endCaller(event.agent, 'stopped')) this.agentStops.add(lease)
        }
        if (event.event === 'stop_key') this.leases.endAll('stopped')
        if (event.event === 'armed' && event.armed !== false) this.stoppedCallers.clear()
        // The helper has dropped what this client held, or was started again and holds nothing. The leases stay with
        // their callers here and are announced again at their next use.
        if (event.event === CONNECTION_LOST) this.announced.clear()
      })
    }
  }

  protected now(): number { return this.options.now?.() ?? Date.now() }
  /**
   * For how long something took, in milliseconds: a clock that only moves forward, so one that is set while a call
   * runs changes nothing. Where the session was given a clock (`options.now`), that one is read, so a test can step it.
   */
  protected elapsedClock(): number { return this.options.now ? this.options.now() : performance.now() }
  protected get idleMs(): number { return this.options.userIdleMs ?? 3_000 }

  /** Stops listening to the helper and gives back every lease. */
  async close(): Promise<void> {
    this.unsubscribe?.()
    const helper = this.registry.helper
    if (helper && helper.keepLease === this.keepLease) helper.keepLease = undefined
    this.leases.endAll('released')
    this.unsubscribeLeases()
    for (const unsubscribe of this.unsubscribeOutlines) unsubscribe()
    this.outlines.clear()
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

  protected record(event: string, caller: Caller, fields: { actionClass?: ActionClass; bundle?: string; effect?: string; reason?: string; detail?: Record<string, unknown> }): void {
    if (!this.audit) return
    try {
      // The trail names the class an act was decided under: sensitive for an app on the list, whichever class its caller names.
      const actionClass = fields.actionClass && this.actionClassFor(fields.actionClass, fields.bundle, event === 'screen.open' || event === 'screen.quit')
      const done = this.audit.record({ at: this.now(), event, caller: auditCaller(caller), ...fields, ...(actionClass ? { actionClass } : {}) })
      if (done instanceof Promise) done.catch(() => {})
    } catch { /* the audit trail never breaks a call */ }
  }

  /**
   * Policy says yes, or this throws the refusal. `approvedEarlier` is one intent's memory of what a person said yes to, so each class is asked about once.
   * `beforeAsking` runs when policy says to ask, before anybody is: what it throws is the refusal, and nobody is asked.
   */
  protected async authorize(caller: Caller, actionClass: ActionClass, info?: WindowInfo, described?: string | Described, facts?: TargetFacts, approvedEarlier?: Set<ActionClass>, beforeAsking?: () => unknown): Promise<void> {
    // A person is not asked about an act on behalf of a caller that is stopped. Reads go on.
    if (isActClass(actionClass)) this.refuseStopped(caller)
    // What is asked for, as one text or as two: the one a person is shown, and the one the decision's line keeps.
    const targetDescription = typeof described === 'string' ? described : described?.shown, kept = typeof described === 'string' ? undefined : described?.kept
    // When the live helper owns foreground handoff prompting, let `lease_set` decide (auto-pass if idle, show the
    // non-activating pill if the user is active) rather than pre-blocking or sleeping idleMs before asking.
    const foregroundHandoff = this.handsOverForeground(actionClass)
    if (actionClass === 'act.foreground' && !foregroundHandoff && this.userActive() === undefined && this.watchingSince !== undefined && !this.options.userActive) {
      // Just connected: watch for input for the idle window instead of guessing either way.
      await sleep(Math.max(0, this.idleMs - (this.now() - this.watchingSince!)))
      // The person may have used that time to stop the caller.
      this.refuseStopped(caller)
    }
    const request: PolicyRequest = {
      ...this.policyRequest(caller, actionClass, info),
      ...(approvedEarlier ? { approvedEarlier } : {}),
      ...(facts ? { facts } : targetDescription ? { targetDescription } : {}),
      ...(!facts && kept !== undefined ? { auditDescription: kept } : {}),
    }
    if (beforeAsking && this.policy.evaluate(request).effect === 'prompt') {
      // One that asks the helper something is waited for. One that does not runs as it did, in the same turn.
      const asked = beforeAsking()
      if (asked instanceof Promise) await asked
    }
    const decision = await this.policy.authorize(request)
    if (decision.effect === 'allow') {
      // A person may have been asked, and takes as long as they take. A yes given after a stop came sends nothing.
      // An act would be refused again where it takes its lease. A read or a write of the clipboard takes none, so
      // this is the last check before the helper is asked for it.
      if (stopRefuses(actionClass)) this.refuseStopped(caller)
      return
    }
    const refusal = refusalFor(decision)
    // An act refused while one of the system's own prompts is up names it, whichever class it was decided under:
    // the lock screen and the authentication sheets are sensitive, and a consent prompt is an ordinary window that
    // is still a person's to notice. Opening or quitting such an app names no window (window 0), so there is no
    // prompt to point at.
    const blocker = info?.window ? blockerFromWindow(info, this.registry.surface) : undefined
    throw blocker ? new ScreenRefusal(refusal.code, refusal.message, { ...(refusal.retryable !== undefined ? { retryable: refusal.retryable } : {}), detail: { ...refusal.detail, blocker } }) : refusal
  }

  /** Whether the helper asks the person for the foreground itself, so that policy lets a foreground act through to it. */
  protected handsOverForeground(actionClass: ActionClass): boolean {
    return actionClass === 'act.foreground' && Boolean(this.registry.helper) && this.options.promptForeground !== false && !this.options.userActive
  }

  /**
   * What policy is asked about a call of this class on this window: the window's own facts (its app, a page held to
   * another app's rule, one of the system's own windows) and what the session knows of the person. `authorize` asks
   * this and a preview asks it too (`previewPolicy`), so the two cannot come apart.
   */
  protected policyRequest(caller: Caller, actionClass: ActionClass, info?: WindowInfo): PolicyRequest {
    const userActive = this.userActive()
    return {
      caller, actionClass,
      ...(info?.bundle ? { bundle: info.bundle } : {}),
      ...unidentified(info),
      ...(info?.systemChrome ? { systemChrome: true } : {}),
      ...(this.handsOverForeground(actionClass) ? { foregroundHandoff: true } : {}),
      ...(userActive !== undefined ? { userActive } : {}),
    }
  }

  /**
   * The class an act on this app is decided under, for a preview as for the act: `act.sensitive` on a sensitive
   * app, whatever was asked. With `gated` it also holds for a prompt app whose `open` or `quit` is gated: a
   * consent prompt is answered as an ordinary window, but dismissing it by quitting its agent stays a person's call.
   */
  actionClassFor(actionClass: ActionClass, bundle?: string, gated = false): ActionClass {
    const lower = bundle?.toLowerCase()
    return isActClass(actionClass) && lower !== undefined && (this.sensitive.has(lower) || (gated && this.gatedPrompts.has(lower))) ? 'act.sensitive' : actionClass
  }

  protected actClass(info: WindowInfo, foreground: boolean, sensitive = false): ActionClass {
    return sensitive ? 'act.sensitive' : this.actionClassFor(foreground ? 'act.foreground' : 'act.background', info.bundle)
  }

  /**
   * Whether the helper may paste for this caller's acts. On its own the helper pastes some text of a `type` or a
   * `set_value`: it stages the text on the general pasteboard, which is the person's. That is the `clipboard` class
   * as much as a clipboard call is, so the caller's effect for the class decides it, as it decides such a call.
   * Anything but `allow` keeps the pasteboard out: the act says `paste: false` and the helper types. Nobody is
   * asked under `prompt`: a paste inside an act is not worth a prompt per typed word, and the text goes by keys.
   */
  protected pasteRule(caller: Caller): { paste?: false } {
    return this.policy.evaluate({ caller, actionClass: 'clipboard' }).effect === 'allow' ? {} : { paste: false }
  }

  /** The hard rule that denies this act whatever a person says and however idle they are, if there is one. Nothing is looked up for it and nobody is asked. */
  protected deniedOutright(caller: Caller, info: WindowInfo, foreground: boolean, sensitive = false): ReturnType<PolicyEngine['evaluate']> | undefined {
    const classes = new Set<ActionClass>([foreground ? 'act.foreground' : 'act.background', this.actClass(info, foreground, sensitive)])
    for (const actionClass of classes) {
      const decision = this.policy.evaluate({ caller, actionClass, bundle: info.bundle, ...unidentified(info), systemChrome: info.systemChrome, userActive: false })
      if (decision.effect === 'deny') return decision
    }
    return undefined
  }

  /** Reject hard rules before any AX lookup. Prompts wait for the actual resolved target. */
  protected preflight(caller: Caller, info: WindowInfo, foreground: boolean, sensitive = false) {
    const denied = this.deniedOutright(caller, info, foreground, sensitive)
    if (denied) throw refusalFor(denied)
  }

  protected async authorizeTarget(caller: Caller, info: WindowInfo, facts: TargetFacts, foreground: boolean, sensitive = false) {
    const actionClass = this.actClass(info, foreground, sensitive || facts.secure || facts.destination?.secure)
    if (actionClass === 'act.sensitive') {
      await this.authorize(caller, foreground ? 'act.foreground' : 'act.background', info, undefined, facts)
    }
    await this.authorize(caller, actionClass, info, undefined, facts)
  }

  protected unsupportedTarget(): never {
    throw new ScreenRefusal('policy_denied', 'Target policy requires a native action with live facts')
  }

  // Windows

  /** Whether macOS's own windows are listed and driven: the helper's setting when there is one, else the option or the policy. */
  get systemChrome(): boolean { return this.registry.helper?.systemChrome ?? this.options.systemChrome ?? this.policy.systemChrome }

  /** Whether this session takes a picture after every act and every intent, asked for or not (`SessionOptions.afterShot`). */
  get afterShots(): boolean { return this.options.afterShot === true }

  /**
   * A hold on the foreground keeps every other caller and client from input that takes the front, so it is for a
   * caller that could send such input: one whose profile denies every act in the foreground (a profile that only
   * looks) is refused as that act would be. No app is named, so the profile alone decides: what it says of an act in
   * front whatever the app is, and of an act on a sensitive app, which is a class of its own in front too. Nobody is
   * asked, and the denial is recorded as the one an act in front would get.
   */
  protected refuseForegroundHold(caller: Caller): void {
    if (this.policy.profileFor(caller).profile.effects['act.sensitive'] !== 'deny') return
    const denial = this.policy.deniedWhateverApp(caller, 'act.foreground', 'hold the foreground')
    if (!denial) return
    const denied = refusalFor(denial)
    throw new ScreenRefusal(denied.code, `${denied.message}. The foreground is held only by a caller that can act in it`, { ...(denied.retryable !== undefined ? { retryable: denied.retryable } : {}), ...(denied.detail ? { detail: denied.detail } : {}) })
  }

  /** The caller's lease on a window, waiting behind whoever holds it. Input calls take it themselves. */
  async lease(caller: Caller, window: LeaseKey, timeoutMs = this.options.leaseTimeoutMs ?? 10_000, reason?: string): Promise<Lease> {
    // Every input takes a lease first, so a stopped caller is refused here whichever way the input would have gone.
    // A one-shot call that takes the foreground gets here before it has spoken to the helper, and asks it first.
    if (this.registry.helper?.port.state().connected === false) await this.refuseStoppedOnceAsked(caller)
    else this.refuseStopped(caller)
    const call = calls.getStore()
    // A cancelled call does not go on waiting in line, and one that was stopped while it waited hears the same as any other.
    const lease = await this.leases.acquire(window, caller, timeoutMs, call?.cancelled).catch(error => { this.refuseStopped(caller); throw error })
    // The holder is about to use its lease, and it goes on resting on it for as long as the call this is part of runs.
    this.inUse(lease)
    call?.leases.add(lease)
    try { await this.announce(lease, reason) } catch (error) {
      if (this.leases.returnUnused(lease)) await this.handbacks.get(lease)
      throw this.explain(caller, error, lease)
    }
    return lease
  }
  /**
   * Gives a lease back at its caller's word. A call of the same caller that is using the lease ends there, and says
   * so (`givenBackUnder`). Resolves to what the helper said became of focus, for the foreground.
   */
  release(caller: Caller, window: LeaseKey): Promise<boolean | undefined> {
    return this.letGo(caller, window, true)
  }
  /**
   * Gives back a lease that a call of this session has no more use for: the foreground that an act or a batch took
   * for itself, the lease of a window that the call closed. Resolves as `release` does. No caller said that it is
   * done with it, so no call is told that (`said`).
   */
  protected letGo(caller: Caller, window: LeaseKey, said = false): Promise<boolean | undefined> {
    const released = this.leases.release(window, caller.id)
    if (said) this.givenBack.add(released)
    return this.handbacks.get(released) ?? Promise.resolve(undefined)
  }
  /**
   * A call that was refused before any of its input went out did nothing in its window, so a lease it took for
   * itself is given back, and the helper is told before the refusal is returned: the caller holds what it held
   * before the call, including any hold shared with a concurrent call. A call that sent input, or may
   * have, keeps the window, so that its caller can look at what the input left. So does a call its client
   * cancelled: it keeps what it took, as `during` says.
   */
  protected async giveBack(caller: Caller, lease: Lease): Promise<void> {
    if (this.stopOf(caller) || !this.leases.returnUnused(lease)) return
    await this.handbacks.get(lease)
  }
  /**
   * The refusal for a caller that may send nothing now: the person stopped it, or its client cancelled this call.
   * The person's stop is said before the client's cancel, the stop key as a stop on the agent: a call that both
   * ended is told what the same call would be told if it were made again, and not that it can be. The stop key
   * is what a helper that is there says, as for a call that was not cancelled (refuseStopped).
   */
  protected stopOf(caller: Caller): ScreenRefusal | undefined {
    if (this.stoppedCallers.has(caller.id)) {
      return new ScreenRefusal('stopped', `The user stopped ${caller.name}. It sends no input until the user re-arms screen control or this client is restarted`, { retryable: false, detail: { reason: 'agent_stopped' } })
    }
    if (!calls.getStore()?.cancelled?.aborted) return undefined
    const helper = this.registry.helper?.port.state()
    return helper?.connected && helper.hello?.armed === false ? allStopped() : cancelledCall()
  }
  /**
   * Refuses a caller that may change nothing now: the person stopped it, its client cancelled this call, or the
   * helper this session is connected to says that everything is stopped. Everything that changes something asks
   * this before anything else, and `authorize` asks it again before a person is asked, for a stop that came in
   * the meantime: nobody is asked to approve what a stop refuses. It asks once more when the person has said yes,
   * for a stop that came while they were asked. The helper is asked nothing here. A stop this client has not heard
   * of is the helper's to refuse, when the input reaches it.
   */
  protected refuseStopped(caller: Caller): void {
    const stop = this.stopOf(caller)
    if (stop) throw stop
    const helper = this.registry.helper?.port.state()
    if (helper?.connected && helper.hello?.armed === false) throw allStopped()
  }
  /**
   * `refuseStopped` for a call that gets to a person, or to the helper's own refusal, before this process has
   * spoken to the helper, as a one-shot command does: the clipboard, which a person is asked about, and a lease,
   * which the helper refuses in its own words with no reason. A helper that is not connected to yet is asked for
   * its hello first, which says whether everything is stopped. One that cannot be reached has no stop to keep, and
   * what is asked of it next fails as it did. Whether the screen is locked is the helper's to say for these, since
   * they pass through it.
   */
  protected async refuseStoppedOnceAsked(caller: Caller): Promise<void> {
    this.refuseStopped(caller)
    const port = this.registry.helper?.port
    if (!port || port.state().connected) return
    await port.connect?.().catch(() => false)
    // Stopped or cancelled while it connected, or the hello says that everything is stopped.
    this.refuseStopped(caller)
  }
  /** Why input under these leases is over, when the person's stop, the client's cancel or the foreground limit ended it. */
  protected whyEnded(caller: Caller, leases: (Lease | undefined)[]): ScreenRefusal | undefined {
    const stop = this.stopOf(caller)
    if (stop) return stop
    const ended = leases.flatMap(lease => { const end = lease && this.endings.get(lease); return lease && end ? [{ lease, ...end }] : [] })
    const stopped = ended.find(end => end.reason === 'stopped')
    if (stopped) {
      // The caller is not stopped now, or `stopOf` had said so. While the helper says that everything is stopped,
      // that is what the caller is told, whichever stop ended the lease: a stop on its agent may have been armed
      // away and the stop key pressed since, and nothing can be taken again before the person re-arms.
      const armed = this.registry.helper?.port.state().hello?.armed
      if (armed === false) return allStopped()
      // A stop on its agent that ended a lease is over then, and so is a stop of everything once the helper says it
      // is armed: the lease stays ended, by the stop it was.
      const onAgent = this.agentStops.has(stopped.lease)
      return onAgent || armed === true ? stopIsOver(caller, onAgent) : allStopped()
    }
    const limit = ended.find(end => end.lease.key === 'foreground' && end.reason === 'expired')
    if (!limit) return undefined
    const heldMs = limit.at - limit.lease.renewed
    return new ScreenRefusal('not_held', `The foreground was held for its limit of ${Math.round(heldMs / 1000)} s and has been given back, which ended the input under it. Look at what that input left, then do the rest in another, shorter hold`, { retryable: false, detail: { reason: 'foreground_limit', heldMs } })
  }
  /**
   * A watch on the person's stops, for a batch whose steps take their leases one at a time: a stop ends the lease
   * of the step that ran, and the next step would take a new one once the person has re-armed. What this returns is
   * asked before each step that would change something. It says nothing until a stop has reached the batch: the
   * helper told of one since the watch began (the stop key, or Stop on the caller's agent), or `told` says that a
   * step of the batch was refused for one, which is how a stop is heard that came before this client was connected.
   * From then on it gives the refusal for every such step, re-armed or not: what any call is told while a stop
   * holds, and which stop it was once that is over. So a stop holds what was under way when it came, as the helper
   * has it for a request of its own.
   */
  stopWatch(caller: Caller): (told?: boolean) => ScreenRefusal | undefined {
    const all = this.stopsHeard.all, own = this.stopsHeard.agent.get(caller.id) ?? 0
    // With no stop heard since, a step was refused for the one that was on when the batch began.
    const stopped = this.stoppedCallers.has(caller.id)
    return (told = false) => {
      const onAgent = (this.stopsHeard.agent.get(caller.id) ?? 0) !== own
      if (!told && !onAgent && this.stopsHeard.all === all) return undefined
      const holds = this.stopOf(caller)
      if (holds) return holds
      // While the helper says that everything is stopped, that is what the caller is told, whichever stop it was. A
      // stop of everything is over once the helper says that it is armed, as for a lease a stop ended (whyEnded).
      const armed = this.registry.helper?.port.state().hello?.armed
      const agent = onAgent || (stopped && this.stopsHeard.all === all)
      return armed === false || (!agent && armed !== true) ? allStopped() : stopHoldsBatch(caller, agent)
    }
  }
  /**
   * The helper ends input in flight when the lease it runs under ends, and says `not_leased`; this session says
   * `not_held` of a lease that has gone. When the person's stop, the client's cancel or the foreground limit ended
   * it, the caller is told that instead, with whatever the refusal said had already been delivered. While everything
   * is stopped the helper refuses as `stopped` in its own words, with no reason: a client that has heard of the stop
   * by then says it as that stop too.
   */
  protected explain(caller: Caller, error: unknown, ...leases: (Lease | undefined)[]): unknown {
    if (!(error instanceof ScreenRefusal)) return error
    const why = this.endedBy(caller, error, leases)
    if (!why) return error
    // A call that its client cancelled says of itself that it can be made again. Not once the refusal counts input
    // of it that went out: the same call would send that input a second time.
    const retryable = why.retryable === true && wentOut(error.detail) ? false : why.retryable
    return new ScreenRefusal(why.code, why.message, { ...(retryable !== undefined ? { retryable } : {}), detail: { ...error.detail, ...why.detail } })
  }
  /**
   * The caller's own release, for a call of the same caller that was using one of these leases: it said that it is
   * done with the window, the foreground or everything. The helper ends input in flight under a lease it is told to
   * forget, and says only `not_leased`. Asked after `whyEnded`: a stop, a cancel and the limit are said first.
   */
  protected givenBackUnder(leases: (Lease | undefined)[]): ScreenRefusal | undefined {
    const back = leases.find(lease => lease && this.givenBack.has(lease))
    return back ? givenBackUnderCall(back.key) : undefined
  }
  /**
   * What ends input to a page under `lease`, asked before each piece of it is written (`untilStopped`): what
   * `whyEnded` knows, the caller's own release, and after those any other end of the lease. Input to a page goes
   * past the helper, which is what ends input in flight in a window when its lease ends, so nothing else ends it on
   * a page. Once the lease is gone another caller may have the page, and what this call wrote next would go between
   * that caller's input.
   */
  protected pageInputEnded(caller: Caller, lease: Lease): ScreenRefusal | undefined {
    const why = this.whyEnded(caller, [lease]) ?? this.givenBackUnder([lease])
    if (why || this.leases.get(lease.key) === lease) return why
    const ended = this.endings.get(lease)?.reason
    return new ScreenRefusal('not_held', `This caller no longer holds ${leaseLabel(lease.key)}: its lease ended while this call was using it, which ended the call there. Look at what it left before sending more`,
      { retryable: true, detail: { reason: 'lease_ended', ...(ended ? { ended } : {}) } })
  }
  /**
   * What a refusal of input is said as instead, by `explain` and for an intent, which answers with its refusal and
   * throws none: nothing for a refusal that is neither the helper's `not_leased`, this session's `not_held` nor the
   * helper's bare `stopped`, and nothing when no stop, cancel or foreground limit is known to have ended the input.
   */
  protected endedBy(caller: Caller, refused: { code: string; detail?: { reason?: unknown } | undefined }, leases: (Lease | undefined)[]): ScreenRefusal | undefined {
    const bare = refused.code === 'stopped' && refused.detail?.reason === undefined
    if (!bare && refused.code !== 'not_leased' && refused.code !== 'not_held') return undefined
    // Said already, by this session: in place of input to a page, with what went out before it (`sentPartWay`), or
    // of a wait in line that its caller took back (`withdrawn`). It is not said a second time, as a lease that was
    // in use and without those.
    if (LEASE_GONE.has(refused.detail?.reason)) return undefined
    const ended = this.whyEnded(caller, leases) ?? this.givenBackUnder(leases)
    // A refusal that is a stop already is explained by a stop only: the foreground limit is not what the helper said.
    return !bare ? ended : ended?.code === 'stopped' ? ended : this.registry.helper?.port.state().hello?.armed === false ? allStopped() : undefined
  }
  /**
   * A check that could not be made because the hold on its window had ended (`not_held`) is said as the stop that
   * ended the hold, where one did: an act and an intent answer `inconclusive` for a check that was not made, and
   * that names the stop nowhere. The input had gone out before the check began, so this is never a call to make
   * again, and the sentence says what was delivered and that its `expect` was not checked, which `detail.expect`
   * says as data. A hold that ended any other way stays a check that was not made. So does a cancel, which ends
   * the wait for a check itself and leaves the hold as it was. A check that was made is told as it was found.
   */
  protected stoppedBeforeCheck(caller: Caller, verification: Verification | undefined, what: string, how: string, lease: Lease): ScreenRefusal | undefined {
    if (verification?.reason !== 'not_held') return undefined
    const stop = this.whyEnded(caller, [lease])
    if (!stop || stop.detail?.reason === 'cancelled') return undefined
    return new ScreenRefusal('stopped', `${stop.message}. The ${what} had been delivered by ${how} before the stop and its expect was not checked: read the window before sending more input`,
      { retryable: false, detail: { ...stop.detail, expect: 'not_checked' } })
  }
  /** Gives back everything a caller holds: its session ended. */
  async end(caller: Caller, reason: Extract<EndReason, 'caller_ended' | 'released'> = 'caller_ended'): Promise<{ released: number; focusRestored?: boolean }> {
    // Or the caller said that it is done, with a release that names no window: `reason` is then `released`, as for
    // a release that names one. What the caller waits for is withdrawn, and the leases end at once. This resolves
    // when the helper has been told of each, to how many there were and, where the foreground was one of them, to
    // what the helper said became of focus.
    const ended = this.leases.endCaller(caller.id, reason)
    // A call of the caller's own that is using one of them ends there, and says so (`givenBackUnder`).
    if (reason === 'released') for (const lease of ended) this.givenBack.add(lease)
    const said = await Promise.all(ended.map(lease => this.handbacks.get(lease)))
    // After a window is given back the helper leaves the caller's cursor and its name on screen for a while, since
    // a caller often comes back to the window. One that gives back everything is done, so both are taken down at
    // once.
    // A command that is a process of its own has not spoken to the helper when its caller says that it is done,
    // and the cursor an earlier command left up is that caller's too: the helper is asked for it.
    await this.cursorDown(caller, reason === 'released')
    const front = ended.findIndex(lease => lease.key === 'foreground')
    const focusRestored = front < 0 ? undefined : said[front]
    return { released: ended.length, ...(focusRestored !== undefined ? { focusRestored } : {}) }
  }
  /**
   * Takes a caller's cursor and its name off the screen now, where the helper would leave them a while longer. The
   * helper keeps one cursor for a caller's id, whichever client works under it. So it stays up while a window is
   * still held under that id: by another client that was given the same name, or by a call of this caller that took
   * a window meanwhile. A helper that cannot list its windows now, or does not know the request, leaves the cursor
   * to go as it did, a little later, and so does one that takes longer than `CURSOR_DOWN_MS` over either. Never
   * throws.
   *
   * `connect`: the caller said that it is done, so a helper this session has not spoken to yet is asked too.
   * Otherwise only a helper this session is connected to can have anything of the caller's on screen.
   */
  protected async cursorDown(caller: Caller, connect = false): Promise<void> {
    const helper = this.registry.helper
    if (!helper) return
    try {
      if (!helper.port.state().connected && !(connect && await helper.port.connect?.())) return
      const listed = listedAs(caller)
      if ((await helper.windows({ timeoutMs: CURSOR_DOWN_MS })).some(window => window.heldBy === listed)) return
      await helper.request('cursor', { agent: caller.id, visible: false }, CURSOR_DOWN_MS)
    } catch { /* it goes a little later */ }
  }
  /**
   * A lease in use is not idle, and a window's term starts again while nobody waits for it. So a sweep on a tick
   * never ends a lease under the input it was taken for. The foreground keeps its cap.
   */
  protected inUse(lease: Lease): void {
    this.leases.touch(lease.key)
    if (lease.key !== 'foreground' && !this.leases.waiting(lease.key).length) this.leases.renew(lease.key, lease.caller.id)
  }
  /**
   * Runs one call for a host that sweeps on a tick or whose clients cancel calls.
   *
   * A lease the call takes or uses is in use until the call returns, whichever window its later steps go to: a
   * batch that opened a window and works in it still rests on the window it opened it from. The idle minute of
   * those leases starts when the call returns.
   *
   * When `cancelled` aborts, this call ends and no other: its waits return, the helper ends the input it has in
   * flight for it, and whatever it tries to send next is refused as `stopped`. The caller keeps its leases, and its
   * other calls go on. A call started inside this one is part of it: it ends with this one, and with a signal of
   * its own it can also be ended alone.
   */
  async during<T>(run: () => Promise<T>, cancelled?: AbortSignal): Promise<T> {
    const outer = calls.getStore()
    if (outer && (!cancelled || outer.cancelled === cancelled)) return run()
    const signal = cancelled && outer?.cancelled ? AbortSignal.any([outer.cancelled, cancelled]) : cancelled
    const call: Call = { leases: new Set(), ...(signal ? { cancelled: signal } : {}), ...(outer ? { within: outer } : {}) }
    const interrupt = () => this.interrupt(call)
    signal?.addEventListener('abort', interrupt, { once: true })
    this.running.add(call)
    try { return await calls.run(call, run) } finally {
      this.running.delete(call)
      signal?.removeEventListener('abort', interrupt)
      for (const lease of call.leases) {
        if (this.leases.get(lease.key) === lease) this.leases.touch(lease.key)
        // The call this one was part of goes on resting on what it used.
        outer?.leases.add(lease)
      }
    }
  }
  /**
   * The helper ends input that is in flight under a lease it no longer has, so it is told to forget what a
   * cancelled call was using. The leases stay with the caller here and are announced again at their next use. One
   * that another running call is using is left alone: that call's input would end with it.
   */
  protected interrupt(call: Call): void {
    const own = new Set<Call>()
    for (let part: Call | undefined = call; part; part = part.within) own.add(part)
    for (const lease of call.leases) {
      if (this.leases.get(lease.key) !== lease) continue
      if ([...this.running].some(other => !own.has(other) && other.leases.has(lease))) continue
      this.forgetHelperLease(lease)
    }
  }
  /** Ends idle and expired leases. Call on a tick. What a call running through `during` has used is in use. */
  sweep(): void {
    for (const call of this.running) for (const lease of call.leases) if (this.leases.get(lease.key) === lease) this.inUse(lease)
    this.leases.sweep(); this.shots.prune(this.now())
  }

  /**
   * The helper checks input against its own lease table, so it is told about ours, for a minute at a time. `keysMs`
   * is what the keys of the act about to go under the lease may take: the lease is told to last that much longer.
   */
  protected async announce(lease: Lease, reason?: string, keysMs = 0): Promise<void> {
    const call = calls.getStore()
    if (call?.cancelled?.aborted) throw cancelledCall()
    const helper = this.registry.helper
    if (!helper || (typeof lease.key === 'number' && lease.key < 0)) return
    // Do not race the preceding holder's handback, which can still be restoring focus.
    const pending = this.clearing.get(lease.key)
    if (pending) await pending.result
    if (this.leases.get(lease.key) !== lease) throw new ScreenRefusal('not_held', 'the lease ended before the helper could grant it')
    const now = this.now()
    if ((this.announced.get(lease.id) ?? 0) > now + HELPER_LEASE_MS / 3 + keysMs) return
    const expires = now + HELPER_LEASE_MS + keysMs
    // The foreground is the person's: the helper may ask them first, and shows them why it is wanted.
    const foreground = { foreground: true, ...(reason ? { reason } : {}), ...(this.options.promptForeground !== undefined ? { promptForeground: this.options.promptForeground } : {}) }
    try {
      await helper.leaseSet({ lease: lease.id, agent: lease.caller, expires, ...(lease.key === 'foreground' ? foreground : { window: lease.key }) })
    } catch (error) {
      if (error instanceof ScreenRefusal && error.code === 'timeout' && error.detail?.helper !== true) {
        // The grant may already be installed. Remember it for cleanup, never as permission to send input.
        // A parallel acquisition may have succeeded, in which case its expiry and claim still stand.
        if (!this.announced.has(lease.id)) this.announced.set(lease.id, 0)
        if (this.leases.get(lease.key) !== lease) this.forgetHelperLease(lease)
      }
      const busy = heldByAnotherClient(error)
      if (!busy) throw error
      // The helper decides between clients. A window, or the foreground, that it gave to another one is not held here either.
      if (this.leases.get(lease.key) === lease) this.leases.end(lease.key, 'revoked')
      throw busy
    }
    this.announced.set(lease.id, expires)
    // Cancelled while the helper was being told: nothing may go out under what it was just given.
    if (call?.cancelled?.aborted) { this.interrupt(call); throw cancelledCall() }
    if (this.leases.get(lease.key) !== lease) {
      this.forgetHelperLease(lease)
      throw new ScreenRefusal('not_held', 'the lease ended while waiting for the helper')
    }
  }

  /**
   * A long text typed by keys can take longer than the helper's copy of a lease has left, and the helper stops at
   * the next key once that has run out: the act ends as `not_leased` with part of the text typed. So before such
   * an act the helper is told again about the lease the act names, to last the keys (HelperClient.keepLease), and
   * for an act in front about the caller's foreground lease too, which input in front needs as well. Whoever sent
   * the act has told the helper about both already, so this renews them and asks nobody.
   */
  protected async lastTheKeys(id: string, keysMs: number, foreground: boolean): Promise<void> {
    const lease = this.leases.all().find(held => held.id === id)
    if (!lease) return
    await this.announce(lease, undefined, keysMs)
    const front = foreground ? this.leases.heldBy(lease.caller.id).find(held => held.key === 'foreground') : undefined
    if (front) await this.announce(front, undefined, keysMs)
  }

  protected forgetHelperLease(lease: Lease): void {
    if (!this.announced.delete(lease.id) || !this.registry.helper) return
    // The helper says what became of the front as it ends a foreground lease, and nothing of it for one that took
    // nothing. An answer that is late, refused or lost is neither. What became of the front is then not known, and
    // it is said as a front that was not seen to go back, with that reason beside it (`handback`).
    const pending: Promise<boolean | undefined> = this.registry.helper.leaseClear(lease.id).catch(() => {
      if (lease.key !== 'foreground') return undefined
      this.unanswered.add(lease)
      return false
    })
    this.handbacks.set(lease, pending)
    this.clearing.set(lease.key, { lease, result: pending })
    void pending.then(() => { if (this.clearing.get(lease.key)?.result === pending) this.clearing.delete(lease.key) })
    // Registered here, so it has run by the time whoever released the lease reads the answer.
    if (lease.key === 'foreground') void pending.then(() => this.keepHandbackNote(lease))
  }

  protected keepHandbackNote(lease: Lease): void {
    const note = this.unanswered.has(lease) ? FRONT_NOT_SAID : this.registry.helper?.handbackNote(lease.id)
    if (note === undefined) this.handbackNotes.delete(lease.caller.id)
    else this.handbackNotes.set(lease.caller.id, note)
  }

  /**
   * A foreground hand-back as a reply reports it, for the answer `release` just gave `caller`: `focusRestored`, and
   * beside a false the helper's reason when it gave one (`focusNote`). A front left where the app or the person put
   * it is no failure: a command that opens a window of its app's own leaves the keyboard there, and the note says so.
   */
  handback(caller: Caller, restored: boolean): HandbackFields {
    const note = restored ? undefined : this.handbackNotes.get(caller.id)
    return { focusRestored: restored, ...(note !== undefined ? { focusNote: note } : {}) }
  }

  /**
   * The foreground lease for one attempt, with the reason a person is shown. The returned function gives it back
   * unless the caller already held it. A lease the helper refuses (the person said no, another agent has it) is
   * not kept on our side either.
   */
  protected async enterForeground(caller: Caller, reason: string, entered?: (lease: Lease) => void): Promise<LeaveForeground> {
    const held = this.leases.holds('foreground', caller.id)
    const hold = this.foregroundHolds.get(caller.id)
    const lease = await this.lease(caller, 'foreground', undefined, reason)
    entered?.(lease)
    if (hold && !held) hold.owned = lease
    const leave: LeaveForeground = async () => {
      if (!held && !hold && this.leases.get('foreground') === lease) return this.letGo(caller, 'foreground')
      return undefined
    }
    this.entered.set(leave, lease)
    return leave
  }
  /** The foreground lease `leave` gives back: a call keeps it to say later why input under it ended. */
  protected foregroundOf(leave: LeaveForeground | undefined): Lease | undefined { return leave && this.entered.get(leave) }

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
        // Never resume an inline edit under a replacement lease after handback. A window the caller closed itself
        // took its lease along, and left nothing there to resume.
        for (const lease of hold.closed?.has(focusWindow) ? [foreground] : [foreground, target]) {
          if (!lease || lease.caller.id !== caller.id || this.leases.get(lease.key) !== lease ||
              (this.announced.get(lease.id) ?? 0) <= this.now()) {
            throw this.whyEnded(caller, [foreground, target]) ?? this.givenBackUnder([foreground, target]) ?? new ScreenRefusal('not_held', 'The batch lost its foreground or target window lease. Inspect the edit before continuing.')
          }
          // The helper is told of the lease again, and may refuse: while everything is stopped in its own words, with
          // no reason. The step says the stop this client has heard of by then, as an act does.
          try { await this.announce(lease) } catch (error) { throw this.explain(caller, error, foreground, target) }
          this.leases.touch(lease.key)
        }
      }, focus.tookFocus ?? null)
    } finally {
      hold.depth -= 1
      if (hold.depth === 0) {
        this.foregroundHolds.delete(caller.id)
        if (hold.owned) {
          // Given back here, or taken back already by a sweep or a stop: either way the helper said what became of
          // focus. One the caller released itself was reported then, and what it holds now is not this hold's.
          const restored = this.leases.get('foreground') === hold.owned ? await this.letGo(caller, 'foreground')
            : this.endings.get(hold.owned)?.reason === 'released' ? undefined : await this.handbacks.get(hold.owned)
          if (restored !== undefined) onHandback?.(restored)
        }
      }
    }
  }

  protected bumpDecisionFence(window?: number): void {
    if (window === undefined) { this.globalDecisionFence += 1; return }
    this.decisionFences.set(window, (this.decisionFences.get(window) ?? 0) + 1)
  }

  protected decisionFenceOf(window: number): string {
    return `${this.globalDecisionFence}:${this.decisionFences.get(window) ?? 0}`
  }

  /** Forgets the outline a caller was given of `window`. A caller that has none left is not one of the callers kept. */
  protected dropOutline(callerId: string, window: number): void {
    const kept = this.outlines.get(callerId)
    if (kept?.delete(window) && !kept.size) this.outlines.delete(callerId)
  }

  protected requireHelper() {
    const helper = this.registry.helper
    if (!helper) throw new ScreenRefusal('unavailable', 'no helper is registered on this host')
    return helper
  }

  /**
   * The helper as the picture after an act asks it: every capture says that it is one (`after`). The helper names
   * such a picture apart from a look and keeps a ceiling on that kind in its folder, so the word goes with each of
   * them, and never with a look, which asks the helper itself.
   */
  protected helperAfterAnAct() {
    const helper = this.requireHelper()
    return { capture: (options: Parameters<typeof helper.capture>[0]) => helper.capture({ ...options, after: true }) }
  }

  /** What works right now, what is in the way, and who holds what. Reads no screen content, so it needs no caller. */
  async health(options: { force?: boolean } = {}): Promise<SessionHealth> {
    const backends = await this.registry.health(options)
    let blocker: BlockerInfo | undefined
    try { blocker = await this.registry.detectBlocker() } catch { /* nothing to add */ }
    return {
      surface: this.registry.surface, backends, ...(blocker ? { blocker } : {}),
      leases: this.leases.all().map(l => ({ key: l.key, caller: shownName(l.caller), since: l.since })),
      profile: this.policy.profileFor({ id: '', name: '' }).profile.name,
      ...(this.afterShots ? { afterShot: true as const } : {}),
    }
  }

  /**
   * One act on a window, defined by DesktopSession. Declared here for the parts below it that act: a foreground
   * hold that focuses its window first (withForegroundHold) and drive.
   */
  abstract act(caller: Caller, request: SessionActRequest, batchShot?: { window?: number }): Promise<SessionActResult & { sent: boolean }>
}
