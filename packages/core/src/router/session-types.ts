/** The shapes DesktopSession takes and gives: its options, requests and results, and the types its parts share. */
import type { DecisionAnswer, DecisionDialect, DecisionLocality, DecisionQuestion, DecisionUsage } from '../capabilities/decision-backend.ts'
import type { AxTreeOptions, NoPage, OpenTabInfo, TextRow } from '../capabilities/helper-port.ts'
import type { CapabilityRegistry, HealthReport } from '../capabilities/registry.ts'
import type { ActMethod, ActRequest, ActResult, ActTarget, BlockedBy, BlockerInfo, SurfaceTarget } from '../capabilities/types.ts'
import type { VlaEndRule } from '../capabilities/vla-backend.ts'
import type { Lease, LeaseKey, Leases } from '../leases.ts'
import type { PolicyConfig, PolicyDecision, PolicyEngine } from '../policy/index.ts'
import type { Shots } from '../shots.ts'
import type { ApprovalHandler, AuditSink, DialogTold, Frame, PageDialog, ScreenRefusal, ShotPoint, ShotRegion, WindowInfo } from '../types.ts'
import type { OutlineRead } from './outline-diff.ts'
import type { IntentRouter } from './router.ts'
import type { AfterShot, Changed, DecisionTimings, TargetScope, VlaControls } from './types.ts'
import type { AddressProbe } from './web-address.ts'
import type { TEXT_COLUMNS, WINDOW_ACTIONS } from './session-support.ts'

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
   * Apps where every act is `act.sensitive`. Default: `SENSITIVE_BUNDLES`, the lock screen and the system's own
   * password, Touch ID and Gatekeeper prompts; a list given here replaces it. The privacy consent prompts are not
   * on it: an act on one is decided as on any window, and answered by an agent that was told to. What stays gated
   * for them is `open` and `quit` (`gatedPromptBundles`). An app a person only wants to be asked about first is
   * `prompt` in the policy's `bundles`.
   */
  sensitiveBundles?: readonly string[]
  /**
   * Prompt apps whose `open` or `quit` is `act.sensitive`, the privacy consent agents among them: dismissing a
   * system prompt by quitting the app behind it stays a person's call. Default: `GATED_PROMPT_BUNDLES` (the
   * sensitive apps plus the consent prompts); a list given here replaces it.
   */
  gatedPromptBundles?: readonly string[]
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
export type Verdict = 'verified' | 'failed' | 'inconclusive'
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
export type AxLook = { unread: string; sheet?: number } | (AxObservation & { cut?: 'truncated' | 'omitted'; omitted?: number; noPage?: NoPage })
export type OwnerSnapshot = { owner: WindowInfo; windows: WindowInfo[] }
export interface Staying {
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

export interface SessionActRequest extends Omit<ActRequest, 'lease' | 'target' | 'to' | 'path' | 'method' | 'paste' | 'consent'> {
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
  /** The system dialog blocker this act targeted when the dialog did not respond. */
  blocker?: BlockerInfo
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
  /**
   * With `waitMs`: read once the window's page says it has loaded, and the answer says `loaded`. When the budget ends
   * first, or the page is hidden, the answer is the last read without that word. It knows of the page there now: not of a navigation that has yet to start, nor of
   * what a page fetches after it has loaded, for which wait for an element.
   */
  loaded?: boolean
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
  /** The window's page says it is still loading, so what this read does not find may yet come. */
  loading?: true
  /** A `loaded` wait held: the page says it has loaded. */
  loaded?: true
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

/** The options of a read that say how much of a window it lists: a read with the same ones lists the same view. */
export type OutlineView = Pick<AxTreeOptions, 'offscreen' | 'in' | 'full' | 'maxBytes' | 'maxDepth' | 'inline'>
/** An outline a caller was given of a window, the options it was read with, and when. */
export interface KeptOutline { read: OutlineRead; view: OutlineView; at: number }
/** One call a host runs through `DesktopSession.during`: the leases it has taken or used so far, what cancels it, and the call it is part of. */
export interface Call { leases: Set<Lease>; cancelled?: AbortSignal; within?: Call }
/**
 * What is asked for, in two texts. `shown` is what a person who approves is told. `kept` is what the decision's
 * line on the audit trail holds (PolicyRequest.auditDescription), and it names nothing a window shows beyond what
 * the rules for a label let through: not a title, not a pointer model's instruction, a DevTools method cut as a
 * ref is, and a menu's items as a label is kept (act-audit.ts).
 */
export interface Described { shown: string; kept: string }
export type LeaveForeground = () => Promise<boolean | undefined>
/** A foreground hand-back as a reply reports it: the helper's answer, and its reason beside a false when it gave one. */
export interface HandbackFields { focusRestored: boolean; focusNote?: string }
/** One batch of a caller: the foreground lease it took, and the pictures taken while it runs. */
export interface ForegroundHold { depth: number; looks: Set<string>; owned?: Lease; /** Windows the caller closed itself while holding. */ closed?: Set<number> }

