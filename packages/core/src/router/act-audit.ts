/**
 * What a `screen.act` audit line says about an act, so a person can tell afterwards what an agent acted on: the
 * target as the caller gave it, the element the helper names in its reply, the length of text and the names of
 * keys. Three rules keep the line from saying too much.
 *
 * - What an act typed is never on its line. Text is a length. A key that types a character is written `char`,
 *   because a list of keys can spell text as well as `type` can. For the same reason a refusal that quotes keys it
 *   could not read is kept as its code (actRefusal), and a label that shows the act's own text is left out
 *   (showsOwnText). That is the whole of the claim: a label is whatever the screen shows, so a later act on text
 *   that shows what was typed records it as a label.
 * - A label is on-screen text. It is read as far as AUDIT_LABEL_READ characters and cut to AUDIT_LABEL_LIMIT. It
 *   is left out when it reads like an address or a path (ADDRESS_OR_PATH), when the element is a password field,
 *   and when the act typed into something that its own content may name.
 * - A guarded session (one with a target classifier, docs/target-policy.md) keeps screen metadata out of its
 *   audit. There the line holds no label, role or name: only refs, points, lengths and key names.
 */
import type { ActResult } from '../capabilities/types.ts'
import { ScreenRefusal } from '../types.ts'
import type { SessionActRequest } from './session.ts'
import { URL_LIKE } from './target-facts.ts'

/** The most of a label, a name or an id that one line keeps. */
const AUDIT_LABEL_LIMIT = 64
/**
 * How much of a label is read at all. A window or a page can show text of any length, the helper sends a label
 * whole, and every act of an ordinary session comes through here, audit sink or not. What is past this many
 * characters is not judged, not compared and not kept, so no label can hold the process up.
 */
const AUDIT_LABEL_READ = 256
/** A run with no white space in it, as far as it can count towards what is read. */
const WORD = new RegExp(`\\S{1,${AUDIT_LABEL_READ}}`, 'g')
/** A typed text shorter than this many characters counts as shown by a label only when it is the whole label. */
const OWN_TEXT_WITHIN = 4
/** The helper takes at most this many key combinations in one act. */
const MOST_KEYS = 32

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/**
 * The part of a text that is read, as a label is judged, compared and kept: its first AUDIT_LABEL_READ characters
 * on one line. It stops reading once it has them.
 */
function lead(text: string): string {
  let line = ''
  for (const [word] of text.matchAll(WORD)) {
    line += (line ? ' ' : '') + word
    if (line.length >= AUDIT_LABEL_READ) break
  }
  return line.slice(0, AUDIT_LABEL_READ)
}
/**
 * Text with its case taken out, for comparing. Each character is folded by itself, so a text that is within another
 * stays within it. Lower-casing alone does not do that: it writes a capital sigma one way at the end of a word and
 * another way inside one. Upper-casing first also brings together what has no single capital (`ß` and `SS`).
 */
const caseless = (text: string): string => text.toUpperCase().toLowerCase().replace(/ς/g, 'σ')
const clip = (text: string): string => {
  const chars = [...text]
  return chars.length > AUDIT_LABEL_LIMIT ? `${chars.slice(0, AUDIT_LABEL_LIMIT).join('')}…` : text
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

/** On-screen text short enough for a log line, or nothing when it should not be kept at all. */
function shortLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = lead(value)
  return text && !readsLikeAddressOrPath(text) ? clip(text) : undefined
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
  if ('exactName' in target) {
    const name = guarded ? undefined : shortLabel(target.exactName), role = guarded ? undefined : shortLabel(target.role)
    return { exactName: name ?? true, ...(role ? { role } : {}) }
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
 * Whether a label shows the text its own act typed, in any case. A text of OWN_TEXT_WITHIN characters or more is
 * looked for anywhere in the label. A shorter one has to be the whole label: one or two characters are in a label
 * by chance more often than not (`1` in `Digit 1`), and leaving those labels out would hide what was typed into.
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
  if ([...typed].length < OWN_TEXT_WITHIN) return shown === caseless(typed)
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

/** The `detail` of a `screen.act` audit line. `result` is absent for an act that was refused. Never throws. */
export function actAudit(request: SessionActRequest, guarded: boolean, result?: ActResult): Record<string, unknown> {
  const base = { window: request.window, act: request.act, ...(result ? { methodUsed: result.methodUsed } : {}) }
  try {
    const { act, target, to, path, text } = request
    const at = targetOf(target, guarded)
    const end = targetOf(Array.isArray(path) && path.length ? path.at(-1) : to, guarded)
    const typed = act !== 'keys' && typeof text === 'string' ? text : undefined
    // Keys aimed at an element go into it as typed text does.
    const element = guarded ? undefined : elementOf(result?.acted, act === 'type' || act === 'set_value' || act === 'keys', typed)
    const keys = act === 'keys' ? keyNames(request) : undefined
    return {
      ...base,
      ...(at ? { target: at } : {}),
      ...(end ? { to: end } : {}),
      ...(element ? { acted: element } : {}),
      ...(typed !== undefined ? { textLength: typed.length } : {}),
      ...(keys ? { keys } : {}),
    }
  } catch { return base }
}

/** What the caller wrote that a refusal may quote back: the refs and shot ids of its targets, and an action's name. */
function quotable(request: SessionActRequest): string[] {
  const { target, to, path, name } = request as { target?: unknown; to?: unknown; path?: unknown; name?: unknown }
  const given = [target, to, ...(Array.isArray(path) ? path : [])].flatMap(t => isObject(t) ? [t.ref, t.shot] : [])
  return [...given, name].filter((text): text is string => typeof text === 'string' && [...text].length > AUDIT_LABEL_LIMIT)
}

/**
 * Why an act was refused, as an ordinary session's trail keeps it: the refusal's own message, with two changes.
 *
 * - A refusal names the ref, the shot id or the action it was given (`e9 is no longer in the window`), and a caller
 *   can write any length there. The line keeps as much of each as its detail keeps of a ref.
 * - A `keys` act refused as a bad request could not have its keys read, the message quotes them as they were
 *   written (`unknown key "…" in "…"`), and keys can spell text. That line keeps the code.
 *
 * The caller still gets the message whole.
 */
export function actRefusal(request: SessionActRequest, error: unknown): string {
  if (request.act === 'keys' && error instanceof ScreenRefusal && error.code === 'bad_request') return error.code
  let reason = error instanceof Error ? error.message : String(error)
  try {
    // Longest first, so one that starts with another is cut as itself.
    for (const given of quotable(request).sort((a, b) => b.length - a.length)) reason = reason.split(given).join(clip(given))
  } catch { /* the message as it is */ }
  return reason
}
