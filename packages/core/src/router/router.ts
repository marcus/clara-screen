/**
 * Porcelain: intent verbs that find their own way through the backends. Each verb has an ordered list of routes
 * (AUTO_ROUTES). A route that cannot apply is skipped without an attempt (no such backend, the pointer model is
 * offline, the target has nothing that route can aim at); a route that is attempted and fails hands over to the
 * next. An explicit strategy pins the route, and then a missing backend is an error the caller sees, most notably
 * `vla_unavailable`, so an eval can tell missing infrastructure from a model that failed.
 *
 * The router holds no policy. A host passes a RouteContext whose gate runs before every attempt.
 */
import { AX_CANDIDATES, AX_CHOICE_ROLES, awayFromView, axBounds, axLine, choiceTarget, normaliseAxScope, normaliseRole, parseAxText, scopeAxContainers } from '../capabilities/ax-backend.ts'
import type { AxNode, AxReveal } from '../capabilities/ax-backend.ts'
import { CdpVlaSurface, clickRefusal, controlRefusal, keyboardElsewhere, keyboardOnControl, noFieldWords, pagePoint, replyTaken, sentPartWay } from '../capabilities/cdp-backend.ts'
import type { CdpBackend, CdpLocated, CdpQuery, PageFrame } from '../capabilities/cdp-backend.ts'
import type { EventBackend } from '../capabilities/event-backend.ts'
import { HelperVlaSurface, neverWritten, replyLost } from '../capabilities/helper-port.ts'
import { withoutPage } from '../capabilities/helper-port.ts'
import type { NoPage, TextRow } from '../capabilities/helper-port.ts'
import type { CapabilityRegistry } from '../capabilities/registry.ts'
import { countingSent } from '../capabilities/sent.ts'
import { sentBefore } from '../capabilities/helper-port.ts'
import { fieldHolds } from '../capabilities/ax-backend.ts'
import { CONSENT_LABELS, consentLabel } from '../capabilities/consent.ts'
import { blockerFromError, blockerFromWindow } from '../capabilities/types.ts'
import type { ActResult, ActTarget, BlockerInfo, VlaSurface } from '../capabilities/types.ts'
import type { VlaRunResult } from '../capabilities/vla-backend.ts'
import { ScreenRefusal } from '../types.ts'
import type { Frame, Point } from '../types.ts'
import type { Verification } from './session.ts'
import { AUTO_ROUTES } from './types.ts'
import type {
  ChooseIntent, ClickIntent, DecisionPick, DragIntent, Intent, IntentResult, MenuIntent, OcrCandidate, RouteAttempt, RouteContext, RouteError, RouteErrorCode, RouteSkip, RouteStep,
  ScrollUntilIntent, SetFieldIntent, Strategy, TargetInput, TargetScope, TargetSpec,
} from './types.ts'

/** Current transports mark uncertain delivery explicitly. Older ports report only a lost reply. */
export function deliveryUnknown(error: unknown): boolean {
  return (error instanceof ScreenRefusal && error.detail?.reason === 'delivery_unknown') || replyLost(error)
}

/**
 * Whether a scroll that was refused may have moved the view all the same: a wheel, the action that shows an element,
 * an element's own scroll actions. Only a refusal that says nothing was sent says that it did not, and what says so
 * is read here as the host reads it everywhere else, by the functions that hold those readings. The first is the one
 * that makes `sent` (sentBefore): the helper's own word, a request that was never written, and what a helper from
 * before that word did say. That reading leaves one refusal of such a helper open, an action the element does not
 * have, which is refused before anything goes: the refusal that is certain (certainRefusal). Whoever names
 * `delivery_unknown` or lost the reply says that the scroll may have gone (deliveryUnknown). A page says it by the
 * call it wrote, on a refusal that is not retryable. The helper names no reason for a wheel or for the action that
 * shows an element when it is not sure of one, and a page names none for a wheel, so that whoever scrolls may scroll
 * on another way: the reason and the code are not what tells here.
 */
export function mayHaveScrolled(error: unknown): boolean {
  if (deliveryUnknown(error)) return true
  if (!(error instanceof ScreenRefusal)) return true
  // What the refusal says of input itself is taken as it is. Only where it gives no word is it read by the rest.
  if (error.sent !== undefined) return error.sent
  if (error.detail?.helper === true) return !certainRefusal(error.detail, error.message) && sentBefore(error)
  return sentBefore(error) || (error.retryable === false && typeof error.detail?.method === 'string')
}

/**
 * What the refusal of a scroll into view says once the scroll may have gone: that it was that scroll and not the act
 * it went ahead of, that it may have moved what the window shows, and that nothing was sent after it. The helper
 * names no reason for a scroll the app did not return from in time, and whoever scrolls may then scroll on another
 * way. Here an act is what comes next. The app may still run the scroll, and it would land after the next route has
 * read the window and gone on by what it read. So that refusal is named `delivery_unknown` here, as the helper's
 * port names a scroll that the helper did not answer in time, and an intent ends at it. Any other refusal keeps what
 * it names: a stop that names no reason is read by that.
 */
function revealUnconfirmed(error: unknown): unknown {
  if (!(error instanceof ScreenRefusal)) return error
  const running = error.detail?.helper === true && error.code === 'timeout' && error.detail.reason === undefined
  const said = 'That was the scroll into view that goes ahead of an act on an element found out of view: it may have moved what the window shows, and nothing was sent after it'
  return new ScreenRefusal(error.code, `${error.message.replace(/[\s.]*$/, '')}. ${said}`, {
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), ...(error.sent !== undefined ? { sent: error.sent } : {}),
    ...(running ? { detail: { ...error.detail, reason: 'delivery_unknown' } } : error.detail ? { detail: error.detail } : {}),
  })
}

/**
 * A reveal invalidates earlier pictures, just like a wheel step, unless it is known to have moved nothing: the view
 * may have moved, whether or not the element is in it now. One the element could not take, with nothing sent, moved
 * nothing. One that failed and may have gone all the same counts (mayHaveScrolled): the reveal is given that reading
 * for a failure it would call an element that stayed, and a refusal it passes on is made to say what is known
 * (revealUnconfirmed).
 */
export async function revealAndTrack(reveal: (went: (refusal: unknown) => boolean) => Promise<AxReveal>, scrolled?: () => void): Promise<AxReveal> {
  let shown: AxReveal
  try { shown = await reveal(mayHaveScrolled) }
  catch (error) {
    if (!mayHaveScrolled(error)) throw error
    scrolled?.()
    throw revealUnconfirmed(error)
  }
  if (shown !== 'stayed') scrolled?.()
  return shown
}

export const CDP_ROI_ERROR = 'ROI is unsupported on CDP pages. Use a native helper window or omit roi.'

/** A sequence may have taken focus before the last instruction. Keep an explicit null when no handback was reported. */
export function vlaFocus(results: VlaRunResult[]) {
  const restored = results.findLast(r => typeof r.focusRestored === 'boolean') ?? results.find(r => r.focusRestored === null)
  return {
    ...(results.some(r => r.tookFocus !== undefined) ? { tookFocus: results.some(r => r.tookFocus) } : {}),
    ...(restored ? { focusRestored: restored.focusRestored, ...(restored.focusNote !== undefined ? { focusNote: restored.focusNote } : {}) } : {}),
  }
}

export interface RouterOptions {
  now?(): number
  sleep?(ms: number): Promise<void>
  /** Budget for one pointer model instruction when the intent names none. */
  vlaTimeoutMs?: number
  /** Pause after a scroll step before looking again. */
  scrollSettleMs?: number
  /** Pause after a window is brought forward, before its menu bar is read again. */
  focusSettleMs?: number
}

/**
 * `titleAtConfirm` is the window's title as a submit's confirm went out, where the helper said it. It is beside the
 * receipt and not in it: the look after a submit goes by it (IntentRouter.submitSeen). `clicked` is on the refusal
 * of a route that clicked for its text first: that click went, whatever the refusal says of the act that carried
 * the text.
 */
type Outcome = { ok: true; detail?: Record<string, unknown>; titleAtConfirm?: string }
  | { ok: false; code: RouteErrorCode; message: string; terminal?: boolean; retryable?: boolean; clicked?: true; detail?: Record<string, unknown>
    /** Nothing was sent anywhere: the target was never resolved, or the route refused before its first act. */
    unsent?: true
    /** The words were looked for in a read of a browser's window that had no page in it (Unresolved). It does not end the intent. */
    pageless?: true }
interface Route {
  step: RouteStep
  /** Why this route cannot apply, or nothing when it can. */
  skip(): Promise<{ reason: string; code?: RouteErrorCode } | undefined> | { reason: string; code?: RouteErrorCode } | undefined
  run(): Promise<Outcome>
}

/**
 * Refusals that no other route gets around. `bad_request` is the request itself being wrong, and `user_denied` is a
 * person saying no to the foreground: neither is a reason to try harder, least of all with the real pointer.
 * `stale_shot` is a picture no route can aim by any more, and another route would only ask a person about it again.
 */
const TERMINAL: ReadonlySet<string> = new Set(['hidden_app', 'look_only', 'locked', 'stopped', 'no_window', 'minimized', 'bad_request', 'user_denied', 'stale_shot', 'dialog_open'])
/** The way of clicking a route sends, as a helper refusal names it in `tried`. */
const WAY_OF: Partial<Record<RouteStep, string>> = { window_event: 'event', ocr: 'event' }
const WAY_WORDS: Readonly<Record<string, string>> = { event: 'a background pointer event' }
const STRATEGY_STEPS: Readonly<Record<Exclude<Strategy, 'auto'>, readonly RouteStep[]>> = {
  ax: ['ax'], cdp: ['cdp'], vla: ['vla', 'vla+cdp', 'vla+foreground'], decision: ['decision'], ocr: ['ocr'], event: ['window_event'], foreground: ['foreground'],
}
const FIELD_ROLES = ['textfield', 'textarea', 'searchfield', 'combobox', 'securetextfield']
/** How long a name looked up ahead of the routes stands for its element. A route that starts later reads again. */
const SETTLED_MS = 2_000

const spec = (target: TargetInput): TargetSpec => typeof target === 'string' ? { name: target } : target && typeof target === 'object' ? target : {}
const words = (t: TargetSpec): string | undefined => t.name ?? t.text
const named = (t: TargetSpec): boolean => Boolean(t.ref || t.exactName || t.name || t.text || t.role)
const ok = (detail?: Record<string, unknown>): Outcome => ({ ok: true, ...(detail ? { detail } : {}) })
const fail = (code: RouteErrorCode, message: string, extra: { terminal?: boolean; detail?: Record<string, unknown> } = {}): Outcome => ({ ok: false, code, message, ...extra })
/** The sentence for what a route did not find. A title bar button's line is kept under it (heldUnder), so it is written in one place. */
const missing = (what: string): string => `${what} was not found`
const notFound = (what: string): Outcome => fail('not_found', missing(what))
/**
 * A target that a route did not find, by its own way of looking: the tree, or a page. Nothing was sent for it, and
 * the next route looks its own way. `detail.reason` is the one a named act gives when a whole read has no such
 * element, so a caller tells none from several (`target_ambiguous`) the same way on an intent and on an act.
 */
const noTarget = (what: string): Outcome => ({ ok: false, code: 'not_found', message: missing(what), detail: { reason: 'target_not_found' }, unsent: true })
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** How long a text is in characters, as the helper counts them: a letter with its accents is one, and so is an emoji. */
const characters = (text: string): number => [...GRAPHEMES.segment(text)].length
/**
 * Whether a route aims at what the intent names. Every route of a click, a drag, a field and a choice does, each
 * its own way. A scroll is aimed at its container only where it is sent as an event: the tree and a page scroll to
 * the text. A menu path is not a name in the window.
 */
const aimsAt = (intent: Intent, step: RouteStep): boolean => intent.verb === 'scroll_until' ? step === 'window_event' || step === 'foreground' || step === 'ocr'
  // A click by OCR makes its own match of the words, in text read off the pixels: the tree's answer is not its.
  : intent.verb !== 'menu' && step !== 'ocr'
/**
 * The routes that keep a target inside the container its `within` names. The tree's routes look inside it. OCR,
 * the decision model and a pointer model on a helper window are given the container's bounds, as a crop or a region
 * of interest (IntentRouter.scopeOf), and refuse when there is not one container. A page over DevTools has no way to
 * be held to it, nor does a drag's pointer model, nor a scroll's pointer model or visual check: those are skipped.
 */
const SCOPED_ROUTES: Readonly<Record<Intent['verb'], ReadonlySet<RouteStep>>> = {
  click: new Set(['ax', 'window_event', 'foreground', 'ocr', 'decision', 'vla']),
  set_field: new Set(['ax', 'window_event', 'foreground', 'decision']),
  choose: new Set(['ax', 'foreground', 'decision']),
  scroll_until: new Set(['ax', 'window_event', 'foreground', 'ocr']),
  drag: new Set(['foreground']),
  menu: new Set(['ax', 'foreground']),
}
/** How many bytes a read for a `within` container may take: the whole window, so another container of the name is not left out. */
const SCOPE_BYTES = 64 * 1024
/** Fewer elements than this in a read is a sparse tree: what the window shows is mostly not in it (a canvas, a remote view). */
const SPARSE_AX = 5
/** How words compare with a line read off the pixels: any case, any run of spaces as one, a trailing ellipsis dropped. */
const foldText = (s: string): string => s.normalize('NFKC').trim().replace(/\s+/g, ' ').replace(/(?:…|\.\.\.)$/, '').toLowerCase()
/** The part two frames share, or nothing where they do not overlap by a point each way. */
function overlap(a: Frame, b: Frame): Frame | undefined {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y)
  const width = Math.min(a.x + a.width, b.x + b.width) - x, height = Math.min(a.y + a.height, b.y + b.height) - y
  return width >= 1 && height >= 1 ? { x, y, width, height } : undefined
}
/** A box read off the pixels as a candidate line, in the form the decision backend is shown OCR boxes. */
const ocrLine = (ref: string, text: string, box: Frame): string => `${ref} text ${JSON.stringify(text.trim().slice(0, 120))} rect=(${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.width)},${Math.round(box.height)})`

/**
 * Where literal words are in text read off a window's pixels. A line that is the words, in any case, is an exact
 * match. Where no line is, a line that holds them as whole words is a partial one, and its point is where the words
 * sit along the line. Exact matches are taken before partial ones. One match is `one`; several of the same kind are
 * `several`, and none is guessed at. A box whose middle is outside `within` is not looked at.
 */
export function matchOcrLines(lines: readonly TextRow[], wanted: string, within?: Frame):
  | { kind: 'one'; text: string; box: Frame; point: Point; match: 'exact' | 'partial' }
  | { kind: 'several'; match: 'exact' | 'partial'; candidates: OcrCandidate[] }
  | { kind: 'none' } {
  const want = foldText(wanted)
  if (!want) return { kind: 'none' }
  const boundary = new RegExp(`(?:^|[^\\p{L}\\p{N}])(${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?:$|[^\\p{L}\\p{N}])`, 'u')
  type Hit = { text: string; box: Frame; point: Point }
  const exact: Hit[] = [], partial: Hit[] = []
  for (const [text, x, y, width, height] of lines) {
    if (!(width > 0) || !(height > 0)) continue
    const box = { x, y, width, height }
    const middle = { x: x + width / 2, y: y + height / 2 }
    if (within && (middle.x < within.x || middle.y < within.y || middle.x > within.x + within.width || middle.y > within.y + within.height)) continue
    const line = foldText(text)
    if (line === want) { exact.push({ text, box, point: { x: Math.round(middle.x), y: Math.round(middle.y) } }); continue }
    const m = boundary.exec(line)
    if (!m) continue
    // Where the words sit along the line, as a share of its characters: the line's box is wider than the words.
    const at = m.index + m[0].indexOf(m[1]!) + m[1]!.length / 2
    partial.push({ text, box, point: { x: Math.round(x + width * Math.min(1, Math.max(0, at / line.length))), y: Math.round(middle.y) } })
  }
  const [hits, match] = exact.length ? [exact, 'exact' as const] : [partial, 'partial' as const]
  if (hits.length === 1) return { kind: 'one', match, ...hits[0]! }
  if (!hits.length) return { kind: 'none' }
  return { kind: 'several', match, candidates: hits.map((h, i) => ({ ref: `ocr_${i + 1}`, line: ocrLine(`ocr_${i + 1}`, h.text, h.box), point: h.point })) }
}

function intentHasWithin(intent: Intent): boolean {
  const has = (t: TargetInput | undefined): boolean => typeof t === 'object' && t !== null && t.within !== undefined
  if ('target' in intent && has(intent.target)) return true
  if ('from' in intent && has(intent.from)) return true
  if ('to' in intent && has(intent.to)) return true
  if ('container' in intent && has(intent.container)) return true
  return false
}

const readsTree = (step: RouteStep): boolean => step === 'ax' || step === 'window_event' || step === 'foreground'
/** Why a route that reads the tree is passed over once a name was looked for in a read without the window's page, as `skipped` lists it. */
const READ_WITHOUT_PAGE = "the window's page was missing from the read, and this route finds a name in the accessibility tree"
/** How a name is looked up: in the menu bar, among some roles first, as the dropdown a choice is made in, in the web page alone. */
type Lookup = { menubar?: boolean; prefer?: readonly string[]; dropdown?: boolean; in?: 'web'; decisionThreshold?: number }
/** An element a name stands for, by reading alone, with its line where the read has one. `offscreen`: it lies outside the visible part of the window. */
type Looked = { ref: string; line?: string; offscreen?: true; decision?: DecisionPick }
/** What a title bar button's line is kept under (IntentRouter.holders): the window it was read in, and the sentence a route says of the words it holds the letters of when it does not find them. */
const heldUnder = (window: number, sentence: string): string => JSON.stringify([window, sentence])
/** One lookup of a name: the same window, words, role, scope and way of looking are the same question. */
const lookupKey = (window: number, t: TargetSpec, options: Lookup): string => JSON.stringify([window, t.exactName ?? null, t.role ?? null, words(t) ?? null, normaliseAxScope(t.within) ?? null, options.prefer ?? null, options.menubar === true, options.dropdown === true, options.in ?? null, options.decisionThreshold ?? null])
/** What an exact name may stand beside. A second aim would be read by some routes and not by others. */
const EXACT_NAME_ALONE = 'exactName goes with role and nothing else. It is the whole label of one element in the accessibility tree'
/** A pointer model is given the hint and never the name, so the two together would act on whatever the hint finds. */
const EXACT_NAME_OR_HINT = 'exactName does not go with hint. A pointer model aims by the hint and never reads the name: leave one of them out'
/** The verbs with a route that hands the hint to a pointer model. */
export const HINTED_VERBS: ReadonlySet<Intent['verb']> = new Set(['click', 'drag', 'scroll_until'])

/**
 * A name that is not one element to act on: several elements fit it, no element has an exact name, or the one it
 * means stayed out of view when asked to scroll there. Thrown where a route resolves its target, and it ends the
 * intent there. The routes after it would read the same tree and take the first of several, or ask a page or a
 * pointer model to pick one. `detail.reason` says which way it is not one (`target_ambiguous`, `target_not_found`,
 * `target_unknown`, in the words a named act uses, or `out_of_view`), and `retryable` whether the same intent may
 * find it the next time: false where the same call would end the same way and the message names the way on.
 *
 * `pageless` is the one that does not end the intent: words, or a role, that were looked for in a read of a
 * browser's window with no page in it, which lists none or one element that fits (AxBackend.only, `page_asked`,
 * `page_hidden`). Such a read settles nothing about the name. It may be an element of the page, and the one found
 * outside the page may share it with one there, so no route that reads the tree takes that one or says that there
 * is none. A page attached over DevTools and a pointer model read no tree, and the page is what such a window still
 * has: they are asked as ever (IntentRouter.routed). An exact name is the tree's alone and ends the intent there.
 */
class Unresolved extends Error {
  readonly outcome: Extract<Outcome, { ok: false }>
  constructor(message: string, detail: Record<string, unknown>, retryable?: boolean, pageless = false) {
    super(message)
    this.outcome = { ok: false, code: 'not_found', message, ...(pageless ? { pageless: true as const } : { terminal: true }), ...(retryable === undefined ? {} : { retryable }), detail, unsent: true }
  }
}
/** A route's failure as the error of an intent. */
const errorOf = (outcome: Extract<Outcome, { ok: false }>): RouteError => (
  { code: outcome.code, message: outcome.message, ...(outcome.retryable !== undefined ? { retryable: outcome.retryable } : {}), ...(outcome.detail ? { detail: outcome.detail } : {}) })

/**
 * An intent in a few words for a person, such as `drag in PhotoCraft` or `menu File > Export in Numbers`: what the
 * helper shows when it asks for the foreground, and what an approval prompt names.
 */
export function describeIntent(intent: Pick<Intent, 'verb'> & { path?: readonly string[] }, where?: string): string {
  const what = intent.verb === 'menu' && Array.isArray(intent.path) && intent.path.length ? `menu ${intent.path.join(' > ')}` : intent.verb
  return where ? `${what} in ${where}` : what
}

/** How a pointer model is told about a target. */
export function describeTarget(target: TargetInput): string | undefined {
  const t = spec(target)
  if (t.description) return t.description
  const label = words(t)
  if (!label) return undefined
  const role = t.role?.replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  const base = role ? `the "${label}" ${role}` : `"${label}"`
  const scope = normaliseAxScope(t.within)
  if (scope?.text) return `${base} within "${scope.text}"`
  return base
}

/** Evidence that is not at the click's target: a window above the app layer, and the picture of the window away from the point. */
export const ELSEWHERE: ReadonlySet<string> = new Set(['chrome', 'window_pixels'])

/**
 * A change elsewhere in the window cannot establish that a left click reached its target: a new title, or a window
 * above the app layer that came or went. A helper that says what its verdict rests on (`basis`) is taken at its
 * word, so the verdict stands when anything at the target changed too (the picture around the point, the element's
 * own state, keyboard focus). One that says nothing is doubted as before.
 *
 * The title the helper names in `basis` is elsewhere too for a click that went as pointer events: a window can
 * change its title with no click arriving, so a verdict that rests on a new title alone shows nothing of the click.
 * A helper up to 0.5.0 calls such a click `changed`, and leaves the title out of the reply where it was new only
 * at its last look. A later one calls it `unknown`. Each comes out as `unknown` with `incidentalChange`. An
 * element pressed through accessibility (`methodUsed` `ax` or `ax_focus_key`) was answered by the app, so a title
 * that is new after the press stands as the change it is.
 */
export function clickEvidence(result: ActResult, button?: string, systemChrome?: boolean): ActResult & { incidentalChange?: true } {
  if (button === 'right' || systemChrome) return result
  const pressed = result.methodUsed === 'ax' || result.methodUsed === 'ax_focus_key'
  const elsewhere = (kind: string): boolean => ELSEWHERE.has(kind) || (kind === 'title' && !pressed)
  const basis = result.basis ?? []
  const titled = !pressed && basis.includes('title')
  if (result.effect === 'unknown') return titled && basis.every(elsewhere) ? { ...result, incidentalChange: true } : result
  if (result.effect !== 'changed') return result
  if (result.raw.window_title === undefined && !result.chromeOpened && !result.chromeClosed && !titled) return result
  if (basis.some(kind => !elsewhere(kind))) return result
  return { ...result, effect: 'unknown', incidentalChange: true }
}

export function unchangedHeader(result: ActResult): ScreenRefusal | undefined {
  if (result.raw.column_header !== true || result.effect !== 'no_effect' || result.blockedBy) return undefined
  return new ScreenRefusal('no_effect', 'The column header press showed no sort change. Inspect the table before trying a foreground click.',
    { retryable: false, detail: { methodUsed: result.methodUsed, ...(result.clipboardChanged ? { clipboardChanged: true } : {}), effect: result.effect, columnHeader: true } })
}

