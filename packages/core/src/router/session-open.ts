/** Opening and quitting apps, and opening addresses in a browser tab. */
import { bounded } from '../capabilities/helper-port.ts'
import type { OpenTabInfo, OpenUrlReply } from '../capabilities/helper-port.ts'
import { refusalFor } from '../policy/index.ts'
import type { ActionClass } from '../policy/index.ts'
import { ScreenRefusal } from '../types.ts'
import type { Caller, WindowInfo } from '../types.ts'
import { refusalAudit } from './act-audit.ts'
import { IntentRouter } from './router.ts'
import { refuseNamedHost, refuseWrittenHost, shownHost, webAddress } from './web-address.ts'
import { SessionDrive } from './session-drive.ts'
import { macLauncher } from './session-launcher.ts'
import { OPEN_SETTLE_MS, PANEL_SERVICE_BUNDLE, allStopped, screenLocked, sleep, withFront } from './session-support.ts'
import type { AppLauncher, Expectation, LeaveForeground, OpenRequest, OpenResult, QuitRequest, QuitResult, Verification } from './session-types.ts'
import { validateExpectation, windowsThatStay } from './session-verify.ts'

/** How long `open` goes on looking at a window list that is different at every look. */
const OPEN_SETTLE_LIMIT_MS = 1_500
const OPEN_TIMEOUT_MS = 8_000
/** The browser a page opens in when a caller names none: the one every Mac has. The person's default browser is not looked up. */
const DEFAULT_BROWSER = 'Safari'
/** How many browser windows of its own a caller may have open unless the session says another number. */
const OWN_WINDOWS = 3
/** The most of a page's host that a line of the audit trail keeps, in bytes. A name is 253 at most, so a name is whole. */
const AUDIT_HOST_BYTES = 512
/** A page's host as a `screen.open` line keeps it: whole when it fits, else its start and `hostLeft`, the bytes left out. */
const auditHost = (host: string): { host: string; hostLeft?: number } => {
  const { text, left } = bounded(host, AUDIT_HOST_BYTES)
  return left ? { host: text, hostLeft: left } : { host: text }
}
/** The helper's refusals of an open that say the browser is not ready yet, with nothing sent to it. */
const NOT_READY: readonly unknown[] = ['browser_settling', 'browser_not_running']
/** Beside `occluded` on a page opened in a Chromium-family browser: why a read of it comes back without the page. */
const COVERED_CHROMIUM = 'This window is wholly covered by other windows, and a Chromium-family browser gives accessibility no page for a window nobody can see: ax would list its toolbar and no web area. Move or resize this window so that part of it shows, or open the page with activate, and read it then'
const QUIT_TIMEOUT_MS = 3_000
const APP_POLL_MS = 150
/** What a caller is told beside a name that found no app: a name does not reach every app on the Mac, and a path does. */
const BY_PATH = 'An app outside the Applications folders may be found only by the full path of its bundle'
/** The longest file name and the longest path macOS takes: no app's name, bundle id or path is longer. */
const APP_NAME_BYTES = 255, APP_PATH_BYTES = 1024
/** How many of the nearest names a refusal looks up to learn which of them policy lets it name. */
const SUGGESTION_LOOKUPS = 6
/** `Numbers` from `Numbers`, `Numbers.app` or `/Applications/Numbers.app`: the name an app's windows are listed under. */
const appNameOf = (app: string): string => app.replace(/\/+$/, '').replace(/^.*\//, '').replace(/\.app$/i, '')
/** How many letters are added, dropped or changed to turn one word into the other. */
function edits(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]!
}
/**
 * The installed apps a name that was not found most likely meant, the nearest first: the same letters whatever the
 * case and spacing (`text edit`), then a name whose words begin with the ones given or the other way round (`Ledger`
 * for `Harbor Ledger`, `Calculator Pro` for `Calculator`), then one a slip of a letter or two away
 * (`Calculater`). Letters inside another word are no match (`Culator` is not `Calculator`), and a name too short to
 * guess from gets nothing.
 */
function closestApps(name: string, installed: readonly string[]): string[] {
  // `Harbor Ledger`, `TextEdit` and `harbor.io` are two words each.
  const words = (text: string): string[] => text.normalize('NFKD').replace(/\p{M}/gu, '').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const begin = (some: string[], others: string[]): boolean => some.every(word => others.some(other => other.startsWith(word)))
  const want = words(name), given = want.join('')
  if (given.length < 3) return []
  const near: [distance: number, app: string][] = []
  for (const app of installed) {
    const have = words(app), letters = have.join(''), apart = Math.abs(letters.length - given.length)
    // A slip is one letter in a short name and two in a longer one, so the distance is only worked out between names
    // whose lengths are that close: the work stays small however long the name given is.
    const slips = Math.min(given.length, letters.length) < 6 ? 1 : 2
    if (letters === given) near.push([0, app])
    else if (begin(want, have) || (letters.length > 2 && begin(have, want))) near.push([1 + apart / 1000, app])
    else if (apart <= slips) { const made = edits(given, letters); if (made <= slips) near.push([2 + made + apart / 1000, app]) }
  }
  return near.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])).map(([, app]) => app)
}
/**
 * Two refusals of an open by the helper, as a caller hears them. One whose window could not be told from the
 * browser's others is `inconclusive`, like any call that went out and cannot say what came of it. One that was
 * held back because an agent holds the foreground is `busy`, as a lease that is held is. Check `pageSent` if the hold changed during navigation.
 * `retryable` is the helper's word (false after navigation or for the caller holding the foreground and told to open
 * the page with `activate`). The start of an app that the helper held back under a hold (`launchGuard`) is said
 * the same way, for a page and for an app that is started for itself. Anything else is passed on as it is.
 */
function unconfirmedOpen(error: unknown): unknown {
  if (!(error instanceof ScreenRefusal)) return error
  if (error.detail?.reason === 'open_url_unconfirmed' || error.detail?.reason === 'new_tab_unconfirmed') return new ScreenRefusal('inconclusive', error.message, { retryable: false, detail: error.detail })
  if (error.detail?.reason === 'foreground_held') return new ScreenRefusal('busy', error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), detail: error.detail })
  return error
}

