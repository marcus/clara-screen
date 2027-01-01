/**
 * The unix socket to Clara Screen.app: newline-delimited JSON, requests answered out of order by id, events pushed
 * unasked. `HelperPort` is the seam (tests and other hosts plug in their own), `SocketHelperPort` is the default
 * implementation, and `HelperClient` gives the ops names and types. A call already written to the socket is never
 * sent twice, and one that puts input on the desktop is not called retryable once it is written: see `unanswered()`.
 * A call whose own write the socket refused never reached the helper whole and stays retryable: see `send()`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import type { Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ScreenRefusal } from '../types.ts'
import type { Caller, DisplayInfo, Frame, ScreenErrorCode, Size, WindowInfo } from '../types.ts'
import { noteSent } from './sent.ts'
import { ACT_EFFECTS, clamp, KEYBOARD_AFTER, RoiPressGuard } from './types.ts'
import type { ActEffect, ActRequest, ActResult, ActTiming, BlockedBy, CaptureRect, Choice, KeyboardAfter, MouseButton, MouseState, OpenDialog, VlaSurface, VlaSurfaceView } from './types.ts'

export const HELPER_SOCKET = join(homedir(), 'Library/Application Support/Clara Screen/screen.sock')
export const HELPER_PROTOCOL_VERSION = 1
const REQUEST_MS = 30_000
/** A foreground lease may wait for a person to answer the handoff prompt, which the helper gives a minute. */
export const FOREGROUND_LEASE_MS = 65_000
/**
 * What the keys of a typed text are given for each character, on top of the wait every request has. The helper waits
 * 5 ms for a character and looks at the window once in eight, and a text of 2,000 characters in Safari was measured
 * at 13 ms a character. An app that is still taking the keys in is given up to 15 s more, out of the wait every
 * request has.
 */
const KEY_MS = 15
/** What a Tab or a Return is given on top: the helper waits 30 ms after one and looks where the keyboard went. */
const FOCUS_KEY_MS = 60
/**
 * The most that is added to a wait for keys, however long the text. The helper takes at most 10,000 characters in
 * one act, which is two and a half minutes at KEY_MS: only a text that is mostly Tabs and Returns reaches this.
 */
const KEYS_MOST_MS = 10 * 60_000

/**
 * How long the keys of an act may take, for the wait and for the lease the act goes under: nothing for an act that
 * types no text. A `type` goes by keys unless the helper pastes it. A `set_value` does under `event` and in front,
 * and under `auto` where the field ignored what accessibility wrote, which is not known before it is sent. Under
 * `ax` both write through accessibility and send no key.
 */
export function keysMs(request: Pick<ActRequest, 'act' | 'method' | 'text'>): number {
  if ((request.act !== 'type' && request.act !== 'set_value') || request.method === 'ax') return 0
  const text = request.text ?? ''
  // The helper sends a line ending of two characters as one Return.
  const moves = text.match(/\r\n|[\t\n\r]/g)?.length ?? 0
  return Math.min(text.length * KEY_MS + moves * FOCUS_KEY_MS, KEYS_MOST_MS)
}

/**
 * Whether a text is one character as the helper counts them, which no release pastes: one code point, or a letter,
 * a digit, a mark of punctuation, a symbol or a space with nothing after it but accents (U+0300 to U+036F),
 * variation selectors and emoji skin tones, which join what they follow under every version of the rules a helper
 * can run with. A flag, an emoji joined of several or a syllable joined in another way can be one character there
 * and counts as more here: that costs a refusal, never a paste.
 */
function oneCharacter(text: string): boolean {
  return [...text].length === 1 || /^[\p{L}\p{N}\p{P}\p{S}\p{Zs}][\u0300-\u036f\ufe00-\ufe0f\u{1f3fb}-\u{1f3ff}]+$/u.test(text)
}
const MAX_LINE = 32 * 1024 * 1024

export type HelperReply = Record<string, any>
export interface HelperEvent { event: string; [key: string]: unknown }
export interface HelperHello {
  helper_version?: string
  build_version?: string
  buildVersion?: string
  protocol?: number
  grants?: { ax: boolean; screen: boolean }
  armed?: boolean
  locked?: boolean
  displays?: unknown[]
  capabilities?: Record<string, unknown>
  [key: string]: unknown
}
export interface HelperState { connected: boolean; socket: string; hello?: HelperHello; buildVersion?: string; error?: string }

/**
 * An app that took the front during an act which reached it past the helper, and whether the front was handed back.
 * `focusNote` is the helper's reason beside a false: the front is left where it is when the person's own input may
 * have brought the app forward, after the act's time, and while nothing may be brought forward (a stop, a locked
 * screen, another caller's hold).
 */
export interface FrontTaken { tookFocus: true; focusRestored: boolean; focusNote?: string }
/** The helper's watch on the front for one such act (`HelperClient.watchFront`). */
export interface FrontWatch {
  /**
   * What the watch found, asked before the act's reply: nothing when the app stayed behind, or when the person
   * clicked it themselves. It never throws: a watch that cannot be read says nothing.
   *
   * `byAct`: the act itself says that it brought its app forward (a dialog it raised, a bring-to-front it sent).
   * The helper then hands the front back even when a click or a key of the person's came just before.
   */
  read(byAct?: boolean): Promise<FrontTaken | undefined>
}
/**
 * Why the helper closed a menu that an act had opened, without being asked: screen control or the agent was stopped,
 * the person's own input was seen while the menu was up, the lease it was opened under ended (given back, run out,
 * or gone with a client that cancelled its call or died), or the screen locked.
 */
export const MENU_CLOSE_CAUSES = ['stopped', 'user_input', 'lease_ended', 'locked'] as const
export type MenuCloseCause = typeof MENU_CLOSE_CAUSES[number]
/** What the helper says of the menus a lease opened, once it was asked to close them (`HelperClient.menuRelease`). */
export interface MenuReleased {
  /** The helper had a menu of this lease on its record. */
  known: boolean
  /** One of them was read open. */
  seen: boolean
  /** All of them read closed now. */
  closed: boolean
  /** Why the helper had closed one itself, and for the person's input its kind (click, key, scroll, move). */
  cause?: MenuCloseCause
  kind?: string
}
/**
 * How long the helper may take to close a menu. It gives a menu two seconds to come up, the cancel one, and looks
 * at the menu between them.
 */
const MENU_RELEASE_MS = 10_000
/** How long a request about a front watch may take. A read waits for a hand-back, which is given a second. */
const FRONT_WATCH_MS = 5_000
/**
 * How often a client says that the act of a front watch is still running, until it reads the watch. The helper hands
 * the front back for ten seconds after the last such word, so one of them may be lost or late. A watch whose client
 * has gone, or forgot it, stops handing back then: an app that comes forward later is left where it is.
 */
export const FRONT_RENEW_MS = 4_000
/** The longest a client goes on saying so for a watch that is not read: the helper keeps such a watch two minutes. */
const FRONT_UNREAD_MS = 120_000
/** How long after a read the helper still watches (two seconds), and a little more for its event to arrive. */
const FRONT_TAIL_MS = 2_500

function helperHello(raw: HelperHello): HelperHello {
  return typeof raw.build_version === 'string' ? { ...raw, buildVersion: raw.build_version } : raw
}

export interface HelperPort {
  request(op: string, fields?: Record<string, unknown>, timeoutMs?: number): Promise<HelperReply>
  state(): HelperState
  onEvent(listener: (event: HelperEvent) => void): () => void
  /** Connects now if it is not connected; false when the helper is not there. */
  connect?(): Promise<boolean>
  close?(): void
}

