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
import { countCutTexts, normaliseRole, parseAxText } from '../capabilities/ax-backend.ts'
import { CdpVlaSurface } from '../capabilities/cdp-backend.ts'
import type { AxTreeOptions, HelperReadTextReply, TextRow } from '../capabilities/helper-port.ts'
import { HelperVlaSurface, windowFromHelper } from '../capabilities/helper-port.ts'
import { exactAxTarget, leftOutOfView } from '../capabilities/ax-backend.ts'
import { CapabilityRegistry, type HealthReport } from '../capabilities/registry.ts'
import type { ActMethod, ActRequest, ActResult, ActTarget, BlockerInfo, SurfaceTarget, VlaSurface } from '../capabilities/types.ts'
import type { VlaEndRule, VlaRunResult } from '../capabilities/vla-backend.ts'
import { Leases } from '../leases.ts'
import type { Lease, LeaseKey } from '../leases.ts'
import { PolicyEngine, refusalFor } from '../policy/index.ts'
import { guardedHelper, pinAction } from './target-facts.ts'
import type { ActionClass, PolicyConfig, TargetFacts } from '../policy/index.ts'
import { Shots, shotRegion, windowPoint, windowRegion } from '../shots.ts'
import type { Shot } from '../shots.ts'
import { ScreenRefusal, auditCaller } from '../types.ts'
import type { ApprovalHandler, AuditSink, Caller, Frame, Point, ShotPoint, ShotRegion, WindowInfo } from '../types.ts'
import { CDP_ROI_ERROR, IntentRouter, clickEvidence, describeIntent, unchangedHeader } from './router.ts'
import type { CheckedRoute } from './router.ts'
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
  matchedMenu?: string
  /** The named target was not in view: a second read found it past the visible part of the window. */
  offscreen?: true
  /**
   * With `offscreen`: whether it was brought into view before the act. False when it cannot scroll itself there, or
   * under a target policy, where no act is added to the one asked for: the act then went to it where it is.
   */
  scrolledIntoView?: boolean
  incidentalChange?: true
  verification?: Verification
  ok?: boolean
  error?: ReturnType<ScreenRefusal['toJSON']>
  /** For a target given by exactName: the ref it stood for, and its line in the read where there is one. */
  found?: { ref: string; line?: string }
}
export interface LookOptions {
  window: number; out?: string; quality?: number; annotate?: boolean
  /** The image's longest side in pixels. The helper has a ceiling of its own; the result says when it applied. */
  edge?: number
  /** Only this part of the window: in window points from its top left, or, with a shot id, in the pixels of that earlier look. */
  crop?: Frame | ShotRegion
}
export interface LookResult {
  shot: string; path: string; size: { width: number; height: number }; scale: number; window: number; generation?: number; ax?: string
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
}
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
   * of what is in view: an element scrolled out of the window is not read, and one with no size is not listed.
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
   * them too. Not `truncated`, which is about what a limit left out.
   */
  offscreen?: number
  /** The element `ref` names, or the one match of a query, role or exactName whose line is cut (at most 512 bytes of each of its texts). */
  element?: AxElement
  cached?: boolean; timedOut?: boolean; reads?: number; waitedMs?: number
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
  /** True when the first window listed (a splash screen) was gone or joined by another by the time the list settled; `windows` is what stayed. */
  settled?: boolean
  /** Set when the window list was still changing at the last look (windows coming, going or changing size) and `open` stopped looking: `windows` is that look, and a later listing may differ. Never with `settled`. */
  settling?: true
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
/** How long `open` goes on looking at a window list that is different at every look. */
const OPEN_SETTLE_LIMIT_MS = 1_500
const OPEN_TIMEOUT_MS = 8_000
const QUIT_TIMEOUT_MS = 3_000
const APP_POLL_MS = 150
/** AppKit's out-of-process Open and Save panels: windows of this service, shown under the name of the app that asked. */
const PANEL_SERVICE_BUNDLE = 'com.apple.appkit.xpc.openandsavepanelservice'
const HELPER_LEASE_MS = 60_000
/** How much longer than the helper a close is watched for the window to go, or for its app to ask something first. */
const CLOSE_SETTLE_MS = 1_000
const WINDOW_CACHE_MS = 1_500

