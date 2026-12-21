import { normaliseRole } from '../capabilities/ax-backend.ts'
import { ScreenRefusal } from '../types.ts'
import type { ScreenErrorCode } from '../types.ts'

/**
 * Bindings of a batch. A step may be named (`as`), and a later step may take what the named step found, written
 * `$name.field` in the place the value goes. There are four fields, and each is a lookup and nothing more:
 *
 *   window  as `window`: the named step's own window, or the one window a desktop_windows or desktop_open step
 *           listed, or the one an orient call chose
 *   opened  as `window`: the new window that stays after the named act or intent, as `$new` is after the last one
 *   ref     as `target`: the one match of the named desktop_ax search by `exactName`
 *   value   as `text`:   the value of that match, from a read of it by its ref
 *
 * Nothing here asks anything of the desktop. `planBindings` settles before the first step runs all that can be
 * settled then: names, order, fields and places. The rest is read when the step that asks runs, from what the
 * named step answered, and a binding that names nothing then refuses that step with what there was to choose from.
 * A search says of its match a line, which flattens line breaks and quotes and cuts a long text, and the element's
 * own text only where that line was cut. So the batch reads the match by its ref for a value (`valueOfRead`).
 *
 * Which element a search matched is said by the read itself (`uniqueRef`), and the helper says it of a search for a
 * whole name only: a search by `query` or `role` answers lines and names no element, however many it found. So a
 * ref and a value are asked of a step that searches by `exactName`, and of no other. That is settled before step one.
 */

export const BINDING_FIELDS = ['window', 'opened', 'ref', 'value'] as const
export type BindingField = typeof BINDING_FIELDS[number]

/** The tools that take a bound window: the ones that take `$new`. */
export const BOUND_WINDOW_TOOLS: readonly string[] = ['desktop_ax', 'desktop_look', 'desktop_read_text', 'desktop_window', 'desktop_consent', 'desktop_act', 'desktop_intent', 'desktop_vla', 'desktop_note']
/**
 * The most bytes of a value that is given to a step as its text, and what the read by ref that it is taken from
 * asks for of each text. A longer value comes back cut and is refused, not written: half a value in a field reads
 * like the value.
 */
export const MAX_BOUND_TEXT_BYTES = 512
/** The most windows or lines a refusal lists to choose from. `matches` beside them counts all there were. */
export const MAX_BINDING_CANDIDATES = 8

/** One `$name.field` in a step. */
export interface BindingUse {
  /** As the step wrote it. */
  text: string
  name: string
  field: BindingField
  /** The index of the step that has the name. */
  from: number
}
/** What a step binds, by the argument it goes in. */
export interface StepBindings { window?: BindingUse; target?: BindingUse; text?: BindingUse }
export interface BindingPlan {
  /** The step each name stands for. */
  names: ReadonlyMap<string, number>
  /** The steps that bind something, by index. */
  uses: ReadonlyMap<number, StepBindings>
  /** The named acts and intents a later step asks `opened` of: the window each opens is watched for. */
  openers: ReadonlySet<number>
}
/** A step as the batch has it once its keys are checked: the tool, its arguments, and the name it was given. */
export interface PlannedStep { tool: string; args: Record<string, unknown>; as?: unknown }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const bad = (message: string): ScreenRefusal => new ScreenRefusal('bad_request', message)
const quoted = (value: unknown): string => { const text = JSON.stringify(value) ?? String(value); return text.length > 60 ? `${text.slice(0, 60)}...` : text }
const cut = (text: string, most: number): string => text.length > most ? `${text.slice(0, most)}…` : text

const NAME = /^[a-z][a-z0-9_]{0,31}$/
/** `$new` and `$opened` are windows already. A step named so would read as one of them. */
const RESERVED: readonly string[] = ['new', 'opened']
/** Anything written like a binding, so that a name in capitals or a field that does not exist is refused and not sent as text. */
const FORM = /^\$([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_]+)$/
const PLACE: Readonly<Record<BindingField, keyof StepBindings>> = { window: 'window', opened: 'window', ref: 'target', value: 'text' }

/** A string written as a binding, whatever it names. */
export function bindingForm(value: unknown): { name: string; field: string } | undefined {
  const m = typeof value === 'string' ? FORM.exec(value) : null
  return m ? { name: m[1]!, field: m[2]! } : undefined
}

