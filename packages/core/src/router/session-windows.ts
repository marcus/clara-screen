/** Windows: listing and waiting for them, resolving one, moving, closing and the clipboard, blockers and points in a shot. */
import type { CdpBackend } from '../capabilities/cdp-backend.ts'
import type { BrowserIdentity } from '../capabilities/cdp-browser.ts'
import { windowFromHelper } from '../capabilities/helper-port.ts'
import { blockerFromWindow, isConsentWindow } from '../capabilities/types.ts'
import type { ActRequest, ActTarget, BlockerInfo } from '../capabilities/types.ts'
import type { Lease, LeaseKey } from '../leases.ts'
import { isActClass, refusalFor } from '../policy/index.ts'
import type { ActionClass, PolicyRequest } from '../policy/index.ts'
import { windowPoint } from '../shots.ts'
import type { Shot } from '../shots.ts'
import { ScreenRefusal } from '../types.ts'
import type { Caller, DialogTold, Frame, Point, ShotPoint, WindowInfo } from '../types.ts'
import { actRefusal, refusalAudit } from './act-audit.ts'
import { dialogWithout } from './act-text.ts'
import { pinAction } from './target-facts.ts'
import type { TargetInput, TargetSpec } from './types.ts'
import { SessionCore } from './session-core.ts'
import { BORROW_HINT, CLOSE_SETTLE_MS, MOST_EXIT_DIALOGS, NEVER_SEEN_MS, USED_WINDOWS_MAX, WINDOW_ACTIONS, WINDOW_CACHE_MS, cancelledWait, fold, isObject, isShotPoint, isUnknownOp, leftNothing, openedSince, pause, poll, restAfter, titleFilter, titleHas, unidentified, unresponsiveBlockerHint, waitBudget } from './session-support.ts'
import type { ClipboardRequest, ClipboardResult, ExitDialogs, PointInput, PolicyLeftOut, PolicyPreview, SessionActRequest, WindowActionRequest, WindowActionResult, WindowFrameRequest, WindowFrameResult, WindowsFilter, WindowsWait, WindowsWaitResult } from './session-types.ts'

