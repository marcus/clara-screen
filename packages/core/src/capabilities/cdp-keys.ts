/**
 * The native route's key grammar, for a page. "cmd+a", "shift+right", "return" and typed text become the events a
 * keyboard gives a page over DevTools (Input.dispatchKeyEvent): the key's name, its code, its key code, the modifier
 * flags held, and the text it types when it types any. Names and spellings are the helper's (Keys.swift), so a
 * sequence means the same on either route; the layout is the US one, as there.
 */
import { ScreenRefusal } from '../types.ts'

export type KeyModifier = 'cmd' | 'shift' | 'opt' | 'ctrl' | 'fn'

export interface PageKey {
  /** The grammar's name for the key: "return", "left", "a". */
  name: string
  /** `KeyboardEvent.key` and `code`, and the virtual key code behind `keyCode`. */
  key: string
  code: string
  keyCode: number
  /** What the key types alone and with shift. A key with neither moves, edits or does nothing by itself. */
  text?: string
  shifted?: string
}

export interface KeyCombo { mods: KeyModifier[]; key: PageKey }

/** One Input.dispatchKeyEvent. */
export interface PageKeyEvent {
  type: 'keyDown' | 'rawKeyDown' | 'keyUp'
  key: string
  code: string
  windowsVirtualKeyCode: number
  modifiers: number
  text?: string
  unmodifiedText?: string
  location?: number
  commands?: string[]
}

/** What to send for typed text: key presses for what a US keyboard has a key for, inserted text for the rest. */
export type TypingStep = { events: PageKeyEvent[] } | { insert: string }

export const KEY_GRAMMAR = 'keys are combinations separated by spaces or commas, each [modifier+]...key: modifiers cmd (command, meta, super), shift, opt (option, alt), ctrl (control), fn; keys a-z, 0-9, punctuation or its name (period, comma, slash, minus, equal, semicolon, quote, bracketleft, bracketright, backslash, grave, plus), return (enter), tab, space, delete (backspace, del), forwarddelete, escape (esc), home, end, pageup, pagedown, left, right, up, down, f1-f12; e.g. "cmd+a,2,period,5,return"'

const MODIFIER_NAMES: Record<string, KeyModifier> = {
  cmd: 'cmd', command: 'cmd', meta: 'cmd', super: 'cmd', '⌘': 'cmd', shift: 'shift', '⇧': 'shift',
  opt: 'opt', option: 'opt', alt: 'opt', '⌥': 'opt', ctrl: 'ctrl', control: 'ctrl', '⌃': 'ctrl', fn: 'fn',
}
const MODIFIER_ORDER: readonly KeyModifier[] = ['cmd', 'shift', 'opt', 'ctrl', 'fn']
/** The DevTools flag of each modifier and the key it is on a keyboard. fn has neither: a page never sees that key. */
const MODIFIER_KEYS: Record<Exclude<KeyModifier, 'fn'>, { bit: number; key: string; code: string; keyCode: number }> = {
  opt: { bit: 1, key: 'Alt', code: 'AltLeft', keyCode: 18 },
  ctrl: { bit: 2, key: 'Control', code: 'ControlLeft', keyCode: 17 },
  cmd: { bit: 4, key: 'Meta', code: 'MetaLeft', keyCode: 91 },
  shift: { bit: 8, key: 'Shift', code: 'ShiftLeft', keyCode: 16 },
}

const named = (name: string, key: string, keyCode: number, text?: string, code = key): PageKey => ({ name, key, code, keyCode, ...(text === undefined ? {} : { text }) })
const RETURN = named('return', 'Enter', 13, '\r'), TAB = named('tab', 'Tab', 9), SPACE = named('space', ' ', 32, ' ', 'Space')
const DELETE = named('delete', 'Backspace', 8), FORWARD_DELETE = named('forwarddelete', 'Delete', 46), ESCAPE = named('escape', 'Escape', 27)
const HOME = named('home', 'Home', 36), END = named('end', 'End', 35), PAGE_UP = named('pageup', 'PageUp', 33), PAGE_DOWN = named('pagedown', 'PageDown', 34)
const LEFT = named('left', 'ArrowLeft', 37), UP = named('up', 'ArrowUp', 38), RIGHT = named('right', 'ArrowRight', 39), DOWN = named('down', 'ArrowDown', 40)