/** A window given as a number or its digits, as a tool reads one. Nothing for `$new`, a binding or `foreground`. */
function literalWindow(value: unknown): number | undefined {
  const w = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value
  return typeof w === 'number' && Number.isInteger(w) ? w : undefined
}

/** Why a step cannot give a field, in the words that follow the binding in a refusal. Nothing when it can. */
function cannotGive(field: BindingField, from: number, step: PlannedStep): string | undefined {
  const it = `steps[${from}]`
  if (field === 'window') {
    if (step.tool === 'desktop_windows') return step.args.gone === true ? `${it} waits for windows to go and lists none` : undefined
    if (step.tool === 'desktop_open') return undefined
    return step.args.window === undefined || step.args.window === null || step.args.window === 'foreground' ? `${it} (${step.tool}) has no window to give` : undefined
  }
  if (field === 'opened') return step.tool === 'desktop_act' || step.tool === 'desktop_intent' ? undefined : `it is the window an act or intent opened, and ${it} is a ${step.tool}`
  if (step.tool !== 'desktop_ax') return `it is of the one match of a desktop_ax search by exactName, and ${it} is a ${step.tool}`
  if (!step.args.exactName) {
    const by = step.args.query ? 'query' : step.args.role ? 'role' : undefined
    return by
      ? `it is of the one match of a search by exactName, and ${it} searches by ${by}: only a search for a whole name says which element matched. Give ${it} exactName, with role to tell two of a name apart`
      : `it is of the one match of a search by exactName, and ${it} has no exactName`
  }
  if (step.args.gone === true) return `${it} waits for its match to go and finds none`
  if ((literalWindow(step.args.window) ?? 0) < 0) return `${it} reads a page, and a page read gives no refs: aim by name there`
  return undefined
}

/** Why a tool does not take a field where it was written. Nothing when it does. */
function cannotTake(field: BindingField, step: PlannedStep): string | undefined {
  if (PLACE[field] === 'window') return BOUND_WINDOW_TOOLS.includes(step.tool) ? undefined : `is a window for ${BOUND_WINDOW_TOOLS.join(', ')}, not for ${step.tool}`
  if (field === 'ref') return step.tool === 'desktop_act' || step.tool === 'desktop_intent' ? undefined : `is a target for desktop_act and desktop_intent, not for ${step.tool}`
  const writes = step.tool === 'desktop_act' ? step.args.act === 'type' || step.args.act === 'set_value'
    : step.tool === 'desktop_intent' && (step.args.verb === 'set_field' || step.args.verb === 'choose')
  return writes ? undefined : 'is the text of a type or set_value act, or of a set_field or choose intent, and of nothing else'
}

/**
 * The bindings of a batch, checked as far as they can be before its first step: every refusal here is `bad_request`
 * and nothing has run. Nothing for a batch that names no step, which is then read exactly as it was before there
 * were names: a text that looks like a binding is that text.
 *
 * In a batch that names a step, `window`, `target` and `text` are where a binding goes, and a string of that form
 * there has to name a step before it and a field that step can give. Elsewhere a string that names one of the
 * batch's steps is refused, since it would be sent as written. Nothing deeper than a step's own arguments is read.
 *
 * Two rules of the batch are worked out from window numbers before step one: which window a held foreground is
 * for, and which click the keys that name no target follow in their window. A bound window has no number yet. So
 * the first step that names a window under `holdForeground` may not bind it, and keys or text with no target are
 * refused in a bound window and after a click or press in one. Neither rule then ever meets a bound window, and a
 * batch is stopped where it was stopped before.
 */
