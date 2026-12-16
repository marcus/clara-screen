/**
 * What a `screen.act` audit line says about an act, so a person can tell afterwards what an agent acted on: the
 * target as the caller gave it, the element the helper names in its reply, the length of text and the names of
 * keys. Four rules keep the line from saying too much.
 *
 * - What an act typed is never on its line. Text is a length. A key that types a character is written `char`,
 *   because a list of keys can spell text as well as `type` can. A label that shows the act's own text is left out
 *   (showsOwnText). That is the whole of the claim: a label is whatever the screen shows, so a later act on text
 *   that shows what was typed records it as a label.
 * - A label is on-screen text. It is read as far as AUDIT_LABEL_READ characters and cut to AUDIT_LABEL_LIMIT. It
 *   is left out when it reads like an address or a path (ADDRESS_OR_PATH), when the element is a password field,
 *   and when the act typed into something that its own content may name.
 * - A refused act is kept as its refusal's code, not as its sentence, which can name a field by its label, quote
 *   keys it could not read or repeat what a page or its dialog said. The sentence is kept where it is core's own
 *   (OWN_WORDS).
 * - A guarded session (one with a target classifier, docs/target-policy.md) keeps screen metadata out of its
 *   audit. There the line holds no label, role or name: only refs, points, lengths and key names, and whether
 *   the element was out of view (awayAudit).
 */
import type { ActResult } from '../capabilities/types.ts'
import { ScreenRefusal } from '../types.ts'
import type { SessionActRequest } from './session.ts'
import { URL_LIKE } from './target-facts.ts'
import type { AfterShot } from './types.ts'

/** The most of a label, a name or an id that one line keeps. */
const AUDIT_LABEL_LIMIT = 64
/**
 * How much of a label is read at all. A window or a page can show text of any length, the helper sends a label
 * whole, and every act of an ordinary session comes through here, audit sink or not. What is past this many
 * characters is not judged, not compared and not kept, so no label can hold the process up.
 */
const AUDIT_LABEL_READ = 256
/** The most of a refusal's own sentence that one line keeps. */
const AUDIT_REASON_LIMIT = 256
/** The helper takes at most this many key combinations in one act. */
const MOST_KEYS = 32

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/**
 * The part of a text that is read: its first `most` characters on one line, which for a label is what is judged,
 * compared and kept. It stops reading once it has them, and takes no more of an unbroken run than could count.
 */
function lead(text: string, most = AUDIT_LABEL_READ): string {
  let line = ''
  for (const [run] of text.matchAll(new RegExp(`\\S{1,${most}}`, 'g'))) {
    line += (line ? ' ' : '') + run
    if (line.length >= most) break
  }
  return line.slice(0, most)
}
/**
 * Text with its case taken out, for comparing. Each character is folded by itself, so a text that is within another
 * stays within it. Lower-casing alone does not do that: it writes a capital sigma one way at the end of a word and
 * another way inside one. Upper-casing first also brings together what has no single capital (`ß` and `SS`).
 */
const caseless = (text: string): string => text.toUpperCase().toLowerCase().replace(/ς/g, 'σ')
/** Text cut to `most` characters, with a mark where it was cut. */
const clip = (text: string, most = AUDIT_LABEL_LIMIT): string => {
  const chars = [...text]
  return chars.length > most ? `${chars.slice(0, most).join('')}…` : text
}

/**
 * Text that reads like an address or a path, which is where tokens, account names and file names sit. A line leaves
 * such a label out. The test starts from the one target facts apply (URL_LIKE: a scheme with `//`, a path from the
 * root, a host with a path) and adds what that one lets through, since a log keeps what it is given. One slash
 * between two words stays (`Q3/Q4 plan`, `and/or`), and so do a date and a file name on its own.
 *
 * Each of these is written to read a text in time that grows in step with its length, and the test holds each to
 * it. A pattern that tries a long word every way it can be split takes the square of the word's length, and one
 * label did hold the process for seconds that way.
 */