const NAMED_KEYS: Record<string, PageKey> = {
  return: RETURN, enter: RETURN, ret: RETURN, tab: TAB, space: SPACE, spacebar: SPACE, delete: DELETE, backspace: DELETE, del: DELETE,
  forwarddelete: FORWARD_DELETE, fwddelete: FORWARD_DELETE, escape: ESCAPE, esc: ESCAPE, home: HOME, end: END,
  pageup: PAGE_UP, pgup: PAGE_UP, pagedown: PAGE_DOWN, pgdn: PAGE_DOWN, pgdown: PAGE_DOWN,
  left: LEFT, arrowleft: LEFT, leftarrow: LEFT, right: RIGHT, arrowright: RIGHT, rightarrow: RIGHT,
  up: UP, arrowup: UP, uparrow: UP, down: DOWN, arrowdown: DOWN, downarrow: DOWN,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, named(`f${i + 1}`, `F${i + 1}`, 112 + i)])),
}

/** The keys that type a character, by that character: letters, digits and the punctuation of a US keyboard. */
const CHAR_KEYS: Record<string, PageKey> = Object.fromEntries([
  ...Array.from('abcdefghijklmnopqrstuvwxyz', c => ({ name: c, key: c, code: `Key${c.toUpperCase()}`, keyCode: c.toUpperCase().charCodeAt(0), text: c, shifted: c.toUpperCase() })),
  ...Array.from('0123456789', (c, i) => ({ name: c, key: c, code: `Digit${c}`, keyCode: 48 + i, text: c, shifted: ')!@#$%^&*('[i]! })),
  ...([['=', '+', 'Equal', 187], ['-', '_', 'Minus', 189], ['[', '{', 'BracketLeft', 219], [']', '}', 'BracketRight', 221], ['\\', '|', 'Backslash', 220], [';', ':', 'Semicolon', 186],
    ["'", '"', 'Quote', 222], [',', '<', 'Comma', 188], ['.', '>', 'Period', 190], ['/', '?', 'Slash', 191], ['`', '~', 'Backquote', 192]] as const)
    .map(([c, shifted, code, keyCode]) => ({ name: c, key: c, code, keyCode, text: c, shifted })),
].map(k => [k.name, k]))
/** The key and whether shift is held, for every character a US keyboard types. */
const TYPED: Record<string, { key: PageKey; shift: boolean }> = Object.fromEntries([
  ...Object.values(CHAR_KEYS).flatMap(key => [[key.text!, { key, shift: false }], [key.shifted!, { key, shift: true }]]),
  [' ', { key: SPACE, shift: false }],
])

const ALIASES: Record<string, string> = {
  period: '.', dot: '.', fullstop: '.', comma: ',', slash: '/', forwardslash: '/', minus: '-', dash: '-', hyphen: '-', equal: '=', equals: '=', plus: '=',
  semicolon: ';', quote: "'", apostrophe: "'", singlequote: "'", bracketleft: '[', lbracket: '[', leftbracket: '[', openbracket: '[',
  bracketright: ']', rbracket: ']', rightbracket: ']', closebracket: ']', backslash: '\\', grave: '`', backtick: '`', backquote: '`',
}

/** With fn held a Mac keyboard sends another key, and the page sees only that one. */
const FN_KEYS: Record<string, PageKey> = { left: HOME, right: END, up: PAGE_UP, down: PAGE_DOWN, delete: FORWARD_DELETE }

/**
 * Session shortcuts no agent sends, as on the native route: by key, whatever its spelling, and by modifier superset.
 * A page would not log anyone out, but a sequence is refused or sent the same way whichever route carries it.
 */
const BLOCKED: readonly { mods: KeyModifier[]; key: string; what: string }[] = [
  { mods: ['cmd', 'shift'], key: 'q', what: 'log out' },
  { mods: ['cmd', 'opt'], key: 'escape', what: 'Force Quit' },
  { mods: ['cmd', 'ctrl'], key: 'q', what: 'lock the screen' },
  { mods: ['cmd', 'shift'], key: 'delete', what: 'Empty Trash' },
]

/**
 * What the browser itself does for a command or control combination on a Mac before the page's editor sees the key:
 * it names an editing command. DevTools key events skip that step, so the command travels with the event. Arrows,
 * option combinations, delete, return and tab need none: the page's editor knows them from the key alone.
 */