export function planBindings(steps: readonly PlannedStep[], holdForeground = false): BindingPlan | undefined {
  const names = new Map<string, number>()
  for (const [i, step] of steps.entries()) {
    if (step.as === undefined) continue
    if (typeof step.as !== 'string' || !NAME.test(step.as)) throw bad(`steps[${i}]: as is a name for this step: a lowercase letter, then up to 31 more lowercase letters, digits or underscores, not ${quoted(step.as)}`)
    if (RESERVED.includes(step.as)) throw bad(`steps[${i}]: as cannot be "${step.as}": "$new" and "$opened" are the window an act opened`)
    const taken = names.get(step.as)
    if (taken !== undefined) throw bad(`steps[${i}]: as "${step.as}" is the name of steps[${taken}] already`)
    names.set(step.as, i)
  }
  if (!names.size) return undefined

  const uses = new Map<number, StepBindings>()
  const openers = new Set<number>()
  for (const [i, step] of steps.entries()) {
    const found: StepBindings = {}
    for (const [key, value] of Object.entries(step.args)) {
      const form = bindingForm(value)
      if (!form) {
        const ref = key === 'target' && isObject(value) ? value.ref : undefined, inner = bindingForm(ref)
        if (inner && names.has(inner.name)) throw bad(`steps[${i}]: target {ref: ${quoted(ref)}}: write a bound target as the string ${quoted(ref)}`)
        continue
      }
      const text = value as string, from = names.get(form.name)
      const place = key === 'window' || key === 'target' || key === 'text'
      if (from === undefined) {
        // A text of another kind that only looks like one, as a query may: it is sent as written.
        if (!place) continue
        throw bad(`steps[${i}]: ${key} ${quoted(text)} names no step. Named in this batch: ${[...names.keys()].join(', ')}${key === 'window' ? '' : '. To send those characters themselves, use a batch that names no step'}`)
      }
      if (!place) throw bad(`steps[${i}]: ${key} ${quoted(text)}: a binding goes in window, target or text of a step, and nowhere else`)
      if (from >= i) throw bad(`steps[${i}]: ${key} ${quoted(text)} is asked of steps[${from}], which ${from === i ? 'is this step' : 'runs after this one'}: name an earlier step`)
      if (!(BINDING_FIELDS as readonly string[]).includes(form.field)) throw bad(`steps[${i}]: ${key} ${quoted(text)}: a named step has ${BINDING_FIELDS.join(', ')}, not ${form.field}`)
      const field = form.field as BindingField
      if (PLACE[field] !== key) throw bad(`steps[${i}]: ${quoted(text)} goes in ${PLACE[field]}, not in ${key}`)
      const refused = cannotTake(field, step) ?? cannotGive(field, from, steps[from]!)
      if (refused) throw bad(`steps[${i}]: ${quoted(text)}${refused.startsWith('is ') ? ' ' : ': '}${refused}`)
      found[key] = { text, name: form.name, field, from }
      if (field === 'opened') openers.add(from)
    }
    if (!found.window && !found.target && !found.text) continue
    uses.set(i, found)
    // A ref means something in the window it was read in, and in no other. Where both are numbers it is known now.
    if (found.target) {
      const read = literalWindow(steps[found.target.from]!.args.window), here = literalWindow(step.args.window)
      if (read !== undefined && here !== undefined && read !== here) {
        throw bad(`steps[${i}]: ${quoted(found.target.text)} was read in window ${read} (steps[${found.target.from}]) and this step is in window ${here}: a ref belongs to the window it was read in`)
      }
    }
  }

  if (holdForeground) {
    const first = steps.findIndex(step => BOUND_WINDOW_TOOLS.includes(step.tool))
    const bound = uses.get(first)?.window
    if (bound) throw bad(`holdForeground holds the window of the first step that names one, and steps[${first}] names ${quoted(bound.text)}, which is not known before the batch runs: give that step a window number`)
  }
  const why = 'the click before such keys is held to its effect by window number, worked out before step one'
  let clicked: { step: number; text: string } | undefined
  for (const [i, step] of steps.entries()) {
    if (step.tool !== 'desktop_act' && step.tool !== 'desktop_intent') continue
    const action = step.tool === 'desktop_act' ? step.args.act : step.args.verb
    const bound = uses.get(i)?.window
    if ((action === 'type' || action === 'keys') && step.args.target === undefined) {
      if (bound) throw bad(`steps[${i}]: ${action} with no target in ${quoted(bound.text)}: ${why}. Give this step a target, or a window number`)
      if (clicked) throw bad(`steps[${i}]: ${action} with no target after steps[${clicked.step}] clicked in ${quoted(clicked.text)}, which may be this window: ${why}. Give this step a target, or steps[${clicked.step}] a window number`)
    }
    if (bound && (action === 'click' || action === 'press')) clicked ??= { step: i, text: bound.text }
  }
  return { names, uses, openers }
}

