/** Layer 3 vocabulary: intents (porcelain), the routes they take through the backends, and what comes back. */
import type { PageFrame } from '../capabilities/cdp-backend.ts'
import type { TextRow } from '../capabilities/helper-port.ts'
import type { BlockerInfo, MouseButton } from '../capabilities/types.ts'
import type { VlaRunOptions, VlaRunResult } from '../capabilities/vla-backend.ts'
import type { DialogTold, Frame, Point, ScreenErrorCode, ShotPoint, Size } from '../types.ts'

/**
 * `auto` picks the route; the others pin it to one family, for recovery and for benchmarking. `ocr` is the text
 * read off the window's pixels on this Mac (click and scroll_until): no model, and the click goes as a background
 * pointer event.
 */
export type Strategy = 'auto' | 'ax' | 'cdp' | 'vla' | 'decision' | 'ocr' | 'event' | 'foreground'
export const STRATEGIES: readonly Strategy[] = ['auto', 'ax', 'cdp', 'vla', 'decision', 'ocr', 'event', 'foreground']

/**
 * One way of carrying out an intent. `vla+cdp` is the pointer model driving a page; `vla+foreground` the real
 * pointer. `ocr` finds literal words in text recognized on the window's pixels, and clicks there with a window event.
 */
export type RouteStep = 'ax' | 'cdp' | 'vla' | 'vla+cdp' | 'vla+foreground' | 'decision' | 'ocr' | 'window_event' | 'foreground'

/** Six-clock breakdown for decision-assisted observation, inference, dispatch, and verification. */
export interface DecisionTimings {
  observeMs: number
  decideMs: number
  dispatchMs?: number
  appResponseMs?: number
  verifyMs?: number
}

export interface DecisionPick {
  ref?: string
  /** Window-local point when the picked candidate came from sparse-AX auto-OCR fallback (`source: 'ocr'`). */
  point?: Point
  source?: 'ax' | 'ocr'
  ocrFallback?: boolean
  ocrCached?: boolean
  choice: string
  confidence?: number
  probability?: number
  model: string
  dialect: 'systemone' | 'google'
  locality: 'local' | 'hosted'
  unchanged?: boolean
  timings: DecisionTimings
}

export type DecisionScrollChoice = 'found' | 'scroll_down' | 'scroll_up' | 'stuck'

export type DecisionScrollCheck =
  | { unchanged: true; frameHash: string; timings: DecisionTimings }
  | {
    unchanged: false
    frameHash?: string
    choice: DecisionScrollChoice
    score?: number
    confidence?: number
    probability?: number
    model: string
    dialect: 'systemone' | 'google'
    locality: 'local' | 'hosted'
    stale?: true
    timings: DecisionTimings
  }

export type IntentVerb = 'click' | 'drag' | 'set_field' | 'menu' | 'scroll_until' | 'choose'
export const INTENT_VERBS: readonly IntentVerb[] = ['click', 'drag', 'set_field', 'menu', 'scroll_until', 'choose']

/** The order `auto` tries, per verb. A drag never goes through window-targeted events: macOS drops them. */
export const AUTO_ROUTES: Readonly<Record<IntentVerb, readonly RouteStep[]>> = {
  click: ['ax', 'cdp', 'vla', 'window_event', 'foreground'],
  drag: ['cdp', 'vla+cdp', 'vla+foreground', 'foreground'],
  set_field: ['ax', 'cdp', 'window_event', 'foreground'],
  menu: ['ax', 'vla', 'foreground'],
  scroll_until: ['ax', 'cdp', 'window_event', 'foreground'],
  // One helper verb both times. In the background it takes the option in one step (a press, a row selected, a
  // click) and refuses, having sent nothing, where a menu would have to open; the foreground route is that same
  // verb with the window in front. It follows only a refusal that says nothing was sent.
  choose: ['ax', 'foreground'],
}

/** A container scope for narrowing a target to a specific card, row, or dialog. */
export type TargetScope = string | { ref?: string; role?: string; name?: string; text?: string }

/**
 * What to act on. Give whatever is known: an AX ref, a role and name, visible text, a CSS selector, a point in the
 * window's own coordinates, or a point in a shot. Each backend uses the parts it understands.
 */