const ADDRESS_OR_PATH: readonly RegExp[] = [
  URL_LIKE,
  /(?:^|\s)[A-Za-z][A-Za-z0-9+.-]*:\S/,                      // a scheme, a host and port, a drive letter: `mailto:a@b`, `localhost:8080`, `C:\a`
  /(?:^|\s)www\.\S/,                                         // a host, written as a browser shows one
  /[^\s=]=[^\s=]/,                                           // a query, with or without what it follows: `token=abc123`
  /(?:^|\s)(?:~[^\s/]*|\.\.?)\//,                            // from home or from here: `~/a`, `./a`, `../a`
  /\S\\\S/,                                                  // names joined by backslashes
  // Three names down or more: `Projects/Clients/Harbour`. A name is a run with a letter in it, read as what comes
  // before its first letter, that letter, and the rest. That is one way to split it. "Anything, a letter, anything"
  // says the same and has a way for every letter in the name.
  /(?:^|\s)(?:[^\s/A-Za-z]*[A-Za-z][^\s/]*\/){2}[^\s/A-Za-z]*[A-Za-z]/,
  /\S\/[^/]*\.[A-Za-z][A-Za-z0-9]{0,7}(?=\s|$)/,             // a folder and a file: `Desktop/Tax Return 2025.pdf`
]

/** Whether a text reads like an address or a path. It takes a text of any length, which is how its test times it. */
export const readsLikeAddressOrPath = (text: string): boolean => ADDRESS_OR_PATH.some(test => test.test(text))

/**
 * On-screen text short enough for a log line, or nothing when it should not be kept at all.
 *
 * A label that goes on past what is read is judged by its start alone, and a path can be told only by its end: a
 * folder and a long file name, with the extension past the part read. So a label that long is not kept when the
 * part read has a slash in it.
 */
function shortLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const read = lead(value, AUDIT_LABEL_READ + 1), text = read.slice(0, AUDIT_LABEL_READ)
  if (read.length > AUDIT_LABEL_READ && text.includes('/')) return undefined
  return text && !readsLikeAddressOrPath(text) ? clip(text) : undefined
}

/**
 * A word the caller wrote where a name goes (a DevTools method), as a line keeps it: on one line and cut to
 * AUDIT_LABEL_LIMIT characters, as a ref is. It is the caller's own word, so it is not judged as a label is.
 */
export const keptName = (value: unknown): string => clip(lead(String(value), 2 * AUDIT_LABEL_LIMIT + 2))

/**
 * The items of a menu path, joined, as a decision's line keeps them. They are what a menu shows, so they go by the
 * rules for a label: read as far as a label is, cut, and left out when they read like an address or a path.
 */
export function keptPath(path: unknown): string | undefined {
  return Array.isArray(path) && path.length ? shortLabel(path.join(' > ')) : undefined
}

/**
 * The words an embedding host gave an act for the person who approves it, as a decision's line may keep them: on
 * one line, and not at all when they read like an address or a path, as a label is not. They are read twice as far
 * as a line keeps a sentence (AUDIT_REASON_LIMIT), which is where the policy engine cuts them. Words that go on
 * past what is read are judged by their start, so they are left out when the part read has a slash in it
 * (shortLabel).
 */
export function keptSentence(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const most = 2 * AUDIT_REASON_LIMIT + 2, read = lead(value, most)
  if (read.length >= most && read.includes('/')) return undefined
  return read && !readsLikeAddressOrPath(read) ? read : undefined
}

