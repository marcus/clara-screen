/**
 * One desktop, many callers. DesktopSession binds the capability registry to policy, leases, shots and the audit
 * trail, and is the only thing a host needs to hold. Every observe and act call is authorized by the PolicyEngine
 * first. Input holds a per-window lease, so two callers on two windows never wait for each other, and two callers
 * on one window take turns; only the real pointer (the foreground lease) is shared by everyone.
 *
 * Porcelain is `intent()`, `open()` and `quit()`. Plumbing is `windows`, `look`, `ax`, `act`, `vla`, `cdp` and `health`.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { axLine, countCutTexts, normaliseAxScope, normaliseRole, parseAxText } from '../capabilities/ax-backend.ts'
import { CdpVlaSurface, clickRefusal, dialogChanged, pagePoint, replyTaken, sentPartWay, untilStopped } from '../capabilities/cdp-backend.ts'
import { modifierFlags, parseKeys, typedTextLimit } from '../capabilities/cdp-keys.ts'
import type { CdpBackend, PageFrame, PageSent } from '../capabilities/cdp-backend.ts'
import type { BrowserIdentity } from '../capabilities/cdp-browser.ts'
import type { AxTreeOptions, AxTreeReply, FrontTaken, HelperReadTextReply, OpenTabInfo, OpenUrlReply, TextRow } from '../capabilities/helper-port.ts'
import { showsElement } from '../capabilities/helper-port.ts'
import type { NoPage } from '../capabilities/helper-port.ts'
import { withoutPage } from '../capabilities/helper-port.ts'
import { CONNECTION_LOST, HelperVlaSurface, bounded, heldRole, sentBefore, windowFromHelper } from '../capabilities/helper-port.ts'
import { awayFromView, exactAxTarget, leftOutOfView } from '../capabilities/ax-backend.ts'
import { CapabilityRegistry, type HealthReport } from '../capabilities/registry.ts'
import { countingSent, sentSoFar } from '../capabilities/sent.ts'
import { BLOCKER_BUNDLE_IDS, blockerFromWindow, blockerMessage } from '../capabilities/types.ts'
import type { ActMethod, ActRequest, ActResult, ActTarget, BlockedBy, BlockerInfo, SurfaceTarget, VlaSurface } from '../capabilities/types.ts'
import type { VlaEndRule, VlaRunResult } from '../capabilities/vla-backend.ts'
import { validateDecisionQuestions } from '../capabilities/decision-backend.ts'
import type { DecisionAnswer, DecisionDialect, DecisionImage, DecisionLocality, DecisionQuestion, DecisionUsage } from '../capabilities/decision-backend.ts'
import { Leases, leaseLabel, listedAs, shownName, type EndReason } from '../leases.ts'
import type { Lease, LeaseKey } from '../leases.ts'
import { mayHaveScrolled } from './router.ts'
import { PolicyEngine, isActClass, refusalFor } from '../policy/index.ts'
import { guardedHelper, pinAction } from './target-facts.ts'
import type { ActionClass, PolicyConfig, PolicyDecision, PolicyRequest, TargetFacts } from '../policy/index.ts'
import { Shots, hashFrameBytes, shotRegion, windowPoint, windowRegion } from '../shots.ts'
import type { Shot } from '../shots.ts'
import { PagePictures } from '../page-pictures.ts'
import { ScreenRefusal, auditCaller } from '../types.ts'
import type { ApprovalHandler, AuditSink, Caller, DialogTold, Frame, PageDialog, Point, ShotPoint, ShotRegion, WindowInfo } from '../types.ts'
import { actAudit, actRefusal, awayAudit, refusalAudit, shotAudit } from './act-audit.ts'
import { attemptWithoutDialogWords, dialogWithout, isDialogRefusal, refusalWithoutDialogWords, refusalWithoutTreeText, refusedWithoutDialogWords, withoutTreeText } from './act-text.ts'
import { CDP_ROI_ERROR, IntentRouter, clickEvidence, deliveryUnknown, describeIntent, pasteboardOf, revealAndTrack, unchangedHeader } from './router.ts'
import { refuseNamedHost, refuseWrittenHost, shownHost, webAddress, type AddressProbe } from './web-address.ts'
import { keptName, keptPath, keptSentence } from './act-audit.ts'
import type { CheckedRoute } from './router.ts'
import type { AfterShot, Changed, ChangedLines, DecisionPick, DecisionScrollCheck, DecisionScrollChoice, DecisionTimings, Intent, IntentResult, OpenedWindow, RouteStep, TargetInput, TargetScope, TargetSpec, VlaControls } from './types.ts'
import { diffOutlines, fitChanged, topLines, type OutlineRead } from './outline-diff.ts'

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
   * Apps where every act is `act.sensitive`, `open` and `quit` of the app included. Default: `SENSITIVE_BUNDLES`,
   * the lock screen and the system's own password, consent and Gatekeeper prompts; a list given here replaces it.
   * An app a person only wants to be asked about first is `prompt` in the policy's `bundles`.
   */
  sensitiveBundles?: readonly string[]
  /**
   * Optional list of bundle ids whose decision-model calls stay restricted to local decision endpoints (`localOnly`).
   * Unset or empty lets configured decision endpoints run without extra friction.
   */
  localDecisionBundles?: readonly string[]
  /**
   * A JSON file shots are also kept in, so a shot one process took resolves in the next (a `look`, then an `act`
   * on `shot:<id>:x,y`). Unset: memory only. Ignored when `shots` is given.
   */
  shotsPath?: string
  /**
   * How long a window that has just opened is watched before it is the answer: the first window of an app `open`
   * started, and the window a batch binds to `"$new"`. A splash screen or a menu that is about to close is not
   * handed back, and a window still growing is looked at again. Default 350; 0 answers with the first window listed.
   */
  openSettleMs?: number
  /**
   * How long `open` goes on looking at a window list that is different at every look, before it answers with the
   * last look and `settling: true`. Default 1,500. The window a batch binds to `"$new"` has its `waitMs` instead.
   */
  openSettleLimitMs?: number
  /**
   * Where page screenshots go. Helper shots go where the helper puts them. A folder given here keeps the modes it
   * has. Each picture in it is the person's alone (0600) and is removed once it is an hour old, as in the folder
   * the session uses when it is given none (`page-pictures.ts`).
   */
  shotDir?: string
  /**
   * A picture after every act and every intent, as if each had asked for one (`afterShot: true`), for a host that
   * keeps a trail with a picture after each action: every `screen.act` and `intent.result` line then has the `shot`
   * and its `path`, or under `noShot` why there is none. A caller cannot turn it off. The picture's file is not kept
   * for as long as the line is (docs/security-and-policy.md): a host that keeps pictures copies each when its line
   * is written.
   */
  afterShot?: boolean
  /**
   * How long the picture after an act may take while its caller holds the foreground. Default 2,000. The foreground
   * is the person's, and it is not kept for a picture: one that is not there by then is given up (`noShot: timeout`),
   * and what held the foreground goes on without it. A picture taken with no foreground held waits as a look does,
   * and so does every picture of a session that sets `Infinity` here.
   */
  afterShotFrontMs?: number
  /** How `open` and `quit` find, start and stop apps. Default: `macLauncher`, Launch Services on this Mac (`osascript`, `/usr/bin/open`). */
  launcher?: AppLauncher
  /**
   * How many browser windows of its own a caller may have open at once: the ones `open` with a `url` made for it
   * and that are still there. From 1 to 64; default 3. One more is refused with what frees a place.
   */
  ownWindows?: number
  /** What the check of a page's address asks of this machine: its addresses, its names, and where a name leads. Default: this machine. */
  addressProbe?: AddressProbe
  now?(): number
}

export interface VisualExpectation {
  /** Natural-language condition evaluated via a batched `noul` check against a window screenshot. */
  condition: string
  /** Minimum probability required for `condition_met` to verify (default 0.75). */
  threshold?: number
  /** Also attach the window's AX outline alongside the screenshot (default false). */
  includeAx?: boolean
  /** Optional decision model/alias override. */
  model?: string
  /** Force local decision endpoint only. */
  localOnly?: boolean
}

export interface Expectation {
  ax?: { exactName?: string; nameContains?: string; role?: string; value?: string | number | boolean; valueChanged?: boolean; selected?: boolean; focused?: boolean; exists?: boolean }
  window?: { opened?: boolean; closed?: boolean; titleContains?: string; titleChanged?: boolean; urlContains?: string; dialog?: boolean | string }
  /** Wait for a visible heading whose text contains this substring (case-insensitive). */
  heading?: string
  visual?: VisualExpectation
  waitMs?: number
}
type Verdict = 'verified' | 'failed' | 'inconclusive'
export interface VerificationVisual {
  probability?: number
  confidence?: number
  loading?: number
  errorVisible?: number
  model: string
  unchanged?: boolean
  timings: DecisionTimings
}
export interface Verification {
  outcome: Verdict
  reads: number
  waitedMs: number
  checks: Record<string, Verdict>
  matches?: number
  ref?: string
  opened?: number[]
  visual?: VerificationVisual
  /**
   * Set whenever the outcome is `inconclusive`: why the first check that could not be made could not. One of the
   * words below, or the code of a refused read (`stale_ref`, `not_held`, `locked`).
   *   omitted, truncated: the read was cut, so it cannot show that an element is gone (or, truncated, the only one)
   *   page_asked, page_hidden: the read was of a browser's window and had no page in it (`noPage` says why), so it
   *     cannot show that an element is gone, or that the one it found is the only one
   *   cached, timed_out, unreadable, another_window, changed_under_read: the read itself settles nothing
   *   sheet_in_parent_window: the window is a sheet whose controls are listed in `sheetInParentWindow`
   *   ambiguous, inexact_match, not_found: no one element to read the state of
   *   unreadable_value, unreadable_state, no_baseline, no_title: the element or window does not say
   *   window_closed: the window went (`closed` is set), and the check needs what was in it
   *   not_native: an accessibility check on a window that has no accessibility tree
   */
  reason?: string
  /** Rows of a long table or outline the read did not list. A check that found its element holds all the same. */
  omitted?: number
  /**
   * The element the check read lies outside the visible part of the window. Nothing of it was in view, so the check
   * looked past it: an element that has scrolled out of view is still there, and `exists: false` fails on it.
   */
  offscreen?: true
  /** The window was gone when the check was made. That verifies `ax.exists: false` and `window.closed: true`. */
  closed?: true
  sheetInParentWindow?: number
  /**
   * The check's read was of a Chromium browser's or an Electron app's window and had no page in it (see
   * `AxResult.noPage`). An element it found is there. One it did not find is not shown to be gone, and a state is
   * not read off the one it found, since the page may hold another of that name: those checks are `inconclusive`.
   */
  noPage?: NoPage
}

type AxObservation = { matches: number; ref?: string; generation?: number; value?: string; selected?: boolean; focused?: boolean; offscreen?: true }
/**
 * What one look shows of the element an `expect.ax` names. `unread`: nothing, and why. Otherwise what it found, and
 * `cut` when the read left part of the window out: it then shows what is there, and cannot show what is not.
 * `noPage`: the same of a browser's window read without its page, which is whole and holds nothing of the page.
 * `offscreen`: what it found lies outside the visible part of the window.
 */
type AxLook = { unread: string; sheet?: number } | (AxObservation & { cut?: 'truncated' | 'omitted'; omitted?: number; noPage?: NoPage })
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
  if (!isObject(value) || Object.keys(value).some(k => !['ax', 'window', 'heading', 'visual', 'waitMs'].includes(k))
      || (value.ax === undefined && value.window === undefined && value.heading === undefined && value.visual === undefined)) {
    return invalid('needs ax, window, heading or visual and optional waitMs')
  }
  waitBudget(value.waitMs)
  if (value.heading !== undefined && (typeof value.heading !== 'string' || !value.heading.trim())) {
    invalid('heading must be a nonempty string')
  }
  for (const [section, keys] of [['ax', ['exactName', 'nameContains', 'role', 'value', 'valueChanged', 'selected', 'focused', 'exists']],
    ['window', ['opened', 'closed', 'titleContains', 'titleChanged', 'urlContains', 'dialog']]] as const) {
    const obj = value[section]
    if (obj === undefined) continue
    if (!isObject(obj) || !Object.keys(obj).length) return invalid(section + ' must be a nonempty object')
    for (const [key, field] of Object.entries(obj)) {
      if (!(keys as readonly string[]).includes(key)) invalid('does not support ' + section + '.' + key)
      if (['exactName', 'nameContains', 'role', 'titleContains', 'urlContains'].includes(key)) {
        if (typeof field !== 'string' || !field.trim()) invalid(key + ' must be a nonempty string')
      } else if (key === 'dialog') {
        if (typeof field !== 'boolean' && (typeof field !== 'string' || !field.trim())) invalid('dialog must be a boolean or nonempty string')
      } else if (key === 'value') {
        if (typeof field !== 'string' && typeof field !== 'boolean' && !Number.isFinite(field)) invalid('value must be text, a number or a boolean')
      } else if (typeof field !== 'boolean') invalid(key + ' must be a boolean')
    }
    if (section === 'ax' && obj.exactName !== undefined && obj.nameContains !== undefined) {
      invalid('ax takes exactName or nameContains, not both')
    }
    if (obj.exists === false && Object.keys(obj).some(k => !['exactName', 'nameContains', 'role', 'exists'].includes(k))) invalid('cannot test the state of an absent element')
  }
  if (value.visual !== undefined) {
    const vis = value.visual
    if (!isObject(vis)) return invalid('visual must be an object')
    for (const key of Object.keys(vis)) {
      if (!['condition', 'threshold', 'includeAx', 'model', 'localOnly'].includes(key)) invalid('does not support visual.' + key)
    }
    if (typeof vis.condition !== 'string' || !vis.condition.trim()) invalid('visual.condition must be a nonempty string')
    if (vis.threshold !== undefined && (typeof vis.threshold !== 'number' || !Number.isFinite(vis.threshold) || vis.threshold <= 0 || vis.threshold > 1)) {
      invalid('visual.threshold must be a number in (0, 1]')
    }
    if (vis.includeAx !== undefined && typeof vis.includeAx !== 'boolean') invalid('visual.includeAx must be a boolean')
    if (vis.model !== undefined && (typeof vis.model !== 'string' || !vis.model.trim())) invalid('visual.model must be a nonempty string')
    if (vis.localOnly !== undefined && typeof vis.localOnly !== 'boolean') invalid('visual.localOnly must be a boolean')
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

interface Staying {
  windows: WindowInfo[]
  /** False when the time ran out with the list still changing: `windows` is then the last look, not an answer. */
  steady: boolean
  /** What the first look that was given time showed. */
  first?: number[]
  /** Listed at some look, and not in `windows`. */
  gone: number[]
  waitedMs: number
  /** When the first of `windows` was first listed, in ms from the start: the rest of `waitedMs` went on watching that it stays. */
  shownMs?: number
}

/**
 * The windows that stay. What is listed first after something opens may be on its way out (a splash screen, a menu
 * that is closing, the frame a sheet animates in) or still growing, so the first look is not the answer. Once
 * anything is listed, the list is read again every `settleMs` until each window in it was there, at the same size,
 * the look before. Windows that went in between are left out. A list that empties goes back to waiting for one.
 *
 * `waitMs` limits the wait for a window and starting another look: the look that settles the list may end after
 * it. A `settleMs` of 0 answers with the first list that has a window.
 *
 * `settleLimitMs` is for a list that never holds still (a window that keeps changing size, windows that keep
 * coming). It limits the looks that settle the list, added up: when another one would pass it, what is listed is
 * the answer and `steady` is false. The first of those looks is always made, and the time with nothing listed is
 * not counted, being the wait for a window.
 */
async function windowsThatStay(read: () => Promise<WindowInfo[]>, waitMs: number, settleMs: number, restMs: number, settleLimitMs = Infinity): Promise<Staying> {
  const start = performance.now()
  const left = (): number => waitMs - (performance.now() - start)
  const seen = new Map<number, number>()
  const look = async (): Promise<WindowInfo[]> => {
    const listed = await read()
    const at = performance.now() - start
    for (const w of listed) if (!seen.has(w.window)) seen.set(w.window, at)
    return listed
  }
  let windows = await look()
  let first: number[] | undefined
  let steady = true
  let settling = 0
  for (;;) {
    while (!windows.length && left() > 0) {
      await sleep(Math.min(restMs, Math.max(1, left())))
      windows = await look()
    }
    if (!windows.length || settleMs <= 0) break
    first ??= windows.map(w => w.window)
    if (settling > 0 && settling + settleMs > settleLimitMs) { steady = false; break }
    const before = windows, from = performance.now()
    await sleep(settleMs)
    windows = await look()
    settling += performance.now() - from
    steady = windows.every(w => before.some(b => b.window === w.window && b.frame.width === w.frame.width && b.frame.height === w.frame.height))
    if (windows.length && (steady || left() <= 0)) break
  }
  return {
    windows, steady, ...(first ? { first } : {}), gone: [...seen.keys()].filter(id => !windows.some(w => w.window === id)),
    waitedMs: Math.round(performance.now() - start),
    ...(windows.length ? { shownMs: Math.min(...windows.map(w => seen.get(w.window) ?? 0)) } : {}),
  }
}

/**
 * Windows as a refusal lists them for a caller to choose from: the number, the title and the size, and the layer
 * of one that is not an ordinary window (a pop-up menu is at 101, a sheet at 0), which is what tells two with no
 * title apart.
 */
const candidatesOf = (windows: WindowInfo[]): { window: number; title: string; width: number; height: number; layer?: number }[] =>
  windows.map(w => ({ window: w.window, title: w.title ?? '', width: w.frame.width, height: w.frame.height, ...(w.layer ? { layer: w.layer } : {}) }))
const namedWindows = (windows: WindowInfo[]): string => candidatesOf(windows).map(w =>
  `${w.window} ${w.title ? JSON.stringify(w.title.length > 40 ? w.title.slice(0, 40) + '…' : w.title) : '(no title)'} ${w.width}×${w.height}${w.layer ? ` layer ${w.layer}` : ''}`).join(', ')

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
  /** A read found an item marked concealed on the clipboard, as a password manager marks a secret it copies. Nothing of it was read, so neither `text` nor `types` comes with this. */
  concealed?: true
}

/** The kinds of JavaScript dialog a page shows (PageDialog.type), as a `dialog` act may name the one it answers. */
export const DIALOG_KINDS: readonly PageDialog['type'][] = ['alert', 'confirm', 'prompt', 'beforeunload']
/**
 * settleMs is the wait before an act's effect is read. Nothing reads one on a page, so a wait asked for there would be
 * dropped: it is refused, with the ways to wait that work there. See `waitsOnPage` for the two values that pass.
 */
export const PAGE_SETTLE_ERROR = 'an act on a page over DevTools (method cdp, or a headless page) reads no effect, so it takes no settleMs: to wait for a slow page, give the act an expect with waitMs or read the page afterwards with waitMs'
/**
 * Whether a settleMs asks for a wait that an act on a page would not make. 0 asks for none, and 200 is what a window
 * gets when it is left out: a client that writes every key out sends them, and they ask a page for nothing.
 */
export const waitsOnPage = (settleMs: number | undefined): boolean => settleMs !== undefined && settleMs !== 0 && settleMs !== 200
/** borrowFocus lets the helper write keyboard focus into an app behind others. A page over DevTools gets no such write, so taken there it would be dropped. */
export const PAGE_BORROW_ERROR = 'an act on a page over DevTools (method cdp, or a headless page) writes no keyboard focus through accessibility, so it takes no borrowFocus'
/** What borrowFocus allows is the way of a click on an element that takes the keyboard. Anywhere else there is no such way, so taken there it would allow nothing. */
export const BORROW_ELEMENT_ERROR = 'borrowFocus goes with a click or press on an element, under method auto or ax: it allows keyboard focus and a key behind other apps. A click at a point or by method event is a pointer event alone, and method foreground brings the app forward itself'
/** The key that borrowFocus allows stands in for a plain press. A click with another button, a second click or a modifier held goes as it always has, and has no such key to send. */
export const BORROW_PLAIN_ERROR = 'borrowFocus goes with a plain click or press: the left button, once, with no modifier. It allows keyboard focus and the key that stands in for that press behind other apps, and a right click, a double click or a click with a modifier has no such key'
/** What an act is told where its click left the control's key out because the app is behind others: the word that allows that key. */
export const BORROW_HINT = 'borrowFocus: true on the same call allows the key that tried lists as not_in_front, and the app may come forward for it'
/**
 * Why an act that says `borrowFocus: true` cannot take it, or undefined where it can. Said before the window, the
 * policy or a person is asked for anything: the helper refuses some of the same calls, and by then a lease is
 * taken and the foreground asked for. A click that is not plain it does not refuse: it sends that click with no
 * key, after the foreground was asked for on its account.
 */
export function borrowRefused(request: { act: string; window: number; method?: string | undefined; target?: unknown; button?: unknown; count?: unknown; mods?: unknown }): string | undefined {
  if (request.method === 'cdp' || request.window < 0 || request.act === 'dialog') return PAGE_BORROW_ERROR
  const aim = request.target
  const element = isObject(aim) && ('ref' in aim || 'exactName' in aim)
  if ((request.act !== 'click' && request.act !== 'press') || request.method === 'event' || request.method === 'foreground' || !element) return BORROW_ELEMENT_ERROR
  // Left, once and no modifier are what a click is that names none of them, and what a client that writes every key out says.
  const { button, count, mods } = request
  if ((button ?? 'left') !== 'left' || (count ?? 1) !== 1 || !(mods == null || (Array.isArray(mods) && mods.length === 0))) return BORROW_PLAIN_ERROR
  return undefined
}
/** generation holds an act to the read of the window its target came from. Nothing holds an act on a page to one, so taken there it would be dropped, and the check with it. */
export const PAGE_GENERATION_ERROR = 'an act on a page over DevTools (method cdp, or a headless page) is not held to a read of the window, so it takes no generation'

/**
 * An act's target in the words of an intent's: a `name` or a `text`, which fit a label or a value that holds them
 * in any case, an exact one before one that only holds them; a `role`; or words and a role. It is one element by
 * the rule an intent goes by (AxBackend.only), or the act is refused with the lines of what it could be.
 * `in: "web"` looks inside the window's web page alone, and not among the browser's own controls.
 */
export type NamedActTarget =
  | { name: string; text?: never; role?: string; in?: 'web'; within?: TargetScope }
  | { text: string; name?: never; role?: string; in?: 'web'; within?: TargetScope }
  | { role: string; name?: never; text?: never; in?: 'web'; within?: TargetScope }

export interface SessionActRequest extends Omit<ActRequest, 'lease' | 'target' | 'to' | 'path' | 'method' | 'paste'> {
  /**
   * A named target must resolve to one live AX ref in a fresh read. `exactName` is the whole label in the same case.
   * A NamedActTarget is the one element an intent's target of those words stands for.
   */
  target?: PointInput | { exactName: string; role?: string; in?: 'web'; within?: TargetScope } | NamedActTarget
  to?: PointInput
  path?: PointInput[]
  /** `cdp` sends the act to the page attached to the window. */
  method?: ActMethod | 'cdp'
  /** Marks the act as one that needs the strictest class, whatever the app. */
  sensitive?: boolean
  targetDescription?: string
  expect?: Expectation
  /**
   * Take a picture of the window once the act is done, and put it on the result and on the act's audit line
   * (`afterShot`, `lookAfter`). None is taken for an act that was refused before it was let through to the helper
   * or the page.
   */
  afterShot?: boolean
  /**
   * For a `dialog` act: the kind of dialog the answer is for (DIALOG_KINDS). The answer is given to a dialog of
   * that kind only. With another kind open nothing is answered, and the act is refused as `dialog_changed`.
   */
  dialog?: PageDialog['type']
  /**
   * Say how the window's outline differs from the last one this caller was given, once the act is done: `changed`
   * on the result, or in the detail of a refusal that sent input (`Changed`, `DesktopSession.watchChanged`). An act
   * that failed and sent nothing has none.
   */
  changed?: boolean
  /** The most bytes the block takes as JSON: 256 to 8,192, 1,024 when left out. */
  changedBytes?: number
  /** The most time the block takes: 50 to 5,000 ms, 500 when left out. */
  changedMs?: number
}
/** A JavaScript dialog a page was showing as its caller left, with the page's window. */
export interface ExitDialog extends DialogTold { window: number }
/**
 * What became of the dialogs pages were showing as a caller left (DesktopSession.leaveDialogs): the ones that were
 * dismissed, and the ones left open, each with why in a word.
 */
export interface ExitDialogs { dismissed: ExitDialog[]; left: (ExitDialog & { reason: string })[] }
export interface SessionActResult extends ActResult {
  /**
   * Whether the act put input into the app: a key, a pointer event that presses or scrolls, an accessibility action,
   * a menu command, a write of a value, of text or of a selection, the answer to a page's dialog. `false` says that
   * nothing was sent, so the same act can be sent again as it is. `true` says that input went out, or that it is not
   * known whether it did (a reply was lost): read the window before sending anything again. It counts everything
   * the act sent, so an element that was scrolled into view first is input as well. Bringing the window forward is
   * not, nor is moving the keyboard to a field on the way to keys that then did not go. `DesktopSession.act` always
   * says it, and says it on the refusal when it throws one (`ScreenRefusal.sent`).
   */
  sent?: boolean
  /** Advice, not a refusal: the act was sent as asked. Set when a bare point may have been read off a picture whose pixels are not window points. */
  hint?: string
  /** The JavaScript dialog a page is waiting on after this act. Answer it with a `dialog` act before anything else on that page. */
  dialog?: DialogTold
  /**
   * Beside `dialog`, for an act over DevTools: what the act wrote to the page before the dialog, which is all of it.
   * How many times the mouse button went down and came up, how many characters of text and how many key
   * combinations went out, and `confirmed` for the Return after text. An act that a dialog ended part-way is
   * refused as `dialog_open` with the same counts in its detail, and one that had sent nothing is refused bare.
   */
  pressesSent?: number
  releasesSent?: number
  typedChars?: number
  combosSent?: number
  /** For a `dialog` act: the dialog that was answered, and how. */
  answered?: DialogTold & { accepted: boolean }
  /**
   * For a click over DevTools, and for the click that aims text or keys at a point of a page: its point lies in a
   * frame of another origin, which a page cannot look into. The click was sent, and what it landed on in the frame
   * was not looked at first, as it is everywhere else on a page.
   */
  unlooked?: 'cross_origin_frame'
  matchedMenu?: string
  /** The named target was not in view: a second read found it past the visible part of the window. */
  offscreen?: true
  /**
   * With `offscreen`: whether it was brought into view before the act. False when it cannot scroll itself there, or
   * under a target policy, where no act is added to the one asked for: the act then went to it where it is. An act
   * that is that scroll itself (`action` with the name `scroll_to`) has none ahead of it: this is then what the
   * act's own scroll answered, true where it says `visible: true`.
   */
  scrolledIntoView?: boolean
  /**
   * With `offscreen`: the scroll that was to bring the target into view was sent, and the app answered it with an
   * error. It may have moved what the window shows all the same, and where the target is now is not known: the act
   * went to it where it is, and earlier pictures of the window are stale.
   */
  mayHaveScrolled?: true
  incidentalChange?: true
  /** Set when a stale ref was safely auto-re-resolved to a unique fresh in-view match before any input was sent. */
  reResolved?: { from: string; to: string; role: string; label: string }
  verification?: Verification
  /**
   * An act on an element that reported `no_effect` and had nothing to do: a press or click on one that is already
   * `selected` (a radio button, a tab) or already has the keyboard (`focused`, a text field), or a `set_value` of
   * the text the field already holds. Not an error, and not a reason to send it again.
   */
  already?: boolean
  selected?: boolean
  focused?: boolean
  ok?: boolean
  error?: ReturnType<ScreenRefusal['toJSON']>
  /** For a target given by name: the ref it stood for, and its line in the read where there is one. */
  found?: { ref: string; line?: string }
  /** The picture taken after the act, when one was asked for. */
  afterShot?: AfterShot
  /** How the window's outline differs from the last one this caller was given, when that was asked for. */
  changed?: Changed
  /** An app that came to the front after the reply of an earlier page act of this caller (`LateFocus`). */
  lateFocus?: LateFocus
  /**
   * What the act said of the window's elements was left out of this answer, and why: the role and label of what was
   * acted on (`acted`, `picked`), the option a choice took, the menu item a key went through, and the same in `raw`.
   * It is the text of the window's accessibility tree, so it goes only to a caller that may read that tree without
   * anyone being asked (`observe.ax`), or whose act looked its target up by name or checked an element and was let
   * read the tree for it. The word is the one `axWithheld` on a look is: the code a read would be refused with, or
   * `needs_approval`. A refusal that was held to the same rule has it in its `detail`. What a page's dialog says is
   * held to it too: `dialog` and `answered` then have the dialog's kind, and the word as well.
   */
  axWithheld?: string
}
/**
 * What the helper saw in the two seconds after a page act had replied: the app of `window` came to the front by its
 * own doing, and `focusRestored` says whether the helper put the person's app back in front. Told once, on the
 * caller's next act or intent, since the reply it belongs to has gone.
 */
