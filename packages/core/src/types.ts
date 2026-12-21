/**
 * Core types shared by every layer. Nothing here knows about a host application: hosts plug in through the ports at
 * the bottom (AuditSink, ApprovalHandler) and identify who is asking with a Caller.
 */

/** Codes a caller can act on. Hosts map them to their own transport (HTTP status, MCP error, exit code). */
export type ScreenErrorCode =
  // contention and staleness: look again or wait, then retry
  | 'busy' | 'others_waiting' | 'not_held' | 'not_leased'
  | 'stale_shot' | 'stale_ref' | 'stale_generation'
  | 'needs_foreground' | 'user_active' | 'minimized' | 'timeout'
  // stop key, lock screen
  | 'stopped' | 'locked'
  // policy
  | 'hidden_app' | 'look_only' | 'policy_denied' | 'approval_denied' | 'approval_unavailable'
  // the person said no when asked to hand over the foreground: not retryable, and no other route gets around it
  | 'user_denied'
  // lookups and input
  | 'no_window' | 'no_shot' | 'bad_point' | 'bad_request' | 'bad_config'
  // a page is waiting on a JavaScript dialog: answer it (act dialog), then go on
  | 'dialog_open'
  // a batch step that had to change something was delivered and changed nothing: look again, or retry in the foreground
  | 'no_effect'
  // an act or intent was delivered and what it was to show could not be checked: nothing is known against it, so look, do not send it again
  | 'inconclusive'
  // infrastructure
  | 'unavailable' | 'no_grant' | 'vla_unavailable' | 'decision_unavailable'

export interface ScreenRefusalOptions { retryable?: boolean; sent?: boolean; expected?: boolean; detail?: Record<string, unknown> }

/** Error codes that reflect Clara Screen enforcing its normal contract rather than an unexpected failure. */
export const EXPECTED_REFUSAL_CODES: ReadonlySet<ScreenErrorCode> = new Set([
  'busy', 'others_waiting', 'not_held', 'not_leased',
  'stale_shot', 'stale_ref', 'stale_generation',
  'user_active', 'minimized',
  'stopped', 'locked',
  'hidden_app', 'look_only', 'policy_denied', 'approval_denied', 'user_denied',
  'no_window', 'no_shot', 'bad_point', 'bad_request', 'bad_config',
  'dialog_open', 'no_grant',
])

/** Helper refusal reasons that reflect documented target guards rather than an unexpected failure. */
export const EXPECTED_REFUSAL_REASONS: ReadonlySet<string> = new Set([
  'disabled', 'secure_field', 'offscreen', 'outside_window', 'blocked', 'no_position',
])

/** A refusal: a code agents act on, a sentence for people, and details such as who holds a window. */
export class ScreenRefusal extends Error {
  readonly code: ScreenErrorCode
  readonly retryable?: boolean
  /**
   * Whether input went out before this refusal: `false` says that none did, `true` that some did or that it is not
   * known. Every refusal of an act or an intent says it. Whoever sent the input says it first, and the session an
   * act ran in has the last word, which is why it can be set after the refusal is made. A refusal of anything else
   * (a read, a lease) leaves it out.
   */
  sent?: boolean
  /** Explicit flag from the helper or caller when a refusal is expected contract behavior. */
  readonly expected?: boolean
  readonly detail?: Record<string, unknown>
  constructor(code: ScreenErrorCode, message: string, options: ScreenRefusalOptions = {}) {
    super(message)
    this.name = 'ScreenRefusal'
    this.code = code
    if (options.retryable !== undefined) this.retryable = options.retryable
    if (options.sent !== undefined) this.sent = options.sent
    if (options.expected !== undefined) this.expected = options.expected
    if (options.detail !== undefined) this.detail = options.detail
  }
  toJSON(): { code: ScreenErrorCode; message: string; retryable?: boolean; sent?: boolean; expected?: boolean; detail?: Record<string, unknown> } {
    return {
      code: this.code, message: this.message,
      ...(this.retryable !== undefined ? { retryable: this.retryable } : {}),
      ...(this.sent !== undefined ? { sent: this.sent } : {}),
      ...(this.expected !== undefined ? { expected: this.expected } : {}),
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
    }
  }
}