/**
 * A refusal of an act that carried text, when the text may have been delivered all the same: the app answered a
 * write with an error after it was sent, or the reply was lost. Whoever sent it names that as a reason. A helper up
 * to 0.1.6 says it of a write in words only.
 */
function mayHaveArrived(refusal: ScreenRefusal): boolean {
  if (refusal.detail?.reason === 'delivery_unknown') return true
  return refusal.detail?.helper === true && refusal.detail.reason === undefined && refusal.retryable !== true && /; it may have happened/.test(refusal.message)
}

/**
 * What an act said of the pasteboard, from its result or from a refusal's detail. The helper can paste a text: it
 * stages it on the pasteboard and puts back what was there (`restoration`, `clipboardChanged`). `pasted` is a text
 * that went in by that paste. `pasteWithheld` is an act that was kept from pasting, because the caller's policy
 * does not allow the clipboard: the text was typed. An act that had no need of the pasteboard says none of these,
 * so the three can be told apart on an attempt and on an audit line.
 */
export function pasteboardOf(from: object | undefined): { restoration?: string; clipboardChanged?: true; pasted?: true; pasteWithheld?: true } {
  const said: { restoration?: unknown; clipboardChanged?: unknown; fallback?: unknown; pasted?: unknown; pasteWithheld?: unknown } = from ?? {}
  return {
    ...(typeof said.restoration === 'string' ? { restoration: said.restoration } : {}),
    ...(said.clipboardChanged === true ? { clipboardChanged: true } : {}),
    ...(said.pasted === true || said.fallback === 'paste' ? { pasted: true } : {}),
    ...(said.pasteWithheld === true ? { pasteWithheld: true } : {}),
  }
}

/**
 * The helper's reasons for which a choose goes on to its next route: no option was sent, and with the window in
 * front a menu can open (`opens_menu`), keys reach the control (`key_window`), its field can be given the keyboard
 * focus without the app coming forward for it (`takes_front`), and a list that could not be read, or not in full,
 * may be read (`options_unread`).
 */
const CHOOSE_GOES_ON: ReadonlySet<string> = new Set(['opens_menu', 'key_window', 'takes_front', 'options_unread'])
/** The reasons with which the text itself is the trouble: it fits no option, several, or only part of one. Every route would read the same list. */
const CHOOSE_NOT_FOUND: ReadonlySet<string> = new Set(['option_not_found', 'option_ambiguous', 'option_inexact'])
/**
 * The helper's reasons for which a value goes on to its next route: none of the text was sent. The control read as
 * it did before a write, with nothing sent after it (`write_ignored`), or its text could not be shown to be
 * selected, so nothing was typed over it (`selection_unconfirmed`). The same call would end the same way, so the
 * helper does not call these retryable. One up to 0.2.2 did, and is read the same way.
 */
const VALUE_GOES_ON: ReadonlySet<string> = new Set(['write_ignored', 'selection_unconfirmed'])

/** `verify` is the caller's check after an act. `found.offscreen`: the act's target was found out of view and stayed there, so the check looks there too. */
export type CheckedRoute = RouteContext & {
  guarded?: boolean; verify?: (found?: { offscreen?: boolean }) => Promise<Verification>; systemChrome?: boolean
  /**
   * Whether the intent's window has gone: the list of its owner's windows, read now, does not have it. The look
   * after a submit asks this when a read is refused as `no_window`, which the helper also says of a window that is
   * there and has no tree. Without it a closed window is not claimed.
   */
  windowGone?: () => Promise<boolean>
  /** Whether the owner is at work in the window now, as far as the host knows. What the owner may have done is not put down to a submit. */
  ownerActive?: () => boolean | undefined
  /**
   * What is in the way of an intent that failed, as its session looks for it: a page is read for a wall only where
   * the caller may read it (DesktopSession.unhidden). Without it the registry is asked, which knows no policy.
   */
  blocker?: () => Promise<BlockerInfo | undefined>
}

/**
 * A target as a ref. `found` is there when it was not in view: it was found past the visible part of the window, and
 * this says whether it was brought into view before the act. `mayHaveScrolled`: the scroll that was to bring it there
 * was sent and the app answered it with an error, so the view may have moved all the same.
 */
interface AxHit { ref: string; found?: { offscreen: true; scrolledIntoView: boolean; mayHaveScrolled?: true }; decision?: DecisionPick }

/** What a helper refusal carries once input has left it: a click that went for focus, typed characters, pressed keys. */
function sentInput(detail: Record<string, unknown>): boolean {
  return detail.focusClick === true || Number(detail.typedChars) > 0 || Number(detail.combosSent) > 0
}

/**
 * A helper refusal that is certain: the element has no such accessibility action, or its value is read-only, so
 * nothing was done and another route may do it. The reason says so, not `retryable`, which is false wherever the
 * same call would be refused again. A refusal that names input it sent first is never one, whatever its reason. A
 * helper up to 0.1.6 said so in words only.
 */
