/** Constants and plain helpers the parts of DesktopSession share: refusals, the call context, text and window checks. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { normaliseRole } from '../capabilities/ax-backend.ts'
import { bounded, heldRole } from '../capabilities/helper-port.ts'
import type { AxTreeOptions } from '../capabilities/helper-port.ts'
import { sentSoFar } from '../capabilities/sent.ts'
import { CONSENT_BUNDLE_IDS, GATED_PROMPT_BUNDLE_IDS, SENSITIVE_BUNDLE_IDS, blockerMessage } from '../capabilities/types.ts'
import type { BlockerInfo } from '../capabilities/types.ts'
import type { VlaRunResult } from '../capabilities/vla-backend.ts'
import { leaseLabel } from '../leases.ts'
import type { LeaseKey } from '../leases.ts'
import { isActClass } from '../policy/index.ts'
import type { ActionClass } from '../policy/index.ts'
import { ScreenRefusal } from '../types.ts'
import type { Caller, PageDialog, ShotPoint, WindowInfo } from '../types.ts'
import type { AfterShot, Changed, RouteStep } from './types.ts'
import type { AxElement, Call, HandbackFields, OwnerSnapshot, PointInput, SessionActResult } from './session-types.ts'

export const openedSince = (before: OwnerSnapshot, after: WindowInfo[]) => {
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

/** The budget limits starting new reads. An in-flight helper operation has its own deadline. */
export async function poll<T>(ms: number, read: () => Promise<T>, done: (result: T) => boolean) {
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
  if ((request.act !== 'click' && request.act !== 'press') || request.method === 'event' || request.method === 'foreground' || request.method === 'hid' || !element) return BORROW_ELEMENT_ERROR
  // Left, once and no modifier are what a click is that names none of them, and what a client that writes every key out says.
  const { button, count, mods } = request
  if ((button ?? 'left') !== 'left' || (count ?? 1) !== 1 || !(mods == null || (Array.isArray(mods) && mods.length === 0))) return BORROW_PLAIN_ERROR
  return undefined
}
/** generation holds an act to the read of the window its target came from. Nothing holds an act on a page to one, so taken there it would be dropped, and the check with it. */
export const PAGE_GENERATION_ERROR = 'an act on a page over DevTools (method cdp, or a headless page) is not held to a read of the window, so it takes no generation'

/** What each entry of `lines` holds, in order. */
export const TEXT_COLUMNS = ['text', 'x', 'y', 'width', 'height'] as const
export const WINDOW_ACTIONS = ['close', 'minimize', 'restore'] as const
/**
 * The apps every act on is `act.sensitive` under: the lock screen and the system's own password, Touch ID and
 * Gatekeeper prompts, from the blocker table so the two cannot drift apart. The privacy consent prompts
 * (`CONSENT_BUNDLES`) are not here: a consent window is reported as a `tcc_modal` blocker and driven as an
 * ordinary window, so an agent that was told to answer one can; its `open` and `quit` stay gated. Reading a
 * prompt is not an act. System Settings is not here either: it is driven like any app, macOS guards the settings
 * that matter with these prompts, and a person who wants to be asked first sets
 * `"com.apple.systempreferences": "prompt"` in the policy's `bundles`.
 */
export const SENSITIVE_BUNDLES: readonly string[] = SENSITIVE_BUNDLE_IDS
/** The privacy consent prompts: reported as blockers, answered as ordinary windows, gated on `open` and `quit`. */
export const CONSENT_BUNDLES: readonly string[] = CONSENT_BUNDLE_IDS
/** Prompt apps whose `open` or `quit` is `act.sensitive`: the sensitive ones plus the consent prompts. */
export const GATED_PROMPT_BUNDLES: readonly string[] = GATED_PROMPT_BUNDLE_IDS
export const OPEN_SETTLE_MS = 350
/** How long the picture after an act may take while its caller holds the foreground (`SessionOptions.afterShotFrontMs`). */
export const AFTER_SHOT_FRONT_MS = 2_000
/** The longest time a timer takes. Given a longer one, or one without end, it would run out at once. */
export const TIMER_MAX_MS = 2 ** 31 - 1
/** AppKit's out-of-process Open and Save panels: windows of this service, shown under the name of the app that asked. */
export const PANEL_SERVICE_BUNDLE = 'com.apple.appkit.xpc.openandsavepanelservice'
export const HELPER_LEASE_MS = 60_000
/** How much longer than the helper a close is watched for the window to go, or for its app to ask something first. */
export const CLOSE_SETTLE_MS = 1_000
export const WINDOW_CACHE_MS = 1_500
export const USED_WINDOWS_MAX = 256
/**
 * The outlines a session keeps to say what changed since: for one caller those of the windows it read or acted in
 * last, and those of the callers that were given one last.
 */
