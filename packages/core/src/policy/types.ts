/** Policy vocabulary: what is being asked (ActionClass), what a profile says about it (Effect), and the answer. */
import type { Caller, ScreenErrorCode } from '../types.ts'

/**
 * Clipboard copy also requires authorization for the window act.
 * - clipboard: read, write or copy, and the pastes the helper makes on its own inside a type or a set_value. A session
 *   asks nobody about those: for a caller the class does not allow, the act says `paste: false` and the text is typed.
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
 * A user's rule for one app by bundle id, or for a family of apps by an id prefix ending in `*` (`com.example.*`).
 * The most specific rule that matches an app decides for it, unless the app is on the built-in hidden list:
 * - drive: the caller's profile applies unchanged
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
  /**
   * Bundle id, or an id prefix ending in `*`, to access. No rule opens an app on the built-in hidden list
   * (HIDDEN_DEFAULTS): one that names such an app is read and decides nothing.
   */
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
  /**
   * Hosts no page is opened on at an agent's request (`open` with a `url`), beside this machine itself, which is
   * never opened: a host name, which covers the names under it, an address, or a block such as `192.0.2.0/24`.
   * An address or a block also covers a name that leads to it. See `protectedHost` for how an entry is read.
   */
  protectedHosts?: string[]
}

/**
 * Ephemeral, untrusted screen metadata for a trusted host. Never persist it in audit, `offscreen` apart: that one
 * names nothing on the screen, and the trail keeps it.
 */
export interface ElementFacts {
  role?: string
  label?: string
  secure?: boolean
  ref?: string
  pointLabels?: readonly string[]
  menuPath?: readonly string[]
  /**
   * The element is outside the visible part of its window, by the test a read marks a line `offscreen` by: whoever
   * is asked to approve the act cannot look at what it goes to. Absent for an element in view, for one the frames
   * do not place, for a menu and a point, and from a helper that does not say. An approval that did not say it is
   * not used on an element that has left the view since (docs/target-policy.md).
   */
  offscreen?: true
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
  /** For the action `choose`: the option the request names. The helper then chooses only an option that reads exactly so. */
  option?: string
}

export interface PolicyRequest {
  facts?: Readonly<TargetFacts>
  caller: Caller
  actionClass: ActionClass
  /** The target app. Leave out only when there is no single target (window list, display shot). */
  bundle?: string
  /**
   * Set for a page attached over DevTools whose browser could not be identified: why not. `bundle` is then the app
   * whose rule the page is held to, and a decision that goes by that rule says so instead of calling the page that app.
   */
  unidentified?: string
  /**
   * Set with `unidentified` while the lookup of the page's browser has not told: it failed, or is still running.
   * The answer may yet be an app that is hidden by default, or one the user wrote a rule for, so a call that the
   * rule the page is held to would let through is refused until the lookup has told (see PolicyEngine.evaluate).
   */
  undecided?: true
  /**
   * Set with `unidentified` while the page's browser could not be asked which app it is. The page is held as any
   * unidentified page is, and the browser is asked again: a refusal by the rule it is held to can be sent again.
   */
  unasked?: true
  /** True for macOS's own chrome (Window Server Menubar, Dock, Control Center): allowed without a bundle id when systemChrome is on. */
  systemChrome?: boolean
  /** True when the helper will run the live foreground handoff prompt if the person is active. */
  foregroundHandoff?: boolean
  /** Whether the user is working right now. Unknown counts as active where a profile is idle-only. */
  userActive?: boolean
  /** Shown to the person approving, such as `click "Send" in Mail`. */
  targetDescription?: string
  /**
   * What the decision's line on the audit trail keeps in place of `targetDescription`. A person who approves may be
   * shown what a window shows (the title of their own page, the items of a menu) or what a caller wrote at length,
   * and a line is not the place for that: whoever asks hands the line a text of its own here. Left out, the line
   * keeps `targetDescription`. Empty, it keeps none. Either is held to one line and cut (engine.ts,
   * DESCRIPTION_KEPT). No person is shown this one.
   */
  auditDescription?: string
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
  /**
   * Set when an app's rule decided for a page whose browser could not be identified: the app whose rule that is,
   * and why the browser is not known. The page is not known to be that app.
   */
  heldAs?: string
  unidentified?: string
  /**
   * Set when the decision rests on a browser lookup that has not told: the page was held to a rule in the meantime,
   * or the call was refused because a rule that may be the page's own could not be ruled out. The next lookup may
   * decide otherwise, so a refusal that carries this can be sent again.
   */
  undecided?: true
  /** Set when the decision rests on the rule a page is held to while its browser could not be asked: see PolicyRequest.unasked. */
  unasked?: true
}
