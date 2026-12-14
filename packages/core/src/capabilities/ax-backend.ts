/**
 * Accessibility through the helper: read a window's tree, find elements, and act on them without touching the
 * pointer (AXPress, AXSetValue, named actions, the menu bar). Everything here runs in the background.
 */
import { ScreenRefusal } from '../types.ts'
import type { AxTreeOptions, AxTreeReply, HelperClient } from './helper-port.ts'
import type { ActResult, BackendHealth, CapabilityBackend, SurfaceTarget } from './types.ts'

/** What is open over a window. A menu is on top of a popover, which is on top of a sheet or a dialog. */
export type AxSurface = 'dialog' | 'sheet' | 'popover' | 'menu'
export interface AxNode {
  ref: string; role: string; label: string; depth: number; value?: string; rest: string
  /** The tree marks it `disabled`: it takes no press. */
  disabled?: boolean
  /** The tree marks it `offscreen`: it lies outside the visible part of the window, and only an offscreen read lists it. */
  offscreen?: boolean
  /** The open surface it is in: under an `open menu:` line, inside a listed sheet, popover or menu, or `in Dialog "Save"` on its line. */
  surface?: AxSurface
}
export interface AxQuery { ref?: string; role?: string; name?: string; text?: string }
export interface AxMatchOptions {
  /** Put what is in an open surface first. Off for a menu-bar read, where every item is in a menu. Default true. */
  surfaces?: boolean
}
export interface AxFindOptions {
  menubar?: boolean
  fresh?: boolean
  /** When nothing in view matches, look once past the visible part of the window. */
  offscreen?: boolean
}

const LINE = /^(\s*)(\S+) (\S+) "((?:[^"\\]|\\.)*)"(.*)$/
const VALUE = / value="((?:[^"\\]|\\.)*)"/
const DISABLED = /(^|\s)disabled(\s|$)/
const OFFSCREEN = /(^|\s)offscreen(\s|$)/
const QUOTED = /"(?:[^"\\]|\\.)*"/g
/** The breadcrumb a flat query result ends with: `in Dialog "Save"`, `in Sheet`, `in Popover`, `in Menu "File"`. */
const CRUMB = / in (Dialog|Sheet|Popover|Menu)(?: "")?$/
const SURFACE_ROLES: Readonly<Record<string, AxSurface>> = { sheet: 'sheet', popover: 'popover', menu: 'menu', dialog: 'dialog' }
/** How a surface listed under `open surfaces:` counts when it comes up again in the tree. A window there is a dialog. */
const HEAD_ROLES: Readonly<Record<string, AxSurface>> = { ...SURFACE_ROLES, window: 'dialog', drawer: 'sheet' }
const SURFACE_RANK: Readonly<Record<AxSurface, number>> = { dialog: 1, sheet: 1, popover: 2, menu: 3 }

/** Controls that take a press or a value themselves. */
export const AX_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button', 'popupbutton', 'menubutton', 'checkbox', 'radiobutton', 'menuitem', 'menubaritem', 'dockitem', 'link', 'textfield', 'securetextfield', 'textarea', 'searchfield',
  'incrementor', 'slider', 'combobox', 'tab', 'switch', 'segmentedcontrol', 'disclosuretriangle', 'colorwell',
])
/** Structure around controls: a press on one of these seldom does what a press on the control inside it does. */
export const AX_CONTAINER_ROLES: ReadonlySet<string> = new Set([
  'row', 'group', 'window', 'statictext', 'list', 'table', 'outline', 'scrollarea', 'webarea', 'sheet', 'dialog', 'toolbar', 'unknown',
])

/** `AXButton`, `button` and `Button` are the same role. */
export const normaliseRole = (role: string): string => role.replace(/^AX/, '').toLowerCase()
const fold = (s: string): string => s.trim().replace(/\s+/g, ' ').replace(/…$|\.\.\.$/, '').toLowerCase()
/** 0 a control, 2 a container, 1 anything else (an image, a cell, a heading). */
const tier = (node: AxNode): number => { const r = normaliseRole(node.role); return AX_INTERACTIVE_ROLES.has(r) ? 0 : AX_CONTAINER_ROLES.has(r) ? 2 : 1 }