export const OUTLINES_PER_CALLER = 4, OUTLINE_CALLERS = 16
/** The bytes a `changed` block takes as JSON, and the time it takes: what a call gets that names neither, and the least and the most it can name. */
export const CHANGED_BYTES = 1024, CHANGED_BYTES_MIN = 256, CHANGED_BYTES_MAX = 8192
export const CHANGED_MS = 500, CHANGED_MS_MIN = 50, CHANGED_MS_MAX = 5000
/** What a read for a `changed` block is given less than the time that is left, so that its answer arrives within it. */
export const CHANGED_REPLY_MS = 50
/** How many windows that opened a `changed` block reads, how many of the first lines of each it gives, and the bytes that read is given. */
export const OPENED_WINDOWS = 4, OPENED_LINES = 6, OPENED_BYTES = 1024
/** As a line of an outline shows a label: 80 characters of a title, then an ellipsis. */
export const shownTitle = (title: string): string => { const letters = [...title]; return letters.length > 80 ? `${letters.slice(0, 80).join('')}…` : title }
/** The most dialogs one page has dismissed as its caller leaves: a page can open one after another without end. */
export const MOST_EXIT_DIALOGS = 4

export const isShotPoint = (p: PointInput): p is ShotPoint => 'shot' in p
/** What a policy request says of a page whose browser is not known: why not, and whether the lookup or the browser may yet tell. */
export const unidentified = (info?: WindowInfo): { unidentified?: string; undecided?: true; unasked?: true } =>
  info?.detail ? { unidentified: info.detail.unidentified, ...(info.detail.undecided ? { undecided: true } : {}), ...(info.detail.unasked ? { unasked: true } : {}) } : {}
export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** Whether a target aims by a ref, a point or a shot, whatever else it holds: such a target is not one by its words. */
export const pointAim = (target: object): target is PointInput => 'ref' in target || 'point' in target || 'shot' in target
/** A count or a number of milliseconds as a helper says it: a whole number, zero or more. Anything else is not passed on. */
export const wholeNumber = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** Roles whose value is what was typed into them: it is given even when empty, or the same as the name. */
const TEXT_ROLES: ReadonlySet<string> = new Set(['textfield', 'textarea', 'combobox', 'searchfield'])
/** The bytes a read's text may take, as the helper counts them: 8192 unasked, 512 to 65536, and any size down to 0 for a read by ref. */
export const axByteLimit = (options: Pick<AxTreeOptions, 'maxBytes' | 'ref'>): number =>
  Math.min(65536, Math.max(options.ref ? 0 : 512, Number.isFinite(options.maxBytes) ? Math.floor(options.maxBytes!) : 8192))
/**
 * The most bytes of each text in the `element` of a search's only match, as in the helper. A search asked for a line,
 * so what comes beside it stays small: enough for a dialog's message or a path, and a longer text says what is left.
 */
export const AX_ONLY_MATCH_BYTES = 512

/**
 * The helper's element as a caller reads it: its text, and nothing its line in the tree already says. Each text is
 * held to `limit` bytes here too, whatever the helper sent: a released helper sends a label whole, however long. What
 * that leaves out is added to what the helper said it left out. A password field keeps its label only, whatever the
 * helper sent: no value, no selection, and no count of what is left that would tell how long either is.
 */