export abstract class SessionWindows extends SessionCore {
  /**
   * What becomes of the JavaScript dialogs that pages are showing as `caller` leaves. A host asks this before it
   * closes the connections to its pages: closing sends nothing (CdpBackend.close), and over DevTools only the
   * connection that saw a dialog open can answer it, so on a page with no window of its own a dialog left behind
   * holds the page until it is reloaded.
   *
   * Dismissing is input, as Cancel is. So a dialog is dismissed only where an act by this caller would be let
   * through with nobody asked: no person is asked on the way out, and a window that another caller holds is not
   * waited for. On a page that shows in a window of its own it is dismissed only when it came of something this
   * session sent, to the page or to its window: one that the page or a person raised there can be answered there,
   * by the person it may be meant for. A page that opens another dialog as it goes on from the answer has that one
   * dismissed too, up to MOST_EXIT_DIALOGS. Each dismissal is on the audit trail as the act it is, marked `onExit`,
   * and so is one that failed. The dialog that is dismissed, and said, is the one that was judged: where a person
   * answers it in the window while the window is asked about, and the page shows its next, that one is judged for
   * itself.
   *
   * Every other dialog stays open, and `left` says why in a word: the refusal an answer would have met
   * (`look_only`, `policy_denied`, `stopped`, `busy`), `needs_approval` where a person would have been asked,
   * `not_raised_here`, `more_dialogs`, or `delivery_unknown` for one whose answer went out and was not seen to
   * arrive, here or in an act before it: that one is not answered a second time. A page this caller may not read
   * is passed over: nothing is sent to it, and nothing is said of it. Never throws, and a dialog that was left is
   * said once to the caller it was left for: another caller that leaves later is judged for itself.
   */
  async leaveDialogs(caller: Caller): Promise<ExitDialogs> {
    const out: ExitDialogs = { dismissed: [], left: [] }
    for (const window of this.registry.cdpWindows()) {
      const page = this.registry.cdpFor(window)
      for (let sent = 0; page?.dialog && !this.leftOpen.get(page.dialog)?.has(caller.id); ) {
        // The window and the stop are asked about first. Either can take a round trip to the helper, and a person
        // may answer the dialog in its window meanwhile, with the page showing its next: the dialog that is judged,
        // said and dismissed is the one the page shows after that.
        const info = await this.readablePage(window, page)
        const actionClass = info && this.actClass(info, false)
        const refused = info && actionClass ? await this.exitRefusal(caller, info, actionClass) : undefined
        const dialog = page.dialog
        if (!dialog || this.leftOpen.get(dialog)?.has(caller.id)) break
        const looked = (): void => { this.leftOpen.set(dialog, (this.leftOpen.get(dialog) ?? new Set<string>()).add(caller.id)) }
        if (!info || !actionClass) { looked(); break }
        let reason = refused
          // An answer went out for it already and was not seen to arrive: it is not answered a second time.
          ?? (page.dialogAnswerUnseen ? 'delivery_unknown'
            : window >= 0 && !page.dialogRaisedHere && !this.raisedByAct.has(dialog) ? 'not_raised_here' : sent >= MOST_EXIT_DIALOGS ? 'more_dialogs' : undefined)
        if (!reason) {
          const line = { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}) }, what = { answer: 'dismiss', dialog: dialog.type, onExit: true }
          try {
            await page.answerDialog(false, undefined, dialog)
            sent += 1
            out.dismissed.push({ window, ...this.dialogTold(caller, info, dialog) })
            this.record('screen.act', caller, { ...line, effect: 'ok', detail: { window, act: 'dialog', methodUsed: 'cdp', ...what } })
            continue
          } catch (error) {
            // Another dialog took its place as the dismissal went to be written, so nothing was written. That one is
            // judged for itself, as one more of the dialogs this takes on.
            if (error instanceof ScreenRefusal && error.detail?.reason === 'dialog_changed' && page.dialog !== dialog) { sent += 1; continue }
            const said = error instanceof ScreenRefusal ? error.detail?.reason ?? error.code : undefined
            reason = typeof said === 'string' && /^[a-z_]{1,48}$/.test(said) ? said : 'failed'
            // It was tried, and where its reply was lost it may have landed: the trail has the attempt either way.
            this.record('screen.act', caller, { ...line, effect: 'refused', reason: actRefusal({ act: 'dialog', window, name: 'dismiss' }, error), detail: { window, act: 'dialog', ...what } })
          }
        }
        looked()
        out.left.push({ window, ...this.dialogTold(caller, info, dialog), reason })
        break
      }
    }
    return out
  }

  /** The window of a page as an act on it reads it, or undefined for a page this session may say nothing of: one policy hides, or one whose browser is not told yet. */
  protected async readablePage(window: number, page: CdpBackend): Promise<WindowInfo | undefined> {
    try {
      if (window < 0 && this.unread(await page.browserNow())) return undefined
      const info = await this.windowInfo(window)
      return this.policy.access(info.bundle, info.detail !== undefined) === 'hidden' ? undefined : info
    } catch { return undefined }
  }

  /**
   * The code of the refusal that an act on this page by `caller` would meet before anything was sent or anyone
   * asked, if it would meet one. A stop is asked for as an act asks before it takes its lease (lease): a command
   * that has not spoken to the helper yet asks it first whether everything is stopped.
   */
  protected async exitRefusal(caller: Caller, info: WindowInfo, actionClass: ActionClass): Promise<string | undefined> {
    try {
      if (this.registry.helper?.port.state().connected === false) await this.refuseStoppedOnceAsked(caller)
      else this.refuseStopped(caller)
    } catch { return 'stopped' }
    // A session with a target classifier takes native acts only (unsupportedTarget).
    if (this.policy.requiresFacts) return 'policy_denied'
    const decision = this.policy.evaluate({ caller, actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false })
    // Somebody could be asked. Nobody is, by a caller that is leaving: it would wait on them with its work done.
    if (decision.effect !== 'allow') return decision.effect === 'prompt' ? 'needs_approval' : refusalFor(decision).code
    // Another caller holds the window: an act would wait behind it, and the dialog may be that caller's to answer.
    const holder = this.leases.get(info.window)
    return holder && holder.caller.id !== caller.id ? 'busy' : undefined
  }

  /**
   * What policy would decide for a call of this class, with nobody asked and nothing written to the trail.
   *
   * With `window` it is the decision the call gets at this moment. The window is read as a call reads it, so one
   * that is not there, or that nothing may be asked of, is refused as the call is. Policy is then asked what
   * `authorize` asks: with the window's app, a page held to another app's rule, one of the system's own windows,
   * and what the session knows of the person. The window says which app it is and the session knows the person, so
   * `bundle` and `userActive` are refused beside it. The clipboard is the person's and no app's: its class is
   * decided with no app, as a clipboard call decides it, and a copy from a window is an act in it besides.
   *
   * Without a window it is decided on what the request says and on nothing of the session's: the class, the
   * caller's profile, the rule of the app whose `bundle` is given, `userActive` as given. `leftOut` then says what
   * that left out (see PolicyPreview).
   */
  async previewPolicy(caller: Caller, actionClass: ActionClass, at: { window?: number; bundle?: string; userActive?: boolean } = {}): Promise<PolicyPreview> {
    const leftOut: PolicyLeftOut[] = []
    let request: PolicyRequest
    if (at.window !== undefined) {
      if (at.bundle !== undefined || at.userActive !== undefined) {
        throw new ScreenRefusal('bad_request', 'a preview for a window takes the app from the window and the person\'s activity from the session: leave out bundle and userActive, or leave out window')
      }
      const info = await this.windowInfo(at.window)
      request = actionClass === 'clipboard' ? this.policyRequest(caller, actionClass) : this.policyRequest(caller, this.actionClassFor(actionClass, info.bundle), info)
    } else {
      request = { caller, actionClass: this.actionClassFor(actionClass, at.bundle), ...(at.bundle !== undefined ? { bundle: at.bundle } : {}), ...(at.userActive !== undefined ? { userActive: at.userActive } : {}) }
      // A clipboard call is decided with no app and no window, so a preview of its class left neither out.
      if (actionClass !== 'clipboard') leftOut.push(...(at.bundle === undefined ? ['app' as const] : []), 'window')
    }
    const decision = this.policy.evaluate(request)
    // Whether the person is idle decides a foreground act under an idle-only profile, unless the helper asks them itself.
    const idleOnly = request.actionClass === 'act.foreground' && this.policy.profileFor(caller).profile.idleOnlyForeground === true
    if (idleOnly && !request.foregroundHandoff && (at.window === undefined || request.userActive === undefined)) leftOut.push('userActivity')
    if (isActClass(request.actionClass) && this.policy.requiresFacts) leftOut.push('target')
    return { ...decision, ...(leftOut.length ? { leftOut } : {}) }
  }

  /**
   * Pages with no native window, each under the bundle id whose rules govern it: the browser that serves it, or
   * what policy holds an unknown browser to, which the page's `detail` then says. A page policy hides is listed unread.
   */
  protected pageWindows(): Promise<WindowInfo[]> {
    return this.registry.virtualWindows(browser => ({ bundle: this.policy.pageBundle(browser), unread: this.unread(browser) }))
  }

  /**
   * Whether nothing may be asked of a page: policy hides it, or its browser lookup has not told, so that an app
   * that is hidden may be the one that serves it.
   */
  protected unread(browser: BrowserIdentity): boolean {
    return browser.undecided === true || this.policy.access(this.policy.pageBundle(browser), !browser.bundle) === 'hidden'
  }

  /**
   * The window to ask about a blocker, for this caller: none when it has a page that may not be read for it. The
   * look at a page is a read of the page's title and of its text, made in the page (CdpBackend.blocker), and where
   * it finds a wall the caller is given the title. So it is made only where policy lets the caller read the page's
   * text without asking. Not on a page that policy hides or whose browser lookup has not told, with no window of
   * its own or bound to one. Not for a caller whose reads there are denied or go to a person: nobody is asked for
   * this look. Not without a caller. A page bound to a window goes by that window's app, so where the window was
   * not looked up (`info`) its page is not read. With no window to ask about, the look is at the desktop alone:
   * the helper's word on the lock screen and the system's own prompts, which reads no page.
   */
  protected async unhidden(caller: Caller | undefined, window?: number, info?: WindowInfo): Promise<number | undefined> {
    const page = window !== undefined ? this.registry.cdpFor(window) : undefined
    if (window === undefined || !page) return window
    if (!caller) return undefined
    let whose: Pick<PolicyRequest, 'bundle' | 'unidentified' | 'undecided' | 'unasked' | 'systemChrome'>
    if (window < 0) {
      const browser = await page.browserNow()
      if (this.unread(browser)) return undefined
      // As the page is listed (CapabilityRegistry.virtualWindows): under the rule it is held to, and said to be held to it.
      whose = { bundle: this.policy.pageBundle(browser), ...(browser.bundle ? {} : { unidentified: browser.reason ?? 'unknown', ...(browser.unasked ? { unasked: true as const } : {}) }) }
    } else {
      if (!info) return undefined
      whose = { ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}) }
    }
    return this.policy.evaluate({ caller, actionClass: 'observe.ax', ...whose, userActive: false }).effect === 'allow' ? window : undefined
  }

  protected async listWindows(options?: { app?: string; ownerBundle?: string; onScreenOnly?: boolean; agent?: Caller }, whole = false): Promise<WindowInfo[]> {
    const helper = this.registry.helper
    // An app's own windows are never pages (see appWindows): that listing asks nothing of a page or about its
    // browser, and a helper that cannot answer it is not hidden behind a page that could be listed.
    const pages = options?.ownerBundle ? [] : await this.pageWindows()
    let real: WindowInfo[] = []
    if (helper) {
      // A host with pages still lists them when the helper is away. `whole` is for a caller that cannot take such a
      // list for an answer: the helper's refusal is its answer.
      try { real = await helper.windows(options) } catch (error) { if (!pages.length || whole) throw error }
    }
    const all = [...real, ...pages]
    const at = this.now()
    this.windowCache.clear()
    for (const info of all) this.windowCache.set(info.window, { info, at })
    return all
  }

  protected async windowInfo(window: number): Promise<WindowInfo> {
    if (!Number.isInteger(window)) throw new ScreenRefusal('bad_request', 'window must be a window number')
    const cached = this.windowCache.get(window)
    // What was listed of a page before its browser lookup had told stands only until it has.
    if (cached && this.now() - cached.at < WINDOW_CACHE_MS && !(cached.info.detail?.undecided && await this.browserTold(window))) return cached.info
    const one = await this.helperWindow(window)
    if (one) return one
    const info = (await this.listWindows()).find(w => w.window === window)
    // A list of pages alone cannot say that a native window is not there: the helper's refusal to list is the answer.
    if (!info) throw (window >= 0 ? await this.nativeGap() : undefined) ?? new ScreenRefusal('no_window', `there is no window ${window}`)
    return info
  }

  protected async browserTold(window: number): Promise<boolean> {
    const page = this.registry.cdpFor(window)
    return page !== undefined && (await page.browserNow()).undecided !== true
  }

  /**
   * The window read again, whatever was read before: after a wait for a person it may have another size, and what
   * is aimed by a picture is judged against the window as it is when the input goes out.
   */
  protected windowAgain(window: number): Promise<WindowInfo> {
    this.windowCache.delete(window)
    return this.windowInfo(window)
  }

  /**
   * One window from the helper, without listing them all: a command that names its window starts with nothing
   * cached, and the whole list costs seconds. Undefined when this is not the helper's to answer (a page's window,
   * no helper) or the helper does not have the op, and the list is read instead. A refusal that is about the window
   * or the desktop (`no_window`, `hidden_app`, `locked`) is the answer, and is thrown as it is.
   */
  protected async helperWindow(window: number): Promise<WindowInfo | undefined> {
    const helper = this.registry.helper
    if (!helper || window < 0) return undefined
    let reply
    try { reply = await helper.request('window_info', { window }) } catch (error) { if (isUnknownOp(error)) return undefined; throw error }
    if (!isObject(reply.window)) return undefined
    const info = helper.windowTold(reply.window)
    this.windowCache.set(info.window, { info, at: this.now() })
    return info
  }

  /**
   * The helper's refusal to list windows, on a host where a list comes back without it. One with attached pages
   * lists them even when the helper cannot list (a locked screen, a helper that is not running), so that a page
   * stays usable. Such a list has no native window in it, and by itself reads as if none were open.
   */
  protected async nativeGap(app?: string): Promise<ScreenRefusal | undefined> {
    const helper = this.registry.helper
    if (!helper || !this.registry.cdpWindows().some(w => w < 0)) return undefined
    try { await helper.windows({ ...(app ? { app } : {}), onScreenOnly: true }) } catch (error) {
      return error instanceof ScreenRefusal ? error : new ScreenRefusal('unavailable', error instanceof Error ? error.message : String(error))
    }
    return undefined
  }

  /**
   * `windows`, and with it why the native windows are missing when they are: `nativeError` is the helper's refusal
   * when the list holds attached pages only because the helper could not list. Without a page to list, the refusal
   * is thrown as it always was.
   */
  async listing(caller: Caller, options: Parameters<SessionWindows['windows']>[1] = {}): Promise<{ windows: WindowInfo[]; nativeError?: ReturnType<ScreenRefusal['toJSON']> }> {
    const windows = await this.windows(caller, options)
    // Only a list with no native window in it can be one the helper did not give.
    const gap = windows.some(w => w.window >= 0) ? undefined : await this.nativeGap(options.app?.trim() || undefined)
    return { windows, ...(gap ? { nativeError: gap.toJSON() } : {}) }
  }

  /** Every window the caller may know about. Apps policy hides are left out, and macOS's own windows when `systemChrome` is off. */
  async windows(caller: Caller, options: WindowsFilter = {}): Promise<WindowInfo[]> {
    titleFilter(options)
    await this.authorize(caller, 'observe.metadata')
    return this.matchingWindows(caller, options)
  }

  /** The listing behind `windows`, with nobody asked. `whole`: a list the helper could not give is refused, not left to the pages alone. */
  protected async matchingWindows(caller: Caller, options: WindowsFilter, whole = false): Promise<WindowInfo[]> {
    const chrome = this.systemChrome && options.systemChrome !== false
    // Case- and accent-insensitive like the helper's filter, so this second pass never drops a window it kept.
    const app = options.app?.trim() ? fold(options.app.trim()) : undefined
    const title = titleFilter(options)
    // Filtered here as well as by the helper, so an older helper that ignores `app` answers the same.
    const named = (w: WindowInfo): boolean => (!app || [w.app, w.bundle, w.panelFor].some(v => v !== undefined && fold(v).includes(app)))
      && (title === undefined || titleHas(w.title, title) === true)
    // The helper compares the filter as it is given: it is asked with plain single spaces, as most names have them.
    const windows = await this.listWindows({ ...(app ? { app: options.app!.trim().replace(/\s+/gu, ' ') } : {}), ...(options.onScreenOnly ? { onScreenOnly: true } : {}), agent: caller }, whole)
    // The window server gives titles only with the Screen Recording grant. Without it every title is empty: the
    // filter would keep nothing, and a wait for a window to go would take that for gone.
    if (title !== undefined && this.registry.helper?.port.state().hello?.grants?.screen === false) {
      throw new ScreenRefusal('no_grant', 'titleContains needs the Screen Recording grant: without it the helper reads no window title. Filter by app, or grant it.', { detail: { grant: 'screen_recording' } })
    }
    return windows.filter(w => this.policy.access(w.bundle, w.detail !== undefined) !== 'hidden' && (chrome || w.systemChrome !== true) && named(w)
      && (!options.onScreenOnly || (w.onScreen !== false && !w.minimized)))
      // A page attached to a real window says here, as a page of its own does, that it waits on a dialog. Either
      // says what the dialog says only to a caller that is given the page's text (dialogTold).
      .map(w => { const dialog = w.window >= 0 ? this.registry.cdpFor(w.window)?.dialog : w.dialog; return dialog ? { ...w, dialog: this.dialogTold(caller, w, dialog) } : w })
      // A window this caller opened itself is marked for it, and for nobody else: the list is kept for the next
      // caller too, so the mark is put on a copy.
      .map(w => w.window >= 0 && this.registry.helper?.opened(w.window, caller.id) ? { ...w, own: true as const } : w)
  }

  /** Keys, typing, a set_value that may type, and a copy (Command+C) are refused on a consent prompt. */
  protected checkKeyTarget(info: WindowInfo): void {
    if (isConsentWindow(info)) {
      throw new ScreenRefusal('bad_request', 'Return picks the default button. Keystrokes reach the key window, which may be another window. Click the named button instead.', {
        retryable: false, detail: { reason: 'keys_on_consent', blocker: blockerFromWindow(info, this.registry.surface) },
      })
    }
  }

  /**
   * The same list, waited for: until a window matches `app` or `titleContains`, or with `gone` until none does. For
   * a window an act of the caller's did not open (`$new` is for those): a page that opens one by itself, a dialog
   * that closes when its work is done.
   *
   * The time running out is a `timeout` refusal, as for `ax`: its detail has `windows`, the list as it stands (empty,
   * or after a `gone` wait what is still there). A helper that cannot list ends the wait at once with its refusal: a
   * locked screen is not waited out, and a list without the helper's windows cannot show that one has gone.
   */
  async waitWindows(caller: Caller, options: WindowsWait): Promise<WindowsWaitResult> {
    const { waitMs, gone, signal, ...filter } = options
    if (gone !== undefined && typeof gone !== 'boolean') throw new ScreenRefusal('bad_request', 'gone must be a boolean')
    if (waitMs === undefined) throw new ScreenRefusal('bad_request', 'gone is a wait: give waitMs beside it, the time to wait for no matching window (0 looks once)')
    waitBudget(waitMs)
    if (titleFilter(filter) === undefined && !(typeof filter.app === 'string' && filter.app.trim())) {
      throw new ScreenRefusal('bad_request', 'a window wait needs app or titleContains: say which window to wait for')
    }
    if (signal?.aborted) throw cancelledWait({ waitedMs: 0 })
    await this.authorize(caller, 'observe.metadata')
    const start = this.now()
    const elapsed = () => Math.round(this.now() - start)
    let seen = false
    for (;;) {
      if (signal?.aborted) throw cancelledWait({ waitedMs: elapsed() })
      // The helper lists a window that is off screen (its app hidden, another Space) only when it has a title, and
      // the window server gives titles only with the Screen Recording grant. Without it the windows of an app that
      // was hidden drop out of the list, which is not gone. Asked before every look: a grant can go during a wait.
      if (gone && this.registry.helper?.port.state().hello?.grants?.screen === false) {
        throw new ScreenRefusal('no_grant', 'A wait for windows to go needs the Screen Recording grant: without it the helper reads no window title, and it lists the windows of a hidden app, or of another Space, only by their titles. They would read as gone. Grant it, or check another way.', { detail: { grant: 'screen_recording' } })
      }
      const began = this.now()
      // A host of pages alone has no helper to ask. Anywhere else its windows are part of the answer.
      const windows = await this.matchingWindows(caller, filter, this.registry.surface !== 'headless-cdp')
      seen ||= windows.length > 0
      const left = waitMs - elapsed()
      if (!gone && windows.length) return { windows, waitedMs: elapsed() }
      // A window that was listed and is no longer has gone. One that never was may not have opened yet, as right
      // after the act that opens it: the wait goes on looking for NEVER_SEEN_MS, or to the end of its budget if that
      // is sooner, before it says that it never saw one.
      const unseenFor = seen ? 0 : Math.min(left, NEVER_SEEN_MS - elapsed())
      if (gone && !windows.length && unseenFor <= 0) return { windows, waitedMs: elapsed(), gone: true, ...(seen ? {} : { neverSeen: true as const }) }
      // Time up is a refusal, as for an element. After a gone wait its detail has the windows that are still there.
      if (left <= 0) throw new ScreenRefusal('timeout', gone ? 'A matching window was still there when the wait budget ended.' : 'No matching window appeared within the wait budget.', {
        retryable: true, detail: { waitedMs: elapsed(), windows },
      })
      await pause(Math.min(left, restAfter(this.now() - began), ...(gone && unseenFor > 0 ? [unseenFor] : [])), signal)
    }
  }

  async clipboard(caller: Caller, request: ClipboardRequest): Promise<ClipboardResult> {
    const invalid = () => new ScreenRefusal('bad_request', 'Clipboard needs read, write with text, or copy with a native window. Only read and copy accept includeTypes.')
    if (!isObject(request)) throw invalid()
    const { action } = request
    const allowed = action === 'write' ? ['action', 'text'] : action === 'copy' ? ['action', 'window', 'includeTypes'] : ['action', 'includeTypes']
    if (Object.keys(request).some(key => !allowed.includes(key))) throw invalid()
    const fields: Record<string, unknown> = { action }
    let window: number | undefined
    let held: Lease | undefined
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
    // The clipboard is the person's. A stopped caller neither reads nor writes it, and nobody is asked on its behalf:
    // a one-shot call asks the helper first whether everything is stopped, since nothing else of it has by then.
    await this.refuseStoppedOnceAsked(caller)
    await this.authorize(caller, 'clipboard', undefined, description)
    if (window) {
      const info = await this.windowInfo(window)
      this.checkKeyTarget(info)
      if (info.systemChrome) throw invalid()
      if (this.policy.requiresFacts) {
        this.preflight(caller, info, false)
        await this.authorize(caller, 'observe.ax', info)
        const shortcut: ActRequest = { window, act: 'keys', keys: ['cmd+c'] }
        Object.assign(fields, await pinAction(this.requireHelper(), info, shortcut,
          facts => this.authorizeTarget(caller, info, facts, false)))
      } else await this.authorize(caller, this.actClass(info, false), info, description)
      fields.window = window
      held = await this.lease(caller, window)
      fields.lease = held.id
    }
    const audit = { actionClass: 'clipboard' as const, detail: { action, window } }
    try {
      const reply = await this.requireHelper().request('clipboard', fields)
      const restoration = window ? 'restored' : 'notRequested'
      if (reply.restoration !== restoration) throw new ScreenRefusal('unavailable', 'Missing clipboard receipt')
      const result: ClipboardResult = { restoration }
      // An answer that says the clipboard holds an item marked concealed hands on nothing of it, whatever came beside that word.
      const concealed = reply.concealed === true
      if (concealed) result.concealed = true
      if (!concealed && action !== 'write' && typeof reply.text === 'string') result.text = reply.text
      if (!concealed && fields.include_types && Array.isArray(reply.types) && reply.types.every((s: unknown) => typeof s === 'string')) result.types = reply.types
      if (reply.clipboard_changed === true) result.clipboardChanged = true
      if (window) this.leases.touch(window)
      this.record('screen.clipboard', caller, { ...audit, effect: restoration })
      return result
    } catch (error) {
      const ended = this.explain(caller, error, held)
      if (ended !== error) { this.record('screen.clipboard', caller, { ...audit, effect: 'refused' }); throw ended }
      // A lost reply can follow delivery. Never replay or expose helper diagnostics.
      const refusal = error instanceof ScreenRefusal ? error : undefined
      const detail: Record<string, unknown> = {}
      const status = refusal?.detail?.restoration
      const code = refusal?.detail?.clipboardCode
      if (typeof status === 'string' && ['unchanged', 'restored', 'skippedChanged', 'failed', 'notRequested'].includes(status)) detail.restoration = status
      if (typeof code === 'string' && ['busy', 'accessDenied', 'unreadable', 'tooLarge', 'changed', 'sendFailed', 'timeout', 'writeFailed', 'restoreFailed', 'marked'].includes(code)) detail.clipboardCode = code
      if (refusal?.detail?.clipboardChanged === true) detail.clipboardChanged = true
      // The port's advice for a reply that was lost holds no helper text, so the caller still gets it, in our words.
      const lost = refusal?.detail?.reason === 'delivery_unknown'
      if (lost) detail.reason = 'delivery_unknown'
      const advice = !lost ? '' : `. It ${refusal.code === 'timeout' ? 'may still be running or ' : ''}may have taken effect: read the clipboard before sending it again`
      // A copy that sent nothing because a copy or cut key of the person's came: `changed` beside `unchanged` is that
      // case and no other, and the sentence says it in our words, so that the two do not read as a contradiction.
      const theirs = !lost && action === 'copy' && detail.clipboardCode === 'changed' && detail.restoration === 'unchanged'
      // A copy on a clipboard that holds an item marked transient or concealed: the helper saves no such clipboard,
      // so it sent nothing. That is `marked` and not `busy`, which is another clipboard call at work and over in a
      // moment. The sentence says what it is and what to do next, since the code alone says neither.
      const marked = !lost && action === 'copy' && detail.clipboardCode === 'marked'
      const why = theirs ? ": a copy or cut key of the person's came just before or during this copy, so nothing was sent and the clipboard was left as it is. The selection was not copied"
        : marked ? ': the clipboard holds an item that its app marked as not to be kept, as a password manager marks a secret and a tool marks a text it stages for a moment. Such an item is not saved, so nothing was sent and the selection was not copied. A staged text is gone in a moment, and a secret stays until the person copies something else. Until then read the text another way, and leave the clipboard as it is'
        : ''
      this.record('screen.clipboard', caller, { ...audit, effect: 'refused' })
      throw new ScreenRefusal(refusal?.code ?? 'unavailable', 'Clipboard operation failed' + why + advice, { retryable: false, detail })
    } finally {
      if (window) this.windowCache.delete(window)
    }
  }

  /**
   * Move or resize a native window in global points, without raising it. Readback decides success. A result that
   * answers `ok: false` names the blocker on the desktop, when there is one, and so does the detail of a refusal
   * once the change has its window, its permission and its lease, as with an act.
   */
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
    this.refuseStopped(caller)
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
      // A window that is not where it was asked to be answers `ok: false`, and like any failure names what is in the way.
      const blocker = matched ? undefined : await this.blockerNow(caller, window, info)
      return { window, ok: matched, before, after, requested, moved, resized, effect, ...(blocker ? { blocker } : {}) }
    } catch (thrown) {
      const error = this.explain(caller, thrown, lease)
      this.record('screen.window', caller, { actionClass, bundle: info.bundle, effect: 'refused', reason: refusalAudit(error), detail: { window } })
      if (leftNothing(thrown)) await this.giveBack(caller, lease)
      // A change refused while it was being made names what a person must clear, as a refused act does.
      throw await this.withBlocker(caller, error, window, info)
    } finally {
      this.windowCache.delete(window)
    }
  }

  /**
   * Close, minimize or restore a native window without bringing it forward: a background act on that window, under
   * the same policy class, window lease and audit trail as any other. The helper presses the window's own close
   * button or sets its minimized state, and what the window is afterwards decides the result, never delivery alone.
   * A window that already was minimized, or already was not, is `ok` with `no_effect`.
   *
   * A close that leaves the window open is not `ok`. An app that stops to ask about unsaved changes opens a sheet or
   * a Save panel, and `windows` holds it for the caller to answer. A window that did close takes the caller's lease
   * on it along.
   *
   * Under a host's target classifier a close is refused: the helper presses the close button itself, and can neither
   * describe it to the host nor pin the press to what was approved. Minimize and restore press nothing, and stay
   * with window geometry under the bundle and profile policy.
   *
   * Any of the three on a window of a prompt app, a privacy consent prompt included, is `act.sensitive`, as quitting
   * the app is (`actionClassFor` with `gated`): an act on the prompt's buttons is ordinary, making it go unanswered is not.
   */
  async windowAction(caller: Caller, request: WindowActionRequest): Promise<WindowActionResult> {
    const { window, action } = request
    if (!Number.isInteger(window) || window <= 0 || window > 0xffffffff || !WINDOW_ACTIONS.includes(action)) {
      throw new ScreenRefusal('bad_request', `Supply a native window and an action: ${WINDOW_ACTIONS.join(', ')}.`)
    }
    this.refuseStopped(caller)
    // Asked for now, past the cache: what the window was a moment ago decides whether the action changed it.
    const info = await this.helperWindow(window) ?? await this.windowInfo(window)
    if (action === 'close' && this.policy.requiresFacts) {
      // A rule that denies outright answers first, as it does for an act.
      this.preflight(caller, info, false)
      this.unsupportedTarget()
    }
    // Closing, minimizing or restoring a prompt app's window is gated as quitting the app is: a consent prompt is
    // answered by its buttons, and making it go away unanswered is a person's call.
    const actionClass = this.actionClassFor(this.actClass(info, false), info.bundle, true)
    await this.authorize(caller, actionClass, info, `${action} window ${window}${info.app ? ` of ${info.app}` : ''}`)
    // A close reads the app's other windows too, to tell what it opened instead of closing.
    if (action === 'close') await this.authorize(caller, 'observe.metadata', info)
    const lease = await this.lease(caller, window)
    try {
      // What its app shows before the press. The window itself may be one the list leaves out (untitled on another
      // Space): the helper still closes it, so the list is not asked to hold it.
      const before = action === 'close' ? { owner: info, windows: await this.ownerWindows(info) } : undefined
      const reply = await this.requireHelper().request('window_manage', { window, action, lease: lease.id })
      if (reply.window !== window || typeof reply.closed !== 'boolean' || typeof reply.minimized !== 'boolean') {
        throw new ScreenRefusal('unavailable', 'Missing window state readback. Inspect the window before retrying.', { retryable: false })
      }
      let closed: boolean = reply.closed
      const minimized: boolean = !closed && reply.minimized
      let opened: WindowInfo[] | undefined
      if (before && !closed) {
        // Still there after the helper's own wait: closing late, asking first, or ignoring the press. Watch a little
        // longer for it to go or for its app to open something, and report whichever happened.
        const { result } = await poll(CLOSE_SETTLE_MS, async () => {
          const opened = openedSince(before, await this.ownerWindows(info))
          // Gone decides, read last: an app that shows another window as this one closes has still closed it.
          return await this.helperWindowGone(window) ? { gone: true, opened: [] } : { gone: false, opened }
        }, r => r.gone || r.opened.length > 0)
        closed = result.gone
        if (!closed) opened = result.opened
      }
      const ok = action === 'close' ? closed : !closed && minimized === (action === 'minimize')
      const effect = closed || opened?.length || minimized !== (info.minimized === true) ? 'changed' : 'no_effect'
      if (closed) {
        // A lease on a window that is gone holds nothing, and would be listed until it idled out. A batch that
        // keeps this window focused is told, so its next step is not refused for a lease the batch gave up itself.
        const hold = this.foregroundHolds.get(caller.id)
        if (hold) (hold.closed ??= new Set()).add(window)
        if (this.leases.get(window) === lease) await this.letGo(caller, window)
      } else this.leases.touch(window)
      this.record('screen.window', caller, { actionClass, bundle: info.bundle, effect, detail: { window, action, ok, closed, minimized } })
      return { window, ok, action, closed, minimized, effect, ...(opened ? { windows: opened } : {}) }
    } catch (thrown) {
      const error = this.explain(caller, thrown, lease)
      this.record('screen.window', caller, { actionClass, bundle: info.bundle, effect: 'refused', reason: refusalAudit(error), detail: { window, action } })
      if (leftNothing(thrown)) await this.giveBack(caller, lease)
      throw error
    } finally {
      this.windowCache.delete(window)
    }
  }

  /** Whether the helper no longer has a window by this number. False when it has, or cannot say. */
  protected async helperWindowGone(window: number): Promise<boolean> {
    try { await this.helperWindow(window); return false } catch (error) {
      if (error instanceof ScreenRefusal && error.code === 'no_window') return true
      throw error
    }
  }

  /**
   * Whether policy lets this caller act in the background on a window, at once or after someone approves. Nobody is
   * asked and nothing is taken: it is for telling a caller what it can do next, never for deciding an act. False
   * when the window cannot be read.
   */
  async mayAct(caller: Caller, window: number): Promise<boolean> {
    try {
      this.preflight(caller, await this.windowInfo(window), false)
      return true
    } catch { return false }
  }

  /**
   * A lease a caller asks for outright, to keep a window between calls. A hold keeps other callers and other clients
   * out of the window, so it is for a caller that could act there: one that policy lets do nothing in that window
   * (a profile that only looks, a look-only or hidden app) is refused as its act would be. Nobody is asked: an act
   * under the hold is authorized like any other. The foreground has no app to judge by: see `refuseForegroundHold`.
   */
  async hold(caller: Caller, window: LeaseKey): Promise<Lease> {
    this.refuseStopped(caller)
    if (window !== 'foreground') {
      const info = await this.windowInfo(window)
      const classes: ActionClass[] = this.actClass(info, false) === 'act.sensitive' ? ['act.sensitive'] : ['act.background', 'act.foreground']
      const asked = (actionClass: ActionClass) => ({ caller, actionClass, ...unidentified(info), ...(info.bundle ? { bundle: info.bundle } : {}), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false })
      if (classes.every(actionClass => this.policy.evaluate(asked(actionClass)).effect === 'deny')) {
        // Authorizing what is denied asks nobody: it records the decision and gives the reason an act would get.
        const denied = refusalFor(await this.policy.authorize(asked(classes[0]!)))
        throw new ScreenRefusal(denied.code, `${denied.message}. A window is held only by a caller that can act in it`, { ...(denied.retryable !== undefined ? { retryable: denied.retryable } : {}), ...(denied.detail ? { detail: denied.detail } : {}) })
      }
    } else this.refuseForegroundHold(caller)
    return this.lease(caller, window)
  }

  /**
   * What is in the way right now, if anything: what the OS has put there, and a wall on the page of `window` where
   * `caller` may read that page (unhidden). `info` is the window as it was looked up. Never throws.
   */
  protected async blockerNow(caller: Caller | undefined, window?: number, info?: WindowInfo): Promise<BlockerInfo | undefined> {
    try { return await this.registry.detectBlocker(await this.unhidden(caller, window, info)) } catch { return undefined }
  }

  /**
   * A refused click whose `tried` says that focus plus the control's key was left out because the app is behind
   * others (`ax_focus_key`, `not_in_front`), with the word that allows that key added to its sentence. Only an act
   * takes `borrowFocus`, so it is said here and not by the helper, whose sentences an intent reads too. Not said
   * where the running helper would not read it.
   */
  protected async borrowHinted(request: SessionActRequest, error: unknown): Promise<unknown> {
    if (!(error instanceof ScreenRefusal) || request.borrowFocus === true) return error
    const tried: unknown = error.detail?.tried
    if (!Array.isArray(tried) || !tried.some(way => isObject(way) && way.method === 'ax_focus_key' && way.result === 'not_in_front')) return error
    try {
      if ((await this.registry.helper?.hello())?.capabilities?.borrow_focus !== true) return error
    } catch { return error }
    return new ScreenRefusal(error.code, `${error.message.replace(/[\s.]*$/, '')}. ${BORROW_HINT}`, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), ...(error.sent !== undefined ? { sent: error.sent } : {}), detail: error.detail })
  }

  /** A refusal with the blocker on the desktop named in its detail, so a failed act says what a person must clear. */
  protected async withBlocker(caller: Caller, error: unknown, window: number, info: WindowInfo): Promise<unknown> {
    if (!(error instanceof ScreenRefusal)) return error
    const targetBlocker = blockerFromWindow(info, this.registry.surface)
    const unresponsive = targetBlocker !== undefined && error.detail?.helper === true && error.code === 'unavailable'
    if (error.detail?.blocker && !unresponsive) return error
    const existing = error.detail?.blocker as BlockerInfo | undefined
    const desktopBlocker = existing ? undefined : await this.blockerNow(caller, window, info)
    const blocker = existing ?? (desktopBlocker?.kind === 'locked' ? desktopBlocker : targetBlocker ?? desktopBlocker)
    if (!blocker) return error
    const message = unresponsive && blocker.kind !== 'locked' && !error.message.includes('a person needs to act')
      ? `${error.message.replace(/[\s.]*$/, '')}. ${unresponsiveBlockerHint(targetBlocker)}`
      : error.message
    const retryable = unresponsive ? false : error.retryable
    return new ScreenRefusal(error.code, message, {
      ...(retryable !== undefined ? { retryable } : {}),
      ...(error.sent !== undefined ? { sent: error.sent } : {}),
      detail: { ...error.detail, blocker },
    })
  }

  // Plumbing: observation

  /**
   * Why `caller` is not given the text of a window's accessibility tree by a call that is not a read of it: the
   * code a read would be refused with, or `needs_approval` where a person would be asked for the read. Nothing
   * where the caller may read that tree without anyone being asked. Nobody is asked here and nothing is written to
   * the trail: this only says what policy would answer. It is the one rule for the legend of an annotated look and
   * for what an act says of the elements it acted on.
   */
  protected axWithheldFrom(caller: Caller, info: WindowInfo): string | undefined {
    const decision = this.policy.evaluate({ caller, actionClass: 'observe.ax', ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false })
    if (decision.effect === 'allow') return undefined
    // A read that needs a person's yes is asked for only where somebody can be asked. Where nothing is set up to
    // ask, as under the stock command line and server, the read is refused, and the word is that refusal's.
    return decision.effect === 'prompt' && this.policy.asks ? 'needs_approval' : refusalFor(decision).code
  }

  /**
   * A page's JavaScript dialog as `caller` is told of it by a call that is not a read of the page: the window list,
   * an act, an intent, a call to the page by its method, a caller that leaves. What a dialog says, and what a
   * prompt came filled with, are the page's text, which `observe.ax` decides, whatever let the call through. So a
   * caller that may read the page's tree without anyone being asked is told the dialog whole. Any other is told
   * that it is open, its kind, and why its words are not there (axWithheldFrom, dialogWithout), which is what it
   * takes to answer the dialog or to leave it. Nobody is asked here.
   */
  protected dialogTold(caller: Caller, info: WindowInfo, dialog: DialogTold): DialogTold {
    const withheld = this.axWithheldFrom(caller, info)
    return withheld ? dialogWithout(dialog, withheld) : dialog
  }

  /**
   * `axWithheldFrom` for a window by its number, read now. A window that cannot be read just then gives its text to
   * nobody, since who may read it is not known: the word is that refusal's code.
   */
  protected async axWithheldOn(caller: Caller, window: number): Promise<string | undefined> {
    try { return this.axWithheldFrom(caller, await this.windowInfo(window)) } catch (error) { return error instanceof ScreenRefusal ? error.code : 'unavailable' }
  }

  /**
   * The dialog the page of `window` is waiting on, as `caller` is told of it (dialogTold), and nothing where it
   * waits on none. For what a host says beside the answer of a call to the page by its method (`cdp`), which is
   * the page's own.
   */
  async dialogOn(caller: Caller, window: number): Promise<DialogTold | undefined> {
    const dialog = this.registry.cdpFor(window)?.dialog
    if (!dialog) return undefined
    const withheld = await this.axWithheldOn(caller, window)
    return withheld ? dialogWithout(dialog, withheld) : dialog
  }

  // Postconditions use fresh observations under the caller's policy. Never infer absence from a cached,
  // incomplete or failed read, or from a helper failure hidden by a still-connected CDP page.
  protected async ownerWindows(info: WindowInfo): Promise<WindowInfo[]> {
    if (info.window < 0) return this.pageWindows()
    const reply = await this.requireHelper().request('windows', info.bundle ? { owner_bundle: info.bundle } : {})
    if (!Array.isArray(reply.windows)) throw new ScreenRefusal('unavailable', 'Missing window list')
    return reply.windows.map(windowFromHelper).filter((w: WindowInfo) =>
      this.policy.access(w.bundle) !== 'hidden' && (this.systemChrome || !w.systemChrome))
  }

  /**
   * A pixel of an earlier look as a point in the window as it is now, for input that will be sent there. Refused as
   * stale when the window changed since the picture, when its owner used it since as far as the helper said, and when
   * a scroll sent through this tool moved its content since. That last one is certain: it waits for no report. A
   * DevTools method that was sent to the window's page by its name since counts with it (DesktopSession.cdp): what
   * such a method did is not known, so the picture is not taken to show the page as it is.
   * `own` holds the pictures that the intent asking has marked by its own scrolling. It took its aims from them when
   * it began, as the content was then, and goes on by them: scrolling is what it was asked to do. They are stale for
   * every call after it.
   */
  protected pixel(p: ShotPoint, info: WindowInfo, caller: Caller, own?: ReadonlySet<string>): Point {
    const shot = this.shots.get(p.shot)
    const point = windowPoint(shot, p, info, this.usedAt.get(info.window), info.generation)
    if (shot.scrolled !== undefined && !own?.has(shot.id)) {
      if (shot.byMethod) {
        throw new ScreenRefusal('stale_shot', `a DevTools method that ${shot.scrolled === caller.id ? 'you' : 'another caller'} called on the page of window ${info.window} after shot ${shot.id} may have moved or changed what it shows; look again`, { retryable: true, detail: { window: info.window, reason: 'cdp_method' } })
      }
      const whose = shot.scrolled === caller.id ? 'your own scroll' : 'a scroll by another caller'
      throw new ScreenRefusal('stale_shot', `${whose} moved the content of window ${info.window} after shot ${shot.id}; look again`, { retryable: true, detail: { window: info.window, reason: 'scrolled' } })
    }
    return point
  }

  /** A shot pixel as a point in the window; refs and window points pass through. */
  protected target(input: PointInput, info: WindowInfo, caller: Caller): ActTarget {
    if (!isObject(input) || !('ref' in input || 'point' in input || 'shot' in input)) throw new ScreenRefusal('bad_request', 'a target is {ref}, {point: {x, y}} or {shot, x, y}')
    if (isShotPoint(input)) return { point: this.pixel(input, info, caller) }
    if ('point' in input) this.notAPixel(input.point, info, caller)
    return input
  }

  protected spec(input: TargetInput, info: WindowInfo, caller: Caller, own?: ReadonlySet<string>): TargetInput {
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
  protected readOff(caller: Caller, info: WindowInfo, point: Point): { shot: Shot; how: string } | undefined {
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
  protected notAPixel(point: unknown, info: WindowInfo, caller: Caller): void {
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
  protected pointHint(caller: Caller, info: WindowInfo, inputs: unknown[]): string | undefined {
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
   * A blocker on the desktop or on one window's page, if there is one. A page is asked only for a `caller` that
   * policy lets read its text without asking (unhidden): not a page that policy hides, and none without a caller.
   */
  async blocker(window?: number, caller?: Caller): Promise<BlockerInfo | undefined> {
    let info: WindowInfo | undefined
    // A page bound to a window goes by the window's app. One that cannot be looked up has no page to read.
    if (caller && window !== undefined && window >= 0 && this.registry.cdpFor(window)) info = await this.windowInfo(window).catch(() => undefined)
    return this.registry.detectBlocker(await this.unhidden(caller, window, info))
  }
}