/** Whether a refusal is expected contract behavior (explicit flag, expected code, or expected helper reason). */
export function isExpectedRefusal(error: ScreenRefusal): boolean {
  if (error.expected !== undefined) return error.expected
  const reason = typeof error.detail?.reason === 'string' ? error.detail.reason : undefined
  if (reason && EXPECTED_REFUSAL_REASONS.has(reason)) return true
  return EXPECTED_REFUSAL_CODES.has(error.code)
}

/** How many letters are added, dropped, changed or swapped with a neighbour to turn one word into the other. */
function edits(a: string, b: string): number {
  let before: number[] = [], row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j]!, before[j - 2]! + 1)
    }
    before = row
    row = next
  }
  return row[b.length]!
}

/**
 * The accepted key a caller plainly meant by one that is not accepted: the same letters whatever the case and
 * separators (`exact_name`, `exactname` for `exactName`), else one edit away, or two for six letters and more
 * (`apps` for `app`). Nothing for a key too short or too far off to guess at.
 */
export function nearestKey(key: string, accepted: readonly string[]): string | undefined {
  const fold = (k: string): string => k.replace(/[-_\s]/g, '').toLowerCase()
  const given = fold(key)
  // A snake_case alias comes last, so the suggestion is the spelling the schema documents.
  const keys = [...accepted].sort((a, b) => Number(a.includes('_')) - Number(b.includes('_')))
  const same = keys.find(k => fold(k) === given)
  // A key far longer than any accepted one is no slip of the hand, and measuring it costs its length.
  if (same || given.length < 3 || given.length > Math.max(0, ...keys.map(k => k.length)) + 2) return same
  let best: string | undefined, least = given.length < 6 ? 2 : 3
  for (const k of keys) { const d = edits(given, fold(k)); if (d < least) { best = k; least = d } }
  return best
}

/**
 * The given keys that are not accepted, each with the accepted key plainly meant: `meant` for what spelling cannot
 * tell, then the nearest of `near`. A caller's keys are echoed back, and there can be thousands of any length, so
 * eight are kept, each cut to forty letters, with a count of the rest.
 */
export function strayKeys(given: readonly string[], accepted: readonly string[], meant: Readonly<Record<string, string>> = {}, near: readonly string[] = accepted): { stray: (readonly [key: string, meant: string | undefined])[]; more: number } {
  const unknown = given.filter(key => !accepted.includes(key))
  const stray = unknown.slice(0, 8).map(key => [key.length > 40 ? `${key.slice(0, 40)}...` : key, Object.hasOwn(meant, key) ? meant[key] : nearestKey(key, near)] as const)
  return { stray, more: unknown.length - stray.length }
}

/**
 * Refuses a request that carries a key it does not take: names the key, the accepted one plainly meant and the
 * keys it does take. `detail` has the keys and the suggestions as data. `near` keeps a suggestion to the keys
 * that would make sense beside what the request already has.
 */
export function refuseUnknownKeys(what: string, value: Record<string, unknown>, accepted: readonly string[], meant: Readonly<Record<string, string>> = {}, near: readonly string[] = accepted): void {
  const { stray, more } = strayKeys(Object.keys(value), accepted, meant, near)
  if (!stray.length) return
  const named = stray.map(([key, suggestion]) => suggestion ? `${key} (did you mean ${suggestion}?)` : key).join(', ')
  throw new ScreenRefusal('bad_request', `${what} does not take ${named}${more ? ` and ${more} more` : ''}. It takes ${accepted.join(', ')}`, {
    detail: { unknown: stray.map(([key]) => key), ...(more ? { more } : {}), suggestions: Object.fromEntries(stray.filter(([, suggestion]) => suggestion)) },
  })
}

/** A rectangle in global points, origin at the top left of the main display. */
export interface Frame { x: number; y: number; width: number; height: number }
export interface Size { width: number; height: number }
export interface Point { x: number; y: number }
/** A point in the pixels of a screenshot, named by the shot's id. */
export interface ShotPoint { shot: string; x: number; y: number }
/** A rectangle in the pixels of a screenshot, named by the shot's id. */
export interface ShotRegion { shot: string; x: number; y: number; width: number; height: number }

/** A JavaScript dialog a page is waiting on (alert, confirm, prompt, or the question asked before leaving a page). */
export interface PageDialog {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload'
  message: string
  /** What a prompt holds before anything is typed into it. */
  defaultPrompt?: string
}

