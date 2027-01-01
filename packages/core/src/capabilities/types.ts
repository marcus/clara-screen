/**
 * Layer 1 vocabulary: surfaces, backends, blockers and the low-level act request. Nothing here decides whether a
 * caller may do something; that is Layer 2 (policy). Backends report what the surface says and never refuse on
 * their own opinion.
 */
import { ScreenRefusal } from '../types.ts'
import type { Frame, Point, Size, WindowInfo } from '../types.ts'

/** Where input lands. Only `local-macos` shares a pointer with a person. */
export type SurfaceTarget = 'local-macos' | 'headless-cdp' | 'tart-vm' | 'linux-wayland'
export const SURFACE_TARGETS: readonly SurfaceTarget[] = ['local-macos', 'headless-cdp', 'tart-vm', 'linux-wayland']

export type BackendId = 'ax' | 'window_event' | 'foreground_event' | 'cdp' | 'vla' | 'decision'
export const BACKEND_IDS: readonly BackendId[] = ['ax', 'window_event', 'foreground_event', 'cdp', 'vla', 'decision']

export interface BackendHealth {
  id: BackendId
  available: boolean
  /** Why not, in a few words: `unconfigured`, `circuit_open`, `no_grant`, a socket error. */
  reason?: string
  surface: SurfaceTarget
  checkedAt: number
  detail?: Record<string, unknown>
}

export interface CapabilityBackend {
  readonly id: BackendId
  readonly surface: SurfaceTarget
  health(options?: { force?: boolean }): Promise<BackendHealth>
}

// Blockers

/** Things the OS puts in the way that no amount of retrying gets past. */
export type BlockerKind = 'locked' | 'tcc_modal' | 'auth_sheet' | 'verification_gate'
export const BLOCKER_KINDS: readonly BlockerKind[] = ['locked', 'tcc_modal', 'auth_sheet', 'verification_gate']

export interface BlockerInfo {
  kind: BlockerKind
  message: string
  surface: SurfaceTarget
  /** What noticed it: `helper.hello`, `window_list`, `refusal`, `blocked_by`, `page_text`, `consent_intent`. */
  detectedBy: string
  window?: number
  app?: string
  bundle?: string
  title?: string
}

/**
 * The macOS agents that draw the lock screen and the password, consent and Gatekeeper prompts, each under the bundle
 * id its Info.plist reports, lower-cased. Read on macOS 26.7 from loginwindow.app, ScreenSaverEngine.app,
 * SecurityAgent.bundle, coreautha.bundle (LocalAuthentication.UIAgent), authorizationhost.bundle,
 * UserNotificationCenter.app, universalAccessAuthWarn.app and CoreServicesUIAgent.app. An id no agent reports
 * matches no window, so add one only with the bundle it was read from.
 */
const BLOCKER_BUNDLES: Readonly<Record<string, BlockerKind>> = {
  'com.apple.loginwindow': 'locked',
  'com.apple.screensaver.engine': 'locked',
  'com.apple.securityagent': 'auth_sheet',
  'com.apple.localauthentication.uiagent': 'auth_sheet',
  'com.apple.authorizationhost': 'auth_sheet',
  'com.apple.usernotificationcenter': 'tcc_modal',
  'com.apple.accessibility.universalaccessauthwarn': 'tcc_modal',
  'com.apple.coreservices.uiagent': 'verification_gate',
}
/** The bundle ids above, lower-cased: every window of one is reported as a blocker, whatever its class. */
export const BLOCKER_BUNDLE_IDS: readonly string[] = Object.freeze(Object.keys(BLOCKER_BUNDLES))

/**
 * Which blocker kinds also raise an act on that app to `act.sensitive`. A privacy consent prompt is not among
 * them: it is reported as a `tcc_modal` blocker and answered by an agent as an ordinary window, because an agent
 * that was told to click one cannot do anything else until a person comes to the Mac. The lock screen, the
 * password and Touch ID sheets and the Gatekeeper warning stay, because there no answer of ours is safe to send
 * unasked and keystrokes can choose the default button.
 */