export interface LateFocus { window: number; focusRestored: boolean }
export interface LookOptions {
  window: number; out?: string; quality?: number; annotate?: boolean
  /** The image's longest side in pixels. The helper has a ceiling of its own; the result says when it applied. */
  edge?: number
  /** Only this part of the window: in window points from its top left, or, with a shot id, in the pixels of that earlier look. */
  crop?: Frame | ShotRegion
}
export interface LookResult {
  shot: string; path: string; size: { width: number; height: number }; scale: number; window: number; generation?: number
  /**
   * With `annotate`: the legend of the marks drawn on the picture. It is the window's tree as a read lists it, a
   * line for each element with its ref, role, label, value and state, and so it is given only to a caller that may
   * read that tree without anyone being asked (`observe.ax`).
   */
  ax?: string
  /**
   * With `annotate`, in place of `ax`: why the legend was left out. The picture has its marks all the same. The
   * word is the code a read of the tree would be refused with (`policy_denied`, or `approval_unavailable` where the
   * read needs a person's yes and nothing is set up to ask), or `needs_approval` where a person would be asked for
   * the read: a look asks nobody for it, and `desktop_ax` does.
   */
  axWithheld?: string
  /** Other windows fully cover this image's region. Pixels may be stale even when AX is live. */
  occluded?: boolean
  occludedBy?: number[]
  /** Set when an edge was asked for: what came back, and whether it is smaller than asked (the helper's ceiling, or a window with fewer pixels). */
  edge?: { requested: number; longest: number; clamped: boolean; max?: number }
  /**
   * Set when a crop was asked for, with `requested` in window points whichever way it was given. `applied: false` means
   * the image is the whole window; shot pixels map correctly either way. `cut` says a rectangle given in a picture's
   * pixels ran past that picture: `requested` is then the part that was inside it.
   */
  crop?: { requested: Frame; applied: boolean; rect?: Frame; cut?: true }
  /** What the look cost, as the helper says it: its time to take and write the picture, and the size of the file at `path`. Not on a page looked at over DevTools. */
  ms?: number
  bytes?: number
  /** 16-hex SHA-256 fingerprint of captured image bytes, when readable on disk or from CDP. */
  frameHash?: string
  /** True when this uncropped window look has the exact same frameHash as the caller's previous look of this window. */
  unchanged?: boolean
}
export interface DecideOptions {
  window: number
  questions: Record<string, DecisionQuestion>
  /** Attach the window's AX outline to `state` (default true). */
  includeAx?: boolean
  /** Attach a fresh screenshot of the window (default true when annotate or crop is set, false otherwise). */
  includeShot?: boolean
  /** Annotate the screenshot with AX ref labels (implies includeShot: true). */
  annotate?: boolean
  /** Optional crop region (implies includeShot: true). */
  crop?: Frame | ShotRegion
  /** Optional extra context merged into `state`. */
  context?: unknown
  /** Override the configured decision model or alias. */
  model?: string
  /** Force local decision endpoint only. */
  localOnly?: boolean
  timeoutMs?: number
}
export interface DecideResult {
  ok: true
  window: number
  model: string
  dialect: DecisionDialect
  locality: DecisionLocality
  answers: Record<string, DecisionAnswer>
  shot?: string
  frameHash?: string
  unchanged?: boolean
  /** True when the window changed or a stop arrived while the decision call was in flight. */
  stale?: true
  usage?: DecisionUsage
  timings: DecisionTimings
}

export interface BatchGuardOptions {
  /** Also attach a window screenshot to the mid-batch check (default false: text-only AX diff first). */
  visual?: boolean
  /** Brief description of the overall goal of the batch. */
  goal?: string
  /** Minimum `plan_stale` noul probability required to abort the remaining steps (default 0.8). */
  threshold?: number
  model?: string
  localOnly?: boolean
  timeoutMs?: number
}

export interface BatchGuardCheck {
  afterStep: number
  nextStep: number
  window: number
  stepDone?: number
  planStale?: number
  stale: boolean
  fenceStale?: true
  threshold: number
  model: string
  dialect: DecisionDialect
  locality: DecisionLocality
  frameHash?: string
  unchanged?: boolean
  usage?: DecisionUsage
  timings: DecisionTimings
  /** Latest AX outline read for this window, reused as baseline for the next guard check. */
  axText?: string
}

export type DriveEscalationReason =
  | 'needs_text'
  | 'blocked'
  | 'impossible'
  | 'low_confidence'
  | 'no_progress'
  | 'stale_decision'
  | 'blocker'
  | 'action_failed'

export interface DriveOptions {
  window: number
  /** Short navigation sub-goal, e.g. "Open Appearance settings and enable Dark mode". */
  goal: string
  /** Hard cap on executed actions (default 8, max 25). */
  maxSteps?: number
  /** Minimum probability/confidence to accept a decision (default 0.8). */
  threshold?: number
  /** Include an annotated window screenshot on each step (default true when endpoint supports images and pixels are allowed). */
  includeShot?: boolean
  /** Pause in ms after each action before re-observing (default 120, max 2000). */
  settleMs?: number
  model?: string
  localOnly?: boolean
  timeoutMs?: number
  signal?: AbortSignal
}

export interface DriveStepRecord {
  step: number
  status: string
  statusScore?: number
  action: string
  actionScore?: number
  targetRef?: string
  targetScore?: number
  targetSource?: 'ax' | 'ocr'
  executed: boolean
  methodUsed?: string
  effect?: string
  frameHash?: string
  unchanged?: boolean
  shotUsed?: boolean
  visualRetry?: boolean
  ocrFallback?: boolean
  ocrCached?: boolean
  timings: DecisionTimings
}

export interface DriveResult {
  ok: boolean
  outcome: 'done' | 'escalated' | 'max_steps' | 'cancelled'
  escalationReason?: DriveEscalationReason
  escalationDetail?: Record<string, unknown>
  window: number
  goal: string
  model?: string
  dialect?: DecisionDialect
  locality?: DecisionLocality
  stepsExecuted: number
  steps: DriveStepRecord[]
  totalMs: number
  totalObserveMs: number
  totalDecideMs: number
  totalActMs: number
  usage?: DecisionUsage
}

const SPARSE_AX_THRESHOLD = 5
const OCR_CACHE_MAX = 64
const PASSIVE_AX_ROLES: ReadonlySet<string> = new Set([
  'AXStaticText', 'AXHeading', 'AXImage', 'AXScrollBar', 'AXRuler', 'AXRulerMarker', 'AXSplitter', 'AXValueIndicator', 'AXProgressIndicator', 'AXBusyIndicator',
])
const DRIVE_DEFAULT_MAX_STEPS = 8
const DRIVE_MAX_STEPS_LIMIT = 25
const DRIVE_DEFAULT_SETTLE_MS = 120
const DRIVE_MAX_SETTLE_MS = 2000
export interface ReadTextOptions {
  window: number
  /** Only this part of the window: in window points from its top left, or, with a shot id, in the pixels of that earlier look. The boxes come back in the space the crop was given in. */
  crop?: Frame | ShotRegion
  /**
   * Languages to expect, most likely first, as the recognizer names them (`ja-JP`, `zh-Hans`, `ko-KR`, `th-TH`, `ar-SA`).
   * Without them a read takes the Latin and Cyrillic scripts. With any, the recognizer works out the script of each
   * line and reads every script it knows; that takes longer and can turn a lone Latin letter into another script's.
   */
  languages?: string[]
}
/** What each entry of `lines` holds, in order. */
export const TEXT_COLUMNS = ['text', 'x', 'y', 'width', 'height'] as const
export interface ReadTextResult {
  window: number
  /** Set when the crop was in a shot's pixels: `region` and the boxes are in that image's pixels, usable as `{shot, x, y}` targets. */
  shot?: string
  /** What `region` and the boxes are counted in: points from the window's top left, or the pixels of `shot`. Never the pixels of the picture the text was read from. */
  unit: 'window points' | 'shot pixels'
  /** What was read: window points from the window's top left, usable as `{point: {x, y}}` targets, unless `shot` says otherwise. */
  region: Frame
  /** Set when a crop given in a shot's pixels ran past that image: `region` is the part of it inside the image. */
  cut?: true
  /** Pixels per point: of the picture the text was read from, or of the shot when `region` and the boxes are in its pixels. */
  scale: number
  columns: typeof TEXT_COLUMNS
  /** In reading order: rows from the top, and from the left within a row. */
  lines: TextRow[]
  /** Set when the helper sent rows that were not a text and the four numbers of its box: how many were left out of `lines`. */
  dropped?: number
  generation?: number
  /** Other windows fully cover the region, so the text may be what was last drawn. */
  occluded?: boolean
  occludedBy?: number[]
  /** How long the helper took to take the picture and read it. */
  ms?: number
}
export interface WindowFrameRequest extends Partial<Frame> {
  window: number
  display?: 'main' | 'secondary' | number
}
export interface WindowFrameResult {
  window: number; ok: boolean; before: Frame; after: Frame; requested: Frame
  moved: boolean; resized: boolean; effect: 'changed' | 'no_effect'
  /** On a result that is not `ok`: what a person must clear, when something is in the way. */
  blocker?: BlockerInfo
}
export const WINDOW_ACTIONS = ['close', 'minimize', 'restore'] as const
export type WindowAction = typeof WINDOW_ACTIONS[number]
export interface WindowActionRequest { window: number; action: WindowAction }
export interface WindowActionResult {
  window: number
  /** Whether the window is now as asked: gone for close, minimized for minimize, not minimized for restore. */
  ok: boolean
  action: WindowAction
  closed: boolean; minimized: boolean
  /** `no_effect` with `ok` is a window that was already so. `changed` without `ok` is a close that opened something else. */
  effect: 'changed' | 'no_effect'
  /** A close that left the window open: what its app opened instead, such as the sheet asking about unsaved changes. Empty when nothing did. */
  windows?: WindowInfo[]
}
export interface AxOptions extends AxTreeOptions {
  /** Poll fresh reads for a match. The budget limits starting another read, never interrupts an in-flight one. */
  waitMs?: number
  /**
   * With `waitMs`: wait until nothing matches instead. Only a fresh, complete read with no match says so. A read is
   * of what is in view, so gone is no longer listed there: an element that only left the view counts where the app
   * stops listing it, and `offscreen` and `omitted` in the answer count what the read did not search.
   */
  gone?: boolean
  /** Cancels a wait: once aborted the wait looks no more and is refused with `stopped`. A look in flight is not cut. */
  signal?: AbortSignal
}
/**
 * One element's own text for a read about that element. A line of `text` cannot carry it: a line is one line inside
 * double quotes, so line breaks become spaces, double quotes single ones, and a long label or value is cut.
 */
export interface AxElement {
  ref: string; role: string
  /** Its name, whole and as the app has it. */
  label: string
  /** Its value, likewise. Left out when it has none or only repeats the name (a static text's does). A text field's is always given. */
  value?: string
  selectedText?: string
  /** A password field of a native window: the helper reads neither its value nor its selection, so no read of the accessibility tree has them. A page attached over DevTools is read from the page, not through here. */
  secure?: true
  /** UTF-8 bytes of the name, the value or the selected text that maxBytes left out. Null: cut, by a helper that does not say how much is left. A helper from before `full` cuts the selected text without saying so. */
  labelLeft?: number
  valueLeft?: number | null
  selectedTextLeft?: number
}
export interface AxResult {
  /** Read this same-process window for the actual sheet controls. */
  sheetInParentWindow?: number
  window: number; text: string; refs: number; truncated: boolean; generation?: number; uniqueRef?: string
  /**
   * How many labels and values `text` shows only in part, each ending in an ellipsis. Not `truncated`, which is about
   * elements left out. A read by `ref` gives one of them whole (`element`), and `full` gives them the bytes the
   * listing leaves under `maxBytes`.
   */
  clipped?: number
  /**
   * How many elements, and rows of a table or list, lie outside the visible part of the window and were not read:
   * below the fold of a page, scrolled out of a list. At least that many: each counts once, whatever is inside it.
   * `refs: 0` with this set means not in view, not that it is not there. Pass `offscreen: true` to read and search
   * them too. Not `truncated`, which is about what a limit left out. Beside `gone` it means that what went may only
   * have moved out of view.
   */
  offscreen?: number
  /**
   * The window is a Chromium browser's or an Electron app's, and its page is not in this read. `reason` says why:
   * `page_asked` (`retryable: true`): the app had stopped giving its pages to accessibility and was asked again, or
   * the window is showing after an earlier look found it without its page, and a page may be on its way, so read
   * again. `page_hidden`: the window is covered by the windows in `occludedBy`, or not on screen, and such an
   * app builds no page for a window that is not showing, so show part of it (a `window` move is enough) or read
   * the page over DevTools. The text ends with a line that says the same, where it fits in `maxBytes`. Not
   * `truncated`: what the read lists is all the tree has, and a name on the page that it does not find is not
   * shown to be absent.
   */
  noPage?: NoPage
  /** The element `ref` names, or the one match of a query, role or exactName whose line is cut (at most 512 bytes of each of its texts). */
  element?: AxElement
  cached?: boolean; timedOut?: boolean; reads?: number; waitedMs?: number
  /**
   * What the read cost, as the helper says it: its time for the read, and how many elements its walk of the window
   * touched, listed in `text` or not. Of the last read where there were several (`reads`). Neither on a read
   * answered from the helper's cache, which took no walk, nor on the outline of a page over DevTools; `visited`
   * not from a helper before it.
   */
  ms?: number
  visited?: number
  /** A `gone` wait held. `windowClosed`: the window itself went, and took the element with it. */
  gone?: true; windowClosed?: true
  /**
   * How many elements the read left out, at least: rows of a long list, table or outline scrolled out of view, which
   * it did not read, and matches that did not fit `maxBytes` (then `truncated` is set too). Beside `gone` it means
   * that what went may only have scrolled away.
   */
  omitted?: number
  /**
   * No look of a `gone` wait found a match: it had gone before the wait began, it had not shown yet when the wait gave
   * up looking for it (NEVER_SEEN_MS, or `waitMs` if that is less), or the filter never matched.
   */
  neverSeen?: true
  /**
   * On a read of the menu bar (`menubar` with no `ref`): the dialog of the app that its commands are held back for,
   * as things stand. A press on one of them by ref is refused while it is there: one the dialog left enabled as
   * `blocked`, with the dialog in the refusal, and one it disabled as `disabled`, like any disabled control, which
   * names no window. So the read is where a caller that presses by ref learns of the dialog, and where to act
   * first. A helper up to 0.2.3 names none.
   */
  /** The dialog a read of the menu bar names: a caller that presses a command by its ref has it from here. */
  blockedBy?: BlockedBy
  /** Sanitized active web area URL when reading a browser window. */
  url?: string
}
export interface WindowsFilter {
  systemChrome?: boolean
  /** Part of an app's name or bundle id, or of the app an Open or Save panel belongs to. */
  app?: string
  /** Part of a window's title. Case and accents are not told apart, as for `app`. */
  titleContains?: string
  onScreenOnly?: boolean
}
export interface WindowsWait extends WindowsFilter {
  /** How long to go on listing. The budget limits starting another listing, never interrupts one. */
  waitMs: number
  /** Wait until no window matches, instead of until one does. */
  gone?: boolean
  /** Cancels the wait, as for `ax`. */
  signal?: AbortSignal
}
export interface WindowsWaitResult {
  /** The windows that match when the wait ends: the ones that showed, or none after a `gone` wait. */
  windows: WindowInfo[]
  waitedMs: number
  /** A `gone` wait held: a listing the helper gave in full has no matching window. */
  gone?: true
  /** No listing of a `gone` wait had a matching window: as for an element, see `AxResult.neverSeen`. */
  neverSeen?: true
}
export interface VlaRequest extends VlaControls { window: number; instruction?: string; instructions?: string[]; endRule?: VlaEndRule; timeoutMs?: number; foreground?: boolean; warmup?: boolean }
export interface OpenRequest {
  /**
   * The app's name as Launch Services knows it (`Numbers`), its bundle id (`com.apple.iWork.Numbers`), or the full
   * path of its bundle, starting with `/`. With `url` it is the browser to open the page in, and may be left out:
   * the page then opens in Safari.
   */
  app?: string
  /**
   * A web address to open in a browser window of the caller's own (see `DesktopSession.open`). Only `http` and
   * `https`, with a host and no user name or password in it.
   */
  url?: string
  /** With `url`: whether the page may go into the newest window the caller opened in that browser before. Default true; false always asks for a new window. */
  reuse?: boolean
  /** With `url`: open the page in a new tab of an existing browser window instead of spawning a new window. */
  newTab?: boolean
  /** With `url` and `newTab: true`: explicit existing browser window ID to open the new tab in. */
  window?: number
  /** Bring it forward. Default: it opens behind whatever is in front. */
  activate?: boolean
  /** How long to wait for a window of it to be listed. */
  timeoutMs?: number
  /** Optional destination postcondition to wait for after opening or navigating (e.g. URL, heading, dialog, title, or AX element). */
  expect?: Expectation
}
export interface OpenResult {
  app: string; bundle: string
  /** Whether activation was asked for. What happened is `front`. */
  activated: boolean
  /** Whether one of the app's windows is the frontmost one now, from the window list. True with `activated: false` means the app or macOS brought it forward by itself. Missing when the list does not say. */
  front?: boolean
  /**
   * The app came forward though it was not asked to. With `tookFocus` and `focusRestored` the helper's watch saw
   * it, and `focusRestored` says whether the app the person was in has the front again. With `url` and without
   * them, an agent held the foreground, so nothing watched and nothing gave the front back: the browser was the
   * app in front once it had made the window, and another app was when it was asked for one. Nothing says then
   * whether it came forward by itself or somebody switched to it in that moment. `front` says whether the window
   * is in front still.
   */
  unexpectedActivation?: true
  tookFocus?: boolean
  focusRestored?: boolean
  windows: WindowInfo[]; waitedMs: number; timedOut?: boolean
  /** Set with `timedOut` when the launcher can say: whether the app's process runs. True with no window means it started cold and shows none yet (Numbers wants `activate`). */
  running?: boolean
  /** True when the first window listed (a splash screen) was gone or joined by another by the time the list settled; `windows` is what stayed. */
  settled?: boolean
  /** Set when the window list was still changing at the last look (windows coming, going or changing size) and `open` stopped looking: `windows` is that look, and a later listing may differ. Never with `settled`. */
  settling?: true
  /** With `url`: the window the page is in, one of the caller's own. `windows` holds it alone, marked `own`. */
  window?: number
  /** With `url`: the address as the browser was given it, which is how the address parser browsers share reads what was asked for. */
  url?: string
  /** With `url`: whether the page went into a window the caller had opened before. */
  reused?: boolean
  /** With `url` and `newTab: true`: true when a new tab was opened in an existing window. */
  newTab?: true
  /** With `newTab: true`: verified selected tab details. */
  tab?: OpenTabInfo
  /** Destination postcondition verification result when `expect` was passed to `open`. */
  verification?: Verification
  /** With `url`: the browser was not running and was started for the page. The windows it showed by itself are not the caller's. */
  started?: true
  /**
   * With `url`: false when the new window is in front of the window that was the browser's front one, a person's.
   * A browser that is not the app in front is left that way. One that is did not put the window back, or was not
   * asked to: it was behind when it was asked for the window, or another of its windows had been brought in
   * front by then. It says nothing of where the browser is among the apps: `front` does.
   */
  frontRestored?: false
  /** With `url`: the window is wholly covered by the windows in `occludedBy`, as a capture of it would say. */
  occluded?: true
  occludedBy?: number[]
  /** With `url`: what a caller needs to know before it reads a window that is covered, when the browser's kind makes that matter. */
  note?: string
}
export interface QuitRequest {
  /** The app's name as Launch Services knows it (`TextEdit`), its bundle id (`com.apple.TextEdit`), or the full path of its bundle, starting with `/`. */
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
/**
 * How `open` and `quit` find, start and stop apps (`SessionOptions.launcher`). The session's own is `macLauncher`,
 * whose commands run with a short environment of their own and none of the host's (`launchEnvironment`). A
 * launcher a host hands in is the host's own: the session has no say in what its commands are run with, and an
 * app that `open` starts gets what `open` was run with. Give its commands `launchEnvironment()`, run them through
 * `commandRunner()`, or build the launcher with `createMacLauncher(run)` over a `Run` that does. Otherwise the
 * apps it starts carry everything the host carries.
 */
export interface AppLauncher {
  /**
   * The bundle id of an app, by its name, by the full path of its bundle or by the bundle id itself, without
   * starting it and without asking a person anything. Undefined: no such app. A lookup that could not be made is
   * not "no such app": it throws a refusal that says so (an app whose Info.plist cannot be read is one), as does an
   * app bundle that has no bundle id.
   */
  bundleOf(app: string): Promise<string | undefined>
  /**
   * Starts it, or brings it forward when it runs already and `activate` is set. An app that is started is handed
   * the environment of the command that started it, so that command is run with `launchEnvironment()`.
   */
  launch(app: string, options: { activate: boolean }): Promise<void>
  /** Asks the app with this bundle id to quit, without waiting for it: it may stop to ask about unsaved changes. */
  quit?(bundle: string): Promise<void>
  /**
   * Whether the app with this bundle id is running. Asking does not start it. A check that could not be made is not
   * "not running": it throws a refusal that says so.
   */
  isRunning?(bundle: string): Promise<boolean>
  /**
   * Whether the screen is locked or asleep, or another person has it. It is asked where no helper says, by a quit
   * that no helper ever answered for and by an app start in a session with no helper at all: before the app is
   * looked up or anyone is asked, and once more before the app is asked to quit or started. A check that could not
   * be made is not "not locked": it throws, and says why. A launcher without it cannot be asked, and such a quit
   * or start then goes out whatever the screen shows.
   */
  locked?(): Promise<boolean>
  /**
   * The names of the apps a person opens that are installed here, without the system's own agents. A name
   * `bundleOf` does not know is refused with the closest of them that policy does not hide.
   */
  installed?(): Promise<string[]>
}
export interface SessionHealth {
  surface: SurfaceTarget; backends: HealthReport; blocker?: BlockerInfo; leases: { key: LeaseKey; caller: string; since: number }[]; profile: string
  /** There when the session takes a picture after every act and every intent, asked for or not (`SessionOptions.afterShot`). */
  afterShot?: true
}

/** What a preview of a policy decision was made without (`DesktopSession.previewPolicy`). */
export type PolicyLeftOut = 'app' | 'window' | 'userActivity' | 'target'
/** A policy decision that nobody was asked about and no call was made for. */
export interface PolicyPreview extends PolicyDecision {
  /**
   * What the decision was made without, so that it is not taken for the call's:
   * - `app`: neither a window nor a bundle id was given. No app's rule was applied (hidden, look-only, ask first),
   *   and no app was looked for on the sensitive list.
   * - `window`: no window was given. Whether it shows a page held to another app's rule, or is one of the system's
   *   own that has no app id, is not in the decision.
   * - `userActivity`: a foreground act under a profile that gives the foreground only while the person is idle,
   *   decided without what the session knows of the person and without the helper's own asking for the foreground:
   *   on what the request said of the person, or, for a window, before the session has watched long enough to know.
   * - `target`: the session decides each act on the element it goes to (a target policy), and only the act reads it.
   *
   * Absent when nothing was: the decision is then the one a call of that class on that window gets at this moment.
   */
  leftOut?: PolicyLeftOut[]
}

/**
 * The lock screen and the system's own password, Touch ID, privacy consent and Gatekeeper prompts: every window
 * that is reported as a blocker, taken from that table so the two cannot drift apart. A prompt that waits for a
 * person is never one an agent answers unasked; reading it is not an act. System Settings is not here: it is
 * driven like any app, macOS guards the settings that matter with these prompts, and a person who wants to be
 * asked first sets `"com.apple.systempreferences": "prompt"` in the policy's `bundles`.
 */
export const SENSITIVE_BUNDLES: readonly string[] = BLOCKER_BUNDLE_IDS
const OPEN_SETTLE_MS = 350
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
/** How long the picture after an act may take while its caller holds the foreground (`SessionOptions.afterShotFrontMs`). */
const AFTER_SHOT_FRONT_MS = 2_000
/** The longest time a timer takes. Given a longer one, or one without end, it would run out at once. */
const TIMER_MAX_MS = 2 ** 31 - 1
const APP_POLL_MS = 150
/** AppKit's out-of-process Open and Save panels: windows of this service, shown under the name of the app that asked. */
const PANEL_SERVICE_BUNDLE = 'com.apple.appkit.xpc.openandsavepanelservice'
/** What a caller is told beside a name that found no app: a name does not reach every app on the Mac, and a path does. */
const BY_PATH = 'An app outside the Applications folders may be found only by the full path of its bundle'
/** The longest file name and the longest path macOS takes: no app's name, bundle id or path is longer. */
const APP_NAME_BYTES = 255, APP_PATH_BYTES = 1024
/** How many of the nearest names a refusal looks up to learn which of them policy lets it name. */
const SUGGESTION_LOOKUPS = 6
const HELPER_LEASE_MS = 60_000
/** How much longer than the helper a close is watched for the window to go, or for its app to ask something first. */
const CLOSE_SETTLE_MS = 1_000
const WINDOW_CACHE_MS = 1_500
const USED_WINDOWS_MAX = 256
/**
 * The outlines a session keeps to say what changed since: for one caller those of the windows it read or acted in
 * last, and those of the callers that were given one last.
 */
export const OUTLINES_PER_CALLER = 4, OUTLINE_CALLERS = 16
/** The bytes a `changed` block takes as JSON, and the time it takes: what a call gets that names neither, and the least and the most it can name. */
export const CHANGED_BYTES = 1024, CHANGED_BYTES_MIN = 256, CHANGED_BYTES_MAX = 8192
export const CHANGED_MS = 500, CHANGED_MS_MIN = 50, CHANGED_MS_MAX = 5000
/** What a read for a `changed` block is given less than the time that is left, so that its answer arrives within it. */
const CHANGED_REPLY_MS = 50
/** How many windows that opened a `changed` block reads, how many of the first lines of each it gives, and the bytes that read is given. */
const OPENED_WINDOWS = 4, OPENED_LINES = 6, OPENED_BYTES = 1024
/** As a line of an outline shows a label: 80 characters of a title, then an ellipsis. */
const shownTitle = (title: string): string => { const letters = [...title]; return letters.length > 80 ? `${letters.slice(0, 80).join('')}…` : title }
const TIMED_OUT = Symbol('timed out')
/** `work`, or `TIMED_OUT` once `ms` have passed. Work that is left behind is not waited for, and what it throws then is not thrown. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | typeof TIMED_OUT> {
  work.catch(() => {})
  if (!(ms > 0)) return TIMED_OUT
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(resolve, ms, TIMED_OUT) })])
  } finally { clearTimeout(timer) }
}
/** The options of a read that say how much of a window it lists: a read with the same ones lists the same view. */
type OutlineView = Pick<AxTreeOptions, 'offscreen' | 'in' | 'full' | 'maxBytes' | 'maxDepth' | 'inline'>
/** An outline a caller was given of a window, the options it was read with, and when. */
interface KeptOutline { read: OutlineRead; view: OutlineView; at: number }
/** The most dialogs one page has dismissed as its caller leaves: a page can open one after another without end. */
const MOST_EXIT_DIALOGS = 4

const isShotPoint = (p: PointInput): p is ShotPoint => 'shot' in p
/** What a policy request says of a page whose browser is not known: why not, and whether the lookup or the browser may yet tell. */
const unidentified = (info?: WindowInfo): { unidentified?: string; undecided?: true; unasked?: true } =>
  info?.detail ? { unidentified: info.detail.unidentified, ...(info.detail.undecided ? { undecided: true } : {}), ...(info.detail.unasked ? { unasked: true } : {}) } : {}
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** Whether a target aims by a ref, a point or a shot, whatever else it holds: such a target is not one by its words. */
const pointAim = (target: object): target is PointInput => 'ref' in target || 'point' in target || 'shot' in target
/** A count or a number of milliseconds as a helper says it: a whole number, zero or more. Anything else is not passed on. */
const wholeNumber = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** Roles whose value is what was typed into them: it is given even when empty, or the same as the name. */
const TEXT_ROLES: ReadonlySet<string> = new Set(['textfield', 'textarea', 'combobox', 'searchfield'])
/** The bytes a read's text may take, as the helper counts them: 8192 unasked, 512 to 65536, and any size down to 0 for a read by ref. */
const axByteLimit = (options: Pick<AxTreeOptions, 'maxBytes' | 'ref'>): number =>
  Math.min(65536, Math.max(options.ref ? 0 : 512, Number.isFinite(options.maxBytes) ? Math.floor(options.maxBytes!) : 8192))
/**
 * The most bytes of each text in the `element` of a search's only match, as in the helper. A search asked for a line,
 * so what comes beside it stays small: enough for a dialog's message or a path, and a longer text says what is left.
 */
const AX_ONLY_MATCH_BYTES = 512

/**
 * The helper's element as a caller reads it: its text, and nothing its line in the tree already says. Each text is
 * held to `limit` bytes here too, whatever the helper sent: a released helper sends a label whole, however long. What
 * that leaves out is added to what the helper said it left out. A password field keeps its label only, whatever the
 * helper sent: no value, no selection, and no count of what is left that would tell how long either is.
 */
function axElement(raw: unknown, limit: number): AxElement | undefined {
  if (!isObject(raw) || typeof raw.ref !== 'string' || typeof raw.role !== 'string') return undefined
  const secure = raw.secure === true
  const label = bounded(typeof raw.label === 'string' ? raw.label : '', limit)
  const value = !secure && typeof raw.value === 'string' ? bounded(raw.value, limit) : undefined
  const shown = value !== undefined && (TEXT_ROLES.has(normaliseRole(raw.role)) || (value.text !== '' && value.text !== label.text))
  const selected = !secure && typeof raw.selectedText === 'string' && raw.selectedText ? bounded(raw.selectedText, limit) : undefined
  const labelLeft = (typeof raw.labelLeft === 'number' ? raw.labelLeft : 0) + label.left
  const selectedLeft = selected ? (typeof raw.selectedTextLeft === 'number' ? raw.selectedTextLeft : 0) + selected.left : 0
  // A helper that cut a value without saying how much left only that it did: null.
  const valueLeft = !shown ? undefined : raw.valueTruncated === true ? (typeof raw.valueLeft === 'number' ? raw.valueLeft + value.left : null) : value.left || undefined
  return {
    ref: raw.ref, role: raw.role, label: label.text,
    ...(shown ? { value: value.text } : {}),
    ...(selected ? { selectedText: selected.text } : {}),
    ...(secure ? { secure: true as const } : {}),
    ...(labelLeft > 0 ? { labelLeft } : {}),
    ...(valueLeft !== undefined ? { valueLeft } : {}),
    ...(selectedLeft > 0 ? { selectedTextLeft: selectedLeft } : {}),
  }
}

/**
 * The most bytes of the label of the element an act says it acted on, in what a caller is sent: the limit of a
 * search's only match. The helper names the element whole, however long its label is, and a megabyte of label was a
 * megabyte of answer. An act's answer says what was acted on. It is not where a document is read.
 */
const ACTED_LABEL_BYTES = AX_ONLY_MATCH_BYTES

/**
 * The element an act says it acted on, as a caller is sent it: its label held to ACTED_LABEL_BYTES, cut between
 * characters, with `labelLeft` for the bytes that leaves out, as the element of a read says it (axElement). An
 * element whose label fits is returned as it is, with no new key. This is done where an answer leaves the session
 * and not where the helper's reply is read: core itself uses the whole label, for the audit line's check that a
 * label does not show the text that was typed, and to find a field again by its name. Its role is held too, to
 * the limit of a role in a refusal (heldRole): the app says it, at any length, and it is no label, so nothing
 * counts what a cut left out.
 */
function heldActed<T>(acted: T): T {
  if (!isObject(acted)) return acted
  const role = typeof acted.role === 'string' ? heldRole(acted.role) : undefined
  const label = typeof acted.label === 'string' ? bounded(acted.label, ACTED_LABEL_BYTES) : undefined
  const cut = role !== undefined && role !== acted.role
  if (!cut && !label?.left) return acted
  return { ...acted, ...(cut ? { role } : {}), ...(label?.left ? { label: label.text, labelLeft: label.left } : {}) }
}

/** How a command went: whether it ended well, what it printed, and whether it was stopped for taking too long. */
export interface Ran { ok: boolean; stdout: string; stderr: string; timedOut?: true }
export type Run = (file: string, args: string[]) => Promise<Ran>
/** The system's own path: what launchd gives an app a person starts. */
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
/**
 * How text is written. These are the one thing the launcher's commands and the apps they start are given from the
 * host's variables, and only a value that is what its variable holds: the name of a locale, or the three numbers
 * of the person's text encoding. Anything else in one of them is left out, so no other text of the host's rides
 * along under a locale's name.
 */
const LOCALE = ['LANG', 'LC_ALL', 'LC_COLLATE', 'LC_CTYPE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME']
/**
 * A locale's name: `C` or `POSIX`, or a language with a script and a territory or without, then a codeset and a
 * modifier or neither. Or `UTF-8` alone, which macOS has as a locale of its own for the kind of characters.
 */
const LOCALE_NAME = /^(?:UTF-8|(?:C|POSIX|[a-z]{2,3}(?:_[A-Za-z0-9]{2,8}){0,2})(?:\.[A-Za-z0-9-]{1,16})?(?:@[A-Za-z0-9]{1,16})?)$/
/** The person's text encoding, as the login session gives it to every process: the user id and two numbers. */
const TEXT_ENCODING = /^0x[0-9A-Fa-f]{1,8}(?::(?:0x)?[0-9A-Fa-f]{1,8}){1,2}$/
/**
 * The temporary folder macOS keeps for the person, asked of the system once and never read from the host's
 * `TMPDIR`: a host can have any folder there, one of its own or another account's. Undefined where there is none
 * to ask for or the question got no answer: the commands then run without one, and what they start asks macOS.
 */
let personTemporary: string | undefined | null = null
function temporaryFolder(): string | undefined {
  if (personTemporary !== null) return personTemporary
  personTemporary = undefined
  if (process.platform !== 'darwin') return undefined
  try {
    const said = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 2_000, env: { PATH: SYSTEM_PATH }, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (said.startsWith('/') && !said.includes('\n')) personTemporary = said
  } catch { /* no answer: no folder is named */ }
  return personTemporary
}
/**
 * The environment the launcher's commands run in. A command that is run with no environment named gets the host's
 * whole one, and an app that `open` starts is handed the environment `open` was run with (its manual: "Opened
 * applications inherit environment variables just as if you had launched the application directly through its full
 * path"). So an app that is started for an agent would carry what the host carries: its settings, the variables of
 * whatever started the host, any token or key among them, and variables that change how an app runs, such as
 * `NODE_OPTIONS`. The commands get what a person's own launch gives an app instead: who the person is and where
 * their home is, from the account record and not from the host's variables, the system's own path, and the
 * temporary folder macOS keeps for the person, asked of macOS. From the host's variables come the names of the
 * locales it runs in and nothing else (`LOCALE`).
 *
 * It is what the session's own launcher gives every command (`commandRunner`). A host that hands the session a
 * launcher of its own (`SessionOptions.launcher`) runs its own commands, and gives them this, or its apps start
 * with everything the host carries.
 */
export function launchEnvironment(host: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { PATH: SYSTEM_PATH }
  try {
    const user = userInfo()
    env.HOME = user.homedir
    env.USER = user.username
    env.LOGNAME = user.username
    if (user.shell) env.SHELL = user.shell
  } catch { /* no account record to read: the commands run without these */ }
  const temporary = temporaryFolder()
  if (temporary) env.TMPDIR = temporary
  for (const name of LOCALE) {
    const value = host[name]
    if (value && LOCALE_NAME.test(value)) env[name] = value
  }
  const encoding = host.__CF_USER_TEXT_ENCODING
  if (encoding && TEXT_ENCODING.test(encoding)) env.__CF_USER_TEXT_ENCODING = encoding
  return env
}
/**
 * Runs commands with no shell, so an app name is one argument whatever is in it, and with none of the host's
 * environment (`launchEnvironment`). A command that cannot be started at all is an answer too.
 */
export const commandRunner = (timeoutMs = 15_000): Run => (file, args) => new Promise(resolve => {
  try {
    execFile(file, args, { timeout: timeoutMs, env: launchEnvironment() }, (error, stdout, stderr) => resolve({
      ok: !error, stdout: String(stdout), stderr: String(stderr).trim() || (error?.message ?? ''),
      // Stopped at the time limit: killed, with no exit code of its own. Output past the buffer is killed too, and says why.
      ...(error?.killed && error.code == null ? { timedOut: true as const } : {}),
    }))
  } catch (error) { resolve({ ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) }) }
})
/**
 * Finds an app for `macLauncher`. It always answers in JSON: `{"path","bundle"}` for an app, with an empty `bundle`
 * for one that has no bundle id, `{"path","unreadable"}` for one whose Info.plist is there and could not be read,
 * and `{}` for no app, so that an answer that is missing or is something else is known to be a lookup that failed.
 * It runs in `osascript -l JavaScript` and asks NSWorkspace directly. No Apple event goes to any app, so there is
 * nothing to draw and nothing to consent to, and an unknown name is answered at once. AppleScript's
 * `id of application "<name>"` answered one with a Choose Application panel on the person's screen, and waited.
 *
 * A value that starts with a slash is the path of a bundle. One with a slash elsewhere is a relative path, and is
 * no app: it would be read from whatever folder this process runs in. Anything else is a name, found by
 * `fullPathForApplication:` as `open -a` finds it (any letter case, with or without `.app`), then a bundle id, then
 * a running app by the name or bundle id its windows are listed under: Launch Services does not file every app that
 * runs, and some run under a name their bundle is not filed under. Only an application bundle counts, so a folder
 * or a framework is no app, and the id is the bundle's own, read at its real path.
 */