// Keys, read the way the helper reads them (native/Sources/ScreenCore/Keys.swift). A name this list lacks is
// written `?`, so falling behind the helper hides a key and never shows one.
const MODIFIERS: Readonly<Record<string, string>> = {
  cmd: 'cmd', command: 'cmd', meta: 'cmd', super: 'cmd', '⌘': 'cmd', shift: 'shift', '⇧': 'shift',
  opt: 'opt', option: 'opt', alt: 'opt', '⌥': 'opt', ctrl: 'ctrl', control: 'ctrl', '⌃': 'ctrl', fn: 'fn',
}
const MODIFIER_ORDER = ['cmd', 'shift', 'opt', 'ctrl', 'fn']
const SPACE = new Set(['space', 'spacebar'])
const NAMED_KEYS = new Set([
  ...SPACE, 'return', 'enter', 'ret', 'tab', 'delete', 'backspace', 'del', 'forwarddelete', 'fwddelete', 'escape', 'esc',
  'home', 'end', 'pageup', 'pagedown', 'pgup', 'pgdn', 'pgdown', 'left', 'right', 'up', 'down',
  'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'leftarrow', 'rightarrow', 'uparrow', 'downarrow',
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
])
/** The characters the helper has a key for (Keys.chars). Any other single character is not a key. */
const KEY_CHARACTERS = new Set("abcdefghijklmnopqrstuvwxyz0123456789=-][';\\,/.`")
/** Punctuation keys by name: each types the character it names. */
const CHARACTER_NAMES = new Set([
  'plus', 'period', 'dot', 'fullstop', 'comma', 'slash', 'forwardslash', 'minus', 'dash', 'hyphen', 'equal', 'equals',
  'semicolon', 'quote', 'apostrophe', 'singlequote', 'bracketleft', 'lbracket', 'leftbracket', 'openbracket',
  'bracketright', 'rbracket', 'rightbracket', 'closebracket', 'backslash', 'grave', 'backtick', 'backquote',
])

/** Written keys split as the helper splits them: on spaces and commas, where a comma straight after `+` is the key. */
function combinations(written: string): string[] {
  if (written.trim() === ',') return [',']
  const out: string[] = []
  let current = ''
  for (const ch of written) {
    if (ch === ' ' || ch === '\t' || ch === '\n' || (ch === ',' && !current.endsWith('+'))) {
      if (current) out.push(current)
      current = ''
    } else current += ch
  }
  if (current) out.push(current)
  return out
}

/** One combination as the audit names it: `cmd+s`, `return`, `char` for a key that types a character, `?` for what is not a key. */
function keyName(combination: string): string {
  const parts = combination.split('+').map(part => part.trim().toLowerCase())
  const key = parts.pop() ?? ''
  const mods: (string | undefined)[] = parts.map(part => MODIFIERS[part])
  const character = KEY_CHARACTERS.has(key) || CHARACTER_NAMES.has(key)
  if (mods.includes(undefined) || !(character || NAMED_KEYS.has(key))) return '?'
  // A character key or Space types a character unless Command or Control is held: Shift gives the upper one, Option
  // another one (`opt+n`), Fn the same one. The helper's own test (Keys.isTextKey) counts Shift only, for what it
  // keeps out of a password field. This one decides what a log shows, so it takes every combination that can type.
  // A key that types nothing (an arrow, a function key, Delete) keeps its name whatever is held.
  if ((character || SPACE.has(key)) && !mods.includes('cmd') && !mods.includes('ctrl')) return 'char'
  return [...MODIFIER_ORDER.filter(mod => mods.includes(mod)), key].join('+')
}

/** The keys of a `keys` act by name. The helper also takes one key in `text` with `mods`. */
function keyNames(request: SessionActRequest): string[] | undefined {
  const { keys, text, mods } = request as { keys?: unknown; text?: unknown; mods?: unknown }
  const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []
  let written: string[]
  if (Array.isArray(keys)) written = strings(keys).flatMap(combinations)
  else if (typeof keys === 'string') written = combinations(keys)
  else if (typeof text === 'string') written = [[...strings(mods), text === '+' ? 'plus' : text].join('+')]
  else return undefined
  return written.slice(0, MOST_KEYS).map(keyName)
}

function point(value: unknown): { x: number; y: number } | undefined {
  if (!isObject(value)) return undefined
  const { x, y } = value
  return typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y) ? { x, y } : undefined
}