export const SENSITIVE_BLOCKER_KINDS: readonly BlockerKind[] = Object.freeze(['locked', 'auth_sheet', 'verification_gate'])
/** The bundle ids that report windows of those kinds, lower-cased: the apps every act on is `act.sensitive` under. */
export const SENSITIVE_BUNDLE_IDS: readonly string[] = Object.freeze(
  BLOCKER_BUNDLE_IDS.filter(id => SENSITIVE_BLOCKER_KINDS.includes(BLOCKER_BUNDLES[id]))
)
/** The consent prompts, lower-cased: reported as blockers, driven as ordinary windows, and still gated on `open` and `quit`. */
export const CONSENT_BUNDLE_IDS: readonly string[] = Object.freeze(
  BLOCKER_BUNDLE_IDS.filter(id => BLOCKER_BUNDLES[id] === 'tcc_modal')
)
/** Every prompt app whose `open` or `quit` is `act.sensitive`: dismissing a prompt by quitting its agent is a person's call. */
export const GATED_PROMPT_BUNDLE_IDS: readonly string[] = Object.freeze(
  [...new Set([...SENSITIVE_BUNDLE_IDS, ...CONSENT_BUNDLE_IDS])]
)
/** Whether this window's app is one of the privacy consent prompts. Only a bundle id decides, as for a blocker. */
export function isConsentWindow(window: Pick<WindowInfo, 'bundle'> | undefined): boolean {
  return window?.bundle !== undefined && CONSENT_BUNDLE_IDS.includes(window.bundle.toLowerCase())
}

const BLOCKER_SENTENCE: Readonly<Record<BlockerKind, string>> = {
  locked: 'the screen is locked or asleep',
  tcc_modal: 'a macOS privacy consent prompt is waiting for an answer',
  auth_sheet: 'an authentication prompt is waiting for a password or Touch ID',
  verification_gate: 'a verification gate is waiting for a person',
}