export function axElement(raw: unknown, limit: number): AxElement | undefined {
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
export function heldActed<T>(acted: T): T {
  if (!isObject(acted)) return acted
  const role = typeof acted.role === 'string' ? heldRole(acted.role) : undefined
  const label = typeof acted.label === 'string' ? bounded(acted.label, ACTED_LABEL_BYTES) : undefined
  const cut = role !== undefined && role !== acted.role
  if (!cut && !label?.left) return acted
  return { ...acted, ...(cut ? { role } : {}), ...(label?.left ? { label: label.text, labelLeft: label.left } : {}) }
}

/** The call the running code is part of, if its host said so. */
export const calls = new AsyncLocalStorage<Call>()
/**
 * What a call is told once its client has cancelled it. No other call is. It says of itself that it can be made
 * again, but not once input of the call it is part of went out (capabilities/sent.ts): the same call would send that
 * input a second time. That is asked where the cancel is seen, so it holds on every way out: a refusal of the helper
 * that counts nothing (a paste, a value that was written, a click), and a wait for a check that the cancel cut short.
 */
export const cancelledCall = (): ScreenRefusal => new ScreenRefusal('stopped', 'The client cancelled this call. It sends no more input', { retryable: !sentSoFar(), detail: { reason: 'cancelled' } })
/**
 * Whether a refusal's detail counts or marks input of its call that went out before the call ended, by the marks
 * `leftNothing` reads: characters, key combinations, the click or press that put the keyboard in a field, part of a
 * pointer gesture, or a way of clicking that was delivered. A call that says so is not one to make again whole.
 */
export const wentOut = (detail: Record<string, unknown> | undefined): boolean => !!detail && (
  [detail.typedChars, detail.combosSent].some(count => typeof count === 'number' && count > 0) ||
  detail.partialDelivery === true || detail.focusClick === true || detail.focusPress === true ||
  (Array.isArray(detail.tried) && detail.tried.some(way => way?.delivered === true)))
/**
 * Whether a stop refuses what a class stands for: whatever changes something, and the clipboard, which is the
 * person's to read as well. Reads of windows go on for a caller that is stopped.
 */
export const stopRefuses = (actionClass: ActionClass): boolean => isActClass(actionClass) || actionClass === 'clipboard'
/** What a caller is told while the person has everything stopped, in the helper's own words. */
export const allStopped = (): ScreenRefusal => new ScreenRefusal('stopped', 'Screen control is stopped. The user can re-arm it', { retryable: false, detail: { reason: 'all_stopped' } })
/**
 * A stop that ended a lease and is over since, because the person armed the helper again. What it ended stays ended:
 * input under that lease is told which stop it was, not that everything is stopped now.
 */
export const stopIsOver = (caller: Caller, onAgent: boolean): ScreenRefusal => new ScreenRefusal('stopped',
  `${onAgent ? `The user stopped ${caller.name}` : 'The user stopped screen control'}, which ended the lease this ran under. Screen control has been re-armed since: look at what was sent, then take the lease again`,
  { retryable: false, detail: { reason: onAgent ? 'agent_stopped' : 'all_stopped' } })
/**
 * A stop that reached a batch and is over since, because the person armed the helper again. What it held stays held:
 * a step of that batch that would change something is told which stop it was, not that everything is stopped now.
 */
export const stopHoldsBatch = (caller: Caller, onAgent: boolean): ScreenRefusal => new ScreenRefusal('stopped',
  `${onAgent ? `The user stopped ${caller.name}` : 'The user stopped screen control'}, and that stop holds the rest of this batch: nothing more of it is sent. Screen control has been re-armed since: look at what was sent, then start again`,
  { retryable: false, detail: { reason: onAgent ? 'agent_stopped' : 'all_stopped' } })
/**
 * What a caller is told while the screen is locked about a change that does not pass through the helper: the
 * helper's own words, and the flag its refusal of an act has. Nothing was sent, and the same call works once a
 * person has unlocked the screen.
 */
export const screenLocked = (): ScreenRefusal => new ScreenRefusal('locked', blockerMessage('locked'), { retryable: true, detail: { reason: 'locked' } })
/**
 * A wait. It ends at once, as `stopped`, when the call it is part of is cancelled. The cancel is heard in the code
 * that aborts the signal, a client's notice, which is no part of this call. So what ends the wait is tied to the
 * call that waits: the refusal is made as that call's, and says what that call sent.
 */
export const sleep = (ms: number): Promise<void> => new Promise((resolve, reject) => {
  const cancelled = calls.getStore()?.cancelled
  if (cancelled?.aborted) return reject(cancelledCall())
  const end = AsyncLocalStorage.bind(() => { clearTimeout(timer); reject(cancelledCall()) })
  const timer = setTimeout(() => { cancelled?.removeEventListener('abort', end); resolve() }, ms)
  cancelled?.addEventListener('abort', end, { once: true })
})
/** An op the helper on the other end does not have: an older helper, which is asked the way it does understand. */
export const isUnknownOp = (error: unknown): boolean => error instanceof ScreenRefusal && error.code === 'bad_request' && /unknown op/i.test(error.message)
export const isForegroundStep = (step: RouteStep): boolean => step === 'foreground' || step === 'vla+foreground'
/**
 * A name as a person reads it: case and accents apart, like the helper's own app filter, and every kind of space, or
 * a run of them, as one plain space. A title has the no-break space its app put there ("9:41\u202fAM"), which nobody
 * types into a filter.
 */
export const fold = (v: string): string => v.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/gu, ' ').toLowerCase()
/** The words a listing's titles are kept to, if any. Text only: anything else would be dropped, and every window listed. */
export function titleFilter(options: { titleContains?: unknown }): string | undefined {
  const words = options.titleContains
  if (words === undefined) return undefined
  if (typeof words !== 'string') throw new ScreenRefusal('bad_request', 'titleContains is text: part of a window title')
  return words.trim() || undefined
}
/** Whether a window's title holds the words. Undefined when the window has no title to read. */
export const titleHas = (title: string | undefined, words: string): boolean | undefined => title === undefined ? undefined : fold(title).includes(fold(words.trim()))
/**
 * How long a wait rests before it looks again: 150 ms, or as long as the last look took (a second at most), so a
 * slow read or listing never keeps the helper busy more than half the time.
 */
