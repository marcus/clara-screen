/**
 * One desktop, many callers. DesktopSession binds the capability registry to policy, leases, shots and the audit
 * trail, and is the only thing a host needs to hold. Every observe and act call is authorized by the PolicyEngine
 * first. Input holds a per-window lease, so two callers on two windows never wait for each other, and two callers
 * on one window take turns; only the real pointer (the foreground lease) is shared by everyone.
 *
 * Porcelain is `intent()`, `consent()`, `open()` and `quit()`. Plumbing is `windows`, `look`, `ax`, `act`, `vla`, `cdp` and `health`.
 *
 * The class is built up in parts, each a module of its own that extends the one before it:
 * SessionCore (state, policy, leases and stops), SessionWindows, SessionObserve (look, readText, ax),
 * SessionDecision (decide), SessionVerify (changed, opened windows, expect), SessionDrive, SessionOpen (open,
 * quit), SessionNotes (note), and DesktopSession here (act, cdp, vla, intent). Their shared types are in session-types.ts, their
 * shared helpers in session-support.ts, and the app launcher in session-launcher.ts.
 */
import { awayFromView, exactAxTarget, leftOutOfView, normaliseAxScope } from '../capabilities/ax-backend.ts'
import { CdpVlaSurface, clickRefusal, dialogChanged, pagePoint, replyTaken, sentPartWay, untilStopped } from '../capabilities/cdp-backend.ts'
import type { PageFrame, PageSent } from '../capabilities/cdp-backend.ts'
import { modifierFlags, parseKeys, typedTextLimit } from '../capabilities/cdp-keys.ts'
import { HelperVlaSurface, showsElement } from '../capabilities/helper-port.ts'
import type { FrontTaken } from '../capabilities/helper-port.ts'
import { CapabilityRegistry } from '../capabilities/registry.ts'
import { countingSent, sentSoFar } from '../capabilities/sent.ts'
import type { ConsentIntent, ConsentResult } from '../capabilities/consent.ts'
import { blockerFromWindow, isConsentWindow } from '../capabilities/types.ts'
import type { ActRequest, ActResult, ActTarget, VlaSurface } from '../capabilities/types.ts'
import type { VlaRunResult } from '../capabilities/vla-backend.ts'
import type { Lease } from '../leases.ts'
import type { ActionClass } from '../policy/index.ts'
import { ScreenRefusal } from '../types.ts'
import type { Caller, PageDialog, Point, WindowInfo } from '../types.ts'
import { actAudit, actRefusal, awayAudit, keptName, keptPath, keptSentence, refusalAudit, shotAudit } from './act-audit.ts'
import { attemptWithoutDialogWords, dialogWithout, refusalWithoutDialogWords, refusalWithoutTreeText, refusedWithoutDialogWords, withoutTreeText } from './act-text.ts'
import { CDP_ROI_ERROR, IntentRouter, clickEvidence, deliveryUnknown, describeIntent, mayHaveScrolled, pasteboardOf, revealAndTrack, unchangedHeader } from './router.ts'
import type { CheckedRoute } from './router.ts'
import { guardedHelper } from './target-facts.ts'
import type { Intent, IntentResult, RouteStep, TargetScope } from './types.ts'
import { SessionNotes } from './session-notes.ts'
import { CLOSE_SETTLE_MS, poll, DIALOG_KINDS, LEASE_GONE, PAGE_GENERATION_ERROR, PAGE_READS, PAGE_SETTLE_ERROR, TO_FRONT, borrowRefused, focusAudit, forgetConfirmOption, heldActed, isForegroundStep, isObject, keptWhere, leftNothing, namesConfirmOption, namesInput, notAgainOnceSent, noteVlaHandback, pictured, pointAim, unidentified, unresponsiveBlockerHint, waitsOnPage, wentOut, withChanged } from './session-support.ts'
import type { Described, Expectation, LateFocus, LeaveForeground, PointInput, SessionActRequest, SessionActResult, Verification, VlaRequest } from './session-types.ts'

// Everything this module exported before its parts moved out, so importers keep their paths.
export type { SessionOptions, VisualExpectation, Expectation, VerificationVisual, Verification, PointInput, ClipboardRequest, ClipboardResult, NamedActTarget, SessionActRequest, ExitDialog, ExitDialogs, SessionActResult, LateFocus, LookOptions, LookResult, DecideOptions, DecideResult, BatchGuardOptions, BatchGuardCheck, DriveEscalationReason, DriveOptions, DriveStepRecord, DriveResult, ReadTextOptions, ReadTextResult, WindowFrameRequest, WindowFrameResult, WindowAction, WindowActionRequest, WindowActionResult, AxOptions, AxElement, AxResult, WindowsFilter, WindowsWait, WindowsWaitResult, VlaRequest, OpenRequest, OpenResult, QuitRequest, QuitResult, AppLauncher, SessionHealth, PolicyLeftOut, PolicyPreview, HandbackFields } from './session-types.ts'
export { waitBudget, DIALOG_KINDS, PAGE_SETTLE_ERROR, waitsOnPage, PAGE_BORROW_ERROR, BORROW_ELEMENT_ERROR, BORROW_PLAIN_ERROR, BORROW_HINT, borrowRefused, PAGE_GENERATION_ERROR, TEXT_COLUMNS, WINDOW_ACTIONS, SENSITIVE_BUNDLES, CONSENT_BUNDLES, GATED_PROMPT_BUNDLES, OUTLINES_PER_CALLER, OUTLINE_CALLERS, CHANGED_BYTES, CHANGED_BYTES_MIN, CHANGED_BYTES_MAX, CHANGED_MS, CHANGED_MS_MIN, CHANGED_MS_MAX, NEVER_SEEN_MS, InitialFocusRefusal } from './session-support.ts'
export { validateExpectation } from './session-verify.ts'
export { launchEnvironment, commandRunner, createMacLauncher, macLauncher } from './session-launcher.ts'
export type { Ran, Run } from './session-launcher.ts'

/** A single left click or press without modifiers: the only act `hid` sends, and the only one a prompt is escalated for. */
const plainClick = (r: SessionActRequest): boolean =>
  (r.act === 'press' || r.act === 'click') && (r.button ?? 'left') === 'left' && (r.count ?? 1) === 1 && !r.mods?.length
/** What a request for the foreground is refused with when the front is not free: the person, another caller, a no. */
const FRONT_UNAVAILABLE: ReadonlySet<string> = new Set(['user_active', 'busy', 'others_waiting', 'user_denied'])

export class DesktopSession extends SessionNotes {
  /**
   * What an act on an element that reported `no_effect` had nothing to do for: a plain press or click on the tab
   * that is already selected or the field that already has the keyboard, a write of the text the field already
   * holds. Read off the element, so only for a caller that may read the tree without anyone being asked. A read
   * that fails says nothing: the act was delivered, and its result stands.
   */
  protected async alreadySo(caller: Caller, info: WindowInfo, request: SessionActRequest, ref: string): Promise<Pick<SessionActResult, 'already' | 'selected' | 'focused'>> {
    const press = (request.act === 'press' || request.act === 'click') && request.button !== 'right' && !request.mods?.length && (request.count ?? 1) === 1
    const ax = this.registry.ax
    if (!ax || info.window < 0 || !(press || request.act === 'set_value')) return {}
    if (this.policy.evaluate({ caller, actionClass: 'observe.ax', bundle: info.bundle, systemChrome: info.systemChrome, userActive: false }).effect !== 'allow') return {}
    try {
      const so = await ax.alreadySo(info.window, ref, press ? undefined : request.text ?? '')
      return so ? { already: true, ...so } : {}
    } catch { return {} }
  }

  private requirePointer(window?: number, what = 'hid') {
    if (!this.registry.helper || (window !== undefined && window < 0) || !['local-macos', 'tart-vm'].includes(this.registry.surface)) {
      throw new ScreenRefusal('unavailable', `${what} needs a native window and the macOS helper`, { retryable: false, detail: { reason: 'consent_reach_unsupported' } })
    }
    return this.registry.helper
  }