/** A target in the shape it was given. A name is on-screen text: cut short, and `true` where it is not kept. */
function targetOf(target: unknown, guarded: boolean): Record<string, unknown> | undefined {
  if (!isObject(target)) return undefined
  // An exact name, or the words of an intent's target: the key the caller wrote, and a role alone where that is the
  // aim. Words or a role beside a ref, a point or a shot are not the aim, as the session reads the target.
  const aimed = 'ref' in target || 'point' in target || 'shot' in target
  const by = 'exactName' in target ? 'exactName' : aimed ? undefined : ['name', 'text'].find(key => key in target)
  if (by || (!aimed && 'role' in target)) {
    const name = guarded || !by ? undefined : shortLabel(target[by]), role = guarded ? undefined : shortLabel(target.role)
    return { ...(by ? { [by]: name ?? true } : {}), ...(role ? { role } : by ? {} : { role: true }), ...(target.in === 'web' ? { in: 'web' } : {}) }
  }
  if (typeof target.ref === 'string') return { ref: clip(target.ref) }
  if (typeof target.shot === 'string') return { shot: clip(target.shot), ...point(target) }
  const at = point(target.point)
  return at ? { point: at } : undefined
}

/**
 * Roles whose name is not what they hold, so the line of an act that typed into one may keep it. Anything else may
 * be named by its content, which can be what an earlier act typed.
 *
 * The helper never names these by their own value (AXTree.valueRoles, less static text). It names some of them by
 * the text inside them when they have no title (AXTree.childNamedRoles). For a check box, a radio button and a
 * disclosure triangle that text is the caption. For a pop-up button and a menu button it is the current choice, so
 * those two are not here.
 */
const NAMED_APART_FROM_VALUE = new Set([
  'textField', 'textArea', 'comboBox', 'searchField', 'slider', 'checkBox', 'radioButton',
  'progressIndicator', 'incrementor', 'disclosureTriangle', 'tabGroup', 'valueIndicator', 'levelIndicator',
])

/**
 * Withhold a matching label even for a short code. A coincidental match costs only the label.
 *
 * The text is looked for in the part of the label that is read. A long text is looked for by its start. A line
 * keeps the label's first AUDIT_LABEL_LIMIT characters, which take up to twice as many places in the string, and
 * from any of those places this much of the text is still within the part read. So a text that begins anywhere in
 * what a line keeps is found, however long it is. Taking the case out never makes a text shorter.
 */
function showsOwnText(label: unknown, text: string | undefined): boolean {
  if (typeof label !== 'string' || !text) return false
  const typed = lead(text), shown = caseless(lead(label))
  if (!typed) return false
  return shown.includes(caseless(typed).slice(0, AUDIT_LABEL_READ - 2 * AUDIT_LABEL_LIMIT))
}

/**
 * The element the helper says it acted on. A password field is one the helper marks `secure`: macOS reports it as a
 * text field by role and secure by subrole, so the role alone does not say. The helper never reads such a field's
 * value and sends no name for it; a name that arrives with the mark, or with a role that says secure, is dropped
 * here too. A helper from before the mark sends the field's name and no mark, and then nothing tells it from any
 * other text field.
 *
 * `text` is what the act itself typed. A name that shows it is left out (showsOwnText): an app can name a field by
 * what the field holds, and a field that already held this text would put it on the line of the act that typed it.
 */
function elementOf(acted: unknown, typing: boolean, text?: string): { role?: string; label?: string; secure?: true } | undefined {
  if (!isObject(acted)) return undefined
  const role = shortLabel(acted.role)
  const secure = acted.secure === true || /secure/i.test(role ?? '')
  const named = !secure && !showsOwnText(acted.label, text) && (!typing || (role !== undefined && NAMED_APART_FROM_VALUE.has(role)))
  const label = named ? shortLabel(acted.label) : undefined
  return role || label || secure ? { ...(role ? { role } : {}), ...(label ? { label } : {}), ...(secure ? { secure: true } : {}) } : undefined
}

