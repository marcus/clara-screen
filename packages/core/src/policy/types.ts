/** Policy vocabulary: what is being asked (ActionClass), what a profile says about it (Effect), and the answer. */
import type { Caller, ScreenErrorCode } from '../types.ts'

/**
 * Clipboard copy also requires authorization for the window act.
 * - clipboard: read, write or copy
 * - observe.metadata: window list, display bounds
 * - observe.ax: accessibility tree text
 * - observe.pixels: screenshots, video frames
 * - act.background: AX actions, window-targeted events, CDP
 * - act.foreground: focus or raise, the real pointer, global shortcuts
 * - act.sensitive: secure fields, payment, authentication, consent and verification prompts, and any act the caller marks as sensitive
 */
export type ActionClass = 'observe.metadata' | 'observe.ax' | 'observe.pixels' | 'act.background' | 'act.foreground' | 'act.sensitive' | 'clipboard'

export type Effect = 'allow' | 'prompt' | 'deny'

/**
 * A user's rule for one app, by bundle id:
 * - drive: the caller's profile applies unchanged (also opens an app hidden by default)
 * - look: observation follows the profile; every act class is denied
 * - hidden: everything is denied, and the capability layer excludes the app from capture
 * - prompt: observation follows the profile; every act class the profile allows needs approval
 */
export type BundleAccess = 'drive' | 'look' | 'hidden' | 'prompt'

export interface RiskProfile {
  name: string
  description?: string
  effects: Record<Exclude<ActionClass, 'clipboard'>, Effect> & { clipboard?: Effect }
  /** act.foreground is refused as `user_active` unless the user is known to be idle. */
  idleOnlyForeground?: boolean
}

/** Everything is optional: an empty config is the `concurrent` profile with the built-in hidden apps. */
export interface PolicyConfig {
  defaultProfile?: string
  /** Bundle id to access. Overrides the built-in hidden defaults. */
  bundles?: Record<string, BundleAccess>
  /** Caller id to profile name. Wins over a trust-tier binding. */
  callers?: Record<string, string>
  /** Caller trust tier to profile name. */
  trustTiers?: Record<string, string>
  /** User-defined profiles by name. Built-in names cannot be redefined. */
  profiles?: Record<string, RiskProfile>
  /**
   * A preference, not a permission: whether macOS's own windows (menu bar extras, the Dock, Control Center) are
   * listed and can be driven like any other. On unless set to `false`, under every profile.
   */
  systemChrome?: boolean
}

/** Ephemeral, untrusted screen metadata for a trusted host. Never persist it in audit. */
export interface ElementFacts {
  role?: string
  label?: string
  secure?: boolean
  ref?: string
  pointLabels?: readonly string[]
  menuPath?: readonly string[]
}

export interface TargetFacts extends ElementFacts {
  act: import('../capabilities/types.ts').ActKind
  method: import('../capabilities/types.ts').ActMethod
  bundle: string
  window: number
  generation: number
  title: string
  browserHost?: string
  destination?: ElementFacts
  keys?: readonly string[]
  textLength?: number
  hasNewline?: boolean
  confirm?: boolean
  action?: string
}

export interface PolicyRequest {
  facts?: Readonly<TargetFacts>
  caller: Caller
  actionClass: ActionClass
  /** The target app. Leave out only when there is no single target (window list, display shot). */
  bundle?: string
  /** True for macOS's own chrome (Window Server Menubar, Dock, Control Center): allowed without a bundle id when systemChrome is on. */
  systemChrome?: boolean
  /** True when the helper will run the live foreground handoff prompt if the person is active. */
  foregroundHandoff?: boolean
  /** Whether the user is working right now. Unknown counts as active where a profile is idle-only. */
  userActive?: boolean
  /** Shown to the person approving, such as `click "Send" in Mail`. */
  targetDescription?: string
  /**
   * The action classes a person has already said yes to in the same piece of work, such as one intent that tries
   * several routes. authorize() does not ask again about a class in it, and adds a class when a person says yes.
   * It answers a prompt and nothing else: every rule is still evaluated on every call. Keep one set per intent on
   * one app for one caller, never one per session, and a set of its own for input that takes the front or the
   * real pointer: a class such as `act.sensitive` stands for both kinds of input, and a yes to the quiet kind is
   * not a yes to the other. A request with `facts` ignores it: an approval of one target is never an approval of
   * the next.
   */
  approvedEarlier?: Set<ActionClass>
}

export interface PolicyDecision {
  classifiedAs?: 'act.sensitive'
  effect: Effect
  reason: string
  /** The profile that applied to this caller. */
  profile: string
  /** The rule that decided, such as `profile:supervised:act.foreground` or `bundle:com.apple.Mail:look`. */
  matchedRule: string
  /** From evaluate(): approval is still needed. From authorize(): the answer came from the approval path. */
  requireApproval: boolean
  /** Set whenever the effect is not `allow`. */
  code?: ScreenErrorCode
  retryable?: boolean
}