/**
 * The refusal of a page that came after this call had started the browser (`app`). What such a refusal says was
 * sent, it says of the page: "nothing was sent" is then true of the page and not of the call, which started an
 * app. So the refusal says that too, with `detail.started` as the answer of an open that started the browser has
 * it. What can be known before the start is asked before it (`launchGuard`), so this is left for what came after:
 * a browser that never got ready, a person or a hold that came meanwhile, a permission macOS has not given.
 */
function afterStart(error: unknown, app: string | undefined): unknown {
  if (!(error instanceof ScreenRefusal) || app === undefined) return error
  return new ScreenRefusal(error.code, `${error.message}. ${app} was not running, and this call had started it by then`, {
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), detail: { ...error.detail, started: true },
  })
}

export abstract class SessionOpen extends SessionDrive {
  /**
   * The windows an app shows: its own that are not minimized, and the Open and Save panels macOS runs for it in
   * another process. Those are listed under the panel service's bundle id and name; the helper says whose each one
   * is (`panelFor`). A listing without it falls back to the window's app name.
   *
   * An app asked for by its bundle id gave no name to tell a panel by, so the app each panel is shown for is looked
   * up instead. `hosts` keeps those answers for the length of one `open` or `quit`, which reads the list many times.
   */
  protected async appWindows(bundle: string, app: string, launcher: AppLauncher, hosts: Map<string, boolean>, sent = false): Promise<WindowInfo[]> {
    const key = bundle.toLowerCase(), name = appNameOf(app).toLowerCase(), byId = app.toLowerCase() === key
    const shown: WindowInfo[] = []
    // Before dispatch a failed list must stop the action. After dispatch the launcher can still
    // tell us whether the process runs. Keep this local to the call, even for concurrent opens.
    const windows = await this.listWindows({ ownerBundle: bundle }).catch(error => {
      // Before dispatch a lock is said as this session's own check says it (`launchStop`), whichever of the two
      // found it: nothing was sent, and the same call works once a person has unlocked the screen. The helper
      // refuses a list under a lock in its own words alone, with no `retryable` and no reason, and a start asks
      // it for the list before that check comes: a lock that came while a person was asked is found here first.
      if (!sent && error instanceof ScreenRefusal && error.code === 'locked') throw screenLocked()
      if (!sent || !launcher.isRunning || !(error instanceof ScreenRefusal)) throw error
      return []
    })
    for (const w of windows) {
      if (w.minimized || w.window < 0) continue
      const owner = w.bundle?.toLowerCase(), host = w.panelFor ?? w.app
      if (owner === key) shown.push(w)
      else if (owner === PANEL_SERVICE_BUNDLE && host) {
        if (byId && !hosts.has(host)) hosts.set(host, (await launcher.bundleOf(host).catch(() => undefined))?.toLowerCase() === key)
        if (host.toLowerCase() === name || hosts.get(host)) shown.push(w)
      }
    }
    return shown
  }

  /**
   * The app a caller named, checked before anything is looked up: a name or a bundle id no longer than a file name
   * can be, or the absolute path of a bundle. A relative path would be read from whatever folder this process runs
   * in, and `~` means nothing here.
   */
  protected appNamed(value: unknown, verb: 'open' | 'quit', example: string): string {
    const app = typeof value === 'string' ? value.trim() : ''
    // A NUL ends a file name and an argument alike, so no app has one in its name.
    if (!app || app.startsWith('-') || app.includes('\0')) throw new ScreenRefusal('bad_request', `${verb} needs an app name such as "${example}"`)
    const path = app.includes('/'), bytes = Buffer.byteLength(app)
    if (bytes > (path ? APP_PATH_BYTES : APP_NAME_BYTES)) throw new ScreenRefusal('bad_request', `an app's name or bundle id is at most ${APP_NAME_BYTES} bytes long and its path at most ${APP_PATH_BYTES}: this one is ${bytes}`)
    if (path && !app.startsWith('/')) throw new ScreenRefusal('bad_request', `the path of an app has to be absolute, starting with /: ${app} is a relative path, which is not followed, and ~ is not expanded`)
    return app
  }

  /**
   * A caller whose profile denies the act whatever the app is refused before anything is looked up for it, and so
   * learns nothing about what is installed. The audit trail keeps what it asked for, as it was typed.
   */
  protected refuseWhateverApp(caller: Caller, actionClass: ActionClass, asked: string): void {
    const denial = this.policy.deniedWhateverApp(caller, actionClass, asked)
    if (denial) throw refusalFor(denial)
  }

  /**
   * The refusal for an app the launcher does not know, with the closest installed apps when the launcher can list
   * them. An app that policy hides is never named: the nearest names are looked up, and only those whose bundle
   * may be seen are kept, three at most.
   *
   * A name or a bundle id finds an app that Launch Services has on file, or one that is running. An app in a folder
   * Launch Services does not look in may be on neither list and be there all the same. So a name that found nothing
   * is not said to be an app that does not exist: the refusal says that none was found, and that such an app is
   * found by its path. A path was looked for where it is, and gets the plain answer.
   */
  protected async noSuchApp(launcher: AppLauncher, app: string): Promise<ScreenRefusal> {
    const near = closestApps(appNameOf(app), await launcher.installed?.().catch(() => []) ?? []).slice(0, SUGGESTION_LOOKUPS)
    const bundles = await Promise.all(near.map(name => launcher.bundleOf(name).catch(() => undefined)))
    const closest = near.filter((_, i) => bundles[i] && this.policy.access(bundles[i]) !== 'hidden').slice(0, 3)
    const meant = closest.length > 1 ? `${closest.slice(0, -1).join(', ')} or ${closest.at(-1)}` : closest[0]
    const byPath = app.startsWith('/'), asked = meant ? `. Did you mean ${meant}?` : ''
    const message = byPath ? `there is no app named ${app} on this Mac${asked}` : `no app named ${app} was found on this Mac${asked || '.'} ${BY_PATH}`
    return new ScreenRefusal('unavailable', message, { detail: { reason: 'no_such_app', ...(meant ? { closest } : {}) } })
  }