  /**
   * Answer one visible privacy prompt, with the same reads, policy and leases as a manual act. The click goes the
   * way `act` sends a plain click on a prompt: in the background first, and by the real pointer only when that did
   * nothing and the prompt is still up. Every answer, and every refusal after the prompt was found, writes one
   * `screen.consent` line with the fields the caller is given.
   */
  async consent(caller: Caller, { action, window }: ConsentIntent): Promise<ConsentResult> {
    if (action !== 'list' && action !== 'accept' && action !== 'deny') throw new ScreenRefusal('bad_request', 'consent needs list, accept or deny')
    if (window !== undefined && (!Number.isInteger(window) || window <= 0)) throw new ScreenRefusal('bad_request', 'consent takes a native window number')
    if (action !== 'list') this.refuseStopped(caller)
    this.requirePointer(window, action === 'list' ? 'listing privacy prompts' : 'answering a privacy prompt')
    await this.authorize(caller, 'observe.metadata')
    // Require a complete native listing. A lost helper beside a live page cannot prove a prompt has closed.
    const visible = () => this.matchingWindows(caller, { onScreenOnly: true }, true)
    const windows = (await visible()).filter(w => w.window > 0 && isConsentWindow(w) && (window === undefined || w.window === window))
    if (action === 'list') return { windows }
    const prompt = windows[0]
    if (!prompt) throw new ScreenRefusal('no_window', 'no matching privacy prompt is visible', { sent: false })
    const blocker = blockerFromWindow(prompt, this.registry.surface, 'consent_intent')
    const id = prompt.window
    const verdict = (effect: string, detail: Record<string, unknown>, reason?: string) =>
      this.record('screen.consent', caller, { ...(prompt.bundle ? { bundle: prompt.bundle } : {}), effect, ...(reason ? { reason } : {}), detail: { window: id, action, ...detail } })
    let sent = false
    try {
      if (windows.length !== 1) throw new ScreenRefusal('bad_request', 'more than one privacy prompt is visible. Give its window number', {
        sent: false, retryable: false, detail: { reason: 'prompt_ambiguous', windows: windows.map(w => w.window), blocker },
      })
      let tree
      try { tree = await this.ax(caller, { window: id, fresh: true }) }
      catch (error) {
        if (!(error instanceof ScreenRefusal && (error.detail?.reason === 'no_ax_window' || error.detail?.reason === 'app_not_answering'))) throw error
      }
      if (tree?.truncated) throw new ScreenRefusal('inconclusive', 'the button list is incomplete', { detail: { reason: 'label_ambiguous' } })
      let found: ReturnType<typeof IntentRouter.consentButton> | undefined
      let pixels: Awaited<ReturnType<DesktopSession['readText']>> | undefined
      // A tree that names buttons is the answer: its pixels show the same labels. One with no button at all says
      // nothing of them, so the prompt's pixels are read instead, as for a prompt with no tree.
      if (tree?.refs) {
        try { found = IntentRouter.consentButton(action, { tree: tree.text }) } catch (error) {
          if (!(error instanceof ScreenRefusal && error.detail?.reason === 'label_unmatched' && Array.isArray(error.detail.seen) && error.detail.seen.length === 0)) throw error
        }
      }
      if (!found) {
        pixels = await this.readText(caller, { window: id })
        if (pixels.dropped) throw new ScreenRefusal('inconclusive', 'some prompt lines could not be read', { detail: { reason: 'label_ambiguous' } })
        found = IntentRouter.consentButton(action, pixels)
      }
      const { label, at, target } = found
      const current = await visible()
      const live = current.find(w => w.window === id)
      if (!live || live.pid !== prompt.pid || live.bundle !== prompt.bundle || live.frame.width !== prompt.frame.width || live.frame.height !== prompt.frame.height) {
        throw new ScreenRefusal('stale_generation', 'the privacy prompt changed. Read it again')
      }
      // A button from the accessibility tree is pressed through any window that covers it. One found only in the
      // pixels is a point, and a point is checked for what is on top there.
      if ('point' in target) {
        const x = live.frame.x + at.x, y = live.frame.y + at.y
        const top = current.find(({ window, frame: f }) => window > 0 && x >= f.x && x < f.x + f.width && y >= f.y && y < f.y + f.height)
        if (top?.window !== id) throw new ScreenRefusal('bad_point', 'another window covers the prompt at the button. The button was found only in the prompt\'s pixels, so it can be pressed only at that point; a button the accessibility tree names is pressed through covering windows. Move the covering window or answer the prompt by hand', {
          retryable: false, detail: { reason: 'point_obstructed', ...(top ? { blockedBy: { window: top.window, app: top.app } } : {}) },
        })
      }
      const generation = pixels?.generation ?? tree?.generation
      let acted
      try {
        acted = await this.act(caller, { window: id, act: 'click', target, method: 'auto',
          ...(generation !== undefined ? { generation } : {}), targetDescription: `press ${label} in ${prompt.app ?? 'the privacy prompt'}` })
      } catch (error) {
        // The act's own sentence for an older helper names ways a prompt cannot be answered by.
        if (error instanceof ScreenRefusal && error.detail?.reason === 'consent_reach_unsupported') {
          throw new ScreenRefusal(error.code, 'the running helper is too old to answer privacy prompts. Update the app', { retryable: false, sent: error.sent === true, detail: error.detail })
        }
        throw error
      }
      sent = acted.sent
      const pressed = { label, at }
      const gone = (list: WindowInfo[]) => !list.some(w => w.window === id)
      const { result } = await poll(CLOSE_SETTLE_MS, () => this.matchingWindows(caller, {}, true), gone)
      const closed = gone(result)
      const intercepted = !!acted.blockedBy && acted.blockedBy.window !== id
      // The real pointer was sent and nothing showed that it pressed the button: a prompt that is gone now may have
      // been answered by a person, have timed out or have closed for some other reason. That is never an answer.
      const unverified = acted.reason === 'consent_unreachable'
      if (!sent || intercepted || !closed || (acted.error && !unverified)) {
        throw new ScreenRefusal('inconclusive', intercepted
          ? 'another window took the click, so the privacy prompt was not answered. Check the prompt before acting again'
          : 'could not verify that the click closed the privacy prompt. Check the prompt before acting again', {
          retryable: false, sent, detail: { reason: intercepted ? 'intercepted' : 'consent_unreachable', pressed, methodUsed: acted.methodUsed, closed, blockedBy: acted.blockedBy ?? blocker },
        })
      }
      const answer: ConsentResult = unverified
        ? { ok: false, accepted: false, closed: true, verified: false, reason: 'closed_unverified', pressed, methodUsed: acted.methodUsed, app: prompt.app, window: id, sent }
        : { ok: true, accepted: action === 'accept', closed: true, verified: true, pressed, methodUsed: acted.methodUsed, app: prompt.app, window: id, sent }
      verdict(unverified ? 'inconclusive' : 'ok', { label, methodUsed: acted.methodUsed, sent, accepted: answer.accepted, closed: true, verified: !unverified }, unverified ? 'closed_unverified' : undefined)
      return answer
    } catch (error) {
      if (!(error instanceof ScreenRefusal)) throw error
      const refusal = new ScreenRefusal(error.code, error.message, { sent: sent || error.sent === true, retryable: sent ? false : error.retryable,
        detail: { window: id, blocker, ...error.detail } })
      const d = refusal.detail ?? {}
      verdict(refusal.sent ? 'inconclusive' : 'refused', {
        sent: refusal.sent === true, accepted: false,
        ...(typeof d.reason === 'string' ? { refusal: d.reason } : {}), ...(typeof d.methodUsed === 'string' ? { methodUsed: d.methodUsed } : {}),
        ...(typeof d.closed === 'boolean' ? { closed: d.closed } : {}), ...(isObject(d.pressed) ? { label: (d.pressed as { label: string }).label } : {}),
      }, refusal.code)
      throw refusal
    }
  }

  // Plumbing: actuation

  /**
   * One low-level act, delivered the way the request says. Holds the window for the caller. `method: foreground`
   * takes the foreground lease for the length of the act (policy permitting) and gives it back afterwards, so a
   * caller never has to hold it first. Once the act has its window, its permission and its lease, a refusal names
   * the blocker on the desktop, when there is one, in its detail, and so does the error of a result that answers
   * `ok: false`. A refusal before that (`no_window`, `policy_denied`) names none.
   *
   * The result says `sent`, whether the act put input into the app, and a refusal says it too (`ScreenRefusal.sent`).
   * It is counted as the input is written (capabilities/sent.ts), over everything the act did: what an earlier step
   * of it sent is not lost when a later one is refused, and a refusal that was rebuilt on the way out still says it.
   */
  act(caller: Caller, request: SessionActRequest, batchShot?: { window?: number }): Promise<SessionActResult & { sent: boolean }> {
    const { changed, changedBytes, changedMs, ...asked } = request
    return countingSent(async said => {
      let block: Awaited<ReturnType<DesktopSession['watchChanged']>>
      try {
        block = await this.watchChanged(caller, { changed, changedBytes, changedMs })
        let result = await this.acted(caller, asked, batchShot)
        if (await this.promptStillUp(asked, result)) result = await this.consentByPointer(caller, asked, result, batchShot)
        const sent = said()
        // What changed is read last: after the act's settle and its checks, and after a front the act took has been
        // handed back. So it changes nothing the act answers, and keeps no app in front. An act that failed and sent
        // nothing left the window as it found it, and has no block.
        if (block && (result.ok !== false || sent)) result.changed = await block(request.window)
        return Object.assign(result, { sent })
      } catch (thrown) {
        if (!(thrown instanceof ScreenRefusal)) throw thrown
        thrown.sent = said() || thrown.sent === true || namesInput(thrown)
        throw block && thrown.sent ? withChanged(thrown, await block(request.window)) : thrown
      }
    }).catch((thrown: unknown) => { throw thrown instanceof ScreenRefusal ? notAgainOnceSent(thrown) : thrown })
  }

  /**
   * Whether a plain click on a privacy prompt, sent in the background by `auto`, did nothing while the prompt is
   * still up. Only an act that demonstrably did nothing is sent again: a change, an unreadable picture, another
   * window that took it or a prompt that closed ends it.
   */
  private async promptStillUp(request: SessionActRequest, result: SessionActResult): Promise<boolean> {
    if ((request.method ?? 'auto') !== 'auto' || !plainClick(request) || result.methodUsed === 'hid') return false
    if (result.ok === false || result.error || result.effect !== 'no_effect' || result.blockedBy || result.already) return false
    if (!isConsentWindow(await this.windowInfo(request.window).catch(() => undefined))) return false
    return this.helperWindowGone(request.window).then(gone => !gone, () => false)
  }

  /**
   * The second try at a prompt that ignored a background click: the real pointer, without raising the prompt
   * (`method: hid`). It is decided as any act by `hid` is, `act.foreground`, and holds the foreground lease while
   * it goes. Where the front cannot be had (the person is using the Mac, another caller holds it, the person said
   * no), the refusal is `user_active` and names the prompt as the blocker that is still waiting.
   */
  private async consentByPointer(caller: Caller, request: SessionActRequest, first: SessionActResult, batchShot?: { window?: number }): Promise<SessionActResult> {
    const firstTry = { methodUsed: first.methodUsed, effect: first.effect }
    try {
      const result = await this.acted(caller, { ...request, method: 'hid' }, batchShot)
      result.raw = { ...result.raw, escalated_from: firstTry }
      return result
    } catch (error) {
      if (!(error instanceof ScreenRefusal) || error.sent === true || namesInput(error) || error.detail?.input_sent === true) throw error
      const info = await this.windowInfo(request.window).catch(() => undefined)
      const blocker = info && blockerFromWindow(info, this.registry.surface)
      const front = FRONT_UNAVAILABLE.has(error.code)
      throw new ScreenRefusal(front ? 'user_active' : error.code, front
        ? `the privacy prompt did not answer a background click, and the real pointer it needs is not free: ${error.message}. The prompt is still waiting. Try again once the Mac is idle, or ask the person to answer it`
        : `${error.message}. The privacy prompt did not answer a background click and is still waiting`, {
        retryable: front ? true : error.retryable === true, sent: true,
        detail: { ...error.detail, reason: 'consent_needs_front', cause: error.code, firstTry, ...(blocker ? { blocker } : {}) },
      })
    }
  }