const FIND_APP = `ObjC.import('AppKit')
function run(argv) {
  const app = argv[0], ws = $.NSWorkspace.sharedWorkspace
  const text = value => value.isNil() ? '' : ObjC.unwrap(value)
  const same = value => text(value).toLowerCase() === app.toLowerCase()
  if (!app.trim() || (app.includes('/') && !app.startsWith('/'))) return '{}'
  let path = app.startsWith('/') ? app : text(ws.fullPathForApplication(app))
  if (!path) { const url = ws.URLForApplicationWithBundleIdentifier(app); if (!url.isNil()) path = text(url.path) }
  if (!path) for (const running of ObjC.unwrap(ws.runningApplications)) {
    if ((same(running.localizedName) || same(running.bundleIdentifier)) && !running.bundleURL.isNil()) { path = text(running.bundleURL.path); break }
  }
  if (!path) return '{}'
  const url = $.NSURL.fileURLWithPath(path).URLByResolvingSymlinksInPath, isApp = Ref()
  if (!url.getResourceValueForKeyError(isApp, $.NSURLIsApplicationKey, null) || !ObjC.unwrap(isApp[0])) return '{}'
  const bundle = $.NSBundle.bundleWithURL(url), id = bundle.isNil() ? '' : text(bundle.bundleIdentifier)
  // No id read is "this app has none" only when the file that holds it was read, or is not there to read.
  if (!id) for (const inside of ['Contents/Info.plist', 'Info.plist']) {
    const file = url.URLByAppendingPathComponent(inside), error = $()
    if (!$.NSData.dataWithContentsOfURLOptionsError(file, 0, error).isNil()) break
    if (error.code !== $.NSFileReadNoSuchFileError) return JSON.stringify({ path: text(url.path), unreadable: text(file.path) })
  }
  return JSON.stringify({ path: text(url.path), bundle: id })
}`
interface FoundApp { bundle: string; path: string }
/** A lookup that could not be made. That is not an app that is not there, and it is never said as one. */
const lookupFailed = (app: string, why: string, retryable: boolean): ScreenRefusal =>
  new ScreenRefusal('unavailable', `could not look up ${app}: ${why}`, { retryable, detail: { reason: 'lookup_failed' } })
/** The app, undefined for none, or the refusal for a lookup that failed and for an app that has no bundle id. */
async function findApp(exec: Run, app: string): Promise<FoundApp | undefined> {
  // After `--` the app is an argument of the script, never an option of osascript.
  const r = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', FIND_APP, '--', app])
  if (r.timedOut) throw lookupFailed(app, 'the lookup did not answer in time', true)
  if (!r.ok) throw lookupFailed(app, r.stderr.split('\n')[0]!.slice(0, 200) || 'the lookup could not be run', false)
  let found: unknown
  try { found = JSON.parse(r.stdout) } catch { /* not an answer: said below */ }
  if (!isObject(found)) throw lookupFailed(app, 'the lookup gave no answer', false)
  if (typeof found.path !== 'string') return undefined
  // The app may well have a bundle id: the file it is written in could not be read. That is not a fact about the app.
  if (typeof found.unreadable === 'string') throw lookupFailed(app, `${found.unreadable} could not be read, so the app's bundle id is not known`, false)
  // Windows, policy and quitting all go by the bundle id, so an app without one cannot be told from the others.
  if (typeof found.bundle !== 'string' || !found.bundle) throw new ScreenRefusal('unavailable', `${found.path} is an app with no bundle id, so it cannot be opened or quit here`, { detail: { reason: 'no_bundle_id' } })
  return { bundle: found.bundle, path: found.path }
}
/**
 * Whether an app runs, for `macLauncher`: `{"running":true}` or `{"running":false}`, from the list of running apps
 * by bundle id. Like the lookup it runs in `osascript -l JavaScript`, sends no Apple event to any app and resolves
 * no app, so a bundle id that nothing is filed under is answered as not running, and an answer that is missing or
 * is something else is known to be a check that failed.
 */
const IS_RUNNING = `ObjC.import('AppKit')
function run(argv) {
  const running = ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]))
  return JSON.stringify({ running: running.length > 0 })
}`
/** Whether the app runs, or the refusal for a check that failed: that is not an app that is not running, and is never said as one. */
async function appRuns(exec: Run, bundle: string): Promise<boolean> {
  const failed = (why: string, retryable: boolean): ScreenRefusal =>
    new ScreenRefusal('unavailable', `could not tell whether ${bundle} is running: ${why}`, { retryable, detail: { reason: 'lookup_failed' } })
  const r = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', IS_RUNNING, '--', bundle])
  if (r.timedOut) throw failed('the check did not answer in time', true)
  if (!r.ok) throw failed(r.stderr.split('\n')[0]!.slice(0, 200) || 'the check could not be run', false)
  let answer: unknown
  try { answer = JSON.parse(r.stdout) } catch { /* not an answer: said below */ }
  if (!isObject(answer) || typeof answer.running !== 'boolean') throw failed('the check gave no answer', false)
  return answer.running
}
/**
 * Whether the screen is locked, for `macLauncher`: `{"locked":true}` or `{"locked":false}`, and `{}` where macOS
 * has no session for this process to read. Like the lookup it runs in `osascript -l JavaScript`, sends no Apple
 * event to any app and draws nothing, so there is nothing to consent to. It takes no argument. It asks what the
 * helper asks when it starts: the session macOS keeps for the person at the screen, for the flag that is set while
 * the screen is locked and for whether this session is the one at the screen, which it is not while another person
 * is switched in. It asks whether the main display is asleep as well, which the helper hears of as it happens.
 *
 * That session is a dictionary, and it holds more than the two: the person's user id and short name are among the
 * keys its header lists. All of it stays in that process. The script reads the two by their names, and one line
 * with the one word leaves. A session that does not say whether it is the one at the screen is no session to read:
 * a screen that cannot be seen is not taken to be unlocked.
 */
const SCREEN_LOCKED = `ObjC.import('CoreGraphics')
function run() {
  const found = $.CGSessionCopyCurrentDictionary(), session = found ? ObjC.castRefToObject(found) : undefined
  if (!session || session.isNil()) return '{}'
  const says = key => { const value = session.objectForKey(key); return value.isNil() ? undefined : !!ObjC.unwrap(value) }
  const atScreen = says('kCGSSessionOnConsoleKey')
  if (atScreen === undefined) return '{}'
  return JSON.stringify({ locked: !atScreen || says('CGSSessionScreenIsLocked') === true || !!$.CGDisplayIsAsleep($.CGMainDisplayID()) })
}`
/** A check of the screen that could not be made. That is not a screen that is unlocked, and it is never said as one. */
const lockUnknown = (why: string, retryable: boolean): ScreenRefusal =>
  new ScreenRefusal('unavailable', `could not tell whether the screen is locked: ${why}`, { retryable, detail: { reason: 'lock_unknown' } })
/**
 * Whether the screen is locked, or the refusal for a check that failed. The one line the check wrote is compared
 * with the three it can be, and nothing else it wrote is read or passed on, on either stream: any other output is
 * a check that gave no answer.
 */
async function screenIsLocked(exec: Run): Promise<boolean> {
  const r = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCREEN_LOCKED])
  if (r.timedOut) throw lockUnknown('the check did not answer in time', true)
  if (!r.ok) throw lockUnknown('the check could not be run', false)
  const said = r.stdout.trim()
  if (said === '{"locked":true}') return true
  if (said === '{"locked":false}') return false
  throw lockUnknown(said === '{}' ? 'macOS has no session at the screen for this process to read' : 'the check gave no answer', false)
}
/**
 * Where the apps a person opens by name are installed, each read with the folders inside it (Utilities): what
 * `installed` lists, for the names a refusal suggests. CoreServices holds over a hundred agents nobody opens by
 * name, so only its own Applications folder and the Finder are taken from it. Launch Services itself finds an app
 * wherever it is.
 */
const APP_FOLDERS = ['/Applications', '/System/Applications', join(homedir(), 'Applications')]
const CORE_SERVICES = '/System/Library/CoreServices'

/**
 * Launch Services on this Mac, over a way to run a command (a test hands in its own, to see a lookup fail). Looking
 * an app up does not start it, and nothing here puts a window up or waits for a person.
 */
export function createMacLauncher(exec: Run = commandRunner()): AppLauncher {
  /** What the last lookup found, for the launch that follows it. */
  let lastFound: { app: string; found: FoundApp } | undefined
  return {
    async bundleOf(app) {
      lastFound = undefined
      const found = await findApp(exec, app)
      lastFound = found && { app, found }
      return found?.bundle
    },
    async launch(app, options) {
      // By the path of the bundle the lookup found: the copy policy decided on is the copy that starts, a bundle id
      // starts as a name does, and `open` is never left to find an app by itself.
      const found = lastFound?.app === app ? lastFound.found : await findApp(exec, app)
      lastFound = undefined
      if (!found) throw new ScreenRefusal('unavailable', `could not open ${app}: there is no such app on this Mac`, { detail: { reason: 'no_such_app' } })
      const r = await exec('/usr/bin/open', [...(options.activate ? [] : ['-g']), '-a', found.path])
      if (!r.ok) throw new ScreenRefusal('unavailable', `could not open ${app}: ${r.stderr}`, { detail: { reason: 'launch_failed' } })
    },
    async quit(bundle) {
      // Not waiting for the app's answer: one that stops to ask about unsaved changes would hold this until it timed out.
      // After `--` the bundle id is the script's one argument, never an option of osascript, as for the lookups.
      const r = await exec('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'ignoring application responses', '-e', 'tell application id (item 1 of argv) to quit', '-e', 'end ignoring', '-e', 'end run', '--', bundle])
      if (!r.ok) throw new ScreenRefusal('unavailable', `could not quit ${bundle}: ${r.stderr}`, { detail: { reason: 'quit_failed' } })
    },
    isRunning: bundle => appRuns(exec, bundle),
    locked: () => screenIsLocked(exec),
    async installed() {
      const names = new Set<string>()
      const list = async (folder: string, inside: boolean): Promise<void> => {
        for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
          if (/\.app$/i.test(entry.name)) names.add(entry.name.slice(0, -4))
          else if (inside && entry.isDirectory()) await list(join(folder, entry.name), false)
        }
      }
      await Promise.all([...APP_FOLDERS.map(folder => list(folder, true)), list(join(CORE_SERVICES, 'Applications'), false)])
      if (await stat(join(CORE_SERVICES, 'Finder.app')).then(found => found.isDirectory(), () => false)) names.add('Finder')
      return [...names].sort((a, b) => a.localeCompare(b))
    },
  }
}
export const macLauncher: AppLauncher = createMacLauncher()
/** One call a host runs through `DesktopSession.during`: the leases it has taken or used so far, what cancels it, and the call it is part of. */
interface Call { leases: Set<Lease>; cancelled?: AbortSignal; within?: Call }
/** The call the running code is part of, if its host said so. */
const calls = new AsyncLocalStorage<Call>()
/**
 * What a call is told once its client has cancelled it. No other call is. It says of itself that it can be made
 * again, but not once input of the call it is part of went out (capabilities/sent.ts): the same call would send that
 * input a second time. That is asked where the cancel is seen, so it holds on every way out: a refusal of the helper
 * that counts nothing (a paste, a value that was written, a click), and a wait for a check that the cancel cut short.
 */
const cancelledCall = (): ScreenRefusal => new ScreenRefusal('stopped', 'The client cancelled this call. It sends no more input', { retryable: !sentSoFar(), detail: { reason: 'cancelled' } })
/**
 * Whether a refusal's detail counts or marks input of its call that went out before the call ended, by the marks
 * `leftNothing` reads: characters, key combinations, the click or press that put the keyboard in a field, part of a
 * pointer gesture, or a way of clicking that was delivered. A call that says so is not one to make again whole.
 */
const wentOut = (detail: Record<string, unknown> | undefined): boolean => !!detail && (
  [detail.typedChars, detail.combosSent].some(count => typeof count === 'number' && count > 0) ||
  detail.partialDelivery === true || detail.focusClick === true || detail.focusPress === true ||
  (Array.isArray(detail.tried) && detail.tried.some(way => way?.delivered === true)))
/**
 * Whether a stop refuses what a class stands for: whatever changes something, and the clipboard, which is the
 * person's to read as well. Reads of windows go on for a caller that is stopped.
 */
const stopRefuses = (actionClass: ActionClass): boolean => isActClass(actionClass) || actionClass === 'clipboard'
/** What a caller is told while the person has everything stopped, in the helper's own words. */
const allStopped = (): ScreenRefusal => new ScreenRefusal('stopped', 'Screen control is stopped. The user can re-arm it', { retryable: false, detail: { reason: 'all_stopped' } })
/**
 * A stop that ended a lease and is over since, because the person armed the helper again. What it ended stays ended:
 * input under that lease is told which stop it was, not that everything is stopped now.
 */
const stopIsOver = (caller: Caller, onAgent: boolean): ScreenRefusal => new ScreenRefusal('stopped',
  `${onAgent ? `The user stopped ${caller.name}` : 'The user stopped screen control'}, which ended the lease this ran under. Screen control has been re-armed since: look at what was sent, then take the lease again`,
  { retryable: false, detail: { reason: onAgent ? 'agent_stopped' : 'all_stopped' } })
/**
 * A stop that reached a batch and is over since, because the person armed the helper again. What it held stays held:
 * a step of that batch that would change something is told which stop it was, not that everything is stopped now.
 */
const stopHoldsBatch = (caller: Caller, onAgent: boolean): ScreenRefusal => new ScreenRefusal('stopped',
  `${onAgent ? `The user stopped ${caller.name}` : 'The user stopped screen control'}, and that stop holds the rest of this batch: nothing more of it is sent. Screen control has been re-armed since: look at what was sent, then start again`,
  { retryable: false, detail: { reason: onAgent ? 'agent_stopped' : 'all_stopped' } })
/**
 * What a caller is told while the screen is locked about a change that does not pass through the helper: the
 * helper's own words, and the flag its refusal of an act has. Nothing was sent, and the same call works once a
 * person has unlocked the screen.
 */
const screenLocked = (): ScreenRefusal => new ScreenRefusal('locked', blockerMessage('locked'), { retryable: true, detail: { reason: 'locked' } })
/**
 * A wait. It ends at once, as `stopped`, when the call it is part of is cancelled. The cancel is heard in the code
 * that aborts the signal, a client's notice, which is no part of this call. So what ends the wait is tied to the
 * call that waits: the refusal is made as that call's, and says what that call sent.
 */
const sleep = (ms: number): Promise<void> => new Promise((resolve, reject) => {
  const cancelled = calls.getStore()?.cancelled
  if (cancelled?.aborted) return reject(cancelledCall())
  const end = AsyncLocalStorage.bind(() => { clearTimeout(timer); reject(cancelledCall()) })
  const timer = setTimeout(() => { cancelled?.removeEventListener('abort', end); resolve() }, ms)
  cancelled?.addEventListener('abort', end, { once: true })
})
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
/** An op the helper on the other end does not have: an older helper, which is asked the way it does understand. */
const isUnknownOp = (error: unknown): boolean => error instanceof ScreenRefusal && error.code === 'bad_request' && /unknown op/i.test(error.message)
const isForegroundStep = (step: RouteStep): boolean => step === 'foreground' || step === 'vla+foreground'
/**
 * A name as a person reads it: case and accents apart, like the helper's own app filter, and every kind of space, or
 * a run of them, as one plain space. A title has the no-break space its app put there ("9:41\u202fAM"), which nobody
 * types into a filter.
 */
const fold = (v: string): string => v.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/gu, ' ').toLowerCase()
/** The words a listing's titles are kept to, if any. Text only: anything else would be dropped, and every window listed. */
function titleFilter(options: { titleContains?: unknown }): string | undefined {
  const words = options.titleContains
  if (words === undefined) return undefined
  if (typeof words !== 'string') throw new ScreenRefusal('bad_request', 'titleContains is text: part of a window title')
  return words.trim() || undefined
}
/** Whether a window's title holds the words. Undefined when the window has no title to read. */
const titleHas = (title: string | undefined, words: string): boolean | undefined => title === undefined ? undefined : fold(title).includes(fold(words.trim()))
/**
 * How long a wait rests before it looks again: 150 ms, or as long as the last look took (a second at most), so a
 * slow read or listing never keeps the helper busy more than half the time.
 */
const restAfter = (tookMs: number): number => Math.min(1_000, Math.max(150, tookMs))
/**
 * How long a gone wait that has found no match yet goes on looking before it answers that it never saw one. What it
 * waits for may not have shown yet: a "Saving" line comes a moment after the press that starts the work. The wait's
 * own budget ends it sooner.
 */
export const NEVER_SEEN_MS = 1_000
/** What a gone wait asks for while the element is still there: room for a line or two of it, not a page of matches on every look. */
const GONE_READ_BYTES = 1024
/**
 * The rest between two looks of a wait. It ends early when the wait's caller cancels it, and it rests on `sleep`, so
 * whatever ends a sleep ends the wait as well.
 */
const pause = async (ms: number, signal?: AbortSignal): Promise<void> => {
  if (!signal) return sleep(ms)
  if (signal.aborted) return
  let wake = (): void => {}
  const cancelled = new Promise<void>(resolve => { wake = resolve })
  signal.addEventListener('abort', wake, { once: true })
  try { await Promise.race([sleep(ms), cancelled]) } finally { signal.removeEventListener('abort', wake) }
}
/** What a wait answers once its caller has cancelled it: nothing more is read, and nothing is known. */
const cancelledWait = (detail: Record<string, unknown>): ScreenRefusal =>
  new ScreenRefusal('stopped', 'The wait was cancelled before it had an answer.', { retryable: true, detail: { reason: 'cancelled', ...detail } })
/** The element lines a filtered read ends with: its matches, after any open surfaces, which a read lists first. */
function matchLines(text: string, refs: number): string[] {
  const lines = text.split('\n').filter(line => line.trim())
  const elements = lines.filter(line => /^\s*\S+ \S+ "/.test(line))
  return (elements.length ? elements : lines).slice(-Math.max(1, refs)).map(line => line.trim())
}
/** The first whole lines, 400 characters at most: enough in a refusal's detail to see what stayed without reading again. */
function firstLines(lines: readonly string[], max = 400): string {
  let out = ''
  for (const line of lines) {
    if (out && out.length + line.length + 1 > max) break
    out += (out ? '\n' : '') + line.slice(0, max)
  }
  return out
}
/** Whether a line carries bounds at most one point high or wide: a widget collapsed out of sight but left in the tree. */
function collapsed(line: string): boolean {
  const size = / @-?\d+,-?\d+ (\d+)×(\d+)(?: \(\d+ elements, \d+ actionable\))?(?: in .+)?$/.exec(line)
  return size !== null && (Number(size[1]) <= 1 || Number(size[2]) <= 1)
}

/** What an act did to get the keyboard onto its field, for the audit: a click that went, and keys sent unconfirmed. */
function focusAudit(from: { focusClick?: unknown; focusConfirmed?: unknown } | undefined): { focusClick?: true; focusConfirmed?: false } {
  return { ...(from?.focusClick === true ? { focusClick: true as const } : {}), ...(from?.focusConfirmed === false ? { focusConfirmed: false as const } : {}) }
}

/** Whether an act's answer names the option that had the keyboard when its confirm's Return went: in its own field, or in the helper's reply. */
const namesConfirmOption = (result: SessionActResult): boolean => result.confirmOption !== undefined || result.raw.confirm_option !== undefined

/** That option taken out of an answer, from both places. That the keyboard was on an option stays (`optionAtConfirm`). */
function forgetConfirmOption(result: SessionActResult): void {
  delete result.confirmOption
  if (result.raw.confirm_option !== undefined) { const { confirm_option: _, ...raw } = result.raw; result.raw = raw }
}

/** A refusal with the picture taken after the act it refused in its detail (`afterShot`). Any other error, or no picture, is as it came. */
function pictured(error: unknown, after: AfterShot | undefined): unknown {
  if (!after || !(error instanceof ScreenRefusal)) return error
  return new ScreenRefusal(error.code, error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), detail: { ...error.detail, afterShot: after } })
}

/** A refusal with what changed after the act it refused in its detail (`changed`), saying `sent` as the one it was made from. */
function withChanged(error: ScreenRefusal, changed: Changed): ScreenRefusal {
  return new ScreenRefusal(error.code, error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), ...(error.sent !== undefined ? { sent: error.sent } : {}), detail: { ...error.detail, changed } })
}

function noteVlaHandback(results: VlaRunResult[], handback: HandbackFields | undefined, detail?: Record<string, unknown>): void {
  // Either boolean from lease_clear confirms a take, even if the pointer reply was lost.
  // A held lease or no take leaves the surface's explicit null or earlier evidence intact.
  if (handback === undefined) return
  const focus = { tookFocus: true, ...handback }
  if (detail) Object.assign(detail, focus)
  const taken = results.filter(result => result.tookFocus)
  if (!taken.length && results.length) taken.push(results.at(-1)!)
  for (const result of taken) Object.assign(result, focus)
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
 * The DevTools methods that ask the browser to bring a page forward. A call of one is the act's own word that the
 * browser in front is its doing: the watch on the front hands it back whatever the person did just before.
 */
const TO_FRONT = new Set(['Page.bringToFront', 'Target.activateTarget'])

/**
 * The DevTools methods that only read. A call of one moves nothing in its page and changes nothing of what the page
 * shows, whatever its parameters, so the pictures of the page's window are as good after it as they were before.
 *
 * Every other method that a caller sends by its name makes those pictures stale (DesktopSession.cdp), as a scroll
 * does. Nothing in a method's name or its parameters says that it left the page where it was: a wheel event and a
 * scroll gesture move it, a navigation and a reload replace it, an emulated device lays it out anew, and
 * `Runtime.evaluate` runs any script, so it marks whatever the script is. A list of the methods that scroll would
 * miss the script that scrolls, which is why the list is of the ones that cannot.
 *
 * This is the one place it is written, and it is short on purpose. A method that is missing here costs its caller
 * one look. One that is here by mistake costs a click in the wrong place. `Page.captureScreenshot` is left out for
 * that reason: with `captureBeyondViewport` the page is laid out anew for the picture.
 */
const PAGE_READS: ReadonlySet<string> = new Set([
  'Page.getLayoutMetrics', 'Page.getNavigationHistory', 'Page.getFrameTree',
  'DOM.getDocument', 'DOM.describeNode', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.getOuterHTML', 'DOM.getAttributes',
  'DOM.getBoxModel', 'DOM.getContentQuads', 'DOM.getNodeForLocation',
  'DOMSnapshot.captureSnapshot', 'Accessibility.getFullAXTree', 'Accessibility.getPartialAXTree', 'Accessibility.queryAXTree',
  'Network.getCookies', 'Performance.getMetrics',
  'Target.getTargetInfo', 'Target.getTargets', 'Browser.getVersion', 'Browser.getWindowForTarget', 'Browser.getWindowBounds',
])

/**
 * The refusal of a page with what the focus watch saw while the browser was asked: it came in front of the
 * person's app, and `focusRestored` says whether that app has the front again. Nothing is added when the watch saw
 * nothing.
 */
function withFront(error: unknown, restored: boolean | undefined): unknown {
  if (!(error instanceof ScreenRefusal) || restored === undefined) return error
  return new ScreenRefusal(error.code, error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), detail: { ...error.detail, tookFocus: true, focusRestored: restored } })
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

/**
 * Each client (an MCP server, a CLI process) has a lease table of its own, so only the helper sees two of them
 * after one window, or after the foreground. Its refusal of a window or of the foreground that another client holds
 * is the `busy` that one held in this process gets: retryable, with the holder and the time its lease has left
 * unless it is renewed. An older helper names no holder for the foreground, and its `not_leased` is passed on.
 *
 * The sentence is the helper's, and as a `busy` it is one the audit trail keeps (act-audit.ts, OWN_WORDS). It gives
 * the window's number or the word foreground, the other caller's name and the seconds left, and nothing a window
 * shows.
 */
