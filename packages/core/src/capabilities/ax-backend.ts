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
  /** The open surface it is in: under an `open menu:` line, inside a listed sheet, popover or menu, or `in Dialog "Save"` on its line. */
  surface?: AxSurface
}
export interface AxQuery { ref?: string; role?: string; name?: string; text?: string }
export interface AxMatchOptions {
  /** Put what is in an open surface first. Off for a menu-bar read, where every item is in a menu. Default true. */
  surfaces?: boolean
}

const LINE = /^(\s*)(\S+) (\S+) "((?:[^"\\]|\\.)*)"(.*)$/
const VALUE = / value="((?:[^"\\]|\\.)*)"/
const DISABLED = /(^|\s)disabled(\s|$)/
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
    // The flag is a bare word after the quoted parts, so a value that says "disabled" is not one.
    const disabled = DISABLED.test(bare)
    nodes.push({
      ref: m[2]!, role: m[3]!, label: m[4]!, depth: Math.floor(indent / 2), rest: m[5]!.trim(),
      ...(value ? { value: value[1]! } : {}), ...(disabled ? { disabled: true } : {}), ...(surface ? { surface } : {}),
    })
  }
  return nodes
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
  const want = fold(query.name ?? query.text ?? '')
  const role = query.role ? normaliseRole(query.role) : undefined
  const pool = nodes.filter(n => !role || normaliseRole(n.role) === role)
  const rank = (node: AxNode, index: number, exact: boolean) => {
    const t = tier(node), surface = options.surfaces === false || !node.surface ? 0 : SURFACE_RANK[node.surface]
    return { node, index, exact, tier: t, top: t === 0 ? surface : 0, surface }
  }
  type Ranked = ReturnType<typeof rank>
  const order = (a: Ranked, b: Ranked): number => b.top - a.top || a.tier - b.tier || Number(b.exact) - Number(a.exact) || b.surface - a.surface || a.index - b.index
  if (!want) return role ? pool.map((n, i) => rank(n, i, true)).sort(order).map(r => r.node) : []
  const has = (n: AxNode, test: (s: string) => boolean): boolean => test(fold(n.label)) || (n.value !== undefined && test(fold(n.value)))
  const ranked = pool.flatMap((n, i) => has(n, s => s === want) ? [rank(n, i, true)] : has(n, s => s.includes(want)) ? [rank(n, i, false)] : []).sort(order)
  const best = ranked.find(r => r.exact)
  if (!best) return ranked.map(r => r.node)
  return ranked.filter(r => r.exact || r.top > best.top || (r.top === best.top && r.tier < best.tier)).map(r => r.node)
}

/**
 * The roles `choose` takes a name for: the controls that hold options. A pop-up button (a page's select is one), a
 * menu button, a combo box, and a list itself: a list box, or the table or outline an app draws one as. The helper
 * holds a ref to the same rule, and there a text field counts too where it names a list of its own.
 */
export const AX_CHOICE_ROLES: ReadonlySet<string> = new Set(['popupbutton', 'menubutton', 'combobox', 'list', 'table', 'outline'])
/** Why a name is not one dropdown: what to say, how many elements it fits, and up to eight of their lines. */
export interface AxChoiceUnresolved { message: string; detail: { matches: number; candidates: string[] } }

/**
 * The dropdown a query means, among its matches, best first (see matchAxNodes). It is the first match that holds
 * options, when no other match is like it: the same role, as exact, in the same open surface. Several alike are
 * not resolved by taking the first, and a match that holds no options is never taken, since a press on a checkbox,
 * a link or a button is that control's own command. Both come back as the lines of what the name fits, each
 * starting with a ref. Nothing when nothing matches.
 */