const EDIT_COMMANDS: Record<string, string> = {
  'cmd+a': 'selectAll', 'cmd+c': 'copy', 'cmd+x': 'cut', 'cmd+v': 'paste', 'cmd+z': 'undo', 'cmd+shift+z': 'redo',
  'cmd+left': 'moveToLeftEndOfLine', 'cmd+right': 'moveToRightEndOfLine', 'cmd+up': 'moveToBeginningOfDocument', 'cmd+down': 'moveToEndOfDocument',
  'cmd+shift+left': 'moveToLeftEndOfLineAndModifySelection', 'cmd+shift+right': 'moveToRightEndOfLineAndModifySelection',
  'cmd+shift+up': 'moveToBeginningOfDocumentAndModifySelection', 'cmd+shift+down': 'moveToEndOfDocumentAndModifySelection',
  'cmd+delete': 'deleteToBeginningOfLine', 'cmd+forwarddelete': 'deleteToEndOfLine',
}

const written = (combo: KeyCombo): string => [...MODIFIER_ORDER.filter(m => combo.mods.includes(m)), combo.key.name].join('+')

/** "cmd+shift+s" or "return". The key is the last part; "+" itself is written "plus". */
export function parseKeyCombo(text: string): KeyCombo {
  const parts = text.split('+').map(p => p.trim())
  const last = parts.at(-1)
  if (!last) throw new ScreenRefusal('bad_request', `empty key in "${text}"`)
  const mods: KeyModifier[] = []
  for (const part of parts.slice(0, -1)) {
    const mod = MODIFIER_NAMES[part.toLowerCase()]
    if (!mod) throw new ScreenRefusal('bad_request', `unknown modifier "${part}" in "${text}"`)
    if (!mods.includes(mod)) mods.push(mod)
  }
  const lower = last.toLowerCase()
  const key = NAMED_KEYS[lower] ?? CHAR_KEYS[ALIASES[lower] ?? lower]
  if (!key) throw new ScreenRefusal('bad_request', `unknown key "${last}" in "${text}"`, { detail: { reason: 'unknown_key' } })
  return { mods, key }
}

/**
 * Splits a written sequence on spaces and commas. A comma is the key itself only straight after a "+" ("cmd+,") or
 * as the whole text; anywhere else it separates, and the key is written "comma".
 */
function splitKeys(text: string): string[] {
  if (text.trim() === ',') return [',']
  const out: string[] = []
  let current = ''
  for (const ch of text) {
    if (/\s/.test(ch) || (ch === ',' && !current.endsWith('+'))) { if (current) out.push(current); current = ''; continue }
    current += ch
  }
  if (current) out.push(current)
  return out
}

/**
 * A sequence such as "cmd+a delete", "cmd+a,delete" or ["cmd+a", "delete"]. Every combination is parsed and checked
 * here, before any key is sent, so a bad name anywhere in the list means nothing was sent.
 */
export function parseKeys(sequence: string | readonly string[]): KeyCombo[] {
  const items = (typeof sequence === 'string' ? [sequence] : [...sequence]).flatMap(splitKeys)
  if (items.length < 1 || items.length > 32) throw new ScreenRefusal('bad_request', 'between 1 and 32 key combinations')
  return items.map((item, index) => {
    try {
      const combo = parseKeyCombo(item)
      const blocked = BLOCKED.find(b => b.key === combo.key.name && b.mods.every(m => combo.mods.includes(m)))
      if (blocked) throw new ScreenRefusal('bad_request', `${written(combo)} would ${blocked.what}; session shortcuts are never sent`, { detail: { reason: 'blocked_shortcut' } })
      return combo
    } catch (error) {
      if (!(error instanceof ScreenRefusal)) throw error
      const unknown = error.detail?.reason === 'unknown_key'
      if (items.length === 1 && !unknown) throw error
      const place = items.length > 1 ? ` (key ${index + 1} of ${items.length}); nothing was sent` : ''
      throw new ScreenRefusal('bad_request', error.message + place, { detail: { ...error.detail, index, count: items.length, sent: 0, ...(unknown ? { grammar: KEY_GRAMMAR } : {}) } })
    }
  })
}

/** The DevTools modifier flags for a list of modifier names, as `act` takes them in `mods`. Unknown names are refused. */
export function modifierFlags(mods: readonly string[] = []): number {
  return mods.reduce((flags, name) => {
    const mod = MODIFIER_NAMES[name.toLowerCase()]
    if (!mod) throw new ScreenRefusal('bad_request', `unknown modifier "${name}"`)
    return mod === 'fn' ? flags : flags | MODIFIER_KEYS[mod].bit
  }, 0)
}

/**
 * The events of one combination, as a keyboard sends them: each modifier down, the key down and up, each modifier up
 * in reverse, every event carrying the flags held at that moment.
 */