function certainRefusal(detail: Record<string, unknown> | undefined, message: string): boolean {
  if (detail?.helper !== true || sentInput(detail)) return false
  return detail.reason === 'unsupported_action' || detail.reason === 'not_settable' || (detail.reason === undefined && / is not supported here \(/.test(message))
}

/** A retryable transport error may follow a successful socket write. Only a definite miss or an explicit
 * pre-delivery refusal makes another route safe while checking a mutation. A menu path that stopped before its
 * command says so itself (detail.pressed false). `nothingWent`: the refusal that the route threw says that none of
 * its act went out (ScreenRefusal.sent), and the intent has put no input into the app so far, this route included,
 * by the count of what it sent (capabilities/sent.ts). */
function possiblyDelivered(outcome: Outcome, nothingWent: boolean): boolean {
  // A name that fits several elements, or none, was never sent anywhere.
  if (!outcome.ok && outcome.unsent) return false
  if (outcome.ok) return true
  // A route that clicked for its text and was refused the text: the click is input that went, whatever that
  // refusal says of the act that carried the text (afterClick).
  if (outcome.clicked) return true
  if (outcome.detail?.pressed === false) return false
  if (outcome.code === 'not_found') return !!outcome.detail
  // A point that could not be placed was never sent.
  if (outcome.code === 'bad_point') return false
  if (outcome.code === 'needs_foreground' && outcome.retryable === true) return false
  // A request the helper's port never wrote did nothing: the helper is not running, or went away before the line went out.
  if (neverWritten(outcome)) return false
  // The act was not sent: the helper that is running would have pasted it, and the caller's policy keeps the clipboard out.
  if (outcome.detail?.reason === 'needs_clipboard') return false
  // The helper names the refusals after which none of a value's text was sent, and another route may put the value
  // there. Never one that names input it sent on the way (a click for the keyboard, typed characters, pressed keys):
  // what that did is the caller's to read first.
  if (outcome.detail?.helper && VALUE_GOES_ON.has(String(outcome.detail.reason)) && !sentInput(outcome.detail)) return false
  // set_field's own miss is read the same way: it read the field after the write and did not find the text there,
  // with nothing else sent.
  if (outcome.code === 'no_effect' && outcome.detail?.reason === 'write_ignored') return false
  // A dialog of the app has the keyboard, and the helper held the act back for it: nothing was sent.
  if (outcome.detail?.helper && outcome.detail.reason === 'blocked' && !sentInput(outcome.detail)) return false
  // choose names the refusals after which no option was sent and another route may still choose.
  if (outcome.detail?.helper && CHOOSE_GOES_ON.has(String(outcome.detail.reason))) return false
  if (outcome.detail?.helper && (outcome.retryable === true || certainRefusal(outcome.detail, outcome.message))) return false
  // The helper's own failure that names no reason is read as input that may have arrived: one from before `sent`
  // does not say. One that says that none of its act went (`sent: false`) is taken at its word while nothing else of
  // the intent has gone out: a field that would not take the keyboard for a submit, before its value was written.
  if (outcome.detail?.helper && outcome.detail.helperCode === 'failed' && outcome.detail.reason === undefined && nothingWent) return false
  // The cover stopped the pointer, but an earlier press or key may already have reached the app.
  if (outcome.detail?.helper && outcome.detail.reason === 'covered') return deliveredWays(outcome.detail).length > 0
  return !TERMINAL.has(outcome.code)
}

/**
 * What the helper held back for a dialog of the app, as the end of an intent: keys or text, or a click on the ref of
 * a menu bar command. Reason `blocked`, with the dialog in blockedBy. The dialog has the keyboard with the app in
 * front as well, so no route can do better and none is tried. The intent ends as it does when a window in front took
 * an input (`blocked`), as a menu path held back for a dialog does, and the app is not brought forward for keys or a
 * command that would be held back again. A refusal that names input it sent first (a click for the keyboard, typed
 * characters) is not this one: what that did is the caller's to read, under the refusal's own code. An older helper
 * names the window and no reason, and says that the same call may be sent again: that refusal goes on to the next
 * route as it did.
 */
function heldForModalWindow(thrown: unknown): Outcome | undefined {
  if (!(thrown instanceof ScreenRefusal) || thrown.detail?.helper !== true || thrown.detail.reason !== 'blocked' || sentInput(thrown.detail)) return undefined
  // From in front the helper's refusal is a failure, which the port leads with the reason. The code says it here.
  return { ok: false, code: 'blocked', message: thrown.message.replace(/^blocked: /, ''), terminal: true, retryable: false, detail: thrown.detail }
}

/** Whether a click that was refused once it was on its way may still have reached the app. */
function mayHaveLanded(refusal: ScreenRefusal): boolean {
  // Whoever sent it says so: the helper for a press the app did not confirm, its client for a reply that was lost,
  // the DevTools backend for input a page did not answer. A page's refusal without that mark came before the write.
  if (refusal.detail?.reason === 'delivery_unknown') return true
  // A helper up to 0.1.6 gives no reason. There it is a failure or a timeout that is not marked retryable (nothing
  // had left the helper) and is not a refusal that says what happened.
  if (refusal.detail?.helper !== true || refusal.retryable === true) return false
  if (refusal.code !== 'timeout' && refusal.detail.helperCode !== 'failed') return false
  return refusal.detail.reason === undefined && !certainRefusal(refusal.detail, refusal.message)
}

/**
 * A click that went out and was not confirmed: the app answered with an error after the input had left the helper,
 * the press did not return in time, which is what a press that opens a dialog or a menu looks like, a page did not
 * answer the click, or something broke while it was on its way. It may have happened, so the intent ends there
 * instead of clicking the same control again by another route, and names the strategy to send it with once the
 * window shows that it did not. `known` is what the route knew about its target, as a confirmed click reports it.
 * Nothing for a refusal that says what happened: those go on as before.
 *
 * A click that a dialog on the page ended part-way is not one of these, though some of it went out and it ends the
 * intent as well. Its refusal says what went out and what comes next, which is to answer the dialog, and the click
 * is not one to send again: the intent says what the act says, with what the route knew of its target.
 */
function unconfirmedClick(thrown: unknown, step: RouteStep, strategy: string, known: Record<string, unknown>): Outcome | undefined {
  const refusal = thrown instanceof ScreenRefusal ? thrown : undefined
  if (refusal && !mayHaveLanded(refusal)) return undefined
  if (refusal?.code === 'dialog_open') return { ok: false, code: refusal.code, terminal: true, retryable: false, message: refusal.message, detail: { ...known, ...refusal.detail } }
  return {
    ok: false, code: refusal?.code ?? 'failed', terminal: true, retryable: false,
    message: `The click may have happened: ${step} sent it once and it was not confirmed. No other route was tried. Read the window again before sending more input. If it shows that nothing happened, send the click again with strategy "${strategy}". (${thrown instanceof Error ? thrown.message : String(thrown)})`,
    detail: { ...known, ...refusal?.detail, reason: 'delivery_unknown' },
  }
}

/** The ways of clicking that a refusal lists as delivered: sent, taken by the app, and seen to change nothing. */
function deliveredWays(detail: Record<string, unknown> | undefined): string[] {
  const tried = detail?.tried
  if (!Array.isArray(tried)) return []
  return tried.flatMap(t => t && typeof t === 'object' && t.delivered === true && typeof t.method === 'string' ? [t.method as string] : [])
}

/** Whether a refusal says that the lease its call ran under is gone: its caller gave it back (`released`), or it ended in another way (`lease_ended`). */
const leaseGone = (thrown: ScreenRefusal): boolean => thrown.detail?.reason === 'released' || thrown.detail?.reason === 'lease_ended'

/**
 * What a route over DevTools throws when a dialog on the page, a stop or the end of its lease ended it after some of
 * its input had gone out. The call that was refused wrote nothing and says so, which is not true of the route: it is
 * thrown as input that stopped part-way, with what went out before it (sentPartWay). Any other failure is thrown as
 * it came.
 */
function afterInput(thrown: unknown, sent: Parameters<typeof sentPartWay>[1]): unknown {
  return thrown instanceof ScreenRefusal && (thrown.code === 'dialog_open' || thrown.code === 'stopped' || leaseGone(thrown)) ? sentPartWay(thrown, sent) : thrown
}

export class IntentRouter {
  /** Pick a single whole button label across the allow-list, never a word in a longer label. */
  static consentButton(action: 'accept' | 'deny', source: { tree: string } | { lines: TextRow[] }) {
    const labels = CONSENT_LABELS[action]
    const seen: string[] = []
    const hits: { label: string; at?: Point; ref?: string; disabled?: boolean }[] = []
    if ('tree' in source) {
      for (const node of parseAxText(source.tree)) {
        if (normaliseRole(node.role) !== 'button' || node.titleBar || node.offscreen) continue
        seen.push(node.label)
        if (!labels.some(label => consentLabel(label) === consentLabel(node.label))) continue
        const box = axBounds(node)
        const at = box && box.width > 0 && box.height > 0 ? { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } : undefined
        hits.push({ label: node.label, ref: node.ref, ...(at ? { at } : {}), ...(node.disabled ? { disabled: true } : {}) })
      }
    } else {
      const rows = source.lines.map(([text, ...box]): TextRow => [consentLabel(text), ...box])
      seen.push(...source.lines.map(row => row[0]))
      for (const label of labels) {
        const wanted = consentLabel(label)
        const match = matchOcrLines(rows.filter(row => row[0] === wanted), wanted)
        if (match.kind === 'one') hits.push({ label, at: match.point })
        if (match.kind === 'several') for (const item of match.candidates) hits.push({ label, at: item.point })
      }
    }
    const hit = hits[0]
    if (hits.length !== 1 || !hit?.at || hit.disabled) {
      const reason = hits.length > 1 ? 'label_ambiguous' : hit?.disabled ? 'disabled' : hit ? 'button_unlocated' : 'label_unmatched'
      // The tree names the prompt's buttons and none of them is on the list: its pixels show the same labels, so
      // they are not read for another answer.
      const why = reason === 'label_unmatched' && 'tree' in source && seen.length ? '. The accessibility tree names this prompt\'s buttons and none has one of these labels, so its pixels were not read for them' : ''
      throw new ScreenRefusal('bad_request', `cannot ${action} the prompt without one visible, enabled button named ${labels.join(' or ')}${why}`, {
        retryable: false, sent: false, detail: { reason, seen: seen.slice(0, 20).map(text => text.slice(0, 100)) },
      })
    }
    return { label: hit.label, at: hit.at, target: hit.ref ? { ref: hit.ref } : { point: hit.at } }
  }

  readonly registry: CapabilityRegistry
  private options: RouterOptions
  /** What the names of an intent stand for, as looked up ahead of its routes (settle), by the context it runs in. */
  private settled = new WeakMap<RouteContext, Map<string, { found: Looked | undefined; at: number }>>()
  /**
   * The lines of the title bar's buttons that only hold a name no element has (lookUp), by the context an intent
   * runs in. Each is kept with the words it was found for (heldUnder), for the refusal that says of those words
   * that they were not found: a drag has two names, and the line of one end is no answer about the other. An
   * intent starts with none (routed), so what an earlier one in the same context kept is not listed by a later one.
   */
  private holders = new WeakMap<RouteContext, Map<string, string[]>>()
  constructor(registry: CapabilityRegistry, options: RouterOptions = {}) { this.registry = registry; this.options = options }

  private now(): number { return this.options.now?.() ?? Date.now() }
  private sleep(ms: number): Promise<void> { return ms <= 0 ? Promise.resolve() : this.options.sleep?.(ms) ?? new Promise(r => setTimeout(r, ms)) }

  /** Why a postcondition could not be checked, in words, by `verification.reason`. Any other reason is the code of a refused read. */
  private static readonly UNCHECKED: Readonly<Record<string, (v: Verification) => string>> = {
    omitted: v => `the read left ${v.omitted ?? 'some'} rows unlisted, so it cannot show that the element is gone`,
    truncated: () => 'the read was cut at its size limit, so it cannot show that the element is gone, or that it is the only one',
    page_asked: v => `the read had no page in it, so it cannot show that the element is gone, or that it is the only one${v.noPage ? `: ${withoutPage(v.noPage)}` : ''}`,
    page_hidden: v => `the read had no page in it, so it cannot show that the element is gone, or that it is the only one${v.noPage ? `: ${withoutPage(v.noPage)}` : ''}`,
    cached: () => 'the helper answered from an earlier read',
    timed_out: () => 'the read ran out of time',
    unreadable: () => 'the read came back in a form that cannot be checked',
    another_window: () => 'the read came back for another window',
    changed_under_read: () => 'the window changed between two reads',
    sheet_in_parent_window: v => `the window is a sheet whose controls are listed in window ${v.sheetInParentWindow ?? 'its parent'}: aim the act and its expect there`,
    ambiguous: v => `${v.matches ?? 'several'} elements match and the check needs one: narrow it by role or exactName`,
    inexact_match: () => 'what was found matches the name only loosely',
    not_found: () => 'the element was not found',
    unreadable_value: () => 'the value could not be read in full',
    unreadable_state: () => 'the element does not say whether it is selected',
    no_baseline: () => 'there is no reading of the same element from before the act to compare with',
    no_title: () => 'the window has no title that can be read',
    not_native: () => 'an accessibility check needs a native window',
    window_closed: () => 'the window closed, and nothing can be read off it. What a closed window does verify is {"window":{"closed":true}}, or an ax check with exists false',
    no_window: () => 'the window could not be read: it has no accessibility tree, or it is closing',
    stale_ref: () => 'the ref the check was aimed at is no longer in the window: the element went, or the window was rebuilt. Name the element (exactName, role) in expect.ax to tell which',
    not_held: () => 'the hold on the window ended before the check',
    decision_unavailable: () => 'the visual check needs a configured, reachable decision model',
    stale_decision: () => 'the window changed or stopped while the visual decision check was in flight',
    read_failed: () => 'the read failed',
  }

  /**
   * The refusal for an act or intent that was delivered and whose `expect` did not verify. A check that was made and
   * does not hold is a failed postcondition: `no_effect`, as it always was, with the checks named. A check that
   * could not be made is `inconclusive`: nothing is known against the act, so the reply says why it could not be
   * checked and does not call it a miss. Neither is retryable: the input went out once.
   */
  static notVerified(verification: Verification, receipt: { what: string; how?: unknown; effect?: unknown }): ScreenRefusal {
    if (verification.outcome !== 'inconclusive') {
      const failed = Object.entries(verification.checks).filter(([, verdict]) => verdict === 'failed').map(([check]) => check)
      return new ScreenRefusal('no_effect', `Postcondition failed${failed.length ? ` (${failed.join(', ')})` : ''}. Inspect the result before sending more input.`, { retryable: false })
    }
    const reason = verification.reason ?? 'read_failed'
    const why = IntentRouter.UNCHECKED[reason]?.(verification) ?? `the read was refused (${reason})`
    const how = typeof receipt.how === 'string' && receipt.how !== 'unknown' ? ` by ${receipt.how}` : ''
    const did = receipt.effect === 'no_effect' ? ' and showed no effect of its own' : `${typeof receipt.effect === 'string' ? ` (effect ${receipt.effect})` : ''} and may have worked`
    return new ScreenRefusal('inconclusive', `Postcondition not checked: ${why}. The ${receipt.what} was delivered${how}${did}: ${verification.closed ? 'list the windows' : 'read the window'} again before sending more input.`,
      { retryable: false, detail: { reason, ...(verification.noPage ? { noPage: verification.noPage } : {}) } })
  }

  // Verbs

  click(window: number, target: TargetInput, options: Omit<ClickIntent, 'verb' | 'window' | 'target'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'click', window, target, ...options }, ctx)
  }
  drag(window: number, from: TargetInput, to: TargetInput, options: Omit<DragIntent, 'verb' | 'window' | 'from' | 'to'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'drag', window, from, to, ...options }, ctx)
  }
  setField(window: number, target: TargetInput, text: string, options: Omit<SetFieldIntent, 'verb' | 'window' | 'target' | 'text'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'set_field', window, target, text, ...options }, ctx)
  }
  choose(window: number, target: TargetInput, text: string, options: Omit<ChooseIntent, 'verb' | 'window' | 'target' | 'text'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'choose', window, target, text, ...options }, ctx)
  }
  menu(window: number, path: string[], options: Omit<MenuIntent, 'verb' | 'window' | 'path'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'menu', window, path, ...options }, ctx)
  }
  scrollUntil(window: number, container: TargetInput | undefined, targetText?: string, options: Omit<ScrollUntilIntent, 'verb' | 'window' | 'container' | 'targetText'> = {}, ctx?: RouteContext): Promise<IntentResult> {
    return this.run({ verb: 'scroll_until', window, ...(targetText !== undefined ? { targetText } : {}), ...(container !== undefined ? { container } : {}), ...options }, ctx)
  }

  /**
   * The routes an intent would consider, in order, before any is found inapplicable. Two join `auto` where they can
   * run at all. OCR joins a click once the helper can read text (`capabilities.read_text`): after the tree and the
   * page, which name elements exactly, and before every model, since it is local, free and takes only literal words
   * that one line on the window shows. The decision model joins a click, a field and a choice once one is configured:
   * after OCR, so words OCR finds in several places, and descriptions no line shows, are its to resolve, and before
   * the pointer model and the routes that only aim by the tree again. It resolves a target and hands it to the act
   * the tree's route would send (IntentRouter.resolveByDecision).
   */
  plan(intent: Pick<Intent, 'verb' | 'strategy'> & { visual?: string }): RouteStep[] {
    const strategy = intent.strategy ?? 'auto'
    if (strategy === 'decision') return ['click', 'set_field', 'choose', 'scroll_until'].includes(intent.verb) ? ['decision'] : []
    if (strategy === 'ocr') return intent.verb === 'click' || intent.verb === 'scroll_until' ? ['ocr'] : []
    if (strategy === 'auto') {
      const base = [...AUTO_ROUTES[intent.verb]]
      const before = (step: RouteStep, next: RouteStep): void => { const idx = base.indexOf(next); if (idx >= 0) base.splice(idx, 0, step) }
      if (intent.verb === 'click' && this.readsText()) before('ocr', 'vla')
      if (this.registry.decision?.configured) {
        if (intent.verb === 'click') before('decision', 'vla')
        else if (intent.verb === 'set_field') before('decision', 'window_event')
        else if (intent.verb === 'choose') before('decision', 'foreground')
      }
      if (intent.verb === 'scroll_until' && typeof intent.visual === 'string' && intent.visual.trim()) {
        base.unshift('decision')
      }
      return base
    }
    const steps = STRATEGY_STEPS[strategy]
    // An explicit pointer model strategy may scroll too; the check afterwards stays deterministic.
    const pool: readonly RouteStep[] = intent.verb === 'scroll_until' ? [...AUTO_ROUTES.scroll_until, 'vla'] : AUTO_ROUTES[intent.verb]
    return pool.filter(s => steps.includes(s))
  }

  /**
   * Runs an intent through its routes. The result says `sent`: whether any of them put input into the app, counted
   * as the input is written (capabilities/sent.ts) and not read off what the last route answered.
   */
  run(intent: Intent, ctx: CheckedRoute = {}): Promise<IntentResult & { verification?: Verification }> {
    return countingSent(said => this.routed(intent, ctx, said))
  }

  private async routed(intent: Intent, ctx: CheckedRoute, said: () => boolean): Promise<IntentResult & { verification?: Verification }> {
    const started = this.now()
    const attempts: RouteAttempt[] = [], skipped: RouteSkip[] = []
    const strategy = intent.strategy ?? 'auto'
    let verification: Verification | undefined
    const finish = (result: Partial<IntentResult> & { ok: boolean }): IntentResult => ({
      verb: intent.verb, triedBackends: attempts.map(a => a.backend), attempts, skipped, elapsedMs: this.now() - started, ...result, sent: said(), ...(verification ? { verification } : {}),
    })

    const bad = this.invalid(intent)
    if (bad) return finish({ ok: false, error: { code: 'bad_request', message: bad } })
    const plan = this.plan(intent)
    if (!plan.length) {
      return finish({
        ok: false,
        error: intent.verb === 'drag' && strategy === 'event'
          ? { code: 'needs_foreground', message: 'macOS does not deliver a drag to a background window; use strategy cdp, vla or foreground, or send the drag yourself through act' }
          : { code: 'no_route', message: `${intent.verb} has no ${strategy} route; it can use ${AUTO_ROUTES[intent.verb].join(', ')}` },
      })
    }

    let routes = this.routes(intent, ctx)
    this.holders.delete(ctx)
    // A submit the caller gave no expect for is looked at here (see submitSeen).
    const submit = intent.verb === 'set_field' && intent.submit === true && !ctx.verify ? intent : undefined
    let unseen: ScreenRefusal | undefined
    let blocker: BlockerInfo | undefined
    let error: RouteError | undefined
    let skipError: RouteError | undefined
    let looked = false
    // Track at most one safe stale-ref auto-re-resolve for this intent when nothing was sent.
    let reResolved: { from: string; to: string; role: string; label: string } | undefined
    // What a name was answered with by a read of the window that had no page in it (Unresolved, `pageless`).
    let pageless: RouteError | undefined
    // Ways of clicking that an earlier route's refusal lists as delivered. A route that would send the same thing
    // again is passed over, so an intent adds no activation to what the act already limited.
    const delivered = new Set<string>()
    // The route before this one found the helper away and wrote nothing (see neverWritten).
    let away = false
    // Words OCR read in several places: the answer of the intent unless a later route acts, or answers otherwise
    // than that it found or picked nothing. The boxes are the way on.
    let ocrSeveral: RouteError | undefined
    for (let planIndex = 0; planIndex < plan.length; planIndex++) {
      const step = plan[planIndex]!
      const route = routes[step]
      if (!route) continue
      const way = WAY_OF[step]
      if (way && delivered.has(way)) {
        skipped.push({ backend: step, reason: `${WAY_WORDS[way] ?? way} was already delivered and nothing in the window changed` })
        continue
      }
      // The helper can deliver both a press and a key when the app is already in front.
      // Reserve the last attempt for the foreground route, including when a page is attached.
      if (intent.verb === 'click' && delivered.size >= 2 && step !== 'foreground') {
        skipped.push({ backend: step, reason: 'two activations were already delivered, leaving only the foreground click' })
        continue
      }
      const scopedIntent = intentHasWithin(intent)
      const skip = (!SCOPED_ROUTES[intent.verb].has(step) && scopedIntent
        ? { reason: `${step} does not support within container scoping`, code: 'bad_request' as const }
        : undefined) ?? await route.skip()
      if (skip) {
        skipped.push({ backend: step, reason: skip.reason })
        // What an explicit strategy reports when its route cannot even be attempted.
        if (!skipError || skip.code === 'vla_unavailable' || skip.code === 'decision_unavailable') skipError = { code: skip.code ?? 'unavailable', message: skip.reason }
        continue
      }
      // A route that takes the front asks a person for it first. Right after a route that found the helper away, it
      // is asked for only when the helper answers again: its input could not be sent either.
      if (away && (step === 'foreground' || step === 'vla+foreground') && !(await this.helperThere())) {
        skipped.push({ backend: step, reason: 'Clara Screen is still not running, so the front was not asked for' })
        continue
      }
      // Keep each trace once, even when another backend takes over the result.
      if (error?.detail?.vla) attempts.at(-1)!.vla = error.detail.vla
      else if (error?.detail && attempts.at(-1)?.backend === 'vla+foreground') attempts.at(-1)!.detail = error.detail
      // A name is one element or it is not, whichever route comes first: looked up before that route is asked for.
      if (!looked && aimsAt(intent, step)) {
        looked = true
        const unresolved = await this.settle(intent, step, ctx)
        if (unresolved?.pageless) pageless = unresolved.error
        else if (unresolved) { error = unresolved.error; break }
      }
      // A read without the window's page settles nothing about a name, so a route that would find the name in the
      // tree is passed over, and nobody is asked for it: not a person, and not the foreground. Its answer is known,
      // and is the intent's unless a route after it has another. The routes that read no tree are asked as ever.
      if (pageless && readsTree(step) && aimsAt(intent, step)) {
        skipped.push({ backend: step, reason: READ_WITHOUT_PAGE })
        error = pageless
        continue
      }
      const t0 = this.now()
      let outcome: Outcome
      // The refusal that the route threw says of its own act that none of it went out (ScreenRefusal.sent).
      let saysUnsent = false
      let thrownError: unknown
      let attempted = false
      // Input that was sent and whose reply was lost. A scroll whose connection went names no reason for that.
      let lost = false
      // What cut the check after this route's input short, where something did.
      let cut: ScreenRefusal | undefined
      let after: void | ((receipt: Outcome) => void | Promise<void>) = undefined
      try {
        after = await ctx.gate?.(step, intent)
        attempted = true
        outcome = await route.run()
      } catch (thrown) {
        thrownError = thrown
        outcome = this.fromThrown(thrown)
        lost = replyLost(thrown) && !outcome.ok && outcome.retryable === false
        saysUnsent = thrown instanceof ScreenRefusal && thrown.sent === false
        // The helper names the way out of an act, `method foreground`. An intent takes no method: its way out is the strategy.
        if (!outcome.ok && outcome.detail?.helper) outcome = { ...outcome, message: outcome.message.replaceAll('with method foreground', 'with strategy foreground') }
        blocker ??= blockerFromError(thrown, this.registry.surface)
      } finally {
        // What was looked up ahead serves the first route that is asked for. The window may have changed since.
        this.settled.delete(ctx)
      }
      // Safe stale-ref auto-re-resolve: when an explicit ref went stale after a DOM re-render and ZERO input was sent,
      // recover automatically once if the target re-resolves to a unique fresh in-view match by role and label.
      if (!outcome.ok && outcome.code === 'stale_ref' && !sentBefore(thrownError) && !said() && !reResolved && ctx.reResolveRef
          && 'target' in intent && typeof intent.target === 'object' && intent.target !== null && typeof intent.target.ref === 'string'
          && intent.target.within === undefined) {
        const oldRef = intent.target.ref
        const recovered = await ctx.reResolveRef({ window: intent.window, ref: oldRef, error: thrownError }).catch(() => undefined)
        if (recovered && recovered.ref !== oldRef) {
          try { await after?.(outcome) } catch { /* ignore cleanup error before retry */ }
          reResolved = { from: oldRef, to: recovered.ref, role: recovered.role, label: recovered.label }
          ctx.onReResolved?.(recovered.ref)
          intent = { ...intent, target: { ...spec(intent.target), ref: recovered.ref } } as Intent
          routes = this.routes(intent, ctx)
          planIndex--
          continue
        }
      }
      // Both a returned timeout and a thrown refusal can carry an interrupted drag. Input whose sender says that it may
      // have landed (a press the app did not confirm, a reply that was lost) is not sent again by another route either.
      if (!outcome.ok && (outcome.detail?.partialDelivery === true || outcome.detail?.reason === 'delivery_unknown')) outcome = { ...outcome, terminal: true, retryable: false }
      try {
        // A replacement on any route has a field ref to check. Plain typing only inserts at the caret.
        if (outcome.ok && submit) unseen = await this.submitSeen(submit, outcome, ctx)
        if (outcome.ok && step === 'ax') await this.markAlready(intent, outcome.detail)
        // Only a known pre-delivery miss can try another backend with a postcondition. A timed-out
        // model, a dropped response or a negative effect probe may all have delivered input.
        if (ctx.verify && attempted && possiblyDelivered(outcome, saysUnsent && !said())) {
          // A target found out of view that stayed there is checked there: a read of what is in view cannot see it.
          const stayed = outcome.detail?.offscreen === true && outcome.detail.scrolledIntoView === false
          try {
            verification = await ctx.verify(stayed ? { offscreen: true } : undefined)
          } catch (thrown) {
            // The check was cut short by a refusal: the client cancelled the call while the check waited. An intent
            // answers with a refusal and throws none, so it ends here, with that one where the route itself had
            // answered ok. No other route is asked after it: this one may have delivered its input.
            if (!(thrown instanceof ScreenRefusal)) throw thrown
            cut = thrown
          }
          if (cut) {
            if (!outcome.ok) outcome = { ...outcome, terminal: true, retryable: false }
          } else if (!outcome.ok && verification) {
            // For input that was sent and not confirmed, the message says what the check found. What that settles is
            // the caller's to judge: only a check that nothing but the input can satisfy shows that it arrived.
            const found = outcome.detail?.reason !== 'delivery_unknown' && !lost ? undefined
              : verification.outcome === 'verified' ? 'passed' : verification.outcome === 'failed' ? 'failed' : 'was inconclusive'
            outcome = { ...outcome, terminal: true, retryable: false, ...(found ? { message: `${outcome.message.replace(/[\s.]*$/, '')}. The check that was asked for ${found}.` } : {}) }
          }
        }
      } finally {
        try { await after?.(outcome) } catch { /* a cleanup must not hide the outcome */ }
      }
      if (outcome.ok) {
        if (reResolved) outcome = { ...outcome, detail: { ...outcome.detail, reResolved } }
        attempts.push({ backend: step, ok: true, ms: this.now() - t0 })
        // Once input of the intent went it is not one to make again, whatever cut its check short: the same intent
        // would send that input a second time.
        if (cut) return finish({ ok: false, backendUsed: step, detail: outcome.detail, error: said() ? { ...cut.toJSON(), retryable: false } : cut.toJSON() })
        if (verification && verification.outcome !== 'verified') {
          // A postcondition that is not met is a failure like any other: it names what a person must clear.
          try { blocker = await (ctx.blocker ? ctx.blocker() : this.registry.detectBlocker(intent.window)) } catch { /* nothing to add */ }
          return finish({ ok: false, backendUsed: step, detail: outcome.detail, ...(blocker ? { blocker } : {}),
            error: IntentRouter.notVerified(verification, { what: intent.verb, how: step, effect: outcome.detail?.effect }).toJSON() })
        }
        if (unseen) return finish({ ok: false, backendUsed: step, detail: outcome.detail, error: unseen.toJSON() })
        return finish({ ok: true, backendUsed: step, ...(outcome.detail ? { detail: outcome.detail } : {}) })
      }
      // Another route can end the intent, so an attempt that touched the pasteboard says so in its own entry.
      const pasteboard = pasteboardOf(outcome.detail)
      attempts.push({ backend: step, ok: false, ms: this.now() - t0, code: outcome.code, message: outcome.message, ...(Object.keys(pasteboard).length ? { detail: pasteboard } : {}) })
      for (const sent of deliveredWays(outcome.detail)) delivered.add(sent)
      // Words that OCR found in several places are a better answer than a later route's that it found them nowhere:
      // the candidates are the way on.
      error = { code: outcome.code, message: outcome.message, ...(outcome.retryable !== undefined ? { retryable: outcome.retryable } : {}), ...(outcome.detail ? { detail: outcome.detail } : {}) }
      if (step === 'ocr' && outcome.detail?.reason === 'target_ambiguous') ocrSeveral = error
      else if (ocrSeveral && outcome.unsent && outcome.code === 'not_found' && ['target_not_found', 'decision_no_match'].includes(String(outcome.detail?.reason))) {
        // The decision model declined the boxes, or a later route found nothing: its pick, where it made one, goes beside them.
        const decision = outcome.detail?.decision as DecisionPick | undefined
        if (decision) ocrSeveral = { ...ocrSeveral, detail: { ...ocrSeveral.detail, decision } }
        error = ocrSeveral
      } else ocrSeveral = undefined
      // The route read the window itself and its page was not in the read: the same holds for the routes after it.
      if (outcome.pageless) pageless = error
      away = neverWritten(outcome)
      const by = outcome.detail?.blockedBy
      if (!blocker && by && typeof by === 'object') blocker = blockerFromWindow(by, this.registry.surface, 'blocked_by')
      if (ctx.guarded && ['policy_denied', 'approval_denied', 'approval_unavailable', 'stale_ref', 'stale_generation', 'no_grant', 'timeout'].includes(outcome.code)) break
      // A person said no to a policy prompt, or nobody is there to ask. That ends the intent, also when a later route
      // would need no approval: a no to one way of doing it is not a yes to another.
      if (outcome.code === 'approval_denied' || outcome.code === 'approval_unavailable') break
      if (blocker || outcome.terminal || TERMINAL.has(outcome.code)) break
    }

    if (!blocker) { try { blocker = await (ctx.blocker ? ctx.blocker() : this.registry.detectBlocker(intent.window)) } catch { /* nothing to add */ } }
    error ??= strategy === 'auto'
      ? { code: 'no_route', message: `nothing could attempt this ${intent.verb}: ${skipped.map(s => `${s.backend} (${s.reason})`).join('; ') || 'no backend is registered'}` }
      : skipError ?? { code: 'no_route', message: `no ${strategy} backend is registered` }
    // No route found a name, and a title bar button holds its letters: the refusal that says of that name that it
    // was not found lists that button's line. A refusal about another name, or about anything else, lists none.
    const holders = this.holders.get(ctx)?.get(heldUnder(intent.window, error.message))
    if (holders) error = { ...error, detail: { ...error.detail, candidates: holders } }
    return finish({ ok: false, error, ...(blocker ? { blocker } : {}) })
  }

  private invalid(intent: Intent): string | undefined {
    if (!Number.isInteger(intent.window)) return 'window must be a window number'
    if (intent.roi && (intent.strategy === 'cdp' || this.registry.cdpFor(intent.window))) return CDP_ROI_ERROR
    const empty = (t: TargetInput | undefined) => { const s = t === undefined ? {} : spec(t); return !(s.ref || s.exactName || s.name || s.text || s.role || s.selector || s.point || s.description) }
    const filled = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''
    for (const key of ['target', 'from', 'to', 'container'] as const) {
      const aim = (intent as { [K in typeof key]?: TargetInput })[key]
      const s: Record<string, unknown> = aim === undefined ? {} : { ...spec(aim) }
      if (s.within !== undefined) {
        const sc = s.within
        const validScope = typeof sc === 'string' ? sc.trim() !== ''
          : sc && typeof sc === 'object' && !Array.isArray(sc)
            && Object.keys(sc as Record<string, unknown>).every(k => ['ref', 'role', 'name', 'text'].includes(k))
            && normaliseAxScope(sc as TargetSpec['within']) !== undefined
        if (!validScope) return `${key}.within must be a non-empty string or { ref?, role?, name?, text? }`
      }
      if (s.exactName === undefined) continue
      if (!filled(s.exactName) || (s.role !== undefined && !filled(s.role)) || Object.keys(s).some(k => k !== 'exactName' && k !== 'role' && k !== 'within' && s[k] !== undefined)) return `${key}: ${EXACT_NAME_ALONE}`
      if (intent.hint && HINTED_VERBS.has(intent.verb)) return `${key}: ${EXACT_NAME_OR_HINT}`
    }
    if (intent.verb === 'click' && empty(intent.target) && !intent.hint) return 'click needs a target: a ref, a name, text, a selector, a point, or a hint for a pointer model'
    if (intent.verb === 'drag' && (empty(intent.from) || empty(intent.to)) && !intent.hint) return 'drag needs from and to, or a hint for a pointer model'
    if (intent.verb === 'set_field' && (empty(intent.target) || typeof intent.text !== 'string')) return 'set_field needs a target and text'
    if (intent.verb === 'choose' && (empty(intent.target) || typeof intent.text !== 'string' || !intent.text.trim())) return 'choose needs a target and text: the option to choose'
    if (intent.verb === 'menu' && (!Array.isArray(intent.path) || !intent.path.length || intent.path.some(p => typeof p !== 'string' || !p.trim()))) return 'menu needs a path of item names'
    if (intent.verb === 'scroll_until' && !intent.targetText?.trim() && !intent.visual?.trim()) return 'scroll_until needs targetText or visual'
    return undefined
  }

  private fromThrown(thrown: unknown): Outcome {
    if (thrown instanceof ScreenRefusal) {
      // A different route cannot safely replay partial text, an act whose reply was lost, or overrule a keyboard safety check.
      const terminal = TERMINAL.has(thrown.code) || thrown.code === 'user_active' || thrown.code === 'not_leased'
        || thrown.detail?.reason === 'secure_field' || thrown.detail?.reason === 'focus_changed' || thrown.detail?.reason === 'delivery_unknown'
        // Something else is over the target: the real pointer would click that, which is what the refusal prevents.
        || thrown.detail?.reason === 'covered'
        || (typeof thrown.detail?.combosSent === 'number' && thrown.detail.combosSent > 0)
        // No route drives a window that another client holds. Any other `busy` (the pointer model's queue) leaves the next one open.
        || thrown.detail?.reason === 'other_client'
        || (typeof thrown.detail?.typedChars === 'number' && thrown.detail.typedChars > 0)
        // A value that went into another field than the one named: the caller has to see that before more is sent.
        || thrown.detail?.reason === 'wrong_field'
        // The lease this intent ran under was given back by its caller, or ended: no other route sends under it.
        || leaseGone(thrown)
      return { ok: false, code: thrown.code, message: thrown.message, ...(terminal ? { terminal: true } : {}), ...(thrown.retryable !== undefined ? { retryable: thrown.retryable } : {}), ...(thrown.detail ? { detail: thrown.detail } : {}) }
    }
    return fail('failed', thrown instanceof Error ? thrown.message : String(thrown))
  }

  // Shared pieces

  private helperWindow(window: number): boolean { return window >= 0 && this.registry.helper !== undefined }

  /** Whether the helper answers now. A port that lost its connection tries once to connect again. */
  private async helperThere(): Promise<boolean> {
    const port = this.registry.helper?.port
    if (!port) return false
    try { return await port.connect?.() ?? port.state().connected } catch { return false }
  }

  /**
   * What a click by the accessibility route that reported `no_effect` had nothing to do for, marked on its receipt:
   * the tab that is already selected, the field that already has the keyboard. The route was let read the tree
   * before it acted. A read that fails leaves the receipt as it is. A write is not looked at: what a field holds
   * after one is the business of the route that wrote it.
   */
  private async markAlready(intent: Intent, detail: Record<string, unknown> | undefined): Promise<void> {
    if (!detail || detail.effect !== 'no_effect' || typeof detail.ref !== 'string') return
    if (intent.verb !== 'click' || intent.button === 'right') return
    try {
      const so = await this.registry.ax?.alreadySo(intent.window, detail.ref)
      if (so) Object.assign(detail, { already: true }, so)
    } catch { /* the act was delivered, and its receipt stands */ }
  }

  /**
   * Whether a submit showed. The helper says how it confirmed a write (`ax_confirm`, or `return`) and leaves the
   * effect `unknown`: a submit may replace the field, or leave it exactly as it was. Some controls take the confirm
   * action and do nothing with it, and `ok` for those would be a guess. So after a write that replaced the field's
   * text, with no `expect` of the caller's, the field and its window are looked at four times over a second for a
   * sign. A sign is something the confirm may have caused and nothing before it did:
   *   window_closed  the window is no longer in its owner's list of windows (`ctx.windowGone`). A read refused as
   *                  `no_window` does not say so: the helper refuses a window that has no tree the same way
   *   title_changed  the title is not the one the window had as the confirm went out, which the helper reads then
   *                  (`titleAtConfirm`). The write can change a title, and so can the time a person took to approve
   *                  the route, so a title from before either is not compared with. A helper that does not say the
   *                  title gets no title sign
   *   field_gone     a fresh, whole read of the window has no element of the field's role and label
   *                  (AxBackend.again). A ref the helper refuses does not say so: it drops every ref of a window
   *                  that changed size. A field that is found again is watched on under its new ref
   *   value_changed  the field is empty (the helper confirms only a field that holds the text). Other text in it is
   *                  no sign: an app completes or reformats what a field holds by itself
   *   focus_left     the keyboard left the field (after `return` only) while the owner was not at work in the
   *                  window (`ctx.ownerActive`), who may have moved it. Only where the helper said that the app
   *                  named the field itself as its keyboard focus when the Return went (`focusedAtConfirm`): this
   *                  look asks whether the app names the field, and that is a change only if it did then. A helper
   *                  that does not say it sent the Return on the field's own word, which a field under a sheet of
   *                  its window gives too, and a field whose option or inner element had the keyboard was not
   *                  named itself before the Return either
   * A sign is put on the receipt (`submitted`, `sign`, and `effect: changed`) and nothing is returned. With none at
   * the last look the answer is `unseen`'s. When the field cannot be read, or the helper did not say what it acted
   * on and so it cannot be found again, nothing is claimed either way.
   *
   * A Return that went while the keyboard was on an option of the field's list (`optionAtConfirm`) may have taken
   * that option in place of the text. The receipt keeps the mark beside any sign, and the answer for no sign says it.
   */
  private async submitSeen(intent: SetFieldIntent, outcome: Outcome & { ok: true }, ctx: CheckedRoute): Promise<ScreenRefusal | undefined> {
    const ax = this.registry.ax, detail = outcome.detail, confirmed = detail?.confirmed, title = outcome.titleAtConfirm
    if (!ax || !detail || typeof confirmed !== 'string' || typeof detail.ref !== 'string') return undefined
    const { window, text } = intent
    let ref = detail.ref
    const refused = (error: unknown, code: string): boolean => error instanceof ScreenRefusal && error.code === code
    // What the helper said it acted on, to find the field again by. It leaves a password field unnamed.
    const acted = detail.acted && typeof detail.acted === 'object' ? detail.acted as { role?: unknown; label?: unknown; secure?: unknown } : undefined
    const known = acted && !acted.secure && typeof acted.role === 'string' && acted.role !== '' && typeof acted.label === 'string' ? { role: acted.role, label: acted.label } : undefined
    // Whether the app named the field itself as its keyboard focus when the Return went, as the helper said it.
    const named = detail.focusedAtConfirm === true
    // What one look found: a sign, or what the field holds. `later`: this look could not tell and the next one may.
    // Nothing: no look can tell.
    type Seen = { sign: string } | { holds: boolean; keyboard: boolean } | 'later' | undefined
    const closed = async (): Promise<Seen> => (await ctx.windowGone?.().catch(() => false)) === true ? { sign: 'window_closed' } : 'later'
    const read = async (): Promise<Record<string, unknown> | undefined> => {
      const reply = await ax.tree({ window, ref, fresh: true, maxDepth: 1, maxBytes: 4096 })
      const element = reply.raw.element
      return reply.raw.cached || reply.raw.timed_out || reply.window !== window || !element || typeof element !== 'object' || element.ref !== ref ? undefined : element
    }
    const look = async (): Promise<Seen> => {
      if (title !== undefined) {
        try {
          const reply = await this.registry.helper!.request('window_info', { window })
          const now = reply.window && typeof reply.window === 'object' ? reply.window.title : undefined
          if (typeof now === 'string' && now !== title) return { sign: 'title_changed' }
        } catch (error) {
          if (refused(error, 'no_window')) return closed()
          // Any other refusal says nothing about the submit: the field decides.
        }
      }
      let element: Record<string, unknown> | undefined
      try {
        try { element = await read() } catch (error) {
          if (!refused(error, 'stale_ref') || !known) throw error
          const now = await ax.again(window, known.role, known.label)
          if (!now) return undefined
          if ('gone' in now) return { sign: 'field_gone' }
          ref = now.ref
          element = await read()
        }
      } catch (error) {
        if (refused(error, 'no_window')) return closed()
        // Found again, and the new ref is refused in turn: the window is still changing.
        return known && refused(error, 'stale_ref') ? 'later' : undefined
      }
      if (!element) return undefined
      if (confirmed === 'return' && named && element.focused === false && ctx.ownerActive?.() !== true) return { sign: 'focus_left' }
      const holds = fieldHolds(element, text)
      if (holds === undefined) return undefined
      if (!holds && element.value === '') return { sign: 'value_changed' }
      return { holds, keyboard: element.focused !== false }
    }
    let last: Seen = 'later'
    for (const rest of [0, 150, 300, 450]) {
      await this.sleep(rest)
      last = await look()
      if (last === undefined) return undefined
      if (last !== 'later' && 'sign' in last) { Object.assign(detail, { submitted: true, sign: last.sign, effect: 'changed' }); return undefined }
    }
    // What the window and the field hold now is not known when the last look could not read them.
    if (last === 'later' || 'sign' in last) return undefined
    const keyed = confirmed === 'return'
    const option = keyed && detail.optionAtConfirm === true
    // Why a field the app does not name now is no sign: the owner may have moved the keyboard, or the app did not
    // name the field itself when the Return went, as far as the helper said.
    const away = !keyed || last.keyboard || option ? ''
      : named ? ' The keyboard left the field while the owner was using the window, so that is no sign.'
      : ' The app does not name the field as its keyboard focus now, and the helper did not say that it did when the Return went, so that is no sign.'
    return IntentRouter.unseen(detail, new ScreenRefusal('inconclusive', `Submit not seen: it was sent (${keyed ? 'Return' : 'the confirm action'}) and nothing shows that the app took it. `
      + `The field ${last.holds ? 'still holds the text' : 'holds other text than was sent'}${keyed && last.keyboard ? ' and the keyboard' : ''}, and its window is open${title !== undefined ? ' under the same title' : ''}.`
      + `${last.holds ? '' : ' An app can change what a field holds by itself, so that is no sign.'}${away}`
      + `${option ? ' The keyboard was on an option of the field\'s list when the Return went, so the Return may have taken that option in place of the text.' : ''}`
      + ' It may have worked: read the window before sending it again, or give the step an expect that tells.',
      { retryable: false, detail: { reason: 'submit_not_seen', confirmed, ...(option ? { optionAtConfirm: true } : {}) } }))
  }

  /**
   * What a submit that was sent and showed no sign answers. This one statement decides it: the refusal is the
   * answer, and the intent fails as `inconclusive`. The other answer is the receipt alone with the effect left
   * `unknown`, marked `submitted: false`: `(detail.submitted = false, undefined)`.
   */
  private static unseen(detail: Record<string, unknown>, refusal: ScreenRefusal): ScreenRefusal | undefined { return refusal }

  /** An act's reply as an outcome: input another window took did not reach its target. */
  private acted(result: ActResult, extra: Record<string, unknown> = {}): Outcome {
    if (result.blockedBy) return fail('blocked', `a window in front took the input${result.blockedBy.title ? `: ${result.blockedBy.title}` : ''}`, { terminal: true, detail: { blockedBy: result.blockedBy, ...(result.clipboardChanged ? { clipboardChanged: true } : {}) } })
    const missed = unchangedHeader(result)
    if (missed) return { ok: false, ...missed.toJSON(), terminal: true }
    const outcome = ok({
      methodUsed: result.methodUsed,
      ...pasteboardOf(result),
      ...(result.acted ? { acted: result.acted } : {}),
      ...(result.tried ? { tried: result.tried } : {}),
      ...(result.stillClosed ? { stillClosed: true } : {}),
      ...(result.tookFocus !== undefined ? { tookFocus: result.tookFocus } : {}),
      ...(result.targetAlreadyFront ? { targetAlreadyFront: true } : {}),
      ...(result.tookFocus && result.methodUsed !== 'foreground' && result.focusRestored !== undefined ? { focusRestored: result.focusRestored } : {}),
      ...(result.focusClick ? { focusClick: true } : {}),
      ...(result.focusConfirmed === false ? { focusConfirmed: false } : {}),
      ...(result.caretAtEnd !== undefined ? { caretAtEnd: result.caretAtEnd } : {}),
      ...(result.effect ? { effect: result.effect } : {}),
      ...(result.basis ? { basis: result.basis } : {}),
      // How the helper sent a submit: the field's own confirm action (`ax_confirm`), or Return (`return`).
      ...(typeof result.raw.confirmed === 'string' ? { confirmed: result.raw.confirmed } : {}),
      // What the app named as its keyboard focus when that Return went: the field itself, or an option of its list.
      ...(result.focusedAtConfirm === true ? { focusedAtConfirm: true } : {}),
      ...(result.optionAtConfirm === true ? { optionAtConfirm: true } : {}),
      ...(result.confirmOption ? { confirmOption: result.confirmOption } : {}),
      ...(result.openDialog ? { openDialog: result.openDialog } : {}),
      ...(result.chromeOpened ? { chromeOpened: result.chromeOpened } : {}),
      ...(result.chromeClosed ? { chromeClosed: result.chromeClosed } : {}),
      ...(result.contextMenu !== undefined ? { contextMenu: result.contextMenu } : {}),
      ...(result.keyboard ? { keyboard: result.keyboard } : {}),
      ...(result.focusUnread ? { focusUnread: true } : {}),
      ...extra,
    })
    // The title a submit's confirm went out under goes beside the receipt, for the look that follows (submitSeen).
    return outcome.ok && result.titleAtConfirm !== undefined ? { ...outcome, titleAtConfirm: result.titleAtConfirm } : outcome
  }

  /**
   * The one element a target stands for in the accessibility tree. A ref is taken as given. An exact name is the
   * whole label of one element in a fresh read, as on a named act. Words or a role are an element when the best
   * match has no other like it (AxBackend.only), looking among the roles in `prefer` first. Nothing back means
   * that nothing matched, which the next route may still find its own way. A name that fits several elements, or
   * an exact name that is not one element, ends the intent with their lines (Unresolved). Words that a read of a
   * browser's window without its page lists none or one of are not one element either. That does not end the
   * intent: it keeps the routes that read the tree from acting on the name (Unresolved, `pageless`).
   *
   * A named target is looked for once past the visible part of the window unless what is in view settles it: an
   * element with the exact name, or for words a control of that very name (AxBackend.named, AxBackend.only). The
   * rule there is the same: one element is the target, several alike are the candidates. One found there is
   * brought into view before the act where it can scroll itself there. One that was asked to and is still outside
   * the window is not acted on by its name: no scroll reaches it, so a person cannot see it (a page parks a skip
   * link or a trap field at `left: -9999px`). The intent ends with its line, and its ref is the way on. Under a
   * target policy nothing is scrolled: every helper act is approved on its own there, so none is slipped in ahead
   * of the one asked for, and the act goes to the element where it is.
   *
   * What was looked up ahead of the routes (settle) is taken by the first route that is asked for, when it starts
   * within SETTLED_MS of the read, so the tree is read once for a name. A route after that one reads again. Only
   * the reading is done ahead: an element found out of view is brought into view here, inside the route, after
   * whoever gates the route has let it act.
   */
  private async axRef(window: number, t: TargetSpec, ctx: CheckedRoute, options: Lookup = {}): Promise<AxHit | undefined> {
    if (t.ref) return { ref: t.ref }
    const ax = this.registry.ax
    if (!ax || !(t.exactName || words(t) || t.role)) return undefined
    const ahead = this.settled.get(ctx)?.get(lookupKey(window, t, options))
    const found = ahead && this.now() - ahead.at <= SETTLED_MS ? ahead.found : await this.lookUp(window, t, options, ctx)
    if (!found) return undefined
    if (!found.offscreen) return { ref: found.ref, ...(found.decision ? { decision: found.decision } : {}) }
    const shown = ctx.guarded ? undefined : await revealAndTrack(went => ax.reveal(window, found.ref, ctx.lease, undefined, went), ctx.scrolled)
    // Asked to come into view and still outside it: no scroll reaches it, so the name is not enough to act on it.
    if (shown === 'away') {
      const refused = awayFromView(found, { name: t.exactName ?? words(t), role: t.role })
      throw new Unresolved(refused.message, refused.detail, false)
    }
    return { ref: found.ref, ...(found.decision ? { decision: found.decision } : {}), found: { offscreen: true, scrolledIntoView: shown === 'shown', ...(shown === 'maybe' ? { mayHaveScrolled: true as const } : {}) } }
  }

  /** The reading half of axRef: the one element a named target stands for, and whether it is out of view. Nothing is sent. */
  private async lookUp(window: number, t: TargetSpec, options: Lookup, ctx: RouteContext): Promise<Looked | undefined> {
    const ax = this.registry.ax!
    const scope = t.within !== undefined ? { within: t.within } : {}
    const look = (where: { in?: 'web' }) => t.exactName
      ? ax.named(window, t.exactName, t.role, { offscreen: true, ...where, ...scope })
      : ax.only(window, { ...(t.role ? { role: t.role } : {}), ...(words(t) ? { name: words(t)! } : {}) }, { menubar: options.menubar, prefer: options.prefer, fresh: options.dropdown || t.within !== undefined, offscreen: true, ...where, ...scope })
    let found: Awaited<ReturnType<typeof look>>
    try {
      found = await look(options.in ? { in: options.in } : {})
    } catch (thrown) {
      // A helper from before a read of the page alone refuses one. The window is then all there is to go by, as it was.
      if (!options.in || !(thrown instanceof ScreenRefusal) || thrown.detail?.reason !== 'in_unsupported') throw thrown
      found = await look({})
    }
    // No element has the words, and a title bar button only holds them (AxBackend.only): none for the tree, as for
    // any name it does not hold, and the routes go on. The button's line is kept with those words, for the refusal
    // that says they were not found.
    if (found && !('ref' in found) && !t.exactName && found.detail.reason === 'target_not_found') {
      if (found.detail.candidates) {
        // A button holds the words, so there are words, and describeTarget says them as every route does.
        const kept = this.holders.get(ctx) ?? new Map<string, string[]>()
        this.holders.set(ctx, kept.set(heldUnder(window, missing(describeTarget(t)!)), found.detail.candidates))
      }
      return undefined
    }
    // Ambiguous AX candidates: when a decision backend is configured, disambiguate with an annotated screenshot before giving up.
    let decision: DecisionPick | undefined
    if (found && !('ref' in found) && !t.exactName && found.detail.reason === 'target_ambiguous' && ctx.decideTarget && Array.isArray(found.detail.candidates)) {
      const candidates = found.detail.candidates
        .map(line => { const m = /^\s*(e\d+)\b/.exec(String(line)); return m ? { ref: m[1]!, line: String(line).trim() } : undefined })
        .filter((c): c is { ref: string; line: string } => c !== undefined)
      // The candidates are inside the container a `within` names already. The picture is cut to it as well, and
      // where the container is not one that can be held to, nobody is asked to pick: the refusal stands.
      let crop: Frame | undefined, held = true
      if (t.within !== undefined) { try { crop = (await this.scopeOf(window, t.within, ctx)).frame } catch { held = false } }
      if (candidates.length >= 2 && held) {
        try {
          const pick = await ctx.decideTarget({
            window,
            description: describeTarget(t) ?? 'the target',
            candidates,
            ...(options.decisionThreshold !== undefined ? { threshold: options.decisionThreshold } : {}),
            annotate: true,
            allowOcr: false,
            ...(crop ? { crop } : {}),
          })
          if (pick?.ref) {
            const matched = candidates.find(c => c.ref === pick.ref)
            if (matched) {
              const offscreen = /\boffscreen\b/.test(matched.line)
              found = { ref: matched.ref, line: matched.line, ...(offscreen ? { offscreen: true as const } : {}) }
              decision = pick
            }
          }
        } catch { /* fall through to original target_ambiguous refusal */ }
      }
    }
    // Words that a read without its page lists none or one of: no route that reads the tree goes by it, and the others do.
    if (found && !('ref' in found)) throw new Unresolved(found.message, found.detail, found.retryable, !t.exactName && found.detail.noPage !== undefined)
    if (!found) return undefined
    if (options.dropdown) {
      // Validate the role before even scrolling. A ref given directly is checked by the helper.
      const chosen = choiceTarget(parseAxText(found.line ?? ''), { role: t.role, name: t.exactName ?? words(t) })
      if (!chosen) return undefined
      if (!('ref' in chosen)) throw new Unresolved(chosen.message, chosen.detail)
    }
    return { ref: found.ref, ...(found.line ? { line: found.line } : {}), ...(found.offscreen ? { offscreen: true as const } : {}), ...(decision ? { decision } : {}) }
  }

  /**
   * Looks the names of an intent up before the first route that aims at them is asked for, and so before anything
   * is asked for it: the foreground, a person's leave to act, a page, a pointer model. A name that is not one
   * element ends the intent here, with the lines of what it could be. A double click and a drag go first to a page
   * or a pointer model, which make their own match of the words and never refuse one, and a route in the foreground
   * takes the foreground before it reads.
   *
   * Words that a read of a browser's window without its page lists none or one of come back as `pageless`, and the
   * intent goes on: the routes that read the tree are passed over, and a page attached over DevTools and a pointer
   * model are asked (IntentRouter.routed). Every name is still looked up, so that one of them which is several
   * elements ends the intent as it does in any window.
   *
   * Only a name that is the whole aim is looked up: beside a point or a selector, the routes decide what it is for.
   * Nothing is looked up where there is no tree (a page of its own), where the caller may not read it ahead of
   * `step`, or where a gate has no `observe` to ask first. A read that fails says nothing about the name: the
   * routes go on, and say what they find. Nothing is sent here: what is found out of view is brought into view by
   * the route that takes it.
   *
   * An intent pinned to the page (`strategy: "cdp"`) can only reach what is in the page, so its names are looked
   * up there alone (`in: "web"`): twins among the browser's own controls are not what the caller can mean, and
   * two of a name in the page still are. A helper from before a read of the page alone is asked for the window, as
   * before (lookUp).
   */
  private async settle(intent: Intent, step: RouteStep, ctx: RouteContext): Promise<{ error: RouteError; pageless: boolean } | undefined> {
    this.settled.delete(ctx)
    if (!this.registry.ax || !this.helperWindow(intent.window) || (ctx.gate && !ctx.observe)) return undefined
    const all: [TargetInput | undefined, Lookup][] = intent.verb === 'click' ? [[intent.target, {}]]
      : intent.verb === 'drag' ? [[intent.from, {}], [intent.to, {}]]
      : intent.verb === 'set_field' ? [[intent.target, { prefer: FIELD_ROLES }]]
      : intent.verb === 'choose' ? [[intent.target, { prefer: [...AX_CHOICE_ROLES], dropdown: true }]]
      : intent.verb === 'scroll_until' ? [[intent.container, {}]] : []
    const page: Lookup = {
      ...(intent.strategy === 'cdp' ? { in: 'web' as const } : {}),
      ...(intent.decisionThreshold !== undefined ? { decisionThreshold: intent.decisionThreshold } : {}),
    }
    const aims = all.flatMap(([aim, options]) => aim === undefined ? [] : [[spec(aim), { ...options, ...page }] as const])
      .filter(([t]) => !t.ref && !t.point && !t.selector && (t.exactName || words(t) || t.role))
    if (!aims.length) return undefined
    try { await ctx.observe?.(step) } catch { return undefined }
    const names = new Map<string, { found: Looked | undefined; at: number }>()
    // The first name that a read without its page left open.
    let open: Unresolved | undefined
    try {
      for (const [t, options] of aims) {
        try {
          names.set(lookupKey(intent.window, t, options), { found: await this.lookUp(intent.window, t, options, ctx), at: this.now() })
        } catch (thrown) {
          if (!(thrown instanceof Unresolved) || !thrown.outcome.pageless) throw thrown
          open ??= thrown
        }
      }
    } catch (thrown) {
      return thrown instanceof Unresolved ? { error: errorOf(thrown.outcome), pageless: false } : undefined
    }
    // No route takes an element from such a read, so nothing is kept of it.
    if (open) return { error: errorOf(open.outcome), pageless: true }
    this.settled.set(ctx, names)
    return undefined
  }

  /** What a helper event can aim at: a point as given, a ref, or a ref found by name. */
  private async helperTarget(window: number, t: TargetSpec, ctx: CheckedRoute, options: Lookup = {}): Promise<{ target: ActTarget; found?: AxHit['found'] } | undefined> {
    if (t.point) return { target: { point: t.point } }
    const hit = await this.axRef(window, t, ctx, options)
    return hit ? { target: { ref: hit.ref }, ...(hit.found ? { found: hit.found } : {}) } : undefined
  }

  /**
   * What the page is asked to find, one query for each target. A point is the window's, as on every route, and the
   * page takes its own, so it is placed in the page first (CapabilityRegistry.pageFrame, read once for them all). One
   * that cannot be placed, or is over the toolbar and not the page, is `bad_point`: nothing is sent, and the intent
   * goes on to window events. A target that has words as well keeps those and loses only the point to fall back on.
   */
  private async cdpQueries(window: number, ctx: RouteContext, ...targets: TargetSpec[]): Promise<CdpQuery[]> {
    let frame: Promise<PageFrame | undefined> | undefined
    const queries: CdpQuery[] = []
    for (const t of targets) {
      const query: CdpQuery = { ...(t.selector ? { selector: t.selector } : {}), ...(t.name ? { name: t.name } : {}), ...(t.text ? { text: t.text } : {}), ...(t.role ? { role: t.role } : {}) }
      if (t.point) {
        try { query.point = pagePoint(await (frame ??= ctx.pageFrame?.() ?? this.registry.pageFrame(window)), t.point, window) } catch (error) {
          if (!(error instanceof ScreenRefusal) || !(t.selector || words(t))) throw error
        }
      }
      queries.push(query)
    }
    return queries
  }

  /**
   * The element a route asks a page for (CdpBackend.locate), with the window's pictures kept true to it. The page
   * scrolls an element whose middle is out of view into view to find it, which moves the page under every picture
   * of the window whatever the route then does, so the pictures are marked as after a scroll. A search that failed
   * may have scrolled first (its reply was lost, a dialog took it, or the page threw part-way) and marks them too.
   * One that a dialog kept from being written reached no page. `field`: the search is for a field that text is to
   * go into, and an element that is not one for text is not scrolled to (CdpLocated.notField).
   */
  private async pageFind(cdp: CdpBackend, ctx: RouteContext, query: CdpQuery, look = false, field = false): Promise<CdpLocated | undefined> {
    let at: CdpLocated | undefined
    try { at = await cdp.locate(query, { ...(look ? { look: true } : {}), ...(field ? { field: true } : {}) }) } catch (error) {
      if (!(error instanceof ScreenRefusal) || error.code !== 'dialog_open' || replyTaken(error)) ctx.scrolled?.()
      throw error
    }
    if (at?.scrolled) ctx.scrolled?.()
    return at
  }

  /**
   * Where a click over DevTools goes, looked at before anything is pressed: the element the page finds for `query`
   * with what the page has at its middle, or a bare point with what is under it (CdpBackend.locate with the look).
   * Every click a route sends to a page comes through here: an intent's click, and the click that takes the keyboard
   * to a field for set_field.
   *
   * An element that the page scrolled into view to find it says so in the answer, in the words of a route by the
   * tree: `offscreen`, and `scrolledIntoView` for whether its middle is in view now (pageFind marks the pictures).
   *
   * `refused` is the outcome of a click that is not sent (clickRefusal): something else is at the middle, or a
   * password field that is not the element named, or nothing, because the middle stayed outside the part of the
   * page that shows. Nothing was sent, and no other route reaches the element past that, so it ends the intent.
   * `known` is what a click that goes says of where it went, and `name` the element in the words of a refusal.
   * Undefined when the page has no such element.
   *
   * `field`: the click is to take the keyboard to a field for text, and `field` is the target in the words of a
   * refusal. An element that is not one for text is not pressed (LOCATE with `field`). Words that are on something
   * else found no field: `not_found`, with what has the words. A selector that names a control of another kind is
   * refused as an element that does not take the act (controlRefusal). Either ends the intent with nothing sent: no
   * other route is to press for a field what the page says is none.
   */
  private async pageAim(cdp: CdpBackend, ctx: RouteContext, query: CdpQuery, field?: string): Promise<{ point: Point; known: Record<string, unknown>; name?: string; refused?: Extract<Outcome, { ok: false }> } | undefined> {
    const at = await this.pageFind(cdp, ctx, query, true, field !== undefined)
    if (!at) return undefined
    const point = { x: at.x, y: at.y }
    if (at.notField) {
      const named = query.selector ? controlRefusal(at.notField) : undefined
      return { point, known: {}, refused: named
        ? { ok: false, code: named.code, message: named.message, terminal: true, retryable: false, unsent: true, detail: { ...named.detail } }
        : { ok: false, code: 'not_found', message: `${field} was not found: ${noFieldWords(at.notField)}`, terminal: true, retryable: false, unsent: true, detail: { reason: 'target_not_found' } } }
    }
    const brought = at.scrolled ? { offscreen: true, scrolledIntoView: at.under?.away !== true } : {}
    const elsewhere = clickRefusal(at.under)
    if (elsewhere) return { point, known: brought, refused: { ok: false, code: 'bad_point', message: elsewhere.message, terminal: true, retryable: false, unsent: true, detail: { point, ...elsewhere.detail, ...brought } } }
    // A frame of another origin shows a page nothing of its inside: the click goes, and says what was not looked at.
    return { point, known: { ...(at.under?.unread === 'frame' ? { unlooked: 'cross_origin_frame' } : {}), ...brought }, ...(typeof at.under?.name === 'string' ? { name: at.under.name } : {}) }
  }

  private decisionSkip(): Promise<{ reason: string; code: RouteErrorCode } | undefined> {
    const dec = this.registry.decision
    const state = !dec?.configured
      ? Promise.resolve({ available: false, reason: 'no decision model endpoint is configured' })
      : dec.health().then(h => ({ available: h.available, reason: `the decision model is not reachable (${h.reason ?? 'unknown'})` }))
    return state.then(s => s.available ? undefined : { reason: s.reason, code: 'decision_unavailable' as const })
  }

  /** The lines of a read that the decision model is offered as candidates, the roles in `prefer` first. */
  private candidateLines(nodes: readonly AxNode[], prefer?: readonly string[]): { ref: string; line: string }[] {
    const keep = nodes.filter(n => {
      if (n.ref === 'e1' || n.role === 'AXWindow' || n.role === 'AXApplication') return false
      if (prefer?.length && prefer.includes(n.role.replace(/^AX/, '').toLowerCase())) return true
      return Boolean(n.label || n.value || n.role !== 'AXGroup')
    })
    const ordered = prefer?.length
      ? [...keep.filter(n => prefer.includes(n.role.replace(/^AX/, '').toLowerCase())), ...keep.filter(n => !prefer.includes(n.role.replace(/^AX/, '').toLowerCase()))]
      : keep
    return ordered.slice(0, 253).map(n => ({ ref: n.ref, line: axLine(n) }))
  }

  private async decisionCandidates(window: number, prefer?: readonly string[]): Promise<{ ref: string; line: string }[]> {
    const reply = await this.registry.ax!.tree({ window, fresh: true, maxBytes: 24 * 1024 })
    return this.candidateLines(parseAxText(reply.text), prefer)
  }

  /** Whether the helper reads text off a window's pixels (`capabilities.read_text`). */
  private readsText(): boolean { return this.registry.helper?.port.state().hello?.capabilities?.read_text === true }

  /**
   * Text read off the window's pixels on this Mac, each box in window points. The host's reader where it gives one,
   * so its policy decides and its audit trail counts the read; the helper otherwise. Nothing back: the host's policy
   * does not let the pixels be read without asking.
   */
  private async readOcr(window: number, ctx: RouteContext, crop?: Frame): Promise<TextRow[] | undefined> {
    if (ctx.readText) return (await ctx.readText({ window, ...(crop ? { crop } : {}) }))?.lines
    const helper = this.registry.helper
    return helper ? (await helper.readText({ window, ...(crop ? { rect: crop } : {}) })).lines : undefined
  }

  /** Where an element is in its window, in window points, as a read of its ref says it, or its line where that has none. */
  private async refFrame(window: number, ref: string, line?: AxNode): Promise<Frame | undefined> {
    const reply = await this.registry.ax!.tree({ window, ref, fresh: true, maxDepth: 1, maxBytes: 4096 })
    const element = reply.raw.element
    const local = element && typeof element === 'object' ? (element as { localFrame?: unknown }).localFrame : undefined
    if (local && typeof local === 'object') {
      const { x, y, width, height } = local as Record<string, unknown>
      if ([x, y, width, height].every(n => typeof n === 'number' && Number.isFinite(n))) return { x: x as number, y: y as number, width: width as number, height: height as number }
    }
    const own = line ?? parseAxText(reply.text).find(n => n.ref === ref)
    return own ? axBounds(own) : undefined
  }

  /**
   * The one container a `within` names, with its bounds in window points cut to the window, and the elements in it.
   * A ref is taken as given. Words or a role are matched in a whole, fresh read of the window by the rule the tree's
   * own scoped lookup has, with its guard against a card next door (scopeAxContainers). The scope is never dropped:
   * a read cut short, no container, several, or one with no bounds or none inside the window ends the intent here,
   * with nothing sent (Unresolved), so no route acts outside the card, the row or the dialog that was named.
   */
  private async scopeOf(window: number, within: TargetScope, ctx: RouteContext): Promise<{ ref: string; frame: Frame; nodes: AxNode[] }> {
    const ax = this.registry.ax
    const scope = normaliseAxScope(within)
    const named = scope?.ref ?? JSON.stringify(scope?.text ?? scope?.role ?? '')
    if (!ax || !scope) throw new Unresolved(`within ${named} needs the accessibility tree to find its container, and there is none`, { reason: 'scope_unknown' }, false)
    let container: AxNode | undefined, nodes: AxNode[]
    if (scope.ref) {
      const all = parseAxText((await ax.tree({ window, ref: scope.ref, fresh: true, maxBytes: SCOPE_BYTES })).text)
      container = all.find(n => n.ref === scope.ref)
      nodes = all.filter(n => n.ref !== scope.ref)
    } else {
      const reply = await ax.tree({ window, fresh: true, maxBytes: SCOPE_BYTES })
      if (reply.truncated || reply.raw.timed_out === true) {
        throw new Unresolved(`The container within ${named} names could not be shown to be the only one: the read of the window was cut short. Name the container by its ref.`, { reason: 'scope_unknown' }, false)
      }
      const found = scopeAxContainers(parseAxText(reply.text), scope)
      if (!found.length) throw new Unresolved(`No container matches within ${named}. Read the window and name the container by its ref.`, { reason: 'scope_not_found' }, false)
      if (found.length > 1) {
        throw new Unresolved(`${found.length} containers match within ${named}, and nothing is aimed at outside one: name the container by its ref (error.detail.candidates).`,
          { reason: 'scope_ambiguous', matches: found.length, candidates: found.slice(0, AX_CANDIDATES).map(f => axLine(f.node)) }, false)
      }
      container = found[0]!.node
      nodes = found[0]!.descendants
    }
    const ref = container?.ref ?? scope.ref!
    const bounds = await this.refFrame(window, ref, container)
    const size = ctx.frame ?? (await this.registry.helper?.windows().catch(() => []))?.find(w => w.window === window)?.frame
    const frame = bounds && (size ? overlap(bounds, { x: 0, y: 0, width: size.width, height: size.height }) : bounds.width >= 1 && bounds.height >= 1 ? bounds : undefined)
    if (!frame) {
      throw new Unresolved(bounds ? `The container within ${named} names (${ref}) is outside the visible part of the window or has no size, so nothing in it can be seen to aim at. Scroll it into view first.`
        : `The bounds of the container within ${named} names (${ref}) could not be read, so it cannot be held to.`, { reason: bounds ? 'scope_offscreen' : 'scope_unknown', ref, ...(bounds ? { frame: bounds } : {}) }, false)
    }
    return { ref, frame, nodes }
  }

  /**
   * The region of interest a pointer model is given for a click: the caller's own, the container a `within` names,
   * or the part the two share. A region outside the container is refused: the model would aim outside the card.
   */
  private async vlaRoi(intent: Intent, t: TargetSpec, ctx: RouteContext): Promise<Frame | undefined> {
    if (t.within === undefined) return intent.roi
    const { ref, frame } = await this.scopeOf(intent.window, t.within, ctx)
    if (!intent.roi) return frame
    const both = overlap(intent.roi, frame)
    if (!both) throw new Unresolved(`roi does not overlap the container within names (${ref}): a pointer model held to it would aim outside the container.`, { reason: 'roi_outside_scope', ref, frame }, false)
    return both
  }

  /**
   * System One as a resolver: the one element, or OCR box, that the decision model picks for a target, which the
   * route then acts on the way the tree's route or a window event would. Candidates are the window's elements, or
   * with `within` only those in its container, whose bounds crop the picture and any text read for the decision.
   * OCR boxes the words were already found in (`ocrCandidates`) are offered beside them. A target the model does
   * not pick with enough confidence is not acted on: nothing is sent.
   */
  private async resolveByDecision(
    window: number,
    t: TargetSpec,
    intent: Intent,
    ctx: RouteContext,
    options: { prefer?: readonly string[]; allowOcr: boolean; ocrCandidates?: readonly OcrCandidate[] },
  ): Promise<{ ok: true; pick: DecisionPick & { ref: string } } | { ok: false; outcome: Extract<Outcome, { ok: false }> }> {
    const description = intent.hint ?? describeTarget(t) ?? 'the target'
    if (!ctx.decideTarget) {
      return { ok: false, outcome: { ok: false, code: 'decision_unavailable', message: 'no decision target resolver is wired on this session', unsent: true } }
    }
    let candidates: { ref: string; line: string }[]
    let crop: Frame | undefined
    try {
      if (t.within !== undefined) {
        const scoped = await this.scopeOf(window, t.within, ctx)
        crop = scoped.frame
        candidates = this.candidateLines(scoped.nodes, options.prefer)
      } else candidates = await this.decisionCandidates(window, options.prefer)
    } catch (thrown) {
      if (thrown instanceof Unresolved) throw thrown
      const out = this.fromThrown(thrown)
      return { ok: false, outcome: { ...(out as Extract<Outcome, { ok: false }>), unsent: true } }
    }
    const ocr = options.allowOcr ? options.ocrCandidates ?? [] : []
    if (!candidates.length && !ocr.length && !options.allowOcr) return { ok: false, outcome: noTarget(description) as Extract<Outcome, { ok: false }> }
    let pick: DecisionPick | undefined
    try {
      pick = await ctx.decideTarget({
        window, description, candidates, ...(intent.decisionThreshold !== undefined ? { threshold: intent.decisionThreshold } : {}), annotate: true, allowOcr: options.allowOcr,
        ...(crop ? { crop } : {}), ...(ocr.length ? { ocrCandidates: ocr } : {}),
      })
    } catch (thrown) {
      const out = this.fromThrown(thrown)
      return { ok: false, outcome: { ...(out as Extract<Outcome, { ok: false }>), unsent: true } }
    }
    if (!pick && !candidates.length && !ocr.length) return { ok: false, outcome: noTarget(description) as Extract<Outcome, { ok: false }> }
    if (!pick?.ref) {
      const reason = pick?.choice === 'need_scroll' ? 'need_scroll' : 'decision_no_match'
      return {
        ok: false,
        outcome: {
          ok: false,
          code: 'not_found',
          message: `decision model could not match ${description} (${pick?.choice ?? 'stale'})`,
          detail: { reason, ...(pick ? { decision: pick } : {}), ...(crop ? { crop } : {}) },
          unsent: true,
        },
      }
    }
    return { ok: true, pick: pick as DecisionPick & { ref: string } }
  }

  private vlaSkip(): Promise<{ reason: string; code: RouteErrorCode } | undefined> {
    const vla = this.registry.vla
    const state = !vla?.configured
      ? Promise.resolve({ available: false, reason: 'no pointer model endpoint is configured' })
      : vla.health().then(h => ({ available: h.available, reason: `the pointer model is not reachable (${h.reason ?? 'unknown'})` }))
    return state.then(s => s.available ? undefined : { reason: s.reason, code: 'vla_unavailable' as const })
  }

  private async vlaRun(surface: VlaSurface, instructions: string[], intent: Intent, endRule: 'release' | 'status' = 'release'): Promise<{ results: VlaRunResult[]; done: boolean }> {
    try {
      const results = await this.registry.vla!.runSequence(surface, instructions, {
        endRule, timeoutMs: intent.timeoutMs ?? this.options.vlaTimeoutMs ?? 8_000, trace: intent.trace, noProgress: intent.noProgress,
      })
      return { results, done: results.length === instructions.length && results.every(r => r.ok) }
    } finally {
      // A close error must never replace a partial delivery receipt and allow replay.
      try { await surface.close?.() } catch { /* best effort, as in DesktopSession.vla */ }
    }
  }

  private vlaOutcome(run: { results: VlaRunResult[]; done: boolean }): Outcome {
    const last = run.results.at(-1)
    // What the surface said the model's last act did, where it can tell (a helper window).
    const detail = { vla: run.results, ...(last?.effect ? { effect: last.effect } : {}), ...vlaFocus(run.results), ...(last?.reason ? { reason: last.reason } : {}) }
    const partial = run.results.find(r => r.partialDelivery)
    if (partial) {
      const { partialDelivery, dragStart, dragEnd, displacement } = partial
      return fail(partial.outcome === 'timeout' ? 'timeout' : 'failed', `Drag interrupted (${partial.outcome}). Inspect the window before sending more input.`,
        { detail: { ...detail, partialDelivery, dragStart, dragEnd, displacement } })
    }
    // Delivered, and the app took no notice (some ignore background events): the next route gets its turn.
    if (run.done && last?.effect === 'no_effect') return fail('no_effect', `the pointer model finished "${last.instruction}" and it changed nothing`, { detail })
    return run.done
      ? ok(detail)
      : fail(last?.outcome === 'timeout' ? 'timeout' : 'failed', `the pointer model did not finish "${last?.instruction ?? ''}" (${last?.outcome ?? 'no result'})`, { detail })
  }

  /** A live pointer is keyed by the foreground lease, never the window's. */
  private surfaceFor(intent: Intent, mode: 'cdp' | 'event' | 'foreground', ctx: RouteContext, roi = intent.roi): Promise<VlaSurface> {
    const { window } = intent
    if (mode === 'cdp') {
      if (roi) throw new ScreenRefusal('bad_request', CDP_ROI_ERROR)
      return CdpVlaSurface.open(this.registry.cdpFor(window)!)
    }
    return HelperVlaSurface.open(this.registry.helper!, { window, roi, method: mode, lease: ctx.lease, foregroundLease: ctx.foregroundLease })
  }

  private routes(intent: Intent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const routes = this.verbRoutes(intent, ctx)
    // A name that is not one element is the answer of the route that found it out, and of the intent.
    for (const route of Object.values(routes)) {
      const run = route.run
      route.run = async () => {
        try { return await run() } catch (thrown) {
          if (thrown instanceof Unresolved) return thrown.outcome
          throw thrown
        }
      }
    }
    return routes
  }

  private verbRoutes(intent: Intent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    switch (intent.verb) {
      case 'click': return this.clickRoutes(intent, ctx)
      case 'drag': return this.dragRoutes(intent, ctx)
      case 'set_field': return this.setFieldRoutes(intent, ctx)
      case 'choose': return this.chooseRoutes(intent, ctx)
      case 'menu': return this.menuRoutes(intent, ctx)
      default: return this.scrollRoutes(intent, ctx)
    }
  }

  /**
   * The window in front right now, when it is not `window` itself: what to put back afterwards. Another app's window
   * gets its app's place back. Another window of the target's own app, in front, is the document the person is in:
   * a menu command needs the target as the key window, and left there it would have swapped the two for good.
   */
  private async frontWindow(window: number): Promise<number | undefined> {
    try {
      const front = (await this.registry.helper!.windows()).find(w => w.front)
      return front && front.window !== window ? front.window : undefined
    } catch { return undefined }
  }

  private noHelper(window: number, backend: unknown, name: string): { reason: string } | undefined {
    if (!backend) return { reason: `no ${name} backend is registered` }
    if (!this.helperWindow(window)) return { reason: `window ${window} is a page, not a helper window` }
    return undefined
  }
  private noCdp(window: number): { reason: string } | undefined {
    return this.registry.cdpFor(window) ? undefined : { reason: `no DevTools target is attached to window ${window}` }
  }

  // click: ax -> cdp -> vla (only when healthy) -> window_event -> foreground

  private clickRoutes(intent: ClickIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window } = intent, t = spec(intent.target), r = this.registry
    const clicked = (result: ActResult, extra?: Record<string, unknown>) => {
      const checked = clickEvidence(result, intent.button, ctx.systemChrome)
      return this.acted(checked, { ...extra, ...(checked.incidentalChange ? { incidentalChange: true } : {}) })
    }
    const instruction = intent.hint ?? (describeTarget(t) ? `${intent.button === 'right' ? 'Right-click' : (intent.count ?? 1) > 1 ? 'Double-click' : 'Click'} ${describeTarget(t)}` : undefined)
    // The same intent would start with the same route again, so the message names the next route that can take this
    // target, or the one that was used where there is no other.
    const strategyAfter = (step: RouteStep): string => {
      if (step === 'window_event' || step === 'foreground') return 'foreground'
      if (step === 'ocr') return 'ocr'
      return this.helperWindow(window) && (t.point || named(t)) ? 'event' : step
    }
    // A click goes out once per intent unless what comes back says that it did nothing. `known` is what the route
    // knows about its target, such as the ref: it is in the answer either way, so a check after a click that was not
    // confirmed looks where one after a confirmed click does.
    //
    // A click that the helper held back for a dialog of the app ends the intent as well (heldForModalWindow). It says
    // so of the ref of a menu bar command, and no other route does better there: a click by events on the ref is held
    // back the same way, and a click in front is not checked for the dialog, so the app would be brought forward for
    // an item of a closed menu, which has no place in the window to click.
    const sent = async (step: RouteStep, click: Promise<ActResult | void>, known: Record<string, unknown> = {}): Promise<Outcome> => {
      try {
        const result = await click
        return result ? clicked(result, known) : ok(known)
      } catch (thrown) {
        const ended = unconfirmedClick(thrown, step, strategyAfter(step), known) ?? heldForModalWindow(thrown)
        if (ended) return ended
        throw thrown
      }
    }
    const threshold: Lookup = intent.decisionThreshold !== undefined ? { decisionThreshold: intent.decisionThreshold } : {}
    const pointer = { ...(ctx.lease ? { lease: ctx.lease } : {}), ...(intent.button ? { button: intent.button } : {}), ...(intent.count ? { count: intent.count } : {}) }
    // The act the tree's route sends to a ref: a press, or the menu action for a right click. A multiple click has
    // no accessibility form, and goes as a window event on the ref.
    const onRef = (step: RouteStep, ref: string, known: Record<string, unknown>): Promise<Outcome> => sent(step,
      (intent.count ?? 1) > 1 && r.windowEvent ? r.windowEvent.click(window, { ref }, pointer)
        : intent.button === 'right' ? r.ax!.action(window, ref, 'menu', ctx.lease) : r.ax!.press(window, ref, ctx.lease), known)
    // The tree named one element for the target (the accessibility route found it), or the decision model picked
    // one (`decided`). The model resolves targets: it is not asked again for one the tree named, and the routes
    // after it act on the element it picked.
    let resolved = false
    let decided: string | undefined
    // The OCR boxes the words were read in, where there were several: the decision model is offered them.
    let several: OcrCandidate[] | undefined
    const eventRoute = (step: 'window_event' | 'foreground', backend: EventBackend | undefined): Route => ({
      step,
      skip: () => this.noHelper(window, backend, step) ?? (t.point || named(t) || decided ? undefined : { reason: `${step} needs a point, a ref or a name`, code: 'bad_request' }),
      run: async () => {
        const aim = decided ? { target: { ref: decided } } : await this.helperTarget(window, t, ctx, threshold)
        if (!aim) return noTarget(describeTarget(t) ?? 'the target')
        return sent(step, backend!.click(window, aim.target, pointer), 'found' in aim ? aim.found : decided ? { ref: decided } : undefined)
      },
    })
    return {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax')
          ?? (named(t) ? undefined : { reason: 'ax needs a ref, a role or a name', code: 'bad_request' as const })
          ?? ((intent.count ?? 1) > 1 ? { reason: 'a multiple click has no accessibility form', code: 'bad_request' as const } : undefined),
        run: async () => {
          const hit = await this.axRef(window, t, ctx, threshold)
          if (!hit) return noTarget(describeTarget(t) ?? 'the element')
          resolved = true
          const { ref, found, decision } = hit
          return onRef('ax', ref, { ref, ...found, ...(decision ? { decision } : {}) })
        },
      },
      ocr: {
        step: 'ocr',
        // Literal words alone: an exact name is a label in the tree, and a description or a hint is for a model.
        skip: () => this.noHelper(window, r.windowEvent, 'ocr')
          ?? (this.readsText() ? undefined : { reason: 'the helper that is running cannot read text off a window' })
          ?? (t.exactName ? { reason: 'exactName is a whole label in the accessibility tree, and OCR reads what is drawn', code: 'bad_request' as const } : undefined)
          ?? (t.ref || t.point ? { reason: 'ocr aims by words, and the target is a ref or a point', code: 'bad_request' as const } : undefined)
          // The tree named the element: the routes after it act on that one, never on the same words drawn elsewhere.
          ?? (resolved ? { reason: 'the accessibility tree named one element for the target, and ocr would aim at drawn words instead' } : undefined)
          ?? (words(t) ? undefined : { reason: 'ocr needs the words drawn on the target, as a name or text: a description or a hint is for a model', code: 'bad_request' as const }),
        run: async () => {
          const what = describeTarget(t) ?? 'the target'
          const scope = t.within !== undefined ? await this.scopeOf(window, t.within, ctx) : undefined
          let lines: TextRow[] | undefined
          try { lines = await this.readOcr(window, ctx, scope?.frame) } catch (thrown) {
            const out = this.fromThrown(thrown)
            return out.ok ? out : { ...out, unsent: true }
          }
          if (!lines) return { ok: false, code: 'policy_denied', unsent: true, message: 'the window\'s pixels may not be read for text without asking' }
          const found = matchOcrLines(lines, words(t)!, scope?.frame)
          const inside = scope ? { within: scope.ref, crop: scope.frame } : {}
          if (found.kind === 'none') return { ...noTarget(what), detail: { reason: 'target_not_found', ...inside } }
          if (found.kind === 'several') {
            several = found.candidates
            return {
              ok: false, code: 'not_found', unsent: true, retryable: false,
              message: `${what} is drawn in ${found.candidates.length} places${scope ? ` in ${scope.ref}` : ''}, and OCR does not guess: click one by its point (error.detail.candidates), or narrow the target with within`,
              detail: { reason: 'target_ambiguous', matches: found.candidates.length, match: found.match, candidates: found.candidates.slice(0, AX_CANDIDATES).map(c => `${c.line} point=(${c.point.x},${c.point.y})`), ...inside },
            }
          }
          return sent('ocr', r.windowEvent!.click(window, { point: found.point }, pointer), { point: found.point, ocr: { text: found.text, box: found.box, match: found.match, ...inside } })
        },
      },
      decision: {
        step: 'decision',
        skip: async () => await this.decisionSkip()
          ?? this.noHelper(window, r.ax, 'ax')
          ?? ((intent.hint ?? describeTarget(t)) ? undefined : { reason: 'decision needs words, a description, or a hint', code: 'bad_request' as const })
          ?? (resolved ? { reason: 'the accessibility tree named one element for the target, and the decision model only resolves targets' } : undefined),
        run: async () => {
          const picked = await this.resolveByDecision(window, t, intent, ctx, { allowOcr: true, ...(several ? { ocrCandidates: several } : {}) })
          if (!picked.ok) return picked.outcome
          const pick = picked.pick
          const dispatchStart = this.now()
          const isOcr = pick.source === 'ocr' && pick.point !== undefined
          if (isOcr && !r.windowEvent) {
            return { ok: false, code: 'unavailable', message: 'clicking an OCR candidate needs window_event support', unsent: true, detail: { decision: pick } }
          }
          if (!isOcr) decided = pick.ref
          const decision = { ...pick, timings: { ...pick.timings, dispatchMs: 0 } }
          const outcome = isOcr
            ? await sent('decision', r.windowEvent!.click(window, { point: pick.point! }, pointer), { point: pick.point, ocrRef: pick.ref, decision })
            : await onRef('decision', pick.ref, { ref: pick.ref, decision })
          decision.timings.dispatchMs = Math.max(0, this.now() - dispatchStart)
          return outcome
        },
      },
      cdp: {
        step: 'cdp',
        skip: () => this.noCdp(window) ?? (t.selector || words(t) || t.point ? undefined : { reason: 'cdp needs a selector, text or a point', code: 'bad_request' }),
        run: async () => {
          const cdp = r.cdpFor(window)!
          const [query] = await this.cdpQueries(window, ctx, t)
          // The page says what it has at the point before anything is pressed there, as the helper looks under the
          // middle of a ref: a click of any button or count that would land on something else, on a password field
          // or outside what the page shows is not sent, and ends the intent as it does on the helper's routes. No
          // other route reaches the element past what is over it.
          const aim = await this.pageAim(cdp, ctx, query!)
          if (!aim) return noTarget(describeTarget(t) ?? 'the element')
          if (aim.refused) return aim.refused
          // A click that a dialog kept from going out is refused by the page, and one that went out in part says so: neither is a click that was sent.
          return sent('cdp', cdp.click(aim.point.x, aim.point.y, { ...(intent.button ? { button: intent.button } : {}), ...(intent.count ? { count: intent.count } : {}) }).then(() => undefined), { point: aim.point, ...aim.known })
        },
      },
      vla: {
        step: 'vla',
        skip: async () => await this.vlaSkip()
          ?? (instruction ? undefined : { reason: 'a pointer model needs words for the target, or a hint', code: 'bad_request' as const })
          ?? (r.cdpFor(window) || this.helperWindow(window) ? undefined : { reason: `nothing can show window ${window} to a pointer model` })
          ?? (t.within !== undefined && r.cdpFor(window) ? { reason: 'a pointer model on a page takes no region of interest, so it cannot be held to the container within names' } : undefined),
        // A `within` is the model's region of interest: it sees the container alone (vlaRoi).
        run: async () => this.vlaOutcome(await this.vlaRun(await this.surfaceFor(intent, r.cdpFor(window) ? 'cdp' : 'event', ctx, await this.vlaRoi(intent, t, ctx)), [instruction!], intent)),
      },
      window_event: eventRoute('window_event', r.windowEvent),
      foreground: eventRoute('foreground', r.foreground),
    }
  }

  // drag: cdp -> vla+cdp -> vla+foreground -> foreground

  private dragRoutes(intent: DragIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window } = intent, from = spec(intent.from), to = spec(intent.to), r = this.registry
    const a = describeTarget(from), b = describeTarget(to)
    const instruction = intent.hint ?? (a && b ? `Drag ${a} to ${b}` : undefined)
    const needWords = (): { reason: string; code: RouteErrorCode } | undefined => instruction ? undefined : { reason: 'a pointer model needs words for both ends, or a hint', code: 'bad_request' }
    const aim = (t: TargetSpec) => t.selector || words(t) || t.point
    return {
      cdp: {
        step: 'cdp',
        skip: () => this.noCdp(window) ?? (aim(from) && aim(to) ? undefined : { reason: 'cdp needs a selector, text or a point for both ends', code: 'bad_request' }),
        run: async () => {
          const cdp = r.cdpFor(window)!
          const [start, end] = await this.cdpQueries(window, ctx, from, to)
          // An end that the page scrolled into view moved the page under every picture of the window (pageFind).
          const p = await this.pageFind(cdp, ctx, start!), q = await this.pageFind(cdp, ctx, end!)
          if (!p || !q) return noTarget(!p ? a ?? 'the start' : b ?? 'the end')
          await cdp.drag(p, q)
          return ok({ from: { x: p.x, y: p.y }, to: { x: q.x, y: q.y } })
        },
      },
      'vla+cdp': {
        step: 'vla+cdp',
        skip: async () => await this.vlaSkip() ?? this.noCdp(window) ?? needWords(),
        run: async () => this.vlaOutcome(await this.vlaRun(await this.surfaceFor(intent, 'cdp', ctx), [instruction!], intent)),
      },
      'vla+foreground': {
        step: 'vla+foreground',
        skip: async () => await this.vlaSkip() ?? this.noHelper(window, r.foreground, 'foreground') ?? needWords(),
        run: async () => this.vlaOutcome(await this.vlaRun(await this.surfaceFor(intent, 'foreground', ctx), [instruction!], intent)),
      },
      foreground: {
        step: 'foreground',
        skip: () => this.noHelper(window, r.foreground, 'foreground') ?? ((from.point || named(from)) && (to.point || named(to)) ? undefined : { reason: 'foreground needs a point, a ref or a name for both ends', code: 'bad_request' }),
        run: async () => {
          const threshold: Lookup = intent.decisionThreshold !== undefined ? { decisionThreshold: intent.decisionThreshold } : {}
          const p = await this.helperTarget(window, from, ctx, threshold), q = await this.helperTarget(window, to, ctx, threshold)
          if (!p || !q) return noTarget(!p ? a ?? 'the start' : b ?? 'the end')
          return this.acted(await r.foreground!.drag(window, p.target, q.target, ctx.lease ? { lease: ctx.lease } : {}), { ...p.found, ...q.found })
        },
      },
    }
  }

  // set_field: ax set value, else focus and insert text in the page, else type

  private setFieldRoutes(intent: SetFieldIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window, text } = intent, t = spec(intent.target), r = this.registry
    // What the field held once its accessibility write was known to have changed nothing. What a route types lands
    // at the caret, beside what the field holds, so after such a write a field is typed into only when it reads
    // empty, or by a helper that replaces what it holds.
    let ignored: string | undefined
    // `afterWrite`: the accessibility route sent its write. `inField`: the helper said of that write that the field
    // holds the value and only the submit is missing. A route that types at the caret after either does not type
    // into a field that holds the text by then.
    let afterWrite = false, inField = false
    // The helper pastes some text on its own (the repair of the write, an address typed in front). For a caller
    // whose policy does not allow the clipboard every act that carries the text says so, and the helper types it.
    const unpasted = ctx.paste === false ? { paste: false as const } : {}
    // The same text whatever its line ends and however its accented letters are composed.
    const plain = (s: string) => s.normalize('NFC').replace(/\r\n?/g, '\n')
    /** How far what the field holds is from the text. Lengths only, never the text, in characters as the helper counts them. */
    const lengths = (value: string) => ({ expectedLength: characters(plain(text)), actualLength: characters(plain(value)) })
    /**
     * The write changed nothing, nothing was sent after it, and the field does not hold the text. The same call
     * would be ignored again, so it is not retryable: another route goes on from it, and the message names what
     * works. This is not `value_mismatch`, which is a field that changed.
     */
    const unwritten = (how: string, ref: string, value: string, message: string): Outcome => (
      { ok: false, code: 'no_effect', message, retryable: false, detail: { reason: 'write_ignored', effect: 'no_effect', methodUsed: how, ref, ...lengths(value) } })
    /**
     * The field cannot be read now, so what it holds after the write is not known and nothing is typed: it may hold
     * the text, or other text that keys would add to. Nothing was sent since the write, and a read can work the next
     * time, so the same call is safe to send again. `what` is what is known of the write.
     */
    const unread = (ref: string, what: string): Outcome => ({ ok: false, code: 'unavailable', terminal: true, retryable: true, detail: { reason: 'value_unknown', methodUsed: 'ax', ref },
      message: `${what} Read the window, then send this set_field again.` })
    /**
     * What the field holds: the text, or something else, with the field's role. An app that shows a write late gets
     * a moment before something else is believed, since typing on top of a write that did land would double the
     * text. `late` is the text showing at a look after the first. `never` is a field whose value is not read at all,
     * as a password field's. Nothing back is a read that did not work: what the field holds is not known.
     */
    const look = async (ref: string): Promise<{ holds: true; late: boolean } | { holds: false; value: string; role?: string } | 'never' | undefined> => {
      for (let again = 2; ; again--) {
        const read = await r.ax?.fieldRead(window, ref)
        if (read?.value === undefined) return read?.never ? 'never' : undefined
        if (plain(read.value) === plain(text)) return { holds: true, late: again < 2 }
        if (!again) return { holds: false, value: read.value, ...(read.role ? { role: read.role } : {}) }
        await this.sleep(150)
      }
    }
    /** A one-line field shows what is typed into it. A text area need not (a terminal, a code editor): the helper draws the same line. */
    const mirrors = (role: string | undefined): boolean => role === 'textfield' || role === 'searchfield' || role === 'combobox'
    /**
     * The text went out, the act was answered ok, and the field reads as it did before, where that settles nothing:
     * not every field shows what is typed into it, and a text that ends a line can leave a field as it found it.
     * That is not `no_effect`, which invites the same text again, and would put it there twice. The receipt says
     * what is known, `effect: unknown` with the reason `text_unseen`, in place of the helper's verdict and what that
     * rested on. Nothing more is sent.
     */
    const notShown = (outcome: Outcome): Outcome => {
      const { basis: _, ...detail } = outcome.detail ?? {}
      return { ...outcome, detail: { ...detail, effect: 'unknown', reason: 'text_unseen' } }
    }
    /**
     * The text went out, `how` says which way, and the field does not hold it. Another route would only add to it,
     * and so would the same call again, so the intent ends and is not retryable. `before` is what the field held
     * when the text went. The helper refuses these two cases itself when it sees them: a field that reads as it did
     * before, and one that changed without the text. The code, the reason and the fields here are the helper's.
     */
    const spent = (how: string, ref: string, before: string, value: string, pasted = how === 'ax_menu'): Outcome => {
      const went = pasted ? 'The text was pasted' : how === 'ax' ? 'The text was written' : 'Keys were sent for the text'
      const { expectedLength, actualLength } = lengths(value)
      return plain(value) === plain(before)
        ? { ok: false, code: 'unavailable', terminal: true, retryable: false, detail: { reason: 'delivery_unknown', methodUsed: how, ref },
            message: `${went}, and the field reads as it did before. The input went somewhere else, was dropped, or the field shows the text in its own form. Read the window before sending it again.` }
        : { ok: false, code: 'unavailable', terminal: true, retryable: false, detail: { reason: 'value_mismatch', methodUsed: how, ref, expectedLength, actualLength },
            message: `${went}, and the field changed without holding it (${actualLength} characters now, ${expectedLength} sent). Input was dropped or the field altered it. Read the field before sending more input.` }
    }
    /**
     * With submit, the field holds the text after all and nothing was submitted: the helper refused to submit a
     * field that did not hold it yet. Nothing is typed, and the same call again submits what the field holds.
     */
    const unsubmitted = (ref: string): Outcome => ({ ok: false, code: 'unavailable', terminal: true, retryable: true, detail: { reason: 'not_submitted', methodUsed: 'ax', ref },
      message: 'The field holds the text now, later than its write was checked, and nothing was submitted. Send this set_field again: it submits what the field holds.' })
    // An act that carries the text, and the three refusals of it that end the intent. A repair inside the helper that
    // left other text in the field is refused as a mismatch, and typing on top of that text by another route would
    // make it worse. Text that may have been delivered would be in the field twice if another route typed it. And
    // keys that a dialog of the app holds back are held back on every route, in front too.
    const sent = async (act: Promise<ActResult>, then: (result: ActResult) => Outcome | Promise<Outcome>): Promise<Outcome> => {
      let result: ActResult
      try { result = await act } catch (thrown) {
        if (!(thrown instanceof ScreenRefusal)) throw thrown
        if (mayHaveArrived(thrown)) {
          return { ok: false, code: thrown.code, terminal: true, retryable: false, detail: { ...thrown.detail, reason: 'delivery_unknown' },
            message: `${thrown.message.replace(/[\s.]*$/, '')}. No other route was tried: the text may have been delivered, and another route would send it a second time.` }
        }
        // Keys went for the text, and the helper would not submit a field it did not find the text in. It says that
        // the field did not accept the text, which is not known: not every field shows what is typed into it.
        if (thrown.detail?.helper === true && thrown.detail.reason === undefined && typeof thrown.detail.typedChars === 'number' && thrown.detail.typedChars > 0
            && /did not accept the text/.test(thrown.message)) {
          return { ok: false, code: thrown.code, terminal: true, retryable: false, detail: { ...thrown.detail, reason: 'delivery_unknown' },
            message: 'Keys were sent for the text, the helper did not find it in the field afterwards, and nothing was submitted. Not every field shows what is typed into it, so the text may be there: read the window before sending anything more. No other route was tried.' }
        }
        const held = heldForModalWindow(thrown)
        if (held) return held
        if (thrown.detail?.reason !== 'value_mismatch') throw thrown
        return { ok: false, code: thrown.code, message: thrown.message, terminal: true, retryable: false, detail: thrown.detail }
      }
      // A refusal built from this act's result keeps what the act did to the pasteboard, as its own result would.
      const outcome = await then(result), pasteboard = pasteboardOf(result)
      return outcome.ok || !Object.keys(pasteboard).length ? outcome : { ...outcome, detail: { ...outcome.detail, ...pasteboard } }
    }
    /**
     * The helper refused the value outright, with nothing written and no input named beside it: the value is
     * read-only (`not_settable`), or the element takes no such value (`unsupported_action`: it has none, as a push
     * button may, or the text is no value for it). The helper types a value into a text field, a text area, a search
     * field, a combo box and a stepper's field (ValueLadder.takesKeys), and the next route asks it for that: for
     * these the intent goes on, and for a password field as well. Any other element (a button, a checkbox, a link,
     * a tab, a pop-up) gets the same write from the helper whatever the method (ValueLadder.ways), so every route
     * after this one would end in the same refusal, the last of them after asking for the foreground: the intent
     * ends here, under the helper's refusal, and says what the target is and what to send in its place. The role
     * is read once, from the element itself.
     *
     * `byKeys` is the refusal of the route by keys for one of the same reasons: after a role that could not be
     * read, or for a password field. The helper gives these reasons for a value write alone, and asked for a value
     * by keys it writes one only where it sends no key: a password field, a role outside the five, an element it
     * could not read. So this is the write it refused before, and the route in front would send it once more. The
     * intent ends before anybody is asked for the foreground, whatever the role.
     *
     * Three targets are left to the routes that follow, with nothing read. One that names a point as well: they
     * click the point and type there, whatever the element found by name is. One in a window with a page attached,
     * where the page route comes next and finds its field its own way. And one under a pinned strategy, which has
     * no route after this one: the helper's refusal is the answer as it is. Nothing back means one of these, a
     * refusal that is not of this kind, or a control that takes typing.
     */
    const refusedOutright = async (thrown: unknown, ref: string, byKeys = false): Promise<Outcome | undefined> => {
      if (!(thrown instanceof ScreenRefusal) || thrown.detail?.helper !== true || sentInput(thrown.detail)) return undefined
      if (thrown.detail.reason !== 'not_settable' && thrown.detail.reason !== 'unsupported_action') return undefined
      if (t.point || (intent.strategy ?? 'auto') !== 'auto') return undefined
      const refused: ScreenRefusal = thrown
      const ends = (why: string): Outcome => (
        { ok: false, code: refused.code, terminal: true, retryable: false, detail: refused.detail, message: `${refused.message.replace(/[\s.]*$/, '')}. ${why}` })
      if (byKeys) return ends('The foreground route was not tried: it sends the same value with the window in front, and the helper refuses it the same way.')
      if (!this.noCdp(window) && (t.selector || words(t))) return undefined
      const read = await r.ax?.typingRead(window, ref)
      if (!read || read.takesTyping) return undefined
      return ends(`No other route was tried: no route types into an element ${read.role ? `of this role (${read.role})` : 'that names no role'}. ${read.presses ? 'To press it, send a click. ' : ''}If a field was meant, read the window and name it by its ref. If this one takes text once it is clicked, click it and send type with no target, or give set_field its point.`)
    }
    // Whether the typing routes replace what the field holds, where typing adds to it: the helper says that it can
    // replace a field's text by keys (`set_value_keys`), and the target is an element. A point has no element to
    // replace the text of.
    const replaces = () => !t.point && r.helper?.port.state().hello?.capabilities?.set_value_keys === true
    /**
     * A route that types at a point clicks the point first, as an act of its own, and what it types then goes to
     * whatever the click gave the keyboard. The helper sends no such text into a window of a browser whose page is
     * out of the accessibility tree, where it cannot read what has the keyboard, and it finds that out when the
     * text comes, which is after the click. So the window is read before the click, fresh and one level deep: such
     * a read says of the page what the helper would say to the text (`noPage`). A read that fails says nothing, and
     * the route goes on as it always did: the click answers for a window that is gone or locked.
     */
    const pageBeforeClick = async (): Promise<NoPage | undefined> => {
      try { return (await r.ax?.tree({ window, fresh: true, maxDepth: 1, maxBytes: 4096 }))?.noPage } catch { return undefined }
    }
    /**
     * The read before the click had no page in it, so nothing was clicked and nothing typed. A window that is not
     * showing gets no page while it stays so, and the route in front brings it forward with its click: that route
     * goes on from here, starting from nothing sent. Any other reason is no better on another route. A page that
     * was just asked for may be in the tree the next time, so the intent ends and the same call may go through.
     */
    const heldBeforeClick = (noPage: NoPage): Outcome => ({
      ok: false, code: 'unavailable', unsent: true, retryable: noPage.retryable, ...(noPage.reason === 'page_hidden' ? {} : { terminal: true }),
      detail: { reason: noPage.reason, noPage },
      message: `Nothing was clicked or typed. Text typed after a click at a point goes to whatever the click gives the keyboard, and that cannot be read while the window's page is out of the accessibility tree: it may be a password field. A read made before the click had no page in it: ${withoutPage(noPage)}.${noPage.retryable ? ' The same call may go through.' : ''}`,
    })
    /**
     * Keys sent from behind go to the app's key window, and the helper asks which window that is when the keys
     * come, which is after the click at the point. So the route that stays behind asks first, with nothing sent
     * (EventBackend.keysHeld). The answer is the refusal those keys would get as things stand, and its reason says
     * whether the click can change it:
     * - `key_window`: the window is not its app's key window, or the app does not say that it is. A click in the
     *   window is how the keyboard gets there without the front, so the click goes out as it always did, and the
     *   question is asked again after it (keysAfterClick).
     * - `blocked`: a dialog of the app has the keyboard and keeps it, whatever is clicked behind it and in front as
     *   well. Nothing is sent and the intent ends (heldForModalWindow).
     * - Any other reason is not about which window is key, so a click is not known to change it. Nothing is sent,
     *   and the route in front goes on from there. Under a strategy that stays behind the refusal is the answer.
     * A helper that does not answer the question says nothing, and the route goes on as it always did: what follows
     * a click that went is in afterClick.
     */
    const keysBeforeClick = (held: ScreenRefusal | undefined): Outcome | undefined => {
      if (!held || held.detail?.reason === 'key_window') return undefined
      const modal = heldForModalWindow(held)
      if (modal?.ok === false) return { ...modal, unsent: true, message: `Nothing was clicked or typed: ${modal.message}` }
      const said = held.message.replaceAll('with method foreground', 'with strategy foreground').replace(/[\s.]*$/, '')
      return { ok: false, code: held.code, unsent: true, retryable: true, detail: { ...held.detail },
        message: `Nothing was clicked or typed: ${said}. The text of a fill at a point follows its click as keys, and those keys would not be sent from behind as things stand, so the click was not sent either. A fill by the field's ref, from a read of the window, is written through accessibility first, which needs no keys.` }
    }
    /**
     * A route of this intent that clicks for its text has sent input, or may have: the page route, which begins
     * with a click on the field, or a route that types at a point, once its click went. That click is input that
     * went, whatever came of the text after it. Every route that types at a point begins with a click at the point,
     * and a second click acts a second time on whatever is there, which need not be a field: a row that the first
     * one selected opens for editing, a checkbox is cleared again, a button is pressed twice. So none of those
     * routes runs after it (see their `skip`), whatever route sent the first and whatever was answered after it.
     */
    let clickedBy: RouteStep | undefined
    /**
     * A refusal's sentence about the act that carried the text, in words for the intent. The helper speaks of its
     * own act, which sends no click, so where it says that nothing was sent that is said of the text: a click went
     * before that act. And an intent takes no method: its way on is the strategy.
     */
    const ofTheText = (sentence: string) => sentence
      .replace(/nothing was clicked or typed/gi, m => `${m[0]}othing was typed`)
      .replace(/nothing was sent/gi, m => `${m[0] === 'N' ? 'N' : 'n'}o text was sent`)
      .replace(/nothing was done/gi, m => `${m[0]}othing more was done`)
      .replaceAll('with method foreground', 'with strategy foreground')
    /**
     * What a route answers once its click at the point has gone and the text did not follow. The click is input
     * that went, so the answer says so whatever kept the text back: `focusClick`, the mark a click for the keyboard
     * has, and never retryable, since the same call would click again. The intent ends there, because every later
     * route begins with a click at the same point. The refusal's own code and reason stay, so a caller still reads
     * why. `unsent`: the act that carried the text said that none of it went (sentBefore). Then the sentence says
     * so in words for the intent and names the way on, which starts with a read of the window: what the click did
     * is the caller's to see first. After the read the field can be filled by its ref, or the same call sent in
     * front, which clicks once more. Three refusals name a way of their own and keep it: a dialog of the app that
     * has the keyboard by then (`blocked`) keeps it in front too, a password field is typed into only by its ref
     * (`secure_field`), and a page that is out of the tree has no ref to fill by (`noPage`). Where some of the text
     * went or may have, the refusal's sentence is about that already, and it is told only that a click went before.
     */
    const afterClick = (outcome: Outcome, unsent: boolean): Outcome => {
      if (outcome.ok) return outcome
      const { unsent: _, ...failed } = outcome
      const detail = { ...failed.detail, focusClick: true }
      const said = ofTheText(failed.message)
      if (!unsent) return { ...failed, clicked: true, terminal: true, retryable: false, detail, message: `The point was clicked before this: ${said}` }
      const own = failed.detail?.reason === 'blocked' || failed.detail?.reason === 'secure_field' || failed.detail?.noPage !== undefined
      const then = own ? '' : ' Then fill the field by its ref, or send this set_field again with strategy foreground, which clicks the point once more, in front, and types.'
      return { ...failed, clicked: true, terminal: true, retryable: false, detail,
        message: `The point was clicked, and no text was sent after it: ${said.replace(/[\s.]*$/, '')}. No other route was tried, since it would click the point again. Read the window first.${then}` }
    }
    /**
     * The window was not its app's key window, the click went out for that, and the helper was asked again once it
     * had answered the click, which it does when the click has had its settle time. Keys sent from behind would
     * still not reach the window, so no text is sent, and the intent ends as it does after any click whose text did
     * not follow (afterClick): the route in front would begin with a second click at the point. The sentence says
     * what the click did not do, in words that hold as well for an app that does not say where its keyboard is,
     * and then the helper's own, which name the window that has the keyboard where there is one. A dialog that has
     * the keyboard by now (`blocked`) is said in the dialog's words alone.
     */
    const keysAfterClick = (still: ScreenRefusal): Outcome => afterClick(heldForModalWindow(still)
      ?? { ok: false, code: still.code, detail: { ...still.detail }, message: `the click did not bring the keyboard to the window, as far as the app says. ${still.message}` }, true)
    // The tree named the field (the accessibility route found it), or the decision model picked it (`decided`), as
    // for a click: the model is not asked about a field the tree named, and the routes after it type into its pick.
    let resolved = false
    let decided: string | undefined
    const typeRoute = (step: 'window_event' | 'foreground', backend: EventBackend | undefined): Route => ({
      step,
      skip: () => this.noHelper(window, backend, step)
        ?? (t.point || named(t) || decided ? undefined : { reason: `${step} needs a point, a ref or a name`, code: 'bad_request' as const })
        // Keys for no text are no keys, and a submit after them would send what the field still holds. A helper that
        // replaces by keys empties the field itself: it selects what the field holds and deletes it.
        ?? (text === '' && !replaces() ? { reason: `${step} types the text, and an empty text types nothing: it cannot empty a field`, code: 'bad_request' as const } : undefined)
        // Not attempted, so nobody is asked for the foreground on the way to a refusal. A helper that replaces by
        // keys types over what the field holds, so there the route is the way on.
        ?? (ignored && !replaces() ? { reason: `the field holds text, and ${step} types at the caret, which would add to it` } : undefined)
        // A route of this intent has clicked for the text, or may have, and this route would begin with another
        // click at the point (clickedBy). Not attempted, so nobody is asked for the foreground on the way.
        ?? (t.point && clickedBy ? { reason: `a click for the text already went in this set_field by ${clickedBy}, or may have, and ${step} would begin with a second click at the point` } : undefined),
      run: async () => {
        // A field the decision model picked is the field: it is not looked for again by name.
        const hit = t.point ? undefined : decided ? { ref: decided } as AxHit : await this.axRef(window, t, ctx, { prefer: FIELD_ROLES, ...(intent.decisionThreshold !== undefined ? { decisionThreshold: intent.decisionThreshold } : {}) })
        const target: ActTarget | undefined = t.point ? { point: t.point } : hit ? { ref: hit.ref } : undefined
        if (!target) return noTarget(describeTarget(t) ?? 'the field')
        // A point has no element to clear, so the field is clicked first and what is typed lands at the caret.
        if ('point' in target) {
          // Behind, the helper is asked whether keys sent from behind would reach the window, and where a click
          // cannot change its answer the click is not sent either (keysBeforeClick). In front the window comes
          // forward for its keys, so there is nothing to ask.
          const held = step === 'window_event' ? await backend!.keysHeld(window) : undefined
          const keyless = keysBeforeClick(held)
          if (keyless) return keyless
          // Where the text would be held back for the page, the click is not sent either (pageBeforeClick). In
          // front a window that is not showing comes forward with the click, so there the route goes on.
          const pageless = await pageBeforeClick()
          if (pageless && !(step === 'foreground' && pageless.reason === 'page_hidden')) return heldBeforeClick(pageless)
          let click: ActResult
          try { click = await backend!.click(window, target, ctx.lease ? { lease: ctx.lease } : {}) } catch (thrown) {
            // A click that was refused after input had left, or whose reply was lost, may have landed.
            if (sentBefore(thrown)) clickedBy ??= step
            throw thrown
          }
          clickedBy ??= step
          if (click.blockedBy) return this.acted(click)
          // The window was not its app's key window, and the click is what brings the keyboard there from behind:
          // asked again. Where the keyboard did not come, no text is sent and the intent ends (keysAfterClick).
          const still = held ? await backend!.keysHeld(window) : undefined
          if (still) return keysAfterClick(still)
          // A caret already at this point can leave the pixels unchanged. The helper still checks keyboard focus.
        }
        const options = { ...(intent.submit ? { confirm: true } : {}), ...(ctx.lease ? { lease: ctx.lease } : {}), ...unpasted }
        // Typing adds to what a field holds. A helper that can replace it by keys is asked for that. It reads the
        // field itself, before and after: one that holds the text by now gets no key (and, with submit, is
        // submitted), one that holds other text has it selected and typed over, and ok means the field holds the
        // text. So nothing is read here first, and what the field held after an ignored write does not stop it.
        if ('ref' in target && replaces()) {
          return sent(backend!.setValue(window, target.ref, text, options), replaced => {
            const outcome = this.acted(replaced, intent.submit ? { ref: target.ref, ...hit?.found } : { ...hit?.found })
            // Keys or a paste went and the helper saw the field read as before: one up to 0.2.2 says `no_effect`
            // for a text that ends a line. A write that found the field holding the value sent nothing.
            const noEffect = replaced.effect === 'no_effect' && (replaced.methodUsed !== 'ax' || replaced.raw.fallback !== undefined)
            return outcome.ok && !intent.submit && noEffect ? notShown(outcome) : outcome
          }).catch(async thrown => {
            // A value sent by keys that the helper refuses outright is a write it refused: the route in front would
            // send the same write, so nobody is asked for the foreground for it (refusedOutright).
            const ended = step === 'window_event' ? await refusedOutright(thrown, target.ref, true) : undefined
            if (ended) return ended
            throw thrown
          })
        }
        // From here on the text is typed at the caret, beside what the field holds.
        const ref = 'ref' in target ? target.ref : undefined
        // The field holds the text already and the intent is to submit it too: a write of the same value does
        // that, and no key is sent for the text.
        let confirms = false
        // So after a write the field is read first. The write may have gone in although it was refused (the value
        // is written and the submit is not sent), or shown late, and an approval can lie between the write and this
        // route.
        if (ref !== undefined && (ignored !== undefined || afterWrite)) {
          const read = inField ? { value: text } : await r.ax?.fieldRead(window, ref)
          const now = read?.value
          const holds = now !== undefined && plain(now) === plain(text)
          if (ignored !== undefined) {
            // The write showed after all, so there is nothing to type. With submit that is not the whole intent.
            if (holds) return intent.submit ? unsubmitted(ref) : ok({ ref, effect: 'changed' })
            if (now === undefined) return unread(ref, 'The field ignored the write and could not be read again before typing, so nothing was typed.')
            // The write showed late and in another form, or somebody else is in the field. Nothing is typed.
            if (now !== '') return spent('ax', ref, ignored, now)
          } else if (holds) {
            // Whether the refused write put it there or the field held it before is not known.
            if (!intent.submit) return ok({ ref, effect: 'unknown' })
            confirms = true
          } else if (intent.submit && now === undefined && !read?.never) {
            // The read did not work, so the field may hold the text already, and what is typed with a submit is
            // sent. A field whose value is never read (a password field, a control that is no text field) is typed
            // into as before: nothing more can be known of it. Without submit the text stays where it can be seen.
            return unread(ref, 'The write was refused, and the field could not be read before typing, so it is not known whether it holds the text already. Nothing was typed, and nothing was submitted.')
          }
        }
        // Whether the act that carries the text was refused with none of it sent, for what is said after a click.
        let unsent = false
        const carried = (act: Promise<ActResult>): Promise<ActResult> => act.catch(thrown => { unsent = !sentBefore(thrown); throw thrown })
        const went = sent(carried(confirms && ref !== undefined ? backend!.setValue(window, ref, text, options) : backend!.type(window, text, { target, ...options })), async typed => {
          const outcome = this.acted(typed, confirms ? { ref, ...hit?.found } : { ...hit?.found })
          // A submit moves on from the field: its value says nothing then.
          if (!outcome.ok || intent.submit) return outcome
          // The helper saw the field read as before, after keys that went out.
          const noEffect = typed.effect === 'no_effect'
          // A Tab or a Return in the text moves on from the field too, or sends what it holds: the field is not
          // read then, and one that reads as before to the helper settles as little.
          if (ignored === undefined || ref === undefined || /[\t\r\n]/.test(text)) return noEffect ? notShown(outcome) : outcome
          const seen = await look(ref)
          if (!seen || seen === 'never') return noEffect ? notShown(outcome) : outcome
          // The field did not hold the text before the keys and holds it now: they changed it, whatever the helper saw.
          if (seen.holds) return { ...outcome, detail: { ...outcome.detail, effect: 'changed' } }
          // It reads as it did before the keys. A one-line field would show them, so there they went somewhere else
          // or were dropped. A text area need not show them.
          if (plain(seen.value) === plain(ignored) && !mirrors(seen.role)) return notShown(outcome)
          return spent(typed.methodUsed, ref, ignored, seen.value, typed.methodUsed === 'ax_menu' || typed.raw.fallback === 'paste')
        })
        if (!('point' in target)) return went
        // After a click at a point, text that did not follow ends the intent, whatever kept it back (afterClick).
        try { return afterClick(await went, unsent) } catch (thrown) { return afterClick(this.fromThrown(thrown), unsent) }
      },
    })
    /**
     * The accessibility write of the value into a field that is known: found by the tree's route, or picked by the
     * decision model (`extra` carries its pick onto the receipt). Both write it the same way.
     */
    const axWrite = async (hit: AxHit, extra: Record<string, unknown> = {}): Promise<Outcome> => {
      const { ref, found } = hit
      // Without submit the helper may repair a write that a field ignores. With submit it refuses such a write
      // itself, before anything is submitted. A pinned strategy ax stays a plain accessibility write.
      const repair = !intent.submit && intent.strategy !== 'ax'
      const unpinned = intent.strategy === 'ax' ? ' without strategy ax' : ''
      // What an ignored write is answered with. An empty field can be typed into by the next route, and a helper
      // that replaces a field's text by keys is asked for that by the next route, whatever the field holds. A
      // route that types at the caret would add to text that is there: those stand aside then, and `caret` says
      // what does replace it. Every form names what works, since the same call would only be ignored again.
      const miss = (how: string, value: string, caret: string): Outcome => {
        // With submit the field was not read before the write, and the helper's words do not tell a write the
        // field ignored from one it took in another form: that it does not hold the text is all that is known.
        const first = intent.submit ? 'The field does not hold the text after the write, so nothing was submitted.'
          : 'The field ignored the write: its value did not change and is not the text that was sent.'
        const next = unpinned ? `: send this set_field${unpinned}` : ''
        return unwritten(how, ref, value, value === '' ? `${first} Another route can type it${next}.` : replaces() ? `${first} Another route can replace it${next}.` : `${first} ${caret}`)
      }
      // A caller that pins strategy ax has said: no key events. The helper submits by the field's own confirm
      // action, and sends a Return key to a field that has none. So under the pin the field's actions are read
      // before the write, and a field that does not list the action is sent nothing: the refusal names what works.
      if (intent.submit && intent.strategy === 'ax') {
        const actions = await r.ax!.actionsOf(window, ref)
        if (!actions) return { ok: false, code: 'unavailable', retryable: true, unsent: true, detail: { reason: 'state_unknown', ref },
          message: 'The actions of the field could not be read, so it is not known whether it can be submitted without a key, and strategy ax sends none. Nothing was written. Read the window, then send this set_field again.' }
        if (!actions.includes('confirm')) return { ok: false, code: 'unavailable', retryable: false, unsent: true, detail: { reason: 'unsupported_action', ref },
          message: 'The field has no confirm action, so it can only be submitted by a Return key, and strategy ax sends none. Nothing was written. Send this set_field without strategy ax, or without submit to write the value alone.' }
      }
      afterWrite = true
      const write = sent(r.ax!.setValue(window, ref, text, { ...(ctx.lease ? { lease: ctx.lease } : {}), ...(intent.submit ? { confirm: true } : {}), ...(repair ? { repair } : {}), ...unpasted }), async wrote => {
        const outcome = this.acted(wrote, { ref, ...found, ...extra })
        // No change is what a field that already held the text reports, and what one that ignored the write
        // reports. Its value tells the two apart.
        if (!outcome.ok || intent.submit || wrote.effect !== 'no_effect') return outcome
        const seen = await look(ref)
        // The helper's repair typed or pasted the text already.
        const typed = wrote.methodUsed === 'event' || wrote.methodUsed === 'ax_menu'
        // A password field, or something that is not a text field, is never read here: the helper's answer stands.
        if (seen === 'never') return typed ? notShown(outcome) : outcome
        // The field is one that can be read, and this read did not work. Ok would say that the field holds the
        // text or needed nothing, and neither is known. Nothing was sent after the write. A caller that gave a
        // check of its own is answered by that check, as before: what the field holds is its to say.
        if (!seen) return typed ? notShown(outcome) : ctx.verify ? outcome : unread(ref, 'The write showed no change and the field could not be read afterwards, so it is not known whether it holds the text. Nothing was typed.')
        // Nothing changed because the field already held the text: nothing needed doing, and the result says
        // so. A field that shows the text only at a later look, or that the helper had to repair, did not hold
        // it before, so the write changed it.
        if (seen.holds) return seen.late || typed || wrote.raw.fallback !== undefined ? this.acted({ ...wrote, effect: 'changed' }, { ref, ...extra }) : this.acted(wrote, { ref, already: true, ...extra })
        // The helper's repair typed or pasted the text already, and the field reads as it did. A one-line field
        // would show the text. A text area need not.
        if (typed) return mirrors(seen.role) ? spent(wrote.methodUsed, ref, seen.value, seen.value) : notShown(outcome)
        ignored = seen.value
        return miss(wrote.methodUsed, seen.value, `Nothing was typed, because typing adds to the text a field holds. The helper replaces a field's text only in its app's key window, so bring this window forward (act focus with method foreground) and send this set_field again${unpinned}.`)
      })
      // A value the helper refuses outright ends the intent here where the control takes no typing (refusedOutright).
      const typedInto = (attempt: Promise<Outcome>): Promise<Outcome> => attempt.catch(async thrown => {
        const ended = await refusedOutright(thrown, ref)
        if (ended) return ended
        throw thrown
      })
      if (!intent.submit) return typedInto(write)
      // With submit the helper reads the field itself and refuses to submit one that does not hold the text. It
      // says that in words only, and they do not tell an ignored write from a late one, or from a field that
      // could not be read.
      return typedInto(write.catch(async thrown => {
        if (!(thrown instanceof ScreenRefusal) || thrown.detail?.helper !== true) throw thrown
        if (!/did not accept the text/.test(thrown.message)) {
          // The value is written and the submit was not sent: the Return needs the keyboard, or the window in front.
          if (/nothing was submitted/.test(thrown.message)) inField = true
          throw thrown
        }
        const seen = await look(ref)
        // A field that is never read here keeps the helper's answer.
        if (seen === 'never') throw thrown
        if (!seen) return unread(ref, 'The helper did not find the text in the field after the write, and the field could not be read afterwards, so what it holds is not known. Nothing was typed, and nothing was submitted.')
        if (seen.holds) return unsubmitted(ref)
        ignored = seen.value
        return miss('ax', seen.value, `Nothing was typed either, because typing adds to the text a field holds. Send this set_field without submit${unpinned ? ' and without strategy ax' : ''}, which lets the helper replace the text, and then again with submit.`)
      }))
    }
    const routes: Partial<Record<RouteStep, Route>> = {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax') ?? (named(t) ? undefined : { reason: 'ax needs a ref, a role or a name', code: 'bad_request' }),
        run: async () => {
          const hit = await this.axRef(window, t, ctx, { prefer: FIELD_ROLES, ...(intent.decisionThreshold !== undefined ? { decisionThreshold: intent.decisionThreshold } : {}) })
          if (!hit) return noTarget(describeTarget(t) ?? 'the field')
          resolved = true
          return axWrite(hit, hit.decision ? { decision: hit.decision } : {})
        },
      },
      cdp: {
        step: 'cdp',
        skip: () => this.noCdp(window) ?? (t.selector || words(t) || t.point ? undefined : { reason: 'cdp needs a selector, text or a point', code: 'bad_request' }),
        run: async () => {
          const cdp = r.cdpFor(window)!
          const [query] = await this.cdpQueries(window, ctx, t)
          // The field is clicked to take the keyboard to it: looked for as a text field first, and as anything of
          // that name after. That click is looked at as an intent's click is (pageAim). One that would land on
          // something else, on a password field that is not the field named, or outside what the page shows is not
          // sent, and no text follows it: the text, and the Return of a submit, would go to whatever took the click.
          // What the second search finds has the words and need not be a field. Only an element for text is
          // pressed: a button of that name would be pressed, and the Return of a submit would press it again.
          const what = describeTarget(t) ?? 'the field'
          let found: CdpQuery = { ...query, ...(t.role ? {} : { role: 'textfield' }) }
          let aim = await this.pageAim(cdp, ctx, found, what)
          if (!aim) { found = query!; aim = await this.pageAim(cdp, ctx, found, what) }
          if (!aim) return noTarget(what)
          if (aim.refused) return aim.refused
          // The click has gone out. The text follows only where the field has the keyboard after it: a field that
          // is disabled does not take it, and a page can keep it where it is. Text sent then would go to whatever
          // has the keyboard, so nothing is selected or typed, and no other route types it there either. Nor where
          // the click left the keyboard on a control of another kind, which a point or a box around a field can
          // lead to: a button takes no text, and a Return would press it.
          const took = await cdp.focusAt(aim.point, found)
          if (took !== true) {
            const refusal = took === false ? keyboardElsewhere(aim.name) : keyboardOnControl(took.other, aim.name)
            return { ok: false, code: refusal.code, message: refusal.message, terminal: true, retryable: false, detail: { point: aim.point, ...refusal.detail, ...aim.known } }
          }
          // The click that took the keyboard to the field has gone out. A dialog, or a stop, that keeps the text or
          // its Return from following does not leave the field as it was: the refusal says what went out.
          let typedChars = 0
          try {
            await cdp.insertText(text)
            typedChars = Array.from(text.replace(/\r\n/g, '\n')).length
            if (intent.submit) await cdp.key('Enter', { code: 'Enter', keyCode: 13, text: '\r' })
          } catch (thrown) { throw afterInput(thrown, { pressesSent: 1, releasesSent: 1, typedChars }) }
          return Object.keys(aim.known).length ? ok(aim.known) : ok()
        },
      },
      window_event: typeRoute('window_event', r.windowEvent),
      decision: {
        step: 'decision',
        skip: async () => await this.decisionSkip()
          ?? this.noHelper(window, r.ax, 'ax')
          ?? ((intent.hint ?? describeTarget(t)) ? undefined : { reason: 'decision needs words, a description, or a hint', code: 'bad_request' as const })
          ?? (resolved ? { reason: 'the accessibility tree named one field for the target, and the decision model only resolves targets' } : undefined)
          ?? (clickedBy ? { reason: `a click for the text already went in this set_field by ${clickedBy}, or may have` } : undefined),
        // Never an OCR box: a label drawn on the window is no field, and text typed at it would go wherever the click left the keyboard.
        run: async () => {
          const picked = await this.resolveByDecision(window, t, intent, ctx, { prefer: FIELD_ROLES, allowOcr: false })
          if (!picked.ok) return picked.outcome
          const pick = picked.pick
          decided = pick.ref
          const dispatchStart = this.now()
          const decision: DecisionPick = { ...pick, timings: { ...pick.timings, dispatchMs: 0 } }
          try { return await axWrite({ ref: pick.ref }, { decision }) } finally { decision.timings.dispatchMs = Math.max(0, this.now() - dispatchStart) }
        },
      },
      foreground: typeRoute('foreground', r.foreground),
    }
    // The page route clicks for its text as well. What it sends is counted apart from the intent (countingSent), so
    // the routes after it know that input went by it, whatever it answered or threw (clickedBy).
    const page = routes.cdp
    if (page) routes.cdp = { ...page, run: () => countingSent(async said => { try { return await page.run() } finally { if (said()) clickedBy ??= 'cdp' } }) }
    return routes
  }

  // choose: the helper's own verb, in the background and then, where a menu has to open, with the window in front

  private chooseRoutes(intent: ChooseIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window, text } = intent, t = spec(intent.target), r = this.registry
    const lease = ctx.lease ? { lease: ctx.lease } : {}
    // What a route that chose nothing left the control showing: text it typed as a filter and could not take out
    // again. The route after it finds that text there and says "nothing was chosen" of itself, so the refusal that
    // ends the intent is told what the call left behind.
    let left: { step: RouteStep; shows: string } | undefined
    const told = (step: RouteStep, refused: Outcome): Outcome => {
      if (refused.ok) return refused
      const shows = refused.detail?.valueAfter
      if (typeof shows === 'string') {
        if (shows) left = { step, shows }
        return refused
      }
      if (!left) return refused
      return { ...refused, message: `${refused.message.replace(/\s+$/, '')} The ${left.step} route of this call left the control showing "${left.shows}".`, detail: { ...refused.detail, valueAfter: left.shows } }
    }
    // The decision model resolves a dropdown only where the tree named none: it is not asked about one the tree
    // named (`resolved`). One it picked (`decided`) is the dropdown for the route in front as well. Where the tree
    // named none and the model is to be asked, a miss leaves the intent to it (`unfound`), and the route in front,
    // which looks the same way, does not look again.
    let resolved = false, unfound = false
    let decided: AxHit | undefined
    const asksModel = (intent.strategy ?? 'auto') === 'auto' && this.registry.decision?.configured === true && ctx.decideTarget !== undefined
    /** The one act a route sends to a dropdown that is known, and what came of it. */
    const chooseOn = async (step: RouteStep, aim: AxHit, send: (ref: string) => Promise<ActResult>): Promise<Outcome> => {
      const ref = aim.ref
      let result: ActResult
      try { result = await send(ref) } catch (thrown) { return told(step, this.chooseRefused(thrown, step, ref)) }
      const outcome = this.acted(result, { ref, ...aim.found, ...(aim.decision ? { decision: aim.decision } : {}), ...result.choice })
      const choice = result.choice
      // Sent, and the control still shows what it showed. Nothing was seen to change, and still the option may
      // have acted (it can be a command, and the control then shows what it showed): it is not sent another way.
      if (outcome.ok && choice?.verified === false && result.effect === 'no_effect') {
        return { ok: false, code: 'no_effect', terminal: true, retryable: false, detail: outcome.detail,
          message: `"${choice.chosen}" was sent once and nothing was seen to change: the control shows "${choice.valueAfter}". It is not sent again. Read the control before choosing again.` }
      }
      return outcome
    }
    const route = (step: 'ax' | 'foreground', send: (ref: string) => Promise<ActResult>): Route => ({
      step,
      skip: () => this.noHelper(window, step === 'ax' ? r.ax : r.foreground, step)
        ?? (named(t) || (step === 'foreground' && decided) ? undefined : { reason: `${step} needs a ref, a role or a name`, code: 'bad_request' })
        ?? (step === 'foreground' && unfound && !decided ? { reason: 'the accessibility tree has no such dropdown, and this route looks for it the same way' } : undefined),
      run: async () => {
        // Both routes look the same way, so one miss is the answer. A name that fits several dropdowns alike, or
        // only things that hold no options, is not resolved by taking the first: nothing is sent.
        const aim = step === 'foreground' && decided ? decided : await this.axRef(window, t, ctx, { prefer: [...AX_CHOICE_ROLES], dropdown: true, ...(intent.decisionThreshold !== undefined ? { decisionThreshold: intent.decisionThreshold } : {}) })
        if (!aim) {
          if (step === 'ax' && asksModel) { unfound = true; return noTarget(describeTarget(t) ?? 'the dropdown') }
          return { ...noTarget(describeTarget(t) ?? 'the dropdown'), terminal: true }
        }
        if (step === 'ax') resolved = true
        return chooseOn(step, aim, send)
      },
    })
    const viaAx = (ref: string) => r.ax!.choose(window, ref, text, { ...lease, ...(intent.strategy === 'ax' ? { axOnly: true } : {}) })
    return {
      // Auto leaves the method to the helper, which may type a filter into a combo box's field or click an option.
      // Pinned to ax it sends no key and no pointer event.
      ax: route('ax', viaAx),
      decision: {
        step: 'decision',
        skip: async () => await this.decisionSkip()
          ?? this.noHelper(window, r.ax, 'ax')
          ?? ((intent.hint ?? describeTarget(t)) ? undefined : { reason: 'decision needs words, a description, or a hint', code: 'bad_request' as const })
          ?? (resolved ? { reason: 'the accessibility tree named one dropdown for the target, and the decision model only resolves targets' } : undefined),
        run: async () => {
          const picked = await this.resolveByDecision(window, t, intent, ctx, { prefer: [...AX_CHOICE_ROLES], allowOcr: false })
          if (!picked.ok) return picked.outcome
          const pick = picked.pick
          const dispatchStart = this.now()
          const decision: DecisionPick = { ...pick, timings: { ...pick.timings, dispatchMs: 0 } }
          decided = { ref: pick.ref, decision }
          try { return await chooseOn('decision', decided, viaAx) } finally { decision.timings.dispatchMs = Math.max(0, this.now() - dispatchStart) }
        },
      },
      foreground: route('foreground', ref => r.foreground!.send({ act: 'action', name: 'choose', window, target: { ref }, text, ...lease })),
    }
  }

  /**
   * A choose that did not come back with a choice, as the route's outcome. An option is sent once per intent: it may
   * be a command, and a control may act on every change. So the next route runs only after a refusal that says no
   * option was sent and that another route may do better: one of the reasons in CHOOSE_GOES_ON, or `retryable`
   * (nothing at all was sent, and the same call may work). A text that fits no option, several, or only part of
   * one is `not_found`, with what the helper read. Options that were not read while a list was left up
   * (`options_unread` with `closed: false`) end the intent. Every other refusal of the helper ends the intent,
   * above all one that follows a step that may have chosen (`reason: delivery_unknown`) or that took the option's
   * selection off (`not_chosen`), both with the control's ref, and so does a request whose answer never came.
   */
  private chooseRefused(thrown: unknown, step: RouteStep, ref: string): Outcome {
    if (!(thrown instanceof ScreenRefusal) || replyLost(thrown)) {
      return {
        ok: false, code: thrown instanceof ScreenRefusal ? thrown.code : 'failed', terminal: true, retryable: false,
        message: `The option may have been chosen: ${step} sent the request once and no answer came back. No other route was tried. Read the control before choosing again. (${thrown instanceof Error ? thrown.message : String(thrown)})`,
        detail: { ...(thrown instanceof ScreenRefusal ? thrown.detail : {}), ref, reason: 'delivery_unknown' },
      }
    }
    // The keys a combo box needs are held back for a dialog of the app, in front too: no option was sent, and the
    // window is not brought forward to choose there.
    const held = heldForModalWindow(thrown)
    if (held) return held
    const refused = this.fromThrown(thrown)
    if (!refused.ok && refused.detail?.reason === 'delivery_unknown') return { ...refused, detail: { ...refused.detail, ref } }
    // A refusal of the session itself (policy, a lease) came before anything was written to the helper.
    if (refused.ok || refused.detail?.helper !== true) return refused
    // The helper names why nothing was chosen. A text that singles out no option is no reason to bring the window
    // forward and look again: the list would be the same one.
    const reason = String(refused.detail.reason ?? '')
    if (CHOOSE_NOT_FOUND.has(reason)) return { ...refused, code: 'not_found', terminal: true, retryable: false }
    // `not_chosen`: the one step went out and took the option's selection off, which the helper read. It ends the
    // intent as a step that may have chosen does, and names the control to read. The helper gives the same word to a
    // refusal that sent no option and has no reason of its own, which ended the intent before and ends it here.
    if (reason === 'not_chosen') return { ...refused, terminal: true, retryable: false, detail: { ...refused.detail, ref } }
    // The options were not read, and a list was left up for the caller to read and press in (`closed: false`). The
    // window in front would meet the same list, so the intent ends here.
    if (reason === 'options_unread' && refused.detail.closed === false) return { ...refused, terminal: true, retryable: false }
    if (refused.retryable === true || CHOOSE_GOES_ON.has(reason)) return refused
    return { ...refused, terminal: true, retryable: false }
  }

  // menu: ax menu bar -> pointer model, one instruction per level -> the app brought forward and the ax walk again

  private menuRoutes(intent: MenuIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window, path } = intent, r = this.registry
    const explicit = intent.strategy === 'vla'
    const lease = ctx.lease ? { lease: ctx.lease } : {}
    // A name that is not in its menu is not there: the walk's own words say so, and what the menu has instead.
    const missing = (thrown: unknown): Outcome => {
      if (!(thrown instanceof ScreenRefusal) || thrown.code !== 'stale_ref' || typeof thrown.detail?.missing !== 'string') throw thrown
      return { ok: false, code: 'not_found', message: thrown.message, retryable: false, detail: thrown.detail }
    }
    // The path's last item was pressed and the press was not confirmed: the walk says so (delivery_unknown). The
    // command may have run, so the intent ends there, and no other route walks the path to press it a second time.
    const unconfirmed = (thrown: unknown): Outcome | undefined => thrown instanceof ScreenRefusal && thrown.detail?.reason === 'delivery_unknown'
      ? { ok: false, code: thrown.code, message: thrown.message, terminal: true, retryable: false, detail: thrown.detail } : undefined
    // A dialog of the app has the keyboard, and the command was held back for it: reason `blocked`, with the dialog
    // in blockedBy. The helper says so of the press, and the walk of a path that stops at an item the dialog has
    // disabled. A helper up to 0.2.0 names the dialog and no reason, and says that nothing left it (`retryable`): a
    // refusal that names a window after input went out is not this one. The dialog has the keyboard with the app in
    // front as well, so the intent ends as it does when a window in front took an input (`blocked`), and the app is
    // not brought forward for a press that would be held back again. Nothing was pressed, and the detail says so.
    const held = (thrown: unknown): Outcome | undefined => {
      if (!(thrown instanceof ScreenRefusal) || thrown.code !== 'needs_foreground' || !thrown.detail) return undefined
      const { reason, blockedBy, helper } = thrown.detail
      const named = reason === 'blocked' && !sentInput(thrown.detail)
      const before = helper === true && reason === undefined && blockedBy !== undefined && thrown.retryable === true
      if (!named && !before) return undefined
      return { ok: false, code: 'blocked', message: thrown.message, terminal: true, retryable: false, detail: { ...thrown.detail, reason: 'blocked', pressed: false } }
    }
    // Set once the menus were read and a name was not in them. A mistyped name is no reason to take the foreground.
    let unnamed = false
    // Set once a route has walked the path, so that the foreground route knows when it is the first to read it.
    let walked = false
    return {
      ax: {
        step: 'ax',
        skip: () => this.noHelper(window, r.ax, 'ax'),
        run: async () => {
          walked = true
          try { return this.acted(await r.ax!.menu(window, path, lease), { path }) }
          catch (thrown) {
            const ended = unconfirmed(thrown) ?? held(thrown)
            if (ended) return ended
            const outcome = missing(thrown)
            unnamed = true
            return outcome
          }
        },
      },
      vla: {
        step: 'vla',
        skip: async () => await this.vlaSkip()
          // A window stream does not include the menu bar, so on its own a pointer model only sees menus drawn in a page.
          ?? (r.cdpFor(window) ? undefined : explicit && this.helperWindow(window) ? undefined : { reason: 'a pointer model sees the window, not the menu bar above it; only page menus go this way' }),
        run: async () => {
          const instructions = path.map((item, i) => i === 0 ? (intent.hint ?? `Click "${item}" in the menu bar`) : `Click "${item}" in the menu`)
          return this.vlaOutcome(await this.vlaRun(await this.surfaceFor(intent, r.cdpFor(window) ? 'cdp' : 'event', ctx), instructions, intent))
        },
      },
      foreground: {
        step: 'foreground',
        skip: () => this.noHelper(window, r.foreground, 'foreground') ?? (r.ax ? undefined : { reason: 'walking the menu bar needs the ax backend' })
          ?? (unnamed ? { reason: 'a name that is not in its menu is not sought again in front' } : undefined),
        // The menu bar is not part of the window, so there is no window point to click. What the foreground adds is
        // an active app: macOS disables some menu items while their app is in the background, and enables them once
        // it is in front. So the window comes forward, the accessibility walk runs again, and focus goes back.
        run: async () => {
          // Asked for by name, this route is the first to read the path. What is refused wherever the app stands (a
          // nameless item, the Apple menu, a path that ends at a menu, an item a dialog of the app has disabled) is
          // refused here, before the window comes forward.
          if (!walked) {
            try { await r.ax!.checkMenuPath(window, path) }
            catch (thrown) { const ended = held(thrown); if (ended) return ended; throw thrown }
          }
          // A helper that owns handback restores once, after the entire hold. An extra focus act here
          // would dismiss menus between steps and could override a user switch.
          const handback = (ctx.foregroundLease || ctx.guarded) && r.helper?.port.state().hello?.capabilities?.foreground_restore === true
          const before = handback ? undefined : await this.frontWindow(window)
          const focus = await r.foreground!.focusWindow(window, ctx.lease)
          if (focus.blockedBy) return this.acted(focus)
          let outcome: Outcome
          let focusRestored: boolean | undefined
          try {
            await this.sleep(this.options.focusSettleMs ?? 150)
            // The same walk as the ax route, told that the app is in front. There an item that reads disabled is asked
            // for again with its menu open before it is taken for the app's own state (AxBackend.menu).
            try { outcome = this.acted(await r.ax!.menu(window, path, { ...lease, front: true }), { path, focused: true, ...(handback && focus.tookFocus !== undefined ? { tookFocus: focus.tookFocus } : {}) }) }
            catch (thrown) { outcome = unconfirmed(thrown) ?? held(thrown) ?? missing(thrown) }
          } finally {
            // Whatever the walk came to, the app that was in front gets its place back.
            if (before !== undefined) focusRestored = await r.foreground!.focusWindow(before, ctx.foregroundLease ?? ctx.lease).then(() => true, () => false)
          }
          return outcome.ok && focusRestored !== undefined ? { ...outcome, detail: { ...outcome.detail, focusRestored } } : outcome
        },
      },
    }
  }

  // scroll_until: scroll a step, look for the text (or visual target via decision model), repeat.

  private scrollRoutes(intent: ScrollUntilIntent, ctx: CheckedRoute): Partial<Record<RouteStep, Route>> {
    const { window } = intent, r = this.registry
    const targetText = intent.targetText?.trim() || undefined
    const visual = intent.visual?.trim() || undefined
    const container = intent.container !== undefined ? spec(intent.container) : undefined
    const maxSteps = Math.max(1, intent.maxSteps ?? (visual ? 20 : 40))
    const sign = intent.direction === 'up' ? -1 : 1
    const settle = this.options.scrollSettleMs ?? 80
    const lease = ctx.lease ? { lease: ctx.lease } : {}
    const needsText = targetText ? undefined : { reason: 'requires targetText (visual scroll_until uses the decision route)' }

    // A scroll that failed may have moved the content unless its refusal says that nothing was sent
    // (mayHaveScrolled): it counts, as it does for a `scroll` act.
    const sent = async <T>(scroll: Promise<T>): Promise<T> => {
      try { return await scroll } catch (error) { if (mayHaveScrolled(error)) ctx.scrolled?.(); throw error }
    }
    // The title bar's own buttons are never the text: `Close` is in view in every window, and the scroll would end
    // before its first step.
    const visibleInAx = async (): Promise<boolean> => targetText ? (await r.ax!.findAll(window, { text: targetText }, { fresh: true, titleBar: false })).length > 0 : false
    const centre = async (): Promise<Point | undefined> => {
      const frame = ctx.frame ?? (await r.helper!.windows()).find(w => w.window === window)?.frame
      return frame ? { x: Math.round(frame.width / 2), y: Math.round(frame.height / 2) } : undefined
    }

    /**
     * The text read off the pixels, for a window whose tree shows little of what it draws (a canvas, a terminal, a
     * remote view): whether the words are there, and what was read, to tell a view that moved from one that did not.
     * Nothing back where the text could not be read, or the caller's policy does not let it be read without asking:
     * the loop goes on by the tree alone.
     */
    const ocrRead = async (crop?: Frame): Promise<{ seen: boolean; sig: string } | undefined> => {
      let lines: TextRow[] | undefined
      try { lines = await this.readOcr(window, ctx, crop) } catch { return undefined }
      return lines ? { seen: matchOcrLines(lines, targetText!, crop).kind !== 'none', sig: lines.map(l => l[0]).join('\n') } : undefined
    }

    /**
     * Steps of the wheel sent as window events, with a look for the text after each. The tree is looked in first. A
     * tree with fewer than SPARSE_AX elements has little of what the window shows, so there the text read off its
     * pixels is looked in as well, where the helper reads text. Pinned to `ocr` the text is looked for in the pixels
     * alone. Where OCR is looked in, the view has stopped moving only when neither the tree nor the text changed.
     */
    const eventRoute = (step: 'window_event' | 'foreground' | 'ocr', backend: EventBackend | undefined): Route => ({
      step,
      skip: () => needsText ?? this.noHelper(window, backend, step) ?? (step === 'ocr'
        ? (this.readsText() ? undefined : { reason: 'the helper that is running cannot read text off a window' })
        : r.ax ? undefined : { reason: 'checking for the text needs the ax backend' }),
      run: async () => {
        const point = container ? (await this.helperTarget(window, container, ctx, intent.decisionThreshold !== undefined ? { decisionThreshold: intent.decisionThreshold } : {}))?.target : await centre().then(p => p ? { point: p } : undefined)
        if (!point) return container ? noTarget(describeTarget(container) ?? 'the container') : notFound(`window ${window}`)
        // A container given by a name or a role is an element the lookup chose, and by a role alone it is the biggest
        // scroll area where several are. The answer says which one was scrolled. Where the text did not come, it
        // lists the others of that role too: the text may be in one of them, and each line starts with its ref.
        const pane = container && !container.ref && 'ref' in point ? point.ref : undefined
        const scrolled = pane ? { container: pane } : {}
        const missed = async (): Promise<{ where: string; detail: Record<string, unknown> }> => {
          const role = pane && !words(container!) && !container!.exactName ? container!.role : undefined
          let lines: string[] = []
          try { if (role) lines = (await r.ax!.findAll(window, { role })).map(axLine) } catch { /* the answer stands without them */ }
          const others = lines.length > 1
          return {
            where: `${pane ? ` of ${pane}` : ''}${others ? `. ${lines.length} elements have role ${role}: error.detail.candidates lists them, and another may hold the text` : ''}`,
            detail: { ...scrolled, ...(others ? { candidates: lines.slice(0, AX_CANDIDATES) } : {}) },
          }
        }
        const pinned = step === 'ocr'
        const read = async (): Promise<string> => r.ax ? (await r.ax.tree({ window, fresh: true, maxBytes: 8 * 1024 })).text : ''
        // The text is read inside the container that is scrolled, where its bounds can be read.
        const crop = 'ref' in point && r.ax ? await this.refFrame(window, point.ref).catch(() => undefined) : undefined
        let before = await read(), still = 0
        const useOcr = (): boolean => pinned || (this.readsText() && parseAxText(before).length < SPARSE_AX)
        // The text as read off the window as it is now, where it has been read since the last step.
        let ocrNow: { seen: boolean; sig: string } | undefined
        for (let steps = 0; steps <= maxSteps; steps++) {
          if (!pinned && await visibleInAx()) return ok({ found: true, steps, ...scrolled })
          if (useOcr()) {
            ocrNow ??= await ocrRead(crop)
            if (ocrNow?.seen) return ok({ found: true, steps, via: 'ocr', ...scrolled })
          }
          if (steps === maxSteps) break
          const result = await sent(backend!.scroll(window, point, 0, sign * (intent.step ?? 5), lease))
          if (result.blockedBy) return this.acted(result)
          ctx.scrolled?.()
          await this.sleep(settle)
          const after = await read()
          const earlier = ocrNow?.sig
          ocrNow = useOcr() ? await ocrRead(crop) : undefined
          still = after === before && (earlier === undefined || ocrNow?.sig === earlier) ? still + 1 : 0
          before = after
          // Two steps that changed nothing: the end of the content.
          if (still >= 2) {
            const { where, detail } = await missed()
            return fail('not_found', `"${targetText}" did not appear; the scroll reached the end after ${steps + 1} steps${where}`, { terminal: true, detail: { steps: steps + 1, reason: 'end_reached', ...detail } })
          }
        }
        const { where, detail } = await missed()
        return fail('not_found', `"${targetText}" did not appear in ${maxSteps} scroll steps${where}`, { terminal: true, detail: { steps: maxSteps, reason: 'max_steps', ...detail } })
      },
    })

    const cdpLoop = async (cdp: CdpBackend, wheel: boolean): Promise<Outcome> => {
      const px = sign * (intent.step ?? 4) * 100
      let still = 0, wheeled = 0
      try {
        for (let steps = 0; steps <= maxSteps; steps++) {
          const state = await cdp.textState(targetText!, container?.selector)
          if (state.visible) return ok({ found: true, steps })
          if (steps === maxSteps || !wheel) break
          await sent(cdp.wheel(state.x, state.y, 0, px))
          wheeled += 1
          ctx.scrolled?.()
          await this.sleep(settle)
          const after = await cdp.textState(targetText!, container?.selector)
          still = after.scrollTop === state.scrollTop ? still + 1 : 0
          if (still >= 2) {
            // The wheel moves nothing more. Text that is in the page but in another scroller can still be brought in.
            if (after.present && await cdp.locate({ text: targetText! }) && (await cdp.textState(targetText!)).visible) return ok({ found: true, steps: steps + 1, via: 'scrollIntoView' })
            return fail('not_found', `"${targetText}" did not appear; the page stopped scrolling after ${steps + 1} steps`, { terminal: true, detail: { steps: steps + 1, reason: 'end_reached' } })
          }
        }
      } catch (thrown) {
        // The steps that went out moved the page. A dialog or a stop that ended the looking after them says how many.
        throw wheeled ? afterInput(thrown, { steps: wheeled }) : thrown
      }
      return fail('not_found', `"${targetText}" is not visible${wheel ? ` after ${maxSteps} scroll steps` : ''}`, { terminal: wheel, detail: { reason: wheel ? 'max_steps' : 'not_visible' } })
    }

    return {
      decision: {
        step: 'decision',
        skip: async () => await this.decisionSkip()
          ?? (ctx.decideScroll ? undefined : { reason: 'no decision scroll checker is wired on this session', code: 'decision_unavailable' as const })
          ?? (visual || intent.hint || targetText ? undefined : { reason: 'scroll_until needs visual, hint, or targetText', code: 'bad_request' as const })
          ?? (r.cdpFor(window) || (this.helperWindow(window) && r.windowEvent) ? undefined : { reason: `nothing can background-scroll window ${window}` }),
        run: async () => {
          const description = visual ?? intent.hint ?? targetText!
          const threshold = intent.decisionThreshold ?? 0.8
          const cdp = r.cdpFor(window)
          const scroller = r.windowEvent
          let point: ActTarget | undefined
          let pane: string | undefined
          if (!cdp) {
            point = container
              ? (await this.helperTarget(window, container, ctx, intent.decisionThreshold !== undefined ? { decisionThreshold: intent.decisionThreshold } : {}))?.target
              : await centre().then(p => p ? { point: p } : undefined)
            if (!point) return container ? noTarget(describeTarget(container) ?? 'the container') : notFound(`window ${window}`)
            pane = container && !container.ref && 'ref' in point ? point.ref : undefined
          }
          const scrolledDetail = pane ? { container: pane } : {}
          let lastFrameHash: string | undefined
          let unchangedFrames = 0
          let decisionCalls = 0
          let lastDir = sign
          let lastDecision: Record<string, unknown> | undefined
          for (let steps = 0; steps <= maxSteps; steps++) {
            // OS predicate first: if targetText is also supplied, confirm via AX or CDP before spending a decision call.
            if (targetText) {
              if (cdp) {
                const state = await cdp.textState(targetText, container?.selector)
                if (state.visible) return ok({ found: true, steps, via: 'cdp', decisionCalls, ...scrolledDetail })
              } else if (r.ax && await visibleInAx()) {
                return ok({ found: true, steps, via: 'ax', decisionCalls, ...scrolledDetail })
              }
            }
            const check = await ctx.decideScroll!({
              window,
              description,
              step: steps,
              ...(intent.direction ? { direction: intent.direction } : {}),
              ...(lastFrameHash ? { lastFrameHash } : {}),
              threshold,
            })
            if (!check) {
              return { ok: false, code: 'decision_unavailable', message: 'decision model is not available for visual scroll_until', ...(steps === 0 ? { unsent: true as const } : { terminal: true }) }
            }
            if (check.unchanged) {
              unchangedFrames += 1
              if (unchangedFrames >= 2) {
                return fail('not_found', `"${description}" did not appear; the view stopped changing after ${steps} scroll steps`, {
                  terminal: true,
                  detail: { steps, reason: 'end_reached', unchangedFrames, decisionCalls, ...(lastDecision ? { decision: lastDecision } : {}), ...scrolledDetail },
                })
              }
            } else {
              if (check.stale) {
                return fail('inconclusive', 'the window changed or stopped while the visual scroll check was in flight', {
                  terminal: true,
                  detail: { steps, reason: 'stale_decision', decisionCalls, ...scrolledDetail },
                })
              }
              decisionCalls += 1
              unchangedFrames = 0
              if (check.frameHash) lastFrameHash = check.frameHash
              const decisionPick: DecisionPick = {
                choice: check.choice,
                ...(check.confidence !== undefined ? { confidence: check.confidence } : {}),
                ...(check.probability !== undefined ? { probability: check.probability } : {}),
                model: check.model,
                dialect: check.dialect,
                locality: check.locality,
                unchanged: false,
                timings: check.timings,
              }
              lastDecision = decisionPick as unknown as Record<string, unknown>
              const confident = check.score !== undefined && check.score >= threshold
              if (check.choice === 'found' && confident) {
                return ok({ found: true, steps, decisionCalls, decision: decisionPick, ...scrolledDetail })
              }
              if (check.choice === 'stuck' && confident) {
                return fail('not_found', `"${description}" is not reachable; the scroll appears stuck after ${steps} steps`, {
                  terminal: true,
                  detail: { steps, reason: 'stuck', decisionCalls, decision: decisionPick, ...scrolledDetail },
                })
              }
              if (steps === maxSteps) break
              const dir = check.choice === 'scroll_up' && confident ? -1
                : check.choice === 'scroll_down' && confident ? 1
                  : sign
              lastDir = dir
              if (cdp) {
                const state = await cdp.textState(targetText ?? '', container?.selector)
                await sent(cdp.wheel(state.x, state.y, 0, dir * (intent.step ?? 4) * 100))
              } else {
                const result = await sent(scroller!.scroll(window, point!, 0, dir * (intent.step ?? 5), lease))
                if (result.blockedBy) return this.acted(result)
              }
              ctx.scrolled?.()
              await this.sleep(settle)
              continue
            }
            if (steps === maxSteps) break
            if (cdp) {
              const state = await cdp.textState(targetText ?? '', container?.selector)
              await sent(cdp.wheel(state.x, state.y, 0, lastDir * (intent.step ?? 4) * 100))
            } else {
              const result = await sent(scroller!.scroll(window, point!, 0, lastDir * (intent.step ?? 5), lease))
              if (result.blockedBy) return this.acted(result)
            }
            ctx.scrolled?.()
            await this.sleep(settle)
          }
          return fail('not_found', `"${description}" did not appear in ${maxSteps} scroll steps`, {
            terminal: true,
            detail: { steps: maxSteps, reason: 'max_steps', decisionCalls, ...(lastDecision ? { decision: lastDecision } : {}), ...scrolledDetail },
          })
        },
      },
      ax: {
        step: 'ax',
        skip: () => needsText ?? this.noHelper(window, r.ax, 'ax'),
        // The element is in the tree, in view or past it: ask its scroll area to show it. Otherwise, or when it then
        // is still outside the window, the next route scrolls step by step.
        run: async () => {
          const node = await r.ax!.find(window, { text: targetText! }, { offscreen: true, titleBar: false })
          if (!node) return notFound(`"${targetText}" in the accessibility tree`)
          const shown = await sent(r.ax!.scrollTo(window, node.ref, ctx.lease))
          if (!shown.blockedBy) ctx.scrolled?.()
          if (node.offscreen && shown.raw.visible !== true && !shown.blockedBy) return notFound(`"${targetText}" in view after scrolling to it`)
          return this.acted(shown, { found: true, steps: 0, ref: node.ref, ...(node.offscreen ? { offscreen: true } : {}) })
        },
      },
      cdp: { step: 'cdp', skip: () => needsText ?? this.noCdp(window), run: () => cdpLoop(r.cdpFor(window)!, true) },
      window_event: eventRoute('window_event', r.windowEvent),
      foreground: eventRoute('foreground', r.foreground),
      ocr: eventRoute('ocr', r.windowEvent),
      vla: {
        step: 'vla',
        skip: async () => needsText ?? await this.vlaSkip() ?? (r.cdpFor(window) || (this.helperWindow(window) && r.ax) ? undefined : { reason: `nothing can show window ${window} to a pointer model and check the result` }),
        run: async () => {
          const cdp = r.cdpFor(window)
          const surface = await this.surfaceFor(intent, cdp ? 'cdp' : 'event', ctx)
          // The model was asked to scroll: whatever it reports, and however its run ends, the content may be somewhere else now.
          const run = await this.vlaRun(surface, [intent.hint ?? `Scroll ${intent.direction ?? 'down'} until "${targetText}" is visible`], intent, 'status').finally(() => { ctx.scrolled?.() })
          if (run.results.some(r => r.partialDelivery)) return this.vlaOutcome(run)
          const seen = cdp ? (await cdpLoop(cdp, false)).ok : await visibleInAx()
          return seen ? ok({ found: true, vla: run.results }) : fail('not_found', `the pointer model stopped (${run.results.at(-1)?.outcome ?? 'no result'}) and "${targetText}" is not visible`, { detail: { vla: run.results } })
        },
      },
    }
  }
}