export interface TargetSpec {
  ref?: string
  role?: string
  name?: string
  /** The whole label of one element in the accessibility tree, in the same case, as on a named act. Only `role` goes with it. */
  exactName?: string
  text?: string
  /** Restrict lookup to a specific card, row, or dialog (by ref, text/label, or role). */
  within?: TargetScope
  selector?: string
  point?: Point
  shotPoint?: ShotPoint
  /** Words for a pointer model, such as `the blue Save button`. Defaults to the name or text. */
  description?: string
}
/** A bare string is a name. */
export type TargetInput = string | TargetSpec

export interface VlaControls extends Pick<VlaRunOptions, 'trace' | 'noProgress'> {
  /** Magnify this rectangle in window-local points for the pointer model. */
  roi?: Frame
}

interface IntentBase extends VlaControls {
  window: number
  strategy?: Strategy
  /** The instruction a pointer model gets, instead of one built from the target. */
  hint?: string
  /** Budget for one pointer model instruction. */
  timeoutMs?: number
  /** Minimum decision-model probability/confidence required to accept a disambiguated target ref (default 0.8). */
  decisionThreshold?: number
}
export interface ClickIntent extends IntentBase { verb: 'click'; target: TargetInput; button?: MouseButton; count?: number }
export interface DragIntent extends IntentBase { verb: 'drag'; from: TargetInput; to: TargetInput }
export interface SetFieldIntent extends IntentBase { verb: 'set_field'; target: TargetInput; text: string; submit?: boolean }
export interface MenuIntent extends IntentBase { verb: 'menu'; path: string[] }
/** Brings a dropdown (a pop-up button, a page's select, a combo box, a list) to the option that `text` names. */
export interface ChooseIntent extends IntentBase { verb: 'choose'; target: TargetInput; text: string }
export interface ScrollUntilIntent extends IntentBase {
  verb: 'scroll_until'
  /** What to scroll. Defaults to the middle of the window or page. */
  container?: TargetInput
  /** Text that must become visible. Required unless `visual` is provided. */
  targetText?: string
  /** Visual or semantic description to scroll until visible, judged by the optional decision backend. */
  visual?: string
  direction?: 'down' | 'up'
  maxSteps?: number
  /** Lines per step for events, 100 CSS pixels per unit for a page. */
  step?: number
}
export type Intent = ClickIntent | DragIntent | SetFieldIntent | MenuIntent | ScrollUntilIntent | ChooseIntent

export type RouteErrorCode = ScreenErrorCode | 'not_found' | 'no_route' | 'blocked' | 'failed'
type RouteDetail = Record<string, unknown> & Partial<Pick<VlaRunResult, 'view' | 'partialDelivery' | 'dragStart' | 'dragEnd' | 'displacement'>> & {
  /** Per-instruction telemetry and optional observation traces, in execution order. */
  vla?: VlaRunResult[]
  decision?: DecisionPick
  reason?: string
}
export interface RouteError { code: RouteErrorCode; message: string; retryable?: boolean; detail?: RouteDetail }
export interface RouteAttempt {
  backend: RouteStep; ok: boolean; ms: number; code?: RouteErrorCode; message?: string
  /** Model runs from a failed route when another attempt owns the final receipt. */
  vla?: VlaRunResult[]
  /**
   * What a failed attempt leaves behind when another route ends the intent: a foreground model refusal before it
   * could return runs, and what the attempt did to the pasteboard (`clipboardChanged`, `restoration`).
   */
  detail?: RouteDetail
}
export interface RouteSkip { backend: RouteStep; reason: string }

/**
 * The picture taken after an act, an intent or a batch that asked for one (`afterShot`), or that a session takes
 * after every one (`SessionOptions.afterShot`): what a look of the window answers, or why there is none. Whatever
 * came of the picture, the answer of the act it follows is the same.
 */
export type AfterShot =
  | { shot: string; path: string; size: Size; scale: number }
  | { error: { code: ScreenErrorCode | 'failed'; message: string } }

/**
 * A window of the same app that is listed now and was not when the call began. Its title and its first lines are
 * given where this caller may read that window without anyone being asked, as a read of it would be decided.
 * Where it may not, the window is named by its number alone, with the code of the refusal a read would get.
 */