  /**
   * Starts an app and waits for a window of it to be listed. In the background unless `activate` is set, which is
   * a foreground act. The app's bundle id is found first, without starting it, so policy decides as it does for any
   * act on that app: a hidden or look-only app is refused before it runs, and one the policy file marks `prompt` is
   * asked about. An app on the sensitiveBundles list is act.sensitive, and so is opening or quitting one of the
   * prompt apps, the privacy consent agents among them, even where an act on its window is ordinary. A caller whose
   * profile denies
   * the act for every app is refused before lookup. Missing apps get suggestions that policy allows.
   *
   * An app that was not showing a window gets `openSettleMs` after its first one appears, and the list is read
   * again, until nothing in it is new or a different size: a splash screen that closed is replaced by the window
   * that followed it (`windowsThatStay`). A list that is still changing after `openSettleLimitMs` of that is
   * returned as it is, with `settling: true`, instead of being watched until `timeoutMs`. `activated` is what was
   * asked; `front` is what the window list shows afterwards.
   *
   * An app that starts can come forward whatever it was asked, and the helper's launch watch gives the front back.
   * While an agent holds the foreground that watch stands down. So without `activate` the helper is asked right
   * before the app is started (`launchGuard`), and under a hold an app that is not running is not started: the
   * call is refused `busy` with `detail.reason: "foreground_held"` and the holder, and nothing was started. The
   * caller that holds the foreground itself gets `retryable: false`: it starts the app with `activate`.
   */
  async open(caller: Caller, request: OpenRequest): Promise<OpenResult> {
    if (request.expect !== undefined) this.validateOpenExpectation(request.expect)
    if (request.url !== undefined) return this.openPage(caller, request)
    if (request.reuse !== undefined) throw new ScreenRefusal('bad_request', 'reuse goes with url: it says whether a page may go into a window the caller has already')
    if (request.newTab !== undefined) throw new ScreenRefusal('bad_request', 'newTab goes with url: it opens a web page in a new tab of an existing browser window')
    if (request.window !== undefined) throw new ScreenRefusal('bad_request', 'window goes with url and newTab: true')
    const app = this.appNamed(request.app, 'open', 'Numbers')
    if (this.registry.surface !== 'local-macos' && !this.options.launcher) throw new ScreenRefusal('unavailable', `apps cannot be opened on the ${this.registry.surface} surface from here`)
    const launcher = this.options.launcher ?? macLauncher
    const activate = request.activate === true
    await this.launchStop(caller)
    // With no helper at all no window list stands in the way of a start under a locked screen, so the launcher is
    // asked whether it is locked, here and once more before the app is started (`lockUnseen`). A helper that is
    // switched off or cannot be reached refuses the list, and the start with it: nothing more is asked there.
    if (!this.registry.helper) await this.lockUnseen(caller, launcher, `${app} was not started`)
    await this.authorize(caller, 'observe.metadata')
    this.refuseWhateverApp(caller, activate ? 'act.foreground' : 'act.background', `open ${app}`)
    const bundle = await launcher.bundleOf(app)
    if (!bundle) throw await this.noSuchApp(launcher, app)
    const actionClass: ActionClass = activate ? 'act.foreground' : 'act.background'
    const appTarget: WindowInfo = { window: 0, frame: { x: 0, y: 0, width: 0, height: 0 }, bundle }
    await this.authorize(caller, this.actionClassFor(actionClass, bundle, true), appTarget, `open ${app}`)
    const approvedEarlier = new Set<ActionClass>()
    if (request.expect !== undefined) await this.authorizeExpect(caller, appTarget, request.expect, approvedEarlier)
    const started = this.now()
    const hosts = new Map<string, boolean>()
    const matching = (): Promise<WindowInfo[]> => this.appWindows(bundle, app, launcher, hosts, true)
    // Only an app with no window yet can be showing a splash screen next.
    const fresh = !(await this.appWindows(bundle, app, launcher, hosts)).length
    using watch = activate ? undefined : await this.registry.helper?.watchLaunch(bundle, caller)
    let leave: LeaveForeground | undefined
    try {
      if (activate) leave = await this.enterForeground(caller, `open ${app}`)
      if (!this.registry.helper) await this.lockUnseen(caller, launcher, `${app} was not started`)
      await this.launchStop(caller)
      // An app that starts can come forward, and while an agent holds the foreground nothing watches for that. The
      // helper is asked, and refuses, before anything is started. With `activate` the lease taken above settles it.
      if (!activate) await this.registry.helper?.launchGuard(bundle, caller, { app })
      await launcher.launch(app, { activate })
    } catch (error) {
      await watch?.cancel()
      const refusal = unconfirmedOpen(error)
      this.record('screen.open', caller, { actionClass, bundle, effect: 'refused', reason: refusalAudit(refusal), detail: { app, activate } })
      throw refusal
    } finally { await leave?.() }
    // The first window of a starting app may be its splash screen: the answer is what stays, by the rule a batch
    // binds "$new" with. If nothing does, the wait for a window goes on until the deadline.
    const settleMs = fresh ? Math.max(0, this.options.openSettleMs ?? OPEN_SETTLE_MS) : 0
    const stay = await windowsThatStay(matching, Math.max(0, request.timeoutMs ?? OPEN_TIMEOUT_MS), settleMs, APP_POLL_MS,
      Math.max(0, this.options.openSettleLimitMs ?? OPEN_SETTLE_LIMIT_MS))
    let windows = stay.windows
    const first = stay.first
    const running = windows.length || !launcher.isRunning ? undefined : await launcher.isRunning(bundle).catch(() => undefined)
    const restored = await watch?.check()
    if (restored && windows.some(w => w.front)) windows = await matching()
    // A list that was still changing when the looks stopped is not what stayed: it says so instead.
    const settling = !stay.steady && windows.length > 0
    const changed = !settling && first !== undefined && (first.length !== windows.length || windows.some(w => !first.includes(w.window)))
    const front = windows.some(w => typeof w.front === 'boolean') ? windows.some(w => w.front === true) : undefined
    const activation = {
      ...(front !== undefined ? { front } : {}),
      ...(!activate && (front || restored !== undefined) ? { unexpectedActivation: true as const } : {}),
      ...(restored !== undefined ? { tookFocus: true, focusRestored: restored } : {}),
    }
    this.record('screen.open', caller, { actionClass, bundle, effect: 'ok', detail: { app, activate, windows: windows.map(w => w.window), ...activation } })
    let verification: Verification | undefined
    if (request.expect !== undefined && windows.length) {
      verification = await this.verifyOpenExpectation(caller, windows[0]!, request.expect, {}, approvedEarlier)
    }
    return {
      app, bundle, activated: activate, ...activation, windows, waitedMs: this.now() - started,
      ...(windows.length ? {} : { timedOut: true }), ...(running !== undefined ? { running } : {}),
      ...(changed ? { settled: true } : {}), ...(settling ? { settling: true as const } : {}),
      ...(verification ? { verification } : {}),
    }
  }