/** The ways a click was tried, from a reply or a refusal; undefined when the helper named none. */
const triedOf = (raw: unknown): ActResult['tried'] => {
  if (!Array.isArray(raw)) return undefined
  const out = raw.flatMap(t => t && typeof t.method === 'string' && typeof t.result === 'string'
    ? [{ method: t.method as string, result: t.result as string, ...(typeof t.delivered === 'boolean' ? { delivered: t.delivered as boolean } : {}) }] : [])
  return out.length ? out : undefined
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** A text in at most `limit` UTF-8 bytes, cut between characters, and how many of its bytes that left out. */
export function bounded(text: string, limit: number): { text: string; left: number } {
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

/** The most bytes of the label of what covers a refused click's target: the limit of the label of what an act acted on. */
const COVER_LABEL_BYTES = 512

/**
 * The most bytes of a role. A role is the accessibility API's word for what an element is (`button`, `staticText`).
 * It comes from the app, which may say anything of any length, and the helper sends it whole. No role is as long as
 * this, so what is cut is no role's name, and nothing counts the bytes that were left out.
 */
export const ROLE_BYTES = 40
/** A role as a caller is sent it, in a refusal and in an act's answer: held to ROLE_BYTES, cut between characters. */
export const heldRole = (role: string): string => bounded(role, ROLE_BYTES).text

/**
 * What a refused click found over its target: a role, a name, and a ref to click it on purpose. The name is the
 * label of an element on the screen, which can be of any length and which the helper sends whole. It is held to
 * COVER_LABEL_BYTES here, cut between characters, with `labelLeft` for the bytes that leaves out, as the label of
 * what an act acted on is. Nothing in core reads the label, so it is held where the refusal is read. The role is
 * held there too (heldRole).
 */
const coverOf = (raw: unknown): { ref?: string; role?: string; label?: string; labelLeft?: number } | undefined => {
  if (!raw || typeof raw !== 'object') return undefined
  const c = raw as Record<string, unknown>
  const label = typeof c.label === 'string' ? bounded(c.label, COVER_LABEL_BYTES) : undefined
  const out = {
    ...(typeof c.ref === 'string' ? { ref: c.ref } : {}),
    ...(typeof c.role === 'string' ? { role: heldRole(c.role) } : {}),
    ...(label ? { label: label.text, ...(label.left ? { labelLeft: label.left } : {}) } : {}),
  }
  return Object.keys(out).length ? out : undefined
}

const HELPER_CODES: ReadonlySet<string> = new Set<ScreenErrorCode>([
  'not_leased', 'stale_ref', 'stale_generation', 'minimized', 'locked', 'stopped', 'user_active', 'needs_foreground',
  'hidden_app', 'no_grant', 'timeout', 'bad_request', 'no_window', 'user_denied',
])

const blockedByOf = (raw: unknown): BlockedBy | undefined => {
  if (!raw || typeof raw !== 'object') return undefined
  const b = raw as Record<string, unknown>
  const out: BlockedBy = {
    ...(typeof b.window === 'number' ? { window: b.window } : {}),
    ...(typeof b.title === 'string' ? { title: b.title } : {}),
    ...(typeof b.app === 'string' ? { app: b.app } : {}),
    ...(typeof b.bundle === 'string' ? { bundle: b.bundle } : {}),
  }
  return Object.keys(out).length ? out : undefined
}

/** A dialog the helper saw open over the window. Nothing without a ref to read it by. */
const openDialogOf = (raw: unknown): OpenDialog | undefined => {
  if (!raw || typeof raw !== 'object') return undefined
  const { ref, role, label } = raw as Record<string, unknown>
  if (typeof ref !== 'string') return undefined
  return { ref, ...(typeof role === 'string' ? { role } : {}), ...(typeof label === 'string' ? { label } : {}) }
}

/** Why a read has no page in it, from the helper's `no_page`; undefined when it says none or names no reason. */
const noPageOf = (raw: unknown): NoPage | undefined => {
  if (!raw || typeof raw !== 'object') return undefined
  const p = raw as Record<string, unknown>
  if (typeof p.reason !== 'string' || !p.reason) return undefined
  const covers = Array.isArray(p.occluded_by) ? p.occluded_by.filter((id): id is number => Number.isInteger(id) && id > 0) : []
  return { reason: p.reason, retryable: p.retryable === true, ...(covers.length ? { occludedBy: covers } : {}) }
}

/**
 * The field a written value went into instead of the one it was sent to: its role and label, never what is in it.
 * The option that had the keyboard when the Return of a confirm went is named the same way (`confirm_option`).
 */
function landedInOf(raw: unknown): { role: string; label: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { role, label } = raw as Record<string, unknown>
  return typeof role === 'string' && typeof label === 'string' ? { role: heldRole(role), label } : undefined
}

const CONNECTION_CLOSED = 'the helper connection was closed'
/**
 * The event a port gives its listeners when the connection it had to the helper is lost. The helper never sends
 * it: it is the port's own word for what the helper cannot say any more.
 */
export const CONNECTION_LOST = 'connection_lost'
const WENT_AWAY = 'Clara Screen went away'
const NOT_RUNNING = 'Clara Screen is not running'
const NOT_CONNECTED = 'Clara Screen is not connected'
/** What the port says of a request it never wrote, beside the sentence that says why: nothing was sent. */
const NOT_SENT = 'not_sent'

/**
 * Whether a request reached the helper and its answer never came: the helper did not answer in time, or the
 * connection dropped while the request was pending. What it asked for may have been done. A helper that is not
 * running or not connected was never written to, and a refusal the helper sent is an answer.
 */
export function replyLost(error: unknown): boolean {
  if (!(error instanceof ScreenRefusal) || error.detail?.helper === true) return false
  return error.code === 'timeout' || error.message === CONNECTION_CLOSED || error.message.startsWith(`${WENT_AWAY}:`)
}

/**
 * Whether a request was never written to the helper: the helper is not running, or it went away before the line went
 * out. The port says so itself, by the reason `not_sent`, and calls it retryable: nothing was done, whatever was
 * asked. Its sentence says which of the three it was and is not read here. A reply that was lost is not this (see
 * `replyLost`), and neither is anything the helper answered.
 */
export function neverWritten(refusal: { code: string; retryable?: boolean; detail?: Record<string, unknown> }): boolean {
  return refusal.code === 'unavailable' && refusal.retryable === true && refusal.detail?.helper !== true && refusal.detail?.reason === NOT_SENT
}

/**
 * A helper's refusal of an act that went by another method than `auto`, to keep the pasteboard out of it
 * (HelperClient.prepareAct). Its sentence is about the method that went and can name `auto` as the way on, which
 * would go the same way again. So it says what was sent and why, and it is marked as an act that was kept from
 * pasting. `typesOver`: the helper replaces a field's text by keys (`set_value_keys`), so for a value that went as
 * the plain write `event` is a way on, and the sentence names it; an older one answers that with the plain write
 * again. Only what the helper answered: a request that was never written is passed on as it is, with the reason
 * that `neverWritten` reads, and so is a reply that was lost.
 */
function sentInPlaceOfAuto(error: unknown, method: string, typesOver: boolean): unknown {
  if (!(error instanceof ScreenRefusal) || error.detail?.helper !== true) return error
  const way = method === 'ax' && typesOver ? '. Method event types the value over what the field holds' : ''
  return new ScreenRefusal(error.code, `${error.message}. It was sent with method ${method} in place of auto: under auto the running helper can paste, and this caller's policy does not allow the clipboard${way}`, {
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), ...(error.sent !== undefined ? { sent: error.sent } : {}), ...(error.expected !== undefined ? { expected: error.expected } : {}), detail: { ...error.detail, pasteWithheld: true },
  })
}

/**
 * Whether a request that delivers input may have been carried out although it failed with no answer of the helper's.
 * Its reply was lost: the helper did not answer in time, or the connection went while the request was pending, also
 * when it was this side that closed it. The port names the op on the refusal of such a request and calls it not
 * retryable (`unanswered`), which is how one that was pending at a close is known: `replyLost` goes by the sentence,
 * and the port adds to it for an op that delivers input. Or it failed in a way that is no refusal at all. A request
 * that was never written, and one refused on this side before it was, sent nothing.
 */
function mayHaveRun(error: unknown): boolean {
  if (!(error instanceof ScreenRefusal)) return true
  if (error.detail?.helper === true) return false
  return replyLost(error) || (error.retryable === false && typeof error.detail?.op === 'string')
}

/**
 * The helper's reasons for an act it called retryable, in some release, after a write or a Select All had gone, or
 * after the field's own selection may have been written (`no_select_all`).
 */
const WENT_ALL_THE_SAME: ReadonlySet<unknown> = new Set(['write_ignored', 'selection_unconfirmed', 'no_select_all'])

/**
 * Whether input went out to the app before an act failed, or may have: what the call it was part of answers as
 * `sent`. False is a promise that none did, so whatever does not show that is true.
 *
 * A helper that says it (`input_sent`, on the refusal as `sent`) is taken at its word. A request that was never
 * written sent nothing, and one whose reply was lost may have been carried out (`mayHaveRun`). A refusal of an older
 * helper, which does not say, is read by what that helper did say (docs/architecture.md, "Read a refusal"). A count
 * or a mark of input says that some went, and so does a way of clicking that it lists as delivered. After that the
 * flag, which it sets from whether the act had begun: `retryable: true` says that nothing went, but for a value that
 * was written before its confirming key was held back ("nothing was submitted") and the reasons above. Its refusal
 * for a window that did not come forward is the same before any input and after a write: `heldBackAfterAWrite`
 * reads that one with the act it answers, which this does not see. No flag at
 * all is a refusal from before the act was looked at. With `retryable: false` the act had begun, and that helper
 * does not say how far it got: a reason there is not read as "nothing went", since a dropdown that was opened first
 * and a control whose value was written first give the same reasons. So it is not known, which is true.
 */
export function sentBefore(error: unknown): boolean {
  if (!(error instanceof ScreenRefusal)) return true
  if (error.sent !== undefined) return error.sent
  const detail = error.detail
  if (detail?.helper !== true) return mayHaveRun(error)
  if (Number(detail.typedChars) > 0 || Number(detail.combosSent) > 0 || detail.focusClick === true || detail.focusPress === true) return true
  // A way of clicking that the refusal lists as delivered went to the app, whatever the flag beside it says.
  if (Array.isArray(detail.tried) && detail.tried.some(way => way?.delivered === true)) return true
  if (error.retryable === undefined) return false
  if (!error.retryable) return true
  return WENT_ALL_THE_SAME.has(detail.reason) || error.message.startsWith('nothing was submitted')
}

/**
 * A helper from before `input_sent` has one refusal for a window that does not come forward, before any input and
 * after a write alike: its own failure with `retryable: true`, no reason, no count, and a sentence that says nothing
 * was sent. Two acts write before they need the front: a `set_value` sent with `method: "foreground"` writes its
 * value by accessibility first, and a `type` with `confirm` has its text in before its Return. For those the
 * refusal does not show that nothing went, so it is made to say what this side knows, in words after the helper's
 * own: input may have gone (`sent: true`). A `set_value` may still go again, since it writes the same value. A
 * `type` may not: its text would go in a second time.
 */
function heldBackAfterAWrite(error: unknown, request: Pick<ActRequest, 'act' | 'method' | 'confirm'>): unknown {
  if (!(error instanceof ScreenRefusal) || error.sent !== undefined || error.detail?.helper !== true) return error
  if (error.retryable !== true || error.detail.reason !== undefined || error.detail.helperCode !== 'failed') return error
  const value = request.act === 'set_value'
  if (request.method !== 'foreground' || !(value || (request.act === 'type' && request.confirm === true))) return error
  // A count or a mark of input says it already, and the sentence beside one is the helper's to keep.
  if (sentBefore(error)) return error
  const may = value ? 'the value may be in the field by then, and the same call writes it again'
    : 'the text may be in the field by then, so read the window before sending anything again'
  return new ScreenRefusal(error.code, `${error.message}. The running Clara Screen helper is older than sent on its refusals and says this after a write as well: ${may}`, {
    retryable: value, sent: true, ...(error.expected !== undefined ? { expected: error.expected } : {}), detail: error.detail,
  })
}

/** A helper `{ok: false}` line as the refusal a caller sees. The helper's own `failed` has no core code, so it arrives as `unavailable` with `detail.helperCode`. */
export function refusalFromHelper(message: HelperReply): ScreenRefusal {
  const helperCode = String(message.error ?? 'failed')
  const code = (HELPER_CODES.has(helperCode) ? helperCode : 'unavailable') as ScreenErrorCode
  const blockedBy = blockedByOf(message.blocked_by)
  const landedIn = landedInOf(message.landed_in)
  const noPage = noPageOf(message.no_page)
  const text = typeof message.detail === 'string' ? message.detail : message.detail !== undefined ? JSON.stringify(message.detail) : `Clara Screen refused (${helperCode})`
  // `unavailable` alone reads as an outage when the helper is there and a control is disabled, a password field or
  // read-only. So the helper's `reason` leads the detail, and the sentence too unless the sentence already has its
  // words: "disabled: e3 is disabled" would say it twice, and so would `not_settable` before "is not settable".
  const reason = typeof message.reason === 'string' ? message.reason : undefined
  const words = (s: string) => s.toLowerCase().replaceAll('_', ' ')
  const lead = reason && code === 'unavailable' && !words(text).includes(words(reason)) ? `${reason}: ` : ''
  return new ScreenRefusal(code, lead + text, {
    ...(typeof message.retryable === 'boolean' ? { retryable: message.retryable } : {}),
    // Whether input went out before an act was refused. On the wire it is `input_sent`: a refused key sequence has
    // a count named `sent` there already, which stays in `detail`.
    ...(typeof message.input_sent === 'boolean' ? { sent: message.input_sent } : {}),
    ...(typeof message.expected === 'boolean' ? { expected: message.expected } : {}),
    detail: {
      ...(reason !== undefined ? { reason } : {}),
      helper: true, helperCode,
      ...(message.clipboard_changed === true ? { clipboardChanged: true } : {}),
      ...(typeof message.restoration === 'string' ? { restoration: message.restoration } : {}),
      ...(typeof message.clipboard_code === 'string' ? { clipboardCode: message.clipboard_code } : {}),
      ...(typeof message.combos_sent === 'number' ? { combosSent: message.combos_sent } : {}),
      ...(typeof message.typed_chars === 'number' ? { typedChars: message.typed_chars } : {}),
      // How much of a text arrived, as lengths. The text itself never rides on a refusal. With typedLength present,
      // expectedLength is an upper bound: what the field held plus what was typed.
      ...(typeof message.expected_length === 'number' ? { expectedLength: message.expected_length } : {}),
      ...(typeof message.actual_length === 'number' ? { actualLength: message.actual_length } : {}),
      ...(typeof message.typed_length === 'number' ? { typedLength: message.typed_length } : {}),
      ...(message.focus_click === true ? { focusClick: true } : {}),
      ...(message.focus_press === true ? { focusPress: true } : {}),
      // The whole of a field's text was written to it as its selection before the refusal (a `set_value` by keys
      // where the app has no Select All to press). It has no count, as a Select All has, so it is named: the text
      // may still be selected, and the next key into the field would replace it.
      ...(message.selection_written === true ? { selectionWritten: true } : {}),
      ...(landedIn ? { landedIn } : {}),
      ...(blockedBy ? { blockedBy } : {}),
      // Text that named no element was not sent into a browser's window: its page is out of the accessibility
      // tree, so what has the keyboard could not be read. The same words a read of the window carries.
      ...(noPage ? { noPage } : {}),
      ...(typeof message.window === 'number' ? { window: message.window } : {}),
      ...(typeof message.page_sent === 'boolean' ? { pageSent: message.page_sent } : {}),
      ...(message.frame && typeof message.frame === 'object' ? { frame: frameOf(message.frame) } : {}),
      ...(typeof message.app === 'string' ? { app: message.app } : {}),
      ...(typeof message.title === 'string' ? { title: message.title } : {}),
      ...(typeof message.fallback === 'string' ? { fallback: message.fallback } : {}),
      // The act came to where it pastes its text and typed instead: its request kept the pasteboard out (`paste: false`).
      ...(message.paste_withheld === true ? { pasteWithheld: true } : {}),
      ...(triedOf(message.tried) ? { tried: triedOf(message.tried) } : {}),
      ...(coverOf(message.cover) ? { cover: coverOf(message.cover) } : {}),
      ...(typeof message.system_chrome === 'boolean' ? { systemChrome: message.system_chrome } : {}),
      // A window lease another client holds: who, and when its hold lapses unless it is renewed.
      ...(typeof message.held_by === 'string' ? { holderId: message.held_by } : {}),
      ...(typeof message.held_by_name === 'string' ? { holder: message.held_by_name } : {}),
      ...(typeof message.expires_in_ms === 'number' ? { expiresInMs: message.expires_in_ms } : {}),
      ...(typeof message.index === 'number' ? { index: message.index } : {}),
      ...(typeof message.count === 'number' ? { count: message.count } : {}),
      ...(typeof message.sent === 'number' ? { sent: message.sent } : {}),
      ...(typeof message.grammar === 'string' ? { grammar: message.grammar } : {}),
      // A page that was not opened: the permission macOS has not given, or the caller's own windows that fill its cap.
      ...(typeof message.grant === 'string' ? { grant: message.grant } : {}),
      ...(Array.isArray(message.windows) ? { windows: message.windows.filter((n: unknown) => typeof n === 'number') } : {}),
      // A choose that chose nothing: what the control offers or which options the text fits (and where they are, when
      // they read the same), how many entries could be read, what was opened for it, and whether the keyboard is back.
      ...(Array.isArray(message.options) ? { options: message.options.filter((o: unknown) => typeof o === 'string') } : {}),
      ...(Array.isArray(message.candidates) ? { candidates: message.candidates.filter((o: unknown) => typeof o === 'string') } : {}),
      ...(typeof message.matches === 'number' ? { matches: message.matches } : {}),
      ...(Array.isArray(message.positions) ? { positions: message.positions.filter((n: unknown) => typeof n === 'number') } : {}),
      ...(typeof message.read === 'number' ? { read: message.read } : {}),
      ...(typeof message.opened === 'string' ? { opened: message.opened } : {}),
      ...(message.closed === false ? { closed: false } : {}),
      ...(typeof message.value_after === 'string' ? { valueAfter: message.value_after } : {}),
      ...(typeof message.took_focus === 'boolean' ? { tookFocus: message.took_focus } : {}),
      ...(typeof message.focus_restored === 'boolean' ? { focusRestored: message.focus_restored } : {}),
      // Why the helper left the front where it is, beside a false: its own words, as on a reply.
      ...(message.focus_restored === false && typeof message.focus_note === 'string' ? { focusNote: message.focus_note } : {}),
      // A choose aimed at what holds no options: the role that was found.
      ...(typeof message.role === 'string' ? { role: heldRole(message.role) } : {}),
    },
  })
}

/** What a reply to the action `choose` says about the option, in this library's names. */
function choiceOf(reply: HelperReply): Choice | undefined {
  if (typeof reply.chosen !== 'string' || typeof reply.delivery !== 'string') return undefined
  return {
    chosen: reply.chosen, valueAfter: typeof reply.value_after === 'string' ? reply.value_after : '', verified: reply.verified === true, delivery: reply.delivery,
    ...(reply.already === true ? { already: true as const } : {}),
    ...(typeof reply.opened === 'string' ? { opened: reply.opened } : {}),
    ...(reply.closed === false ? { closed: false as const } : {}),
    ...(reply.filtered === true ? { filtered: true as const } : {}),
    ...(typeof reply.list === 'string' ? { list: reply.list } : {}),
    ...(typeof reply.rests_on === 'string' ? { restsOn: reply.rests_on } : {}),
  }
}

/** The stages of an act in the order they happen, as the helper names them on its reply (`timing`). */
const ACT_STAGES = ['checks', 'glide', 'baselines', 'input', 'settle', 'evidence'] as const

/**
 * Where a reply says the act's time went: the six stages and `total`, each a whole number of milliseconds, and
 * `handback` where the helper said one: the front handed back for an earlier act, which is in `total` and in no
 * stage. Anything else is left out whole, since a part of it would say less than it seems to: a stage that is
 * missing or is no whole number, a `handback` that is none, or numbers that do not add up to `total`. A key this
 * library does not know is not passed on.
 */
function timingOf(said: unknown): ActTiming | undefined {
  if (said === null || typeof said !== 'object') return undefined
  const from = said as Record<string, unknown>
  const whole = (key: string): number | undefined => {
    const n = from[key]
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  const [checks, glide, baselines, input, settle, evidence] = ACT_STAGES.map(whole)
  const total = whole('total')
  // A helper says `handback` only when it took time. One that says none handed nothing back, or is from before it.
  const handback = from.handback === undefined ? 0 : whole('handback')
  if (checks === undefined || glide === undefined || baselines === undefined || input === undefined || settle === undefined || evidence === undefined || total === undefined || handback === undefined) return undefined
  if (checks + glide + baselines + input + settle + evidence + handback !== total) return undefined
  return { checks, glide, ...(handback > 0 ? { handback } : {}), baselines, input, settle, evidence, total }
}

interface Pending { resolve(value: HelperReply): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
export interface SocketHelperOptions {
  path?: string
  log?(message: string): void
  /** How long a connect may take before the helper counts as away. */
  connectTimeoutMs?: number
}

/** What a caller calls an op that delivers input, and what it reads to see whether the op took effect. */
type InputOp = readonly [what: string, check: string]
/** Ops that put input on the desktop or change a window. Asked twice, the text is typed twice. */
const INPUT_OPS: Readonly<Record<string, InputOp>> = {
  act: ['act', 'read the window again'],
  pointer_step: ['pointer action', 'read the window again'],
  window_frame: ['window move or resize', 'list the windows again'],
  window_manage: ['window action', 'list the windows again'],
  // A page may be open in a browser window nobody has recorded. Asked twice, two windows open.
  open_url: ['request for a page', 'list the windows again'],
}
/** A clipboard copy sends Command+C to a window and a write replaces what the person had copied; a read changes nothing. */
const CLIPBOARD_INPUT: InputOp = ['clipboard request', 'read the clipboard']
const inputOp = (op: string, fields: Record<string, unknown>): InputOp | undefined =>
  Object.hasOwn(INPUT_OPS, op) ? INPUT_OPS[op] : op === 'clipboard' && fields.action !== 'read' ? CLIPBOARD_INPUT : undefined

/**
 * A scroll moves the view and presses nothing: shown twice is shown once, and whoever scrolls reads before the next
 * step. A wheel scroll, and the action that shows an element: the state verb scroll_to, or the element's own
 * AXScrollToVisible, under any spelling the helper takes. The helper names no reason for that action either, and
 * the DevTools backend none for a wheel.
 */
const isScroll = (op: string, fields: Record<string, unknown>): boolean => op === 'act' && (fields.act === 'scroll' || showsElement(fields))

/**
 * Whether an act is the action that shows an element, by the name the helper reads it by: the state verb scroll_to
 * or the element's own AXScrollToVisible, under any spelling the helper takes. One reading for whoever asks: the
 * port, for a scroll whose answer was lost, and an act by name, which is then itself the scroll that a target found
 * out of view is given ahead of an act.
 */
export function showsElement(fields: { act?: unknown; name?: unknown }): boolean {
  const name = fields.act === 'action' && typeof fields.name === 'string' ? fields.name : ''
  return name.toLowerCase().replace(/[- ]/g, '_') === 'scroll_to' || name === 'AXScrollToVisible' || name.toLowerCase() === 'scrolltovisible'
}

/** What the port keeps of a request in flight: its op, how a caller names it when it delivers input, and whether it is a scroll. */
interface Sent { op: string; input?: InputOp; scroll?: boolean }

/**
 * A request that was written to the socket and got no reply: it timed out, or the connection went. A read is safe to
 * ask again. An op that delivers input is not: the helper may have acted before the reply was lost, so the refusal
 * is not retryable and says what to do first. After a timeout the helper is still there and may not have finished:
 * a long type goes out a key at a time, and an act waits its turn behind another in the same app. It checks the
 * lease before each event, so giving the lease back stops it. A scroll whose connection went keeps the flag and the
 * sentence and names no reason, so an intent goes on to its next route: see `isScroll`. One that was not answered in
 * time names the reason as any input does: the helper may still run it, and then it lands after the next route has
 * read the window and gone on by what it read. Nothing here applies to a request that was never written: see `send()`.
 */
function unanswered(sent: Sent, code: ScreenErrorCode, message: string): ScreenRefusal {
  if (!sent.input) return new ScreenRefusal(code, message, { retryable: true })
  const [what, check] = sent.input
  const running = code !== 'timeout' ? '' : sent.op === 'clipboard' || sent.op === 'open_url' ? 'may still be running or ' : 'may still be running (releasing its lease stops it) or '
  return new ScreenRefusal(code, `${message}. The ${what} ${running}may have taken effect: ${check} before sending it again`, { retryable: false, detail: { ...(sent.scroll && code !== 'timeout' ? {} : { reason: 'delivery_unknown' }), op: sent.op } })
}

export class SocketHelperPort implements HelperPort {
  readonly path: string
  private socket?: Socket
  private ready = false
  private hello?: HelperHello
  private error?: string
  private next = 0
  private pending = new Map<number, Pending & Sent>()
  private events = new Set<(e: HelperEvent) => void>()
  private connecting?: Promise<boolean>
  private closed = false
  private log: (m: string) => void
  private connectTimeoutMs: number

  constructor(options: SocketHelperOptions = {}) {
    this.path = options.path ?? process.env.CLARA_SCREEN_SOCKET ?? HELPER_SOCKET
    this.log = options.log ?? (() => {})
    this.connectTimeoutMs = options.connectTimeoutMs ?? 2_000
  }

  state(): HelperState {
    return { connected: this.ready, socket: this.path, ...(this.hello ? { hello: this.hello } : {}), ...(this.hello?.buildVersion ? { buildVersion: this.hello.buildVersion } : {}), ...(this.error ? { error: this.error } : {}) }
  }
  onEvent(listener: (e: HelperEvent) => void): () => void { this.events.add(listener); return () => { this.events.delete(listener) } }

  close(): void {
    this.closed = true
    this.socket?.destroy()
    this.failAll('unavailable', CONNECTION_CLOSED)
  }

  async request(op: string, fields: Record<string, unknown> = {}, timeoutMs = REQUEST_MS): Promise<HelperReply> {
    // Nothing has been written yet, so connecting first cannot send this call twice.
    if (!this.ready && !(await this.connect())) {
      throw new ScreenRefusal('unavailable', `${NOT_RUNNING} (${this.error ?? 'no connection'}) at ${this.path}`, { retryable: true, detail: { reason: NOT_SENT } })
    }
    return this.send(op, fields, timeoutMs)
  }

  connect(): Promise<boolean> {
    if (this.ready) return Promise.resolve(true)
    if (this.closed) return Promise.resolve(false)
    return this.connecting ??= new Promise<boolean>(done => {
      let buffer = ''
      const socket = createConnection(this.path)
      const giveUp = setTimeout(() => socket.destroy(new Error('connect timed out')), this.connectTimeoutMs)
      const fail = (message: string) => {
        clearTimeout(giveUp)
        if (this.socket !== socket) return
        const was = this.ready
        this.socket = undefined
        this.ready = false
        this.error = message
        this.connecting = undefined
        this.log(`helper ${was ? 'disconnected' : 'unavailable'}: ${message}`)
        this.failAll('unavailable', `${WENT_AWAY}: ${message}`)
        // The helper ends what a client holds when its connection ends, and one that was started again holds
        // nothing. Listeners are told, so that what they had announced on that connection is announced again.
        // A port its owner closed has lost nothing.
        if (was && !this.closed) for (const l of this.events) l({ event: CONNECTION_LOST })
        done(false)
      }
      this.socket = socket
      socket.setEncoding('utf8')
      socket.on('error', e => fail((e as NodeJS.ErrnoException).code ?? e.message))
      socket.on('close', () => fail('closed'))
      socket.on('data', chunk => {
        buffer += chunk
        if (buffer.length > MAX_LINE) { socket.destroy(new Error('line too long')); return }
        for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
          const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1)
          if (line.trim()) this.receive(line)
        }
      })
      socket.on('connect', () => {
        this.send('hello', { version: HELPER_PROTOCOL_VERSION }, this.connectTimeoutMs).then(hello => {
          clearTimeout(giveUp)
          this.ready = true
          this.hello = helperHello(hello)
          this.error = undefined
          this.connecting = undefined
          // A one-shot CLI must be able to exit with the connection idle.
          socket.unref()
          done(true)
        }, e => { socket.destroy(); fail(`hello failed: ${(e as Error).message}`) })
      })
    })
  }

  private send(op: string, fields: Record<string, unknown>, timeoutMs: number): Promise<HelperReply> {
    const socket = this.socket
    if (!socket) return Promise.reject(new ScreenRefusal('unavailable', NOT_CONNECTED, { retryable: true, detail: { reason: NOT_SENT } }))
    const id = ++this.next
    const line = JSON.stringify({ ...fields, id, op }) + '\n'
    // Match the native socket's request limit before an oversized write can drop the connection.
    if (op === 'clipboard' && Buffer.byteLength(line) > 4 * 1024 * 1024) {
      return Promise.reject(new ScreenRefusal('bad_request', 'Clipboard request exceeds 4 MiB', {
        detail: { clipboardCode: 'tooLarge', restoration: 'unchanged' },
      }))
    }
    return new Promise((resolve, reject) => {
      socket.ref()
      const settle = () => { this.pending.delete(id); clearTimeout(timer); if (!this.pending.size) socket.unref() }
      const input = inputOp(op, fields)
      const sent: Sent = { op, ...(input ? { input } : {}), ...(isScroll(op, fields) ? { scroll: true } : {}) }
      // An op that delivers input goes by the words its caller knows, not by its name on the wire.
      const name = input ? `the ${input[0]}` : op
      const timer = setTimeout(() => { settle(); reject(unanswered(sent, 'timeout', `Clara Screen did not answer ${name} within ${Math.round(timeoutMs / 1000)} s`)) }, timeoutMs)
      this.pending.set(id, { ...sent, resolve: v => { settle(); resolve(v) }, reject: e => { settle(); reject(e) }, timer })
      // A line written with nothing ahead of it is one write of its own, and the callback gets an error only when that
      // write did not finish: the helper had already gone (EPIPE), or the socket was destroyed first. The helper runs
      // complete lines only, so this request was never taken and is safe to send again, whatever it does. The callback
      // is called before the socket reports the error. A line queued behind another may go out in one write with its
      // neighbours, and that write's error does not say which of them arrived whole: it is left to `failAll()`.
      const alone = socket.writableLength === 0
      socket.write(line, error => {
        if (error && alone) this.pending.get(id)?.reject(new ScreenRefusal('unavailable', `${WENT_AWAY} before ${name} was sent (${(error as NodeJS.ErrnoException).code ?? error.message})`, { retryable: true, detail: { reason: NOT_SENT } }))
      })
    })
  }

  private receive(line: string): void {
    let message: HelperReply
    try { message = JSON.parse(line) } catch { this.log('the helper sent a line that is not JSON'); return }
    if (typeof message.event === 'string') {
      if (message.event === 'grants' && this.hello) this.hello = { ...this.hello, grants: { ax: Boolean(message.ax), screen: Boolean(message.screen) } }
      if ((message.event === 'locked' || message.event === 'unlocked') && this.hello) this.hello = { ...this.hello, locked: message.event === 'locked' }
      if ((message.event === 'stop_key' || message.event === 'armed') && this.hello) this.hello = { ...this.hello, armed: message.event === 'armed' && message.armed !== false }
      for (const l of this.events) l(message as HelperEvent)
      return
    }
    const pending = this.pending.get(message.id)
    if (!pending) return
    if (message.ok === false) pending.reject(refusalFromHelper(message))
    else pending.resolve(message)
  }

  private failAll(code: ScreenErrorCode, message: string): void {
    for (const p of [...this.pending.values()]) p.reject(unanswered(p, code, message))
  }
}

/** A helper that is switched off: every call says so. For hosts and tests that must never reach a real screen. */
export class OffHelperPort implements HelperPort {
  private why: string
  constructor(why = 'the Clara Screen helper is switched off for this process') { this.why = why }
  request(): Promise<HelperReply> { return Promise.reject(new ScreenRefusal('unavailable', this.why)) }
  onEvent(): () => void { return () => {} }
  connect(): Promise<boolean> { return Promise.resolve(false) }
  state(): HelperState { return { connected: false, socket: 'off', error: this.why } }
}

// Typed ops

export interface CaptureOptions {
  window?: number; display?: number; out?: string; edge?: number; quality?: number; annotate?: boolean; maxBytes?: number
  /** Only this part of the window, in window points from its top left. A helper that cannot crop sends the whole window, and its reply says so by its frame. */
  rect?: Frame
  /** Calling agent identity, used by the helper to refresh active cursor liveness on reads. */
  agent?: { id: string; name: string; colour?: string }
  /**
   * The picture is one taken after an act. Where the helper chooses its file (no `out`), it names such a picture
   * apart from a look and keeps only the newest of that kind in its folder, so no look is ever removed to make room
   * for one. A helper from before this takes no notice of the word.
   */
  after?: boolean
}
export interface CaptureReply {
  path: string
  size: { width: number; height: number }
  scale: number
  frame: Frame
  window?: number
  windowFrame?: Frame
  display?: number
  generation?: number
  ax?: string
  /** The longest side the helper allowed, when it says so. */
  edge?: number
  /** True when the helper held the image below the edge asked for. */
  clamped?: boolean
  /** The part of the window the helper cut out, in window points, when it honoured `rect`. */
  rect?: Frame
  raw: HelperReply
}
export interface HelperReadTextOptions {
  window: number
  /** Only this part of the window, in window points from its top left. */
  rect?: Frame
  /** Languages to expect besides the Latin and Cyrillic a read takes anyway, most likely first, as the recognizer names them (`ja-JP`). */
  languages?: string[]
  /** Calling agent identity, used by the helper to refresh active cursor liveness on reads. */
  agent?: { id: string; name: string; colour?: string }
}
/** One line of recognized text: what it says and its box in window points from the window's top left. */
export type TextRow = [text: string, x: number, y: number, width: number, height: number]
export interface HelperReadTextReply {
  window: number
  /** The part of the window that was read, in window points. */
  rect: Frame
  /** Pixels per point of the picture the text was read from. */
  scale: number
  /** In reading order: rows from the top, and from the left within a row. */
  lines: TextRow[]
  /** How many rows the helper sent that were not a text and the four numbers of its box. They are left out of `lines`. */
  dropped: number
  generation?: number
  raw: HelperReply
}
export interface AxTreeOptions {
  window: number
  menubar?: boolean
  query?: string
  role?: string
  exactName?: string
  ref?: string
  skeleton?: boolean
  /**
   * More of every label and value than the listing width, from the bytes the listing leaves under `maxBytes`: the
   * same elements are listed. Refused for a helper whose hello lacks `capabilities.ax_full_text`.
   */
  full?: boolean
  /**
   * On a `query` read, follow a text the line cut with the part of it around the match (`match="…"`). For a read an
   * agent makes to look at the lines. Never set by a lookup that takes a name from them: unasked, the helper lists
   * each text from its start, as it always has. A helper from before it lists the same lines without the part.
   */
  excerpt?: boolean
  /**
   * Read past the visible part of the window: what is below the fold of a page or scrolled out of a table is listed
   * too, each such line marked `offscreen`, within `maxBytes`. Refused for a helper whose hello lacks `capabilities.ax_offscreen`.
   */
  offscreen?: boolean
  /** `web`: only what is inside the web page of a browser window, not its toolbar and tabs. Refused for a helper whose hello lacks `capabilities.ax_web_scope`. */
  in?: 'web'
  /** Scope matches to a card, row, or dialog matching this text. Refused for a helper whose hello lacks `capabilities.ax_within`. */
  within?: string
  /** Optional container role paired with `within` (for example `dialog` or `row`). */
  withinRole?: string
  inline?: boolean
  fresh?: boolean
  /** Refuses a helper that cannot say whether a page is loading (`capabilities.ax_loading`): the wait would spend its whole budget on it. */
  loaded?: boolean
  maxBytes?: number
  maxDepth?: number
  /**
   * How long the helper may walk the tree, in milliseconds, where the six seconds a read has are too long to wait:
   * at the end of that time it answers with what it has read, marked `timed_out`. A helper whose hello lacks
   * `capabilities.ax_max_ms` does not read it and takes the time it takes: whoever cannot wait stops waiting.
   */
  maxMs?: number
  /** Calling agent identity, used by the helper to refresh active cursor liveness on reads. */
  agent?: { id: string; name: string; colour?: string }
}
/**
 * Why the page of a Chromium browser's or an Electron app's window is not in a read of the window. Such an app
 * builds a page's accessibility tree only while it has been asked to, and builds none for a window that is not
 * showing.
 *
 * `page_asked`, `retryable: true`: the app had stopped giving its pages. The helper asked it again and waited, and
 * the page had not come when the wait ended: the same read may find it. The helper says the same of a window that
 * an earlier look found without its page and that is showing now: a page takes seconds to come into the tree then,
 * and until it is there, or has had eight seconds to come, a read that lists none says that one may be on its way.
 * `page_hidden`, `retryable: false`: the app is giving its pages and the window is not showing, covered by the
 * windows in `occludedBy` or not on screen at all. The same read would find the same: show part of the window, for
 * which a move is enough, or read the page over DevTools.
 *
 * A read says no other. The refusal of text that names no element (`detail.noPage`) has one more:
 * `page_unknown`, `retryable: false`: the window is not showing, and the helper's look for a page could not see
 * all of the window's tree and found no page under the middle of the window, so it does not know whether the page
 * is in the tree. Show part of the window, or read the window and send the text to the field by its ref.
 */
export interface NoPage { reason: string; retryable: boolean; occludedBy?: number[] }
/**
 * Why a read has no page in it, in words for a refusal or for a check that such a read leaves open, with the way on
 * where it is the same for every caller. No full stop at its end. A reason this version does not know is named as
 * it came.
 */
export function withoutPage(noPage: NoPage): string {
  if (noPage.reason === 'page_asked') return 'the app had stopped giving its pages to accessibility and was asked for them again, or the window is showing after an earlier look found it without its page, and the page had not come into the tree when the read ended'
  if (noPage.reason !== 'page_hidden') return `the helper gives ${noPage.reason} as the reason`
  const covers = noPage.occludedBy?.length ? ` (covered by window${noPage.occludedBy.length > 1 ? 's' : ''} ${noPage.occludedBy.join(', ')})` : ''
  return `the window is not showing${covers}, and the app builds no accessibility tree for a page then: show part of the window, or read the page over DevTools`
}
export interface AxTreeReply {
  text: string; refs: number; generation?: number; truncated: boolean; uniqueRef?: string; window: number
  /** Labels and values the text shows only in part, when the helper counts them. */
  clipped?: number
  /** Elements and rows outside the visible part of the window that the read did not go into, when there are any and the helper counts them. A floor: each may hold more. */
  offscreen?: number
  /**
   * On a read of the menu bar: the dialog of the app that a press on one of its commands would be held back for, as
   * things stand. A helper up to 0.2.3 names none. One whose hello says `capabilities.ax_menubar_dialog` looks for
   * one on every such read, so none named is none there. The helpers from 0.2.4 on that do not say it look as
   * well, and a reply of theirs that names no dialog cannot be told from one of 0.2.3.
   */
  blockedBy?: BlockedBy
  /**
   * On a read of the menu bar: the ref of the item the helper kept shut as the Apple menu, by its title or by
   * standing first in the bar, where macOS puts the Apple menu whatever it is titled. A helper from before the
   * place was asked names none, and the title "Apple" is then all there is to know the menu by.
   */
  appleMenu?: string
  /**
   * On a whole-window read of a Chromium or Electron app's window: the read has no page in it, and why. The text
   * ends with a line that says the same, where the line fits in `maxBytes`. The read is whole all the same
   * (`truncated` is about what a limit left out), so a name on the page that it does not find is not shown to be
   * absent. An older helper never says it.
   */
  noPage?: NoPage
  /** Sanitized URL of the window's active web area, when available. */
  url?: string
  /** Whether the page in the window says that it is still loading. Left out where no page was read or it did not say, and by a helper whose hello lacks `capabilities.ax_loading`. */
  loading?: boolean
  raw: HelperReply
}
export interface LeaseSetOptions {
  lease: string
  agent: Pick<Caller, 'id' | 'name' | 'colour'>
  window?: number
  foreground?: boolean
  expires?: number
  /** Foreground only: whether the helper asks the person before it hands the foreground over. Unset leaves it to the helper. */
  promptForeground?: boolean
  /** Why the foreground is wanted, for the person reading the prompt: `drag in PhotoCraft`. */
  reason?: string
}
export interface StreamStartOptions { window: number; fps?: number; edge?: number; quality?: number; idleMs?: number; roi?: Frame }
export interface PointerStepOptions {
  window: number
  /** The foreground lease's id: the helper keys a live pointer by it, and releases it when that lease ends. */
  lease: string
  /** Window points from the window's top left. */
  x: number; y: number
  left: boolean; right: boolean
  /** Scroll in lines, positive down. */
  scrollDy?: number
}
export interface PointerStepReply { tookFocus?: boolean; effect?: ActEffect; raw: HelperReply }
export interface StreamInfo { stream: string; window: number; frame: Frame; width: number; height: number; fps: number; roi?: Frame; fullStreamSize?: Size }
export interface StreamFrameOptions {
  afterSeq?: number
  timeoutMs?: number
  cursor?: { x: number; y: number }
  /** A rect of the frame in its own pixels, top left origin. The cursor is drawn first, then the frame is cut to it. */
  crop?: CaptureRect
}
export interface StreamFrame { stream: string; seq: number; sourceSeq?: number; frameAgeMs?: number; tsMs: number; width: number; height: number; jpeg: Uint8Array }

const defined = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
const frameOf = (raw: any): Frame => ({ x: Number(raw?.x ?? 0), y: Number(raw?.y ?? 0), width: Number(raw?.width ?? raw?.w ?? 0), height: Number(raw?.height ?? raw?.h ?? 0) })

export function windowFromHelper(raw: HelperReply): WindowInfo & { heldBy?: string } {
  return {
    window: Number(raw.window), frame: frameOf(raw.frame),
    ...(typeof raw.pid === 'number' ? { pid: raw.pid } : {}),
    ...(typeof raw.bundle === 'string' && raw.bundle ? { bundle: raw.bundle } : {}),
    ...(typeof raw.app === 'string' ? { app: raw.app } : {}),
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    ...(typeof raw.display === 'number' ? { display: raw.display } : {}),
    ...(typeof raw.minimized === 'boolean' ? { minimized: raw.minimized } : {}),
    ...(typeof (raw.onscreen ?? raw.onScreen) === 'boolean' ? { onScreen: Boolean(raw.onscreen ?? raw.onScreen) } : {}),
    ...(typeof raw.generation === 'number' ? { generation: raw.generation } : {}),
    ...(typeof raw.system_chrome === 'boolean' ? { systemChrome: raw.system_chrome } : {}),
    ...(typeof raw.layer === 'number' && raw.layer !== 0 ? { layer: raw.layer } : {}),
    ...(typeof raw.front === 'boolean' ? { front: raw.front } : {}),
    ...(typeof raw.held_by === 'string' ? { heldBy: raw.held_by } : {}),
    ...(typeof raw.panel_for === 'string' && raw.panel_for ? { panelFor: raw.panel_for } : {}),
  }
}

/** How long the helper is given to open a page: it may wait for a person to answer macOS's question, and for a busy browser. */
const OPEN_URL_MS = 60_000
/**
 * The mark the helper lists on a window an agent opened itself (`opened_by`): the SHA-256 of the agent's id, in
 * hexadecimal (`WindowLedger.mark` in the helper). An id is free text from the agent's own client and a list of
 * windows is read by every client, so the list carries the mark and never the id: a client tells its own caller's
 * windows by it, exactly, and reads nothing of another's. A shortened id, as `held_by` lists one, would make two
 * long ids one.
 */
export const openerMark = (callerId: string): string => createHash('sha256').update(callerId, 'utf8').digest('hex')
export interface BrowserInfo {
  /** `safari` or `chromium`: which scripting dictionary the browser has. */
  family: string
  running: boolean
  pid?: number
  /** False while a browser that was just started has not finished starting. */
  launched?: boolean
}
export interface OpenTabInfo {
  index: number
  count?: number
  url?: string
  title?: string
  selected: boolean
}
export interface OpenUrlOptions {
  bundle: string
  /** The address as the browser is given it. */
  url: string
  agent: { id: string; name: string; colour?: string }
  /** How many windows of its own the caller may have open. */
  cap?: number
  /** Whether the page may go into a window the caller has already in that browser. Default true. */
  reuse?: boolean
  /** Open the URL in a new tab of an existing browser window instead of spawning a new window. */
  newTab?: boolean
  /** Explicit existing window ID to open the new tab in (goes with `newTab: true`). */
  window?: number
  /** The browser is about to be brought forward: its front window is not put back, and a person who is using it does not hold the call back. */
  activate?: boolean
  /**
   * The token of the caller's launch watch (`watchLaunch`). The helper arms the watch anew under it right before
   * it asks the browser for anything that may bring the browser forward, so that what the watch sees is told to
   * whoever listens under that token, however long the open waited first.
   */
  launch?: string
}
export interface OpenUrlReply {
  window: WindowInfo & { heldBy?: string }
  reused: boolean
  newTab?: true
  tab?: OpenTabInfo
  family?: string
  /**
   * Whether the window that was the browser's front one is its front one again. Missing when there was none to put
   * back. False also for a browser that is not the app in front: its windows are left in the order they have.
   * False says nothing of where the browser is among the apps: `cameForward` and the window's `front` do.
   */
  frontRestored?: boolean
  /**
   * An agent holds the foreground, so the helper's watch stands down, and the browser is the app in front now,
   * with the new window in front of its others, though another app was when it was asked for the window: it came
   * forward as it made the window, or somebody brought it forward in that moment. Nothing was put back. A helper
   * up to 0.5.0 does not say it.
   */
  cameForward?: true
  /** The window is wholly covered by the windows in `occludedBy`. */
  occluded?: true
  occludedBy?: number[]
}

export interface HelperClientOptions {
  /** Whether macOS's own windows (menu bar extras, the Dock, Control Center) are listed and driven. Default true. */
  systemChrome?: boolean
}

/**
 * Names and types for the helper's ops. `hiddenBundles` rides on every request so capture can exclude those apps,
 * and `visibleBundles` with it: the app rules that keep an app visible inside a hidden family. The helper judges a
 * request by the two lists it carries and keeps neither for the next one. Its built-in list is a floor: an app on
 * it is hidden whatever these say.
 * `systemChrome` is on unless someone switches it off, and only then does a request say so (`system_chrome: false`).
 */
export class HelperClient {
  readonly port: HelperPort
  hiddenBundles: string[] = []
  visibleBundles: string[] = []
  systemChrome: boolean
  /** What `lease_clear` said beside its answer, by lease, until `handbackNote` reads it. */
  private handbackNotes = new Map<string, string>()
  /**
   * The mark of the caller that opened a window itself (`open_url`), by window, as the helper last said
   * (`openerMark`). Kept beside the windows and never on them: a listing is kept for the next caller too, and whose
   * a window is depends on who asks.
   */
  private openers = new Map<number, string>()
  /** Helpers that said they keep a front watch and then refused one, by what their hello said they can do. */
  private noFrontWatch = new WeakSet<object>()
  /** The front watches of this client that have not been read, with the caller each is for. */
  private unreadFronts = new Map<string, string>()
  /**
   * Asked before an act whose text may go by keys, with the time those keys may take (`keysMs`): whoever told the
   * helper about the act's lease has it last that long there, and the foreground lease too for an act in front.
   * The helper ends input under a lease that has run out, at the next key, and a session tells it about a lease
   * for a minute at a time.
   */
  keepLease?: (lease: string, keysMs: number, foreground: boolean) => Promise<void>
  constructor(port: HelperPort, options: HelperClientOptions = {}) { this.port = port; this.systemChrome = options.systemChrome !== false }

  request(op: string, fields: Record<string, unknown> = {}, timeoutMs?: number): Promise<HelperReply> {
    const extra = { ...(this.hiddenBundles.length ? { hidden_bundles: this.hiddenBundles } : {}), ...(this.visibleBundles.length ? { visible_bundles: this.visibleBundles } : {}), ...(this.systemChrome === false ? { system_chrome: false } : {}) }
    return this.port.request(op, Object.keys(extra).length ? { ...fields, ...extra } : fields, timeoutMs)
  }

  /** The hello the connection was opened with, refreshed by pushed grant and lock events. */
  async hello(): Promise<HelperHello> {
    const state = this.port.state()
    if (state.connected && state.hello) return helperHello(state.hello)
    if (this.port.connect && await this.port.connect()) { const hello = this.port.state().hello; if (hello) return helperHello(hello) }
    return helperHello(await this.port.request('hello', { version: HELPER_PROTOCOL_VERSION }, 5_000))
  }

  /** `timeoutMs`: how long the list is waited for, where a caller has less time for it than a request has. */
  async windows(options: { app?: string; ownerBundle?: string; onScreenOnly?: boolean; agent?: { id: string; name: string; colour?: string }; timeoutMs?: number } = {}): Promise<(WindowInfo & { heldBy?: string })[]> {
    const agent = options.agent ? { id: options.agent.id, name: options.agent.name, colour: options.agent.colour ?? '' } : undefined
    const reply = await this.request('windows', defined({ app: options.app, owner_bundle: options.ownerBundle, on_screen_only: options.onScreenOnly, agent }), options.timeoutMs)
    // A list of every window says of each whose it is: what was kept of a window that is no longer listed goes.
    if (!options.app && !options.ownerBundle && !options.onScreenOnly) this.openers.clear()
    return (Array.isArray(reply.windows) ? reply.windows : []).map(raw => this.windowTold(raw))
  }

  /** One window as the helper told of it (`windows`, `window_info`, `open_url`), with who opened it kept for `opened`. */
  windowTold(raw: HelperReply): WindowInfo & { heldBy?: string } {
    const info = windowFromHelper(raw)
    if (typeof raw.opened_by === 'string' && raw.opened_by) this.openers.set(info.window, raw.opened_by)
    else this.openers.delete(info.window)
    return info
  }

  /** Whether this caller opened the window itself (`open_url`), as the helper last said of it. */
  opened(window: number, caller: string): boolean { const mark = this.openers.get(window); return mark !== undefined && mark === openerMark(caller) }

  /**
   * Refuses when the helper cannot open a page: one from before `open_url`, which would answer `unknown op`, is
   * `unavailable` with `detail.reason: "open_url_unsupported"`, and one that is not there refuses as it does any call.
   */
  async requireOpenUrl(): Promise<void> {
    const hello = await this.hello()
    if (hello.capabilities?.open_url === true) return
    throw new ScreenRefusal('unavailable', `the running Clara Screen helper${hello.helper_version ? ` (${hello.helper_version})` : ''} is older than open with a url: update the app`, {
      retryable: false, detail: { reason: 'open_url_unsupported', ...(hello.helper_version ? { helperVersion: hello.helper_version } : {}) },
    })
  }

  async requireOpenUrlTab(): Promise<void> {
    await this.requireOpenUrl()
    const hello = await this.hello()
    if (hello.capabilities?.open_url_tab === true) return
    throw new ScreenRefusal('unavailable', `the running Clara Screen helper${hello.helper_version ? ` (${hello.helper_version})` : ''} is older than open with newTab: update the app`, {
      retryable: false, detail: { reason: 'open_tab_unsupported', ...(hello.helper_version ? { helperVersion: hello.helper_version } : {}) },
    })
  }

  /**
   * Whether an app is a browser a page can be opened in, and whether it runs. Nothing is sent to the browser. One
   * that is not is refused `unavailable` with `detail.reason: "browser_unsupported"`, and the refusal names the
   * browsers that work.
   */
  async browserInfo(bundle: string): Promise<BrowserInfo> {
    await this.requireOpenUrl()
    const reply = await this.request('browser_info', { bundle })
    return {
      family: String(reply.family ?? ''), running: reply.running === true,
      ...(typeof reply.pid === 'number' ? { pid: reply.pid } : {}),
      ...(typeof reply.launched === 'boolean' ? { launched: reply.launched } : {}),
    }
  }

  /**
   * Asked before a person is asked to approve a page: the helper refuses when an agent that holds the foreground
   * holds the page back as things are, by the rule `openUrl` refuses it by (`not_leased` with `detail.reason:
   * "foreground_held"` and the holder), so that nobody is asked to approve what the hold refuses. Nothing is asked
   * of the browser, of macOS or of a person, and nothing is opened. `app` is the name the refusal says for a
   * browser that is not running.
   *
   * A helper whose hello does not say `capabilities.open_url_guard`, as one up to 0.5.0 does not, is not asked: the
   * page is then refused where it was, by `openUrl`, after the person was asked.
   */
  async openUrlGuard(options: { bundle: string; app: string; agent: Caller; reuse?: boolean; newTab?: boolean; window?: number; activate?: boolean }): Promise<void> {
    if (this.port.state().hello?.capabilities?.open_url_guard !== true) return
    await this.request('open_url_guard', defined({
      bundle: options.bundle, app: options.app, agent: { id: options.agent.id, name: options.agent.name },
      reuse: options.reuse, new_tab: options.newTab || undefined, window: options.window, activate: options.activate || undefined,
    }))
  }

  /**
   * Asked right before an app is started for a caller without being brought forward: the helper refuses when the
   * start may not go ahead now, and nothing is to be started then. It refuses while an agent holds the foreground
   * (`not_leased` with `detail.reason: "foreground_held"` and the holder), since nothing watches for an app that
   * comes forward under a hold, and for a `page` in a Chromium-family browser while the person is using the Mac
   * (`user_active`), since the window that browser is asked for next would be refused. An app that runs already
   * is not started, and is not refused. The helper starts nothing and sends the app nothing.
   *
   * For a page in a browser that is not running it is asked a first time before a person is asked to approve the
   * page, so that nobody is asked about a browser that would not be started. The answer right before the start is
   * the one that counts.
   *
   * A helper whose hello does not say `capabilities.launch_guard`, as one up to 0.5.0 does not, is not asked: the
   * start goes ahead as it did.
   */
  async launchGuard(bundle: string, caller: Caller, options: { app: string; page?: boolean }): Promise<void> {
    if (this.port.state().hello?.capabilities?.launch_guard !== true) return
    await this.request('launch_guard', { bundle, app: options.app, agent: { id: caller.id, name: caller.name }, ...(options.page ? { page: true } : {}) })
  }

  /**
   * Opens a web address in a browser window of the caller's own, or sends a window it has there to the address.
   * The helper settles macOS's permission to control the browser before it sends the browser anything, tells the
   * new window from the browser's others for certain or refuses (`open_url_unconfirmed`), and records the window as
   * the caller's. The address is judged by whoever calls this: the helper takes any http or https address.
   */
  async openUrl(options: OpenUrlOptions): Promise<OpenUrlReply> {
    if (options.newTab) await this.requireOpenUrlTab()
    else await this.requireOpenUrl()
    const agent = { id: options.agent.id, name: options.agent.name, colour: options.agent.colour ?? '' }
    const reply = await this.request('open_url', defined({
      bundle: options.bundle, url: options.url, agent, cap: options.cap, reuse: options.reuse,
      new_tab: options.newTab || undefined, window: options.window, activate: options.activate || undefined, launch: options.launch,
    }), OPEN_URL_MS)
    if (!reply.window || typeof reply.window !== 'object') throw new ScreenRefusal('unavailable', 'the helper answered an open without the window', { retryable: false, detail: { reason: 'delivery_unknown', op: 'open_url' } })
    const rawTab = reply.tab && typeof reply.tab === 'object' ? reply.tab as Record<string, unknown> : undefined
    const tab: OpenTabInfo | undefined = rawTab && typeof rawTab.index === 'number' ? {
      index: rawTab.index,
      selected: rawTab.selected === true,
      ...(typeof rawTab.count === 'number' ? { count: rawTab.count } : {}),
      ...(typeof rawTab.url === 'string' && rawTab.url ? { url: rawTab.url } : {}),
      ...(typeof rawTab.title === 'string' && rawTab.title ? { title: rawTab.title } : {}),
    } : undefined
    return {
      window: this.windowTold(reply.window), reused: reply.reused === true,
      ...(reply.new_tab === true ? { newTab: true as const } : {}),
      ...(tab ? { tab } : {}),
      ...(typeof reply.family === 'string' ? { family: reply.family } : {}),
      ...(typeof reply.front_restored === 'boolean' ? { frontRestored: reply.front_restored } : {}),
      ...(reply.came_forward === true ? { cameForward: true as const } : {}),
      ...(reply.occluded === true ? { occluded: true as const, occludedBy: Array.isArray(reply.occludedBy) ? reply.occludedBy.filter((n: unknown) => typeof n === 'number') : [] } : {}),
    }
  }

  /** A menu-only app may activate without ever appearing in the window list. */
  async watchLaunch(bundle: string, caller: Caller) {
    if (this.port.state().hello?.capabilities?.watch_launch !== true) return
    const launch = randomUUID()
    await this.request('watch_launch', { launch, bundle, agent: { id: caller.id, name: caller.name } })
    let focusRestored: boolean | undefined
    const unsubscribe = this.port.onEvent(event => {
      if (event.event === 'took_focus' && event.launch === launch && !event.user_input && typeof event.restored === 'boolean') {
        focusRestored = event.restored
      }
    })
    return {
      /** What the helper's events about this watch are told by. An open of a page hands it on (`OpenUrlOptions.launch`). */
      token: launch,
      // Events go out before the reply. Keep the helper's bounded watch running after a fast open.
      check: async () => {
        if (focusRestored === undefined) await this.request('watch_launch', { launch })
        return focusRestored
      },
      cancel: () => this.request('watch_launch', { launch, cancel: true }).catch(() => undefined),
      [Symbol.dispose]: unsubscribe,
    }
  }

  /**
   * Asks the helper to watch the front while an act reaches the app of `window` past it, as a page act over
   * DevTools reaches a browser. The helper alone sees which app is in front and what the person does: it looks
   * while the act runs, hands the front back to where the person was, and says what it found when it is read.
   * After the read it looks for two seconds more, and `late` hears what it finds then. Until the read, the helper
   * is told every `FRONT_RENEW_MS` that the act is still running: it hands back only for an act that is.
   *
   * Nothing is asked of a helper that is not connected, or that does not say it keeps such a watch, as an older one
   * does not: the act goes on as it always did. One that says it does and then refuses is not asked again over the
   * same connection. An act never fails for its watch.
   */
  async watchFront(window: number, caller: Caller, late: (found: { focusRestored: boolean }) => void): Promise<FrontWatch | undefined> {
    const state = this.port.state()
    const can = state.connected ? state.hello?.capabilities : undefined
    // `watch_front_window`: the helper watches for the process that owns the act's window. One that watches by
    // bundle id, as 0.3.2 to 0.4.0 do, would also hand the front back from the person's own browser: not asked.
    if (!can || can.watch_front_window !== true || this.noFrontWatch.has(can)) return undefined
    const watch = randomUUID()
    try {
      await this.request('watch_front', { watch, window, agent: { id: caller.id, name: caller.name } }, FRONT_WATCH_MS)
    } catch (error) {
      // A refusal is the helper's answer about itself. A request that was lost says nothing about it.
      if (error instanceof ScreenRefusal && error.detail?.helper === true) this.noFrontWatch.add(can)
      return undefined
    }
    this.unreadFronts.set(watch, caller.id)
    // The act is still running: said until the watch is read. Never a reason for a one-shot command to stay alive.
    let said = 0
    const renew = setInterval(() => {
      // A watch that nobody reads, as when its act threw before its reply, is not spoken for for ever.
      if ((said += 1) * FRONT_RENEW_MS > FRONT_UNREAD_MS) { clearInterval(renew); this.unreadFronts.delete(watch); return }
      void this.request('watch_front', { watch, renew: true }, FRONT_WATCH_MS).catch(() => {})
    }, FRONT_RENEW_MS)
    renew.unref()
    return {
      read: async byAct => {
        clearInterval(renew)
        // The helper can emit a hand-back between reading the watch and writing its reply.
        // Subscribe first and fold those events into this act, never its next one.
        let reading = true
        let during: FrontTaken | undefined
        const unsubscribe = this.port.onEvent(event => {
          if (event.event !== 'took_focus' || event.user_input || typeof event.restored !== 'boolean') return
          if (!Array.isArray(event.watches) || !event.watches.includes(watch)) return
          if (reading) during = { tookFocus: true, focusRestored: event.restored, ...(!event.restored && typeof event.note === 'string' ? { focusNote: event.note } : {}) }
          // One hand-back answers every watch for the app. When it also names a watch of this caller that has not
          // been read, the reply of that act tells it: said here too it would be told twice.
          else if (!event.watches.some((other: unknown) => typeof other === 'string' && other !== watch && this.unreadFronts.get(other) === caller.id)) late({ focusRestored: event.restored })
        })
        try {
          const reply = await this.request('watch_front', { watch, ...(byAct ? { by_act: true } : {}) }, FRONT_WATCH_MS)
          const note = !reply.focus_restored && typeof reply.focus_note === 'string' ? { focusNote: reply.focus_note } : {}
          return during ?? (reply.took_focus === true && typeof reply.focus_restored === 'boolean' ? { tookFocus: true, focusRestored: reply.focus_restored, ...note } : undefined)
        } catch {
          return during
        } finally {
          reading = false
          this.unreadFronts.delete(watch)
          // Never a reason for a one-shot command to stay alive.
          setTimeout(unsubscribe, FRONT_TAIL_MS).unref()
        }
      },
    }
  }

  async displays(): Promise<DisplayInfo[]> {
    const hello = await this.hello()
    return (Array.isArray(hello.displays) ? hello.displays : []).map((d: any) => ({
      display: Number(d.display ?? d.id ?? 0), frame: frameOf(d.frame), scale: Number(d.scale ?? 1), ...(d.main ? { main: true } : {}),
    }))
  }

  async capture(options: CaptureOptions): Promise<CaptureReply> {
    const target = options.window !== undefined ? { window: options.window } : { display: options.display ?? 0 }
    const agent = options.agent ? { id: options.agent.id, name: options.agent.name, colour: options.agent.colour ?? '' } : undefined
    const reply = await this.request('capture', defined({ target, out: options.out, edge: options.edge, quality: options.quality, annotate: options.annotate, max_bytes: options.maxBytes, rect: options.rect, agent, after: options.after ? true : undefined }))
    return {
      path: String(reply.path), size: { width: Number(reply.size?.width ?? 0), height: Number(reply.size?.height ?? 0) }, scale: Number(reply.scale ?? 1),
      frame: frameOf(reply.frame),
      ...(typeof reply.window === 'number' ? { window: reply.window } : {}),
      ...(reply.window_frame ? { windowFrame: frameOf(reply.window_frame) } : {}),
      ...(typeof reply.display === 'number' ? { display: reply.display } : {}),
      ...(typeof reply.generation === 'number' ? { generation: reply.generation } : {}),
      ...(typeof reply.ax === 'string' ? { ax: reply.ax } : {}),
      ...(typeof reply.edge === 'number' ? { edge: reply.edge } : {}),
      ...(typeof reply.clamped === 'boolean' ? { clamped: reply.clamped } : {}),
      ...(reply.rect && typeof reply.rect === 'object' ? { rect: frameOf(reply.rect) } : {}),
      raw: reply,
    }
  }

  /**
   * The text drawn in a window, recognized on the Mac from a picture the helper takes and keeps in memory. A helper
   * from before the op refuses with `bad_request: unknown op`.
   */
  async readText(options: HelperReadTextOptions): Promise<HelperReadTextReply> {
    const agent = options.agent ? { id: options.agent.id, name: options.agent.name, colour: options.agent.colour ?? '' } : undefined
    const reply = await this.request('read_text', defined({ window: options.window, rect: options.rect, languages: options.languages, agent }))
    const lines: TextRow[] = []
    let dropped = 0
    for (const row of Array.isArray(reply.lines) ? reply.lines : []) {
      // A row that is not a text and the four numbers of its box is dropped, never guessed at, and counted so the
      // caller hears of it. What the helper sends after the box (the recognizer's confidence) is not passed on: it is
      // 1 for nearly every line, right or wrong.
      if (Array.isArray(row) && row.length >= 5 && typeof row[0] === 'string' && row.slice(1, 5).every(n => typeof n === 'number' && Number.isFinite(n))) lines.push(row.slice(0, 5) as TextRow)
      else dropped++
    }
    return {
      window: Number(reply.window ?? options.window), rect: frameOf(reply.rect), scale: Number(reply.scale ?? 1), lines, dropped,
      ...(typeof reply.generation === 'number' ? { generation: reply.generation } : {}),
      raw: reply,
    }
  }

  async axTree(options: AxTreeOptions): Promise<AxTreeReply> {
    const agent = options.agent ? { id: options.agent.id, name: options.agent.name, colour: options.agent.colour ?? '' } : undefined
    // A helper reads only the fields it knows. One from before a field would answer as if it had not been sent, and
    // its reply would pass for what was asked: cut lines for whole ones, the visible part for all of it, the window for its page.
    const asked: [unknown, string, string, string][] = [
      [options.full, 'ax_full_text', 'full', 'would cut long labels and values all the same. Read one element by ref for its whole text'],
      [options.offscreen, 'ax_offscreen', 'offscreen', 'would read only the visible part of the window all the same. Scroll and read again'],
      [options.in, 'ax_web_scope', 'in', 'would read the whole window all the same. Read the web area by its ref'],
      [options.loaded, 'ax_loading', 'loaded', 'cannot say whether a page is still loading. Wait for an element of the page instead'],
      [options.within || options.withinRole, 'ax_within', 'within', 'would search the whole window instead of the requested card or dialog'],
    ]
    for (const [value, capability, name, why] of asked) {
      if (!value) continue
      const hello = await this.hello()
      if (hello.capabilities?.[capability] === true) continue
      throw new ScreenRefusal('unavailable', `the running Clara Screen helper${hello.helper_version ? ` (${hello.helper_version})` : ''} is older than ${name} and ${why}, or update the app`, {
        retryable: false, detail: { reason: `${name}_unsupported`, ...(hello.helper_version ? { helperVersion: hello.helper_version } : {}) },
      })
    }
    const reply = await this.request('ax_tree', defined({
      window: options.window, menubar: options.menubar, query: options.query, role: options.role, exact_name: options.exactName, ref: options.ref,
      skeleton: options.skeleton, full: options.full, excerpt: options.excerpt || undefined, offscreen: options.offscreen, in: options.in,
      within: options.within, within_role: options.withinRole,
      inline: options.inline, fresh: options.fresh, max_bytes: options.maxBytes, max_depth: options.maxDepth, max_ms: options.maxMs, agent,
    }))
    // A menu bar can have unread hosts even when every row returned by the other hosts fit.
    const truncated = Boolean(reply.truncated) || Number(reply.status_hosts_skipped) > 0
    const blockedBy = options.menubar ? blockedByOf(reply.blocked_by) : undefined
    const appleMenu = options.menubar && typeof reply.apple_menu === 'string' && reply.apple_menu ? reply.apple_menu : undefined
    const noPage = noPageOf(reply.no_page)
    return {
      text: String(reply.text ?? ''), refs: Number(reply.refs ?? 0), truncated, window: Number(reply.window ?? options.window),
      ...(typeof reply.generation === 'number' ? { generation: reply.generation } : {}),
      ...(typeof reply.unique_ref === 'string' && !truncated ? { uniqueRef: reply.unique_ref } : {}),
      ...(typeof reply.clipped === 'number' ? { clipped: reply.clipped } : {}),
      ...(typeof reply.offscreen === 'number' && reply.offscreen > 0 ? { offscreen: reply.offscreen } : {}),
      ...(blockedBy ? { blockedBy } : {}),
      ...(appleMenu ? { appleMenu } : {}),
      ...(noPage ? { noPage } : {}),
      ...(typeof reply.url === 'string' && reply.url ? { url: reply.url } : {}),
      ...(typeof reply.loading === 'boolean' ? { loading: reply.loading } : {}),
      raw: reply,
    }
  }

  /**
   * How an act that may not paste (`paste: false`) goes to the helper that is running. One whose hello says
   * `act_no_paste` reads the field: it gets the act as asked and types where it would have pasted. A helper from
   * before the field would paste all the same, so it gets the act by a method under which no released helper
   * pastes: a `type` under `auto` goes as `event`, a `set_value` under `auto` as `ax` (the plain write, with no
   * repair). `ax` and `event` never paste and go as asked. `foreground` has no such stand-in: there such a helper
   * can paste a text of more than one character that holds an `@` or a letter outside ASCII and no Tab or Return
   * (a `set_value` only since `set_value_keys`). For that text nothing is sent, and the refusal says why and names
   * the ways that work (`reason: needs_clipboard`, not retryable); any other text goes as asked. Whether it would
   * paste is the helper's to see (a text control has the keyboard, the app has Edit > Paste, macOS lets it read
   * the pasteboard), so the host goes by the text alone and refuses some that would have been typed. The helper
   * counts characters where `length` counts units of two bytes, so the text is counted as the helper counts it
   * (`oneCharacter`).
   */
  protected async prepareAct(request: ActRequest): Promise<ActRequest> {
    if (request.method === 'hid' || request.consent) {
      const unsupported = await this.consentUnsupported()
      if (unsupported) throw unsupported
    }
    if (request.paste !== false || (request.act !== 'type' && request.act !== 'set_value')) return request
    const hello = await this.hello()
    if (hello.capabilities?.act_no_paste === true) return request
    const method = request.method ?? 'auto'
    if (method === 'auto') return { ...request, method: request.act === 'type' ? 'event' : 'ax' }
    const text = request.text ?? ''
    const pasted = method === 'foreground' && (request.act === 'type' || hello.capabilities?.set_value_keys === true)
      && !oneCharacter(text) && /@|[^\x00-\x7f]/.test(text) && !/[\t\r\n]/.test(text)
    if (!pasted) return request
    const version = typeof hello.helper_version === 'string' ? ` (${hello.helper_version})` : ''
    throw new ScreenRefusal('unavailable', `the running Clara Screen helper${version} may paste this text when it is sent in front (it holds an @ or a letter outside ASCII) and is older than paste: false, which would have it typed. This caller's policy does not allow the clipboard, so nothing was sent. Send it with method event (strategy event for an intent), which types it in the background, or in front in pieces with each @ and each letter outside ASCII as a piece of its own, which is typed, or allow the clipboard class for this caller, or update the app`, {
      retryable: false, detail: { reason: 'needs_clipboard', ...(typeof hello.helper_version === 'string' ? { helperVersion: hello.helper_version } : {}) },
    })
  }

  /**
   * Why an act that says `borrowFocus: true` cannot be sent to the running helper, or undefined where it can. A
   * helper reads only the fields it knows. One from before `borrow_focus` would drop the word, and its click would
   * pass for the one that was asked for. A session asks this before it asks a person or the helper for anything the
   * act would need (`DesktopSession.act`), and `act` asks it again for a caller that came another way.
   */
  async borrowUnsupported(): Promise<ScreenRefusal | undefined> {
    const hello = await this.hello()
    if (hello.capabilities?.borrow_focus === true) return undefined
    const version = typeof hello.helper_version === 'string' ? ` (${hello.helper_version})` : ''
    return new ScreenRefusal('unavailable', `the running Clara Screen helper${version} is older than borrowFocus and would drop it, so nothing was sent. Update the app, or send the click without it`, {
      retryable: false, detail: { reason: 'borrow_focus_unsupported', ...(typeof hello.helper_version === 'string' ? { helperVersion: hello.helper_version } : {}) },
    })
  }

  /** An old helper would ignore consent and leave auto at window-targeted events. */
  async consentUnsupported(): Promise<ScreenRefusal | undefined> {
    const hello = await this.hello()
    if (hello.capabilities?.consent_reach === true) return undefined
    return new ScreenRefusal('unavailable', 'the running helper cannot deliver hid clicks or retry a consent click. Update the app, or use method event or foreground explicitly', {
      retryable: false, detail: { reason: 'consent_reach_unsupported', ...(hello.helper_version ? { helperVersion: hello.helper_version } : {}) },
    })
  }

  async act(request: ActRequest, timeoutMs?: number): Promise<ActResult> {
    // Said before anything else of the act is prepared or asked.
    if (request.borrowFocus === true) {
      const unsupported = await this.borrowUnsupported()
      if (unsupported) throw unsupported
    }
    const { settleMs, borrowFocus, ...rest } = await this.prepareAct(request)
    const standsIn = rest.method !== request.method
    const typesOver = standsIn && (await this.hello()).capabilities?.set_value_keys === true
    // A text that goes by keys takes its time. The lease the act goes under is made to last it, and so is the wait.
    const keys = keysMs(rest)
    if (keys && rest.lease) await this.keepLease?.(rest.lease, keys, rest.method === 'foreground')
    let reply: HelperReply
    try {
      reply = await this.request('act', defined({ ...rest, settle_ms: settleMs, borrow_focus: borrowFocus === true ? true : undefined }), timeoutMs ?? (keys ? REQUEST_MS + keys : undefined))
    } catch (thrown) {
      const error = heldBackAfterAWrite(thrown, rest)
      if (sentBefore(error)) noteSent()
      throw standsIn ? sentInPlaceOfAuto(error, String(rest.method), typesOver) : error
    }
    // The helper says whether input went out. An older one does not, and its reply is read by what it did: a state
    // verb or a choose that found things as wanted says `already` and sent nothing, and a focus that names no
    // element only brought the window forward. Any other act that was answered was sent.
    const sent = typeof reply.input_sent === 'boolean' ? reply.input_sent as boolean : undefined
    if (sent ?? !(reply.already === true || (request.act === 'focus' && request.target === undefined))) noteSent()
    const blockedBy = blockedByOf(reply.blocked_by)
    const openDialog = openDialogOf(reply.open_dialog)
    const nums = (v: unknown): number[] | undefined => Array.isArray(v) && v.length && v.every(n => typeof n === 'number') ? v as number[] : undefined
    const chromeOpened = nums(reply.chrome_opened)
    const chromeClosed = nums(reply.chrome_closed)
    const tried = triedOf(reply.tried)
    const basis = Array.isArray(reply.basis) && reply.basis.length && reply.basis.every((b: unknown) => typeof b === 'string') ? reply.basis as string[] : undefined
    const choice = choiceOf(reply)
    const timing = timingOf(reply.timing)
    const confirmOption = landedInOf(reply.confirm_option)

    const items: unknown = reply.menu_items
    const menuItems = Array.isArray(items) && items.length && items.every(m => m === null || typeof m === 'string') ? items as (string | null)[] : undefined
    // Every key the helper is known to put on an act reply has a field of the same name in camelCase. A caller that
    // drops `raw` then loses nothing the helper said, and a surface can leave out of `raw` what a field says already.
    return {
      ...(sent !== undefined ? { sent } : {}),
      ...(typeof reply.restoration === 'string' ? { restoration: reply.restoration } : {}),
      ...(reply.clipboard_changed === true ? { clipboardChanged: true } : {}),
      // A state verb's own words: there was nothing to do, and the state it read back.
      ...(reply.already === true ? { already: true } : {}),
      ...(typeof reply.checked === 'boolean' ? { checked: reply.checked } : {}),
      ...(typeof reply.expanded === 'boolean' ? { expanded: reply.expanded } : {}),
      ...(typeof reply.selected === 'boolean' ? { selected: reply.selected } : {}),
      ...(typeof reply.visible === 'boolean' ? { visible: reply.visible } : {}),
      ...(typeof reply.reason === 'string' ? { reason: reply.reason } : {}),
      ...(reply.reason === 'consent_unreachable' ? { retryable: false } : {}),
      methodUsed: String(reply.method_used ?? rest.method ?? 'auto'),
      ...(typeof reply.generation === 'number' ? { generation: reply.generation } : {}),
      ...(typeof reply.took_focus === 'boolean' ? { tookFocus: reply.took_focus } : {}),
      ...(reply.target_already_front === true ? { targetAlreadyFront: true } : {}),
      ...(ACT_EFFECTS.includes(reply.effect) ? { effect: reply.effect as ActEffect } : {}),
      ...(typeof reply.focus_restored === 'boolean' ? { focusRestored: reply.focus_restored } : {}),
      ...(reply.focus_restored === false && typeof reply.focus_note === 'string' ? { focusNote: reply.focus_note } : {}),
      // Lifted so that a caller that drops `raw` (a compact batch step, an intent's detail, the audit) still has them.
      ...(reply.focus_click === true ? { focusClick: true } : {}),
      ...(reply.focus_confirmed === false ? { focusConfirmed: false } : {}),
      ...(typeof reply.caret_at_end === 'boolean' ? { caretAtEnd: reply.caret_at_end } : {}),
      ...(chromeOpened ? { chromeOpened } : {}),
      ...(chromeClosed ? { chromeClosed } : {}),
      ...(typeof reply.context_menu === 'boolean' ? { contextMenu: reply.context_menu } : {}),
      // Only a word of the closed set is lifted: one this host does not know says nothing here.
      ...(KEYBOARD_AFTER.includes(reply.keyboard) ? { keyboard: reply.keyboard as KeyboardAfter } : {}),
      ...(reply.focus_unread === true ? { focusUnread: true } : {}),
      ...(blockedBy ? { blockedBy } : {}),
      ...(openDialog ? { openDialog } : {}),
      ...(reply.acted && typeof reply.acted === 'object' ? { acted: { role: reply.acted.role, label: reply.acted.label, ...(reply.acted.secure === true ? { secure: true } : {}) } } : {}),
      ...(tried ? { tried } : {}),
      ...(reply.still_closed === true ? { stillClosed: true } : {}),
      ...(basis ? { basis } : {}),
      ...(choice ? { choice } : {}),
      ...(reply.raised === true ? { raised: true } : {}),
      ...(typeof reply.window_title === 'string' ? { windowTitle: reply.window_title } : {}),
      ...(reply.column_header === true ? { columnHeader: true } : {}),
      ...(typeof reply.sort_direction === 'string' ? { sortDirection: reply.sort_direction } : {}),
      ...(typeof reply.confirmed === 'string' ? { confirmed: reply.confirmed } : {}),
      ...(typeof reply.title_at_confirm === 'string' ? { titleAtConfirm: reply.title_at_confirm } : {}),
      // What the app named as its keyboard focus when the Return of a confirm went: the field itself, or an option
      // of the field's list, which the helper names by role and label as it names any element.
      ...(reply.focused_at_confirm === true ? { focusedAtConfirm: true } : {}),
      ...(reply.option_at_confirm === true ? { optionAtConfirm: true } : {}),
      ...(confirmOption ? { confirmOption } : {}),
      ...(typeof reply.fallback === 'string' ? { fallback: reply.fallback } : {}),
      ...(typeof reply.menu_item === 'string' ? { menuItem: reply.menu_item } : {}),
      ...(menuItems ? { menuItems } : {}),
      ...(typeof reply.matched_menu === 'string' ? { matchedMenu: reply.matched_menu } : {}),
      ...(typeof reply.picked === 'string' ? { picked: reply.picked } : {}),
      ...(reply.repaired === true ? { repaired: true } : {}),
      // The helper says it of text it typed where it would have pasted. A helper from before `paste: false` cannot:
      // there it is the method that was changed to keep the pasteboard out.
      ...(reply.paste_withheld === true || standsIn ? { pasteWithheld: true } : {}),
      ...(timing ? { timing } : {}),
      raw: reply,
    }
  }

  async leaseSet(options: LeaseSetOptions): Promise<void> {
    const agent = { id: options.agent.id, name: options.agent.name, colour: options.agent.colour ?? '' }
    const foreground = options.foreground === true
    await this.request('lease_set', defined({
      lease: options.lease, agent, window: options.window, foreground: foreground ? true : undefined, expires: options.expires,
      prompt_foreground: foreground ? options.promptForeground : undefined, reason: options.reason?.trim() || undefined,
    }), foreground ? FOREGROUND_LEASE_MS : undefined)
  }
  async leaseClear(lease: string): Promise<boolean | undefined> {
    const reply = await this.request('lease_clear', { lease }, 2_000)
    if (typeof reply.focus_note === 'string' && reply.focus_note) this.handbackNotes.set(lease, reply.focus_note)
    return typeof reply.focus_restored === 'boolean' ? reply.focus_restored : undefined
  }
  /**
   * Why the helper left the front as it is when it ended `lease`: the `focus_note` beside a false `focus_restored`.
   * For one, the app opened a window of its own during the hold, and the keyboard was left in it. Read once.
   */
  handbackNote(lease: string): string | undefined {
    const note = this.handbackNotes.get(lease)
    this.handbackNotes.delete(lease)
    return note
  }

  async streamStart(options: StreamStartOptions): Promise<StreamInfo> {
    const reply = await this.request('stream_start', defined({ window: options.window, fps: options.fps, edge: options.edge, quality: options.quality, idle_ms: options.idleMs, roi: options.roi }))
    const roi = reply.roi ? frameOf(reply.roi) : undefined
    const frame = frameOf(reply.frame)
    // Older helpers may ignore the request. Check both boundaries before exposing any pixels.
    if (options.roi !== undefined && (!roi || ![roi.x, roi.y, roi.width, roi.height, frame.width, frame.height].every(Number.isFinite) ||
        roi.width < 1 || roi.height < 1 || roi.x < Math.max(0, options.roi.x) || roi.y < Math.max(0, options.roi.y) ||
        roi.x + roi.width > Math.min(frame.width, options.roi.x + options.roi.width) ||
        roi.y + roi.height > Math.min(frame.height, options.roi.y + options.roi.height) ||
        !Number.isSafeInteger(reply.width) || reply.width < 1 || !Number.isSafeInteger(reply.height) || reply.height < 1)) {
      await this.streamStop(String(reply.stream)).catch(() => {})
      throw new ScreenRefusal('unavailable', 'the helper did not confirm a stream ROI', { detail: { reason: 'roi_unsupported' } })
    }
    const full = reply.full_stream_size
    const fullStreamSize = full && Number.isSafeInteger(full.width) && full.width > 0 && Number.isSafeInteger(full.height) && full.height > 0
      ? { width: full.width, height: full.height } : undefined
    return {
      stream: String(reply.stream), window: Number(reply.window ?? options.window), frame,
      width: Number(reply.width), height: Number(reply.height), fps: Number(reply.fps ?? options.fps ?? 10),
      ...(roi ? { roi } : {}), ...(fullStreamSize ? { fullStreamSize } : {}),
    }
  }
  async streamFrame(stream: string, options: StreamFrameOptions = {}): Promise<StreamFrame> {
    const timeoutMs = options.timeoutMs ?? 1_000
    const reply = await this.request('stream_frame', defined({ stream, after_seq: options.afterSeq, timeout_ms: timeoutMs, cursor: options.cursor, crop: options.crop }), timeoutMs + 5_000)
    // On older helpers seq already identified the SCStream frame, independent of cursor compositing.
    const sourceSeq = reply.source_seq ?? reply.seq
    return {
      ...(Number.isSafeInteger(sourceSeq) && sourceSeq > 0 ? { sourceSeq } : {}),
      ...(Number.isFinite(reply.frame_age_ms) ? { frameAgeMs: reply.frame_age_ms } : {}),
      stream, seq: Number(reply.seq ?? 0), tsMs: Number(reply.ts_ms ?? 0), width: Number(reply.width), height: Number(reply.height), jpeg: Buffer.from(String(reply.jpeg_base64 ?? ''), 'base64') }
  }
  /**
   * One step of a live pointer on the real desktop: moves to the point (window points), brings the buttons to the
   * wanted state and scrolls, and returns at once. Only for a helper whose hello says `capabilities.pointer_step`.
   */
  async pointerStep(options: PointerStepOptions): Promise<PointerStepReply> {
    // A step that only moves the pointer, with no button down, presses nothing, and moving there again is the same
    // move: it is not counted as input, as on a page (sentInput in cdp-backend.ts). A step that lets a button go
    // follows the one that pressed it, which was.
    const input = options.left || options.right || !!options.scrollDy
    let reply: HelperReply
    try {
      reply = await this.request('pointer_step', defined({
        window: options.window, lease: options.lease, x: options.x, y: options.y, left: options.left, right: options.right,
        scroll_dy: options.scrollDy || undefined, scroll_unit: options.scrollDy ? 'line' : undefined,
      }))
    } catch (error) {
      // A step that the helper refused was not made: it checks before it posts. One whose reply was lost may have been.
      if (input && mayHaveRun(error)) noteSent()
      throw error
    }
    if (input) noteSent()
    return {
      ...(typeof reply.took_focus === 'boolean' ? { tookFocus: reply.took_focus } : {}),
      ...(ACT_EFFECTS.includes(reply.effect) ? { effect: reply.effect as ActEffect } : {}),
      raw: reply,
    }
  }
  /** Lifts every button a live pointer holds for this foreground lease. Safe to send when none is held. */
  async pointerRelease(lease: string): Promise<boolean | undefined> {
    const reply = await this.request('pointer_release', { lease })
    // A pointer session can exist with both buttons up.
    if (reply.released === false) return false
    if (typeof reply.left === 'boolean' || typeof reply.right === 'boolean') return reply.left === true || reply.right === true
    return reply.released
  }
  /**
   * Asks the helper to close the menus of the menu bar that acts under `lease` opened, and says what became of
   * them. It is no act: the helper asks nothing of the lease, of a stop, of a lock or of the person's input for it,
   * and no policy is asked here, since it only lets go. `known` is false when the helper has no such menu on its
   * record. `cause` is why the helper had closed one itself before it was asked. Undefined for a helper whose
   * hello does not say `menu_release`: there a menu is closed with an act, as before.
   */
  async menuRelease(lease: string): Promise<MenuReleased | undefined> {
    if ((await this.hello()).capabilities?.menu_release !== true) return undefined
    const reply = await this.request('menu_release', { lease }, MENU_RELEASE_MS)
    const cause = MENU_CLOSE_CAUSES.find(known => known === reply.cause)
    return {
      known: reply.released === true, seen: reply.seen === true, closed: reply.closed === true,
      ...(cause ? { cause } : {}), ...(cause && typeof reply.kind === 'string' ? { kind: reply.kind } : {}),
    }
  }
  async streamStop(stream: string): Promise<void> { await this.request('stream_stop', { stream }) }
}

// A window as a VLA surface

export interface HelperVlaSurfaceOptions {
  window: number
  /** The window's lease, for acts. */
  lease?: string
  /**
   * The foreground lease, for a live pointer: `pointer_step` and `pointer_release` are keyed by it, as is the helper's
   * release when it ends. A window lease there is refused as `needs_foreground`.
   */
  foregroundLease?: string
  /** `event` posts to the window in the background; `foreground` uses the real pointer, which drags need on macOS. */
  method?: 'event' | 'foreground'
  /** Frames per second of the window stream. 30 by default, the rate a pointer model such as Dexter-1 runs at. */
  fps?: number
  edge?: number
  quality?: number
  /** Region to magnify, in window points relative to the window's top left. */
  roi?: Frame
  /** A press and release further apart than this, in frame pixels, is a drag. */
  dragThresholdPx?: number
  scrollLinesPerTick?: number
  /** After input, how long a frame read waits for the window to repaint before it takes the newest frame as it is. */
  repaintWaitMs?: number
  /**
   * Stream every pointer step to the helper (`pointer_step`) instead of buffering a press until its release. Used with
   * `method: foreground` and a `foregroundLease`. Unset: on when the helper's hello says `capabilities.pointer_step`.
   */
  livePointer?: boolean
}

/** Only window bounds may change the source region. Grid padding happens after capture. */
function clipRegion(request: Frame, window?: Frame): Frame {
  if (!request || ![request.x, request.y, request.width, request.height, request.x + request.width, request.y + request.height].every(Number.isFinite)) {
    throw new ScreenRefusal('bad_request', 'roi needs finite window coordinates and dimensions')
  }
  const x = Math.max(0, request.x), y = Math.max(0, request.y)
  const maxW = window?.width ?? Infinity, maxH = window?.height ?? Infinity
  const width = Math.min(maxW - x, request.width - (x - request.x))
  const height = Math.min(maxH - y, request.height - (y - request.y))
  if (!(width >= 1 && height >= 1)) {
    throw new ScreenRefusal('bad_request', 'roi must cover at least one window point per axis')
  }
  return { x, y, width, height }
}

/**
 * A window stream plus helper input as a VlaSurface. The helper has whole gestures and no bare button events, so a
 * press is held here and sent at release: as a click when the pointer stayed put, as a drag along the path it took
 * otherwise. A drag needs the real pointer: with `method: 'event'` it is refused as `needs_foreground`.
 */
export class HelperVlaSurface implements VlaSurface {
  private state: MouseState
  private lastSeq = 0
  private source?: { sourceSeq?: number; frameAgeMs?: number }
  get lastFrame() { return this.source }
  get bufferedMouse(): boolean { return !this.live }
  /** Input went to the window since the last frame, so a repaint may be on its way. */
  private acted = false
  private down?: { x: number; y: number; path: { x: number; y: number }[] }
  private last?: ActResult
  private focusTaken = false
  private pendingFocus = false
  private focusSinceRelease = false
  private captureRect?: CaptureRect
  private info: StreamInfo
  private helper: HelperClient
  private options: HelperVlaSurfaceOptions

  private guard?: RoiPressGuard
  private live: boolean
  private constructor(helper: HelperClient, info: StreamInfo, options: HelperVlaSurfaceOptions, live = false) {
    this.helper = helper; this.info = info; this.options = options; this.live = live
    if (info.roi) this.guard = new RoiPressGuard()
    this.state = { x: info.width / 2, y: info.height / 2, left: false, right: false }
  }

  static async open(helper: HelperClient, options: HelperVlaSurfaceOptions): Promise<HelperVlaSurface> {
    const edge = options.edge ?? 1280
    let info: StreamInfo
    try {
      let roi: Frame | undefined
      if (options.roi !== undefined) {
        const state = helper.port.state()
        const hello = state.connected && state.hello ? state.hello : await helper.hello()
        const window = hello.capabilities?.window_info === true
          ? (await helper.request('window_info', { window: options.window })).window : undefined
        roi = clipRegion(options.roi, window?.frame && frameOf(window.frame))
      }
      info = await helper.streamStart({ window: options.window, fps: options.fps ?? 30, edge, quality: options.quality ?? 0.5, roi })
    } catch (error) {
      if (options.method !== 'foreground' || !(error instanceof ScreenRefusal)) throw error
      throw new ScreenRefusal(error.code, error.message, {
        retryable: error.retryable, ...(error.expected !== undefined ? { expected: error.expected } : {}), detail: { tookFocus: false, focusRestored: null, ...error.detail },
      })
    }
    const live = (options.livePointer ?? helper.port.state().hello?.capabilities?.pointer_step === true) && options.method === 'foreground' && Boolean(options.foregroundLease)
    return new HelperVlaSurface(helper, info, options, live)
  }

  get foreground(): boolean { return this.options.method === 'foreground' }
  get view(): VlaSurfaceView {
    const { frame, width, height, roi, fullStreamSize } = this.info
    const scale = clamp(this.options.edge ?? 1280, 320, 1920) / Math.max(frame.width, frame.height)
    return {
      windowFrame: { ...frame }, requestedRoi: this.options.roi ? { ...this.options.roi } : null,
      effectiveRoi: roi ? { ...roi } : { x: 0, y: 0, width: frame.width, height: frame.height },
      fullStreamSize: !roi ? { width, height } : fullStreamSize ?? {
        width: Math.max(1, Math.round(frame.width * scale)), height: Math.max(1, Math.round(frame.height * scale)),
      },
      ...(roi && !fullStreamSize ? { fullStreamSizeEstimated: true } : {}),
    }
  }

  get width(): number { return this.info.width }
  get height(): number { return this.info.height }
  get mouse(): Readonly<MouseState> { return this.state }
  /** The helper's reply to the most recent click, drag or scroll. */
  get lastAct(): ActResult | undefined { return this.last }
  /** A lost input reply leaves focus unknown unless a previous take was confirmed. */
  get tookFocus(): boolean | null { return this.focusTaken || (this.pendingFocus ? null : false) }

  /** The helper cuts each frame to the rect after drawing the cursor, so the pointer keeps its whole-frame place. */
  setCaptureRect(rect: CaptureRect | undefined): void { this.captureRect = rect ? { x: rect.x, y: rect.y, w: rect.w, h: rect.h } : undefined }

  /** Frame pixels to the window's own points. */
  windowPoint(x: number, y: number): { x: number; y: number } {
    // The frame origin is global. Only an ROI contributes a local translation.
    const { roi, frame, width, height } = this.info
    return {
      x: (roi?.x ?? 0) + clamp(x, 0, width - 1) * (roi ?? frame).width / width,
      y: (roi?.y ?? 0) + clamp(y, 0, height - 1) * (roi ?? frame).height / height,
    }
  }

  /**
   * The newest frame with the pointer drawn where it is now. A window only produces frames when it repaints, so a
   * pointer moving over a still window must not wait for a newer one. After a click, drag or scroll the read waits up
   * to `repaintWaitMs` for the window to show the result, then takes the newest frame as it is.
   */
  async captureJpeg(): Promise<Uint8Array> {
    const cursor = this.windowPoint(this.state.x, this.state.y)
    const crop = this.captureRect ? { crop: this.captureRect } : {}
    let frame: StreamFrame | undefined
    // A live pointer repaints the window as it moves: the newest frame is the right one, and waiting would cap the rate.
    if (this.acted && this.lastSeq > 0 && !this.live) {
      try { frame = await this.helper.streamFrame(this.info.stream, { afterSeq: this.lastSeq, timeoutMs: this.options.repaintWaitMs ?? 250, cursor, ...crop }) }
      catch (error) { if (!(error instanceof ScreenRefusal && error.code === 'timeout')) throw error }
    }
    frame ??= await this.helper.streamFrame(this.info.stream, { afterSeq: 0, timeoutMs: 1_000, cursor, ...crop })
    if ((frame.width && frame.width !== (this.captureRect?.w ?? this.width)) ||
        (frame.height && frame.height !== (this.captureRect?.h ?? this.height))) {
      throw new ScreenRefusal('unavailable', 'the helper returned a frame of the wrong size', { detail: { reason: 'stream_size_mismatch' } })
    }
    this.acted = false
    this.lastSeq = frame.seq
    this.source = { sourceSeq: frame.sourceSeq, frameAgeMs: frame.frameAgeMs }
    return frame.jpeg
  }

  private async input(request: ActRequest): Promise<void> {
    this.acted = true
    this.pendingFocus = true
    this.last = await this.helper.act(request)
    this.pendingFocus = false
    if (this.last.tookFocus) this.focusTaken = true
  }

  /** Every step to the real pointer as it comes, with the button edges noted for the caller. */
  private async liveStep(x: number, y: number, left: boolean, right: boolean, scrollTicks: number): Promise<ReadonlySet<MouseButton>> {
    const released = new Set<MouseButton>()
    const s = this.state
    s.x = clamp(x, 0, this.info.width - 1); s.y = clamp(y, 0, this.info.height - 1)
    const releasedLeft = !left && s.left, releasedRight = !right && s.right
    const point = this.windowPoint(s.x, s.y)
    // Until the reply, either side of a transition may be held. Cleanup must release
    // even if the helper loses the acknowledgement of a down or rejects an up.
    s.left ||= left; s.right ||= right
    this.pendingFocus = true
    const reply = await this.helper.pointerStep({
      window: this.options.window, lease: this.options.foregroundLease!, x: point.x, y: point.y, left, right,
      ...(scrollTicks !== 0 ? { scrollDy: -scrollTicks * (this.options.scrollLinesPerTick ?? 3) } : {}),
    })
    s.left = left; s.right = right
    this.pendingFocus = false
    if (reply.tookFocus) this.focusTaken = this.focusSinceRelease = true
    if (releasedLeft) released.add('left')
    if (releasedRight) released.add('right')
    // Another instruction in the same sequence may take focus again.
    if (reply.tookFocus || released.size || typeof reply.raw.focus_restored === 'boolean') {
      this.last = {
        methodUsed: 'foreground', tookFocus: this.focusSinceRelease,
        ...(typeof reply.raw.focus_restored === 'boolean' ? { focusRestored: reply.raw.focus_restored } : {}),
        effect: released.size ? reply.effect ?? 'unknown' : 'unknown', raw: reply.raw,
      }
    }
    if (released.size) this.focusSinceRelease = false
    return released
  }

  async applyMouse(x: number, y: number, left: boolean, right: boolean, scrollTicks: number): Promise<ReadonlySet<MouseButton>> {
    if (this.guard) {
      const inside = x >= 0 && x < this.width && y >= 0 && y < this.height
      const buttons = this.guard.filter(this.state, left, right, inside)
      left = buttons.left
      right = buttons.right
    }
    if (this.live) return this.liveStep(x, y, left, right, scrollTicks)
    const released = new Set<MouseButton>()
    const s = this.state
    s.x = clamp(x, 0, this.info.width - 1); s.y = clamp(y, 0, this.info.height - 1)
    const method = this.options.method ?? 'event'
    const base = { window: this.options.window, method, ...(this.options.lease ? { lease: this.options.lease } : {}) }
    if (this.down) this.down.path.push({ x: s.x, y: s.y })
    if (left && !s.left) { s.left = true; this.down = { x: s.x, y: s.y, path: [] } }
    else if (!left && s.left) {
      s.left = false
      const from = this.down ?? { x: s.x, y: s.y, path: [] }
      this.down = undefined
      const far = Math.hypot(s.x - from.x, s.y - from.y) > (this.options.dragThresholdPx ?? 6)
      if (far) {
        // macOS drops a drag posted to a background window, so sending one would report a drag that never happened.
        if (method === 'event') throw new ScreenRefusal('needs_foreground', 'pointer model produced a drag, which requires foreground on macOS; retry with foreground: true', { retryable: true })
        // A few points of the path the model took, so a drag around an obstacle keeps its shape.
        const step = Math.max(1, Math.ceil(from.path.length / 8))
        const path = [...from.path.filter((_, i) => i % step === step - 1).slice(0, -1), { x: s.x, y: s.y }].map(p => ({ point: this.windowPoint(p.x, p.y) }))
        await this.input({ ...base, act: 'drag', target: { point: this.windowPoint(from.x, from.y) }, path })
      } else await this.input({ ...base, act: 'click', target: { point: this.windowPoint(from.x, from.y) } })
      released.add('left')
    }
    if (right && !s.right) s.right = true
    else if (!right && s.right) {
      s.right = false
      await this.input({ ...base, act: 'click', button: 'right', target: { point: this.windowPoint(s.x, s.y) } })
      released.add('right')
    }
    if (scrollTicks !== 0) await this.input({ ...base, act: 'scroll', target: { point: this.windowPoint(s.x, s.y) }, dy: -scrollTicks * (this.options.scrollLinesPerTick ?? 3), unit: 'line' })
    return released
  }

  async cancelMouse(): Promise<boolean> {
    const held = this.state.left || this.state.right
    const released = this.live ? await this.helper.pointerRelease(this.options.foregroundLease!) : false
    if (this.guard) this.guard = new RoiPressGuard()
    this.down = undefined
    this.focusSinceRelease = false
    this.state.left = this.state.right = false
    return released ?? held
  }

  async close(): Promise<void> {
    // Before the stream goes: no button may stay held on the real pointer.
    if (this.live && this.options.foregroundLease) await this.helper.pointerRelease(this.options.foregroundLease).catch(() => {})
    try { await this.helper.streamStop(this.info.stream) } catch { /* the stream ends on its own when idle */ } }
}