/**
 * A step's arguments as they are checked before step one: each bound value stands in by its type, as `$new` stands
 * in as window 1. What the tool refuses about the rest of the call it refuses then. What it has to say about the
 * bound value itself it says when the step runs and the value is known.
 */
export function standIn(args: Record<string, unknown>, bound: StepBindings): Record<string, unknown> {
  return { ...args, ...(bound.window ? { window: 1 } : {}), ...(bound.target ? { target: 'ref:e1' } : {}), ...(bound.text ? { text: 'x' } : {}) }
}

/**
 * The refusal of a step whose binding names nothing, or more than one thing. `binding` and `from` in the detail say
 * which binding and which step it was asked of, `reason` why, and `candidates` what there was to choose from.
 */
export function unbound(use: BindingUse, code: ScreenErrorCode, reason: string, message: string, detail: Record<string, unknown> = {}): ScreenRefusal {
  return new ScreenRefusal(code, `${quoted(use.text)} ${message}`, { detail: { binding: use.text, from: use.from, reason, ...detail } })
}

/**
 * The refusal of a step whose value could not be read: the read of the match by its ref was refused. The step is
 * refused with that read's own code, so a caller that policy keeps from reading is told so, and `read` in the
 * detail has what the read said beside it.
 */
export function unreadValue(use: BindingUse, ref: string, refusal: ScreenRefusal): ScreenRefusal {
  return unbound(use, refusal.code, 'unread', `was not read: the read of ${ref}, the match of steps[${use.from}], was refused: ${refusal.message}`,
    { ref, ...(refusal.detail ? { read: refusal.detail } : {}) })
}

type Candidate = { window: number; title: string; width?: number; height?: number }
const candidateOf = (w: Record<string, unknown>): Candidate => ({
  window: w.window as number, title: typeof w.title === 'string' ? w.title : '',
  ...(isObject(w.frame) && typeof w.frame.width === 'number' && typeof w.frame.height === 'number' ? { width: w.frame.width, height: w.frame.height } : {}),
})
const said = (c: Candidate | string): string => typeof c === 'string' ? cut(c, 160)
  : `${c.window} ${c.title ? JSON.stringify(cut(c.title, 40)) : '(no title)'}${c.width !== undefined ? ` ${c.width}×${c.height}` : ''}`

/** The one window of a list, or the refusal that says there was none, or which there were. */
function oneWindow(use: BindingUse, listed: readonly (Candidate | string)[], numbers: readonly unknown[], none: string): number {
  const whole = numbers.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
  if (numbers.length === 1 && whole.length === 1) return whole[0]!
  if (!whole.length) throw unbound(use, 'no_window', 'none', `names no window: steps[${use.from}] ${none}`, { matches: 0 })
  const shown = listed.slice(0, MAX_BINDING_CANDIDATES), more = listed.length - shown.length
  throw unbound(use, 'stale_ref', 'several', `names ${numbers.length} windows where one was expected: ${shown.map(said).join(', ')}${more > 0 ? ` and ${more} more` : ''}. Use the number of the one you mean, or narrow steps[${use.from}] until it lists one`,
    { matches: numbers.length, candidates: shown.map(c => typeof c === 'string' ? cut(c, 160) : c) })
}

/**
 * The window a desktop_windows step listed, when it listed one: as objects, or as lines, which start with the number.
 * An orient call lists every window that fits and names the one it chose to start in: that one, or none when it
 * chose none, whatever else is listed.
 */
export function windowOfListing(use: BindingUse, result: unknown): number {
  const r = isObject(result) ? result : {}
  if (isObject(r.orient)) {
    if (typeof r.orient.window === 'number' && Number.isInteger(r.orient.window)) return r.orient.window
    throw unbound(use, 'no_window', 'none', `names no window: steps[${use.from}] chose none to start in${typeof r.orient.reason === 'string' ? ` (${r.orient.reason})` : ''}`, { matches: 0 })
  }
  if (Array.isArray(r.windows)) {
    const windows = r.windows.filter(isObject)
    return oneWindow(use, windows.map(candidateOf), windows.map(w => w.window), 'listed none')
  }
  const lines = Array.isArray(r.lines) ? r.lines.filter((line): line is string => typeof line === 'string') : []
  return oneWindow(use, lines, lines.map(line => { const m = /^(-?\d+) /.exec(line); return m ? Number(m[1]) : undefined }), 'listed none')
}