/** Interactive elements of a page, one per line, in the shape of an AX read. A label over 80 characters is cut there and ends in an ellipsis. */
const DOM_OUTLINE = `(() => Array.from(document.querySelectorAll('a,button,input,select,textarea,[role],[contenteditable=true],h1,h2,h3,label')).filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 }).slice(0, 400).map(e => { const r = e.getBoundingClientRect(); const text = (e.getAttribute('aria-label') || e.innerText || e.value || e.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim(); const label = text.length > 80 ? text.slice(0, 80) + '…' : text; return (e.getAttribute('role') || e.tagName.toLowerCase()) + ' "' + label.replace(/"/g, "'") + '" ' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) }).join('\\n'))()`

const isShotPoint = (p: PointInput): p is ShotPoint => 'shot' in p
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Roles whose value is what was typed into them: it is given even when empty, or the same as the name. */
const TEXT_ROLES: ReadonlySet<string> = new Set(['textfield', 'textarea', 'combobox', 'searchfield'])
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** A text in at most `limit` UTF-8 bytes, cut between characters, and how many of its bytes that left out. */
function bounded(text: string, limit: number): { text: string; left: number } {
  const whole = Buffer.byteLength(text)
  if (whole <= limit) return { text, left: 0 }
  let end = 0, used = 0
  for (const { segment, index } of GRAPHEMES.segment(text)) {
    const size = Buffer.byteLength(segment)
    if (used + size > limit) break
    used += size
    end = index + segment.length
  }
  return { text: text.slice(0, end), left: whole - used }
}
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
interface ForegroundHold { depth: number; owned?: Lease; /** Windows the caller closed itself while holding. */ closed?: Set<number> }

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
  private watchingSince?: number
  private unsubscribe?: () => void
  private sensitive: Set<string>
  /** Callers inside `withForegroundHold`: how deep, and whether the hold took the foreground lease and so gives it back. */
  private foregroundHolds = new Map<string, ForegroundHold>()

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
      helper.visibleBundles = this.policy.visibleBundles()
      // A preference that is on by default: only an explicit `false`, here or in the policy file, switches it off.
      if (options.systemChrome !== undefined) helper.systemChrome = options.systemChrome
      else if (!this.policy.systemChrome) helper.systemChrome = false
      this.unsubscribe = helper.port.onEvent(event => {
        if (event.event === 'user_input') this.lastUserInput = this.now()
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
      const done = this.audit.record({ at: this.now(), event, caller: auditCaller(caller), ...fields })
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

  private async listWindows(options?: { app?: string; ownerBundle?: string; onScreenOnly?: boolean; agent?: Caller }, whole = false): Promise<WindowInfo[]> {
    const helper = this.registry.helper
    const pages = await this.registry.virtualWindows()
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
    if (cached && this.now() - cached.at < WINDOW_CACHE_MS) return cached.info
    const one = await this.helperWindow(window)
    if (one) return one
    const info = (await this.listWindows()).find(w => w.window === window)
    if (!info) throw new ScreenRefusal('no_window', `there is no window ${window}`)
    return info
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
    return windows.filter(w => this.policy.access(w.bundle) !== 'hidden' && (chrome || w.systemChrome !== true) && named(w)
      && (!options.onScreenOnly || (w.onScreen !== false && !w.minimized)))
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
      // A window that is not where it was asked to be answers `ok: false`, and like any failure names what is in the way.
      const blocker = matched ? undefined : await this.blockerNow(window)
      return { window, ok: matched, before, after, requested, moved, resized, effect, ...(blocker ? { blocker } : {}) }
    } catch (error) {
      this.record('screen.window', caller, { actionClass, bundle: info.bundle, effect: 'refused', reason: String(error), detail: { window } })
      throw error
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
          return await this.windowGone(window) ? { gone: true, opened: [] } : { gone: false, opened }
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
        if (this.leases.get(window) === lease) await this.release(caller, window)
      } else this.leases.touch(window)
      this.record('screen.window', caller, { actionClass, bundle: info.bundle, effect, detail: { window, action, ok, closed, minimized } })
      return { window, ok, action, closed, minimized, effect, ...(opened ? { windows: opened } : {}) }
    } catch (error) {
      this.record('screen.window', caller, { actionClass, bundle: info.bundle, effect: 'refused', reason: String(error), detail: { window, action } })
      throw error
    } finally {
      this.windowCache.delete(window)
    }
  }

  /** Whether the helper no longer has a window by this number. False when it has, or cannot say. */
  private async windowGone(window: number): Promise<boolean> {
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
   * asked about. Starting an app is never `act.sensitive` because of which app it is.
   *
   * An app that was not showing a window gets `openSettleMs` after its first one appears, and the list is read
   * again, until nothing in it is new or a different size: a splash screen that closed is replaced by the window
   * that followed it (`windowsThatStay`). A list that is still changing after `openSettleLimitMs` of that is
   * returned as it is, with `settling: true`, instead of being watched until `timeoutMs`. `activated` is what was
   * asked; `front` is what the window list shows afterwards.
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
    return {
      app, bundle, activated: activate, ...activation, windows, waitedMs: this.now() - started,
      ...(windows.length ? {} : { timedOut: true }), ...(running !== undefined ? { running } : {}),
      ...(changed ? { settled: true } : {}), ...(settling ? { settling: true as const } : {}),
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
    const hold: ForegroundHold = this.foregroundHolds.get(caller.id) ?? { depth: 0 }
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

  /**
   * The part of a window a crop names, in window points: itself when it was given that way, and for a rectangle in
   * the pixels of an earlier look the part of the window that picture shows there, under the checks a shot point
   * gets. This is the one place that turns a picture's rectangle into window points, for a look and for anything
   * else that reads a region of a window. `cut` is set when the rectangle ran past the picture and its edge cut it.
   * A crop with less than a point of the window inside it, across or down, is refused here with its size: the helper
   * takes no such crop and would only say that it is outside the window.
   *
   * No time of last use is passed for the picture (the 0), on purpose. A crop only chooses what to read, and a read
   * returns what is there now: when the owner has used the window since, or the caller has scrolled it, the caller
   * sees the content that moved in what comes back, and nothing was sent to the window. A click by a picture's
   * pixels is another matter: it lands unseen on whatever is under them now, so act targets go through target()
   * and spec(). A window that was resized or rebuilt since the picture is refused either way, because the rectangle
   * no longer names the same part of it.
   */
  private cropRegion(crop: Frame | ShotRegion, info: WindowInfo): { rect: Frame; cut?: true } {
    const short = (n: number): number => Math.round(n * 100) / 100
    let rect: Frame, cut = false, inPixels = ''
    if ('shot' in crop) {
      const shot = this.shots.get(crop.shot)
      rect = windowRegion(shot, crop, info, 0, info.generation)
      cut = crop.x < 0 || crop.y < 0 || crop.x + crop.width > shot.size.width || crop.y + crop.height > shot.size.height
      inPixels = `, which is ${short(shot.scale)} px in shot ${shot.id}`
    } else rect = crop
    const wide = short(Math.min(rect.x + rect.width, info.frame.width) - Math.max(rect.x, 0)), high = short(Math.min(rect.y + rect.height, info.frame.height) - Math.max(rect.y, 0))
    if (wide > 0 && high > 0 && (wide < 1 || high < 1)) throw new ScreenRefusal('bad_request', `crop is ${wide}x${high} points inside window ${info.window}: it needs at least 1 point each way${inPixels}`)
    return { rect, ...(cut ? { cut: true } : {}) }
  }

  /** A screenshot of a window, registered as a shot so its pixels can be used as targets. */
  async look(caller: Caller, options: LookOptions): Promise<LookResult> {
    const info = await this.windowInfo(options.window)
    const region = () => options.crop ? this.cropRegion(options.crop, info) : undefined
    // A crop that cannot be taken, such as one read off a picture that is gone, is refused before anyone is asked to allow the look.
    await this.authorize(caller, 'observe.pixels', info, undefined, undefined, region)
    const crop = region()
    const id = `shot_${randomUUID().slice(0, 12)}`
    const page = this.registry.cdpFor(options.window)
    let result: LookResult, shot: Shot
    let edgeMax: number | undefined, clamped: boolean | undefined, cropped: Frame | undefined
    if (page && (options.window < 0 || !this.registry.helper)) {
      const [jpeg, view] = await Promise.all([page.screenshot({ format: 'jpeg', quality: Math.round((options.quality ?? 0.85) * 100) }), page.viewport()])
      const dir = this.options.shotDir ?? join(tmpdir(), 'clara-screen-shots')
      const path = options.out ?? join(dir, `${id}.jpg`)
      if (!options.out) await mkdir(dir, { recursive: true })
      await writeFile(path, jpeg)
      const size = { width: Math.round(view.width * view.scale), height: Math.round(view.height * view.scale) }
      const frame = { x: 0, y: 0, width: view.width, height: view.height }
      shot = { id, caller: caller.id, kind: 'window', window: options.window, frame, scale: view.scale, size, at: this.now(), path }
      result = { shot: id, path, size, scale: view.scale, window: options.window }
    } else {
      const helper = this.requireHelper()
      const reply = await helper.capture({ window: options.window, agent: caller, ...(options.out ? { out: options.out } : {}), ...(options.edge ? { edge: options.edge } : {}), ...(options.quality ? { quality: options.quality } : {}), ...(options.annotate ? { annotate: true } : {}), ...(crop ? { rect: crop.rect } : {}) })
      if (reply.edge !== undefined) edgeMax = reply.edge
      if (reply.clamped !== undefined) clamped = reply.clamped
      if (reply.rect) cropped = reply.rect
      shot = {
        id, caller: caller.id, kind: 'window', window: options.window, frame: reply.frame, scale: reply.scale, size: reply.size, at: this.now(), path: reply.path,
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
    if (crop) result.crop = { requested: crop.rect, applied: cropped !== undefined, ...(cropped ? { rect: cropped } : {}), ...(crop.cut ? { cut: true } : {}) }
    this.shots.add(shot)
    this.record('screen.look', caller, { actionClass: 'observe.pixels', ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { window: options.window, shot: id } })
    return result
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
    await this.authorize(caller, 'observe.pixels', info, undefined, undefined, region)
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

  /** A window's accessibility tree as text with refs; for a page, an outline of what can be acted on. */
  async ax(caller: Caller, options: AxOptions): Promise<AxResult> {
    const { waitMs, gone, signal, ...query } = options
    const readQuery: AxTreeOptions = { ...query, agent: caller }
    if (gone !== undefined && typeof gone !== 'boolean') throw new ScreenRefusal('bad_request', 'gone must be a boolean')
    if (waitMs === undefined) {
      if (gone) throw new ScreenRefusal('bad_request', 'gone is a wait: give waitMs beside it, the time to wait for no match (0 looks once)')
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
    // A page's outline holds controls, headings and labels, 400 at most: text that is not in it was never there to go.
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
      if (!gone && result && matched && !result.cached) return { ...result, reads, waitedMs: elapsed() }
      seen ||= matched
      // Gone is said only by a read that could have found the element: fresh, and not cut by bytes, nodes or time.
      const whole = result !== undefined && !matched && !result.cached && !result.truncated && !result.timedOut
      const left = waitMs - elapsed()
      // An element that was seen and is no longer listed has gone. One that never was may not have shown yet, as
      // right after the act that starts the work: the wait goes on looking for NEVER_SEEN_MS, or to the end of its
      // budget if that is sooner, before it says that it never saw one.
      const unseenFor = seen ? 0 : Math.min(left, NEVER_SEEN_MS - elapsed())
      if (gone && result && whole && unseenFor <= 0) return { ...result, gone: true, ...(seen ? {} : { neverSeen: true as const }), reads, waitedMs: elapsed() }
      // The last look is taken when the time is up, so a slow read's long rest costs none of the budget.
      if (left > 0) { await pause(Math.min(left, restAfter(this.now() - began), ...(gone && unseenFor > 0 ? [unseenFor] : [])), signal); continue }
      const detail = { window: query.window, reads, waitedMs: elapsed(), ...(result ? { truncated: result.truncated } : {}) }
      if (!gone) throw new ScreenRefusal('timeout', 'No matching element appeared within the AX wait budget.', { retryable: true, detail })
      if (!result) throw new ScreenRefusal('timeout', `Window ${query.window} is still listed but could not be read when the AX wait budget ended, so the wait cannot tell: ${unread?.message}`, {
        retryable: true, detail: { ...detail, reason: unread?.code },
      })
      if (!matched) throw new ScreenRefusal('timeout', 'The last read found no match, but it was cached, cut short or timed out and cannot show that it is gone. Give ref to read a smaller part, or raise maxBytes.', {
        retryable: true, detail: { ...detail, ...(result.cached ? { cached: true } : {}), ...(result.timedOut ? { timedOut: true } : {}) },
      })
      // What stayed, so the caller need not read again to see it. A widget collapsed to a line is listed all the
      // same, so the wait does not call it gone: the refusal says that it may only look so. One with no size at all
      // is not listed by a read, and does count as gone.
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
      const text = String(await page.evaluate(DOM_OUTLINE) ?? '')
      const lines = options.query ? text.split('\n').filter(l => l.toLowerCase().includes(options.query!.toLowerCase())) : text.split('\n')
      const clipped = lines.filter(l => / ".{80}…" -?\d+,-?\d+ \d+x\d+$/.test(l)).length
      return { window: options.window, text: lines.join('\n'), refs: 0, truncated: false, ...(clipped ? { clipped } : {}) }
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
      ...(clipped > 0 ? { clipped } : {}), ...(reply.offscreen ? { offscreen: reply.offscreen } : {}), ...(element ? { element } : {}),
      ...(typeof reply.raw.cached === 'boolean' ? { cached: reply.raw.cached } : {}),
      ...(reply.raw.timed_out === true ? { timedOut: true } : {}),
      ...(Number(reply.raw.omitted) > 0 ? { omitted: Number(reply.raw.omitted) } : {}),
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
   * charged to that wait. */
  async watchOpened(caller: Caller, window: number, options: { foreground?: boolean; sensitive?: boolean } = {}): Promise<(waitMs?: number, took?: { bindingMs?: number }) => Promise<WindowInfo>> {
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
        throw new ScreenRefusal('stale_generation', `The newly opened window changed generation or size: now ${namedWindows([actual])}.`, { detail: { candidates: candidatesOf([actual]) } })
      }
      if ('heldBy' in actual && actual.heldBy && actual.heldBy !== caller.id) throw new ScreenRefusal('busy', 'Another caller holds the newly opened window.')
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
      const held = this.leases.holds(child.window, caller.id)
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
        if (this.leases.get(child.window) !== lease || this.leases.get(window) !== openingLease) throw new ScreenRefusal('not_held', 'The new window lease ended.')
        const resolved = { ...live, generation }
        if (bound) check(bound, resolved)
        bound = resolved
        this.windowCache.set(child.window, { info: resolved, at: this.now() })
        // Everything after the window showed was the binding's own time, not the wait for it.
        if (took) took.bindingMs = Math.max(0, Math.round(performance.now() - start - shownMs))
        return resolved
      } catch (error) {
        if (!held && this.leases.get(child.window) === lease) await this.release(caller, child.window)
        throw error
      }
    }
  }

  /**
   * What a fresh read says of the element a check names. A check reads what is in view. `beyond` has it read past the
   * visible part of the window too: for the check after an act whose target was found there and stayed there.
   */
  private async observeAx(info: WindowInfo, query: NonNullable<Expectation['ax']>, ref?: string, beyond = false): Promise<AxObservation | undefined> {
    const ax = this.registry.ax
    if (!ax || info.window < 0) return undefined
    const { exactName, role } = query
    const tree = await ax.tree({ window: info.window, fresh: true, exactName, role, ref, maxBytes: 65536, ...(beyond ? { offscreen: true } : {}) })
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

  /**
   * The check after an act, prepared before it. `beyond`, or `found.offscreen` when the check is run, has its AX
   * reads look past the visible part of the window: the act's target was found there and was not brought into view,
   * so a read of what is in view could not see it and would call a delivered act a failure.
   */
  private async prepareVerification(caller: Caller, info: WindowInfo, expect: Expectation, target: unknown, beyond = false): Promise<(found?: { offscreen?: boolean }) => Promise<Verification>> {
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
    const prior = ax?.valueChanged !== undefined ? await this.observeAx(info, ax, ref, beyond) : undefined
    return async found => {
      const past = beyond || found?.offscreen === true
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
            if (win.titleContains !== undefined) checks.titleContains = compare(titleHas(current?.title, win.titleContains), true)
            if (win.titleChanged !== undefined) checks.titleChanged = compare(changed(before.owner.title, current?.title), win.titleChanged)
          }
          if (ax) {
            const current = await this.helperWindow(info.window) ?? await this.windowInfo(info.window)
            if (!sameOwner(current, info)) throw new ScreenRefusal('no_window', 'Window ownership changed.')
            const hit = await this.observeAx(info, ax, ref, past)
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

  /** A shot pixel as a point in the window; refs and window points pass through. */
  private target(input: PointInput, info: WindowInfo): ActTarget {
    if (!isObject(input) || !('ref' in input || 'point' in input || 'shot' in input)) throw new ScreenRefusal('bad_request', 'a target is {ref}, {point: {x, y}} or {shot, x, y}')
    if (!isShotPoint(input)) return input
    return { point: windowPoint(this.shots.get(input.shot), input, info, 0, info.generation) }
  }

  private spec(input: TargetInput, info: WindowInfo): TargetInput {
    if (typeof input !== 'object' || input === null || !input.shotPoint) return input
    const { shotPoint, ...rest } = input
    return { ...rest, point: windowPoint(this.shots.get(shotPoint.shot), shotPoint, info, 0, info.generation) } satisfies TargetSpec
  }

  /**
   * One low-level act, delivered the way the request says. Holds the window for the caller. `method: foreground`
   * takes the foreground lease for the length of the act (policy permitting) and gives it back afterwards, so a
   * caller never has to hold it first. A refusal names the blocker on the desktop, when there is one, in its detail,
   * and so does the error of a result that answers `ok: false`.
   */
  async act(caller: Caller, request: SessionActRequest): Promise<SessionActResult> {
    const info = await this.windowInfo(request.window)
    const { sensitive, targetDescription, method, target, to, path, expect, ...rest } = request
    const foreground = method === 'foreground'
    const actionClass = this.actClass(info, foreground, sensitive)
    const describe = targetDescription ?? `${request.act} in ${info.app ?? info.title ?? `window ${request.window}`}`
    const guarded = this.policy.requiresFacts
    if (guarded) {
      this.preflight(caller, info, foreground, sensitive)
      if (method === 'cdp' || info.window < 0) this.unsupportedTarget()
      await this.authorize(caller, 'observe.ax', info)
    } else await this.authorize(caller, actionClass, info, describe)
    const lease = await this.lease(caller, request.window)
    let leave: LeaveForeground | undefined
    let result: SessionActResult | undefined
    let found: Pick<SessionActResult, 'offscreen' | 'scrolledIntoView'> | undefined
    try {
      let resolved: ActTarget | undefined
      let one: SessionActResult['found']   // the element an exact name stood for
      if (isObject(target) && 'exactName' in target) {
        if (method === 'cdp' || request.window < 0 || typeof target.exactName !== 'string' || !target.exactName.trim()
            || Object.keys(target).some(k => k !== 'exactName' && k !== 'role')
            || (target.role !== undefined && (typeof target.role !== 'string' || !target.role.trim()))) {
          throw new ScreenRefusal('bad_request', 'an AX target needs an exactName and optional role')
        }
        const lookup = { window: info.window, exactName: target.exactName, role: target.role, fresh: true }
        let tree = guarded ? await this.readAx({ ...lookup, agent: caller }) : await this.ax(caller, lookup)
        // Nothing in view has that name, and the read left elements outside the visible part of the window: look
        // there once. Only a whole first read counts, and what is in view is never outvoted by what is not.
        const beyond = leftOutOfView(tree, info.window)
        if (beyond) tree = await this.readAx({ ...lookup, offscreen: true, agent: caller })
        // One element or none: which it is, and the lines of the ones it could be, are the router's answer too.
        // Several out of view are refused like several in view: the first of them would be a guess.
        const named = exactAxTarget(tree, lookup)
        if (!('ref' in named)) throw new ScreenRefusal('stale_ref', named.message, { detail: { window: info.window, ...named.detail, ...(beyond ? { offscreen: true } : {}) } })
        one = { ref: named.ref, ...(named.line ? { line: named.line } : {}) }
        resolved = { ref: named.ref }
        rest.generation ??= tree.generation
        // Found out of view: bring it into view first, where it can scroll itself there. Under a target policy every
        // helper act is approved on its own, so none is added and the act goes to the element where it is.
        if (beyond && named.offscreen) {
          found = { offscreen: true, scrolledIntoView: guarded ? false : await this.registry.ax!.reveal(info.window, named.ref, lease.id, rest.generation) }
        }
      } else if (target) resolved = this.target(target, info)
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
        ...(to ? { to: this.target(to, info) } : {}),
        ...(path ? { path: path.map(p => this.target(p, info)) } : {}),
      }
      const verify = expect === undefined ? undefined : await this.prepareVerification(caller, info, expect, target, found?.scrolledIntoView === false)
      if (foreground && !guarded) leave = await this.enterForeground(caller, describe)
      const checked = guarded ? guardedHelper(this.requireHelper(), info, async facts => {
        await this.authorizeTarget(caller, info, facts, foreground, sensitive)
        await this.announce(lease)
        if (foreground) leave = await this.enterForeground(caller, facts.act)
      }) : undefined
      const page = this.registry.cdpFor(request.window)
      try {
        result = method === 'cdp' || (page && request.window < 0)
          ? await this.actOnPage(request.window, { ...rest, ...points })
          : await (checked ?? this.requireHelper()).act({ ...rest, ...points, lease: lease.id, ...(method ? { method } : {}) })
      } catch (error) {
        if (!verify || !(error instanceof ScreenRefusal) || !['timeout', 'unavailable'].includes(error.code)) throw error
        // A lost reply is not proof of non-delivery, even when the transport permits reconnecting.
        result = { methodUsed: 'unknown', raw: {}, error: { ...error.toJSON(), retryable: false } }
      }
      if (one) result.found = one
      if ((request.act === 'click' || request.act === 'press') && !request.mods?.some(m => ['ctrl', 'control'].includes(m))) {
        result = clickEvidence(result, request.button, info.systemChrome)
      }
      if (found) result = { ...result, ...found }
      const missed = unchangedHeader(result)
      if (missed) { result.ok = false; result.error = missed.toJSON() }
      if (verify) {
        result.verification = await verify()
        result.ok = result.verification.outcome === 'verified' && !result.blockedBy && !result.error
        if (!result.ok) result.error ??= new ScreenRefusal('no_effect', result.blockedBy ? 'Another window took the input.' :
          `Postcondition ${result.verification.outcome}. Inspect the result before sending more input.`, { retryable: false }).toJSON()
      }
      // An act that answers `ok: false` names what a person must clear, where a refused one does.
      if (result.ok === false && result.error && !result.error.detail?.blocker) {
        const blocker = await this.blockerNow(request.window)
        if (blocker) result.error = { ...result.error, detail: { ...result.error.detail, blocker } }
      }
      if (request.act === 'keys' && result.methodUsed === 'ax_menu') {
        const menu = result.raw.matched_menu ?? (!result.raw.menu_items ? result.raw.menu_item : undefined)
        if (typeof menu === 'string') result.matchedMenu = menu
      }
      this.leases.touch(request.window)
      this.record('screen.act', caller, { actionClass, ...(info.bundle ? { bundle: info.bundle } : {}), effect: result.verification?.outcome ?? 'ok', detail: { window: request.window, act: request.act, methodUsed: result.methodUsed, ...found } })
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
    let verify: CheckedRoute['verify']
    try {
      info = await this.windowInfo(intent.window)
      // Nothing an intent does is allowed here: say so once instead of once per route.
      const classes: ActionClass[] = this.actClass(info, false) === 'act.sensitive' ? ['act.sensitive'] : ['act.background', 'act.foreground']
      const verdicts = classes.map(actionClass => this.policy.evaluate({ caller, actionClass, bundle: info.bundle, ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false }))
      if (verdicts.every(v => v.effect === 'deny')) await this.authorize(caller, classes[0]!, info)
      routed = this.withPoints(intent, info)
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
    const ctx: CheckedRoute = {
      guarded, verify, systemChrome: info.systemChrome, lease: lease.id, frame: info.frame,
      gate: async step => {
        const foreground = isForegroundStep(step)
        routeForeground = foreground
        if (guarded) this.preflight(caller, info, foreground)
        if (step.startsWith('vla')) await this.authorize(caller, 'observe.pixels', info)
        else if (step !== 'cdp') await this.authorize(caller, 'observe.ax', info)
        if (!guarded) await this.authorize(caller, this.actClass(info, foreground), info, describe)
        await this.announce(lease)
        if (!foreground) return undefined
        // A foreground route may also put the app that was in front back, which only the foreground lease covers.
        const leave = guarded ? undefined : await this.enterForeground(caller, describe, held => { ctx.foregroundLease = held.id })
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
      const result = refused(new ScreenRefusal('policy_denied', 'Target policy requires native actions'))
      const blocker = await this.blockerNow(intent.window)
      if (blocker) result.blocker = blocker
      return result
    }
    const router = guarded ? new IntentRouter(new CapabilityRegistry({
      surface: this.registry.surface,
      helper: guardedHelper(this.requireHelper(), info, async facts => {
        await this.authorizeTarget(caller, info, facts, routeForeground)
        await this.announce(lease)
        if (routeForeground && !guardedLeave) {
          guardedLeave = await this.enterForeground(caller, describe, held => { ctx.foregroundLease = held.id })
        }
      }),
    }), { now: this.options.now }) : this.router
    const result = await router.run(routed, ctx)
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

  private withPoints(intent: Intent, info: WindowInfo): Intent {
    switch (intent.verb) {
      case 'click': case 'set_field': return { ...intent, target: this.spec(intent.target, info) }
      case 'drag': return { ...intent, from: this.spec(intent.from, info), to: this.spec(intent.to, info) }
      case 'scroll_until': return intent.container !== undefined ? { ...intent, container: this.spec(intent.container, info) } : intent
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