function heldByAnotherClient(error: unknown): ScreenRefusal | undefined {
  if (!(error instanceof ScreenRefusal) || error.code !== 'not_leased' || typeof error.detail?.holderId !== 'string') return undefined
  const { holder, holderId, expiresInMs } = error.detail
  // `reason` tells the router that no other route gets around this: the window, or the foreground, is not ours to drive.
  return new ScreenRefusal('busy', error.message, { retryable: true, detail: { reason: 'other_client', holder: holder ?? holderId, holderId, ...(typeof expiresInMs === 'number' ? { expiresInMs } : {}) } })
}

/**
 * The helper's reasons for an act it refused with nothing sent and may take the next time (docs/architecture.md,
 * "Read a refusal", kind 1). `key_window` is one where it comes from the foreground: a panel whose sibling kept the
 * keyboard. Behind, it comes with `needs_foreground`, which is not read here at all.
 */
const MAY_BE_SENT_AGAIN: ReadonlySet<unknown> = new Set([undefined, 'settable_unknown', 'state_unknown', 'focus_unknown', 'front_unknown', 'menu_unknown', 'key_window', 'page_asked'])
/** Its reasons for one it refused with nothing sent and would refuse again (kind 3). `selection_unconfirmed` is of that kind and is not here: a Select All may have gone before it. Nor is `blocked`, which comes with `needs_foreground`. */
const REFUSED_AGAIN: ReadonlySet<unknown> = new Set(['disabled', 'not_settable', 'unsupported_action', 'secure_field', 'covered', 'focus_refused', 'page_hidden', 'page_unknown'])
/**
 * Whether a refusal of the helper says that nothing of the call was sent to the window, as docs/architecture.md
 * reads one ("Read a refusal"): a reason of kind 3, or `retryable: true` with no reason or one of kind 1, and in
 * both cases no count or mark of input that went out. A way of clicking that `tried` lists as delivered is such a
 * mark: a click that is `covered` for the pointer may have pressed its control first. `retryable: true` alone does
 * not say it: a helper up to 0.2.2 says it after a value write the control ignored and after a Select All, and
 * `needs_foreground` comes to a `set_value` whose value is written by then. Only the helper's flag is read this
 * way: a page says `retryable: true` for a call it may ask again after input of the same act went out. Whatever
 * this does not know to have sent nothing is read as input that may have gone out, and a refusal that says so
 * itself (`sent: true`) is never read as nothing.
 */
function leftNothing(error: unknown): boolean {
  if (!(error instanceof ScreenRefusal)) return false
  // A refusal that says input went is taken at its word, whatever its flag and its reason say beside it: a value
  // written before the window was asked forward for its Return comes with `retryable: true` and no reason.
  if (error.sent === true) return false
  // The one refusal of the host's own that is read here: the act was not sent, because the helper that is running
  // would have pasted its text and the caller's policy keeps the clipboard out (HelperClient.act).
  if (error.detail?.helper !== true) return error.detail?.reason === 'needs_clipboard'
  if (error.code === 'needs_foreground') return false
  const { reason, typedChars, combosSent, partialDelivery, focusClick, focusPress, tried } = error.detail
  if (typedChars || combosSent || partialDelivery === true || focusClick === true || focusPress === true) return false
  if (Array.isArray(tried) && tried.some(way => way?.delivered === true)) return false
  return REFUSED_AGAIN.has(reason) || (error.retryable === true && MAY_BE_SENT_AGAIN.has(reason))
}

/**
 * What a call is told when its own caller gave back the lease it was using: with a release that named the window or
 * the foreground, or with one that named nothing and gave back everything. Nothing more of the call is sent. It says
 * of itself that it can be made again, which takes the lease again, and not once input of it went out
 * (`notAgainOnceSent`).
 */
const givenBackUnderCall = (key: LeaseKey): ScreenRefusal => new ScreenRefusal('not_held',
  `This caller gave back ${leaseLabel(key)} while this call was using it, which ended the call there. Look at what it left before sending more`,
  { retryable: true, detail: { reason: 'released' } })
/** The reasons of a refusal that this session makes when the lease a call was using was given back by its caller, or ended in another way. */
const LEASE_GONE: ReadonlySet<unknown> = new Set(['released', 'lease_ended'])
/**
 * A call that ended because its lease was given back or is gone says of itself that it can be made again. Not once
 * input of it went out, or may have: the same call would send that input a second time. Whether any did is known
 * last by the session the call ran in (`ScreenRefusal.sent`), which is why this is asked there, of the refusal that
 * `act` ends with.
 */
function notAgainOnceSent(refusal: ScreenRefusal): ScreenRefusal {
  if (refusal.sent !== true || refusal.retryable !== true || !LEASE_GONE.has(refusal.detail?.reason)) return refusal
  return new ScreenRefusal(refusal.code, refusal.message, { retryable: false, sent: true, ...(refusal.detail ? { detail: refusal.detail } : {}) })
}
/**
 * How long the helper has to take a caller's cursor down once the caller gave everything back: for its list of
 * windows, and again for the cursor. The leases are given back by then, and the release waits for no more than this.
 */
const CURSOR_DOWN_MS = 2_000
/**
 * What a release says of the front when the helper was told that the foreground lease ended and its answer was
 * late, refused or lost. A lease that took nothing is answered with no word of the front, so this is not that.
 */
const FRONT_NOT_SAID = 'the helper did not say what became of the front when the foreground was given back, so it is not known whether the app that was in front before is in front again'

/**
 * Whether a refusal says of itself that input went out, or may have: a count of what did, a click or a press that
 * went for the keyboard, a way of clicking that was delivered, part of a drag, or `delivery_unknown`. No answer says
 * `sent: false` beside one of these.
 */
function namesInput(refusal: ScreenRefusal): boolean {
  const d = refusal.detail
  if (!d) return false
  return d.reason === 'delivery_unknown' || d.partialDelivery === true || d.focusClick === true || d.focusPress === true
    || [d.typedChars, d.combosSent, d.pressesSent].some(n => typeof n === 'number' && n > 0)
    || (Array.isArray(d.tried) && d.tried.some(way => way?.delivered === true))
}

/**
 * What is asked for, in two texts. `shown` is what a person who approves is told. `kept` is what the decision's
 * line on the audit trail holds (PolicyRequest.auditDescription), and it names nothing a window shows beyond what
 * the rules for a label let through: not a title, not a pointer model's instruction, a DevTools method cut as a
 * ref is, and a menu's items as a label is kept (act-audit.ts).
 */
interface Described { shown: string; kept: string }
/** Where an act goes, as the audit trail keeps it: the app's name, or the window's number. Never a title, which is what the window shows. */
const keptWhere = (info: WindowInfo, window: number = info.window): string => info.app || `window ${window}`