/**
 * The helper's tree text as nodes: `<indent><ref> <role> "<label>" ...`. Lines that are notes are skipped. Each node
 * is marked with the open surface it is in, when the text says so: everything after an `open menu:` line, whatever
 * is indented under a sheet, popover or menu (or under a surface listed after `open surfaces:`), and a flat query
 * result whose line ends `in Dialog`, `in Sheet`, `in Popover` or `in Menu`.
 */
export function parseAxText(text: string): AxNode[] {
  const nodes: AxNode[] = []
  const heads = new Map<string, AxSurface>()
  /** Surfaces the current line is indented under, innermost last. */
  let open: { indent: number; surface: AxSurface }[] = []
  let listing = false, menu = false
  for (const line of text.split('\n')) {
    const header = line.trim()
    if (header === 'open surfaces:') { listing = true; menu = false; open = []; continue }
    if (header === 'open menu:') { menu = true; listing = false; open = []; continue }
    const m = LINE.exec(line)
    if (!m) continue
    const indent = m[1]!.length, role = normaliseRole(m[3]!), bare = m[5]!.replace(QUOTED, '""')
    // The list of open surfaces has no closing line: it ends at the first line that is not a surface at the left edge.
    if (listing && indent === 0 && HEAD_ROLES[role]) heads.set(m[2]!, HEAD_ROLES[role])
    else listing = false
    while (open.length && open.at(-1)!.indent >= indent) open.pop()
    const crumb = CRUMB.exec(bare)?.[1]?.toLowerCase() as AxSurface | undefined
    const surface: AxSurface | undefined = menu ? 'menu' : crumb ?? open.at(-1)?.surface
    const own = listing ? undefined : heads.get(m[2]!) ?? SURFACE_ROLES[role]
    if (own) open.push({ indent, surface: own })
    const value = VALUE.exec(m[5]!)
    // A flag is a bare word after the quoted parts, so a value that says "disabled" or "offscreen" is not one.
    const disabled = DISABLED.test(bare), offscreen = OFFSCREEN.test(bare)
    nodes.push({
      ref: m[2]!, role: m[3]!, label: m[4]!, depth: Math.floor(indent / 2), rest: m[5]!.trim(),
      ...(value ? { value: value[1]! } : {}), ...(disabled ? { disabled: true } : {}), ...(offscreen ? { offscreen: true } : {}),
      ...(surface ? { surface } : {}),
    })
  }
  return nodes
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const cutAt = (text: string, width: number): boolean => text.endsWith('…') && [...GRAPHEMES.segment(text)].length === width + 1

/**
 * How many labels and values a tree text shows only in part, for a helper from before it counted them (`clipped`):
 * that helper cut a label at 80 characters and a value at 60 and ended each with an ellipsis.
 */
export function countCutTexts(text: string): number {
  let cut = 0
  for (const node of parseAxText(text)) cut += Number(cutAt(node.label, 80)) + Number(node.value !== undefined && cutAt(node.value, 60))
  return cut
}

/**
 * Matches for a query, best first. A role, when given, must match. The order:
 *   1. a control in what is open on top (a menu, then a popover, then a sheet or dialog) before the window behind it
 *   2. a control (button, pop-up, field, menu item) before anything else, and structure (row, group, window, static
 *      text) last: `AXPopUpButton "Brush"` before `AXWindow "Brush"`
 *   3. an exact label before one that only contains the words
 * When some label is exact, the ones that only contain the words are left out, as they always were, except a
 * control that outranks every exact match on 1 or 2: `AXButton "Mix (2) Playlist"` is what `Mix (2)` means when the
 * only exact match is the row around it. Ties keep the tree's order, so the result is the same every time.
 */
export function matchAxNodes(nodes: readonly AxNode[], query: AxQuery, options: AxMatchOptions = {}): AxNode[] {
  return rankAxNodes(nodes, query, options).map(r => r.node)
}

/** How many of their lines come back when a name is not one element. */
export const AX_CANDIDATES = 8
/** An element as the tree writes it, without its indent. The first word is a ref that can be used at once. */
export const axLine = (node: AxNode): string => `${node.ref} ${node.role} "${node.label}"${node.rest ? ` ${node.rest}` : ''}`

/**
 * The best match, and with it every match the order cannot tell from it: one of the same role, as exact, in the
 * same open surface. One node back is the answer to the query. More are the candidates, and taking the first of
 * them would be a guess: three tabs each have a `Close` button. A role in `prefer` is looked for first (a field,
 * when a value is being set). Elements of different roles are never alike: a flat read lists a row and the text
 * inside it as two matches of one label, and the order already says which of them a press means.
 */
export function bestAxNodes(nodes: readonly AxNode[], query: AxQuery, options: AxMatchOptions & { prefer?: readonly string[] } = {}): AxNode[] {
  const ranked = rankAxNodes(nodes, query, options)
  const best = (options.prefer ? ranked.find(r => options.prefer!.includes(normaliseRole(r.node.role))) : undefined) ?? ranked[0]
  if (!best) return []
  const role = normaliseRole(best.node.role), seen = new Set<string>()
  const alike = ranked.filter(r => normaliseRole(r.node.role) === role && r.exact === best.exact && r.surface === best.surface)
  // A read can list one element twice (a dialog under `open surfaces:` and again in the tree).
  return alike.filter(r => !seen.has(r.node.ref) && seen.add(r.node.ref)).map(r => r.node)
}

/** The element a name stands for, with its line where the read has one. `offscreen`: it lies outside the visible part of the window. */
export interface AxFound { ref: string; line?: string; offscreen?: true }
/**
 * Why a name is not one element: what to say, how many it fits, and up to AX_CANDIDATES of their lines.
 * `offscreen`: nothing in view matched, and these are what a look past the visible part of the window found.
 */
export interface AxUnresolved { message: string; detail: { matches: number; truncated?: boolean; candidates?: string[]; offscreen?: true } }
/** A read by exact name, as the helper answered it. */
export interface AxNamedRead { window: number; text: string; refs: number; truncated: boolean; uniqueRef?: string; generation?: number; cached?: boolean; timedOut?: boolean; offscreen?: number }

/**
 * Whether a read by exact name found nothing in view and left elements outside the visible part of the window: the
 * one case in which the name is looked for once more, there. Only a whole read of the window asked for counts, and
 * only a helper that reads past the visible part counts what it left there, so the count is also the go-ahead.
 */
export function leftOutOfView(read: AxNamedRead, window: number): boolean {
  return read.window === window && read.refs === 0 && Boolean(read.offscreen) && !read.truncated && !read.timedOut && !read.cached
}

/**
 * The one element an exact name stands for, or why there is not one. The name is the whole label, and it is one
 * element only in a read that is fresh, whole and of the window asked for, with a generation to hold an act to.
 * A read that falls short of that says neither "none" nor "one" and is refused in the words it always was. A whole
 * read says which: no element has the name, or this many do. The lines of the ones it counted come back with it.
 */
export function exactAxTarget(read: AxNamedRead, query: { window: number; exactName: string; role?: string }): AxFound | AxUnresolved {
  const nodes = parseAxText(read.text), lines = nodes.map(axLine)
  const here = read.window === query.window
  const whole = here && !read.truncated && !read.timedOut && !read.cached && Number.isInteger(read.generation)
  if (whole && read.refs === 1 && read.uniqueRef) {
    const at = nodes.findIndex(n => n.ref === read.uniqueRef)
    return { ref: read.uniqueRef, ...(at >= 0 ? { line: lines[at]! } : {}), ...(nodes[at]?.offscreen ? { offscreen: true as const } : {}) }
  }
  const named = `named ${JSON.stringify(query.exactName)}${query.role ? ` with role ${query.role}` : ''}`
  const message = here && read.refs > 1 ? `${read.refs}${read.truncated || read.timedOut ? ' or more' : ''} elements are ${named}. Aim at one by its ref${query.role ? '' : ', or narrow by role'}.`
    : whole && read.refs === 0 ? `No element is ${named}. An exact name is the whole label, in the same case. Read the window for what is there.`
    : 'No unique AX target. Read the window and narrow by role or use a ref.'
  // A read that counted nothing has no candidates, whatever its text is (a page's outline, where there is no tree).
  return { message, detail: { matches: read.refs, truncated: read.truncated, ...(read.refs > 0 && lines.length ? { candidates: lines.slice(0, AX_CANDIDATES) } : {}) } }
}

/** Whether a label or a value of the node satisfies `test`, each compared as a name is (`fold`). */
const has = (n: AxNode, test: (s: string) => boolean): boolean => test(fold(n.label)) || (n.value !== undefined && test(fold(n.value)))
/**
 * Whether a match is exact: its label or its value is the whole of what the query names. A query that names nothing
 * (a role alone) is matched exactly by every element of that role.
 */
function isExactAxMatch(node: AxNode, query: AxQuery): boolean {
  const want = fold(query.name ?? query.text ?? '')
  return !want || has(node, s => s === want)
}

/** matchAxNodes, with what set each match's place. */
function rankAxNodes(nodes: readonly AxNode[], query: AxQuery, options: AxMatchOptions) {
  const want = fold(query.name ?? query.text ?? '')
  const role = query.role ? normaliseRole(query.role) : undefined
  const pool = nodes.filter(n => !role || normaliseRole(n.role) === role)
  const rank = (node: AxNode, index: number, exact: boolean) => {
    const t = tier(node), surface = options.surfaces === false || !node.surface ? 0 : SURFACE_RANK[node.surface]
    return { node, index, exact, tier: t, top: t === 0 ? surface : 0, surface }
  }
  type Ranked = ReturnType<typeof rank>
  const order = (a: Ranked, b: Ranked): number => b.top - a.top || a.tier - b.tier || Number(b.exact) - Number(a.exact) || b.surface - a.surface || a.index - b.index
  if (!want) return role ? pool.map((n, i) => rank(n, i, true)).sort(order) : []
  const ranked = pool.flatMap((n, i) => has(n, s => s === want) ? [rank(n, i, true)] : has(n, s => s.includes(want)) ? [rank(n, i, false)] : []).sort(order)
  const best = ranked.find(r => r.exact)
  if (!best) return ranked
  return ranked.filter(r => r.exact || r.top > best.top || (r.top === best.top && r.tier < best.tier))
}

export class AxBackend implements CapabilityBackend {
  readonly id = 'ax' as const
  readonly surface: SurfaceTarget
  readonly helper: HelperClient
  constructor(helper: HelperClient, surface: SurfaceTarget = 'local-macos') { this.helper = helper; this.surface = surface }

  async health(): Promise<BackendHealth> {
    const base = { id: this.id, surface: this.surface, checkedAt: Date.now() }
    try {
      const hello = await this.helper.hello()
      const detail = { helperVersion: hello.helper_version, buildVersion: hello.buildVersion }
      if (hello.locked) return { ...base, available: false, reason: 'locked', detail }
      if (hello.grants && !hello.grants.ax) return { ...base, available: false, reason: 'no_grant', detail: { ...detail, grant: 'accessibility' } }
      return { ...base, available: true, detail }
    } catch (error) {
      return { ...base, available: false, reason: error instanceof ScreenRefusal ? error.message : String(error) }
    }
  }

  tree(options: AxTreeOptions): Promise<AxTreeReply> { return this.helper.axTree(options) }

  /**
   * The matches of a query in what is in view, best first, and `past`: the same search once more, past the visible
   * part of the window, whose matches there are marked `offscreen`. `past` is there only when the read in view left
   * elements outside it. Only a helper that reads past the visible part counts what it left there, so the count is
   * also the go-ahead.
   */
  private async search(window: number, query: AxQuery, options: AxFindOptions): Promise<{ found: AxNode[]; past?: () => Promise<AxNode[]> }> {
    const words = query.name ?? query.text
    if (!words && !query.role) return { found: [] }
    const read = (offscreen: boolean) => this.helper.axTree({
      window, ...(words ? { query: words } : {}), ...(query.role ? { role: query.role } : {}),
      ...(options.menubar ? { menubar: true } : {}), ...(options.fresh ? { fresh: true } : {}), ...(offscreen ? { offscreen: true } : {}), maxBytes: 16 * 1024,
    })
    const match = (reply: AxTreeReply) => matchAxNodes(parseAxText(reply.text), query, options.menubar ? { surfaces: false } : {})
    const reply = await read(false)
    return { found: match(reply), ...(reply.offscreen ? { past: async () => match(await read(true)) } : {}) }
  }

  /**
   * Elements matching a query, best match first (see matchAxNodes). Empty when nothing matches. The search is of what
   * is in view. With `offscreen`, a search that finds nothing there and left elements outside the visible part of the
   * window looks once more, past it: those matches are marked `offscreen`. For a caller that will act on what it
   * finds, never for one asking what is on screen.
   */
  async findAll(window: number, query: AxQuery, options: AxFindOptions = {}): Promise<AxNode[]> {
    if (query.ref) return [{ ref: query.ref, role: query.role ?? '', label: query.name ?? '', depth: 0, rest: '' }]
    const { found, past } = await this.search(window, query, options)
    return found.length || !options.offscreen || !past ? found : past()
  }

  async find(window: number, query: AxQuery, options: AxFindOptions = {}): Promise<AxNode | undefined> {
    return (await this.findAll(window, query, options))[0]
  }

  /**
   * The one element with exactly this name, read fresh, or why there is not one (see exactAxTarget). With
   * `offscreen`, a name that nothing in view has is looked for once past the visible part of the window, by the same
   * rule: one element there is found and marked `offscreen`, several are not one element.
   */
  async named(window: number, exactName: string, role?: string, options: Pick<AxFindOptions, 'offscreen'> = {}): Promise<AxFound | AxUnresolved> {
    const query = { window, exactName, ...(role ? { role } : {}) }
    const read = async (offscreen: boolean): Promise<AxNamedRead> => {
      const reply = await this.helper.axTree({ ...query, fresh: true, ...(offscreen ? { offscreen: true } : {}) })
      return { ...reply, cached: reply.raw.cached === true, timedOut: reply.raw.timed_out === true }
    }
    const inView = await read(false)
    if (!options.offscreen || !leftOutOfView(inView, window)) return exactAxTarget(inView, query)
    const found = exactAxTarget(await read(true), query)
    return 'ref' in found ? found : { ...found, detail: { ...found.detail, offscreen: true } }
  }

  /**
   * The one element a query means: its best match, when no other match is like it (see bestAxNodes). Nothing when
   * nothing matches. When several are alike, none of them is taken: they come back as lines to choose from.
   *
   * With `offscreen`, the name is looked for once past the visible part of the window unless its best match in view
   * is exact. A match there that is exact is then what the name means, one element or several alike: an element that
   * only holds the words must not hide the one of that very name below the fold. Where nothing there is exact, the
   * answer in view stands as it was, and what merely holds the words out of view counts only when nothing in view
   * matched at all. An exact match in view is the target, and nothing is read past it.
   */
  async only(window: number, query: AxQuery, options: AxFindOptions & { prefer?: readonly string[] } = {}): Promise<AxFound | AxUnresolved | undefined> {
    if (query.ref) return { ref: query.ref }
    const best = (nodes: readonly AxNode[]) => bestAxNodes(nodes, query, { ...(options.menubar ? { surfaces: false } : {}), ...(options.prefer ? { prefer: options.prefer } : {}) })
    const exact = (nodes: readonly AxNode[]) => nodes.length > 0 && isExactAxMatch(nodes[0]!, query)
    const { found, past } = await this.search(window, query, options)
    let alike = best(found)
    if (options.offscreen && past && !exact(alike)) {
      const there = best(await past())
      if (!alike.length || exact(there)) alike = there
    }
    const first = alike[0], words = query.name ?? query.text
    if (!first) return undefined
    // Out of view is said of the one element found there, and of candidates when every one of them is there.
    if (alike.length === 1) return { ref: first.ref, line: axLine(first), ...(first.offscreen ? { offscreen: true as const } : {}) }
    return {
      message: words ? `${alike.length} ${first.role} elements match ${JSON.stringify(words)}. Aim at one by its ref.` : `${alike.length} elements have role ${first.role}. Aim at one by its ref, or add a name.`,
      detail: { matches: alike.length, candidates: alike.slice(0, AX_CANDIDATES).map(axLine), ...(alike.every(n => n.offscreen) ? { offscreen: true as const } : {}) },
    }
  }

  press(window: number, ref: string, lease?: string): Promise<ActResult> {
    return this.helper.act({ act: 'press', window, target: { ref }, method: 'ax', ...(lease ? { lease } : {}) })
  }

  /** A named accessibility action: `menu` (AXShowMenu), `scroll_to`, `expand`, `confirm` and the element's own. */
  action(window: number, ref: string, name: string, lease?: string): Promise<ActResult> {
    return this.helper.act({ act: 'action', window, target: { ref }, name, method: 'ax', ...(lease ? { lease } : {}) })
  }

  setValue(window: number, ref: string, text: string, options: { lease?: string; confirm?: boolean } = {}): Promise<ActResult> {
    return this.helper.act({ act: 'set_value', window, target: { ref }, text, method: 'ax', ...(options.confirm ? { confirm: true } : {}), ...(options.lease ? { lease: options.lease } : {}) })
  }

  focus(window: number, ref: string, lease?: string): Promise<ActResult> {
    return this.helper.act({ act: 'focus', window, target: { ref }, method: 'ax', ...(lease ? { lease } : {}) })
  }

  /** Brings an element into view inside its scroll area (AXScrollToVisible). */
  scrollTo(window: number, ref: string, lease?: string): Promise<ActResult> { return this.action(window, ref, 'scroll_to', lease) }

  /**
   * Brings an element found outside the visible part of the window into view before an act on it. True when the
   * helper says it is in the window afterwards. False when it is not, or when the element could not scroll itself
   * there (it has no AXScrollToVisible, or the action failed): it stays where it is, where an accessibility act
   * still reaches it and a pointer act says that it is outside the window. Any other refusal (a lost lease, a stale
   * ref, a timeout) is the act's own.
   */
  async reveal(window: number, ref: string, lease?: string, generation?: number): Promise<boolean> {
    try {
      const result = await this.helper.act({ act: 'action', window, target: { ref }, name: 'scroll_to', method: 'ax', ...(lease ? { lease } : {}), ...(generation !== undefined ? { generation } : {}) })
      return result.raw.visible === true
    } catch (error) {
      if (error instanceof ScreenRefusal && error.detail?.helperCode === 'failed') return false
      throw error
    }
  }

  /**
   * Walks the app's menu bar: presses each item of the path in turn, reading the bar again after each one opens.
   * An item the tree marks disabled is not pressed: macOS disables some items while their app is in the background,
   * so that is refused as `needs_foreground` (detail.reason `disabled`) for a caller that may bring the app forward.
   */
  async menu(window: number, path: readonly string[], lease?: string): Promise<ActResult> {
    if (!path.length) throw new ScreenRefusal('bad_request', 'a menu path needs at least one item')
    let last: ActResult | undefined
    for (const [index, name] of path.entries()) {
      const item = await this.find(window, { name }, { menubar: true, fresh: index > 0 })
      if (!item) throw new ScreenRefusal('stale_ref', `no menu item "${name}" in ${path.slice(0, index).join(' > ') || 'the menu bar'}`, { detail: { path: [...path], missing: name, index } })
      if (item.disabled) throw new ScreenRefusal('needs_foreground', `menu item "${path.slice(0, index + 1).join(' > ')}" is disabled; an app in the background disables some of its menu items`, { retryable: true, detail: { reason: 'disabled', path: [...path], item: name, index } })
      last = await this.press(window, item.ref, lease)
    }
    return last!
  }
}