/** The window a desktop_open step opened: the one window it lists, which for a page is the window the page is in. */
export function windowOfOpen(use: BindingUse, result: unknown): number {
  const r = isObject(result) ? result : {}
  const windows = Array.isArray(r.windows) ? r.windows.filter(isObject) : []
  return oneWindow(use, windows.map(candidateOf), windows.map(w => w.window), r.timedOut === true ? 'showed none in its wait' : 'showed none')
}

/**
 * The ref of the one match of a search. The read says it has one (`uniqueRef`) only when one element matched and
 * the read was not cut short, so a match beside others that were left out is never taken for the only one. It says
 * so of a search by `exactName` alone, which is why no other search is asked for a ref (`cannotGive`).
 */
export function refOfRead(use: BindingUse, result: unknown): string {
  const r = isObject(result) ? result : {}
  if (typeof r.uniqueRef === 'string' && r.uniqueRef) return r.uniqueRef
  const matches = typeof r.refs === 'number' ? r.refs : 0
  const lines = (typeof r.text === 'string' ? r.text : '').split('\n').map(line => line.trim()).filter(Boolean)
  const candidates = lines.slice(0, MAX_BINDING_CANDIDATES).map(line => cut(line, 160))
  const away = typeof r.offscreen === 'number' && r.offscreen > 0 ? r.offscreen : 0
  if (r.truncated === true) throw unbound(use, 'stale_ref', 'cut', `names no one element: the read of steps[${use.from}] was cut short, so a match in it is not known to be the only one. Narrow that search`, { matches, candidates })
  if (matches === 0) throw unbound(use, 'stale_ref', 'none', `names no element: steps[${use.from}] matched none${away ? `, and ${away} out of view were not read (offscreen: true reads them)` : ''}`, { matches, ...(away ? { offscreen: away } : {}) })
  if (matches > 1) throw unbound(use, 'stale_ref', 'several', `names ${matches} elements where one was expected. Use the ref of the one you mean, from the text of steps[${use.from}], or narrow that search`, { matches, candidates })
  throw unbound(use, 'stale_ref', 'no_ref', `names no ref: the one match of steps[${use.from}] has none, as a line of a page read has none. Aim by name there`, { matches, candidates })
}

/**
 * The value of the one match of a search, whole: `ref` is that match (`refOfRead`) and `read` what a read of it by
 * its ref answered, which has the element's own text. A static text is named by what it shows and has no value
 * beside that, so its name is its value. Refused: a match of another kind that says no value beside its name (a
 * read leaves out a value that only repeats the name, so it cannot be told from none), an empty one (a field that
 * is not filled in yet would empty the field it is written to), a password field, and a value that the read cut or
 * that is longer than MAX_BOUND_TEXT_BYTES.
 */
export function valueOfRead(use: BindingUse, ref: string, read: unknown): string {
  const element = isObject(read) && isObject(read.element) && read.element.ref === ref ? read.element : undefined
  if (!element) throw unbound(use, 'stale_ref', 'no_value', `names no value: the read of ${ref}, the match of steps[${use.from}], says nothing of that element`)
  const role = typeof element.role === 'string' ? element.role : ''
  if (element.secure === true) throw unbound(use, 'stale_ref', 'secure', `names no value: the match of steps[${use.from}] is a password field, and its value is not read`)
  const named = normaliseRole(role) === 'statictext'
  const value = typeof element.value === 'string' ? element.value : named && typeof element.label === 'string' ? element.label : undefined
  const left = typeof element.value === 'string' ? element.valueLeft : element.labelLeft
  if (value === undefined) throw unbound(use, 'stale_ref', 'no_value', `names no value: the match of steps[${use.from}], ${ref} ${role}, says none beside its name`)
  if (value === '') throw unbound(use, 'stale_ref', 'empty', `names an empty value: the match of steps[${use.from}], ${ref} ${role}, has nothing in it`)
  if (left !== undefined || Buffer.byteLength(value) > MAX_BOUND_TEXT_BYTES) {
    throw unbound(use, 'stale_ref', 'value_cut', `names a value of more than ${MAX_BOUND_TEXT_BYTES} bytes, which is not written in part. Read ${ref} by ref with desktop_ax and send its text`)
  }
  return value
}