/**
 * A page's dialog as a caller is told of it: by the window list, by an act or an intent, by a call to the page by
 * its method, and as the caller leaves. Whole for a caller that is given the text of the page. For any other the
 * dialog's kind with `axWithheld`: the dialog is open, and what it says (`message`) and what a prompt came filled
 * with (`defaultPrompt`) are left out. They are the page's text, which goes only to a caller that may read the
 * page's accessibility tree without anyone being asked (`observe.ax`), and in the answer of a call that was itself
 * let read it. The word is the one `axWithheld` on a look is: the code a read would be refused with, or
 * `needs_approval`.
 */
export interface DialogTold {
  type: PageDialog['type']
  message?: string
  defaultPrompt?: string
  axWithheld?: string
}

export interface WindowInfo {
  window: number
  frame: Frame
  pid?: number
  /** Missing for apps without a bundle id, which policy treats as look-only. For a page with `detail`, see there. */
  bundle?: string
  app?: string
  title?: string
  display?: number
  minimized?: boolean
  onScreen?: boolean
  /** The window is the frontmost one, when the capability layer says which is. */
  front?: boolean
  /**
   * The caller that asks opened this window itself (`open` with a `url`), so it is one of its own: it counts
   * against the caller's `ownWindows`, and a page it opens next may go into it. Never set for any other caller.
   */
  own?: true
  /** Bumped by the capability layer when the window's content structure changes. */
  generation?: number
  /** The window is part of macOS itself (menu bar extras, the Dock, Control Center). Listed unless `systemChrome` is switched off. */
  systemChrome?: boolean
  /**
   * The window-server layer, when the helper says one that is not an ordinary window's 0: 3 is a floating panel, 8 a
   * modal panel or an alert, 101 a pop-up menu. A sheet is at 0. It tells two windows with no title apart.
   */
  layer?: number
  /**
   * For an Open or Save panel, which AppKit runs in its own service and lists under that service's name: the name of
   * the app it is shown for (`TextEdit`).
   */
  panelFor?: string
  /**
   * Only on a page attached over DevTools whose browser could not be identified. The page is then held to the rule
   * of an app without being known to be that app: `bundle` is that app's id (`heldAs` repeats it, so nobody has to
   * guess which of the two a bundle id is), and `unidentified` says why the browser is not known. `undecided` is
   * there while the lookup has not told (it failed, or is still running): the answer may yet be an app that is
   * hidden, so the page is listed unread, with no title and no size, and a call on it is refused until it has told.
   * `unasked` is there while the browser could not be asked which app it is: the page is held as said, the browser
   * is asked again, and its own rule takes over once it has told.
   */
  detail?: { heldAs: string; unidentified: string; undecided?: true; unasked?: true }
  /** For a page attached over DevTools: the JavaScript dialog it is waiting on. Nothing else reaches the page until it is answered. */
  dialog?: DialogTold
}

export interface DisplayInfo { display: number; frame: Frame; scale: number; main?: boolean }

/** Who is asking. `id` is the stable identity that leases and policy bindings key on. */
export interface Caller {
  id: string
  name: string
  /** Overlay cursor colour as `#rrggbb`. The helper draws anything else in pink: see hexColour and callerColour. */
  colour?: string
  /** Free-form tier a host assigns (for example a model family); policy can bind a profile to it. */
  trustTier?: string
  metadata?: Record<string, unknown>
}

/** One line of the audit trail. `event` is dotted, such as `policy.decision` or `lease.granted`. */
export interface AuditEntry {
  at: number
  event: string
  /** Who asked, without the cursor colour: see auditCaller. */
  caller?: Caller
  actionClass?: string
  bundle?: string
  effect?: string
  reason?: string
  detail?: Record<string, unknown>
}

/**
 * A caller as an audit entry names it. The id says who asked and the tier says why policy decided as it did. The
 * colour is how their cursor is drawn: it is the helper's to know, and would only repeat itself on every line.
 */
export function auditCaller(caller: Caller): Caller {
  const { colour: _colour, ...who } = caller
  return who
}

export interface AuditSink { record(entry: AuditEntry): void | Promise<void> }

export interface ApprovalRequest {
  facts?: Readonly<import('./policy/types.ts').TargetFacts>
  id: string
  caller: Caller
  actionClass: string
  bundle?: string
  targetDescription?: string
  /** Why policy asked, in a sentence a person can read. */
  reason: string
  profile: string
}

export interface ApprovalResponse { approved: boolean; reason?: string; by?: string }

export interface ApprovalHandler { requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> }