/**
 * The field a refusal says a written value went into instead of the one it was sent to (`landedIn`), as a line may
 * hold it: by the rules for the element of an act that typed (elementOf). The helper names a text field there, and
 * stops before the write when the page's focus is on a password field (Runner.swift), so what arrives is a title or
 * a caption. Any other role, and a secure mark, are held to the same rules all the same.
 *
 * No words of anything else in a refusal's detail reach a line. A detail can hold what a window or a page said: the
 * message of a dialog, the text a prompt came filled with, the lines of other elements with the same name. The
 * session reads two marks from it beside this, each a yes or a no: that the act clicked for focus, and that the
 * focus was not confirmed (focusAudit in session.ts). A refusal that names another element adds its field here.
 */
function namedInRefusal(refused: unknown, typed: string | undefined): { landedIn?: object } {
  if (!(refused instanceof ScreenRefusal) || !isObject(refused.detail)) return {}
  const landedIn = elementOf(refused.detail.landedIn, true, typed)
  return landedIn ? { landedIn } : {}
}

/**
 * What a `dialog` act asked for, and the kind of dialog it answered: `accept` or `dismiss`, and `alert`, `confirm`,
 * `prompt` or `beforeunload`. Two words, so that the trail tells an OK from a Cancel and leaving a page from
 * staying on it. Nothing of what the dialog said is kept.
 */
function answerOf(request: SessionActRequest, result?: ActResult): { answer?: 'accept' | 'dismiss'; dialog?: string } {
  if (request.act !== 'dialog') return {}
  const { name } = request as { name?: unknown }
  const answered = (result as { answered?: unknown } | undefined)?.answered
  const kind = isObject(answered) ? codeWord(answered.type) : undefined
  return { ...(name === 'accept' || name === 'dismiss' ? { answer: name } : {}), ...(kind ? { dialog: kind } : {}) }
}

/**
 * The `detail` of a `screen.act` audit line. `result` is the reply of an act that went through. `refused` is what
 * an act that did not go through threw. Never throws.
 */
export function actAudit(request: SessionActRequest, guarded: boolean, result?: ActResult, refused?: unknown): Record<string, unknown> {
  const base = { window: request.window, act: request.act, ...(result ? { methodUsed: result.methodUsed } : {}) }
  try {
    const { act, target, to, path, text } = request
    const at = targetOf(target, guarded)
    const end = targetOf(Array.isArray(path) && path.length ? path.at(-1) : to, guarded)
    const typed = act !== 'keys' && typeof text === 'string' ? text : undefined
    // Keys aimed at an element go into it as typed text does.
    const typing = act === 'type' || act === 'set_value' || act === 'keys'
    const element = guarded ? undefined : elementOf(result?.acted, typing, typed)
    const keys = act === 'keys' ? keyNames(request) : undefined
    const answer = answerOf(request, result)
    return {
      ...base,
      ...(at ? { target: at } : {}),
      ...(end ? { to: end } : {}),
      ...(element ? { acted: element } : {}),
      ...(guarded ? {} : namedInRefusal(refused, typed)),
      ...answer,
      // Text given with an answer goes to the page only when a prompt is accepted: no other answer has a length.
      ...(typed !== undefined && (act !== 'dialog' || (answer.answer === 'accept' && answer.dialog === 'prompt')) ? { textLength: typed.length } : {}),
      ...(keys ? { keys } : {}),
      ...withheldOf(result, refused),
    }
  } catch { return base }
}

/**
 * That the act's caller was not given what the act said of the window's elements, and why (`axWithheld`): the word
 * its answer or its refusal carries (act-text.ts). The line then has no role and no label either, since it is
 * written from that answer. The same word, so a line can be matched to what its caller was told.
 */