type LeaveForeground = () => Promise<boolean | undefined>
/** A foreground hand-back as a reply reports it: the helper's answer, and its reason beside a false when it gave one. */
export interface HandbackFields { focusRestored: boolean; focusNote?: string }
/** One batch of a caller: the foreground lease it took, and the pictures taken while it runs. */
interface ForegroundHold { depth: number; looks: Set<string>; owned?: Lease; /** Windows the caller closed itself while holding. */ closed?: Set<number> }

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
  /** The pictures of pages with no window of their own: whose they are, and how long they stay. */
  private readonly pagePictures = new PagePictures(() => this.now())
  /** Callers the person stopped (Stop on an agent's pill). They get no input until the helper is re-armed. */
  private stoppedCallers = new Set<string>()
  /** What a watch on the front heard after its act had replied, by caller, until that caller's next reply tells it. */
  private lateFront = new Map<string, LateFocus>()
  /** The calls running through `during`. */
  private running = new Set<Call>()
  /** Why each lease that has ended did, and when. */
  private endings = new WeakMap<Lease, { reason: EndReason; at: number }>()
  /** The leases that the person's stop on their one agent ended, as against a stop of everything. */
  private agentStops = new WeakSet<Lease>()
  /** How many stops the helper has told of: of everything, and of each agent by its id. A batch counts from where it began (`stopWatch`). */
  private stopsHeard = { all: 0, agent: new Map<string, number>() }
  /** What the helper said became of focus when it was told to forget a lease. */
  private handbacks = new WeakMap<Lease, Promise<boolean | undefined>>()
  /** The foreground leases whose end the helper was told of and did not answer: what became of the front is not known. */
  private unanswered = new WeakSet<Lease>()
  /** The leases that their own caller gave back (`release`, and `end` as `released`), as against one that a call of this session returned unused or was done with. */
  private givenBack = new WeakSet<Lease>()
  /** The foreground lease each `enterForeground` gave, by the function it returned. */
  private entered = new WeakMap<LeaveForeground, Lease>()
  private windowCache = new Map<number, { info: WindowInfo; at: number }>()
  /** Why the helper left the front as it is when a caller's last foreground lease ended, by caller id. */
  private handbackNotes = new Map<string, string>()
  private lastUserInput?: number
  /**
   * When the owner last used a window, as far as the helper said: a click, a scroll, a key, or the pointer over it
   * while an agent holds the foreground. A picture from before then is stale. The helper reports this only for a
   * window some agent holds, and only while this session is connected.
   */
  private usedAt = new Map<number, number>()
  private watchingSince?: number
  private unsubscribe?: () => void
  /** What this session gave the helper client to ask before an act that types: see `lastTheKeys`. */
  private keepLease?: (lease: string, keysMs: number, foreground: boolean) => Promise<void>
  private sensitive: Set<string>
  private localDecisionBundles: Set<string>
  /** Last full-window frameHash seen per `${callerId}:${window}` for change-gated looks and decisions. */
  private lastFrameHash = new Map<string, string>()
  /** Cached Vision OCR lines keyed by `${callerId}:${window}` and invalidated whenever `frameHash` or `generation` changes. */
  private ocrCache = new Map<string, { frameHash: string; generation?: number; lines: TextRow[] }>()
  /** Monotonic fence bumped per window (and globally via `globalDecisionFence`) on stop, window change, or scroll. */
  private decisionFences = new Map<number, number>()
  private globalDecisionFence = 0
  /**
   * The last outline each caller was given of a window, by caller id and window: what `changed` compares with. At
   * most `OUTLINES_PER_CALLER` a caller and `OUTLINE_CALLERS` callers, the one given longest ago going first. One
   * goes when its window is found closed, when the caller's lease on the window ends (unless a call that sent
   * nothing gives it back), and when the caller ends. It is in memory only.
   */
  private outlines = new Map<string, Map<number, KeptOutline>>()
  /**
   * Last authorized AX ref identities shown to each caller per window, keyed by `${callerId}\n${window}`.
   * Used strictly for safe stale-ref auto-re-resolve when the first action was definitely unsent.
   */
  private seenRefs = new Map<string, Map<string, { role: string; label: string; titleBar?: boolean; secure?: boolean }>>()
  private unsubscribeOutlines: (() => void)[]
  /** Callers inside `withForegroundHold`: how deep, the pictures taken meanwhile, and whether the hold took the foreground lease and so gives it back. */
  private foregroundHolds = new Map<string, ForegroundHold>()
  /** Caller and window pairs that were told a bare point may be a pixel of a picture. Said once each. */
  private hintedFor = new Set<string>()
  /** Dialogs that a caller's leaving left open, or passed over, with the callers it was so for: looked at once for each (leaveDialogs). */
  private leftOpen = new WeakMap<PageDialog, Set<string>>()
  /** Dialogs that opened on a page under an act of this session that sent input, to the page or to its window. */
  private raisedByAct = new WeakSet<PageDialog>()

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

  private now(): number { return this.options.now?.() ?? Date.now() }
  /**
   * For how long something took, in milliseconds: a clock that only moves forward, so one that is set while a call
   * runs changes nothing. Where the session was given a clock (`options.now`), that one is read, so a test can step it.
   */
  private elapsedClock(): number { return this.options.now ? this.options.now() : performance.now() }
  private get idleMs(): number { return this.options.userIdleMs ?? 3_000 }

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
  private async readablePage(window: number, page: CdpBackend): Promise<WindowInfo | undefined> {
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
  private async exitRefusal(caller: Caller, info: WindowInfo, actionClass: ActionClass): Promise<string | undefined> {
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

  private record(event: string, caller: Caller, fields: { actionClass?: ActionClass; bundle?: string; effect?: string; reason?: string; detail?: Record<string, unknown> }): void {
    if (!this.audit) return
    try {
      // The trail names the class an act was decided under: sensitive for an app on the list, whichever class its caller names.
      const actionClass = fields.actionClass && this.actionClassFor(fields.actionClass, fields.bundle)
      const done = this.audit.record({ at: this.now(), event, caller: auditCaller(caller), ...fields, ...(actionClass ? { actionClass } : {}) })
      if (done instanceof Promise) done.catch(() => {})
    } catch { /* the audit trail never breaks a call */ }
  }

  /**
   * Policy says yes, or this throws the refusal. `approvedEarlier` is one intent's memory of what a person said yes to, so each class is asked about once.
   * `beforeAsking` runs when policy says to ask, before anybody is: what it throws is the refusal, and nobody is asked.
   */
  private async authorize(caller: Caller, actionClass: ActionClass, info?: WindowInfo, described?: string | Described, facts?: TargetFacts, approvedEarlier?: Set<ActionClass>, beforeAsking?: () => unknown): Promise<void> {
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
    // An act refused on one of the system's own prompts names it: the prompt is why the act was sensitive, and it is a person's to answer.
    // Opening or quitting such an app names no window (window 0), so there is no prompt to point at.
    const blocker = actionClass === 'act.sensitive' && info?.window ? blockerFromWindow(info, this.registry.surface) : undefined
    throw blocker ? new ScreenRefusal(refusal.code, refusal.message, { ...(refusal.retryable !== undefined ? { retryable: refusal.retryable } : {}), detail: { ...refusal.detail, blocker } }) : refusal
  }

  /** Whether the helper asks the person for the foreground itself, so that policy lets a foreground act through to it. */
  private handsOverForeground(actionClass: ActionClass): boolean {
    return actionClass === 'act.foreground' && Boolean(this.registry.helper) && this.options.promptForeground !== false && !this.options.userActive
  }

  /**
   * What policy is asked about a call of this class on this window: the window's own facts (its app, a page held to
   * another app's rule, one of the system's own windows) and what the session knows of the person. `authorize` asks
   * this and a preview asks it too (`previewPolicy`), so the two cannot come apart.
   */
  private policyRequest(caller: Caller, actionClass: ActionClass, info?: WindowInfo): PolicyRequest {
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

  /** The class an act on this app is decided under, for a preview as for the act: `act.sensitive` on a sensitive app, whatever was asked. */
  actionClassFor(actionClass: ActionClass, bundle?: string): ActionClass {
    return isActClass(actionClass) && bundle !== undefined && this.sensitive.has(bundle.toLowerCase()) ? 'act.sensitive' : actionClass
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

  private actClass(info: WindowInfo, foreground: boolean, sensitive = false): ActionClass {
    return sensitive ? 'act.sensitive' : this.actionClassFor(foreground ? 'act.foreground' : 'act.background', info.bundle)
  }

  /**
   * Whether the helper may paste for this caller's acts. On its own the helper pastes some text of a `type` or a
   * `set_value`: it stages the text on the general pasteboard, which is the person's. That is the `clipboard` class
   * as much as a clipboard call is, so the caller's effect for the class decides it, as it decides such a call.
   * Anything but `allow` keeps the pasteboard out: the act says `paste: false` and the helper types. Nobody is
   * asked under `prompt`: a paste inside an act is not worth a prompt per typed word, and the text goes by keys.
   */
  private pasteRule(caller: Caller): { paste?: false } {
    return this.policy.evaluate({ caller, actionClass: 'clipboard' }).effect === 'allow' ? {} : { paste: false }
  }

  /** The hard rule that denies this act whatever a person says and however idle they are, if there is one. Nothing is looked up for it and nobody is asked. */
  private deniedOutright(caller: Caller, info: WindowInfo, foreground: boolean, sensitive = false): ReturnType<PolicyEngine['evaluate']> | undefined {
    const classes = new Set<ActionClass>([foreground ? 'act.foreground' : 'act.background', this.actClass(info, foreground, sensitive)])
    for (const actionClass of classes) {
      const decision = this.policy.evaluate({ caller, actionClass, bundle: info.bundle, ...unidentified(info), systemChrome: info.systemChrome, userActive: false })
      if (decision.effect === 'deny') return decision
    }
    return undefined
  }

  /** Reject hard rules before any AX lookup. Prompts wait for the actual resolved target. */
  private preflight(caller: Caller, info: WindowInfo, foreground: boolean, sensitive = false) {
    const denied = this.deniedOutright(caller, info, foreground, sensitive)
    if (denied) throw refusalFor(denied)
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

  /**
   * Pages with no native window, each under the bundle id whose rules govern it: the browser that serves it, or
   * what policy holds an unknown browser to, which the page's `detail` then says. A page policy hides is listed unread.
   */
  private pageWindows(): Promise<WindowInfo[]> {
    return this.registry.virtualWindows(browser => ({ bundle: this.policy.pageBundle(browser), unread: this.unread(browser) }))
  }

  /**
   * Whether nothing may be asked of a page: policy hides it, or its browser lookup has not told, so that an app
   * that is hidden may be the one that serves it.
   */
  private unread(browser: BrowserIdentity): boolean {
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
  private async unhidden(caller: Caller | undefined, window?: number, info?: WindowInfo): Promise<number | undefined> {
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

  private async listWindows(options?: { app?: string; ownerBundle?: string; onScreenOnly?: boolean; agent?: Caller }, whole = false): Promise<WindowInfo[]> {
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

  private async windowInfo(window: number): Promise<WindowInfo> {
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

  private async browserTold(window: number): Promise<boolean> {
    const page = this.registry.cdpFor(window)
    return page !== undefined && (await page.browserNow()).undecided !== true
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
    const info = helper.windowTold(reply.window)
    this.windowCache.set(info.window, { info, at: this.now() })
    return info
  }

  /**
   * The windows an app shows: its own that are not minimized, and the Open and Save panels macOS runs for it in
   * another process. Those are listed under the panel service's bundle id and name; the helper says whose each one
   * is (`panelFor`). A listing without it falls back to the window's app name.
   *
   * An app asked for by its bundle id gave no name to tell a panel by, so the app each panel is shown for is looked
   * up instead. `hosts` keeps those answers for the length of one `open` or `quit`, which reads the list many times.
   */
  private async appWindows(bundle: string, app: string, launcher: AppLauncher, hosts: Map<string, boolean>, sent = false): Promise<WindowInfo[]> {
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
  private appNamed(value: unknown, verb: 'open' | 'quit', example: string): string {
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
  private refuseWhateverApp(caller: Caller, actionClass: ActionClass, asked: string): void {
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
  private async noSuchApp(launcher: AppLauncher, app: string): Promise<ScreenRefusal> {
    const near = closestApps(appNameOf(app), await launcher.installed?.().catch(() => []) ?? []).slice(0, SUGGESTION_LOOKUPS)
    const bundles = await Promise.all(near.map(name => launcher.bundleOf(name).catch(() => undefined)))
    const closest = near.filter((_, i) => bundles[i] && this.policy.access(bundles[i]) !== 'hidden').slice(0, 3)
    const meant = closest.length > 1 ? `${closest.slice(0, -1).join(', ')} or ${closest.at(-1)}` : closest[0]
    const byPath = app.startsWith('/'), asked = meant ? `. Did you mean ${meant}?` : ''
    const message = byPath ? `there is no app named ${app} on this Mac${asked}` : `no app named ${app} was found on this Mac${asked || '.'} ${BY_PATH}`
    return new ScreenRefusal('unavailable', message, { detail: { reason: 'no_such_app', ...(meant ? { closest } : {}) } })
  }

  /**
   * The helper's refusal to list windows, on a host where a list comes back without it. One with attached pages
   * lists them even when the helper cannot list (a locked screen, a helper that is not running), so that a page
   * stays usable. Such a list has no native window in it, and by itself reads as if none were open.
   */
  private async nativeGap(app?: string): Promise<ScreenRefusal | undefined> {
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
  async listing(caller: Caller, options: Parameters<DesktopSession['windows']>[1] = {}): Promise<{ windows: WindowInfo[]; nativeError?: ReturnType<ScreenRefusal['toJSON']> }> {
    const windows = await this.windows(caller, options)
    // Only a list with no native window in it can be one the helper did not give.
    const gap = windows.some(w => w.window >= 0) ? undefined : await this.nativeGap(options.app?.trim() || undefined)
    return { windows, ...(gap ? { nativeError: gap.toJSON() } : {}) }
  }

  /** Whether macOS's own windows are listed and driven: the helper's setting when there is one, else the option or the policy. */
  get systemChrome(): boolean { return this.registry.helper?.systemChrome ?? this.options.systemChrome ?? this.policy.systemChrome }

  /** Whether this session takes a picture after every act and every intent, asked for or not (`SessionOptions.afterShot`). */
  get afterShots(): boolean { return this.options.afterShot === true }

  /** Every window the caller may know about. Apps policy hides are left out, and macOS's own windows when `systemChrome` is off. */
  async windows(caller: Caller, options: WindowsFilter = {}): Promise<WindowInfo[]> {
    titleFilter(options)
    await this.authorize(caller, 'observe.metadata')
    return this.matchingWindows(caller, options)
  }

  /** The listing behind `windows`, with nobody asked. `whole`: a list the helper could not give is refused, not left to the pages alone. */
  private async matchingWindows(caller: Caller, options: WindowsFilter, whole = false): Promise<WindowInfo[]> {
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
    const actionClass = this.actClass(info, false)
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
  private async helperWindowGone(window: number): Promise<boolean> {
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
   * Starts an app and waits for a window of it to be listed. In the background unless `activate` is set, which is
   * a foreground act. The app's bundle id is found first, without starting it, so policy decides as it does for any
   * act on that app: a hidden or look-only app is refused before it runs, and one the policy file marks `prompt` is
   * asked about. An app on the sensitiveBundles list is act.sensitive. A caller whose profile denies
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
    await this.authorize(caller, this.actionClassFor(actionClass, bundle), appTarget, `open ${app}`)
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
  private async openPage(caller: Caller, request: OpenRequest): Promise<OpenResult> {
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
    const decided = this.actionClassFor(actionClass, bundle)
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
  private validateOpenExpectation(expect: Expectation): void {
    validateExpectation(expect)
    if (expect.ax && !expect.ax.exactName && !expect.ax.nameContains && !expect.ax.role) {
      throw new ScreenRefusal('bad_request', 'expect.ax needs an exactName, nameContains or role when the action has no named or ref target.')
    }
  }

  /** Authorizes the observation classes an `expect` needs before an open sends anything. */
  private async authorizeExpect(caller: Caller, info: WindowInfo, expect: Expectation, approvedEarlier?: Set<ActionClass>): Promise<void> {
    if (expect.ax || expect.heading || expect.window?.urlContains || expect.window?.dialog !== undefined || expect.visual?.includeAx) {
      await this.authorize(caller, 'observe.ax', info, undefined, undefined, approvedEarlier)
    }
    if (expect.window) await this.authorize(caller, 'observe.metadata', info, undefined, undefined, approvedEarlier)
    if (expect.visual) await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approvedEarlier)
  }

  /** Polls `expect` against the window produced by `open` (defaulting `waitMs` to 5000 ms for slow page loads). */
  private async verifyOpenExpectation(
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
   * Quitting an app on the `sensitiveBundles` list is `act.sensitive`, as opening it is: the agent behind a system
   * prompt is one by default, and quitting it would dismiss the prompt.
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
    await this.authorize(caller, this.actionClassFor(actionClass, bundle), { window: 0, frame: { x: 0, y: 0, width: 0, height: 0 }, bundle }, `quit ${app}`)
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
   * A hold on the foreground keeps every other caller and client from input that takes the front, so it is for a
   * caller that could send such input: one whose profile denies every act in the foreground (a profile that only
   * looks) is refused as that act would be. No app is named, so the profile alone decides: what it says of an act in
   * front whatever the app is, and of an act on a sensitive app, which is a class of its own in front too. Nobody is
   * asked, and the denial is recorded as the one an act in front would get.
   */
  private refuseForegroundHold(caller: Caller): void {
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
  private letGo(caller: Caller, window: LeaseKey, said = false): Promise<boolean | undefined> {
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
  private async giveBack(caller: Caller, lease: Lease): Promise<void> {
    if (this.stopOf(caller) || !this.leases.returnUnused(lease)) return
    await this.handbacks.get(lease)
  }
  /**
   * The refusal for a caller that may send nothing now: the person stopped it, or its client cancelled this call.
   * The person's stop is said before the client's cancel, the stop key as a stop on the agent: a call that both
   * ended is told what the same call would be told if it were made again, and not that it can be. The stop key
   * is what a helper that is there says, as for a call that was not cancelled (refuseStopped).
   */
  private stopOf(caller: Caller): ScreenRefusal | undefined {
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
  private refuseStopped(caller: Caller): void {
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
  private async refuseStoppedOnceAsked(caller: Caller): Promise<void> {
    this.refuseStopped(caller)
    const port = this.registry.helper?.port
    if (!port || port.state().connected) return
    await port.connect?.().catch(() => false)
    // Stopped or cancelled while it connected, or the hello says that everything is stopped.
    this.refuseStopped(caller)
  }
  /**
   * Starting and quitting an app go through the host, so no helper refuses them after a stop or while the screen is
   * locked. They are refused here: for a caller the person stopped, for a call its client cancelled, and for
   * everyone while the helper says that everything is stopped or that the screen is locked. No helper, or one that
   * was never reached, has no stop to keep, and nothing here says whether the screen is locked then: a quit, and a
   * start in a session with no helper at all, ask the launcher (`lockUnseen`).
   */
  private async launchStop(caller: Caller): Promise<void> {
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
  private async lockUnseen(caller: Caller, launcher: AppLauncher, unsent: string): Promise<void> {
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
  private async quitStop(caller: Caller, app: string, launcher: AppLauncher): Promise<void> {
    await this.launchStop(caller)
    if (!this.registry.helper?.port.state().hello) await this.lockUnseen(caller, launcher, `${app} was not asked to quit`)
  }
  /** Why input under these leases is over, when the person's stop, the client's cancel or the foreground limit ended it. */
  private whyEnded(caller: Caller, leases: (Lease | undefined)[]): ScreenRefusal | undefined {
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
  private explain(caller: Caller, error: unknown, ...leases: (Lease | undefined)[]): unknown {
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
  private givenBackUnder(leases: (Lease | undefined)[]): ScreenRefusal | undefined {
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
  private pageInputEnded(caller: Caller, lease: Lease): ScreenRefusal | undefined {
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
  private endedBy(caller: Caller, refused: { code: string; detail?: { reason?: unknown } | undefined }, leases: (Lease | undefined)[]): ScreenRefusal | undefined {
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
  private stoppedBeforeCheck(caller: Caller, verification: Verification | undefined, what: string, how: string, lease: Lease): ScreenRefusal | undefined {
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
  private async cursorDown(caller: Caller, connect = false): Promise<void> {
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
  private inUse(lease: Lease): void {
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
  private interrupt(call: Call): void {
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
  private async announce(lease: Lease, reason?: string, keysMs = 0): Promise<void> {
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
  private async lastTheKeys(id: string, keysMs: number, foreground: boolean): Promise<void> {
    const lease = this.leases.all().find(held => held.id === id)
    if (!lease) return
    await this.announce(lease, undefined, keysMs)
    const front = foreground ? this.leases.heldBy(lease.caller.id).find(held => held.key === 'foreground') : undefined
    if (front) await this.announce(front, undefined, keysMs)
  }

  private forgetHelperLease(lease: Lease): void {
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

  private keepHandbackNote(lease: Lease): void {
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
  private async enterForeground(caller: Caller, reason: string, entered?: (lease: Lease) => void): Promise<LeaveForeground> {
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
  private foregroundOf(leave: LeaveForeground | undefined): Lease | undefined { return leave && this.entered.get(leave) }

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

  /**
   * What is in the way right now, if anything: what the OS has put there, and a wall on the page of `window` where
   * `caller` may read that page (unhidden). `info` is the window as it was looked up. Never throws.
   */
  private async blockerNow(caller: Caller | undefined, window?: number, info?: WindowInfo): Promise<BlockerInfo | undefined> {
    try { return await this.registry.detectBlocker(await this.unhidden(caller, window, info)) } catch { return undefined }
  }

  /**
   * A refused click whose `tried` says that focus plus the control's key was left out because the app is behind
   * others (`ax_focus_key`, `not_in_front`), with the word that allows that key added to its sentence. Only an act
   * takes `borrowFocus`, so it is said here and not by the helper, whose sentences an intent reads too. Not said
   * where the running helper would not read it.
   */
  private async borrowHinted(request: SessionActRequest, error: unknown): Promise<unknown> {
    if (!(error instanceof ScreenRefusal) || request.borrowFocus === true) return error
    const tried: unknown = error.detail?.tried
    if (!Array.isArray(tried) || !tried.some(way => isObject(way) && way.method === 'ax_focus_key' && way.result === 'not_in_front')) return error
    try {
      if ((await this.registry.helper?.hello())?.capabilities?.borrow_focus !== true) return error
    } catch { return error }
    return new ScreenRefusal(error.code, `${error.message.replace(/[\s.]*$/, '')}. ${BORROW_HINT}`, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), ...(error.sent !== undefined ? { sent: error.sent } : {}), detail: error.detail })
  }

  /** A refusal with the blocker on the desktop named in its detail, so a failed act says what a person must clear. */
  private async withBlocker(caller: Caller, error: unknown, window: number, info: WindowInfo): Promise<unknown> {
    if (!(error instanceof ScreenRefusal) || error.detail?.blocker) return error
    const blocker = await this.blockerNow(caller, window, info)
    if (!blocker) return error
    return new ScreenRefusal(error.code, error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), detail: { ...error.detail, blocker } })
  }

  // Plumbing: observation

  /**
   * The part of a window a crop names, in window points: itself when it was given that way, and for a rectangle in
   * the pixels of an earlier look the part of the window that picture shows there, under the checks a shot point
   * gets. This is the one place that turns a picture's rectangle into window points, for a look and for anything
   * else that reads a region of a window. `cut` is set when the rectangle ran past the picture and its edge cut it.
   * A crop with less than a point of the window inside it, across or down, is refused here with its size: the helper
   * takes no such crop and would only say that it is outside the window. The size is judged as the helper judges it,
   * not rounded, so there is one rule and one message. `ignored` is for a look that takes no crop at all (a page's):
   * the size of a crop nobody cuts is nothing to refuse.
   *
   * No time of last use is passed for the picture (the 0), on purpose. A crop only chooses what to read, and a read
   * returns what is there now: when the owner has used the window since, or the caller has scrolled it, the caller
   * sees the content that moved in what comes back, and nothing was sent to the window. A click by a picture's
   * pixels is another matter: it lands unseen on whatever is under them now, so act targets go through target()
   * and spec(). A window that was resized or rebuilt since the picture is refused either way, because the rectangle
   * no longer names the same part of it.
   */
  private cropRegion(crop: Frame | ShotRegion, info: WindowInfo, ignored = false): { rect: Frame; cut?: true } {
    const short = (n: number): number => Math.round(n * 100) / 100
    // Under a point is never shown as 1.
    const shown = (n: number): number => n < 1 ? Math.min(short(n), 0.99) : short(n)
    let rect: Frame, cut = false, inPixels = ''
    if ('shot' in crop) {
      const shot = this.shots.get(crop.shot)
      rect = windowRegion(shot, crop, info, 0, info.generation)
      cut = crop.x < 0 || crop.y < 0 || crop.x + crop.width > shot.size.width || crop.y + crop.height > shot.size.height
      inPixels = `, which is ${short(shot.scale)} px in shot ${shot.id}`
    } else rect = crop
    const wide = Math.min(rect.x + rect.width, info.frame.width) - Math.max(rect.x, 0), high = Math.min(rect.y + rect.height, info.frame.height) - Math.max(rect.y, 0)
    // A crop that misses the window altogether is the helper's to answer, as before.
    if (!ignored && short(wide) > 0 && short(high) > 0 && (wide < 1 || high < 1)) {
      throw new ScreenRefusal('bad_request', `crop is ${shown(wide)}x${shown(high)} points inside window ${info.window}: it needs at least 1 point each way${inPixels}`)
    }
    return { rect, ...(cut ? { cut: true } : {}) }
  }

  /** A screenshot of a window, registered as a shot so its pixels can be used as targets. */
  async look(caller: Caller, options: LookOptions): Promise<LookResult> { return this.takeLook(caller, options).catch(async (error: unknown) => { throw await this.lookRefused(caller, options.window, error) }) }

  /**
   * The picture after an act, an intent or a batch (`afterShot`): a look at the window as it is now, whole and at
   * the default size. To policy and to the trail it is a look like any other (`observe.pixels`, a `screen.look`
   * line), with two differences. Nobody is asked: where a look needs a person's yes there is no picture, because
   * an act that is done does not wait for an answer about its picture. A yes given to a look earlier in the same
   * intent (`approved`) still holds. And it is not a picture the caller chose to look at, so no bare point is read
   * as a pixel of it (`Shot.after`). It takes no lease and never the foreground, so it waits for no other caller.
   * Whatever goes wrong comes back as `error`, never as a refusal: the answer of the act it follows stands.
   *
   * While its caller holds the foreground the picture has a short time of its own (`afterShotFrontMs`): an act
   * that took the foreground gives it back after its picture, and a batch that holds it goes on to its next step,
   * so a picture that does not come would keep the foreground from the person for as long as a capture can take.
   * One that is not there in time is given up as `timeout`, and it is not kept when it comes: no shot, no line of
   * its own, and for a page no file. What the helper wrote of it by then is removed by age, like every file there.
   */
  async lookAfter(caller: Caller, window: number, approved?: Set<ActionClass>): Promise<AfterShot> {
    const inFront = this.leases.holds('foreground', caller.id)
    const limit = Math.min(Math.max(0, this.options.afterShotFrontMs ?? AFTER_SHOT_FRONT_MS), TIMER_MAX_MS)
    let late = false, timer: ReturnType<typeof setTimeout> | undefined
    try {
      const look = this.takeLook(caller, { window }, { approved, ...(inFront ? { late: () => late } : {}) })
      // A look that loses against its time ends by itself, later. The race goes on listening to it, so that end
      // is nobody's error.
      const { shot, path, size, scale } = !inFront ? await look : await Promise.race([look, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          late = true
          reject(new ScreenRefusal('timeout', `the picture after the act was not there in ${limit / 1000} s, and its caller holds the foreground, which is not kept for a picture. A look of your own waits for it`))
        }, limit)
      })])
      return { shot, path, size, scale }
    } catch (thrown) {
      const error = await this.lookRefused(caller, window, thrown)
      return { error: error instanceof ScreenRefusal ? { code: error.code, message: error.message } : { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
    } finally { clearTimeout(timer) }
  }

  /**
   * `after` is set for the picture after an act (lookAfter), with what a person approved earlier in the same intent,
   * and with `late` where the picture has a time of its own: once that says so, the picture is not kept.
   */
  private async takeLook(
    caller: Caller,
    options: LookOptions,
    after?: { approved?: Set<ActionClass>; late?: () => boolean },
    internal?: { approved?: Set<ActionClass>; trackFrameHash?: boolean },
  ): Promise<LookResult> {
    const info = await this.windowInfo(options.window)
    // A page is looked at whole: its look takes no crop, and says so (`applied: false`). The same test as below.
    const whole = this.registry.cdpFor(options.window) !== undefined && (options.window < 0 || !this.registry.helper)
    const region = () => options.crop ? this.cropRegion(options.crop, info, whole) : undefined
    // A crop that cannot be taken, such as one read off a picture that is gone, is refused before anyone is asked to allow the look.
    // For the picture after an act nobody is asked at all: it is refused where a person would be.
    const approved = after?.approved ?? internal?.approved
    const unasked = (): void => {
      if (!approved?.has('observe.pixels')) throw new ScreenRefusal('approval_unavailable', 'a look at this window needs approval, and nobody is asked for the picture after an act. A look of your own asks')
    }
    await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approved, after ? unasked : region)
    // The picture after an act may have a time of its own (lookAfter). Once that is over, whoever waited for it has
    // gone on, so the look ends where it is: it asks for no picture, keeps none that came, and leaves no file.
    const inTime = (): void => { if (after?.late?.()) throw new ScreenRefusal('timeout', 'the picture came after its time') }
    inTime()
    const crop = region()
    const id = `shot_${randomUUID().slice(0, 12)}`
    const page = this.registry.cdpFor(options.window)
    let result: LookResult, shot: Shot
    let edgeMax: number | undefined, clamped: boolean | undefined, cropped: Frame | undefined
    // The picture is as old as the request for it: input that arrives while it is taken counts as after it.
    const at = this.now()
    if (page && (options.window < 0 || !this.registry.helper)) {
      const [jpeg, view] = await Promise.all([page.screenshot({ format: 'jpeg', quality: Math.round((options.quality ?? 0.85) * 100) }), page.viewport()])
      inTime()
      const dir = this.options.shotDir ?? join(tmpdir(), 'clara-screen-shots')
      const path = options.out ?? join(dir, `${id}.jpg`)
      if (!options.out) await mkdir(dir, { recursive: true })
      // A place of this tool's own is the person's alone before the picture goes into it: the folder it chose, and
      // the file under the picture's name. A place the caller named (`out`) is the caller's.
      if (!options.out) await this.pagePictures.place(dir, path, this.options.shotDir === undefined)
      await writeFile(path, jpeg)
      // Its time ran out while its file was written: the file goes with it.
      if (after?.late?.()) { await rm(path, { force: true }); inTime() }
      const size = { width: Math.round(view.width * view.scale), height: Math.round(view.height * view.scale) }
      const frame = { x: 0, y: 0, width: view.width, height: view.height }
      shot = { id, caller: caller.id, kind: 'window', window: options.window, frame, scale: view.scale, size, at, path, page: true }
      result = { shot: id, path, size, scale: view.scale, window: options.window }
    } else {
      const helper = after ? this.helperAfterAnAct() : this.requireHelper()
      const reply = await helper.capture({ window: options.window, agent: caller, ...(options.out ? { out: options.out } : {}), ...(options.edge ? { edge: options.edge } : {}), ...(options.quality ? { quality: options.quality } : {}), ...(options.annotate ? { annotate: true } : {}), ...(crop ? { rect: crop.rect } : {}) })
      inTime()
      if (reply.edge !== undefined) edgeMax = reply.edge
      if (reply.clamped !== undefined) clamped = reply.clamped
      if (reply.rect) cropped = reply.rect
      shot = {
        id, caller: caller.id, kind: 'window', window: options.window, frame: reply.frame, scale: reply.scale, size: reply.size, at, path: reply.path,
        ...(reply.windowFrame ? { windowFrame: reply.windowFrame } : {}), ...(reply.generation !== undefined ? { generation: reply.generation } : {}),
      }
      result = { shot: id, path: reply.path, size: reply.size, scale: reply.scale, window: options.window, ...(reply.generation !== undefined ? { generation: reply.generation } : {}), ...this.legend(caller, info, reply.ax) }
      // What the look cost: the helper's time for it and the size of the file it wrote.
      if (wholeNumber(reply.raw.ms)) result.ms = reply.raw.ms
      if (wholeNumber(reply.raw.bytes)) result.bytes = reply.raw.bytes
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
    if (crop) result.crop = { requested: crop.rect, applied: cropped !== undefined, ...(cropped ? { rect: cropped } : {}), ...(crop.cut ? { cut: true } : {}) }
    if (after) shot.after = true
    let frameHash: string | undefined
    if (result.path) {
      try { frameHash = hashFrameBytes(await readFile(result.path)) } catch { /* synthetic mock path may not exist on disk */ }
    }
    const trackFrameHash = internal?.trackFrameHash ?? !after
    if (frameHash) {
      shot.frameHash = frameHash
      result.frameHash = frameHash
      if (!crop && !options.annotate && trackFrameHash) {
        const key = `${caller.id}:${options.window}`
        const prev = this.lastFrameHash.get(key)
        if (prev !== undefined) result.unchanged = prev === frameHash
        this.lastFrameHash.delete(key)
        this.lastFrameHash.set(key, frameHash)
        if (this.lastFrameHash.size > 256) this.lastFrameHash.delete(this.lastFrameHash.keys().next().value!)
      }
    }
    this.shots.add(shot)
    this.foregroundHolds.get(caller.id)?.looks.add(id)
    // The line of a picture taken after an act says where its file is. The act's line says it too, and a batch
    // that asked for a picture of its own writes no line: there this one is the only line that has it.
    // A look that gave its legend handed over the text of the window's tree, and its line says so (`ax`). A read of
    // the tree leaves a decision on the trail, and the same text through a look is not to leave a plain look's line.
    this.record('screen.look', caller, { actionClass: 'observe.pixels', ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { window: options.window, shot: id, ...(after ? { path: result.path, after: true } : {}), ...(result.ax !== undefined ? { ax: true } : {}), ...(result.axWithheld ? { axWithheld: result.axWithheld } : {}) } })
    return result
  }

  /**
   * The legend of an annotated look, for the caller it may go to. The helper draws a mark on each element and
   * sends the window's tree with the picture, as a read lists it: roles, labels, the values of fields, state. That
   * is more than the picture shows (a label that is not drawn, the whole window when the picture is a crop of it),
   * and it is what `observe.ax` decides, whatever let the look through. So the text goes only to a caller that may
   * read this window's tree without anyone being asked. Any other gets the picture with its marks and one word for
   * why the text is not there. Nobody is asked: a look that was allowed does not wait on a second question, and a
   * read of the tree asks for itself.
   */
  private legend(caller: Caller, info: WindowInfo, ax: string | undefined): Pick<LookResult, 'ax' | 'axWithheld'> {
    if (!ax) return {}
    const axWithheld = this.axWithheldFrom(caller, info)
    return axWithheld ? { axWithheld } : { ax }
  }

  /**
   * Why `caller` is not given the text of a window's accessibility tree by a call that is not a read of it: the
   * code a read would be refused with, or `needs_approval` where a person would be asked for the read. Nothing
   * where the caller may read that tree without anyone being asked. Nobody is asked here and nothing is written to
   * the trail: this only says what policy would answer. It is the one rule for the legend of an annotated look and
   * for what an act says of the elements it acted on.
   */
  private axWithheldFrom(caller: Caller, info: WindowInfo): string | undefined {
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
  private dialogTold(caller: Caller, info: WindowInfo, dialog: DialogTold): DialogTold {
    const withheld = this.axWithheldFrom(caller, info)
    return withheld ? dialogWithout(dialog, withheld) : dialog
  }

  /**
   * `axWithheldFrom` for a window by its number, read now. A window that cannot be read just then gives its text to
   * nobody, since who may read it is not known: the word is that refusal's code.
   */
  private async axWithheldOn(caller: Caller, window: number): Promise<string | undefined> {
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

  /**
   * What a look at a window threw, as `caller` is told it. A page that waits on a dialog gives no picture, and its
   * refusal is of that dialog. The look was let through as a picture and not as a read of the page's text, so the
   * refusal says the dialog's words only to a caller that is given that text (dialogTold). Anything else that a
   * look throws is as it came. This is asked where the look is called: the page refuses in the middle of it.
   */
  private async lookRefused(caller: Caller, window: number, error: unknown): Promise<unknown> {
    return isDialogRefusal(error) ? refusalWithoutDialogWords(error, await this.axWithheldOn(caller, window)) : error
  }

  /**
   * The text drawn in a window, for what accessibility cannot see: a canvas grid, a chart, a terminal, a remote
   * view. It is a look that comes back as words, so policy treats it as one. The picture never leaves the helper,
   * and the audit trail gets the window and a count, never the text.
   */
  async readText(caller: Caller, options: ReadTextOptions): Promise<ReadTextResult> {
    const info = await this.windowInfo(options.window)
    const region = () => options.crop ? this.cropRegion(options.crop, info) : undefined
    // As for a look: a crop that cannot be taken is refused before anyone is asked to allow the read.
    await this.authorize(caller, 'observe.pixels', info, undefined, undefined, undefined, region)
    if (options.window < 0) throw new ScreenRefusal('unavailable', 'text is recognized in native windows only; read a page attached over CDP with desktop_ax or desktop_cdp')
    const helper = this.requireHelper()
    const crop = region()
    // Read through a look's pixels, the answer goes back into them.
    const shot = options.crop && 'shot' in options.crop ? this.shots.get(options.crop.shot) : undefined
    let reply: HelperReadTextReply
    try {
      reply = await helper.readText({ window: options.window, agent: caller, ...(crop ? { rect: crop.rect } : {}), ...(options.languages?.length ? { languages: options.languages } : {}) })
    } catch (error) {
      if (!isUnknownOp(error)) throw error
      throw new ScreenRefusal('unavailable', 'the Clara Screen helper that is running is older than this command and cannot read text; update the app, then try again', { detail: { reason: 'read_text_unsupported' } })
    }
    const box = (r: Frame): Frame => shot ? shotRegion(shot, r, info) : r
    const lines = shot
      ? reply.lines.map(([text, x, y, width, height]): TextRow => { const b = box({ x, y, width, height }); return [text, b.x, b.y, b.width, b.height] })
      : reply.lines
    const result: ReadTextResult = {
      window: options.window, ...(shot ? { shot: shot.id } : {}), unit: shot ? 'shot pixels' : 'window points', region: box(reply.rect), ...(crop?.cut ? { cut: true } : {}),
      scale: shot ? shot.scale : reply.scale, columns: TEXT_COLUMNS, lines,
      ...(reply.dropped > 0 ? { dropped: reply.dropped } : {}),
      ...(reply.generation !== undefined ? { generation: reply.generation } : {}),
    }
    if (reply.raw.occluded === true) {
      result.occluded = true
      const covers = reply.raw.occludedBy ?? reply.raw.occluded_by
      if (Array.isArray(covers)) result.occludedBy = covers.filter(id => Number.isInteger(id) && id > 0 && id !== options.window)
    }
    if (typeof reply.raw.ms === 'number') result.ms = reply.raw.ms
    this.record('screen.read_text', caller, { actionClass: 'observe.pixels', ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { window: options.window, lines: lines.length, ...(shot ? { shot: shot.id } : {}) } })
    return result
  }

  private bumpDecisionFence(window?: number): void {
    if (window === undefined) { this.globalDecisionFence += 1; return }
    this.decisionFences.set(window, (this.decisionFences.get(window) ?? 0) + 1)
  }

  private decisionFenceOf(window: number): string {
    return `${this.globalDecisionFence}:${this.decisionFences.get(window) ?? 0}`
  }

  private isLocalOnlyDecision(info: WindowInfo, requested?: boolean): boolean {
    if (requested === true) return true
    return !!info.bundle && this.localDecisionBundles.has(info.bundle.toLowerCase())
  }

  private async readImageForDecision(path: string): Promise<DecisionImage> {
    let bytes: Buffer
    try { bytes = await readFile(path) } catch (error) {
      throw new ScreenRefusal('unavailable', `could not read screenshot for decision model: ${error instanceof Error ? error.message : String(error)}`)
    }
    const isPng = bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    return { mimeType: isPng ? 'image/png' : 'image/jpeg', data: bytes }
  }

  /**
   * Ask the optional decision backend a batch of typed questions (`noul`, `choice`, `score`) over a window's AX
   * outline and/or screenshot. Reuses existing `observe.ax` and `observe.pixels` policy with zero extra prompts.
   */
  async decide(caller: Caller, options: DecideOptions): Promise<DecideResult> {
    validateDecisionQuestions(options.questions)
    const decision = this.registry.decision
    if (!decision?.configured) {
      throw new ScreenRefusal('decision_unavailable', 'no decision model endpoint is configured', { retryable: false, detail: { reason: 'unconfigured' } })
    }
    const info = await this.windowInfo(options.window)
    if (options.includeShot === false && (options.annotate || options.crop)) {
      throw new ScreenRefusal('bad_request', 'annotate and crop require a screenshot (omit includeShot: false)')
    }
    const includeAx = options.includeAx ?? true
    const includeShot = options.includeShot ?? Boolean(options.annotate || options.crop)
    if (includeAx) await this.authorize(caller, 'observe.ax', info)
    if (includeShot) await this.authorize(caller, 'observe.pixels', info)
    if (!includeAx && !includeShot) await this.authorize(caller, 'observe.metadata', info)

    const fenceBefore = this.decisionFenceOf(info.window)
    const observeStart = this.now()
    let axText: string | undefined
    let lookResult: LookResult | undefined
    let image: DecisionImage | undefined

    const tasks: Promise<void>[] = []
    if (includeAx) {
      tasks.push(this.readAx({ window: info.window, agent: caller, maxBytes: 24 * 1024 }).then(r => { axText = r.text }))
    }
    if (includeShot) {
      tasks.push(this.takeLook(caller, {
        window: info.window,
        ...(options.annotate ? { annotate: true } : {}),
        ...(options.crop ? { crop: options.crop } : {}),
      }).then(async r => {
        lookResult = r
        image = await this.readImageForDecision(r.path)
      }))
    }
    await Promise.all(tasks)
    const observeMs = Math.max(0, this.now() - observeStart)

    const state: Record<string, unknown> = {
      window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
      ...(axText ? { ax: axText } : {}),
      ...(options.context !== undefined ? { context: options.context } : {}),
    }
    const localOnly = this.isLocalOnlyDecision(info, options.localOnly)
    const res = await decision.decide({
      ...(options.model ? { model: options.model } : {}),
      state,
      ...(image ? { images: [image] } : {}),
      questions: options.questions,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }, { localOnly })

    const stale = this.decisionFenceOf(info.window) !== fenceBefore
    const timings: DecisionTimings = { observeMs, decideMs: res.latencyMs }
    const actionClass: ActionClass = includeShot ? 'observe.pixels' : includeAx ? 'observe.ax' : 'observe.metadata'
    this.record('screen.decide', caller, {
      actionClass,
      ...(info.bundle ? { bundle: info.bundle } : {}),
      effect: 'ok',
      detail: {
        window: info.window, model: res.model, dialect: res.dialect, locality: res.locality,
        questions: Object.keys(options.questions).length,
        ...(lookResult?.frameHash ? { frameHash: lookResult.frameHash } : {}),
        ...(lookResult?.unchanged !== undefined ? { unchanged: lookResult.unchanged } : {}),
        ...(stale ? { stale: true } : {}),
        ...(res.usage ? { usage: res.usage } : {}),
        timings,
      },
    })
    return {
      ok: true,
      window: info.window,
      model: res.model,
      dialect: res.dialect,
      locality: res.locality,
      answers: res.answers,
      ...(lookResult ? { shot: lookResult.shot } : {}),
      ...(lookResult?.frameHash ? { frameHash: lookResult.frameHash } : {}),
      ...(lookResult?.unchanged !== undefined ? { unchanged: lookResult.unchanged } : {}),
      ...(stale ? { stale: true as const } : {}),
      ...(res.usage ? { usage: res.usage } : {}),
      timings,
    }
  }

  private async readTextCached(
    caller: Caller,
    info: WindowInfo,
    frameHash: string | undefined,
  ): Promise<{ lines: TextRow[]; cached: boolean } | undefined> {
    if (info.window < 0 || !this.registry.helper) return undefined
    const key = `${caller.id}:${info.window}`
    if (frameHash) {
      const hit = this.ocrCache.get(key)
      if (hit && hit.frameHash === frameHash && (info.generation === undefined || hit.generation === undefined || hit.generation === info.generation)) {
        return { lines: hit.lines, cached: true }
      }
    }
    try {
      const reply = await this.registry.helper.readText({ window: info.window, agent: caller })
      this.record('screen.read_text', caller, {
        actionClass: 'observe.pixels',
        ...(info.bundle ? { bundle: info.bundle } : {}),
        effect: 'ok',
        detail: { window: info.window, lines: reply.lines.length, source: 'sparse_ax_ocr' },
      })
      if (frameHash) {
        this.ocrCache.delete(key)
        this.ocrCache.set(key, { frameHash, ...(info.generation !== undefined ? { generation: info.generation } : {}), lines: reply.lines })
        while (this.ocrCache.size > OCR_CACHE_MAX) {
          const oldest = this.ocrCache.keys().next().value
          if (oldest !== undefined) this.ocrCache.delete(oldest)
          else break
        }
      }
      return { lines: reply.lines, cached: false }
    } catch {
      return undefined
    }
  }

  private async sparseOcrCandidates(
    caller: Caller,
    info: WindowInfo,
    axCount: number,
    frameHash: string | undefined,
    maxCandidates: number,
  ): Promise<{ candidates: { ref: string; line: string; point: Point }[]; cached: boolean } | undefined> {
    if (axCount >= SPARSE_AX_THRESHOLD || info.window < 0 || maxCandidates <= 0) return undefined
    if (info.frame.width <= 0 || info.frame.height <= 0) return undefined
    const ocr = await this.readTextCached(caller, info, frameHash)
    if (!ocr || ocr.lines.length === 0) return undefined
    const candidates: { ref: string; line: string; point: Point }[] = []
    for (const [text, x, y, width, height] of ocr.lines) {
      if (candidates.length >= maxCandidates) break
      const clean = text.trim()
      if (!clean || !(width > 0) || !(height > 0)) continue
      const idx = candidates.length + 1
      const ref = `ocr_${idx}`
      candidates.push({
        ref,
        line: `${ref} text ${JSON.stringify(clean.slice(0, 120))} rect=(${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)})`,
        point: { x: Math.round(x + width / 2), y: Math.round(y + height / 2) },
      })
    }
    return { candidates, cached: ocr.cached }
  }

  private splitAxForDecision(axText: string, maxCandidates = 250): { candidates: { ref: string; short: string; line: string }[]; elements: string[] } {
    const nodes = parseAxText(axText)
    const interactive: { ref: string; short: string; line: string }[] = []
    const passive: { ref: string; short: string; line: string }[] = []
    const readout: string[] = []
    let readoutChars = 0
    const unquoted = (rest: string): string => rest.replace(/"(?:\\.|[^"\\])*"/g, ' ')
    const stateTokens = (n: ReturnType<typeof parseAxText>[number], tail: string): string => {
      const marks: string[] = []
      if (n.disabled) marks.push('disabled')
      for (const word of ['focused', 'selected', 'checked', 'expanded', 'collapsed', 'running']) {
        if (new RegExp(`\\b${word}\\b`).test(tail)) marks.push(word)
      }
      const lvl = /\blevel=\d+\b/.exec(tail)
      if (lvl) marks.push(lvl[0])
      return marks.length ? ` ${marks.join(' ')}` : ''
    }
    const shortOf = (n: ReturnType<typeof parseAxText>[number], tail: string): string => {
      const role = n.role.replace(/^AX/, '')
      const lbl = n.label ? ` "${n.label.slice(0, 48)}"` : ''
      const val = n.value !== undefined && n.value !== '' ? ` val="${n.value.slice(0, 32)}"` : ''
      return `${role}${lbl}${val}${stateTokens(n, tail)}`.trim() || n.ref
    }
    for (const n of nodes) {
      if (n.ref === 'e1' || n.role === 'AXWindow' || n.role === 'AXApplication') continue
      const line = axLine(n)
      const tail = unquoted(n.rest)
      const short = shortOf(n, tail)
      const hasAction = /\b(press|menu|confirm|increment|decrement|showmenu|pick)\b/i.test(tail)
      const isPassive = PASSIVE_AX_ROLES.has(n.role) || (n.role === 'AXGroup' && !hasAction)
      if (!isPassive || (hasAction && n.role !== 'AXRuler' && n.role !== 'AXRulerMarker')) {
        interactive.push({ ref: n.ref, short, line })
        continue
      }
      if ((n.label || n.value) && n.role !== 'AXRulerMarker' && n.role !== 'AXScrollBar') {
        passive.push({ ref: n.ref, short, line })
        if (readout.length < 40 && readoutChars < 2048) {
          const compact = line.slice(0, 140)
          readout.push(compact)
          readoutChars += compact.length
        }
      }
    }
    const candidates = (interactive.length > 0 ? interactive : passive).slice(0, maxCandidates)
    // Compact single list for `state.elements` so `status`, `action`, and `target_ref` all see interactive state
    // (selected, value="0"/"1") plus passive display readouts without repeating the full raw AX tree.
    const elements: string[] = []
    let chars = 0
    for (const c of candidates) {
      const compact = `${c.ref} ${c.short}`
      if (chars + compact.length > 5000) break
      elements.push(compact)
      chars += compact.length
    }
    for (const r of readout) {
      if (chars + r.length > 7000) break
      elements.push(r)
      chars += r.length
    }
    return { candidates, elements }
  }

  /**
   * Disambiguate or select one AX ref (or sparse-AX OCR candidate) from candidate lines using the optional decision
   * backend (with an annotated screenshot when pixels are allowed and the endpoint accepts images). Drops stale
   * replies if the fence moved.
   */
  private async decideTargetFor(
    caller: Caller,
    info: WindowInfo,
    input: { window: number; description: string; candidates: readonly { ref: string; line: string }[]; threshold?: number; annotate?: boolean; allowOcr?: boolean },
    approved?: Set<ActionClass>,
  ): Promise<DecisionPick | undefined> {
    const decision = this.registry.decision
    const allowOcr = input.allowOcr !== false
    if (!decision?.configured || (input.candidates.length === 0 && !allowOcr)) return undefined
    const health = await decision.health()
    if (!health.available) return undefined

    const fenceBefore = this.decisionFenceOf(info.window)
    const observeStart = this.now()
    let image: DecisionImage | undefined
    let unchanged: boolean | undefined
    let frameHash: string | undefined
    const supportsImages = health.detail?.supportsImages !== false
    const pixelsAllowed = approved?.has('observe.pixels') || this.policy.evaluate({
      caller, actionClass: 'observe.pixels',
      ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false,
    }).effect === 'allow'
    const wantOcr = allowOcr && input.candidates.length < SPARSE_AX_THRESHOLD && pixelsAllowed && info.window >= 0
    if ((supportsImages && pixelsAllowed && input.annotate !== false) || wantOcr) {
      try {
        const look = await this.takeLook(caller, { window: info.window, ...(supportsImages && input.annotate !== false ? { annotate: true } : {}) }, undefined, { approved, trackFrameHash: false })
        unchanged = look.unchanged
        frameHash = look.frameHash
        if (supportsImages && input.annotate !== false) image = await this.readImageForDecision(look.path)
      } catch { /* fall back to text-only candidate selection if capture fails */ }
    }

    const ocrPoints = new Map<string, Point>()
    let ocrFallback = false
    let ocrCached: boolean | undefined
    const combined: { ref: string; line: string }[] = [...input.candidates.slice(0, 253)]
    if (wantOcr) {
      const ocr = await this.sparseOcrCandidates(caller, info, input.candidates.length, frameHash, Math.max(0, 253 - combined.length))
      if (ocr && ocr.candidates.length > 0) {
        ocrFallback = true
        ocrCached = ocr.cached
        for (const c of ocr.candidates) {
          combined.push({ ref: c.ref, line: c.line })
          ocrPoints.set(c.ref, c.point)
        }
      }
    }
    const observeMs = Math.max(0, this.now() - observeStart)
    if (combined.length === 0) return undefined

    const criteria: Record<string, string> = {}
    for (const c of combined) criteria[c.ref] = c.line.slice(0, 200)
    criteria.none = 'None of the listed elements match the requested target'
    criteria.need_scroll = 'The requested target is not visible here and requires scrolling'

    const res = await decision.decide({
      state: {
        window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
        target: input.description,
        ...(ocrFallback ? { ocrFallback: true } : {}),
      },
      ...(image ? { images: [image] } : {}),
      questions: {
        target_ref: {
          type: 'choice',
          instructions: `Select the single element ref that best matches the target "${input.description}". Choose "none" if none match or "need_scroll" if scrolling is needed.`,
          criteria,
        },
      },
    }, { localOnly: this.isLocalOnlyDecision(info) })

    if (this.decisionFenceOf(info.window) !== fenceBefore) return undefined
    const ans = res.answers.target_ref
    const choice = ans?.choice ?? 'none'
    const probMap = ans?.probabilities && !Array.isArray(ans.probabilities) ? ans.probabilities : undefined
    const probability = probMap?.[choice]
    const score = probability ?? ans?.confidence
    const threshold = input.threshold ?? 0.8
    const validRef = choice !== 'none' && choice !== 'need_scroll' && combined.some(c => c.ref === choice) && score !== undefined && score >= threshold
    const ocrPoint = validRef ? ocrPoints.get(choice) : undefined
    const timings: DecisionTimings = { observeMs, decideMs: res.latencyMs }
    return {
      ...(validRef ? { ref: choice, source: ocrPoint ? ('ocr' as const) : ('ax' as const), ...(ocrPoint ? { point: ocrPoint } : {}) } : {}),
      ...(ocrFallback ? { ocrFallback: true, ...(ocrCached !== undefined ? { ocrCached } : {}) } : {}),
      choice,
      ...(ans?.confidence !== undefined ? { confidence: ans.confidence } : {}),
      ...(probability !== undefined ? { probability } : {}),
      model: res.model,
      dialect: res.dialect,
      locality: res.locality,
      ...(unchanged !== undefined ? { unchanged } : {}),
      timings,
    }
  }

  /**
   * Visual/semantic scroll checker for `scroll_until` with `visual`. Uses frame-hash change gating to skip redundant
   * decision calls when consecutive frames are identical, and enforces the generation fence.
   */
  private async decideScrollFor(
    caller: Caller,
    info: WindowInfo,
    input: { window: number; description: string; step: number; direction?: 'down' | 'up'; lastFrameHash?: string; threshold?: number },
    approved?: Set<ActionClass>,
  ): Promise<DecisionScrollCheck | undefined> {
    const decision = this.registry.decision
    if (!decision?.configured) return undefined
    const health = await decision.health()
    if (!health.available) return undefined
    if (health.detail?.supportsImages === false) {
      throw new ScreenRefusal('decision_unavailable', 'visual scroll_until requires a decision endpoint that supports images', { retryable: false, detail: { reason: 'images_unsupported' } })
    }
    await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approved)

    const fenceBefore = this.decisionFenceOf(info.window)
    const observeStart = this.now()
    const look = await this.takeLook(caller, { window: info.window }, undefined, { approved, trackFrameHash: false })
    if (input.step > 0 && look.frameHash && input.lastFrameHash && look.frameHash === input.lastFrameHash) {
      return {
        unchanged: true,
        frameHash: look.frameHash,
        timings: { observeMs: Math.max(0, this.now() - observeStart), decideMs: 0 },
      }
    }
    const image = await this.readImageForDecision(look.path)
    const observeMs = Math.max(0, this.now() - observeStart)

    const res = await decision.decide({
      state: {
        window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
        target: input.description,
        step: input.step,
        preferredDirection: input.direction ?? 'down',
      },
      images: [image],
      questions: {
        scroll_state: {
          type: 'choice',
          instructions: `Look at this window while scrolling for "${input.description}". Choose "found" if it is clearly visible now, "scroll_down" or "scroll_up" to keep looking, or "stuck" if the view cannot reach it.`,
          criteria: {
            found: `The target "${input.description}" is clearly visible in the current view`,
            scroll_down: 'The target is not visible yet; scroll down to continue searching',
            scroll_up: 'The target is not visible yet; scroll up to continue searching',
            stuck: 'The scrollable view reached its limit or the target does not belong to this screen',
          },
        },
      },
    }, { localOnly: this.isLocalOnlyDecision(info) })

    const timings: DecisionTimings = { observeMs, decideMs: res.latencyMs }
    const ans = res.answers.scroll_state
    const rawChoice = ans?.choice
    const choice: DecisionScrollChoice = rawChoice === 'found' || rawChoice === 'scroll_down' || rawChoice === 'scroll_up' || rawChoice === 'stuck'
      ? rawChoice
      : (input.direction === 'up' ? 'scroll_up' : 'scroll_down')
    const probMap = ans?.probabilities && !Array.isArray(ans.probabilities) ? ans.probabilities : undefined
    const probability = probMap?.[choice]
    const score = probability ?? ans?.confidence
    const stale = this.decisionFenceOf(info.window) !== fenceBefore
    return {
      unchanged: false,
      ...(look.frameHash ? { frameHash: look.frameHash } : {}),
      choice,
      ...(score !== undefined ? { score } : {}),
      ...(ans?.confidence !== undefined ? { confidence: ans.confidence } : {}),
      ...(probability !== undefined ? { probability } : {}),
      model: res.model,
      dialect: res.dialect,
      locality: res.locality,
      ...(stale ? { stale: true as const } : {}),
      timings,
    }
  }

  /**
   * Fast mid-batch `step_done?` / `plan_stale?` check between planned batch steps. Runs text-only AX diff first,
   * attaching a screenshot only when `visual: true` is requested.
   */
  async checkBatchGuard(
    caller: Caller,
    options: {
      window: number
      goal?: string
      completedStep: { index: number; tool: string; summary: string; effect?: string }
      nextStep: { index: number; tool: string; summary: string }
      previousAx?: string
      visual?: boolean
      threshold?: number
      model?: string
      localOnly?: boolean
      timeoutMs?: number
      signal?: AbortSignal
    },
  ): Promise<BatchGuardCheck> {
    const decision = this.registry.decision
    if (!decision?.configured) {
      throw new ScreenRefusal('decision_unavailable', 'batch guard requires a configured decision model endpoint', { retryable: false, detail: { reason: 'unconfigured' } })
    }
    const threshold = options.threshold ?? 0.8
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      throw new ScreenRefusal('bad_request', 'guard.threshold must be a number in (0, 1]')
    }
    const info = await this.windowInfo(options.window)
    await this.authorize(caller, 'observe.ax', info)
    if (options.visual === true) await this.authorize(caller, 'observe.pixels', info)

    const observeStart = this.now()
    let axText = ''
    let lookResult: LookResult | undefined
    let image: DecisionImage | undefined
    const tasks: Promise<void>[] = [
      this.readAx({ window: info.window, agent: caller, fresh: true, maxBytes: 16 * 1024 }).then(r => { axText = r.text }),
    ]
    if (options.visual === true) {
      tasks.push(this.takeLook(caller, { window: info.window }, undefined, { trackFrameHash: false }).then(async r => {
        lookResult = r
        image = await this.readImageForDecision(r.path)
      }))
    }
    await Promise.all(tasks)
    const observeMs = Math.max(0, this.now() - observeStart)
    // Snapshot the fence right after observation so late window_changed events from the step that just finished
    // do not falsely abort the batch, while changes arriving while inference is in flight still trip the fence.
    const fenceBefore = this.decisionFenceOf(info.window)

    let axDiff: { added: string[]; removed: string[]; unchanged: boolean } | undefined
    if (options.previousAx !== undefined) {
      const prevLines = new Set(options.previousAx.split('\n').map(l => l.trim()).filter(Boolean))
      const currLines = axText.split('\n').map(l => l.trim()).filter(Boolean)
      const currSet = new Set(currLines)
      const added = currLines.filter(l => !prevLines.has(l)).slice(0, 40)
      const removed = [...prevLines].filter(l => !currSet.has(l)).slice(0, 40)
      axDiff = { added, removed, unchanged: added.length === 0 && removed.length === 0 }
    }

    const res = await decision.decide({
      ...(options.model ? { model: options.model } : {}),
      state: {
        window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
        ...(options.goal ? { goal: options.goal } : {}),
        completedStep: options.completedStep,
        nextStep: options.nextStep,
        ...(axDiff ? { axDiff } : {}),
        ax: axText.slice(0, 8192),
      },
      ...(image ? { images: [image] } : {}),
      questions: {
        step_done: {
          type: 'noul',
          instructions: `Did step ${options.completedStep.index} (${options.completedStep.summary}) leave the UI in a valid state so the planned batch can proceed to step ${options.nextStep.index} (${options.nextStep.summary})?`,
        },
        plan_stale: {
          type: 'noul',
          instructions: `Has the UI diverged (unexpected modal, error banner, wrong screen, or missing next target) such that running step ${options.nextStep.index} (${options.nextStep.summary}) would now be wrong or unsafe?`,
        },
      },
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }, { localOnly: this.isLocalOnlyDecision(info, options.localOnly), ...(options.signal ? { signal: options.signal } : {}) })

    const fenceStale = this.decisionFenceOf(info.window) !== fenceBefore
    const stepDone = res.answers.step_done?.noul
    const planStale = res.answers.plan_stale?.noul
    const stale = fenceStale || (planStale !== undefined && planStale >= threshold)
    const timings: DecisionTimings = { observeMs, decideMs: res.latencyMs }

    this.record('screen.batch_guard', caller, {
      actionClass: options.visual === true ? 'observe.pixels' : 'observe.ax',
      ...(info.bundle ? { bundle: info.bundle } : {}),
      effect: 'ok',
      detail: {
        window: info.window,
        afterStep: options.completedStep.index,
        nextStep: options.nextStep.index,
        stale,
        ...(fenceStale ? { fenceStale: true } : {}),
        ...(stepDone !== undefined ? { stepDone } : {}),
        ...(planStale !== undefined ? { planStale } : {}),
        model: res.model,
        dialect: res.dialect,
        locality: res.locality,
        timings,
      },
    })

    return {
      afterStep: options.completedStep.index,
      nextStep: options.nextStep.index,
      window: info.window,
      ...(stepDone !== undefined ? { stepDone } : {}),
      ...(planStale !== undefined ? { planStale } : {}),
      stale,
      ...(fenceStale ? { fenceStale: true as const } : {}),
      threshold,
      model: res.model,
      dialect: res.dialect,
      locality: res.locality,
      ...(lookResult?.frameHash ? { frameHash: lookResult.frameHash } : {}),
      ...(lookResult?.unchanged !== undefined ? { unchanged: lookResult.unchanged } : {}),
      ...(res.usage ? { usage: res.usage } : {}),
      timings,
      axText,
    }
  }

  /**
   * Bounded decision-model micro-loop (`desktop_drive`): executes short step-capped navigation sub-goals using one
   * batched forward pass per step (`status` + `action` + `target_ref`), with sparse-AX auto-OCR fallback, frame-hash
   * progress checks, generation fencing, and immediate escalation on `needs_text`, `blocked`, `low_confidence`, or
   * `no_progress`.
   */
  async drive(caller: Caller, options: DriveOptions): Promise<DriveResult> {
    const started = this.now()
    if (typeof options.goal !== 'string' || !options.goal.trim()) {
      throw new ScreenRefusal('bad_request', 'drive needs a non-empty goal string')
    }
    const maxSteps = options.maxSteps ?? DRIVE_DEFAULT_MAX_STEPS
    if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > DRIVE_MAX_STEPS_LIMIT) {
      throw new ScreenRefusal('bad_request', `maxSteps must be an integer between 1 and ${DRIVE_MAX_STEPS_LIMIT}`)
    }
    const threshold = options.threshold ?? 0.8
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      throw new ScreenRefusal('bad_request', 'threshold must be a number in (0, 1]')
    }
    const settleMs = options.settleMs ?? DRIVE_DEFAULT_SETTLE_MS
    if (!Number.isFinite(settleMs) || settleMs < 0 || settleMs > DRIVE_MAX_SETTLE_MS) {
      throw new ScreenRefusal('bad_request', `settleMs must be between 0 and ${DRIVE_MAX_SETTLE_MS}`)
    }

    const decision = this.registry.decision
    if (!decision?.configured) {
      throw new ScreenRefusal('decision_unavailable', 'no decision model endpoint is configured', { retryable: false, detail: { reason: 'unconfigured' } })
    }
    const health = await decision.health()
    if (!health.available) {
      throw new ScreenRefusal('decision_unavailable', `decision model is not reachable (${health.reason ?? 'unknown'})`, { retryable: true, detail: { reason: health.reason ?? 'unavailable' } })
    }

    this.refuseStopped(caller)
    const info = await this.windowInfo(options.window)
    const approved = new Set<ActionClass>()
    await this.authorize(caller, 'observe.ax', info, undefined, undefined, approved)
    await this.authorize(caller, this.actClass(info, false), info, undefined, undefined, approved)

    const supportsImages = health.detail?.supportsImages !== false
    const shotMode: 'always' | 'never' | 'auto' = options.includeShot === true ? 'always' : options.includeShot === false ? 'never' : 'auto'
    if (shotMode === 'always') {
      if (!supportsImages) {
        throw new ScreenRefusal('decision_unavailable', 'includeShot: true requires a decision endpoint that supports images', { retryable: false, detail: { reason: 'images_unsupported' } })
      }
      await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approved)
    }
    const pixelsAllowed = approved.has('observe.pixels') || this.policy.evaluate({
      caller, actionClass: 'observe.pixels',
      ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false,
    }).effect === 'allow'
    if (shotMode === 'auto' && pixelsAllowed) approved.add('observe.pixels')
    const canAttachShot = shotMode !== 'never' && supportsImages && pixelsAllowed

    const stopHeard = this.stopWatch(caller)
    const lease = await this.lease(caller, info.window)
    const steps: DriveStepRecord[] = []
    let stepsExecuted = 0
    let totalObserveMs = 0
    let totalDecideMs = 0
    let totalActMs = 0
    let inputTokens = 0
    let outputTokens = 0
    let sawUsage = false
    let lastModel: string | undefined
    let lastDialect: DecisionDialect | undefined
    let lastLocality: DecisionLocality | undefined
    let lastAx = ''
    let lastFrameHash: string | undefined
    let noProgressCount = 0

    let audited = false
    const finish = (
      outcome: DriveResult['outcome'],
      escalationReason?: DriveEscalationReason,
      escalationDetail?: Record<string, unknown>,
    ): DriveResult => {
      audited = true
      const totalMs = Math.max(0, this.now() - started)
      const usage: DecisionUsage | undefined = sawUsage ? { inputTokens, ...(outputTokens > 0 ? { outputTokens } : {}) } : undefined
      this.record('screen.drive', caller, {
        actionClass: this.actClass(info, false),
        ...(info.bundle ? { bundle: info.bundle } : {}),
        effect: outcome === 'done' ? 'ok' : 'refused',
        ...(escalationReason ? { reason: escalationReason } : {}),
        detail: {
          window: info.window, outcome, stepsExecuted,
          ...(lastModel ? { model: lastModel, dialect: lastDialect, locality: lastLocality } : {}),
          totalMs, totalObserveMs, totalDecideMs, totalActMs,
          ...(usage ? { usage } : {}),
        },
      })
      return {
        ok: outcome === 'done',
        outcome,
        ...(escalationReason ? { escalationReason } : {}),
        ...(escalationDetail ? { escalationDetail } : {}),
        window: info.window,
        goal: options.goal,
        ...(lastModel ? { model: lastModel, dialect: lastDialect, locality: lastLocality } : {}),
        stepsExecuted,
        steps,
        totalMs,
        totalObserveMs,
        totalDecideMs,
        totalActMs,
        ...(usage ? { usage } : {}),
      }
    }

    try {
      // Allow up to `maxSteps` executed actions plus one final observation/check pass after step `maxSteps` to confirm `done`.
      for (let step = 0; step <= maxSteps; step++) {
        let staleRetries = 0
        for (;;) {
          if (options.signal?.aborted) return finish('cancelled')
          const stopped = stopHeard(false)
          if (stopped) return finish('escalated', 'blocker', { code: stopped.code, message: stopped.message })

          const observeStart = this.now()
          let axText = ''
          let image: DecisionImage | undefined
          let frameHash: string | undefined
          let unchanged: boolean | undefined

          const obsTasks: Promise<void>[] = [
            this.readAx({ window: info.window, agent: caller, fresh: true, maxBytes: 24 * 1024 }).then(r => { axText = r.text }),
          ]
          if (shotMode === 'always') {
            obsTasks.push(this.takeLook(caller, { window: info.window, annotate: true }, undefined, { approved, trackFrameHash: false }).then(async r => {
              frameHash = r.frameHash
              if (lastFrameHash !== undefined && frameHash !== undefined) unchanged = frameHash === lastFrameHash
              image = await this.readImageForDecision(r.path)
            }))
          }
          await Promise.all(obsTasks)

          const { candidates: axCandidates, elements } = this.splitAxForDecision(axText, 250)
          const ocrPoints = new Map<string, Point>()
          let ocrFallback = false
          let ocrCached: boolean | undefined
          const candidates: { ref: string; short: string; line: string }[] = [...axCandidates]
          const sparseAx = axCandidates.length < SPARSE_AX_THRESHOLD
          if (shotMode !== 'never' && sparseAx && pixelsAllowed && info.window >= 0) {
            if (!frameHash) {
              try {
                const look = await this.takeLook(caller, { window: info.window, ...(canAttachShot ? { annotate: true } : {}) }, undefined, { approved, trackFrameHash: false })
                frameHash = look.frameHash
                if (lastFrameHash !== undefined && frameHash !== undefined) unchanged = frameHash === lastFrameHash
                if (canAttachShot && !image) image = await this.readImageForDecision(look.path)
              } catch { /* proceed with uncached OCR if look fails */ }
            }
            const ocr = await this.sparseOcrCandidates(caller, info, axCandidates.length, frameHash, Math.max(0, 250 - candidates.length))
            if (ocr && ocr.candidates.length > 0) {
              ocrFallback = true
              ocrCached = ocr.cached
              for (const c of ocr.candidates) {
                candidates.push({ ref: c.ref, short: c.line.slice(0, 96), line: c.line })
                elements.push(c.line.slice(0, 120))
                ocrPoints.set(c.ref, c.point)
              }
            }
          }
          let observeMs = Math.max(0, this.now() - observeStart)
          totalObserveMs += observeMs

          if (step > 0 && staleRetries === 0) {
            const stateUnchanged = axText === lastAx && (frameHash === undefined || frameHash === lastFrameHash)
            noProgressCount = stateUnchanged ? noProgressCount + 1 : 0
            if (noProgressCount >= 2) {
              return finish('escalated', 'no_progress', { step, message: 'two consecutive actions produced no observable AX or frame change' })
            }
          }

          const targetCriteria: Record<string, string> = {}
          for (const c of candidates) targetCriteria[c.ref] = c.short
          targetCriteria.none = 'No element needs to be clicked (goal is done, blocked, or action is scroll/back)'

          const questions: Record<string, DecisionQuestion> = {
            status: {
              type: 'choice',
              instructions: `Evaluate progress toward the goal: "${options.goal}". Choose "done" if already achieved, "continue" if another navigation action is needed, "needs_text" if free-form text entry is required, "blocked" if an unexpected dialog/error/login blocks progress, or "impossible" if unreachable.`,
              criteria: {
                done: 'The goal has been achieved on screen right now',
                continue: 'More navigation actions are needed to achieve the goal',
                needs_text: 'Achieving the goal requires typing or authoring text into a field',
                blocked: 'An unexpected modal, error banner, permission prompt, or login blocks progress',
                impossible: 'The goal cannot be reached from this window',
              },
            },
            action: {
              type: 'choice',
              instructions: `Choose the single next navigation action toward "${options.goal}", or "none" if status is not "continue".`,
              criteria: {
                click: 'Click or press the chosen target_ref element',
                scroll_down: 'Scroll down in the window to reveal more elements',
                scroll_up: 'Scroll up in the window to reveal earlier elements',
                back: 'Press Escape to dismiss a popover or navigate back',
                none: 'No action needed',
              },
            },
            ...(candidates.length > 0 ? {
              target_ref: {
                type: 'choice',
                instructions: 'If action is "click" (or status is "needs_text"), select the element ref to act on; if multiple valid uncompleted elements apply, deterministically pick the FIRST one in goal order. Otherwise choose "none".',
                criteria: targetCriteria,
              },
            } : {}),
          }

          const statePayload: Record<string, unknown> = {
            window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
            goal: options.goal,
            step,
            maxSteps,
            ...(steps.length > 0 ? { history: steps.slice(-6).map(s => ({ step: s.step, action: s.action, ...(s.targetRef ? { targetRef: s.targetRef } : {}), ...(s.effect ? { effect: s.effect } : {}) })) } : {}),
            ...(elements.length > 0 ? { elements } : {}),
            ...(ocrFallback ? { ocrFallback: true } : {}),
          }

          const stepFenceBefore = this.decisionFenceOf(info.window)
          const callDecision = async (attachedImage?: DecisionImage) => {
            const res = await decision.decide({
              ...(options.model ? { model: options.model } : {}),
              state: statePayload,
              ...(attachedImage ? { images: [attachedImage] } : {}),
              questions,
              ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            }, { localOnly: this.isLocalOnlyDecision(info, options.localOnly), ...(options.signal ? { signal: options.signal } : {}) })
            totalDecideMs += res.latencyMs
            lastModel = res.model
            lastDialect = res.dialect
            lastLocality = res.locality
            if (res.usage) {
              sawUsage = true
              inputTokens += res.usage.inputTokens ?? 0
              outputTokens += res.usage.outputTokens ?? 0
            }
            return { res, fenceMoved: this.decisionFenceOf(info.window) !== stepFenceBefore }
          }

          const scoreOf = (ans?: DecisionAnswer): { choice: string; score?: number } => {
            const choice = ans?.choice ?? 'none'
            const probs = ans?.probabilities && !Array.isArray(ans.probabilities) ? ans.probabilities : undefined
            return { choice, score: probs?.[choice] ?? ans?.confidence }
          }

          let { res, fenceMoved } = await callDecision(image)
          let stepDecideMs = res.latencyMs
          let visualRetry = false

          const evalConfidence = (r: typeof res) => {
            const st = scoreOf(r.answers.status)
            const actChoice = scoreOf(r.answers.action)
            const tgt = scoreOf(r.answers.target_ref)
            const validTarget = tgt.choice !== 'none' && candidates.some(c => c.ref === tgt.choice)
            const lowStatus = st.choice === 'continue' && (st.score === undefined || st.score < threshold)
            const lowDone = st.choice === 'done' && (st.score === undefined || st.score < threshold)
            const lowAction = st.choice === 'continue' && (actChoice.choice === 'none' || actChoice.score === undefined || actChoice.score < threshold)
            const lowTarget = st.choice === 'continue' && actChoice.choice === 'click' && (!validTarget || tgt.score === undefined || tgt.score < threshold)
            return { st, actChoice, tgt, validTarget, lowConf: lowStatus || lowDone || lowAction || lowTarget }
          }

          let evaluated = evalConfidence(res)
          // In adaptive mode (includeShot omitted), if fast text-only AX had low confidence, retry this single step once with an annotated screenshot before escalating.
          if (!fenceMoved && evaluated.lowConf && shotMode === 'auto' && !image && canAttachShot) {
            const retryObsStart = this.now()
            try {
              const look = await this.takeLook(caller, { window: info.window, annotate: true }, undefined, { approved, trackFrameHash: false })
              frameHash = look.frameHash
              if (lastFrameHash !== undefined && frameHash !== undefined) unchanged = frameHash === lastFrameHash
              image = await this.readImageForDecision(look.path)
            } catch { /* keep original text-only verdict */ }
            const extraObsMs = Math.max(0, this.now() - retryObsStart)
            observeMs += extraObsMs
            totalObserveMs += extraObsMs
            if (image) {
              visualRetry = true
              const retried = await callDecision(image)
              res = retried.res
              fenceMoved = retried.fenceMoved
              stepDecideMs += res.latencyMs
              evaluated = evalConfidence(res)
            }
          }

          if (fenceMoved) {
            if (options.signal?.aborted) return finish('cancelled')
            const stopNow = stopHeard(false)
            if (stopNow) return finish('escalated', 'blocker', { code: stopNow.code, message: stopNow.message })
            if (staleRetries < 1) {
              staleRetries += 1
              continue
            }
            const { st, actChoice, tgt, validTarget } = evaluated
            const targetSource: 'ax' | 'ocr' | undefined = validTarget ? (ocrPoints.has(tgt.choice) ? 'ocr' : 'ax') : undefined
            steps.push({
              step, status: st.choice, ...(st.score !== undefined ? { statusScore: st.score } : {}),
              action: actChoice.choice, ...(actChoice.score !== undefined ? { actionScore: actChoice.score } : {}),
              ...(validTarget ? { targetRef: tgt.choice, targetSource } : {}), ...(tgt.score !== undefined ? { targetScore: tgt.score } : {}),
              executed: false, ...(frameHash ? { frameHash } : {}), ...(unchanged !== undefined ? { unchanged } : {}),
              ...(image ? { shotUsed: true } : {}), ...(visualRetry ? { visualRetry: true } : {}),
              ...(ocrFallback ? { ocrFallback: true, ...(ocrCached !== undefined ? { ocrCached } : {}) } : {}),
              timings: { observeMs, decideMs: stepDecideMs },
            })
            return finish('escalated', 'stale_decision', { step, message: 'window changed or stopped while decision call was in flight' })
          }

          const { st, actChoice, tgt, validTarget } = evaluated
          const targetSource: 'ax' | 'ocr' | undefined = validTarget ? (ocrPoints.has(tgt.choice) ? 'ocr' : 'ax') : undefined

          const record: DriveStepRecord = {
            step,
            status: st.choice,
            ...(st.score !== undefined ? { statusScore: st.score } : {}),
            action: actChoice.choice,
            ...(actChoice.score !== undefined ? { actionScore: actChoice.score } : {}),
            ...(validTarget ? { targetRef: tgt.choice, targetSource } : {}),
            ...(tgt.score !== undefined ? { targetScore: tgt.score } : {}),
            executed: false,
            ...(frameHash ? { frameHash } : {}),
            ...(unchanged !== undefined ? { unchanged } : {}),
            ...(image ? { shotUsed: true } : {}),
            ...(visualRetry ? { visualRetry: true } : {}),
            ...(ocrFallback ? { ocrFallback: true, ...(ocrCached !== undefined ? { ocrCached } : {}) } : {}),
            timings: { observeMs, decideMs: stepDecideMs },
          }
          steps.push(record)

          if (st.choice === 'done' && st.score !== undefined && st.score >= threshold) {
            return finish('done')
          }
          if (st.choice === 'needs_text' || st.choice === 'blocked' || st.choice === 'impossible') {
            return finish('escalated', st.choice, {
              step,
              ...(validTarget ? { targetRef: tgt.choice, targetSource } : {}),
              ...(st.score !== undefined ? { score: st.score } : {}),
            })
          }
          if (step === maxSteps) {
            return finish('max_steps')
          }
          if (st.choice !== 'continue' || st.score === undefined || st.score < threshold) {
            return finish('escalated', 'low_confidence', { step, field: 'status', choice: st.choice, score: st.score, threshold })
          }
          if (actChoice.choice === 'none' || actChoice.score === undefined || actChoice.score < threshold) {
            return finish('escalated', 'low_confidence', { step, field: 'action', choice: actChoice.choice, score: actChoice.score, threshold })
          }
          if (actChoice.choice === 'click' && (!validTarget || tgt.score === undefined || tgt.score < threshold)) {
            return finish('escalated', 'low_confidence', { step, field: 'target_ref', choice: tgt.choice, score: tgt.score, threshold })
          }

          const actStart = this.now()
          try {
            let actRes: ActResult
            if (actChoice.choice === 'click') {
              const ocrPoint = ocrPoints.get(tgt.choice)
              actRes = await this.act(caller, {
                act: 'click',
                window: info.window,
                target: ocrPoint ? { point: ocrPoint } : { ref: tgt.choice },
                method: ocrPoint ? 'event' : 'auto',
              })
            } else if (actChoice.choice === 'scroll_down' || actChoice.choice === 'scroll_up') {
              actRes = await this.act(caller, {
                act: 'scroll',
                window: info.window,
                dx: 0,
                dy: actChoice.choice === 'scroll_down' ? 5 : -5,
                method: 'event',
              })
            } else if (actChoice.choice === 'back') {
              actRes = await this.act(caller, {
                act: 'keys',
                window: info.window,
                keys: ['escape'],
                method: 'auto',
              })
            } else {
              return finish('escalated', 'low_confidence', { step, field: 'action', choice: actChoice.choice })
            }
            const dispatchMs = Math.max(0, this.now() - actStart)
            totalActMs += dispatchMs
            record.executed = true
            record.methodUsed = actRes.methodUsed
            record.effect = actRes.effect
            record.timings.dispatchMs = dispatchMs
            stepsExecuted += 1

            if (actRes.blockedBy) {
              return finish('escalated', 'blocker', { step, blockedBy: actRes.blockedBy })
            }
          } catch (error) {
            const dispatchMs = Math.max(0, this.now() - actStart)
            totalActMs += dispatchMs
            record.timings.dispatchMs = dispatchMs
            const refusal = error instanceof ScreenRefusal ? error.toJSON() : { code: 'failed', message: error instanceof Error ? error.message : String(error) }
            const reason: DriveEscalationReason = error instanceof ScreenRefusal && ['stopped', 'user_active', 'locked', 'dialog_open'].includes(error.code) ? 'blocker' : 'action_failed'
            return finish('escalated', reason, { step, error: refusal })
          }

          lastAx = axText
          if (frameHash) lastFrameHash = frameHash
          if (settleMs > 0) {
            const appStart = this.now()
            await pause(settleMs, options.signal)
            record.timings.appResponseMs = Math.max(0, this.now() - appStart)
          }
          break
        }
      }
      return finish('max_steps')
    } catch (error) {
      if (options.signal?.aborted) return finish('cancelled')
      if (!audited) {
        this.record('screen.drive', caller, {
          actionClass: this.actClass(info, false),
          ...(info.bundle ? { bundle: info.bundle } : {}),
          effect: 'refused',
          reason: error instanceof ScreenRefusal ? error.code : 'failed',
          detail: { window: info.window, stepsExecuted, totalMs: Math.max(0, this.now() - started), totalObserveMs, totalDecideMs, totalActMs },
        })
      }
      throw error
    } finally {
      if (stepsExecuted === 0) await this.giveBack(caller, lease)
    }
  }

  /** A window's accessibility tree as text with refs; for a page, an outline of what can be acted on. */
  async ax(caller: Caller, options: AxOptions): Promise<AxResult> {
    const { waitMs, gone, signal, ...query } = options
    const readQuery: AxTreeOptions = { ...query, agent: caller }
    if (gone !== undefined && typeof gone !== 'boolean') throw new ScreenRefusal('bad_request', 'gone must be a boolean')
    if (waitMs === undefined) {
      if (gone) throw new ScreenRefusal('bad_request', 'gone is a wait: give waitMs beside it, the time to wait for no match (0 looks once)')
      await this.authorize(caller, 'observe.ax', await this.windowInfo(query.window))
      const read = await this.readAx(readQuery)
      this.noteOutline(caller, readQuery, read)
      this.recordSeenRefs(caller, query.window, read.text)
      return read
    }
    waitBudget(waitMs)
    const filters = [query.query, query.exactName, query.role].filter(v => v !== undefined)
    if (!filters.length || filters.some(v => typeof v !== 'string' || !v.trim()) || query.skeleton) {
      throw new ScreenRefusal('bad_request', 'an AX wait needs a nonempty query, role or exactName without skeleton')
    }
    const outline = this.registry.cdpFor(query.window) && (query.window < 0 || !this.registry.ax)
    if (outline && (query.ref || query.menubar)) {
      throw new ScreenRefusal('bad_request', 'waiting for a CDP outline supports query, role and exactName')
    }
    // A page's outline holds controls, headings and labels only: text that is not in it was never there to go.
    if (outline && gone) throw new ScreenRefusal('bad_request', 'a gone wait needs the accessibility tree: the outline of a CDP page cannot show that text has gone')
    if (signal?.aborted) throw cancelledWait({ window: query.window, reads: 0, waitedMs: 0 })
    const authorized = await this.windowInfo(query.window)
    await this.authorize(caller, 'observe.ax', authorized)
    const start = this.now()
    const elapsed = () => Math.round(this.now() - start)
    // While the element is still there, a gone wait needs a line of it, not a page of matches on every look.
    const read: AxTreeOptions = { ...readQuery, fresh: true, ...(gone && query.maxBytes === undefined ? { maxBytes: GONE_READ_BYTES } : {}) }
    let reads = 0
    let seen = false   // a look of this wait found a match
    for (;;) {
      if (signal?.aborted) throw cancelledWait({ window: query.window, reads, waitedMs: elapsed() })
      const began = this.now()
      let result: AxResult | undefined
      let unread: ScreenRefusal | undefined
      let changed = false
      try {
        if (reads) {
          const current = await this.windowInfo(query.window)
          changed = current.bundle !== authorized.bundle || current.pid !== authorized.pid || current.systemChrome !== authorized.systemChrome
        }
        if (!changed) result = await this.readAx(read)
      } catch (error) {
        // A gone wait outlives a window it cannot read. Closed, the window took the element with it. Still listed,
        // it is closing or its app is not answering, which is not a read with no match: the next look may tell.
        // Every other refusal ends either wait at once, a locked screen among them.
        if (!gone || !(error instanceof ScreenRefusal) || error.code !== 'no_window') throw error
        if (await this.windowIsGone(query.window, authorized.bundle)) {
          return { window: query.window, text: '', refs: 0, truncated: false, gone: true, windowClosed: true, ...(seen ? {} : { neverSeen: true as const }), reads: reads + 1, waitedMs: elapsed() }
        }
        unread = error
      }
      if (changed) throw new ScreenRefusal('no_window', 'The target window changed during the AX wait.')
      reads++
      if (result?.sheetInParentWindow) throw new ScreenRefusal('no_window', 'Read the sheet in its parent window.', {
        detail: { window: query.window, sheetInParentWindow: result.sheetInParentWindow },
      })
      // Open surface headers, truncation notices and omitted rows can all produce text with no matches.
      const matched = result !== undefined && (outline ? result.text.trim() !== '' : result.refs > 0)
      if (!gone && result && matched && !result.cached) {
        this.recordSeenRefs(caller, query.window, result.text)
        return { ...result, reads, waitedMs: elapsed() }
      }
      seen ||= matched
      // Gone is said only by a read that could have found the element: fresh, not cut by bytes, nodes or time, and
      // with the window's page in it. A browser's window read without its page (`noPage`) lists nothing of the page,
      // so an element of the page is not in it whether it has gone or not: the wait goes on, and the next look asks
      // the app again.
      const whole = result !== undefined && !matched && !result.cached && !result.truncated && !result.timedOut && !result.noPage
      const left = waitMs - elapsed()
      // An element that was seen and is no longer listed has gone. One that never was may not have shown yet, as
      // right after the act that starts the work: the wait goes on looking for NEVER_SEEN_MS, or to the end of its
      // budget if that is sooner, before it says that it never saw one.
      const unseenFor = seen ? 0 : Math.min(left, NEVER_SEEN_MS - elapsed())
      if (gone && result && whole && unseenFor <= 0) return { ...result, gone: true, ...(seen ? {} : { neverSeen: true as const }), reads, waitedMs: elapsed() }
      // The last look is taken when the time is up, so a slow read's long rest costs none of the budget.
      if (left > 0) { await pause(Math.min(left, restAfter(this.now() - began), ...(gone && unseenFor > 0 ? [unseenFor] : [])), signal); continue }
      // Why the last read had no page in it, where it had none: that is not the same as nothing having matched.
      const pageless = result?.noPage
      const detail = { window: query.window, reads, waitedMs: elapsed(), ...(result ? { truncated: result.truncated } : {}), ...(pageless ? { noPage: pageless } : {}) }
      // A read is of what is in view. Where the last one left elements outside it, no match is not absence: the
      // count says so, as it does on a read, and the words name the wait that looks there too. Only a read of what
      // is in view counts any, so the count is also the word that this wait did not look there.
      const outside = result?.offscreen ?? 0
      if (!gone) throw new ScreenRefusal('timeout', 'No matching element appeared within the AX wait budget.' + (pageless ? ` The last read had no page in it: ${withoutPage(pageless)}.` : '')
        + (outside ? ` The last read was of the visible part of the window, and elements lie outside it (offscreen: ${outside}): the same wait with offscreen looks there too.` : ''), { retryable: true, detail: { ...detail, ...(outside ? { offscreen: outside } : {}) } })
      if (!result) throw new ScreenRefusal('timeout', `Window ${query.window} is still listed but could not be read when the AX wait budget ended, so the wait cannot tell: ${unread?.message}`, {
        retryable: true, detail: { ...detail, reason: unread?.code },
      })
      // A read without its page ends the wait as a window that cannot be read does: it cannot tell. Whether the same
      // wait may tell is the reason's to say: a page just asked for may come, one that is hidden does not.
      if (!matched && pageless) throw new ScreenRefusal('timeout', `Window ${query.window} was read without its page when the AX wait budget ended, so the wait cannot tell whether the element is gone: ${withoutPage(pageless)}.`, {
        retryable: pageless.retryable, detail: { ...detail, reason: pageless.reason },
      })
      if (!matched) throw new ScreenRefusal('timeout', 'The last read found no match, but it was cached, cut short or timed out and cannot show that it is gone. Give ref to read a smaller part, or raise maxBytes.', {
        retryable: true, detail: { ...detail, ...(result.cached ? { cached: true } : {}), ...(result.timedOut ? { timedOut: true } : {}) },
      })
      // What stayed, so the caller need not read again to see it. A widget collapsed to a line is listed all the
      // same, so the wait does not call it gone: the refusal says that it may only look so. One that the app reports
      // with no size at all is not listed by a read, and does count as gone.
      const lines = matchLines(result.text, result.refs)
      const hidden = !result.truncated && lines.length >= result.refs && lines.every(collapsed)
      throw new ScreenRefusal('timeout', 'A matching element was still there when the AX wait budget ended.' + (hidden ? ' What is left is at most one point high or wide, so it may be hidden rather than removed.' : ''), {
        retryable: true, detail: { ...detail, matches: result.refs, still: firstLines(lines), ...(hidden ? { collapsed: true } : {}) },
      })
    }
  }

  /**
   * Whether a window has closed, by a fresh look past the cache. Only the helper saying there is no such window, or
   * a list of its own without it, counts. Any other refusal is thrown: it is not an answer.
   */
  private async windowIsGone(window: number, bundle?: string): Promise<boolean> {
    this.windowCache.delete(window)
    try {
      if (await this.helperWindow(window)) return false
      // A helper without the one-window op: its list answers.
      return !(await this.requireHelper().windows(bundle ? { ownerBundle: bundle } : {})).some(w => w.window === window)
    } catch (error) {
      if (error instanceof ScreenRefusal && error.code === 'no_window') return true
      throw error
    }
  }

  private async readAx(options: AxTreeOptions): Promise<AxResult> {
    if (options.in !== undefined && options.in !== 'web') throw new ScreenRefusal('bad_request', 'in takes "web": only what is inside the window\'s web page')
    const page = this.registry.cdpFor(options.window)
    if (page && (options.window < 0 || !this.registry.ax)) {
      // The outline of an attached page is of the page alone and of all of it, in view or not: `in` and `offscreen` already hold.
      if (options.full) throw new ScreenRefusal('bad_request', 'full reads a native window. A page attached over DevTools has an outline only, its labels cut at 80 characters: read the page text with desktop_cdp')
      // A page has no refs, no menu bar and no skeleton: saying so beats an answer to another question.
      const none = options.ref !== undefined ? 'ref: a page read lists elements with their place and gives no refs'
        : options.menubar ? 'menubar: a page has no menu bar' : options.skeleton ? 'skeleton: a page read has none' : undefined
      if (none) throw new ScreenRefusal('bad_request', `a page read does not take ${none}. Narrow it with query, role or exactName, and size it with maxBytes`)
      const read = await page.outline({ query: options.query, role: options.role, exactName: options.exactName, maxBytes: options.maxBytes })
      // What the text says, as the read of a window says it: how many elements are listed (`refs`: a line of a page
      // has no ref to give, and is counted all the same) and how many matched and did not fit (`omitted`).
      const left = read.total - read.shown
      return { window: options.window, text: read.text, refs: read.shown, truncated: read.truncated, ...(read.clipped ? { clipped: read.clipped } : {}), ...(left > 0 ? { omitted: left } : {}) }
    }
    if (!this.registry.ax) throw new ScreenRefusal('unavailable', 'no ax backend is registered')
    const reply = await this.registry.ax.tree(options)
    const parent = reply.raw.sheet_in_parent_window
    // A helper from before `clipped` cut the same texts without counting them.
    const clipped = reply.clipped ?? countCutTexts(reply.text)
    // The element a ref names has the read's bytes for each text. The only match of a search has a small fixed size.
    const element = axElement(reply.raw.element, options.ref ? axByteLimit(options) : Math.min(axByteLimit(options), AX_ONLY_MATCH_BYTES))
    return {
      ...(Number.isInteger(parent) && parent > 0 && parent !== options.window ? { sheetInParentWindow: parent } : {}),
      window: options.window, text: reply.text, refs: reply.refs, truncated: reply.truncated,
      ...(clipped > 0 ? { clipped } : {}), ...(reply.offscreen ? { offscreen: reply.offscreen } : {}), ...(reply.noPage ? { noPage: reply.noPage } : {}),
      ...(element ? { element } : {}),
      ...(typeof reply.raw.cached === 'boolean' ? { cached: reply.raw.cached } : {}),
      // What the read cost. A reply from the helper's cache says neither, and a helper from before `visited` only its time.
      ...(wholeNumber(reply.raw.ms) ? { ms: reply.raw.ms } : {}), ...(wholeNumber(reply.raw.visited) ? { visited: reply.raw.visited } : {}),
      ...(reply.raw.timed_out === true ? { timedOut: true } : {}),
      ...(Number(reply.raw.omitted) > 0 ? { omitted: Number(reply.raw.omitted) } : {}),
      ...(reply.generation !== undefined ? { generation: reply.generation } : {}), ...(reply.uniqueRef ? { uniqueRef: reply.uniqueRef } : {}),
      // The dialog a read of the menu bar names: a caller that presses a command by its ref has it from here.
      ...(reply.blockedBy ? { blockedBy: reply.blockedBy } : {}),
      ...(reply.url ? { url: reply.url } : {}),
    }
  }

  /**
   * Records the authorized AX ref identities this caller just observed in `window`, bounded per caller/window.
   * Only refs the caller was legitimately shown are kept, so auto-re-resolve never leaks unseen tree text.
   */
  private recordSeenRefs(caller: Caller, window: number, text: string): void {
    if (!text) return
    const key = `${caller.id}\n${window}`
    let map = this.seenRefs.get(key)
    if (!map) {
      map = new Map()
      this.seenRefs.set(key, map)
      if (this.seenRefs.size > 200) {
        const oldest = this.seenRefs.keys().next().value
        if (oldest !== undefined) this.seenRefs.delete(oldest)
      }
    }
    for (const node of parseAxText(text)) {
      if (!node.ref || !node.role) continue
      const secure = normaliseRole(node.role) === 'securetextfield'
      map.set(node.ref, {
        role: node.role,
        label: node.label,
        ...(node.titleBar ? { titleBar: true } : {}),
        ...(secure ? { secure: true } : {}),
      })
      if (map.size > 600) {
        const first = map.keys().next().value
        if (first !== undefined) map.delete(first)
      }
    }
  }

  /**
   * Safe stale-ref auto-re-resolve after a DOM re-render: recovers ONLY when the first action was definitely unsent,
   * the ref did not suffer identity drift, no explicit generation fence or target policy applies, the caller may
   * read AX without prompting, and a fresh whole in-view read finds one unique new ref matching `(role, label)`.
   */
  private async tryReResolveStaleRef(
    caller: Caller,
    info: WindowInfo,
    oldRef: string,
    error: unknown,
    options: { pinnedGeneration?: boolean; hint?: { role?: string; label?: string } } = {},
  ): Promise<{ ref: string; role: string; label: string } | undefined> {
    if (options.pinnedGeneration || this.policy.requiresFacts) return undefined
    if (!(error instanceof ScreenRefusal) || error.code !== 'stale_ref') return undefined
    if (sentBefore(error)) return undefined
    // Never silently re-resolve when the element itself mutated its role or label in place.
    if (/changed since it was read|was .* and is now /i.test(error.message)) return undefined
    const ax = this.registry.ax
    if (!ax || info.window < 0) return undefined
    const verdict = this.policy.evaluate({
      caller, actionClass: 'observe.ax', bundle: info.bundle, ...unidentified(info),
      ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false,
    })
    if (verdict.effect !== 'allow') return undefined
    const seen = this.seenRefs.get(`${caller.id}\n${info.window}`)?.get(oldRef)
    const role = seen?.role ?? options.hint?.role
    const label = seen?.label ?? options.hint?.label
    if (!role || !label || !label.trim()) return undefined
    if (seen?.titleBar || seen?.secure || normaliseRole(role) === 'securetextfield') return undefined
    let hit: { ref: string } | { gone: true } | undefined
    try {
      hit = await ax.again(info.window, role, label, { inViewOnly: true })
    } catch { return undefined }
    if (!hit || !('ref' in hit) || hit.ref === oldRef) return undefined
    this.seenRefs.get(`${caller.id}\n${info.window}`)?.set(hit.ref, { role, label })
    return { ref: hit.ref, role, label }
  }

  /** A read as the comparison of two outlines takes it (outline-diff.ts). */
  private outlineOf(window: number, read: AxResult): OutlineRead {
    const page = this.registry.cdpFor(window) !== undefined && (window < 0 || !this.registry.ax)
    return {
      text: read.text, ...(page ? { page } : {}), ...(read.generation !== undefined ? { generation: read.generation } : {}),
      ...(read.truncated || read.timedOut || read.noPage ? { cut: true } : {}),
    }
  }

  /** Keeps `read` as the outline `caller` was last given of `window`, in place of the one kept before. */
  private keepOutline(caller: Caller, window: number, read: OutlineRead, view: OutlineView): void {
    const kept = this.outlines.get(caller.id) ?? new Map<number, KeptOutline>()
    // The newest is last, of the callers as of one caller's windows, so the first is the one that was given an
    // outline longest ago: that one goes.
    this.outlines.delete(caller.id)
    this.outlines.set(caller.id, kept)
    kept.delete(window)
    kept.set(window, { read, view, at: this.now() })
    if (kept.size > OUTLINES_PER_CALLER) kept.delete(kept.keys().next().value!)
    if (this.outlines.size > OUTLINE_CALLERS) this.outlines.delete(this.outlines.keys().next().value!)
  }

  /** Forgets the outline a caller was given of `window`. A caller that has none left is not one of the callers kept. */
  private dropOutline(callerId: string, window: number): void {
    const kept = this.outlines.get(callerId)
    if (kept?.delete(window) && !kept.size) this.outlines.delete(callerId)
  }

  /**
   * A caller's own read of a whole window is the outline its next `changed` block is compared with. A read that was
   * narrowed (a query, a role, a name, a ref, a skeleton, the menu bar) lists something else and is not one. Neither
   * is a read that ran out of time or that lacks the page of a browser's window: what it does not list would all
   * be new to the next one.
   */
  private noteOutline(caller: Caller, query: AxTreeOptions, read: AxResult): void {
    const narrowed = [query.query, query.role, query.exactName, query.ref].some(filter => filter !== undefined) || query.skeleton === true || query.menubar === true
    if (narrowed || read.sheetInParentWindow !== undefined || read.timedOut || read.noPage) return
    this.keepOutline(caller, query.window, this.outlineOf(query.window, read), {
      ...(query.offscreen !== undefined ? { offscreen: query.offscreen } : {}), ...(query.in !== undefined ? { in: query.in } : {}),
      ...(query.full !== undefined ? { full: query.full } : {}), ...(query.maxBytes !== undefined ? { maxBytes: query.maxBytes } : {}),
      ...(query.maxDepth !== undefined ? { maxDepth: query.maxDepth } : {}), ...(query.inline !== undefined ? { inline: query.inline } : {}),
    })
  }

  /**
   * For an act, an intent or a batch that is to say what changed (`changed: true`): called before it starts, this
   * answers with the function that makes the block once the call is done, for the window the call went to. Undefined
   * when no block was asked for. `changedBytes` and `changedMs` are checked either way.
   *
   * The block says how the window's outline differs from the last one this caller was given: its own read of the
   * whole window (`ax` with no query, role, name, ref, skeleton or menu bar), or the read of an earlier block. It is
   * read once, after the call, with the options of that earlier read, so that the two list the same view. Nothing
   * is read before the call but the list of windows, which tells afterwards which ones are new.
   *
   * To policy the read is a read of the tree like any other (`observe.ax`, decided for this caller and this window,
   * with its `policy.decision` line), with one difference: nobody is asked. Where a read would need a person's yes
   * the block is `error`, since a call that is done does not wait for an answer about what it changed. A yes given
   * to a read of the tree earlier in the same intent (`approved`) still holds. It takes no lease and never the
   * foreground. Whatever goes wrong comes back as `error`, never as a refusal: the answer of the call stands.
   */
  async watchChanged(caller: Caller, asked: { changed?: unknown; changedBytes?: unknown; changedMs?: unknown }): Promise<((window: number, approved?: Set<ActionClass>) => Promise<Changed>) | undefined> {
    const cap = (value: unknown, name: string, least: number, most: number, usual: number): number => {
      if (value === undefined) return usual
      if (typeof value !== 'number' || !Number.isInteger(value) || value < least || value > most) throw new ScreenRefusal('bad_request', `${name} is a whole number from ${least} to ${most}`, { sent: false })
      return value
    }
    if (asked.changed !== undefined && typeof asked.changed !== 'boolean') throw new ScreenRefusal('bad_request', 'changed is true or false', { sent: false })
    const bytes = cap(asked.changedBytes, 'changedBytes', CHANGED_BYTES_MIN, CHANGED_BYTES_MAX, CHANGED_BYTES)
    const ms = cap(asked.changedMs, 'changedMs', CHANGED_MS_MIN, CHANGED_MS_MAX, CHANGED_MS)
    if (asked.changed !== true) return undefined
    const before = await this.windowsBefore(caller)
    return (window, approved) => this.changedAfter(caller, window, { bytes, ms }, before, approved)
  }

  /**
   * The helper's windows as they are listed before a call that is to say what changed. Undefined where there is no
   * helper, where it does not answer, where this caller is stopped, or where it may not list windows without
   * someone being asked: the block then names no window that opened.
   */
  private async windowsBefore(caller: Caller): Promise<WindowInfo[] | undefined> {
    const helper = this.registry.helper
    if (!helper) return undefined
    try {
      // A caller that is stopped is refused the call itself, so nothing is listed for it.
      this.refuseStopped(caller)
      await this.authorize(caller, 'observe.metadata', undefined, 'List the windows before an act, to say afterwards which ones opened', undefined, undefined, () => {
        throw new ScreenRefusal('approval_unavailable', 'a list of windows needs approval, and nobody is asked for what changed after an act')
      })
      return await helper.windows()
    } catch { return undefined }
  }

  private async changedAfter(caller: Caller, window: number, caps: { bytes: number; ms: number }, before: WindowInfo[] | undefined, approved?: Set<ActionClass>): Promise<Changed> {
    const began = this.now()
    // A front this caller holds is not kept for the look: the look ends where that hold would, and renews nothing.
    const hold = this.leases.holds('foreground', caller.id) ? this.leases.remaining('foreground') : undefined
    const until = began + Math.min(caps.ms, hold ?? caps.ms)
    const left = (): number => until - this.now()
    // What a read is given: less than what is left, so that what it had read when its time ran out still arrives.
    const readMs = (): number => Math.max(1, Math.floor(left() - Math.min(CHANGED_REPLY_MS, left() / 2)))
    const lines: ChangedLines = { lookedMs: 0 }
    // Once the block is made, a read that comes back late changes neither the block nor the outline that is kept.
    let open = true
    let failed: unknown
    const look = async (): Promise<void> => {
      const info = await this.windowInfo(window)
      const name = info.app ?? info.title ?? `window ${window}`
      await this.authorize(caller, 'observe.ax', info, `Read what changed in ${name} after an act`, undefined, approved, () => {
        if (!approved?.has('observe.ax')) throw new ScreenRefusal('approval_unavailable', `a read of ${name} needs approval, and nobody is asked for what changed after an act. A read of your own asks`)
      })
      const kept = this.outlines.get(caller.id)?.get(window)
      const read = await this.readAx({ window, ...kept?.view, fresh: true, agent: caller, maxMs: readMs() })
      if (!open) return
      if (read.sheetInParentWindow !== undefined) throw new ScreenRefusal('no_window', `window ${window} is a sheet, and its controls are read in its parent window ${read.sheetInParentWindow}`)
      const now = this.outlineOf(window, read)
      Object.assign(lines, diffOutlines(kept?.read, now))
      if (kept) lines.sinceMs = Math.max(0, Math.round(began - kept.at))
      if (kept?.read.cut || read.truncated || read.noPage) lines.more = true
      if (read.timedOut) lines.timedOut = true
      // The next block is compared with this read, unless it stopped part-way or lacks its page: then with the one before.
      else if (!read.noPage) this.keepOutline(caller, window, now, kept?.view ?? {})
      if (before && window >= 0) await this.openedAfter(caller, info, before, lines, () => open, readMs).catch(() => {})
    }
    // With no time left nothing is begun: not the read, and not the question to policy that comes before it.
    if (left() <= 0 || await within(left(), look().catch(error => { if (open) failed = error })) === TIMED_OUT) lines.timedOut = true
    open = false
    if (failed !== undefined) {
      const refused = failed instanceof ScreenRefusal ? failed : undefined
      // A window that is gone has no outline to compare the next read with.
      if (refused?.code === 'no_window') this.dropOutline(caller.id, window)
      return fitChanged({ error: { code: refused?.code ?? 'failed', message: failed instanceof Error ? failed.message : String(failed) } }, caps.bytes)
    }
    const { appeared, gone, updated, windows, focus, sinceMs, more, timedOut, replaced } = lines
    return fitChanged({
      ...(appeared ? { appeared } : {}), ...(gone ? { gone } : {}), ...(updated ? { updated } : {}), ...(windows?.length ? { windows } : {}),
      ...(focus !== undefined ? { focus } : {}), ...(sinceMs !== undefined ? { sinceMs } : {}), lookedMs: Math.max(0, Math.round(this.now() - began)),
      ...(more ? { more } : {}), ...(timedOut ? { timedOut } : {}), ...(replaced ? { replaced } : {}),
    }, caps.bytes)
  }

  /**
   * The windows of the same app that are listed now and were not before the call, as `$new` tells them
   * (`openedSince`), into `lines.windows`. Each is decided for itself, as a read of it by this caller would be and
   * with nobody asked, before anything of it is given: its title and its first lines where the read is allowed,
   * and where it is not, its number and the code of the refusal. A yes given for the window that was acted in is
   * no yes for another.
   */
  private async openedAfter(caller: Caller, info: WindowInfo, before: WindowInfo[], lines: ChangedLines, open: () => boolean, readMs: () => number): Promise<void> {
    const opened = openedSince({ owner: info, windows: before }, await this.ownerWindows(info)).filter(w => w.window !== info.window)
    if (!open() || !opened.length) return
    const listed: OpenedWindow[] = lines.windows = []
    if (opened.length > OPENED_WINDOWS) lines.more = true
    for (const w of opened.slice(0, OPENED_WINDOWS)) {
      const name = w.app ?? w.title ?? `window ${w.window}`
      try {
        await this.authorize(caller, 'observe.ax', w, `Read window ${w.window} of ${name}, which opened after an act`, undefined, undefined, () => {
          throw new ScreenRefusal('approval_unavailable', `a read of ${name} needs approval, and nobody is asked for what changed after an act`)
        })
      } catch (error) {
        if (!open()) return
        listed.push({ window: w.window, reason: error instanceof ScreenRefusal ? error.code : 'failed' })
        continue
      }
      if (!open()) return
      const entry: { window: number; title: string; lines?: string[] } = { window: w.window, title: shownTitle(w.title ?? '') }
      listed.push(entry)
      try {
        const read = await this.readAx({ window: w.window, fresh: true, maxBytes: OPENED_BYTES, agent: caller, maxMs: readMs() })
        if (!open()) return
        const first = read.sheetInParentWindow === undefined ? topLines(this.outlineOf(w.window, read), OPENED_LINES) : []
        if (first.length) entry.lines = first
      } catch { /* Its number and title stand: it may have closed again, or have no tree to read. */ }
    }
  }

  // Postconditions use fresh observations under the caller's policy. Never infer absence from a cached,
  // incomplete or failed read, or from a helper failure hidden by a still-connected CDP page.
  private async ownerWindows(info: WindowInfo): Promise<WindowInfo[]> {
    if (info.window < 0) return this.pageWindows()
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
   * Listing never grants input permission. Recheck the live owner and geometry after taking the lease.
   *
   * The window bound is the one new window that stays (`windowsThatStay`, as `open` waits out a splash screen): a
   * window that opened and went again is passed over, and one still changing size is looked at again. Two or more
   * that stay are refused with their numbers, titles and sizes. Once bound, the same window is the answer for
   * every later call, whatever else has opened since.
   *
   * `waitMs` is the wait for the window to show. Binding it takes longer than that: it is watched for
   * `openSettleMs`, then taken. A caller that goes on to wait for something in the window with what is left of the
   * same `waitMs` passes `took`, and gets back in `bindingMs` the part that was the binding's own and is not to be
   * charged to that wait.
   *
   * No watch is set for an act in the menu bar's window: what is watched for is a new window of the window's own
   * app, and none comes after an act there. That window is told as the helper tells it (`StatusBar.isMenuBar`
   * starts so): system chrome whose owner is named Window Server, with a bundle id or with none. It is refused
   * here, before the act, with the way to a status item's menu in the sentence. That is said to a caller who may
   * know of the window, by the test of every listing: where policy hides its owner or system chrome is switched
   * off, the call is answered as for any other window, and no word says what the window is. */
  async watchOpened(caller: Caller, window: number, options: { foreground?: boolean; sensitive?: boolean } = {}): Promise<(waitMs?: number, took?: { bindingMs?: number }) => Promise<WindowInfo>> {
    this.refuseStopped(caller)
    await this.authorize(caller, 'observe.metadata')
    const info = await this.windowInfo(window)
    if (info.systemChrome === true && info.app === 'Window Server' && this.systemChrome && this.policy.access(info.bundle) !== 'hidden') {
      throw new ScreenRefusal('no_window', `Window ${window} is the menu bar's: "$new" watches for a new window of the window's own app, and none comes after an act there. Nothing was sent. For a status item's menu, press the item, read the same window with desktop_ax, ref set to the status item and fresh: true, and press the menu entry by its own ref.`,
        { detail: { reason: 'menu_bar', window } })
    }
    if (window < 0 || !info.bundle || this.policy.access(info.bundle) === 'hidden') throw new ScreenRefusal('no_window', 'A new window needs a visible native owner.')
    await this.authorize(caller, this.actClass(info, options.foreground === true, options.sensitive), info, 'Open a window from ' + window)
    // Do not include windows someone else opened while we waited for the parent.
    const openingLease = await this.lease(caller, window)
    const before = await this.snapshot(info)
    let bound: WindowInfo | undefined
    const candidates = async () => {
      // A stop ends the lease this wait rests on: the wait is told that stop, not that a lease went.
      if (this.leases.get(window) !== openingLease) throw this.explain(caller, new ScreenRefusal('not_held', 'The opening window lease ended.'), openingLease)
      const { owner, windows } = await this.snapshot(info)
      if (changed(before.owner.generation, owner.generation)) throw new ScreenRefusal('stale_generation', 'The opening window changed generation.')
      return openedSince(before, windows)
    }
    const check = (expected: WindowInfo, actual: WindowInfo) => {
      if (actual.window !== expected.window || !sameOwner(expected, actual)) throw new ScreenRefusal('no_window', 'The newly opened window changed owner or was replaced.')
      if (changed(expected.generation, actual.generation) || expected.frame.width !== actual.frame.width || expected.frame.height !== actual.frame.height) {
        throw new ScreenRefusal('stale_generation', `The newly opened window changed generation or size: now ${namedWindows([actual])}.`, { detail: { candidates: candidatesOf([actual]) } })
      }
      // Older helpers list the full ID. Current helpers display a shortened name. The helper still arbitrates the lease.
      if ('heldBy' in actual && actual.heldBy && actual.heldBy !== caller.id && actual.heldBy !== listedAs(caller)) throw new ScreenRefusal('busy', 'Another caller holds the newly opened window.')
    }
    const settleMs = Math.max(0, this.options.openSettleMs ?? OPEN_SETTLE_MS)
    /** The window to bind: the one bound before while it is listed, else the one new window that stays. `shownMs` is how long it took to show. */
    const find = async (budget: number): Promise<{ child: WindowInfo; shownMs: number }> => {
      if (bound) {
        // One look: a window that was bound and is not listed has closed, and waiting does not bring it back.
        const window = bound.window, from = performance.now()
        const listed = await candidates()
        const still = listed.find(w => w.window === window)
        if (!still) throw new ScreenRefusal('no_window', `The new window bound before (${window}) is gone.${listed.length ? ` New since: ${namedWindows(listed)}.` : ''}`,
          { detail: { window, waitedMs: Math.round(performance.now() - from), ...(listed.length ? { candidates: candidatesOf(listed) } : {}) } })
        return { child: still, shownMs: 0 }
      }
      const { windows, steady, gone, waitedMs, shownMs } = await windowsThatStay(candidates, budget, settleMs, 100)
      const detail = { matches: windows.length, windows: windows.map(w => w.window), waitedMs }
      if (!windows.length) throw new ScreenRefusal('timeout', gone.length ? `No new window stayed for the owner: ${gone.join(', ')} showed and went.` : 'No new window appeared for the owner.',
        { detail: { ...detail, ...(gone.length ? { gone } : {}) } })
      if (!steady) throw new ScreenRefusal('timeout', `New windows were still changing when the wait ended: ${namedWindows(windows)}. Use a window number once they settle.`,
        { detail: { ...detail, candidates: candidatesOf(windows), settling: true } })
      if (windows.length > 1) throw new ScreenRefusal('stale_ref', `${windows.length} new windows stayed where one was expected: ${namedWindows(windows)}. Use the number of the one you mean.`,
        { detail: { ...detail, candidates: candidatesOf(windows) } })
      return { child: windows[0]!, shownMs: shownMs ?? waitedMs }
    }
    return async (waitMs, took) => {
      const start = performance.now()
      const { child, shownMs } = await find(waitBudget(waitMs))
      check(bound ?? child, child)
      const lease = await this.lease(caller, child.window, 0)
      try {
        const again = await candidates()
        const same = again.find(w => w.window === child.window)
        // Before it is bound the window has to be the only new one still; afterwards another may open beside it.
        if (!same || (!bound && again.length !== 1)) throw new ScreenRefusal('stale_ref', `The set of new windows changed during acquisition${again.length ? `: now ${namedWindows(again)}` : ''}.`,
          { detail: { matches: again.length, ...(again.length ? { candidates: candidatesOf(again) } : {}) } })
        check(child, same)
        const live = await this.helperWindow(child.window) ?? same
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
        if (this.leases.get(child.window) !== lease || this.leases.get(window) !== openingLease) throw this.explain(caller, new ScreenRefusal('not_held', 'The new window lease ended.'), lease, openingLease)
        const resolved = { ...live, generation }
        if (bound) check(bound, resolved)
        bound = resolved
        this.windowCache.set(child.window, { info: resolved, at: this.now() })
        // Everything after the window showed was the binding's own time, not the wait for it.
        if (took) took.bindingMs = Math.max(0, Math.round(performance.now() - start - shownMs))
        return resolved
      } catch (error) {
        await this.giveBack(caller, lease)
        throw error
      }
    }
  }

  /**
   * One fresh look for an `expect.ax`. A read that settles nothing says which kind it was. A read that left part of
   * the window out (rows of a long table it did not list, or a text cut at the size limit) still shows what it
   * found: that is `cut`, and only what the read cannot show (that an element is gone, or after a cut text that it is
   * the only one) is left open.
   *
   * The look is at what is in view. Where that shows nothing of the element and says it left elements outside the
   * visible part of the window, the element may only have scrolled out of view, so the look goes on past it, once:
   * a button a press scrolled away is not gone, and a row out of view has a state to read. Only a whole first read
   * counts, as for a named target (leftOutOfView), and only a helper that reads past the view counts what it left.
   * `beyond` starts there: the act's target was found out of view and stayed there.
   */
  private async observeAx(info: WindowInfo, query: NonNullable<Expectation['ax']>, ref?: string, beyond = false): Promise<AxLook> {
    const ax = this.registry.ax
    if (!ax || info.window < 0) return { unread: 'not_native' }
    const { exactName, nameContains, role } = query
    const read = (past: boolean) => ax.tree({
      window: info.window, fresh: true, exactName,
      ...(nameContains ? { query: nameContains } : {}),
      role, ref, maxBytes: 65536, ...(past ? { offscreen: true } : {}),
    })
    const unread = (tree: AxTreeReply): AxLook | undefined => {
      // A sheet's controls are listed in its parent window: its own read is empty, and marked cut so that it proves nothing.
      const sheet = tree.raw.sheet_in_parent_window
      if (sheet) return { unread: 'sheet_in_parent_window', ...(Number.isInteger(sheet) ? { sheet } : {}) }
      if (tree.window !== info.window) return { unread: 'another_window' }
      if (tree.raw.cached) return { unread: 'cached' }
      if (tree.raw.timed_out) return { unread: 'timed_out' }
      return undefined
    }
    let tree = await read(beyond)
    let settlesNothing = unread(tree)
    if (settlesNothing) return settlesNothing
    if (!beyond && tree.refs === 0 && tree.offscreen && !tree.truncated) {
      tree = await read(true)
      settlesNothing = unread(tree)
      if (settlesNothing) return settlesNothing
    }
    const nodes = parseAxText(tree.text)
    if (!Number.isInteger(tree.raw.refs) || tree.refs < 0 || nodes.length < tree.refs) return { unread: 'unreadable' }
    const omitted = Number(tree.raw.omitted) > 0 ? Number(tree.raw.omitted) : 0
    const partial = {
      ...(tree.truncated ? { cut: 'truncated' as const } : omitted ? { cut: 'omitted' as const } : {}), ...(omitted ? { omitted } : {}),
      ...(tree.noPage ? { noPage: tree.noPage } : {}),
    }
    const unique = ref ?? (nameContains ? undefined : tree.uniqueRef)
    const needle = nameContains?.trim().toLowerCase()
    const matches = nodes.filter(n => unique ? n.ref === unique :
      (!role || normaliseRole(n.role) === normaliseRole(role))
      && (!exactName || n.label === exactName)
      && (!needle || n.label.toLowerCase().includes(needle) || (n.value !== undefined && n.value.toLowerCase().includes(needle))))
    // The native exact-name filter also matches folded punctuation and AX subroles.
    if (!matches.length && !needle && (tree.refs || ref)) return { unread: ref ? 'unreadable' : 'inexact_match' }
    // Found, and all of it outside the visible part of the window: said beside the verdict, which holds either way.
    const away = matches.length > 0 && matches.every(n => n.offscreen) ? { offscreen: true as const } : {}
    // A cut text may have lost another match: the one it kept is there, and is not known to be the one meant. Nor is
    // the one found in a browser's window whose page the read does not hold.
    if (matches.length !== 1 || tree.truncated || tree.noPage) return { matches: matches.length, ...partial, ...away }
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
      if (full.raw.cached) return { unread: 'cached' }
      if (full.raw.timed_out) return { unread: 'timed_out' }
      if (full.generation !== tree.generation || full.window !== info.window) return { unread: 'changed_under_read' }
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
    return { matches: 1, ref: node.ref, generation: tree.generation, value, focused, selected, ...partial, ...away }
  }

  /** Reads the active URL of a browser window: from CDP when attached, else from AXWebArea/address bar. */
  private async observeWindowUrl(info: WindowInfo): Promise<string | undefined> {
    const page = this.registry.cdpFor(info.window)
    if (page) {
      try {
        const pi = await page.pageInfo()
        if (pi.url) return pi.url
      } catch { /* fall through to AX */ }
    }
    const ax = this.registry.ax
    if (!ax || info.window < 0) return undefined
    try {
      const reply = await ax.tree({ window: info.window, fresh: true, role: 'AXWebArea', maxBytes: 8192 })
      if (reply.url) return reply.url
      // Fallback for older helpers or mock helpers: inspect address bar textfield or webarea value/label if URL-like.
      const bar = await ax.tree({ window: info.window, fresh: true, role: 'AXTextField', maxBytes: 8192 })
      if (bar.url) return bar.url
      for (const node of parseAxText(bar.text)) {
        const candidate = node.value?.trim()
        if (!candidate) continue
        const looksUrl = /^https?:\/\//i.test(candidate)
        const addressBarLabel = /\b(address|url|location|smart search)\b/i.test(node.label) && !/\b(email|e-mail|mail|street|home|shipping|billing|postal|ip)\b/i.test(node.label)
        if (looksUrl || (addressBarLabel && /[a-z0-9-]+\.[a-z]{2,}/i.test(candidate))) {
          return candidate
        }
      }
    } catch { /* unavailable */ }
    return undefined
  }

  /** Checks whether an open dialog/sheet/popover/JS dialog is visible (and optionally contains `want` text). */
  private async observeWindowDialog(info: WindowInfo, before: OwnerSnapshot | undefined, after: WindowInfo[] | undefined, want: boolean | string): Promise<{ verdict: Verdict; reason?: string }> {
    const needle = typeof want === 'string' ? want.trim().toLowerCase() : undefined
    const page = this.registry.cdpFor(info.window)
    const jsDialog = page?.dialog
    let foundAny = false
    let matchedText = false
    if (jsDialog) {
      foundAny = true
      if (!needle || (jsDialog.message && jsDialog.message.toLowerCase().includes(needle))) matchedText = true
    }
    if (before && after) {
      for (const w of openedSince(before, after)) {
        foundAny = true
        if (!needle || (w.title && w.title.toLowerCase().includes(needle))) matchedText = true
      }
    }
    const ax = this.registry.ax
    let incomplete = false
    if (ax && info.window >= 0) {
      try {
        const reply = await ax.tree({ window: info.window, fresh: true, maxBytes: 32768 })
        if (reply.truncated || reply.raw.timed_out || reply.raw.cached) incomplete = true
        const nodes = parseAxText(reply.text)
        const dialogRoles = new Set(['dialog', 'sheet', 'systemdialog', 'alert', 'popover'])
        const dialogNodes = nodes.filter(n => dialogRoles.has(normaliseRole(n.role)) || n.surface === 'dialog' || n.surface === 'sheet' || n.surface === 'popover')
        if (dialogNodes.length) {
          foundAny = true
          if (!needle || dialogNodes.some(n => n.label.toLowerCase().includes(needle) || (n.value?.toLowerCase().includes(needle) ?? false))) {
            matchedText = true
          }
        }
      } catch { incomplete = true }
    }
    if (typeof want === 'string') return { verdict: matchedText ? 'verified' : 'failed' }
    if (want === true) return { verdict: foundAny ? 'verified' : 'failed' }
    // want === false: absence requires a complete read.
    if (foundAny) return { verdict: 'failed' }
    return incomplete ? { verdict: 'inconclusive', reason: 'truncated' } : { verdict: 'verified' }
  }

  /** Checks whether a visible heading matching `heading` (case-insensitive substring) is present. */
  private async observeHeading(info: WindowInfo, heading: string): Promise<{ verdict: Verdict; matches?: number; ref?: string; reason?: string }> {
    const needle = heading.trim().toLowerCase()
    const page = this.registry.cdpFor(info.window)
    if (page && (info.window < 0 || !this.registry.ax)) {
      const read = await page.outline({ query: heading, role: 'heading', maxBytes: 16384 })
      const hit = read.text.toLowerCase().includes(needle)
      return { verdict: hit ? 'verified' : 'failed', matches: hit ? read.shown : 0 }
    }
    const ax = this.registry.ax
    if (!ax || info.window < 0) return { verdict: 'inconclusive', reason: 'not_native' }
    const reply = await ax.tree({ window: info.window, fresh: true, role: 'AXHeading', query: heading, maxBytes: 32768 })
    if (reply.raw.cached) return { verdict: 'inconclusive', reason: 'cached' }
    if (reply.raw.timed_out) return { verdict: 'inconclusive', reason: 'timed_out' }
    const nodes = parseAxText(reply.text).filter(n => normaliseRole(n.role) === 'heading'
      && (n.label.toLowerCase().includes(needle) || (n.value?.toLowerCase().includes(needle) ?? false)))
    if (nodes.length > 0) return { verdict: 'verified', matches: nodes.length, ref: nodes[0]!.ref }
    return { verdict: 'failed', matches: 0 }
  }

  /**
   * The check after an act, prepared before it. `beyond`, or `found.offscreen` when the check is run, has its AX
   * reads look past the visible part of the window: the act's target was found there and was not brought into view,
   * so a read of what is in view could not see it and would call a delivered act a failure.
   */
  private async prepareVerification(caller: Caller, info: WindowInfo, expect: Expectation, target: unknown, approvedEarlier?: Set<ActionClass>, beyond = false, refHolder?: { ref?: string }): Promise<(found?: { offscreen?: boolean }) => Promise<Verification>> {
    validateExpectation(expect)
    const win = expect.window
    const vis = expect.visual
    const heading = expect.heading
    let ax = expect.ax
    let ref: string | undefined
    if (ax && !ax.exactName && !ax.nameContains && !ax.role) {
      const spec = isObject(target) ? target : {}
      const name = typeof target === 'string' ? target : spec.exactName ?? spec.name
      if (typeof spec.ref === 'string' && spec.ref) ref = spec.ref
      else if (typeof name === 'string' && name.trim()) ax = { ...ax, exactName: name, ...(typeof spec.role === 'string' ? { role: spec.role } : {}) }
      else throw new ScreenRefusal('bad_request', 'expect.ax needs an exactName, nameContains or role when the action has no named or ref target.')
    }
    if (ax || heading || win?.urlContains || win?.dialog !== undefined || vis?.includeAx) await this.authorize(caller, 'observe.ax', info, undefined, undefined, approvedEarlier)
    if (win) await this.authorize(caller, 'observe.metadata', info, undefined, undefined, approvedEarlier)
    if (vis) await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approvedEarlier)
    const before = win ? await this.snapshot(info) : undefined
    const prior = ax?.valueChanged !== undefined ? await this.observeAx(info, ax, refHolder?.ref ?? ref, beyond) : undefined
    let lastVisualHash: string | undefined
    let lastVisualOutcome: { verdict: Verdict; detail?: VerificationVisual; reason?: string } | undefined
    return async found => {
      const past = beyond || found?.offscreen === true
      const currentRef = refHolder?.ref ?? ref
      // `final`: no later read can say anything else (the read was refused, or the window has gone), so a wait ends here.
      const read = async (): Promise<Omit<Verification, 'reads' | 'waitedMs'> & { final?: true }> => {
        const checks: Verification['checks'] = {}
        const evidence: Pick<Verification, 'matches' | 'ref' | 'opened' | 'omitted' | 'offscreen' | 'closed' | 'sheetInParentWindow' | 'noPage' | 'visual'> = {}
        // Why the first check that could not be made could not. A check that was made is a verdict, and needs no reason.
        let reason: string | undefined
        const settle = (check: string, verdict: Verdict, why: string) => { checks[check] = verdict; if (verdict === 'inconclusive') reason ??= why }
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
            if (win.titleContains !== undefined) checks.titleContains = compare(titleHas(current?.title, win.titleContains), true)
            if (win.titleChanged !== undefined) checks.titleChanged = compare(changed(before.owner.title, current?.title), win.titleChanged)
            if (!current) evidence.closed = true
            // A title is not read off a window that has gone, or off one that gives none.
            if (checks.titleContains === 'inconclusive' || checks.titleChanged === 'inconclusive') reason ??= current ? 'no_title' : 'window_closed'
            if (win.urlContains !== undefined) {
              if (!current) {
                settle('urlContains', 'inconclusive', 'window_closed')
              } else {
                const url = await this.observeWindowUrl(info)
                const want = win.urlContains.trim().toLowerCase()
                settle('urlContains', url === undefined ? 'inconclusive' : url.toLowerCase().includes(want) ? 'verified' : 'failed', 'no_url')
              }
            }
            if (win.dialog !== undefined) {
              if (!current) {
                settle('dialog', win.dialog === false ? 'verified' : 'inconclusive', 'window_closed')
              } else {
                const dlg = await this.observeWindowDialog(info, before, after, win.dialog)
                settle('dialog', dlg.verdict, dlg.reason ?? 'read_failed')
              }
            }
          }
          if (heading !== undefined) {
            if (evidence.closed) {
              settle('heading', 'inconclusive', 'window_closed')
            } else {
              const h = await this.observeHeading(info, heading)
              if (h.matches !== undefined) evidence.matches = h.matches
              if (h.ref !== undefined) evidence.ref = h.ref
              settle('heading', h.verdict, h.reason ?? 'read_failed')
            }
          }
          if (ax) {
            let look: AxLook | undefined
            if (!evidence.closed) {
              try {
                const current = await this.helperWindow(info.window) ?? await this.windowInfo(info.window)
                if (!sameOwner(current, info)) throw new ScreenRefusal('no_window', 'Window ownership changed.')
                look = await this.observeAx(info, ax, currentRef, past)
              } catch (error) {
                if (!(error instanceof ScreenRefusal) || error.code !== 'no_window') throw error
                // The helper refuses a window that has gone, asked for the window or for its tree. It refuses one
                // that has no tree with the same code, so the owner's list decides. A window still listed may be on
                // its way out: the next read says.
                if (await this.goneFromOwner(info)) evidence.closed = true
                else look = { unread: 'no_window' }
              }
            }
            const state = (['value', 'focused', 'selected', 'valueChanged'] as const).filter(check => ax[check] !== undefined)
            if (!look) {
              // What was in a window that has gone went with it. Nothing else can be read off it.
              settle('exists', ax.exists === false ? 'verified' : 'inconclusive', 'window_closed')
              for (const check of state) settle(check, 'inconclusive', 'window_closed')
            } else if ('unread' in look) {
              if (look.sheet !== undefined) evidence.sheetInParentWindow = look.sheet
              for (const check of ['exists', ...state]) settle(check, 'inconclusive', look.unread)
            } else {
              const hit = look
              Object.assign(evidence, { matches: hit.matches, ref: hit.ref }, hit.omitted ? { omitted: hit.omitted } : {}, hit.offscreen ? { offscreen: true } : {},
                hit.noPage ? { noPage: hit.noPage } : {})
              // A read that found the element shows it is there, whatever it left out. One that found nothing shows
              // that it is gone only when it left nothing out, and a browser's window read without its page leaves
              // the page out: the reason is then the one the read gave for that.
              const short = hit.cut ?? hit.noPage?.reason
              settle('exists', hit.matches > 0 || !short ? compare(hit.matches > 0, ax.exists ?? true) : 'inconclusive', short ?? 'read_failed')
              // A state is read off one element: not off none, not off several, not off the one a cut text kept, and
              // not off the one found beside a page that is not in the read.
              const none = hit.matches === 0 ? short ?? 'not_found' : hit.matches > 1 ? 'ambiguous' : hit.cut === 'truncated' ? 'truncated' : hit.noPage?.reason
              if (ax.value !== undefined) {
                const value = hit.value
                const binary = value === '1' ? 'true' : value === '0' ? 'false' : value
                settle('value', none ? 'inconclusive' : compare(typeof ax.value === 'boolean' ? binary : value, String(ax.value)), none ?? 'unreadable_value')
              }
              if (ax.focused !== undefined) settle('focused', none ? 'inconclusive' : compare(hit.focused, ax.focused), none ?? 'unreadable_state')
              if (ax.selected !== undefined) settle('selected', none ? 'inconclusive' : compare(hit.selected, ax.selected), none ?? 'unreadable_state')
              if (ax.valueChanged !== undefined) {
                const same = prior && !('unread' in prior) && prior.ref && prior.ref === hit.ref && prior.generation === hit.generation
                settle('valueChanged', none || !same ? 'inconclusive' : compare(changed(prior.value, hit.value), ax.valueChanged), none ?? (same ? 'unreadable_value' : 'no_baseline'))
              }
            }
          }
          if (vis) {
            // OS predicate first: skip spending a decision call if deterministic window/ax checks already failed.
            if (evidence.closed) {
              settle('visual', 'inconclusive', 'window_closed')
            } else if (!Object.values(checks).includes('failed')) {
              const decision = this.registry.decision
              if (!decision?.configured) {
                settle('visual', 'inconclusive', 'decision_unavailable')
              } else {
                const verifyStart = this.now()
                const fenceBefore = this.decisionFenceOf(info.window)
                const observeStart = this.now()
                const shot = await this.takeLook(caller, { window: info.window }, undefined, { approved: approvedEarlier, trackFrameHash: false })
                if (shot.frameHash && shot.frameHash === lastVisualHash && lastVisualOutcome) {
                  if (lastVisualOutcome.detail) {
                    evidence.visual = { ...lastVisualOutcome.detail, unchanged: true, timings: { observeMs: Math.max(0, this.now() - observeStart), decideMs: 0, verifyMs: Math.max(0, this.now() - verifyStart) } }
                  }
                  settle('visual', lastVisualOutcome.verdict, lastVisualOutcome.reason ?? 'decision_unavailable')
                } else {
                  const image = await this.readImageForDecision(shot.path)
                  let axText: string | undefined
                  if (vis.includeAx) {
                    try { axText = (await this.readAx({ window: info.window, agent: caller, maxBytes: 16 * 1024 })).text } catch { /* image stands alone */ }
                  }
                  const observeMs = Math.max(0, this.now() - observeStart)
                  try {
                    const res = await decision.decide({
                      ...(vis.model ? { model: vis.model } : {}),
                      state: {
                        window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
                        ...(axText ? { ax: axText } : {}),
                      },
                      images: [image],
                      questions: {
                        condition_met: { type: 'noul', instructions: `Is this condition currently true in the window? ${vis.condition}` },
                        loading: { type: 'noul', instructions: 'Is the window currently showing a loading spinner, progress bar, or skeleton placeholder?' },
                        error_visible: { type: 'noul', instructions: 'Is an error banner, warning alert, or failure message visibly shown in this window?' },
                      },
                    }, { localOnly: this.isLocalOnlyDecision(info, vis.localOnly) })
                    if (this.decisionFenceOf(info.window) !== fenceBefore) {
                      settle('visual', 'inconclusive', 'stale_decision')
                    } else {
                      const met = res.answers.condition_met
                      const prob = met?.noul
                      const threshold = vis.threshold ?? 0.75
                      const verdict: Verdict = prob === undefined ? 'inconclusive' : prob >= threshold ? 'verified' : 'failed'
                      const detail: VerificationVisual = {
                        ...(prob !== undefined ? { probability: prob } : {}),
                        ...(met?.confidence !== undefined ? { confidence: met.confidence } : {}),
                        ...(res.answers.loading?.noul !== undefined ? { loading: res.answers.loading.noul } : {}),
                        ...(res.answers.error_visible?.noul !== undefined ? { errorVisible: res.answers.error_visible.noul } : {}),
                        model: res.model,
                        ...(shot.unchanged !== undefined ? { unchanged: shot.unchanged } : {}),
                        timings: { observeMs, decideMs: res.latencyMs, verifyMs: Math.max(0, this.now() - verifyStart) },
                      }
                      evidence.visual = detail
                      lastVisualHash = shot.frameHash
                      lastVisualOutcome = { verdict, detail, ...(verdict === 'inconclusive' ? { reason: 'decision_unavailable' } : {}) }
                      settle('visual', verdict, 'decision_unavailable')
                    }
                  } catch (error) {
                    const why = error instanceof ScreenRefusal ? error.code : 'decision_unavailable'
                    settle('visual', 'inconclusive', why)
                  }
                }
              }
            }
          }
        } catch (error) {
          return { outcome: 'inconclusive', checks, ...evidence, reason: error instanceof ScreenRefusal ? error.code : 'read_failed', final: true }
        }
        const values = Object.values(checks)
        const outcome = values.includes('failed') ? 'failed' : values.includes('inconclusive') ? 'inconclusive' : 'verified'
        // A window that has gone does not come back, and nothing in it will change. Another may still open.
        const final = evidence.closed && (checks.opened ?? 'verified') === 'verified'
        return { outcome, checks, ...evidence, ...(outcome === 'inconclusive' ? { reason: reason ?? 'read_failed' } : {}), ...(final ? { final } : {}) }
      }
      const { result: { final, ...result }, reads, waitedMs } = await poll(waitBudget(expect.waitMs), read, r => r.outcome === 'verified' || r.final === true)
      return { ...result, reads, waitedMs }
    }
  }

  /** Whether the window an act went to has gone: the list of its owner's windows, read now, does not have it. */
  private async goneFromOwner(info: WindowInfo): Promise<boolean> {
    return !(await this.ownerWindows(info)).some(w => w.window === info.window)
  }

  /**
   * What an act on an element that reported `no_effect` had nothing to do for: a plain press or click on the tab
   * that is already selected or the field that already has the keyboard, a write of the text the field already
   * holds. Read off the element, so only for a caller that may read the tree without anyone being asked. A read
   * that fails says nothing: the act was delivered, and its result stands.
   */
  private async alreadySo(caller: Caller, info: WindowInfo, request: SessionActRequest, ref: string): Promise<Pick<SessionActResult, 'already' | 'selected' | 'focused'>> {
    const press = (request.act === 'press' || request.act === 'click') && request.button !== 'right' && !request.mods?.length && (request.count ?? 1) === 1
    const ax = this.registry.ax
    if (!ax || info.window < 0 || !(press || request.act === 'set_value')) return {}
    if (this.policy.evaluate({ caller, actionClass: 'observe.ax', bundle: info.bundle, systemChrome: info.systemChrome, userActive: false }).effect !== 'allow') return {}
    try {
      const so = await ax.alreadySo(info.window, ref, press ? undefined : request.text ?? '')
      return so ? { already: true, ...so } : {}
    } catch { return {} }
  }

  // Plumbing: actuation

  private requireHelper() {
    const helper = this.registry.helper
    if (!helper) throw new ScreenRefusal('unavailable', 'no helper is registered on this host')
    return helper
  }

  /**
   * The helper as the picture after an act asks it: every capture says that it is one (`after`). The helper names
   * such a picture apart from a look and keeps a ceiling on that kind in its folder, so the word goes with each of
   * them, and never with a look, which asks the helper itself.
   */
  private helperAfterAnAct() {
    const helper = this.requireHelper()
    return { capture: (options: Parameters<typeof helper.capture>[0]) => helper.capture({ ...options, after: true }) }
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
  private pixel(p: ShotPoint, info: WindowInfo, caller: Caller, own?: ReadonlySet<string>): Point {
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
        const result = await this.acted(caller, asked, batchShot)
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

  private async acted(caller: Caller, request: SessionActRequest, batchShot?: { window?: number }): Promise<SessionActResult> {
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
    const info = await this.windowInfo(request.window)
    // Whether the helper may paste is the policy's to say (pasteRule). A request that states it is not read.
    const { sensitive, targetDescription, method, target, to, path, expect, afterShot, paste: _stated, dialog: meant, ...rest } = request as SessionActRequest & { paste?: unknown }
    // Writing keyboard focus can raise the app even when the delivery method stays AX.
    const foreground = method === 'foreground' || request.borrowFocus === true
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
            ...rest, ...p, lease: lease.id, ...(nativeMethod ? { method: nativeMethod } : {}),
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
      if (missed) { result.ok = false; result.error = missed.toJSON() }
      else if (result.effect === 'no_effect' && !result.blockedBy && resolved && 'ref' in resolved) Object.assign(result, await this.alreadySo(caller, info, request, resolved.ref))
      if (verify) {
        result.verification = await verify()
        result.ok = result.verification.outcome === 'verified' && !result.blockedBy && !result.error
        if (!result.ok) result.error ??= (result.blockedBy ? new ScreenRefusal('no_effect', 'Another window took the input.', { retryable: false })
          : this.stoppedBeforeCheck(caller, result.verification, request.act, result.methodUsed, lease)
            ?? IntentRouter.notVerified(result.verification, { what: request.act, how: result.methodUsed, effect: result.effect })).toJSON()
      }
      // An act that answers `ok: false` names what a person must clear, where a refused one does.
      if (result.ok === false && result.error && !result.error.detail?.blocker) {
        const blocker = await this.blockerNow(caller, request.window, info)
        if (blocker) result.error = { ...result.error, detail: { ...result.error.detail, blocker } }
      }
      if (request.act === 'keys' && result.methodUsed === 'ax_menu') {
        const menu = result.raw.matched_menu ?? (!result.raw.menu_items ? result.raw.menu_item : undefined)
        if (typeof menu === 'string') result.matchedMenu = menu
      }
      const hint = this.pointHint(caller, current, [target, to, ...(path ?? [])])
      if (hint) result.hint = hint
      // Taken while a foreground this act took is still held: what the act left may close when the front goes back.
      if (batchShot) batchShot.window = request.window
      if (wanted) result.afterShot = await this.lookAfter(caller, request.window)
      const late = this.lateFocusOf(caller)
      if (late) result.lateFocus = late
      this.leases.touch(request.window)
      this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: result.verification?.outcome ?? 'ok', detail: { ...actAudit(request, guarded, result), ...awayAudit(away()), ...focusAudit(result), ...pasteboardOf(result), ...shotAudit(result.afterShot) } })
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
  private namesTree(caller: Caller, info: WindowInfo, guarded: boolean): boolean {
    if (guarded) return true
    return this.policy.evaluate({ caller, actionClass: 'observe.ax', ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false }).effect === 'allow'
  }

  /**
   * Where a window's page shows inside it (CapabilityRegistry.pageFrame). In a real window that comes from the
   * window's accessibility tree, so the caller must be allowed to read that, as for any other read of it.
   */
  private async pageFrame(caller: Caller, info: WindowInfo): Promise<PageFrame | undefined> {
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
  private async keepFront(caller: Caller, info: WindowInfo): Promise<(toFront?: boolean) => Promise<FrontTaken | undefined>> {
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
  private async keepingFront<T>(caller: Caller, info: WindowInfo, run: () => Promise<T>, tell: (result: T, taken: FrontTaken) => void, toFront = false): Promise<T> {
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
  private lateFocusOf(caller: Caller): LateFocus | undefined {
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
  private async hearPage(window: number): Promise<void> {
    if (window < 0 || this.policy.requiresFacts) return
    await this.registry.cdpFor(window)?.listen()
  }

  private async actOnPage(caller: Caller, info: WindowInfo, request: Omit<ActRequest, 'lease' | 'method'>, answering?: PageDialog): Promise<ActResult> {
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
        if (step.startsWith('vla')) await allow('observe.pixels')
        else if (step !== 'cdp') {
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
    // A failed intent says nothing about its point and uses nothing up: the hint is for input that went through.
    const hint = result.ok ? this.pointHint(caller, current, [aims.target, aims.from, aims.to, aims.container]) : undefined
    if (hint) result.hint = hint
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

  private withPoints(intent: Intent, info: WindowInfo, caller: Caller, own?: ReadonlySet<string>): Intent {
    switch (intent.verb) {
      case 'click': case 'set_field': case 'choose': return { ...intent, target: this.spec(intent.target, info, caller, own) }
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
      leases: this.leases.all().map(l => ({ key: l.key, caller: shownName(l.caller), since: l.since })),
      profile: this.policy.profileFor({ id: '', name: '' }).profile.name,
      ...(this.afterShots ? { afterShot: true as const } : {}),
    }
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