  protected async acted(caller: Caller, request: SessionActRequest, batchShot?: { window?: number }): Promise<SessionActResult> {
    const began = this.elapsedClock()
    this.refuseStopped(caller)
    if (waitsOnPage(request.settleMs) && (request.method === 'cdp' || request.window < 0 || request.act === 'dialog')) {
      throw new ScreenRefusal('bad_request', PAGE_SETTLE_ERROR)
    }
    if (request.generation !== undefined && (request.method === 'cdp' || request.window < 0 || request.act === 'dialog')) {
      throw new ScreenRefusal('bad_request', PAGE_GENERATION_ERROR)
    }
    if (request.borrowFocus === true) {
      const why = borrowRefused(request)
      if (why) throw new ScreenRefusal('bad_request', why)
    }
    if (request.method === 'hid') this.requirePointer(request.window)
    const info = await this.windowInfo(request.window)
    const consent = isConsentWindow(info)
    // set_value can fall back to typing, so it is held to the rule for keys.
    if (request.act === 'keys' || request.act === 'type' || request.act === 'set_value') this.checkKeyTarget(info)
    const plain = plainClick(request)
    if (request.method === 'hid' && !plain) throw new ScreenRefusal('bad_request', 'hid needs a single left click or press without modifiers')
    // A plain click on a prompt by auto may be followed by one by hid (consentByPointer), so it needs a helper that
    // can send that. It is still decided and sent as a background act: only the hid one needs the front.
    const reach = request.method === 'hid' || (consent && plain && (request.method ?? 'auto') === 'auto')
    // Whether the helper may paste is the policy's to say (pasteRule). A request that states it is not read.
    const { sensitive, targetDescription, method, target, to, path, expect, afterShot, paste: _stated, dialog: meant, ...rest } = request as SessionActRequest & { paste?: unknown }
    // Writing keyboard focus can raise the app even when the delivery method stays AX. The real pointer is the
    // foreground's whether or not the app comes forward.
    const foreground = method === 'hid' || method === 'foreground' || request.borrowFocus === true
    // A picture afterwards: this act asked for one, or the session takes one after every act. Only of an act that
    // was let through to the helper or the page (`handed`, below): one refused before that (its arguments, the
    // rules, a person, a window another caller holds) has changed nothing to take a picture of. Under a target
    // policy an act is handed over first and approved then, so there it is let through once it was approved.
    const wanted = afterShot === true || this.options.afterShot === true
    let approvedAct = false
    const actionClass = this.actClass(info, foreground, sensitive)
    // The dialog an answer is for: the one the page shows as the answer is asked for. A person who is asked is told
    // which answer it is and what kind of dialog, and the answer goes to that dialog and no other (below).
    const answering = request.act === 'dialog' ? this.registry.cdpFor(request.window)?.dialog : undefined
    const what = request.act === 'dialog' && (rest.name === 'accept' || rest.name === 'dismiss') ? `${rest.name} ${answering?.type ?? 'dialog'}` : request.act
    const describe = targetDescription ?? `${what} in ${info.app ?? info.title ?? `window ${request.window}`}`
    // What the decision's line keeps of that: never the window's title, and the words an embedding host gave only
    // where they do not read like an address or a path. The person who approves is shown `describe`.
    const described: Described = { shown: describe, kept: keptSentence(targetDescription) ?? `${what} in ${keptWhere(info, request.window)}` }
    // An answer may name the kind of dialog it is for. With another kind open it is for a dialog that is not there:
    // nothing is answered, and nobody is asked to approve it.
    const otherKind = (open: PageDialog | undefined): ScreenRefusal | undefined => request.act !== 'dialog' || meant === undefined || !open || open.type === meant ? undefined
      : new ScreenRefusal('bad_request', `the page shows a JavaScript ${open.type}, and this answer is for a ${meant}. Nothing was answered. Read what the page shows (windows lists a dialog), then answer that`, { retryable: false, detail: { reason: 'dialog_changed', dialog: open } })
    const guarded = this.policy.requiresFacts
    // What this act aims by is settled before a person is asked, and the pictures among it are checked again each
    // time something was waited for: the answer, the window's lease, the foreground. What the owner did to the
    // window meanwhile makes them stale. So does another size: the window is read again after a wait for a person,
    // and `current` is the window as last read.
    const aims = [target, to, ...(path ?? [])].filter((t): t is PointInput => isObject(t) && ('shot' in t || 'point' in t))
    if (request.act === 'dialog') {
      if (request.name !== 'accept' && request.name !== 'dismiss') throw new ScreenRefusal('bad_request', 'a dialog act needs name accept or dismiss, and takes text for a prompt')
      if (method && method !== 'cdp') throw new ScreenRefusal('bad_request', `a dialog act goes to the page over DevTools: it takes no method but cdp, and ${method} was given`)
    }
    if (meant !== undefined && (request.act !== 'dialog' || !DIALOG_KINDS.includes(meant))) {
      throw new ScreenRefusal('bad_request', request.act !== 'dialog' ? `dialog names the kind of dialog that a dialog act answers, and act ${request.act} answers none`
        : `dialog is the kind of dialog the answer is for, one of ${DIALOG_KINDS.join(', ')}`)
    }
    const pictures = aims.some(t => 'shot' in t)
    let current = info
    const stillGood = (): void => { for (const aim of aims) this.target(aim, current, caller) }
    let asked = false
    // A helper from before `borrowFocus` would drop the word, so the act is not sent to it
    // (`HelperClient.borrowUnsupported`). That is said here, before a person is asked to approve the act or to let
    // its window be read, and before the helper is asked for the window's lease or for the foreground: each would
    // be asked on account of an act that cannot go out. A rule that denies the act outright stands whatever the
    // helper reads, and answers below as it always did. A hello that cannot be had says nothing here: the act's
    // own way says what is wrong with the helper.
    if (reach && !this.deniedOutright(caller, info, foreground, sensitive)) {
      const unsupported = await this.requirePointer(request.window).consentUnsupported()
      if (unsupported) throw new ScreenRefusal(unsupported.code, unsupported.message, { retryable: false,
        detail: { ...unsupported.detail, ...(consent ? { blocker: blockerFromWindow(info, this.registry.surface) } : {}) } })
    }
    if (request.borrowFocus === true && !this.deniedOutright(caller, info, foreground, sensitive)) {
      const dropped = await this.registry.helper?.borrowUnsupported().catch(() => undefined)
      if (dropped) {
        this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'refused', reason: guarded ? 'Action refused' : actRefusal(request, dropped), detail: actAudit(request, guarded, undefined, dropped) })
        throw dropped
      }
    }
    if (guarded) {
      this.preflight(caller, info, foreground, sensitive)
      if (method === 'cdp' || info.window < 0 || request.act === 'dialog') this.unsupportedTarget()
      await this.authorize(caller, 'observe.ax', info)
    } else {
      if (request.borrowFocus === true && actionClass === 'act.sensitive') {
        await this.authorize(caller, 'act.foreground', info, described)
      }
      // A picture that went stale, or a point that is a pixel of one, is refused before a person is asked to approve the click.
      await this.authorize(caller, actionClass, info, described, undefined, undefined, () => {
        try {
          stillGood()
          const other = otherKind(answering)
          // Thrown from here it does not pass the end of this act, where what is thrown is held to the rule for
          // the tree's text: the dialog it names is told by its kind to a caller that is not given the page's text.
          if (other) throw refusalWithoutDialogWords(other, this.axWithheldFrom(caller, info))
        } catch (error) {
          this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'refused', reason: actRefusal(request, error), detail: actAudit(request, guarded) })
          throw error
        }
        asked = true
      })
    }
    // Why what this act says of the window's elements is not its caller's to have, or nothing where it is: the
    // helper names the element it acted on, and that is the text of the window's tree (axWithheldFrom). A target
    // policy has asked for the read above. A target by name and a check of an element ask for it below, and an
    // act that was let read the tree for either keeps what it says.
    let withheld = guarded ? undefined : this.axWithheldFrom(caller, info)
    // Said after the rules have had their say: whether a window has a page is something about the window.
    if (request.act === 'dialog' && !this.registry.cdpFor(request.window)) {
      throw new ScreenRefusal('bad_request', `a dialog act answers a JavaScript dialog on a page attached over DevTools, and window ${request.window} has no page attached. In a native window a dialog is a window or sheet of its own: press its button`)
    }
    const lease = await this.lease(caller, request.window)
    let leave: LeaveForeground | undefined
    let result: SessionActResult | undefined
    let found: Pick<SessionActResult, 'offscreen' | 'scrolledIntoView' | 'mayHaveScrolled'> | undefined
    // Whether the act has been handed to the helper or the page. Until then nothing of it can have gone out.
    let handed = false
    // What the helper said of the target when it was described for a person or a classifier: out of view, or not.
    let unseen: { offscreen?: true; destinationOffscreen?: true } = {}
    // Where the element was, for the trail: found out of view by its name, or described so.
    const away = () => ({ ...unseen, ...found })
    try {
      // An act that goes to the window can raise a dialog on the page that shows in it: the page is listened to first.
      if (method !== 'cdp' && request.act !== 'dialog') await this.hearPage(request.window)
      // A person may have been asked, and the lease may have been waited for. After an answer the window is read
      // again whatever was read before. Else a reading that is still fresh is used as it is.
      if (pictures && !guarded) current = await (asked ? this.windowAgain(request.window) : this.windowInfo(request.window))
      let resolved: ActTarget | undefined
      let one: SessionActResult['found']   // the element an exact name stood for
      // What a check after the act is of when it names no element: the target as given, or the element its words stood for.
      let checkOf: unknown = target
      // The act that asks its target to scroll into view is itself the scroll that a named target found out of view
      // is given ahead of an act. None goes ahead of it: that would be the same scroll twice, and an element that
      // stayed where it was would be refused for the very scroll that was asked for. What became of the element is
      // the act's own answer (`visible`), as it is by ref, and `scrolledIntoView` says the same. The action's name is
      // read as the helper reads it, whatever its spelling.
      const itself = showsElement(request)
      if (isObject(target) && 'exactName' in target) {
        const withinScope = 'within' in target ? target.within as TargetScope | undefined : undefined
        const badWithin = withinScope !== undefined && (
          typeof withinScope === 'string' ? !withinScope.trim()
            : !isObject(withinScope) || Object.keys(withinScope).some(k => !['ref', 'role', 'name', 'text'].includes(k)) || normaliseAxScope(withinScope) === undefined
        )
        if (method === 'cdp' || request.window < 0 || typeof target.exactName !== 'string' || !target.exactName.trim()
            || Object.keys(target).some(k => k !== 'exactName' && k !== 'role' && k !== 'in' && k !== 'within')
            || (target.role !== undefined && (typeof target.role !== 'string' || !target.role.trim()))
            || (target.in !== undefined && target.in !== 'web')
            || badWithin) {
          throw new ScreenRefusal('bad_request', 'an AX target needs an exactName and optional role')
        }
        let named: Awaited<ReturnType<NonNullable<CapabilityRegistry['ax']>['named']>>
        let beyond = false
        if (withinScope !== undefined) {
          const ax = this.registry.ax
          if (!ax) throw new ScreenRefusal('unavailable', 'no ax backend is registered')
          if (!guarded) await this.authorize(caller, 'observe.ax', current)
          withheld = undefined
          named = await ax.named(info.window, target.exactName, target.role, { offscreen: true, ...(target.in ? { in: target.in } : {}), within: withinScope })
          beyond = 'ref' in named && named.offscreen === true
        } else {
          const lookup = { window: info.window, exactName: target.exactName, role: target.role, fresh: true, ...(target.in ? { in: target.in } : {}) }
          let tree = guarded ? await this.readAx({ ...lookup, agent: caller }) : await this.ax(caller, lookup)
          withheld = undefined
          // Nothing in view has that name, and the read left elements outside the visible part of the window: look
          // there once. Only a whole first read counts, and what is in view is never outvoted by what is not.
          beyond = leftOutOfView(tree, info.window)
          if (beyond) tree = await this.readAx({ ...lookup, offscreen: true, agent: caller })
          named = exactAxTarget(tree, lookup)
          if ('ref' in named) rest.generation ??= tree.generation
        }
        if (!('ref' in named)) throw new ScreenRefusal('stale_ref', named.message, { retryable: named.retryable, detail: { window: info.window, ...named.detail, ...(beyond ? { offscreen: true } : {}) } })
        one = { ref: named.ref, ...(named.line ? { line: named.line } : {}) }
        if (named.line) this.recordSeenRefs(caller, info.window, named.line)
        resolved = { ref: named.ref }
        // Found out of view: bring it into view first, where it can scroll itself there. Under a target policy every
        // helper act is approved on its own, so none is added and the act goes to the element where it is.
        if (beyond && named.offscreen && itself) found = { offscreen: true, scrolledIntoView: false }
        else if (beyond && named.offscreen) {
          handed = true
          const shown = guarded ? undefined : await revealAndTrack(
            went => this.registry.ax!.reveal(info.window, named.ref, lease.id, rest.generation, went),
            () => this.shots.noteScroll(info.window, caller.id))
          // Asked to come into view and still outside it: no scroll reaches it, so its name is not enough to act on it.
          if (shown === 'away') {
            const refused = awayFromView(named, { name: target.exactName })
            throw new ScreenRefusal('stale_ref', refused.message, { retryable: false, detail: { window: info.window, ...refused.detail } })
          }
          found = { offscreen: true, scrolledIntoView: shown === 'shown', ...(shown === 'maybe' ? { mayHaveScrolled: true as const } : {}) }
        }
      } else if (isObject(target) && !pointAim(target) && ('name' in target || 'text' in target || 'role' in target)) {
        // The words of an intent's target, looked up as an intent looks them up: one element, or its candidates.
        // Beside a ref, a point or a shot they are not the aim: that target is taken as it always was, below.
        const { name, text, role, in: within, within: withinScope, ...other } = target as Record<string, unknown>
        const given = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
        const words = name ?? text
        const badWithin = withinScope !== undefined && (
          typeof withinScope === 'string' ? !withinScope.trim()
            : !isObject(withinScope) || Object.keys(withinScope).some(k => !['ref', 'role', 'name', 'text'].includes(k)) || normaliseAxScope(withinScope as TargetScope) === undefined
        )
        if (method === 'cdp' || request.window < 0) {
          throw new ScreenRefusal('bad_request', 'a target by name is looked up in the accessibility tree of a window, and an act on a page over DevTools (method cdp, or a headless page) has none: aim at a point, or give the name to desktop_intent')
        }
        if (Object.keys(other).length || (name !== undefined && text !== undefined) || [words, role].some(value => value !== undefined && !given(value))
            || (!given(words) && !given(role)) || (within !== undefined && within !== 'web') || badWithin) {
          throw new ScreenRefusal('bad_request', 'an AX target by name needs a name or a text, a role, or both, and takes in: "web" and optional within')
        }
        const ax = this.registry.ax
        if (!ax) throw new ScreenRefusal('unavailable', 'no ax backend is registered')
        // A guarded act has asked for the read above. Any other asks here, as a read of the window would. An act has
        // no other route to the element, so a read that fell short with no match is said to be that, and not none.
        if (!guarded) await this.authorize(caller, 'observe.ax', current)
        withheld = undefined
        const hit = await ax.only(info.window, { ...(given(role) ? { role } : {}), ...(given(words) ? { name: words } : {}) }, {
          fresh: true, offscreen: true, unsure: true, ...(within === 'web' ? { in: 'web' as const } : {}),
          ...(withinScope !== undefined ? { within: withinScope as TargetScope } : {}),
        })
        if (!hit) {
          const what = given(words) ? `matches ${JSON.stringify(words)}${given(role) ? ` with role ${role}` : ''}` : `has role ${role}`
          throw new ScreenRefusal('stale_ref', `No element ${what}.${given(words) ? ' A name fits a label or a value that holds it, in any case.' : ''} Read the window for what is there.`,
            { retryable: false, detail: { window: info.window, reason: 'target_not_found', matches: 0 } })
        }
        if (!('ref' in hit)) throw new ScreenRefusal('stale_ref', hit.message, { retryable: hit.retryable, detail: { window: info.window, ...hit.detail } })
        one = { ref: hit.ref, ...(hit.line ? { line: hit.line } : {}) }
        if (hit.line) this.recordSeenRefs(caller, info.window, hit.line)
        resolved = { ref: hit.ref }
        // Read as a name, the words would be the whole label in the same case: another question than the one they
        // answered here, and a role alone no name at all. The check is of the element that was acted on.
        checkOf = resolved
        // Found out of view: brought into view first, by the rule for an exact name above, and not acted on by its
        // words where it was asked to come into view and stayed outside it.
        if (hit.offscreen && itself) found = { offscreen: true, scrolledIntoView: false }
        else if (hit.offscreen) {
          handed = true
          const shown = guarded ? undefined : await revealAndTrack(
            went => ax.reveal(info.window, hit.ref, lease.id, rest.generation, went),
            () => this.shots.noteScroll(info.window, caller.id))
          if (shown === 'away') {
            const refused = awayFromView(hit, { ...(given(words) ? { name: words } : {}), ...(given(role) ? { role } : {}) })
            throw new ScreenRefusal('stale_ref', refused.message, { retryable: false, detail: { window: info.window, ...refused.detail } })
          }
          found = { offscreen: true, scrolledIntoView: shown === 'shown', ...(shown === 'maybe' ? { mayHaveScrolled: true as const } : {}) }
        }
      } else if (target) resolved = this.target(target, current, caller)
      else if (request.act === 'scroll') {
        // A point given as `to` or `path` is a place the caller named under the wrong key, and nothing reads it there.
        if (to || path) throw new ScreenRefusal('bad_request', `scroll takes its point as target, not ${to ? 'to' : 'path'}`)
        // The helper's words. A page would send a wheel of nothing and call it done.
        if (!rest.dx && !rest.dy) throw new ScreenRefusal('bad_request', 'scroll needs dx or dy')
        // A scroll that names no place is the wheel over the middle of the window, where its main content usually is.
        resolved = { point: { x: Math.round(info.frame.width / 2), y: Math.round(info.frame.height / 2) } }
      }
      const points = {
        ...(resolved ? { target: resolved } : {}),
        ...(to ? { to: this.target(to, current, caller) } : {}),
        ...(path ? { path: path.map(p => this.target(p, current, caller)) } : {}),
      }
      const verifyRef: { ref?: string } = {}
      const verify = expect === undefined ? undefined : await this.prepareVerification(caller, info, expect, checkOf, undefined, found?.scrolledIntoView === false, verifyRef)
      if (expect?.ax) withheld = undefined
      if (foreground && !guarded) {
        const taken = !this.leases.holds('foreground', caller.id)
        leave = await this.enterForeground(caller, describe)
        // The helper may have asked the owner for the foreground: the window is read again after that wait.
        if (taken && pictures) current = await this.windowAgain(request.window)
      }
      // A postcondition may have read the window first, too.
      if (!guarded) stillGood()
      const checked = guarded ? guardedHelper(this.requireHelper(), info, async facts => {
        unseen = { ...(facts.offscreen ? { offscreen: true } : {}), ...(facts.destination?.offscreen ? { destinationOffscreen: true } : {}) }
        await this.authorizeTarget(caller, info, facts, foreground, sensitive)
        // A picture that went stale while a person was asked is refused before the foreground is asked for.
        stillGood()
        await this.announce(lease)
        if (foreground) leave = await this.enterForeground(caller, facts.act)
        stillGood()
        approvedAct = true
      }) : undefined
      const page = this.registry.cdpFor(request.window)
      // What the page was showing before the act. A dialog that is open after it and is not this one opened under it.
      const openBefore = page?.dialog
      // An answer goes to the dialog it was asked for. While a person was asked, or the window was waited for, the
      // page may have been answered in its window and have opened another: that one is not answered unseen. More is
      // waited for before the answer is written (the helper arms its watch on the front), so the page is handed the
      // dialog this was decided by and compares once more as it writes (CdpBackend.answerDialog).
      if (request.act === 'dialog' && page && page.dialog !== answering) throw dialogChanged(answering, page.dialog)
      // It is the dialog the answer was asked for. An answer that names another kind is not for it.
      const other = otherKind(answering)
      if (other) throw other
      // A scroll, or an accessibility action that scrolls (scroll_to brings an element into view), moves what the window's pictures show.
      const scrolls = request.act === 'scroll' || (request.act === 'action' && /scroll/i.test(rest.name ?? ''))
      let reResolved: { from: string; to: string; role: string; label: string } | undefined
      handed = true
      try {
        if (method === 'cdp' || (page && request.window < 0) || request.act === 'dialog') {
          result = await this.keepingFront(caller, info, () => untilStopped(() => this.pageInputEnded(caller, lease), () => this.actOnPage(caller, info, { ...rest, ...points }, answering)), (done, taken) => { Object.assign(done, taken) })
        } else {
          const nativeMethod = method
          const dispatchNative = (p: typeof points) => (checked ?? this.requireHelper()).act({
            ...rest, ...p, ...(reach && consent ? { consent: true } : {}), lease: lease.id, ...(nativeMethod ? { method: nativeMethod } : {}),
            ...(request.act === 'type' || request.act === 'set_value' ? this.pasteRule(caller) : {}),
          })
          try {
            result = await dispatchNative(points)
          } catch (actError) {
            // Safe stale-ref auto-re-resolve: only when the first action was definitely unsent, single-ref target
            // without a container `within` scope, no explicit generation pin, and a fresh whole in-view read finds
            // one unique new ref by role and label.
            const targetHadWithin = isObject(target) && 'within' in target && (target as Record<string, unknown>).within !== undefined
            const oldRef = !targetHadWithin && resolved && 'ref' in resolved && !to && !path ? resolved.ref : undefined
            const recovered = oldRef && !sentSoFar()
              ? await this.tryReResolveStaleRef(caller, info, oldRef, actError, { pinnedGeneration: rest.generation !== undefined }).catch(() => undefined)
              : undefined
            if (!oldRef || !recovered) throw actError
            reResolved = { from: oldRef, to: recovered.ref, role: recovered.role, label: recovered.label }
            resolved = { ref: recovered.ref }
            verifyRef.ref = recovered.ref
            result = await dispatchNative({ ...points, target: resolved })
          }
        }
      } catch (error) {
        // A lost reply is not proof of non-delivery, even when the transport permits reconnecting.
        const lost = deliveryUnknown(error)
        // A scroll that failed moved nothing only where its refusal says that nothing was sent.
        if (scrolls && mayHaveScrolled(error)) this.shots.noteScroll(request.window, caller.id)
        // Input of this act went out, and a dialog ended it or opened behind it.
        if (lost && page?.dialog && page.dialog !== openBefore) this.raisedByAct.add(page.dialog)
        if (!verify || !(error instanceof ScreenRefusal) || !lost) throw error
        // The result says `sent` itself, once, for the whole act: its error does not say it again.
        const { sent: _, ...refusal } = error.toJSON()
        result = { methodUsed: 'unknown', raw: {}, error: { ...refusal, retryable: false } }
      }
      // What the helper or the page said of the window's elements goes to a caller that may read them. It is taken
      // out here, as the reply comes in: what is added below is the session's own, and the line of the trail is
      // written from the answer as it leaves, so it has no more of them than the caller was given.
      if (withheld) result = withoutTreeText(result, withheld)
      if (scrolls && !result.error && !result.blockedBy) this.shots.noteScroll(request.window, caller.id)
      // An act that went to the window, by events or by accessibility, can raise a dialog on the page that shows in
      // it. Where the page's connection heard it open, the act says so, as an act over DevTools does. Whichever way
      // the act went, a dialog that opened under it is one this session may dismiss as it leaves (leaveDialogs).
      if (page?.dialog) {
        // What the dialog says is the page's text: a caller that is not given that is told its kind (dialogWithout).
        if (!result.dialog && withheld) result = { ...result, dialog: dialogWithout(page.dialog, withheld), axWithheld: withheld }
        result.dialog ??= page.dialog
        if (page.dialog !== openBefore) this.raisedByAct.add(page.dialog)
      }

      if (one) result.found = one
      if (reResolved) result.reResolved = reResolved
      if ((request.act === 'click' || request.act === 'press') && !request.mods?.some(m => ['ctrl', 'control'].includes(m))) {
        result = clickEvidence(result, request.button, info.systemChrome)
      }
      // The act was the scroll into view: whether the element came into view is what it answered.
      if (found && itself) found = { ...found, scrolledIntoView: result.visible === true }
      if (found) result = { ...result, ...found }
      const missed = unchangedHeader(result)
      if (result.reason === 'consent_unreachable') {
        const blocker = blockerFromWindow(info, this.registry.surface)
        result.blockedBy ??= { window: info.window, bundle: info.bundle, app: info.app }
        result.ok = false
        result.error = new ScreenRefusal('inconclusive', 'the privacy prompt did not respond to the real pointer. Check it before acting again', {
          retryable: false, detail: { reason: result.reason, blocker, blockedBy: result.blockedBy },
        }).toJSON()
      } else if (missed) { result.ok = false; result.error = missed.toJSON() }
      else if (result.effect === 'no_effect' && !result.blockedBy && resolved && 'ref' in resolved) Object.assign(result, await this.alreadySo(caller, info, request, resolved.ref))
      if (verify) {
        result.verification = await verify()
        result.ok = result.verification.outcome === 'verified' && !result.blockedBy && !result.error
        if (!result.ok) result.error ??= (result.blockedBy ? new ScreenRefusal('no_effect', 'Another window took the input.', { retryable: false })
          : this.stoppedBeforeCheck(caller, result.verification, request.act, result.methodUsed, lease)
            ?? IntentRouter.notVerified(result.verification, { what: request.act, how: result.methodUsed, effect: result.effect })).toJSON()
      }
      const targetBlocker = blockerFromWindow(info, this.registry.surface)
      // An act that answers `ok: false` names what a person must clear, where a refused one does.
      if (result.ok === false && result.error && !result.error.detail?.blocker) {
        const desktopBlocker = await this.blockerNow(caller, request.window, info)
        const blocker = desktopBlocker?.kind === 'locked' ? desktopBlocker : targetBlocker ?? desktopBlocker
        if (blocker) result.error = { ...result.error, detail: { ...result.error.detail, blocker } }
      }
      if (targetBlocker && (result.reason === 'consent_unreachable' || result.effect === 'no_effect') && !result.already) {
        result.blocker = targetBlocker
        result.hint = result.reason === 'consent_unreachable' ? result.error?.message : unresponsiveBlockerHint(targetBlocker)
      }
      if (request.act === 'keys' && result.methodUsed === 'ax_menu') {
        const menu = result.raw.matched_menu ?? (!result.raw.menu_items ? result.raw.menu_item : undefined)
        if (typeof menu === 'string') result.matchedMenu = menu
      }
      if (!result.hint) {
        const hint = this.pointHint(caller, current, [target, to, ...(path ?? [])])
        if (hint) result.hint = hint
      }
      // Taken while a foreground this act took is still held: what the act left may close when the front goes back.
      if (batchShot) batchShot.window = request.window
      if (wanted) result.afterShot = await this.lookAfter(caller, request.window)
      const late = this.lateFocusOf(caller)
      if (late) result.lateFocus = late
      this.leases.touch(request.window)
      this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: result.verification?.outcome ?? (result.reason === 'consent_unreachable' ? 'inconclusive' : 'ok'), detail: { ...actAudit(request, guarded, result), ...awayAudit(away()), ...focusAudit(result), ...pasteboardOf(result), ...shotAudit(result.afterShot) } })
      return result
    } catch (thrown) {
      // What was thrown is held to the same rule first. What the session then says in its own words (a stop, the
      // word that allows a key that was left out) is said to every caller.
      const error = await this.borrowHinted(request, this.explain(caller, refusalWithoutTreeText(thrown, withheld), lease, this.foregroundOf(leave)))
      // An act that was let through and refused, or whose reply was lost, may have changed the window, and one the
      // helper refused shows what it was refused in: its picture is in the refusal's detail.
      const eligible = guarded ? approvedAct : handed
      if (eligible && batchShot) batchShot.window = request.window
      const after = wanted && eligible ? await this.lookAfter(caller, request.window) : undefined
      this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'refused', reason: guarded ? 'Action refused' : actRefusal(request, error), detail: { ...actAudit(request, guarded, undefined, error), ...awayAudit(away()), ...focusAudit(error instanceof ScreenRefusal ? error.detail : undefined), ...pasteboardOf(error instanceof ScreenRefusal ? error.detail : undefined), ...shotAudit(after) } })
      // Refused before anything went out, and nothing was scrolled into view for it: the window is as it was.
      if (found?.scrolledIntoView !== true && (!handed || leftNothing(thrown))) await this.giveBack(caller, lease)
      throw await this.withBlocker(caller, pictured(error, after), request.window, info)
    } finally {
      const restored = await leave?.()
      if (result && foreground) {
        // Older helpers put a provisional false on every foreground act. Handback happens at lease clear.
        if (restored !== undefined) {
          Object.assign(result, this.handback(caller, restored))
          result.raw = { ...result.raw, focus_restored: restored }
        } else if (result.methodUsed === 'foreground') {
          delete result.focusRestored
          const { focus_restored, ...raw } = result.raw
          result.raw = raw
        }
      }
      // The audit line was written from the whole label of what was acted on. The answer holds it to its limit, in
      // the helper's own reply too.
      const acted = heldActed(result?.acted)
      if (result && acted !== result.acted) { result.acted = acted; result.raw = { ...result.raw, acted } }
      // The option that had the keyboard when a confirm's Return went goes to a caller that is given the text of the
      // window's tree, and any other is told the fact alone (`optionAtConfirm`).
      if (result && namesConfirmOption(result) && !this.namesTree(caller, info, guarded)) forgetConfirmOption(result)
      // Beside the helper's stages, the whole of this call, read last: everything above is in it. Only an act whose
      // helper said where its time went has `timing`, so every other result is what it was.
      if (result?.timing) result.timing = { ...result.timing, call: Math.max(0, Math.round(this.elapsedClock() - began)) }
    }
  }

  /**
   * Whether an act may name to `caller` an element of the window beside the one it was aimed at: the option that
   * had the keyboard when a confirm's Return went (`confirmOption`). The helper names it by its role and label,
   * which is the text of the window's accessibility tree, and an act is decided by another class than a read of
   * that tree. So it is named to a caller that may read this window's tree without anyone being asked, by the rule
   * for the legend of an annotated look, and to one under a target policy, which asks for the read before every
   * act. Any other is told the fact and not the element. Nobody is asked here and nothing is written to the trail.
   */
  protected namesTree(caller: Caller, info: WindowInfo, guarded: boolean): boolean {
    if (guarded) return true
    return this.policy.evaluate({ caller, actionClass: 'observe.ax', ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false }).effect === 'allow'
  }

  /**
   * Where a window's page shows inside it (CapabilityRegistry.pageFrame). In a real window that comes from the
   * window's accessibility tree, so the caller must be allowed to read that, as for any other read of it.
   */
  protected async pageFrame(caller: Caller, info: WindowInfo): Promise<PageFrame | undefined> {
    const find = (where: string): string => `Find where the page shows in ${where}, to place a point in it`
    if (info.window >= 0 && this.registry.cdpFor(info.window)) await this.authorize(caller, 'observe.ax', info, { shown: find(info.app ?? info.title ?? `window ${info.window}`), kept: find(keptWhere(info)) })
    return this.registry.pageFrame(info.window, info.frame)
  }

  /**
   * Has the helper watch the front for an act that reaches a window's app past it, as a page act over DevTools
   * reaches a browser. The browser can come forward by its own doing (a dialog, a window it opens), and only the
   * helper sees that: it hands the front back to where the person was. What this returns is called before the
   * reply. It answers `tookFocus` and `focusRestored` when the app took the front, with the helper's reason beside
   * a false when the front was left as it is (`focusNote`): the person's own input may have brought the app
   * forward, or nothing may be brought forward just then. It answers nothing when the app stayed
   * behind, when the person clicked it themselves, and when no helper is there to see (`--socket off`, or a helper
   * that keeps no such watch). What the helper finds in the two seconds after that is kept for this caller's next
   * reply (`lateFocusOf`). The watch is for the process that owns the window. A page with no window of its own, as
   * a headless browser's has none, is not watched: nothing on the screen can come forward for it.
   *
   * The read tells the helper when the act itself is known to have brought its app forward: the act asked the
   * browser to come forward (`toFront`), or a dialog is open on the page after it that was not open before it, as
   * the dialog an act raised is known everywhere else. The helper then hands the front back even when a click or a
   * key of the person's came just before.
   */
  protected async keepFront(caller: Caller, info: WindowInfo): Promise<(toFront?: boolean) => Promise<FrontTaken | undefined>> {
    const watch = info.window >= 0
      ? await this.registry.helper?.watchFront(info.window, caller, found => { this.lateFront.set(caller.id, { window: info.window, ...found }) })
      : undefined
    const page = this.registry.cdpFor(info.window)
    const openBefore = page?.dialog
    return async (toFront = false) => watch?.read(toFront || (!!page?.dialog && page.dialog !== openBefore))
  }
  /**
   * Runs an act under `keepFront`. What the watch found is told with the act's result, or put on its refusal.
   * `toFront`: the act is one that asks the browser to come forward.
   */
  protected async keepingFront<T>(caller: Caller, info: WindowInfo, run: () => Promise<T>, tell: (result: T, taken: FrontTaken) => void, toFront = false): Promise<T> {
    const front = await this.keepFront(caller, info)
    let result: T
    try { result = await run() } catch (error) {
      const taken = await front(toFront)
      // The same refusal, so whoever knows it by what it is still does.
      if (taken && error instanceof ScreenRefusal) Object.assign(error, { detail: { ...error.detail, ...taken } })
      throw error
    }
    const taken = await front(toFront)
    if (taken) tell(result, taken)
    return result
  }
  /** What `keepFront` heard after a reply of this caller had gone, once. */
  protected lateFocusOf(caller: Caller): LateFocus | undefined {
    const late = this.lateFront.get(caller.id)
    this.lateFront.delete(caller.id)
    return late
  }

  /**
   * Before input goes to a window by its events or by accessibility: has the events of the page that shows there
   * turned on (CdpBackend.listen). Such input can raise a JavaScript dialog on the page, and only a connection
   * that was watching as it opened can say so or answer it. A connection that has sent the page nothing is not
   * watching, so without this the first act of a session, which is every single command, raised a dialog that
   * nothing reported and no answer reached. Nothing but the request for the events is written to the page, and the
   * input is never refused or held back for it. It is asked once the rules have let the input through, an act's
   * after its approval and an intent's in the gate of each route that goes to the window, and before the front is
   * taken, so the short wait for the page is not time spent in front. Not under a target policy, where nothing
   * goes over DevTools, and not for a page with no window, which every call reaches over DevTools.
   */
  protected async hearPage(window: number): Promise<void> {
    if (window < 0 || this.policy.requiresFacts) return
    await this.registry.cdpFor(window)?.listen()
  }

  protected async actOnPage(caller: Caller, info: WindowInfo, request: Omit<ActRequest, 'lease' | 'method'>, answering?: PageDialog): Promise<ActResult> {
    const window = info.window
    const page = this.registry.cdpFor(window)
    if (!page) throw new ScreenRefusal('unavailable', `no DevTools target is attached to window ${window}`)
    // A point is the window's, as on every other route. The page takes its own, so where the page shows in the window
    // is found first, once for an act, and every point is placed before any of them is sent.
    let frame: Promise<PageFrame | undefined> | undefined
    const point = async (t: ActTarget | undefined, what: string): Promise<Point> => {
      if (!t || !('point' in t)) throw new ScreenRefusal('bad_request', `a page ${request.act} needs ${what} as a point; refs belong to the accessibility tree`)
      return pagePoint(await (frame ??= this.pageFrame(caller, info)), t.point, window)
    }
    // Keys held through a click, a drag or a scroll, as the native route holds them. A name it does not know is refused here.
    const held = modifierFlags(request.mods), modifiers = held ? { modifiers: held } : {}
    // What the act wrote to the page, for the reply of one that ends with a dialog open.
    let sent: PageSent = {}
    // Typing and keys go where a click at the target put the focus. That click is part of the act: once it has gone
    // out, a failure of what follows is not the act not having happened, so it is not one to send again whole. A
    // dialog or a stop that keeps the text or the keys from going says that the click went out and how much of the
    // rest did.
    // That click is looked at as a click at a point is, below: a password field under it is not clicked, so a point
    // does not put text or keys into one, and a point outside the part of the page that shows is not pressed. The
    // refusal is the click's, with nothing sent: no text and no key follows it.
    const aimed = async (send: () => Promise<PageSent>, none: PageSent): Promise<void> => {
      if (!request.target) { sent = await send(); return }
      const p = await point(request.target, 'target')
      const under = await page.under(p)
      const elsewhere = clickRefusal(under)
      if (elsewhere) throw elsewhere
      if (under.unread === 'frame') unlooked = 'cross_origin_frame'
      const click = await page.click(p.x, p.y)
      try { sent = { ...click, ...await send() } } catch (error) {
        if (!(error instanceof ScreenRefusal) || (error.code !== 'dialog_open' && error.code !== 'stopped' && !LEASE_GONE.has(error.detail?.reason))) throw sentPartWay(error)
        // Text or keys that went out in part say how much themselves. `none` is for those that did not start.
        const counted = typeof error.detail?.typedChars === 'number' || typeof error.detail?.combosSent === 'number'
        throw sentPartWay(error, counted ? click : { ...click, ...none })
      }
    }
    let answered: SessionActResult['answered']
    let unlooked: SessionActResult['unlooked']
    switch (request.act) {
      // The dialog the answer was decided by, or none: the page answers that one only.
      case 'dialog': answered = { ...await page.answerDialog(request.name === 'accept', request.text, answering ?? null), accepted: request.name === 'accept' }; break
      case 'click': case 'press': {
        const p = await point(request.target, 'target')
        // The page says what it has at the point before anything is pressed there. A password field is not clicked
        // blind, with any button, count or key held, as a click at a point is not on the helper's routes.
        const under = await page.under(p)
        const elsewhere = clickRefusal(under)
        if (elsewhere) throw elsewhere
        if (under.unread === 'frame') unlooked = 'cross_origin_frame'
        sent = await page.click(p.x, p.y, { ...(request.button ? { button: request.button } : {}), ...(request.count ? { count: request.count } : {}), ...modifiers })
        break
      }
      case 'drag': { const from = await point(request.target, 'target'), to = await point(request.path?.at(-1) ?? request.to, 'to'); sent = await page.drag(from, to, modifiers); break }
      case 'scroll': { const p = await point(request.target, 'target'), k = request.unit === 'pixel' ? 1 : 40; await page.wheel(p.x, p.y, (request.dx ?? 0) * k, (request.dy ?? 0) * k, held); break }
      // Text that is too long for one type is refused before the click that aims it, so that a refused act sent nothing.
      case 'type': typedTextLimit(request.text ?? ''); await aimed(() => page.type(request.text ?? '', request.confirm ? { confirm: true } : {}), { typedChars: 0 }); break
      case 'keys': {
        // The helper's two forms: a sequence in `keys`, or one key name in `text` with `mods`. Parsed before the click, so a bad name does nothing.
        const sequence = request.keys ?? (request.text ? [[...(request.mods ?? []), request.text === '+' ? 'plus' : request.text].join('+')] : [])
        parseKeys(sequence)
        await aimed(() => page.keys(sequence), { combosSent: 0 })
        break
      }
      default: throw new ScreenRefusal('bad_request', `${request.act} has no page form; use cdp for anything else`)
    }
    // A dialog is open: all of the act went out, and the page now waits on the answer. What the act wrote is said
    // beside it. An act that a dialog kept from going out whole was refused above, by the page.
    const dialog = page.dialog
    return { methodUsed: 'cdp', raw: {}, ...(answered ? { answered } : {}), ...(unlooked ? { unlooked } : {}), ...(dialog ? { dialog, ...sent } : {}) }
  }

  /**
   * Any DevTools method on the page attached to a window. Counted as an act: it can do anything a page can.
   * A call whose reply a JavaScript dialog took has none until the dialog is answered, so it resolves with nothing
   * and the page's window lists the dialog (`windows`). The call was written, and may be what raised the dialog.
   *
   * A method that is not one of those that only read (PAGE_READS) makes every earlier picture of the window stale,
   * whatever came of the call: a pixel of one is refused as `stale_shot` by every way it is aimed, until a new look.
   */
  async cdp(caller: Caller, request: { window: number; method: string; params?: Record<string, unknown> }, took?: (front: FrontTaken) => void): Promise<unknown> {
    this.refuseStopped(caller)
    const info = await this.windowInfo(request.window)
    if (this.policy.requiresFacts) this.unsupportedTarget()
    const page = this.registry.cdpFor(request.window)
    if (!page) throw new ScreenRefusal('unavailable', `no DevTools target is attached to window ${request.window}`)
    const actionClass = this.actClass(info, false)
    // A person who approves is told the title of the page or the window, which is theirs to see. The audit trail
    // keeps the method and the app, as it does of an act there: a title is what the page shows, and one with none
    // is listed by its address.
    await this.authorize(caller, actionClass, info, { shown: `${request.method} in ${info.title ?? 'a page'}`, kept: `${keptName(request.method)} in ${info.app || 'a page'}` })
    const lease = await this.lease(caller, request.window)
    // An answer to a dialog that is sent by its method name leaves the words a dialog act leaves: which answer, to what kind.
    const answer = request.method === 'Page.handleJavaScriptDialog' ? { answer: request.params?.accept === true ? 'accept' : 'dismiss', ...(page.dialog ? { dialog: page.dialog.type } : {}) } : {}
    // The result is the page's own, so what the watch on the front found is told beside it (`took`).
    const result = await this.keepingFront(caller, info, () => untilStopped(() => this.pageInputEnded(caller, lease), () => page.send(request.method, request.params ?? {}), true).catch(error => {
      if (!replyTaken(error) || !page.dialog) throw refusalWithoutDialogWords(error, this.axWithheldFrom(caller, info))
      this.raisedByAct.add(page.dialog)
      return undefined
    }), (_, taken) => { took?.(taken) }, TO_FRONT.has(request.method)).finally(() => {
      // A method can resize or move the window (Browser.setWindowBounds), and one that was refused or lost its reply
      // may have done so all the same. The helper's word of a changed window can come after the next call has begun,
      // so what was read of the window before the method is not taken for the window as it is: the next call reads
      // it again, and a picture from before a resize is stale for it.
      this.windowCache.delete(request.window)
      // What the method did to the page is known as little. A wheel event, a script, a navigation or an emulated
      // device moves or changes what the window shows, and a click by a pixel of an earlier picture would go to
      // where things were. So every picture of the window from before the method is stale from here on, by every
      // way a pixel is aimed, as after a scroll: unless the method is one that only reads (PAGE_READS).
      if (!PAGE_READS.has(request.method)) this.shots.noteScroll(request.window, caller.id, true)
    })
    this.leases.touch(request.window)
    this.record('screen.cdp', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { window: request.window, method: keptName(request.method), ...answer } })
    return result
  }

  /** The pointer model, driven directly: one instruction or several. Refuses as `vla_unavailable` when there is none to reach. */
  async vla(caller: Caller, request: VlaRequest): Promise<VlaRunResult[]> {
    this.refuseStopped(caller)
    if (this.policy.requiresFacts) this.unsupportedTarget()
    const instructions = request.instructions ?? (request.instruction ? [request.instruction] : [])
    if (!instructions.length) throw new ScreenRefusal('bad_request', 'vla needs an instruction')
    const foreground = request.foreground === true
    const page = this.registry.cdpFor(request.window)
    if (request.roi && page) throw new ScreenRefusal('bad_request', CDP_ROI_ERROR)
    const info = await this.windowInfo(request.window)
    const actionClass = this.actClass(info, foreground)
    await this.authorize(caller, 'observe.pixels', info)
    // A person who approves reads the instruction. The audit trail keeps none of it, here as on the call's own
    // line: it is the caller's own text at any length, and it can say what to type.
    await this.authorize(caller, actionClass, info, { shown: `pointer model: ${instructions[0]}`, kept: `pointer model in ${keptWhere(info, request.window)}` })
    const vla = this.registry.vla
    if (!vla?.configured) throw new ScreenRefusal('vla_unavailable', 'no pointer model endpoint is configured', { detail: { reason: 'unconfigured' } })
    const health = await vla.health()
    if (!health.available) throw new ScreenRefusal('vla_unavailable', `the pointer model is not reachable (${health.reason ?? 'unknown'})`, { retryable: true, detail: { reason: health.reason, ...health.detail } })
    const lease = await this.lease(caller, request.window)
    let foregroundLease: string | undefined
    // The foreground refused (the person said no, another caller has it): the model took no step in the window.
    const leave = foreground ? await this.enterForeground(caller, `pointer model in ${info.app ?? info.title ?? `window ${request.window}`}`, held => { foregroundLease = held.id })
      .catch(async error => { await this.giveBack(caller, lease); throw error }) : undefined
    let surface: VlaSurface | undefined
    let refusal: Record<string, unknown> | undefined
    let results: VlaRunResult[] = []
    try {
      // Opened inside the try: a stream the helper refuses must still give the foreground back.
      surface = page && !foreground ? await CdpVlaSurface.open(page) : await HelperVlaSurface.open(this.requireHelper(), {
        window: request.window, lease: lease.id, method: foreground ? 'foreground' : 'event', foregroundLease, roi: request.roi,
      })
      const { endRule, timeoutMs, warmup, trace, noProgress } = request
      // A page takes the model's steps past the helper, so a stop is asked about before each of them here.
      const onto = surface
      const run = (): Promise<VlaRunResult[]> => untilStopped(() => this.pageInputEnded(caller, lease), () => vla.runSequence(onto, instructions, { endRule, timeoutMs, warmup, trace, noProgress }))
      // On the page's own surface the model's steps go past the helper too: the last instruction says what the watch
      // on the front found.
      results = onto instanceof CdpVlaSurface ? await this.keepingFront(caller, info, run, (done, taken) => { Object.assign(done.at(-1) ?? {}, taken) }) : await run()
      this.leases.touch(request.window)
      this.record('screen.vla', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: results.every(r => r.ok) ? 'ok' : 'failed', detail: { window: request.window, outcomes: results.map(r => r.outcome) } })
      return results
    } catch (thrown) {
      // A page that waits on a dialog shows the model nothing: that refusal says the dialog's words only to a
      // caller that is given the page's text (dialogTold).
      const error = this.explain(caller, refusalWithoutDialogWords(thrown, this.axWithheldFrom(caller, info)), lease, this.foregroundOf(leave))
      // The model's view of the window could not be opened, so it took no step in it.
      if (!surface) await this.giveBack(caller, lease)
      if (foreground && error instanceof ScreenRefusal) {
        refusal = { tookFocus: false, focusRestored: null, ...error.detail }
        throw new ScreenRefusal(error.code, error.message, { retryable: error.retryable, detail: refusal })
      }
      throw error
    } finally {
      try { await surface?.close?.() } catch { /* the stream ends on its own when idle */ }
      const restored = await leave?.()
      if (foreground) noteVlaHandback(results, restored === undefined ? undefined : this.handback(caller, restored), refusal)
    }
  }

  // Porcelain

  /**
   * An intent verb, routed. Always resolves: a refusal (policy, a busy window, a missing backend) comes back as
   * `ok: false` with `error`, so a caller handles one shape. `afterShot: true` takes a picture of the window once
   * the intent has ended, whatever came of it, provided a route was let through (`lookAfter`).
   */
  async intent(caller: Caller, intent: Intent & { expect?: Expectation; afterShot?: boolean; changed?: boolean; changedBytes?: number; changedMs?: number }, batchShot?: { window?: number }): Promise<IntentResult & { verification?: Verification }> {
    const started = this.now()
    const refused = (error: unknown): IntentResult => {
      const refusal = error instanceof ScreenRefusal ? error : new ScreenRefusal('bad_request', error instanceof Error ? error.message : String(error))
      return { ok: false, verb: intent.verb, triedBackends: [], attempts: [], skipped: [], elapsedMs: this.now() - started, sent: false, error: refusal.toJSON() }
    }
    // What changed, as for an act (`watchChanged`): asked for before a route is looked at, and made once the intent has ended.
    let block: Awaited<ReturnType<DesktopSession['watchChanged']>>
    let info: WindowInfo
    let lease: Lease
    let routed: Intent
    let verify: CheckedRoute['verify']
    let intentVerifyRef: { ref?: string } | undefined
    let leased: Lease | undefined
    // The window once it was looked up: a refusal before that has no window to say whose page it would read.
    let lookedUp: WindowInfo | undefined
    // Policy decides every route and every read again, but a person answers once per kind of thing in one intent:
    // a yes covers the later routes of the same kind, and a no ends the intent. Input that takes the front or the
    // real pointer is a kind of its own with its own memory, because one class can stand for both kinds: every act
    // on a sensitive app is act.sensitive. An act that is approved against its own target facts is asked about
    // every time.
    const approved = new Set<ActionClass>()
    const approvedInFront = new Set<ActionClass>()
    // A picture afterwards, as for an act: asked for here, or taken by the session after every intent. Only when a
    // route was let through (`routeRan`, below), since an intent that was refused before that sent nothing. Under a
    // target policy a route is let through act by act, so there it is the first act that was approved.
    const wanted = intent.afterShot === true || this.options.afterShot === true
    let approvedAct = false
    try {
      block = await this.watchChanged(caller, intent)
      this.refuseStopped(caller)
      info = lookedUp = await this.windowInfo(intent.window)
      // Nothing an intent does is allowed here: say so once instead of once per route.
      const classes: ActionClass[] = this.actClass(info, false) === 'act.sensitive' ? ['act.sensitive'] : ['act.background', 'act.foreground']
      const verdicts = classes.map(actionClass => this.policy.evaluate({ caller, actionClass, bundle: info.bundle, ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false }))
      if (verdicts.every(v => v.effect === 'deny')) await this.authorize(caller, classes[0]!, info)
      routed = this.withPoints(intent, info, caller)
      lease = leased = await this.lease(caller, intent.window)
      const verifyRef: { ref?: string } = {}
      if (intent.expect !== undefined) verify = await this.prepareVerification(caller, info, intent.expect, 'target' in intent ? intent.target : undefined, approved, false, verifyRef)
      intentVerifyRef = verifyRef
    } catch (error) {
      // Refused before a route was looked at: nothing was sent.
      if (leased) await this.giveBack(caller, leased)
      const result = refused(error)
      // A prompt only a person can clear is named even when nothing was attempted.
      const blocker = await this.blockerNow(caller, Number.isInteger(intent.window) ? intent.window : undefined, lookedUp)
      if (blocker) result.blocker = blocker
      this.record('intent.result', caller, { effect: 'refused', reason: this.policy.requiresFacts ? result.error?.code : result.error && refusalAudit(result.error, intent), detail: { verb: intent.verb, window: intent.window, code: result.error?.code } })
      return result
    }
    const guarded = this.policy.requiresFacts
    let routeForeground = false
    let foregroundUsed: Lease | undefined
    let guardedLeave: LeaveForeground | undefined
    const describe = guarded ? intent.verb : describeIntent(intent, info.app ?? info.title ?? `window ${intent.window}`)
    // What a person is asked about a route that takes the front. The rule that asks and the class can be the same as
    // for the background routes, so the words say what is new. A menu path is walked through accessibility there too.
    const inFront = (text: string): string => `${text}, brought to the front${intent.verb === 'menu' ? '' : ', with the real pointer or keyboard'}`
    const describeInFront = inFront(describe)
    // What the decision's line keeps of either: a menu's path as a label is kept, and never the window's title.
    const keptPathOf = intent.verb === 'menu' ? keptPath((intent as { path?: unknown }).path) : undefined
    const kept = guarded ? intent.verb : `${intent.verb}${keptPathOf ? ` ${keptPathOf}` : ''} in ${keptWhere(info, intent.window)}`
    const allow = (actionClass: ActionClass) => this.authorize(caller, actionClass, info, undefined, undefined, approved)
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
    // A route that goes by a picture or by the page needs no leave to read the accessibility tree. Every other does.
    const readsTree = (step: RouteStep): boolean => !step.startsWith('vla') && step !== 'cdp'
    // A click by OCR reads the tree only to find the container a `within` names.
    const intentReadsScope = [aims.target, aims.container].some(t => isObject(t) && (t as { within?: unknown }).within !== undefined)
    // The answer to reading the tree, when it was asked for ahead of the routes. The first route that reads the
    // tree goes on that answer, so it is asked for once and the audit trail has one decision for it, as before.
    let ahead: { refused?: unknown } | undefined
    const ctx: CheckedRoute = {
      guarded, verify, systemChrome: info.systemChrome, lease: lease.id, frame: info.frame, ...this.pasteRule(caller),
      // For the look after a submit: a closed window by the same list as an expect's, and the owner's own input.
      windowGone: () => this.goneFromOwner(info), ownerActive: () => this.userActive(),
      // What is in the way when a route has failed, looked for as this caller may look. Under a target policy the
      // router is given a registry with no pages, and asks that.
      ...(guarded ? {} : { blocker: () => this.blockerNow(caller, intent.window, info) }),
      pageFrame: () => this.pageFrame(caller, info),
      scrolled: () => { this.bumpDecisionFence(intent.window); for (const id of this.shots.noteScroll(intent.window, caller.id)) own.add(id) },
      reResolveRef: ({ ref, error }) => this.tryReResolveStaleRef(caller, info, ref, error),
      onReResolved: ref => { if (intentVerifyRef) intentVerifyRef.ref = ref },
      ...(this.registry.decision?.configured ? {
        decideTarget: input => this.decideTargetFor(caller, info, input, approved),
        decideScroll: input => this.decideScrollFor(caller, info, input, approved),
      } : {}),
      // Text off the window's pixels for the OCR route and the OCR checks of a scroll: only where the caller may
      // read the pixels without anyone being asked, or a person said yes in this intent (the OCR route's gate asks).
      readText: input => this.readTextFor(caller, info, input.crop, approved),
      // A name is looked up before a route is asked for, so the tree is read before the first gate. A guarded
      // call reads it inside its route, and takes the foreground only where the target is known.
      ...(guarded ? {} : {
        observe: async (step: RouteStep) => {
          // Ahead of a route that reads no tree, nobody is asked for a read that the route had no need of: the name
          // is looked up there only where policy lets the tree be read without asking.
          if (!readsTree(step) && this.policy.evaluate({ caller, actionClass: 'observe.ax', bundle: info.bundle, ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false }).effect !== 'allow') {
            throw new ScreenRefusal('policy_denied', 'the accessibility tree is not read ahead of a route that does not read it')
          }
          try { await allow('observe.ax'); ahead = {} } catch (refused) { ahead = { refused }; throw refused }
        },
      }),
      gate: async step => {
        const foreground = isForegroundStep(step)
        routeForeground = foreground
        if (guarded) this.preflight(caller, info, foreground)
        // OCR and a pointer model read the pixels. The container a `within` holds them to is found in the tree, and
        // a scroll by OCR reads the tree for its container and to tell a view that moved: those read the tree too.
        const pictured = step.startsWith('vla') || step === 'ocr'
        if (pictured) await allow('observe.pixels')
        if (pictured ? intentReadsScope || (step === 'ocr' && intent.verb === 'scroll_until') : step !== 'cdp') {
          const asked = ahead
          ahead = undefined
          if (asked?.refused) throw asked.refused
          if (!asked) await allow('observe.ax')
        }
        if (!guarded) {
          // The window's lease, or the route before this one, may have been waited for. A reading of the window that
          // is still fresh is used as it is.
          if (pictures) current = await this.windowInfo(intent.window)
          // Before a person is asked, as for an act, and again after the answer, against the window as it is then.
          let asked = false
          await this.authorize(caller, this.actClass(info, foreground), info, foreground ? { shown: describeInFront, kept: inFront(kept) } : { shown: describe, kept }, undefined, foreground ? approvedInFront : approved, () => { stillGood(); asked = true })
          if (asked && pictures) current = await this.windowAgain(intent.window)
          stillGood()
        }
        await this.announce(lease)
        // A route that goes to the window can raise a dialog on the page that shows in it: the page is listened to
        // first, as for an act. The rules have let the route through by now, and the front is not taken yet.
        if (step !== 'cdp' && step !== 'vla+cdp') await this.hearPage(intent.window)
        if (!foreground) {
          // A route to the page goes past the helper, so the helper watches the front for it (keepFront).
          if (step !== 'cdp' && step !== 'vla+cdp') return undefined
          const front = await this.keepFront(caller, info)
          return async receipt => { const taken = await front(); if (taken) receipt.detail = { ...receipt.detail, ...taken } }
        }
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
          foregroundUsed = this.foregroundOf(leave ?? guardedLeave) ?? foregroundUsed
          const restored = await (leave ?? guardedLeave)?.()
          guardedLeave = undefined
          if (step === 'vla+foreground') {
            receipt.detail ??= { tookFocus: false, focusRestored: null }
            noteVlaHandback(receipt.detail.vla ?? [], restored === undefined ? undefined : this.handback(caller, restored), receipt.detail)
          } else if (restored !== undefined) {
            receipt.detail = { ...receipt.detail, ...this.handback(caller, restored) }
          }
        }
      },
    }
    // A route is started once its gate has let it through. Until one is, nothing of this intent has been sent. A
    // route is several calls, and what it answers does not say what the earlier ones sent: an intent whose route was
    // started keeps its window whatever the route answered.
    let routeRan = false
    const gate = ctx.gate!
    ctx.gate = async (step, routedIntent) => { const after = await gate(step, routedIntent); routeRan = true; return after }
    // Use the same native routes with a per-call delivery guard. Opaque CDP and model
    // operations cannot bind their next input to the target that was approved.
    if (guarded && (!this.registry.helper || info.window < 0)) {
      await this.giveBack(caller, lease)
      const result = refused(new ScreenRefusal('policy_denied', 'Target policy requires native actions'))
      const blocker = await this.blockerNow(caller, intent.window, info)
      if (blocker) result.blocker = blocker
      return result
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
        approvedAct = true
      }),
    }), { now: this.options.now }) : this.router
    const openBefore = this.registry.cdpFor(intent.window)?.dialog
    const result = await untilStopped(() => this.pageInputEnded(caller, lease), () => router.run(routed, ctx))
    const targetBlocker = blockerFromWindow(info, this.registry.surface)
    // A failed intent says nothing about its point and uses nothing up: the hint is for input that went through.
    const hint = result.ok ? this.pointHint(caller, current, [aims.target, aims.from, aims.to, aims.container]) : undefined
    if (hint) result.hint = hint
    if (targetBlocker && result.ok && result.detail?.effect === 'no_effect' && result.detail?.already !== true) {
      result.blocker ??= targetBlocker
      result.hint = unresponsiveBlockerHint(targetBlocker)
    } else if (targetBlocker && !result.ok && result.error && result.error.code === 'unavailable' && result.error.detail?.helper === true) {
      result.blocker ??= targetBlocker
      const message = result.error.message.includes('a person needs to act')
        ? result.error.message
        : `${result.error.message.replace(/[\s.]*$/, '')}. ${unresponsiveBlockerHint(targetBlocker)}`
      result.error = { ...result.error, retryable: false, message }
    }
    const dialog = this.registry.cdpFor(intent.window)?.dialog
    if (dialog) result.dialog = dialog
    // What a dialog says is the page's text. An intent that a person let read the tree keeps it, as an act that was
    // let read it does. Any other caller that is not given that text is told the dialog by its kind, in `dialog`,
    // in the refusal the intent ended with and in the attempts that a dialog ended (dialogTold).
    const withheld = approved.has('observe.ax') ? undefined : this.axWithheldFrom(caller, info)
    if (withheld) {
      if (dialog) result.dialog = dialogWithout(dialog, withheld)
      if (result.error) result.error = refusedWithoutDialogWords(result.error, withheld)
      // An attempt that a dialog ended is said with the kind of the dialog the page shows now, or with none.
      result.attempts = result.attempts.map(attempt => attemptWithoutDialogWords(attempt, dialog?.type, withheld))
    }
    // One that opened under an intent whose input went out, whole or in part, is this session's to dismiss as it leaves.
    if (dialog && dialog !== openBefore && (result.ok || result.error?.detail?.reason === 'delivery_unknown')) this.raisedByAct.add(dialog)
    const late = this.lateFocusOf(caller)
    if (late) result.lateFocus = late
    // The router already checked a failed plan. Successful actions and refusals before planning need one check too.
    if (!result.blocker && (result.ok || (!result.attempts.length && !result.skipped.length))) {
      const blocker = await this.blockerNow(caller, intent.window, info)
      if (blocker) result.blocker = blocker
    }
    // Input that ended because its lease did says why, as an act does, and so does input that the helper refused
    // while everything is stopped: a route's refusal is passed on by the router as it came.
    const why = result.error && this.endedBy(caller, result.error, [lease, foregroundUsed])
    if (result.error && why) result.error = { ...why.toJSON(), detail: { ...result.error.detail, ...why.detail } }
    // A route's input went and the stop came before its check: said as that stop, as for an act. A route whose
    // reply was lost names no route that went (`backendUsed`), and keeps its own error.
    const unchecked = result.backendUsed && this.stoppedBeforeCheck(caller, result.verification, intent.verb, result.backendUsed, lease)
    if (unchecked) result.error = unchecked.toJSON()
    // No route was started, so nothing was sent: the lease this intent took for itself is given back.
    if (!routeRan) await this.giveBack(caller, lease)
    // As for an act (`explain`): an intent that its client cancelled is not one to make again once a route's input went
    // out. What the intent itself says went (`sent`) counts, as what the refusal counts does: the cancel may have been
    // seen by a step that had sent nothing yet, after one that had.
    if (result.error?.retryable === true && result.error.detail?.reason === 'cancelled' && (result.sent === true || wentOut(result.error.detail))) result.error = { ...result.error, retryable: false }
    // An intent writes no `screen.act` line, so its picture is on this one. A look a person approved for one of its routes covers it.
    if (guarded ? approvedAct : routeRan) {
      if (batchShot) batchShot.window = intent.window
      if (wanted) result.afterShot = await this.lookAfter(caller, intent.window, approved)
    }
    // What changed, for an intent that succeeded or sent input: read now that every route has handed back a front
    // it took. One that failed and sent nothing left the window as it found it.
    if (block && (result.ok || result.sent)) result.changed = await block(intent.window, approved)
    this.leases.touch(intent.window)
    this.record('intent.result', caller, {
      ...(info.bundle ? { bundle: info.bundle } : {}), effect: result.ok ? 'ok' : 'failed',
      ...(result.error ? { reason: guarded ? result.error.code : refusalAudit(result.error, intent) } : {}),
      detail: {
        verb: intent.verb, window: intent.window, backendUsed: result.backendUsed, triedBackends: result.triedBackends, elapsedMs: result.elapsedMs,
        ...(result.blocker ? { blocker: result.blocker.kind } : {}),
        // A target found outside the visible part of the window, and whether it came into view before the act.
        ...(result.detail?.offscreen === true ? { offscreen: true, scrolledIntoView: result.detail.scrolledIntoView === true } : {}),
        // What any of its routes said of the pasteboard: a paste, or one that was kept from it.
        ...Object.assign({}, ...result.attempts.map(attempt => pasteboardOf(attempt.detail)), pasteboardOf(result.detail)),
        ...shotAudit(result.afterShot),
      },
    })
    // What the intent's act said it acted on is held to the same limit, wherever the answer has it: in its detail,
    // and in the detail of the error of an act that was delivered and failed. The routes read it whole.
    const acted = heldActed(result.detail?.acted), failed = heldActed(result.error?.detail?.acted)
    if (result.detail && acted !== result.detail.acted) result.detail = { ...result.detail, acted }
    if (result.error?.detail && failed !== result.error.detail.acted) result.error = { ...result.error, detail: { ...result.error.detail, acted: failed } }
    // An intent whose lease was given back or is gone is not one to make again once anything of it went out, as for an
    // act (`notAgainOnceSent`).
    if (result.error?.retryable === true && LEASE_GONE.has(result.error.detail?.reason) && (result.sent || wentOut(result.error.detail))) result.error = { ...result.error, retryable: false }
    return result
  }

  protected withPoints(intent: Intent, info: WindowInfo, caller: Caller, own?: ReadonlySet<string>): Intent {
    switch (intent.verb) {
      case 'click': case 'set_field': case 'choose': return { ...intent, target: this.spec(intent.target, info, caller, own) }
      case 'drag': return { ...intent, from: this.spec(intent.from, info, caller, own), to: this.spec(intent.to, info, caller, own) }
      case 'scroll_until': return intent.container !== undefined ? { ...intent, container: this.spec(intent.container, info, caller, own) } : intent
      default: return intent
    }
  }

  // Health
}