export const restAfter = (tookMs: number): number => Math.min(1_000, Math.max(150, tookMs))
/**
 * How long a gone wait that has found no match yet goes on looking before it answers that it never saw one. What it
 * waits for may not have shown yet: a "Saving" line comes a moment after the press that starts the work. The wait's
 * own budget ends it sooner.
 */
export const NEVER_SEEN_MS = 1_000
/** What a gone wait asks for while the element is still there: room for a line or two of it, not a page of matches on every look. */
export const GONE_READ_BYTES = 1024
/**
 * The rest between two looks of a wait. It ends early when the wait's caller cancels it, and it rests on `sleep`, so
 * whatever ends a sleep ends the wait as well.
 */
export const pause = async (ms: number, signal?: AbortSignal): Promise<void> => {
  if (!signal) return sleep(ms)
  if (signal.aborted) return
  let wake = (): void => {}
  const cancelled = new Promise<void>(resolve => { wake = resolve })
  signal.addEventListener('abort', wake, { once: true })
  try { await Promise.race([sleep(ms), cancelled]) } finally { signal.removeEventListener('abort', wake) }
}
/** What a wait answers once its caller has cancelled it: nothing more is read, and nothing is known. */
export const cancelledWait = (detail: Record<string, unknown>): ScreenRefusal =>
  new ScreenRefusal('stopped', 'The wait was cancelled before it had an answer.', { retryable: true, detail: { reason: 'cancelled', ...detail } })
/** The element lines a filtered read ends with: its matches, after any open surfaces, which a read lists first. */
export function matchLines(text: string, refs: number): string[] {
  const lines = text.split('\n').filter(line => line.trim())
  const elements = lines.filter(line => /^\s*\S+ \S+ "/.test(line))
  return (elements.length ? elements : lines).slice(-Math.max(1, refs)).map(line => line.trim())
}
/** The first whole lines, 400 characters at most: enough in a refusal's detail to see what stayed without reading again. */
export function firstLines(lines: readonly string[], max = 400): string {
  let out = ''
  for (const line of lines) {
    if (out && out.length + line.length + 1 > max) break
    out += (out ? '\n' : '') + line.slice(0, max)
  }
  return out
}
/** Whether a line carries bounds at most one point high or wide: a widget collapsed out of sight but left in the tree. */
export function collapsed(line: string): boolean {
  const size = / @-?\d+,-?\d+ (\d+)×(\d+)(?: \(\d+ elements, \d+ actionable\))?(?: in .+)?$/.exec(line)
  return size !== null && (Number(size[1]) <= 1 || Number(size[2]) <= 1)
}

/** What an act did to get the keyboard onto its field, for the audit: a click that went, and keys sent unconfirmed. */
export function focusAudit(from: { focusClick?: unknown; focusConfirmed?: unknown } | undefined): { focusClick?: true; focusConfirmed?: false } {
  return { ...(from?.focusClick === true ? { focusClick: true as const } : {}), ...(from?.focusConfirmed === false ? { focusConfirmed: false as const } : {}) }
}

/** Whether an act's answer names the option that had the keyboard when its confirm's Return went: in its own field, or in the helper's reply. */
export const namesConfirmOption = (result: SessionActResult): boolean => result.confirmOption !== undefined || result.raw.confirm_option !== undefined

/** That option taken out of an answer, from both places. That the keyboard was on an option stays (`optionAtConfirm`). */
export function forgetConfirmOption(result: SessionActResult): void {
  delete result.confirmOption
  if (result.raw.confirm_option !== undefined) { const { confirm_option: _, ...raw } = result.raw; result.raw = raw }
}

/** A refusal with the picture taken after the act it refused in its detail (`afterShot`). Any other error, or no picture, is as it came. */
export function pictured(error: unknown, after: AfterShot | undefined): unknown {
  if (!after || !(error instanceof ScreenRefusal)) return error
  return new ScreenRefusal(error.code, error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), detail: { ...error.detail, afterShot: after } })
}

