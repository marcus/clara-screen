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
  // a batch step that had to change something was delivered and changed nothing: look again, or retry in the foreground
  | 'no_effect'
  // infrastructure
  | 'unavailable' | 'no_grant' | 'vla_unavailable'

export interface ScreenRefusalOptions { retryable?: boolean; detail?: Record<string, unknown> }

/** A refusal: a code agents act on, a sentence for people, and details such as who holds a window. */
export class ScreenRefusal extends Error {
  readonly code: ScreenErrorCode
  readonly retryable?: boolean
  readonly detail?: Record<string, unknown>
  constructor(code: ScreenErrorCode, message: string, options: ScreenRefusalOptions = {}) {
    super(message)
    this.name = 'ScreenRefusal'
    this.code = code
    if (options.retryable !== undefined) this.retryable = options.retryable
    if (options.detail !== undefined) this.detail = options.detail
  }
  toJSON(): { code: ScreenErrorCode; message: string; retryable?: boolean; detail?: Record<string, unknown> } {
    return {
      code: this.code, message: this.message,
      ...(this.retryable !== undefined ? { retryable: this.retryable } : {}),
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
    }
  }
}

/** A rectangle in global points, origin at the top left of the main display. */
export interface Frame { x: number; y: number; width: number; height: number }
export interface Size { width: number; height: number }
export interface Point { x: number; y: number }
/** A point in the pixels of a screenshot, named by the shot's id. */
export interface ShotPoint { shot: string; x: number; y: number }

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
  /** Bumped by the capability layer when the window's content structure changes. */
  generation?: number
  /** The window is part of macOS itself (menu bar extras, the Dock, Control Center). Listed unless `systemChrome` is switched off. */
  systemChrome?: boolean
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
}

export interface DisplayInfo { display: number; frame: Frame; scale: number; main?: boolean }

/** Who is asking. `id` is the stable identity that leases and policy bindings key on. */
export interface Caller {
  id: string
  name: string
  /** Overlay cursor colour. */
  colour?: string
  /** Free-form tier a host assigns (for example a model family); policy can bind a profile to it. */
  trustTier?: string
  metadata?: Record<string, unknown>
}

/** One line of the audit trail. `event` is dotted, such as `policy.decision` or `lease.granted`. */
export interface AuditEntry {
  at: number
  event: string
  caller?: Caller
  actionClass?: string
  bundle?: string
  effect?: string
  reason?: string
  detail?: Record<string, unknown>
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