export type OpenedWindow =
  | { window: number; title: string; lines?: string[] }
  | { window: number; reason: ScreenErrorCode | 'failed' }

/**
 * How a window's outline differs from the last one its caller was given, as an act, an intent or a batch that asked
 * for it says once it is done (`changed: true`), or as every one says for a host that asked (`--changed on`).
 * The outline is the one `desktop_ax` reads, and the lines are its lines without their indent, so a ref in
 * `appeared` is one to act on next.
 *
 * It is a comparison of two reads and no more. A list that is there and empty says that the read found no such
 * line, `lookedMs` after the act was done: what an app shows later than that is not in it, and nothing here says
 * that nothing changed. A list that is absent says nothing: `gone` is absent where the read was cut or ran out of
 * time, `updated` for a page attached over DevTools, and all three where no read came back before the time ran out.
 */
export interface ChangedLines {
  /** Lines listed now and not before, as the read writes them. Beside `replaced`: the outline as it is now, from its top. */
  appeared?: string[]
  /** Lines listed before and no longer: `<ref> <role> "<label>"`. Closed, removed, or scrolled out of what a read lists. */
  gone?: string[]
  /** Lines whose words changed, as they are now. A line that only moved, or only gained or lost the keyboard, is not one. */
  updated?: string[]
  /** Windows of the same app that opened. */
  windows?: OpenedWindow[]
  /** The line that has the keyboard, where the outline marks one: `<ref> <role> "<label>"`. */
  focus?: string
  /** How long ago this caller was given the outline this one is compared with. Absent when it had been given none. */
  sinceMs?: number
  /** How long the comparison took, from the end of the act to the end of its reads. */
  lookedMs: number
  /** The lists do not hold everything: the block is at its byte limit, or one of the two reads was cut at its own. Read the window. */
  more?: true
  /** The time for the comparison ran out. The lists hold what had been read by then. */
  timedOut?: true
  /**
   * The outline is another one: this caller had been given none of this window, the window's refs are of another
   * generation, or more than half of the earlier lines are gone. `appeared` is the outline now from its top, and
   * `gone` and `updated` are not listed.
   */
  replaced?: true
}

/** The block, or why there is none. Whatever came of it, the answer of the act it follows is the same. */
export type Changed = ChangedLines | { error: { code: ScreenErrorCode | 'failed'; message: string } }

export interface IntentResult {
  ok: boolean
  verb: IntentVerb
  /** The route that did it. */
  backendUsed?: RouteStep
  /** Every route attempted, in order, the successful one last. */
  triedBackends: RouteStep[]
  attempts: RouteAttempt[]
  /** Routes passed over without an attempt, and why (no such backend, pointer model offline, nothing to aim at). */
  skipped: RouteSkip[]
  elapsedMs: number
  /**
   * Whether any route put input into the app: a key, a pointer event that presses or scrolls, an accessibility
   * action, a menu command, a write of a value, of text or of a selection, the answer to a page's dialog. `false`
   * says that nothing was sent, whatever the routes answered, so the same intent can be sent again as it is. `true`
   * says that input went out, or that it is not known whether it did: read the window before sending anything
   * again. It is counted over every route that was tried, so a failed intent whose first route typed half a text
   * says `true` although the route that ended it sent nothing.
   */
  sent: boolean
  /**
   * Something only a person can clear. Set whenever one is on the desktop, whatever came of the intent: a consent
   * prompt that is up while a press went through is still worth stopping for. A wall on the window's page is looked
   * for only where the caller may read that page, so without this field no wall was seen: where the page was not
   * looked at, that says nothing of the page.
   */
  blocker?: BlockerInfo
  /** The JavaScript dialog the window's page is waiting on now, whether this intent raised it or was refused because of it. */
  dialog?: DialogTold
  /** Why it failed: the last attempt's refusal, or why there was nothing to attempt. */
  error?: RouteError
  detail?: RouteDetail
  /** Advice on an intent that was carried out as asked: a bare point may have been read off a picture whose pixels are not window points. */
  hint?: string
  /** The picture taken once the intent ended, when one was asked for and a route was let through. */
  afterShot?: AfterShot
  /** How the window's outline differs from the last one this caller was given, when that was asked for and the intent sent input or succeeded. */
  changed?: Changed
  /** An app that came to the front after the reply of an earlier page act of this caller, and whether the front was handed back. */
  lateFocus?: { window: number; focusRestored: boolean }
}