/** A refusal with what changed after the act it refused in its detail (`changed`), saying `sent` as the one it was made from. */
export function withChanged(error: ScreenRefusal, changed: Changed): ScreenRefusal {
  return new ScreenRefusal(error.code, error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), ...(error.sent !== undefined ? { sent: error.sent } : {}), detail: { ...error.detail, changed } })
}

export function noteVlaHandback(results: VlaRunResult[], handback: HandbackFields | undefined, detail?: Record<string, unknown>): void {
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
 * The DevTools methods that ask the browser to bring a page forward. A call of one is the act's own word that the
 * browser in front is its doing: the watch on the front hands it back whatever the person did just before.
 */
export const TO_FRONT = new Set(['Page.bringToFront', 'Target.activateTarget'])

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
export const PAGE_READS: ReadonlySet<string> = new Set([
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
export function withFront(error: unknown, restored: boolean | undefined): unknown {
  if (!(error instanceof ScreenRefusal) || restored === undefined) return error
  return new ScreenRefusal(error.code, error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), detail: { ...error.detail, tookFocus: true, focusRestored: restored } })
}

/** Guidance when an act targeted a macOS system dialog (a known blocker window) and the dialog did not respond. */
export function unresponsiveBlockerHint(blocker: BlockerInfo): string {
  const lead = blocker.message ? blocker.message[0]!.toUpperCase() + blocker.message.slice(1) : 'A macOS system dialog is waiting for a person'
  if (blocker.kind === 'tcc_modal') return `${lead}. Use desktop_consent to accept or deny it by button label.`
  return `${lead}. The system dialog did not respond; a person needs to act directly in macOS.`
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
export function heldByAnotherClient(error: unknown): ScreenRefusal | undefined {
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
export function leftNothing(error: unknown): boolean {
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
export const givenBackUnderCall = (key: LeaseKey): ScreenRefusal => new ScreenRefusal('not_held',
  `This caller gave back ${leaseLabel(key)} while this call was using it, which ended the call there. Look at what it left before sending more`,
  { retryable: true, detail: { reason: 'released' } })
/** The reasons of a refusal that this session makes when the lease a call was using was given back by its caller, or ended in another way. */
export const LEASE_GONE: ReadonlySet<unknown> = new Set(['released', 'lease_ended'])
/**
 * A call that ended because its lease was given back or is gone says of itself that it can be made again. Not once
 * input of it went out, or may have: the same call would send that input a second time. Whether any did is known
 * last by the session the call ran in (`ScreenRefusal.sent`), which is why this is asked there, of the refusal that
 * `act` ends with.
 */
export function notAgainOnceSent(refusal: ScreenRefusal): ScreenRefusal {
  if (refusal.sent !== true || refusal.retryable !== true || !LEASE_GONE.has(refusal.detail?.reason)) return refusal
  return new ScreenRefusal(refusal.code, refusal.message, { retryable: false, sent: true, ...(refusal.detail ? { detail: refusal.detail } : {}) })
}
/**
 * How long the helper has to take a caller's cursor down once the caller gave everything back: for its list of
 * windows, and again for the cursor. The leases are given back by then, and the release waits for no more than this.
 */
export const CURSOR_DOWN_MS = 2_000
/**
 * What a release says of the front when the helper was told that the foreground lease ended and its answer was
 * late, refused or lost. A lease that took nothing is answered with no word of the front, so this is not that.
 */
export const FRONT_NOT_SAID = 'the helper did not say what became of the front when the foreground was given back, so it is not known whether the app that was in front before is in front again'

/**
 * Whether a refusal says of itself that input went out, or may have: a count of what did, a click or a press that
 * went for the keyboard, a way of clicking that was delivered, part of a drag, or `delivery_unknown`. No answer says
 * `sent: false` beside one of these.
 */
export function namesInput(refusal: ScreenRefusal): boolean {
  const d = refusal.detail
  if (!d) return false
  return d.reason === 'delivery_unknown' || d.partialDelivery === true || d.focusClick === true || d.focusPress === true
    || [d.typedChars, d.combosSent, d.pressesSent].some(n => typeof n === 'number' && n > 0)
    || (Array.isArray(d.tried) && d.tried.some(way => way?.delivered === true))
}

/** Where an act goes, as the audit trail keeps it: the app's name, or the window's number. Never a title, which is what the window shows. */
export const keptWhere = (info: WindowInfo, window: number = info.window): string => info.app || `window ${window}`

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