export function choiceTarget(matches: readonly AxNode[], query: AxQuery): { ref: string } | AxChoiceUnresolved | undefined {
  const words = query.name ?? query.text, want = fold(words ?? '')
  const line = (n: AxNode): string => `${n.ref} ${n.role} "${n.label}"${n.rest ? ` ${n.rest}` : ''}`
  const lines = (nodes: readonly AxNode[]): string[] => nodes.slice(0, 8).map(line)
  const exact = (n: AxNode): boolean => !want || fold(n.label) === want || (n.value !== undefined && fold(n.value) === want)
  const best = matches.find(n => AX_CHOICE_ROLES.has(normaliseRole(n.role)))
  if (!best) {
    if (!matches.length) return undefined
    const named = words ? `matches ${JSON.stringify(words)}` : `has role ${query.role}`
    return {
      message: `Nothing that ${named} holds options: choose acts on a pop-up button, a menu button, a combo box or a list. Aim at the dropdown by its ref.`,
      detail: { matches: matches.length, candidates: lines(matches) },
    }
  }
  const role = normaliseRole(best.role), seen = new Set<string>()
  const alike = matches.filter(n => normaliseRole(n.role) === role && exact(n) === exact(best) && n.surface === best.surface && !seen.has(n.ref) && seen.add(n.ref))
  if (alike.length === 1) return { ref: best.ref }
  return {
    message: words ? `${alike.length} ${best.role} elements match ${JSON.stringify(words)}. Aim at one by its ref.` : `${alike.length} elements have role ${best.role}. Aim at one by its ref, or add a name.`,
    detail: { matches: alike.length, candidates: lines(alike) },
  }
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

  /** Elements matching a query, best match first (see matchAxNodes). Empty when nothing matches. */
  async findAll(window: number, query: AxQuery, options: { menubar?: boolean; fresh?: boolean } = {}): Promise<AxNode[]> {
    if (query.ref) return [{ ref: query.ref, role: query.role ?? '', label: query.name ?? '', depth: 0, rest: '' }]
    const words = query.name ?? query.text
    if (!words && !query.role) return []
    const reply = await this.helper.axTree({
      window, ...(words ? { query: words } : {}), ...(query.role ? { role: query.role } : {}),
      ...(options.menubar ? { menubar: true } : {}), ...(options.fresh ? { fresh: true } : {}), maxBytes: 16 * 1024,
    })
    return matchAxNodes(parseAxText(reply.text), query, options.menubar ? { surfaces: false } : {})
  }

  async find(window: number, query: AxQuery, options: { menubar?: boolean; fresh?: boolean } = {}): Promise<AxNode | undefined> {
    return (await this.findAll(window, query, options))[0]
  }

  press(window: number, ref: string, lease?: string): Promise<ActResult> {
    return this.helper.act({ act: 'press', window, target: { ref }, method: 'ax', ...(lease ? { lease } : {}) })
  }

  /** A named accessibility action: `menu` (AXShowMenu), `scroll_to`, `expand`, `confirm` and the element's own. */
  action(window: number, ref: string, name: string, lease?: string): Promise<ActResult> {
    return this.helper.act({ act: 'action', window, target: { ref }, name, method: 'ax', ...(lease ? { lease } : {}) })
  }

  /**
   * Brings a dropdown to the option `text` names: a pop-up button, a page's select, a combo box, a list. The helper
   * reads the control first (an option already chosen is left alone), matches the text against what the control
   * offers, and takes the one option in a single step that can land on no other: a press on the option, a row
   * selected, a click on it. No key goes into a closed list. No method is named, so it may type a filter into a
   * combo box's field or send a click; `axOnly` forbids both. Where the list can only open as a menu that takes
   * the whole desktop's keyboard it refuses as `needs_foreground` and has sent nothing.
   */
  choose(window: number, ref: string, text: string, options: { lease?: string; axOnly?: boolean } = {}): Promise<ActResult> {
    return this.helper.act({ act: 'action', window, target: { ref }, name: 'choose', text, ...(options.axOnly ? { method: 'ax' as const } : {}), ...(options.lease ? { lease: options.lease } : {}) })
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