  /**
   * `open` with a `url`: a web page in a browser window of the caller's own. The browser is `app`, Safari when none
   * is named, and it has to be one the helper can ask for a window (the Safari family and the Chromium family);
   * any other is refused, with the ones that work, before anybody is asked anything.
   *
   * The address is read by the parser browsers share and judged as it is written before anything is looked up
   * about the browser: another scheme, credentials in it, this Mac in any spelling, a link-local address and a host
   * the policy file protects are refused (`web-address.ts`). Where a name leads is judged too, and that asks a
   * resolver, so the name is looked up only once policy has not refused the call for that browser, as it does
   * too where the call needs a person's yes and nobody can be asked: a call that policy refuses has sent nothing
   * anywhere, a name included. Policy then decides as it does for any act on that browser, and a person who is
   * asked is told the host, as is the audit trail: never the rest of the address, and of a host longer than a
   * sentence its two ends and how much lies between them.
   *
   * The helper opens the page: in a new window, or with `reuse` (the default) in the newest window this caller
   * opened in that browser before. A new window is the caller's only when the browser itself points at it. If it
   * cannot be told for certain the call is refused `inconclusive` with `detail.reason: "open_url_unconfirmed"`:
   * a window may be open, it is nobody's, and the call is not to be sent again. The caller's windows are counted
   * (`SessionOptions.ownWindows`), listed with `own: true` for it alone, and kept by the helper in memory.
   *
   * Without `activate` the browser is not asked to come forward. Making a window may bring it forward all the same
   * (by its source the Chromium family does), so the helper refuses a new window `user_active` while the person is
   * in its way, and watches for the browser under this call's launch watch from right before it asks for the
   * window: what the watch saw is in the reply, and in the refusal of a call that got that far. Only a browser
   * that is the app in front has its own front window put back in front of the new one, and only while that
   * window lies directly behind the new one. While an agent holds the foreground nothing watches for an app that
   * comes forward, so the helper refuses a new window then (`busy`, `detail.reason: "foreground_held"`), the
   * caller's own hold included: in the Chromium family under any hold, and in the Safari family while that
   * browser is the app in front, or while the app in front cannot be told. A browser that is the app in front
   * once it has made the window under a hold, and was behind another app when it was asked for one, came forward
   * with nothing watching: the helper says so, and the reply says `unexpectedActivation`. With `activate` the
   * browser comes forward with the page, under the foreground lease: the lease is taken before the browser is
   * started or asked, so under another caller's hold the call waits for it and is refused `busy` without it. A
   * browser that is not running is started first, as `open` starts any app; the windows it shows by itself are
   * a person's.
   *
   * What would refuse the window is asked before the browser is started for it (`launchGuard`), so a refusal that
   * says nothing was sent is true of the start as well: without `activate` no browser is started while an agent
   * holds the foreground, and no Chromium-family browser while the person is using the Mac. A refusal that comes
   * after this call started the browser says that it did, with `detail.started` (`afterStart`).
   *
   * Both are asked before a person is. Where policy says to ask a person about the page, the helper is asked
   * first whether a browser that is not running may be started now (`launchGuard`), and whether a hold refuses
   * the page as things are (`openUrlGuard`). What it refuses is refused with nobody asked: a yes is not kept from
   * one call to the next, so each retry would ask again. With `activate` that call is then refused at once under
   * another caller's hold, where one that asks nobody waits for the lease.
   */
  protected async openPage(caller: Caller, request: OpenRequest): Promise<OpenResult> {
    // Read first, with nothing looked up: what is no address a browser opens asks nothing of anyone.
    const address = webAddress(request.url)
    if (request.reuse !== undefined && typeof request.reuse !== 'boolean') throw new ScreenRefusal('bad_request', 'reuse must be a boolean')
    if (request.newTab !== undefined && typeof request.newTab !== 'boolean') throw new ScreenRefusal('bad_request', 'newTab must be a boolean')
    if (request.window !== undefined && (!Number.isInteger(request.window) || request.window < 0)) throw new ScreenRefusal('bad_request', 'window must be a non-negative window number')
    const newTab = request.newTab === true
    if (newTab && request.reuse === false) throw new ScreenRefusal('bad_request', 'newTab opens in an existing window and cannot be combined with reuse: false')
    if (request.window !== undefined && !newTab) throw new ScreenRefusal('bad_request', 'window goes with newTab: true')
    if (request.expect !== undefined) this.validateOpenExpectation(request.expect)
    const helper = this.registry.helper
    if (!helper) throw new ScreenRefusal('unavailable', 'a page is opened through the Clara Screen helper, and this session has none', { retryable: false, detail: { reason: 'open_url_unsupported' } })
    if (this.registry.surface !== 'local-macos' && !this.options.launcher) throw new ScreenRefusal('unavailable', `a page cannot be opened in a browser on the ${this.registry.surface} surface from here`)
    const launcher = this.options.launcher ?? macLauncher
    const activate = request.activate === true
    const actionClass: ActionClass = activate ? 'act.foreground' : 'act.background'
    await this.launchStop(caller)
    // A helper that cannot open a page (or a new tab) says so before anything is looked up for one.
    if (newTab) await helper.requireOpenUrlTab()
    else await helper.requireOpenUrl()
    await this.authorize(caller, 'observe.metadata')
    // When newTab targets an explicit window and no browser name was passed, infer the browser from that window.
    let targetWindowInfo: WindowInfo | undefined
    if (newTab && request.window !== undefined) {
      targetWindowInfo = await this.windowInfo(request.window)
    }
    const app = request.app !== undefined
      ? this.appNamed(request.app, 'open', DEFAULT_BROWSER)
      : targetWindowInfo?.app ?? targetWindowInfo?.bundle ?? DEFAULT_BROWSER
    // What a person who is asked and the audit trail are told of the address: its host. A long one is shown by
    // its two ends in the sentence, and is held to AUDIT_HOST_BYTES on a line of the trail.
    const what = `${newTab ? 'open new tab for' : 'open'} ${shownHost(address.host)} in ${app}`
    const host = auditHost(address.host)
    this.refuseWhateverApp(caller, actionClass, what)
    const protectedBy = (name: string, addresses: readonly string[]): string | undefined => this.policy.protectedHost(name, addresses)
    // A host that is not opened is on the audit trail, with the host alone.
    const unopened = (error: unknown): unknown => {
      this.record('screen.open', caller, { actionClass, effect: 'refused', reason: refusalAudit(error), detail: { app, ...host, activate, ...(newTab ? { newTab: true } : {}) } })
      return error
    }
    // The host as it is written: nothing is looked up for it, and nothing about the browser has been yet.
    try { refuseWrittenHost(address, protectedBy, this.options.addressProbe) } catch (error) { throw unopened(error) }
    const bundle = request.app === undefined && targetWindowInfo?.bundle ? targetWindowInfo.bundle : await launcher.bundleOf(app)
    if (!bundle) throw await this.noSuchApp(launcher, app)
    if (targetWindowInfo?.bundle && targetWindowInfo.bundle.toLowerCase() !== bundle.toLowerCase()) {
      throw new ScreenRefusal('bad_request', `window ${request.window} belongs to ${targetWindowInfo.app ?? targetWindowInfo.bundle}, not ${app}`)
    }
    const decided = this.actionClassFor(actionClass, bundle, true)
    const target: WindowInfo = targetWindowInfo ?? { window: 0, frame: { x: 0, y: 0, width: 0, height: 0 }, bundle }
    // An app policy keeps this caller out of is refused as any act on it is, before the helper is asked what it is.
    // So is a call that needs a person's yes where nothing is set up to ask, as under the stock command line and
    // server: nobody can approve it, so it is certain to be refused. Authorizing either asks nobody.
    const ahead = this.policy.evaluate({ caller, actionClass: decided, bundle, userActive: false }).effect
    if (ahead === 'deny' || (ahead === 'prompt' && !this.policy.asks)) await this.authorize(caller, decided, target, what)
    // Where the host's name leads. This is the one question that goes to a resolver, beyond this Mac, so it waits
    // until policy has not refused the call: what is refused above has asked for no name. It comes before the
    // helper is asked about the browser and before a person is asked.
    try { await refuseNamedHost(address, protectedBy, this.options.addressProbe) } catch (error) { throw unopened(error) }
    // Whether it is a browser a page can be opened in comes before anybody is asked to approve it.
    const browser = await helper.browserInfo(bundle)
    if (newTab && !browser.running) {
      throw new ScreenRefusal('no_window', `${app} is not running and has no open window for a new tab. Nothing was sent: open without newTab to create a window, or open ${app} first`, {
        retryable: false, detail: { reason: 'no_target_window', app },
      })
    }
    // Pre-authorize any observe classes needed by `expect` before opening the page.
    const approvedEarlier = new Set<ActionClass>()
    if (request.expect !== undefined) {
      await this.authorizeExpect(caller, target, request.expect, approvedEarlier)
    }
    // So does an agent that holds the foreground and holds the page back. A person's yes is not kept from one
    // call to the next, so a page that the helper refused for the hold after they said yes would have them asked
    // again at each retry, for nothing. Where policy says to ask, the helper is asked about the hold first, and
    // what it refuses is refused here, on the audit trail as any page that was not opened, with nobody asked.
    const holdFirst = async (): Promise<void> => {
      try {
        // A browser that is not running is started for the page, and that start is asked about first, by the
        // question that is asked again right before the start (`launchGuard`): under a hold nothing is started,
        // whatever the family, and a Chromium-family browser is not started while the person is using the Mac.
        // Nobody is asked to approve a page in a browser that would not be started for it.
        if (!activate && !browser.running) await helper.launchGuard(bundle, caller, { app, page: true })
        await helper.openUrlGuard({ bundle, app, agent: caller, reuse: request.reuse !== false, ...(newTab ? { newTab: true } : {}), ...(request.window !== undefined ? { window: request.window } : {}), activate })
      } catch (error) {
        const refusal = unconfirmedOpen(error)
        this.record('screen.open', caller, { actionClass, bundle, effect: 'refused', reason: refusalAudit(refusal), detail: { app, ...host, activate, ...(newTab ? { newTab: true } : {}) } })
        throw refusal
      }
    }
    await this.authorize(caller, decided, target, what, undefined, undefined, holdFirst)
    const started = this.now()
    const asked = this.options.ownWindows
    const cap = typeof asked === 'number' && Number.isFinite(asked) ? Math.min(64, Math.max(1, Math.floor(asked))) : OWN_WINDOWS
    const limit = Math.max(0, request.timeoutMs ?? OPEN_TIMEOUT_MS)
    using watch = activate ? undefined : await helper.watchLaunch(bundle, caller)
    // Whether the helper was asked for the page. From then on the browser may have come forward, whatever the answer.
    let handed = false
    const ask = async (): Promise<OpenUrlReply> => {
      const deadline = this.now() + limit
      for (;;) {
        await this.launchStop(caller)
        try {
          handed = true
          return await helper.openUrl({
            bundle, url: address.href, agent: caller, cap, reuse: request.reuse !== false,
            ...(newTab ? { newTab: true } : {}), ...(request.window !== undefined ? { window: request.window } : {}),
            activate, ...(watch ? { launch: watch.token } : {}),
          })
        } catch (error) {
          const early = !browser.running && error instanceof ScreenRefusal && NOT_READY.includes(error.detail?.reason) && this.now() < deadline
          if (!early) throw error
          await sleep(2 * APP_POLL_MS)
        }
      }
    }
    let leave: LeaveForeground | undefined
    let opened: OpenUrlReply
    // Whether this call started the browser. A refusal that comes after that says so (`afterStart`).
    let launched = false
    try {
      if (activate) leave = await this.enterForeground(caller, what)
      // A person who was asked took their time: a stop or a locked screen that came meanwhile is said as what it is,
      // before a browser is started or sent anything.
      await this.launchStop(caller)
      if (!browser.running) {
        if (!activate) await helper.launchGuard(bundle, caller, { app, page: true })
        await launcher.launch(app, { activate })
        launched = true
        const hosts = new Map<string, boolean>()
        await windowsThatStay(() => this.appWindows(bundle, app, launcher, hosts, true), limit, Math.max(0, this.options.openSettleMs ?? OPEN_SETTLE_MS), APP_POLL_MS,
          Math.max(0, this.options.openSettleLimitMs ?? OPEN_SETTLE_LIMIT_MS))
      }
      opened = await ask()
      // A browser that was running comes forward now, with the page in its front window.
      if (activate && browser.running) {
        // Navigation can outlast the foreground hold. Never replay the page to finish an interrupted activation.
        try {
          await this.launchStop(caller)
          const ended = this.whyEnded(caller, [this.foregroundOf(leave)]) ?? this.givenBackUnder([this.foregroundOf(leave)])
          if (ended) throw ended
        } catch (error) {
          if (!(error instanceof ScreenRefusal)) throw error
          const window = opened.window.window
          throw new ScreenRefusal(error.code, `${error.message}. The page was sent to window ${window} before the interruption. Check it before opening the page again`, {
            retryable: false, detail: { ...error.detail, window, app, pageSent: true },
          })
        }
        await launcher.launch(app, { activate: true })
      }
    } catch (error) {
      const seen = handed ? await watch?.check().catch(() => undefined) : undefined
      if (!handed) await watch?.cancel()
      const refusal = afterStart(withFront(unconfirmedOpen(error), seen), launched ? app : undefined)
      const unknown = refusal instanceof ScreenRefusal && (refusal.code === 'inconclusive' || refusal.detail?.reason === 'delivery_unknown')
      const named = refusal instanceof ScreenRefusal && typeof refusal.detail?.window === 'number' ? { window: refusal.detail.window } : {}
      const pageSent = refusal instanceof ScreenRefusal ? refusal.detail?.pageSent : undefined
      this.record('screen.open', caller, {
        actionClass, bundle, effect: pageSent === true ? 'partial' : unknown ? 'unknown' : 'refused', reason: refusalAudit(refusal),
        detail: { app, ...host, activate, ...(newTab ? { newTab: true } : {}), ...(launched ? { started: true } : {}), ...named, ...(typeof pageSent === 'boolean' ? { pageSent } : {}), ...(seen !== undefined ? { tookFocus: true, focusRestored: seen } : {}) },
      })
      throw refusal
    } finally { await leave?.() }
    const restored = await watch?.check()
    // After the browser came forward the window is read again: what the helper said of it was said before.
    const now = activate ? await this.helperWindow(opened.window.window).catch(() => undefined) : undefined
    const baseWindow = now ?? opened.window
    const window: WindowInfo = newTab && !helper.opened(baseWindow.window, caller.id) ? baseWindow : { ...baseWindow, own: true }
    const activation = {
      ...(typeof window.front === 'boolean' ? { front: window.front } : {}),
      ...(!activate && (restored !== undefined || opened.cameForward === true) ? { unexpectedActivation: true as const } : {}),
      ...(restored !== undefined ? { tookFocus: true, focusRestored: restored } : {}),
    }
    const covered = opened.occluded && !activate ? {
      occluded: true as const, occludedBy: opened.occludedBy ?? [],
      ...((opened.family ?? browser.family) === 'chromium' ? { note: COVERED_CHROMIUM } : {}),
    } : {}
    this.record('screen.open', caller, {
      actionClass, bundle, effect: 'ok',
      detail: { app, ...host, activate, window: window.window, reused: opened.reused, ...(opened.newTab ? { newTab: true } : {}), ...(browser.running ? {} : { started: true }), ...(opened.occluded && !activate ? { occluded: true } : {}), ...activation },
    })
    let verification: Verification | undefined
    if (request.expect !== undefined) {
      verification = await this.verifyOpenExpectation(caller, window, request.expect, { url: address.href, newTab: opened.newTab, tab: opened.tab }, approvedEarlier)
    }
    return {
      app, bundle, activated: activate, ...activation, windows: [window], waitedMs: this.now() - started,
      window: window.window, url: address.href, reused: opened.reused,
      ...(opened.newTab ? { newTab: true as const } : {}),
      ...(opened.tab ? { tab: opened.tab } : {}),
      ...(verification ? { verification } : {}),
      ...(browser.running ? {} : { started: true as const }),
      ...(opened.frontRestored === false ? { frontRestored: false as const } : {}),
      ...covered,
    }
  }