function withheldOf(result: ActResult | undefined, refused: unknown): { axWithheld?: string } {
  const said = (result as { axWithheld?: unknown } | undefined)?.axWithheld ?? (refused instanceof ScreenRefusal && isObject(refused.detail) ? refused.detail.axWithheld : undefined)
  const word = codeWord(said)
  return word ? { axWithheld: word } : {}
}

/**
 * Where the element of an act was, for its line: `offscreen` for one outside the visible part of the window
 * (`destinationOffscreen` for where a drag ends), and for a target a name found there, `scrolledIntoView`, whether
 * it came into view before the act. Each is a yes or a no that names nothing on the screen, so the line of a
 * guarded session has them too, and so has the line of an act that was refused.
 */
export function awayAudit(away: { offscreen?: boolean; scrolledIntoView?: boolean; destinationOffscreen?: boolean }): Record<string, unknown> {
  return {
    ...(away.offscreen === true ? { offscreen: true, ...(typeof away.scrolledIntoView === 'boolean' ? { scrolledIntoView: away.scrolledIntoView } : {}) } : {}),
    ...(away.destinationOffscreen === true ? { destinationOffscreen: true } : {}),
  }
}

/**
 * What a `screen.act` or an `intent.result` line says of the picture taken after it (`afterShot`): the shot's id
 * and the file it is in, both this tool's own, or under `noShot` the code of why there is none. Never the sentence,
 * which the helper may have written. Nothing when no picture was asked for.
 */
export function shotAudit(after: AfterShot | undefined): { shot?: string; path?: string; noShot?: string } {
  if (!after) return {}
  return 'error' in after ? { noShot: after.error.code } : { shot: after.shot, path: after.path }
}

/** What the caller wrote that a refusal may quote back: the refs and shot ids of its targets, and an action's name. */
function quotable(request: SessionActRequest): string[] {
  const { target, to, path, name } = request as { target?: unknown; to?: unknown; path?: unknown; name?: unknown }
  const given = [target, to, ...(Array.isArray(path) ? path : [])].flatMap(t => isObject(t) ? [t.ref, t.shot] : [])
  return [...given, name].filter((text): text is string => typeof text === 'string' && [...text].length > AUDIT_LABEL_LIMIT)
}

/**
 * The refusals whose own sentence an ordinary session's trail keeps. Core raises each of these from what the
 * caller sent, what the policy says and who holds a lease, so none of its words is read from a window or a page:
 * an argument that cannot be read, a point from a shot that cannot be placed, the policy's answer, a lease that is
 * held.
 *
 * Every other refusal is kept as its code. Its sentence can say what is on screen: the helper names a field by its
 * label and an app by its window, quotes keys it could not read and lists an element's actions, and a page is
 * quoted by its own text and by the message of a dialog it has open (`dialog_open`). No rule here can know every
 * sentence a helper, a browser or a later change will write, so the words of a refusal stay off the trail until it
 * is on this list.
 *
 * A code does not tell the two apart by itself. The helper and a page refuse with `bad_request` and `bad_point` as
 * well, and a page names what is open over it, so those two are told by the sentence core writes (session.ts,
 * shots.ts). A code listed whole is one that only core's policy, leases and shot store write a sentence for. The
 * helper has its own `hidden_app`, `user_active` and `stopped`, and nothing the helper says is kept, whatever its
 * code (`detail.helper`).
 */