export function keyEvents(combo: KeyCombo): PageKeyEvent[] {
  const fn = combo.mods.includes('fn')
  const key = (fn && FN_KEYS[combo.key.name]) || combo.key
  const mods = combo.mods.filter((m): m is Exclude<KeyModifier, 'fn'> => m !== 'fn')
  const out: PageKeyEvent[] = []
  let flags = 0
  const modifier = (mod: Exclude<KeyModifier, 'fn'>, type: 'rawKeyDown' | 'keyUp'): PageKeyEvent => {
    const m = MODIFIER_KEYS[mod]
    return { type, key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: flags, location: 1 }
  }
  for (const mod of mods) { flags |= MODIFIER_KEYS[mod].bit; out.push(modifier(mod, 'rawKeyDown')) }
  // A key types only with nothing held but shift: command and control make a shortcut of it, and the characters of
  // the option layer are not produced here.
  const shift = mods.includes('shift'), typing = mods.every(m => m === 'shift')
  const text = typing ? shift ? key.shifted ?? key.text : key.text : undefined
  const base = { key: typing && shift ? key.shifted ?? key.key : key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, modifiers: flags }
  const command = EDIT_COMMANDS[written({ mods, key })]
  out.push({ type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: key.text ?? text } : {}), ...(command ? { commands: [command] } : {}) })
  out.push({ type: 'keyUp', ...base })
  for (const mod of [...mods].reverse()) { flags &= ~MODIFIER_KEYS[mod].bit; out.push(modifier(mod, 'keyUp')) }
  return out
}

/** The most characters one `type` takes on a page, as on the native route (ActRequest.maxText in Methods.swift). */
export const MAX_TYPED_TEXT = 10_000
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * Refuses text that is longer than one `type` takes on a page, before anything is sent. A character that has a key
 * is a press and a release, each a message the page answers, so 20,000 characters are 40,000 of them and a text of
 * any length would hold the page for as long as that takes. Characters are counted as the native route counts
 * them: an emoji sequence is one, and so is a line break written as two.
 */
export function typedTextLimit(text: string): void {
  // No text has more characters than it has code units.
  if (text.length <= MAX_TYPED_TEXT) return
  const each = GRAPHEMES.segment(text)[Symbol.iterator]()
  let count = 0
  while (count <= MAX_TYPED_TEXT && !each.next().done) count += 1
  if (count <= MAX_TYPED_TEXT) return
  throw new ScreenRefusal('bad_request', `text is at most ${MAX_TYPED_TEXT} characters in one act, on a page as in a window; send a longer text in parts, each a type of its own, or whole with intent set_field and strategy cdp, which puts it in place of what the field holds and presses no key`, {
    retryable: false, detail: { reason: 'text_too_long', limit: MAX_TYPED_TEXT },
  })
}

/**
 * Typed text as a keyboard gives it to a page. A newline is the Return key and a tab the Tab key, so a field that acts
 * on them does. A character a US keyboard has a key for is that key's press, with the shift flag where it takes shift,
 * so the page gets keydown, keypress, input and keyup. Anything else (an accented letter, a script with no key here,
 * an emoji) is inserted as text, whole, the way an input method commits it: the page gets its input events and no key
 * event, and a dead-key sequence is not played. Text outside the Basic Multilingual Plane is never split.
 */
export function typingSteps(text: string): TypingStep[] {
  const steps: TypingStep[] = []
  const press = (key: PageKey, shift: boolean): void => {
    const typed = shift ? key.shifted! : key.text
    const base = { key: shift ? key.shifted! : key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, modifiers: shift ? MODIFIER_KEYS.shift.bit : 0 }
    steps.push({ events: [{ type: typed ? 'keyDown' : 'rawKeyDown', ...base, ...(typed ? { text: typed, unmodifiedText: key.text ?? typed } : {}) }, { type: 'keyUp', ...base }] })
  }
  let loose = ''
  const flush = (): void => { if (loose) steps.push({ insert: loose }); loose = '' }
  const chars = Array.from(text)
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!
    if (ch === '\r' || ch === '\n') { flush(); press(RETURN, false); if (ch === '\r' && chars[i + 1] === '\n') i += 1; continue }
    if (ch === '\t') { flush(); press(TAB, false); continue }
    const typed = TYPED[ch]
    if (typed) { flush(); press(typed.key, typed.shift) } else loose += ch
  }
  flush()
  return steps
}