  /** Validates `expect` for `open` before launching or navigating, rejecting targetless `expect.ax` up front. */
  protected validateOpenExpectation(expect: Expectation): void {
    validateExpectation(expect)
    if (expect.ax && !expect.ax.exactName && !expect.ax.nameContains && !expect.ax.role) {
      throw new ScreenRefusal('bad_request', 'expect.ax needs an exactName, nameContains or role when the action has no named or ref target.')
    }
  }

  /** Authorizes the observation classes an `expect` needs before an open sends anything. */
  protected async authorizeExpect(caller: Caller, info: WindowInfo, expect: Expectation, approvedEarlier?: Set<ActionClass>): Promise<void> {
    if (expect.ax || expect.heading || expect.window?.urlContains || expect.window?.dialog !== undefined || expect.visual?.includeAx) {
      await this.authorize(caller, 'observe.ax', info, undefined, undefined, approvedEarlier)
    }
    if (expect.window) await this.authorize(caller, 'observe.metadata', info, undefined, undefined, approvedEarlier)
    if (expect.visual) await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approvedEarlier)
  }

  /** Polls `expect` against the window produced by `open` (defaulting `waitMs` to 5000 ms for slow page loads). */
  protected async verifyOpenExpectation(
    caller: Caller,
    info: WindowInfo,
    expect: Expectation,
    meta: { url?: string; newTab?: boolean; tab?: OpenTabInfo } = {},
    approvedEarlier?: Set<ActionClass>,
  ): Promise<Verification> {
    const withBudget: Expectation = expect.waitMs === undefined ? { ...expect, waitMs: 5000 } : expect
    const hadLease = this.leases.holds(info.window, caller.id)
    const lease = hadLease ? undefined : await this.lease(caller, info.window)
    try {
      const verify = await this.prepareVerification(caller, info, withBudget, undefined, approvedEarlier)
      const verification = await verify()
      if (verification.outcome !== 'verified') {
        const refusal = IntentRouter.notVerified(verification, { what: 'open', how: meta.url ? 'open_url' : 'open' })
        throw new ScreenRefusal(refusal.code, refusal.message, {
          retryable: false,
          detail: {
            ...refusal.detail, window: info.window,
            ...(meta.url ? { url: meta.url, pageSent: true } : {}),
            ...(meta.newTab ? { newTab: true } : {}),
            ...(meta.tab ? { tab: meta.tab } : {}),
            verification,
          },
        })
      }
      return verification
    } finally {
      if (lease) await this.giveBack(caller, lease)
    }
  }

  /**
   * Asks an app to quit and waits for it to stop and its windows to go. A background act on that app, decided by
   * policy exactly as `open` is: a hidden or look-only app is refused, one marked `prompt` is asked about, and a
   * caller that may not act at all is refused before the app is looked up.
   *
   * The app is asked, never killed. One that stops to ask about unsaved changes is still there at the deadline:
   * `quit` is false, `timedOut` is set, and `windows` holds what it shows (the sheet, or the Save panel macOS runs
   * for it) so the caller can answer it. An app that was not running is `quit: true` at once.
   *
   * Whether the app runs is asked before it is asked to quit. If that cannot be found out the call is refused and
   * nothing is sent: a check that failed is not an app that is not running. Once the app was asked, a look that
   * fails is tried again until the deadline, and a call that could never look ends as `inconclusive`.
   *
   * A call that its client cancels while the app is waited for has asked the app all the same. It leaves its line
   * on the audit trail as every quit that was sent does, and its refusal is the stop of a cancelled call that is
   * not one to make again: `retryable: false`, with `detail.quitSent`.
   *
   * None of this needs a helper, so there may be none that ever said whether the screen is locked. The launcher is
   * asked then (`AppLauncher.locked`), at the two places a helper's word is read: before the app is looked up or
   * anyone is asked, and once more before the app is asked to quit. A locked screen is refused as a helper's lock
   * is. A launcher that cannot tell is refused too, with nothing sent: `unavailable` with `detail.reason:
   * "lock_unknown"`, and `retryable` only where the check ran out of time.
   *
   * Quitting a prompt app is `act.sensitive`, as opening it is: the agent behind a system prompt is one by
   * default, and quitting it would dismiss the prompt. The privacy consent prompts are gated here even though an
   * act on their windows is ordinary, so an agent cannot end a consent by closing its window.
   */
  async quit(caller: Caller, request: QuitRequest): Promise<QuitResult> {
    const app = this.appNamed(request.app, 'quit', 'TextEdit')
    if (this.registry.surface !== 'local-macos' && !this.options.launcher) throw new ScreenRefusal('unavailable', `apps cannot be quit on the ${this.registry.surface} surface from here`)
    const launcher = this.options.launcher ?? macLauncher
    await this.quitStop(caller, app, launcher)
    await this.authorize(caller, 'observe.metadata')
    this.refuseWhateverApp(caller, 'act.background', `quit ${app}`)
    const bundle = await launcher.bundleOf(app)
    if (!bundle) throw await this.noSuchApp(launcher, app)
    const actionClass: ActionClass = 'act.background'
    await this.authorize(caller, this.actionClassFor(actionClass, bundle, true), { window: 0, frame: { x: 0, y: 0, width: 0, height: 0 }, bundle }, `quit ${app}`)
    const started = this.now()
    const hosts = new Map<string, boolean>()
    // Without a launcher that can say whether the process runs, the app is there for as long as it shows a window.
    const read = async (): Promise<{ running?: boolean; windows: WindowInfo[] }> => {
      const running = await launcher.isRunning?.(bundle)
      return { ...(running !== undefined ? { running } : {}), windows: await this.appWindows(bundle, app, launcher, hosts, running !== undefined) }
    }
    const there = (state: { running?: boolean; windows: WindowInfo[] }): boolean => state.running === true || state.windows.length > 0
    const before = launcher.isRunning ? { running: await launcher.isRunning(bundle), windows: [] } : await read()
    if (!there(before)) {
      this.record('screen.quit', caller, { actionClass, bundle, effect: 'ok', detail: { app, running: false, already: true } })
      return { app, bundle, quit: true, running: false, windows: [], waitedMs: this.now() - started }
    }
    if (!launcher.quit) throw new ScreenRefusal('unavailable', 'this launcher cannot quit apps', { detail: { reason: 'no_quit' } })
    try { await this.quitStop(caller, app, launcher); await launcher.quit(bundle) } catch (error) {
      this.record('screen.quit', caller, { actionClass, bundle, effect: 'refused', reason: refusalAudit(error), detail: { app } })
      throw error
    }
    // The app has been asked. From here a look that fails is no answer, and it does not stand in for what was done:
    // the app is looked at again until a look succeeds or the time is up. Windows that are listed are an answer
    // whatever else failed, since the app is there. No window is one only from a launcher that cannot say whether
    // the app runs, or beside its answer: a check of the process that failed leaves that open.
    const after = async (): Promise<{ running?: boolean; windows: WindowInfo[]; unread?: unknown }> => {
      let running: boolean | undefined, unread: unknown
      try { running = await launcher.isRunning?.(bundle) } catch (error) { unread = error }
      try {
        const windows = await this.appWindows(bundle, app, launcher, hosts, running !== undefined)
        return { ...(running !== undefined ? { running } : {}), windows, ...(unread !== undefined && !windows.length ? { unread } : {}) }
      } catch (error) { return { windows: [], unread: unread ?? error } }
    }
    const deadline = Date.now() + Math.max(0, request.timeoutMs ?? QUIT_TIMEOUT_MS)
    let state = await after()
    while ((state.unread !== undefined || there(state)) && Date.now() < deadline) {
      // A wait ends at once when the client cancels the call. The app was asked by then, so the call is on the
      // audit trail as every quit that was sent is, and it is not one to make again: that would ask the app twice.
      await sleep(Math.min(APP_POLL_MS, Math.max(1, deadline - Date.now()))).catch(error => {
        this.record('screen.quit', caller, { actionClass, bundle, effect: 'unknown', reason: 'the app was asked to quit and the call was cancelled before it was seen to go', detail: { app, cancelled: true } })
        if (!(error instanceof ScreenRefusal) || error.detail?.reason !== 'cancelled') throw error
        throw new ScreenRefusal('stopped', `The client cancelled this call after ${app} was asked to quit, so whether it has gone was not waited for. List its windows before asking it again`, { retryable: false, detail: { ...error.detail, quitSent: true } })
      })
      state = await after()
    }
    if (state.unread !== undefined) {
      // Neither the launcher nor the window list could say what became of the app. It was asked, so this is not
      // the refusal of a call that did nothing, and it is not the answer that the app has gone or is still there.
      const why = state.unread instanceof Error ? state.unread.message : String(state.unread)
      this.record('screen.quit', caller, { actionClass, bundle, effect: 'unknown', reason: 'the app was asked to quit and could not be looked at afterwards', detail: { app } })
      throw new ScreenRefusal('inconclusive', `${app} was asked to quit, and whether it has gone could not be checked: ${why.replace(/\.\s*$/, '')}. List its windows before asking it again`, { retryable: false, detail: { reason: 'quit_unchecked' } })
    }
    const still = there(state)
    this.record('screen.quit', caller, { actionClass, bundle, effect: still ? 'failed' : 'ok', ...(still ? { reason: 'the app was still there at the deadline' } : {}), detail: { app, ...(state.running !== undefined ? { running: state.running } : {}), windows: state.windows.map(w => w.window) } })
    return {
      app, bundle, quit: !still, ...(state.running !== undefined ? { running: state.running } : {}), windows: state.windows, waitedMs: this.now() - started,
      ...(still ? { timedOut: true } : {}),
    }
  }

  // Leases

  /**
   * Starting and quitting an app go through the host, so no helper refuses them after a stop or while the screen is
   * locked. They are refused here: for a caller the person stopped, for a call its client cancelled, and for
   * everyone while the helper says that everything is stopped or that the screen is locked. No helper, or one that
   * was never reached, has no stop to keep, and nothing here says whether the screen is locked then: a quit, and a
   * start in a session with no helper at all, ask the launcher (`lockUnseen`).
   */
  protected async launchStop(caller: Caller): Promise<void> {
    const stop = this.stopOf(caller)
    if (stop) throw stop
    // The hello a connection opens with says whether everything is stopped and whether the screen is locked, and
    // the helper's events keep both current. What a helper said last stands while it cannot be reached: a screen
    // that was locked is not taken to be unlocked on no word at all.
    const port = this.registry.helper?.port
    if (port && !port.state().connected) {
      await port.connect?.().catch(() => false)
      const interrupted = this.stopOf(caller)
      if (interrupted) throw interrupted
    }
    const hello = port?.state().hello
    if (hello?.armed === false) throw allStopped()
    if (hello?.locked === true) throw screenLocked()
  }
  /**
   * Whether the screen is locked, asked of the launcher where no helper says, for what goes out through the host
   * with nothing in its way: a quit, and an app start in a session that has no helper at all. A locked screen is
   * refused as a helper's lock is. A screen that cannot be seen is not taken to be unlocked: when the launcher
   * cannot tell, the call is refused with nothing sent, in words that end with the way on. A launcher that cannot
   * be asked, a host's own without `locked`, leaves the call as it was before: it goes out.
   */
  protected async lockUnseen(caller: Caller, launcher: AppLauncher, unsent: string): Promise<void> {
    if (!launcher.locked) return
    let said: { locked?: unknown; failed?: unknown }
    try { said = { locked: await launcher.locked() } } catch (failed) { said = { failed } }
    // Stopped or cancelled while the launcher was asked: that is what the caller is told, whatever the launcher said.
    const stop = this.stopOf(caller)
    if (stop) throw stop
    if (said.locked === true) throw screenLocked()
    if (said.locked === false) return
    // A launcher that says in its own words that it cannot tell is quoted. Anything else it threw or answered is said here.
    const { failed } = said
    const why = failed instanceof ScreenRefusal && failed.detail?.reason === 'lock_unknown' ? failed.message
      : `could not tell whether the screen is locked: ${failed === undefined ? 'the launcher gave no answer' : failed instanceof Error ? failed.message : String(failed)}`
    throw new ScreenRefusal('unavailable', `${why.replace(/\.\s*$/, '')}, so ${unsent}. Start the Clara Screen helper for this host to ask, or run this host in the session of the person at the screen`, {
      retryable: failed instanceof ScreenRefusal && failed.retryable === true, detail: { reason: 'lock_unknown' },
    })
  }
  /**
   * `launchStop` for a quit, which needs no helper at all: a launcher that says whether the app runs asks the app
   * and sees it go with none. Where a helper ever answered, what it said of the screen stands, also what it said
   * last. Where none ever did, the launcher is asked (`lockUnseen`), at both of the session's checks, so that
   * nobody is asked about a quit under a lock and no app is asked to quit under one.
   */
  protected async quitStop(caller: Caller, app: string, launcher: AppLauncher): Promise<void> {
    await this.launchStop(caller)
    if (!this.registry.helper?.port.state().hello) await this.lockUnseen(caller, launcher, `${app} was not asked to quit`)
  }
}