const OWN_WORDS: ReadonlyMap<string, true | readonly RegExp[]> = new Map<string, true | readonly RegExp[]>([
  ['bad_request', [
    /^an AX target needs an exactName and optional role$/,
    /^an AX target by name needs a name or a text, a role, or both, and takes in: "web"(?: and optional within)?$/,
    /^a target by name is looked up in the accessibility tree of a window, and an act on a page over DevTools /,
    /^a target is \{ref\}, \{point: \{x, y\}\} or \{shot, x, y\}$/,
    /^waitMs must be an integer from 0 to 30000$/,
    /^expect(?: |\.ax needs )/,
    /^scroll (?:takes its point as target, not (?:to|path)|needs dx or dy)$/,
    /^a page [a-z_]{1,24} needs (?:target|to) as a point; /,
    /^[a-z_]{1,24} has no page form; /,
  ]],
  ['bad_point', [
    /^point \S{1,48} is outside (?:shot|window) /,
    /^shot \S{1,80} is of (?:window|the page in window) \d+, not /,
    /^that point in shot \S{1,80} is not inside window \d+$/,
  ]],
  ['no_shot', true], ['stale_shot', true],
  ['hidden_app', true], ['look_only', true], ['policy_denied', true], ['approval_denied', true], ['approval_unavailable', true], ['user_active', true],
  ['busy', true], ['others_waiting', true], ['not_held', true], ['stopped', true],
])

/** A code or a reason as a refusal writes one: a short word, never a sentence. */
export const codeWord = (value: unknown): string | undefined => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(value) ? value : undefined

/** A refusal as these rules read one: thrown, or as a result carries it. */
type Refused = { code: string; message: string; detail?: Record<string, unknown> | undefined }

/** Whether a refusal's sentence is core's own (OWN_WORDS), so that none of its words is read from a window or a page. */
export function ownWords(refusal: Refused): boolean {
  const own = isObject(refusal.detail) && refusal.detail.helper === true ? undefined : OWN_WORDS.get(refusal.code)
  return own === true || (own !== undefined && own.some(sentence => sentence.test(refusal.message)))
}

/** A refusal as its code, followed by its `detail.reason` when that is a word (`unavailable: disabled`). */
export function codeAndReason(refusal: Refused): string {
  const code = codeWord(refusal.code) ?? 'refused', reason = codeWord(isObject(refusal.detail) ? refusal.detail.reason : undefined)
  return reason ? `${code}: ${reason}` : code
}

/**
 * Why an act was refused, as an ordinary session's trail keeps it.
 *
 * - A refusal on OWN_WORDS keeps its sentence, on one line and as far as AUDIT_REASON_LIMIT characters. A ref, a
 *   shot id or an action name the caller wrote is cut in it to what a line's detail keeps of a ref, so a line does
 *   not grow with what a caller sends.
 * - Any other refusal is its code, followed by its `detail.reason` when that is a word (`unavailable: disabled`).
 * - What is not a refusal is the name of its kind of error (`TypeError`).
 *
 * The caller still gets the message whole.
 */
export function actRefusal(request: SessionActRequest, error: unknown): string {
  try {
    if (!(error instanceof ScreenRefusal)) return (error instanceof Error ? codeWord(error.name) : undefined) ?? 'error'
    if (ownWords(error)) {
      let words = error.message
      // Longest first, so one that starts with another is cut as itself.
      for (const given of quotable(request).sort((a, b) => b.length - a.length)) words = words.split(given).join(clip(given))
      return clip(lead(words, 2 * AUDIT_REASON_LIMIT + 2), AUDIT_REASON_LIMIT)
    }
    return codeAndReason(error)
  } catch { return 'refused' }
}

/**
 * Why anything else was refused, as an ordinary session's trail keeps it: an intent, a window moved or closed, an
 * app started or asked to quit. The rule is the one for an act (actRefusal), since the same helper and the same
 * page write these sentences. `error` is what was thrown, or the error a result carries: an intent that fails
 * answers with one and throws nothing. `request` is what the caller sent, for the refs it may be quoted by.
 */
export function refusalAudit(error: unknown, request: object = {}): string {
  let refused = error
  try {
    if (!(error instanceof Error) && isObject(error) && typeof error.code === 'string' && typeof error.message === 'string') {
      refused = new ScreenRefusal(error.code as ScreenRefusal['code'], error.message, isObject(error.detail) ? { detail: error.detail } : {})
    }
  } catch { /* judged as it came */ }
  return actRefusal(request as SessionActRequest, refused)
}