/** An OCR box offered to the decision backend: its line, and the window point its middle is at. */
export interface OcrCandidate { ref: string; line: string; point: Point }

/**
 * What the router asks the decision backend to resolve a target among. `crop` is the container a `within` scope
 * names, in window points: the picture and any text read for the decision are of that part alone. `ocrCandidates`
 * are boxes an OCR read already found for the words, offered beside the tree's lines (a click picks a point there).
 */
export interface DecideTargetInput {
  window: number; description: string; candidates: readonly { ref: string; line: string }[]; threshold?: number; annotate?: boolean; allowOcr?: boolean
  crop?: Frame; ocrCandidates?: readonly OcrCandidate[]
}

/** What a host wraps around each attempt. DesktopSession supplies policy and leases here. */
export interface RouteContext {
  /** The frame the host already resolved for this window, for a scroll without a container. */
  frame?: { width: number; height: number }
  /** The helper lease that covers the window. */
  lease?: string
  /** The helper lease on the real pointer, while a foreground route is being attempted. The gate sets and clears it. */
  foregroundLease?: string
  /** Throw to forbid the attempt, or return a cleanup that can finish its receipt before fallback. */
  gate?(step: RouteStep, intent: Intent): Promise<void | ((receipt: { detail?: RouteDetail }) => void | Promise<void>)>
  /**
   * Throw when the window's accessibility tree may not be read ahead of `step`, the route about to be asked for.
   * Asked once, before a name is looked up ahead of the routes. With a gate and no `observe`, nothing is read
   * before the gate is asked.
   */
  observe?(step: RouteStep): Promise<void>
  /**
   * Where the window's page shows inside it, for a page route with a window point to place in the page. Without it
   * the registry is asked (CapabilityRegistry.pageFrame). The place comes from the window's accessibility tree, so
   * a host that guards reads of the tree checks the caller here.
   */
  pageFrame?(): Promise<PageFrame | undefined>
  /**
   * Told each time a route has scrolled the window, so a host can retire what it knew about where things were: a
   * step of scroll_until, an element the tree brought into view, and one a page scrolled into view to find it.
   */
  scrolled?(): void
  /**
   * False keeps the pasteboard out of every act a route sends with text (ActRequest.paste): a host sets it for a
   * caller whose policy does not allow the clipboard. The helper then types where it would have pasted.
   */
  paste?: false
  /**
   * Ask the optional decision backend to pick one AX ref (or sparse-AX OCR candidate) among candidate lines, with an
   * annotated screenshot when image decisions are supported. Returns undefined when unconfigured or stale.
   */
  decideTarget?(input: DecideTargetInput): Promise<DecisionPick | undefined>
  /**
   * Text recognized on the window's pixels on this Mac, each box in window points from the window's top left
   * (`crop` limits the read to that part of the window, and the boxes stay in window points). Undefined when the
   * caller's policy does not let the pixels be read without asking, or no helper can read them. Without it the router
   * asks the helper itself.
   */
  readText?(input: { window: number; crop?: Frame }): Promise<{ lines: TextRow[] } | undefined>
  /**
   * Ask the optional decision backend whether a visual scroll target is visible, which way to scroll, or whether the
   * view is stuck. Short-circuits with `unchanged: true` when `frameHash` matches `lastFrameHash`.
   */
  decideScroll?(input: { window: number; description: string; step: number; direction?: 'down' | 'up'; lastFrameHash?: string; threshold?: number }): Promise<DecisionScrollCheck | undefined>
  /**
   * Attempt a single safe stale-ref recovery after a DOM re-render when the first action was definitely unsent.
   * Returns a unique fresh in-view match `{ ref, role, label }` (with `ref !== input.ref`), or undefined.
   */
  reResolveRef?(input: { window: number; ref: string; error: unknown }): Promise<{ ref: string; role: string; label: string } | undefined>
  /** Notified when a stale ref was safely re-resolved so post-action `expect` checks the new ref. */
  onReResolved?(ref: string): void
}