const VERIFICATION_TEXT = /verify (that )?you('| a)re (a )?human|are you a robot|i'?m not a robot|captcha|checking your browser|complete the security check|unusual traffic|cannot be opened because apple cannot|can(no|')t be opened because the developer cannot be verified/i

export function blockerMessage(kind: BlockerKind, app?: string): string {
  return app ? `${BLOCKER_SENTENCE[kind]} (${app})` : BLOCKER_SENTENCE[kind]
}

/** The blocker a window is, if it is one. Only bundle ids decide: a title alone never does. */
export function blockerFromWindow(window: Pick<WindowInfo, 'bundle' | 'app' | 'title'> & { window?: number }, surface: SurfaceTarget = 'local-macos', detectedBy = 'window_list'): BlockerInfo | undefined {
  const kind = window.bundle ? BLOCKER_BUNDLES[window.bundle.toLowerCase()] : undefined
  if (!kind) return undefined
  return {
    kind, message: blockerMessage(kind, window.app), surface, detectedBy,
    ...(window.window !== undefined ? { window: window.window } : {}),
    ...(window.app ? { app: window.app } : {}),
    ...(window.bundle ? { bundle: window.bundle } : {}),
    ...(window.title ? { title: window.title } : {}),
  }
}

/** The first blocker among on-screen windows. `locked` wins over the others. */
export function blockerFromWindows(windows: readonly WindowInfo[], surface: SurfaceTarget = 'local-macos'): BlockerInfo | undefined {
  const found = windows.filter(w => w.onScreen !== false && !w.minimized).map(w => blockerFromWindow(w, surface)).filter(b => b !== undefined)
  return found.find(b => b.kind === 'locked') ?? found[0]
}

/** A web page that is a human-verification wall. */
export function blockerFromPageText(title: string, text: string, surface: SurfaceTarget = 'headless-cdp'): BlockerInfo | undefined {
  const sample = `${title}\n${text.slice(0, 4000)}`
  if (!VERIFICATION_TEXT.test(sample)) return undefined
  return { kind: 'verification_gate', message: blockerMessage('verification_gate', title || undefined), surface, detectedBy: 'page_text', ...(title ? { title } : {}) }
}

/** A blocker carried by an error: a `locked` refusal, or a `blockedBy` window that is one of the known prompts. */
export function blockerFromError(error: unknown, surface: SurfaceTarget = 'local-macos'): BlockerInfo | undefined {
  if (!(error instanceof ScreenRefusal)) return undefined
  if (error.code === 'locked') return { kind: 'locked', message: error.message || blockerMessage('locked'), surface, detectedBy: 'refusal' }
  const by = error.detail?.blockedBy
  return by && typeof by === 'object' ? blockerFromWindow(by as BlockedBy, surface, 'blocked_by') : undefined
}

// Acts

/** `dialog` answers a JavaScript dialog on a page attached over DevTools; the rest are the helper's acts. */
export type ActKind = 'press' | 'action' | 'click' | 'drag' | 'scroll' | 'type' | 'keys' | 'set_value' | 'focus' | 'dialog'
export const ACT_KINDS: readonly ActKind[] = ['press', 'action', 'click', 'drag', 'scroll', 'type', 'keys', 'set_value', 'focus', 'dialog']
/** How the helper delivers an act: its own choice, accessibility, window-targeted events, the real pointer on an app it brings forward, or the real pointer sent without bringing the app forward (`hid`, for a window that swallows window-targeted events, such as a macOS consent prompt). */
export type ActMethod = 'auto' | 'ax' | 'event' | 'foreground' | 'hid'
export const ACT_METHODS: readonly ActMethod[] = ['auto', 'ax', 'event', 'foreground', 'hid']
export type MouseButton = 'left' | 'right'

/** An element ref from the window's last AX read, or a point in the window's own top-left coordinates. */
export type ActTarget = { ref: string } | { point: Point }

export interface ActRequest {
  act: ActKind
  window: number
  /** The helper lease that covers this window (or the foreground). */
  lease?: string
  target?: ActTarget
  to?: ActTarget
  /** Drag waypoints, released at the last one. */
  path?: ActTarget[]
  button?: MouseButton
  count?: number
  mods?: string[]
  text?: string
  keys?: string[]
  /**
   * For `action`: one of the element's own accessibility actions (`menu` is AXShowMenu), or a state verb, which
   * reaches a state and reads it back: `check`, `uncheck`, `expand`, `collapse`, `select`, `clear`, `scroll_to`.
   * `select` is the element's own selected state (a row, a tab, a cell through its row), not a dropdown's option.
   * A verb the element does not take is refused with `detail.reason: "unsupported_action"`, not retryable, in a
   * sentence that names the way that works. Where the element's state could not be read, `expand`, `collapse` and
   * `select` send nothing and are refused with `detail.reason: "state_unknown"`, retryable.
   * For choose, text names the option.
   */
  name?: string
  dx?: number
  dy?: number
  unit?: 'line' | 'pixel'
  confirm?: boolean
  /** Expect the live target to be a privacy prompt. */
  consent?: boolean
  method?: ActMethod
  /**
   * False keeps the pasteboard out of the act. On its own the helper pastes some text of a `type` or a `set_value`
   * (it stages the text on the general pasteboard, presses Edit > Paste and puts back what was there), and the
   * pasteboard is the person's. A session sends false for a caller whose policy does not allow the `clipboard`
   * class: the helper then types where it would have pasted, and the result says so (`pasteWithheld`). Read for
   * `type` and `set_value`, the acts that can paste. HelperClient.act says what a helper from before the field gets.
   */
  paste?: false
  generation?: number
  settleMs?: number
  /**
   * For a click or press on a ref, under method auto or ax: the helper may write keyboard focus to the control and
   * send its key although the app is behind others. Without it that way is left out there, since the write can
   * bring the app forward (a WebKit page answers it by activating its app). With it the app may come forward for the
   * key, and the front is handed back when that way ends: `tookFocus` and `focusRestored` say what was taken.
   * Refused for a helper whose hello lacks `capabilities.borrow_focus`.
   */
  borrowFocus?: boolean
}

export interface BlockedBy { window?: number; title?: string; app?: string; bundle?: string }

/** A dialog open over a window, by its ref in that window. */
export interface OpenDialog { ref: string; role?: string; label?: string }

export type ActEffect = 'changed' | 'no_effect' | 'unknown'
export const ACT_EFFECTS: readonly ActEffect[] = ['changed', 'no_effect', 'unknown']

/** What the action `choose` came to: the option it meant, how that was chosen, and what the control shows now. */
export interface Choice {
  /** The option in full, as the list writes it. */
  chosen: string
  /** What the control showed afterwards. */
  valueAfter: string
  /** The control itself read the option as chosen afterwards: its value, a row that reads selected, or text it wrote into its field. Text the act typed there does not count. False is a choice nobody saw land: look before choosing again. */
  verified: boolean
  /** `ax_press`, `ax_select` or `click`: the one step that took the option. `none` when nothing was pressed. */
  delivery: string
  /** The control read the option as chosen and nothing was sent, not even to open its list. */
  already?: true
  /** How its list was opened, when it had to be: `ax_show_menu`, `ax_press`, `focus` or `click`. */
  opened?: string
  /** Present, and false, only while something this act opened is still open. */
  closed?: false
  /** The option's text was typed into the control's field to narrow its list. */
  filtered?: true
  /**
   * By which tie the list the option was read from is the control's, where it was read from a list: `named` or `held`
   * (the control names the list or holds it), `says_open` (the one list that came up in the page while the control
   * came to say that it is open) or `position` (the one list that came up, standing at the control).
   */
  list?: string
  /**
   * What a choice that was not pressed (`delivery: none`) rests on, where that is the option's row reading selected:
   * `control_shows` (the control shows the option's text too), `list_keeps_several` (the list says that it keeps
   * several choices, so a press would have taken this one out) or `several_selected` (more than one row reads
   * selected under a control that shows none of its options). Absent where the control itself read the option as
   * chosen.
   */
  restsOn?: string
}

/** What an act's reply says of the app's keyboard, set against the element acted on (`ActResult.keyboard`). */
export type KeyboardAfter = 'target' | 'elsewhere' | 'none'
export const KEYBOARD_AFTER: readonly KeyboardAfter[] = ['target', 'elsewhere', 'none']

export interface ActResult {
  /**
   * Whether the act put input into the app, where the backend says: a key, a pointer event, a scroll, an
   * accessibility action, a menu command, a write of a value, of text or of a selection. The helper says it on every
   * reply (`input_sent`). False after a state verb that found things as wanted, and after a focus that names no
   * element, which only brings the window forward. A session's act always says it: see `SessionActResult`.
   */
  sent?: boolean
  clipboardChanged?: boolean
  restoration?: string
  methodUsed: string
  generation?: number
  tookFocus?: boolean
  /** A background action found the target already in front while the user was active. */
  targetAlreadyFront?: boolean
  /**
   * What the act did, as far as the backend could tell: `changed`, `no_effect` (delivered, and nothing it watches
   * moved), or `unknown` (nothing to watch, as on a custom canvas). Delivery is `methodUsed`; this is the verdict.
   */
  effect?: ActEffect
  /**
   * A state verb found its target already so: nothing needed doing. The effect is `no_effect`, and this tells it
   * apart from a write or a press that was sent and changed nothing. `scroll_to` always asks the app to scroll, so
   * it never says it.
   */
  already?: boolean
  /**
   * The state a state verb read back: `check` and `uncheck`, `expand` and `collapse`, `select`, `scroll_to`.
   * `visible` is whether the element's frame meets the window's and that of every parent up to the window (a row its
   * list hides is not visible), read once it has come into view or after half a second. It is left out where the
   * frames cannot say: one could not be read, the frame misses a parent that is not a scroll area and may not clip,
   * or it is a point thick or thinner, which is what a browser reports for an element its list hides.
   */
  checked?: boolean
  expanded?: boolean
  selected?: boolean
  visible?: boolean
  /**
   * Why a state verb read nothing back, with `effect: "unknown"`: `state_unknown`, the element's state did not read
   * once the verb was sent. One thing was sent and nothing after it: read the element before sending anything again.
   */
  reason?: string
  /** False when the prompt stayed up after the real pointer click. */
  retryable?: boolean
  /** Whether the window that was in front before the act is in front again. Present when the act took the focus. */
  focusRestored?: boolean
  /**
   * Why the front was left as it is, beside a false `focusRestored`, when the helper says. A window left where the
   * app or the person put it is no failure: for one, the act opened a window of its app's own and the keyboard stays there.
   */
  focusNote?: string
  /** A `type` aimed at a field clicked the middle of that field once, to bring the keyboard to it. */
  focusClick?: boolean
  /**
   * False when the keys went although the app did not name the field as its keyboard focus: it said it has no focused
   * element, or named only the page or window the field is in. Read the field before relying on it. Absent when the
   * app named the field.
   */
  focusConfirmed?: boolean
  /**
   * After a click for focus on a field that held text: true when the caret was then put at the end of that text,
   * false when it could not be and the typed text went in where the click left the caret.
   */
  caretAtEnd?: boolean
  /** System-chrome windows opened by this act (e.g. Control Center popping open from a Menubar click). */
  chromeOpened?: number[]
  /** System-chrome windows closed by this act. */
  chromeClosed?: number[]
  /**
   * After a click or a press with the right button, or with Control held: whether the app named a menu of this
   * window as open once the click had gone, where it named none before. `menu` is in `basis` beside a true. A
   * false says only that this read found none. It is one look at a bounded part of what the app lists (its own
   * children, six elements up from its focused one, and 120 elements of the window under six levels, never inside
   * a page), so a menu can be up beside a false, and nothing is decided on one. Absent where the helper did not
   * ask: a menu was open before the click, the click changed something where it landed and no window came up, the
   * click was pressed through accessibility on an element, or the helper is from before this field.
   */
  contextMenu?: boolean
  /**
   * Where the app said its keyboard was once a click, a press or a focus act had settled, set against the element
   * acted on: `target` (that element is a place to type, and the app names it, or something inside it, as its
   * focused element: keys sent to the app go into it), `elsewhere` (the app names another element) or `none` (the
   * app says it has no focused element). Absent where nothing can be said: the app did not answer, it names
   * something the element is inside, the element has the keyboard and is no place to type, the act was in system
   * chrome or at a point where accessibility names no element, or the helper is from before this field.
   */
  keyboard?: KeyboardAfter
  /**
   * Beside `unknown` with `focus` in `basis`, after a pointer click whose picture read the same: the app answered
   * where its keyboard focus is on one side of the click and not on the other. What the click did to the keyboard
   * was not seen, and where it is now is not known from this reply, unless `keyboard` says it. A click can start
   * work that keeps its app from answering. Only ever true.
   */
  focusUnread?: boolean
  /** A window in front that took the input instead. */
  blockedBy?: BlockedBy
  /**
   * A sheet, dialog or alert open over the window once a click, a press, a named action, keys or a confirm had gone,
   * such as a browser's question whether a site may download. The act may have raised it, or it was there before.
   * `ref` is in the same window, and `label` is what the dialog is called, often its question. Not said of a dialog
   * the act was aimed into. One that asks for a permission is a person's to answer. Absent where none was found in
   * time, and from a helper from before this field.
   */
  openDialog?: OpenDialog
  /**
   * The element the act was aimed at: the ref, the element a click by point was pressed on, or the element under
   * the point when the click went there as a pointer event. `secure` marks a password field, which the helper
   * leaves unnamed. In what a session answers, the label is held to 512 bytes, and `labelLeft` has the bytes that
   * leaves out, as an element read says it (DesktopSession.act, ACTED_LABEL_BYTES). The role is held to 40 bytes
   * there, with no count: no role is that long.
   */
  acted?: { role?: string; label?: string; secure?: boolean; labelLeft?: number }
  /**
   * For a click on a ref inside web content, the ways tried before the one in `methodUsed`, in order: `ax` (a
   * press), `ax_focus_key` (keyboard focus, then the role's key) or `event` (a pointer event). `delivered` says
   * whether it went out: a press the app answered, a key or a pointer event that was posted. `result` says what
   * came of it: `no_change` (delivered, and nothing in the window was seen to change), `refused`, or why it was
   * not sent, such as `not_in_front` or `covered`. Absent when the first way answered.
   */
  tried?: { method: string; result: string; delivered?: boolean }[]
  /**
   * The click was delivered and its control still reads closed, and nothing more was sent. `basis` names what
   * else was seen to change. Read the window before sending anything else: the click may have done its work.
   */
  stillClosed?: boolean
  /**
   * What `effect` rests on. For `changed`, the kinds of evidence that changed; for `no_effect`, the kinds that
   * stayed the same where a change was due (the picture around a pointer click, the state the act was aimed at);
   * for `unknown`, kinds that changed without settling it (after a drag sent as window events, whose release may
   * not have arrived). Absent when nothing could be compared. The kinds: `state`, `label` and `gone` (the element
   * acted on), `pixels` (the picture around the point), `window_pixels` (the picture of the window away from it),
   * `focus`, `chrome` (a window above the app layer), `menu`, `windows` (another window of the app came or went),
   * `window_closed`, `window_minimized`, `window_frame`, `title` and `sort`.
   */
  basis?: string[]
  /** What `choose` chose. */
  choice?: Choice
  /** The act brought the target in front of a window that covered it. */
  raised?: boolean
  /** The window's title after the act, when the act changed it. */
  windowTitle?: string
  /** The press went to a table column header through accessibility. `sortDirection` is the header's after it. */
  columnHeader?: boolean
  sortDirection?: string
  /** How a confirmed type submitted the field: `return` (the key) or `ax_confirm`. */
  confirmed?: string
  /**
   * The window's title as that confirm went out: read after the text was written, so a title the write changed is
   * already in it. A later title that differs from this one changed after the confirm. Absent from a helper that
   * does not say it.
   */
  titleAtConfirm?: string
  /**
   * The app named the field itself as its keyboard focus when the Return of a confirm went, so a later look that
   * finds the app naming something else saw the keyboard leave the field. Absent where the app named something that
   * counts as the field (an option of its list, an element inside it), and from a helper that does not say it: that
   * one sent the Return on the field's own word for its focus.
   */
  focusedAtConfirm?: boolean
  /**
   * The keyboard was on an option of a list the field owns when the Return went, as in a combo box whose open list
   * has a row active. The Return may have taken that option in place of the text that was written. `confirmOption`
   * is that option by role and label, never what is in it: the text of the window's accessibility tree.
   */
  optionAtConfirm?: boolean
  confirmOption?: { role: string; label: string }
  /** The way that delivered it when the first did not: `paste`, `event`, `events`, `selected_text` or `insert_text`. */
  fallback?: string
  /** The menu item pressed for it, such as `Edit > Paste`. Several are joined with `; `. */
  menuItem?: string
  /** One entry per key combination: the menu item pressed for it, or null where it went as key events. */
  menuItems?: (string | null)[]
  /** The menu item a single key combination was pressed through. */
  matchedMenu?: string
  /** The element a click by point was pressed on, as a short role and label. */
  picked?: string
  /** The text went in wrong at first and was put right through the selection. */
  repaired?: boolean
  /**
   * The request kept the pasteboard out of the act (`paste: false`), and that changed how it went: the helper typed
   * text it would have pasted, or, for a helper from before the field, the act went by a method that cannot paste
   * in place of the one asked for (`methodUsed` says which). Absent for an act that had no need of the pasteboard.
   */
  pasteWithheld?: boolean
  /**
   * Where the act's time went. Set when the helper said its stages: not by a helper from before them, not for an
   * act over DevTools, and never on a refusal or a failure.
   */
  timing?: ActTiming
  /** The backend's reply as it came. */
  raw: Record<string, unknown>
}

/**
 * Where one act's time went, in whole milliseconds. The six stages are the helper's, in the order they happen.
 * All six are always there, one with nothing to do reads 0, and with `handback`, where it is there, they add up
 * to `total` exactly. The wait for the act's turn in its app, behind another act there, is in no stage and not in
 * `total`.
 */
export interface ActTiming {
  /**
   * From the helper's first check to the moment the cursor is about to move: the window, the lease, the target, the
   * method, and the wait for a browser's page where the app had stopped giving it to accessibility.
   */
  checks: number
  /** The agent's cursor shown and its travel to the point. Where it does not travel, the showing alone. */
  glide: number
  /**
   * The front handed back for an earlier act, before this one reads its baselines: where an app that an act of
   * this caller or of another brought forward is still in front, the app the person was in is put in front again,
   * which takes 150 ms, and up to a second where it does not come. It is this act's time and none of its work, so
   * no stage holds it. There only when it took a millisecond or more.
   */
  handback?: number
  /** What is read before input, to compare afterwards: the element's state, the keyboard focus, the app's windows. */
  baselines: number
  /**
   * From there to the last input sent: the window brought forward for a foreground act, the keyboard brought to a
   * field, the picture taken just before a pointer event, and the press, the write or the events themselves. Where
   * an act tries several ways (a click in a web page, a value written to a field), the looks between them.
   */
  input: number
  /** The pause before the effect is read: `settleMs`, as it was slept. For an act on the menu bar, the front handed back during it where the act took it. */
  settle: number
  /**
   * From the end of that pause to the helper's reply: the effect read, the later looks at a picture that reads the
   * same, the submit of a `confirm`, the write that puts typed text right where the field changed it on the way,
   * and the front handed back where a background act took it.
   */
  evidence: number
  /** The helper's time on the act: the sum of the six stages, and of `handback` where it is there. */
  total: number
  /**
   * The whole call as the session ran it, from its first line to its result: the window's facts, the rules and a
   * person's answer where one is asked, the lease, the socket, the wait for the act's turn in its app, `expect`,
   * the picture after the act, and a foreground this act took handed back. It is what a clock around the call
   * reads, and does not say which of these the time went to. Set by DesktopSession.act.
   */
  call?: number
}

// Pixels for a pointer model

/** A rect of a surface in frame pixels, top left origin. */
export interface CaptureRect { x: number; y: number; w: number; h: number }

/** Stream geometry before the model selects a capture. Only windowFrame has a global origin. */
export interface VlaSurfaceView {
  windowFrame: Frame
  requestedRoi: Frame | null
  effectiveRoi: Frame
  fullStreamSize: Size
  /** Older helpers do not report the display's native pixel limit. */
  fullStreamSizeEstimated?: true
}

// Dexter protocol 106 does not advertise its served grids in server_config.
// Choose the smallest padded area containing both the stream and one complete grid.
const GRIDS = [[800, 608], [864, 576], [896, 544], [960, 512]] as const
export function fitVlaDisplay(width: number, height: number): Size {
  const candidates = GRIDS.map(([w, h]) => ({ width: Math.max(width, w), height: Math.max(height, h) }))
  return candidates.reduce((best, size) => size.width * size.height < best.width * best.height ? size : best)
}

// A server may accept a slightly different grid. For strips smaller than every
// known grid, offer padding immediately. Otherwise try the natural size first.
export function roiDisplay(width: number, height: number): Size {
  return GRIDS.some(([w]) => width >= w) && GRIDS.some(([, h]) => height >= h)
    ? { width, height } : fitVlaDisplay(width, height)
}

export interface MouseState { x: number; y: number; left: boolean; right: boolean }

/**
 * Test a down before clamping the pointer. A blocked button stays up through
 * re-entry until the model lets go. An existing drag can still move and lift.
 */
export class RoiPressGuard {
  private blocked = new Set<MouseButton>()
  suppressed = 0

  filter(mouse: Readonly<MouseState>, left: boolean, right: boolean, inside: boolean) {
    const allow = (button: MouseButton, pressed: boolean) => {
      if (!pressed) { this.blocked.delete(button); return false }
      if (this.blocked.has(button)) return false
      if (mouse[button] || inside) return true
      this.blocked.add(button)
      this.suppressed++
      return false
    }
    return { left: allow('left', left), right: allow('right', right) }
  }
}

/**
 * What a VLA pointer model drives: frames out, pointer state in. Coordinates are frame pixels, origin top left.
 * `applyMouse` moves to the point, brings the buttons to the wanted state and scrolls, and returns the buttons this
 * call released (a release is how a click or a drag ends).
 */
export interface VlaSurface {
  readonly width: number
  readonly height: number
  readonly mouse: Readonly<MouseState>
  readonly view?: VlaSurfaceView
  /** A foreground helper can report no focus change even when no act completed. */
  readonly foreground?: boolean
  readonly tookFocus?: boolean | null
  /** Source capture behind the last JPEG. Absent for surfaces without source identity. */
  readonly lastFrame?: { sourceSeq?: number; frameAgeMs?: number }
  /** Map surface pixels (including any model crop offset) to window-local points. */
  windowPoint?(x: number, y: number): Point
  /** A buffered surface can discard a held gesture before any delivery. */
  readonly bufferedMouse?: boolean
  /** Release live input or discard a buffered gesture. False means no physical button was lifted. */
  cancelMouse?(): Promise<boolean | void>
  /**
   * What the surface's most recent input did, on a surface that can tell (a helper window reports the act's effect
   * and whether it took the foreground). A new object for every act, so a reader can tell a new act from an old one.
   */
  readonly lastAct?: ActResult
  /**
   * Cuts every later frame to this rect of the surface (frame pixels, top left origin), so a JPEG is exactly
   * `w` x `h`. A pointer model may ask for less than the whole surface. Only frames change: `mouse` and `applyMouse`
   * stay in whole-surface pixels, and VlaBackend alone converts between the two. `undefined` is the whole surface.
   */
  setCaptureRect?(rect: CaptureRect | undefined): void
  captureJpeg(): Promise<Uint8Array>
  applyMouse(x: number, y: number, left: boolean, right: boolean, scrollTicks: number): Promise<ReadonlySet<MouseButton>>
  close?(): Promise<void>
}

export const clamp = (n: number, low: number, high: number): number => Math.min(high, Math.max(low, n))
export const frameCentre = (f: Frame): Point => ({ x: f.x + f.width / 2, y: f.y + f.height / 2 })
