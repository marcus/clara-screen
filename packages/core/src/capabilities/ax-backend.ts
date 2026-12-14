/**
 * Accessibility through the helper: read a window's tree, find elements, and act on them without touching the
 * pointer (AXPress, AXSetValue, named actions, the menu bar). Everything here runs in the background.
 */
import { ScreenRefusal } from '../types.ts'
import type { ScreenErrorCode } from '../types.ts'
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

export interface MenuOptions {
  lease?: string
  /** The app was brought forward for this walk, so a disabled item is the app's own state and not the background's. */
  front?: boolean
}

const MENU_ITEM_ROLES: ReadonlySet<string> = new Set(['menuitem', 'menubaritem'])
/** The most the helper gives one read: a level of a menu fits many times over. */
const MENU_BYTES = 64 * 1024
/** How many of a menu's titles a refusal lists. */
const MENU_LISTED = 40
const isMenuItem = (node: AxNode): boolean => MENU_ITEM_ROLES.has(normaliseRole(node.role))
/** The Apple menu, by the rule the helper keeps it shut with in a read of the menu bar. */
const isAppleMenu = (node: AxNode): boolean => normaliseRole(node.role) === 'menubaritem' && node.label === 'Apple'
/** A menu title as it is compared: case and runs of space do not matter, and three dots at the end are an ellipsis. */
const menuTitle = (s: string): string => s.trim().replace(/\s+/g, ' ').replace(/\.\.\.$/, '…').toLowerCase()
const withoutEllipsis = (title: string): string => title.replace(/\s*…$/, '')
const titles = (items: readonly AxNode[]): string => items.map(i => i.label).join(' > ')

/**
 * The items of one menu that a name of a menu path means. Three tries, and the first that finds anything decides:
 *   1. the same title, apart from case, runs of space and `...` for `…`
 *   2. the same title apart from an ellipsis at the end of either: `Print` finds `Print…` when no item is `Print`
 *   3. a title that contains the words, the looser match a path always fell back to
 * More than one item is an ambiguity for the caller to refuse. The first in tree order is never taken for it.
 */
export function matchMenuItems(items: readonly AxNode[], name: string): AxNode[] {
  const want = menuTitle(name), bare = withoutEllipsis(want)
  if (!bare) return []
  const tries: ((title: string) => boolean)[] = [t => t === want, t => withoutEllipsis(t) === bare, t => t.includes(bare)]
  for (const fits of tries) {
    const found = items.filter(i => fits(menuTitle(i.label)))
    if (found.length) return found
  }
  return []
}

/**
 * What a read under a menu bar item or a menu item holds: its menu, when it has one, and the items directly in it.
 * An item counts when no other item stands between it and the first line, so a submenu's own items are left out.
 */
function menuChildren(nodes: readonly AxNode[]): { items: AxNode[]; menu?: AxNode } {
  const root = nodes[0]
  const items: AxNode[] = []
  let menu: AxNode | undefined
  /** The lines the current one is indented under, the first line first. */
  const above: AxNode[] = root ? [root] : []
  for (const node of nodes.slice(1)) {
    if (node.depth <= root!.depth) break
    while (above.length > 1 && above.at(-1)!.depth >= node.depth) above.pop()
    const direct = !above.slice(1).some(isMenuItem)
    if (direct && isMenuItem(node)) items.push(node)
    else if (direct && !menu && normaliseRole(node.role) === 'menu') menu = node
    above.push(node)
  }
  return { items, ...(menu ? { menu } : {}) }
}

/** Where a menu path stopped before its command: a refusal that still lacks its last words on what was opened. */
class MenuStop {
  readonly code: ScreenErrorCode
  readonly message: string
  readonly detail: Record<string, unknown>
  readonly retryable?: boolean
  constructor(code: ScreenErrorCode, message: string, detail: Record<string, unknown>, retryable?: boolean) {
    this.code = code; this.message = message; this.detail = detail
    if (retryable !== undefined) this.retryable = retryable
  }
}

export class AxBackend implements CapabilityBackend {
  readonly id = 'ax' as const
  readonly surface: SurfaceTarget
  readonly helper: HelperClient
  /** The pause before a menu that listed nothing is read again, and after one is opened or cancelled. */
  menuSettleMs = 150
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

  setValue(window: number, ref: string, text: string, options: { lease?: string; confirm?: boolean } = {}): Promise<ActResult> {
    return this.helper.act({ act: 'set_value', window, target: { ref }, text, method: 'ax', ...(options.confirm ? { confirm: true } : {}), ...(options.lease ? { lease: options.lease } : {}) })
  }

  focus(window: number, ref: string, lease?: string): Promise<ActResult> {
    return this.helper.act({ act: 'focus', window, target: { ref }, method: 'ax', ...(lease ? { lease } : {}) })
  }

  /** Brings an element into view inside its scroll area (AXScrollToVisible). */
  scrollTo(window: number, ref: string, lease?: string): Promise<ActResult> { return this.action(window, ref, 'scroll_to', lease) }

  /**
   * Chooses a command by its path from the menu bar down, such as File > Export > PNG. Each name is looked up among
   * the items of the one before it (see matchMenuItems), never over the whole bar, where the same title can stand in
   * another menu. The path is resolved by reading, and only its last item is pressed: a closed menu lists its items,
   * so nothing opens on the way. A menu that lists nothing until it opens is opened to be read, and cancelled again
   * when the path fails after that.
   *
   * A path that cannot be followed is refused before any command is pressed, and the refusal says where it stopped:
   *   - no such item: `stale_ref`, with what the menu holds in detail.available
   *   - two items of one menu fit the name: `bad_request`, with both in detail.candidates
   *   - an item is disabled: `needs_foreground` (detail.reason `disabled`), because macOS disables some items while
   *     their app is in the background and a caller may bring it forward; `unavailable` when it already is in front
   *   - the Apple menu: `bad_request`. Its items are the Mac's (Restart, Shut Down, Log Out), not the app's.
   * detail.found has the titles resolved before the stop, detail.pressed is false, and detail.opened and
   * detail.closed are there when a menu was opened to be read.
   */
  async menu(window: number, path: readonly string[], options: MenuOptions = {}): Promise<ActResult> {
    if (!path.length) throw new ScreenRefusal('bad_request', 'a menu path needs at least one item')
    if (path.some(name => !withoutEllipsis(menuTitle(name)))) throw new ScreenRefusal('bad_request', 'every item of a menu path needs a name')
    const front = options.front === true
    const opened: string[] = []
    // The menu bar item over what this call opens, and the menu whose opening press has not come back yet.
    let bar: string | undefined, opening: string | undefined
    try {
      for (;;) {
        const walk = await this.menuPath(window, path, front)
        const last = walk.items.at(-1)!
        if (!walk.unlisted) return await this.press(window, last.ref, options.lease)
        // The menu under this item lists nothing while it is closed. Open it once, then walk the path again from
        // the menu bar: what an open menu holds can be new elements.
        const menu = titles(walk.items), index = walk.items.length, base = { path: [...path], index, found: walk.items.map(i => i.label) }
        if (opened.includes(menu)) {
          throw front
            ? new MenuStop('stale_ref', `no menu item "${path[index]}" in ${menu}: it lists no items, opened or closed`, { reason: 'missing', ...base, missing: path[index], available: [] })
            : new MenuStop('needs_foreground', `${menu} lists no items, opened or closed; an app in the background does not always fill its menus`, { reason: 'empty', ...base }, true)
        }
        bar = walk.items[0]!.label
        opening = menu
        await this.press(window, last.ref, options.lease)
        opened.push(menu)
        opening = undefined
        await this.settle()
      }
    } catch (thrown) {
      const shut = bar === undefined ? undefined : await this.closeMenu(window, bar, options.lease)
      // A press that was refused opened nothing. One that failed later can have: then its menu was on screen just now.
      if (opening && shut?.seen) opened.push(opening)
      const aside = opened.length ? { opened: [...opened], closed: shut?.closed === true } : undefined
      const after = aside ? `${opened.join(', ')} was opened to be read and ${aside.closed ? 'is closed again' : 'may still be open'}` : undefined
      if (thrown instanceof MenuStop) {
        throw new ScreenRefusal(thrown.code, `${thrown.message}. ${after ? `No command was pressed. ${after}.` : 'Nothing was pressed.'}`, {
          ...(thrown.retryable !== undefined ? { retryable: thrown.retryable } : {}), detail: { ...thrown.detail, pressed: false, ...aside },
        })
      }
      if (!aside || !(thrown instanceof ScreenRefusal)) throw thrown
      throw new ScreenRefusal(thrown.code, `${thrown.message} (${after})`, { ...(thrown.retryable !== undefined ? { retryable: thrown.retryable } : {}), detail: { ...thrown.detail, ...aside } })
    }
  }

  /**
   * Follows a menu path by reading, one level a read. Ends at the path's last item, or sooner with `unlisted` at an
   * item whose menu lists nothing. Throws where the path stops: a name that is missing or fits two items, a disabled
   * item, the Apple menu, or a level too long to list.
   */
  private async menuPath(window: number, path: readonly string[], front: boolean): Promise<{ items: AxNode[]; unlisted?: true }> {
    const items: AxNode[] = []
    let level = await this.menuLevel(window)
    for (const [index, name] of path.entries()) {
      const where = items.length ? titles(items) : 'the menu bar'
      const base = { path: [...path], index, found: items.map(i => i.label) }
      if (index === 0 && withoutEllipsis(menuTitle(name)) === 'apple' && level.items.some(isAppleMenu)) {
        throw new MenuStop('bad_request', 'the Apple menu is the Mac\'s, not this app\'s (Restart, Shut Down, Log Out), and a menu path does not go into it', { reason: 'apple_menu', ...base }, false)
      }
      if (level.truncated) {
        throw new MenuStop('bad_request', `${where} has more items than one read lists, so "${name}" cannot be told from a namesake; find it with a menu bar read and a query, and press it by ref`, { reason: 'truncated', ...base }, false)
      }
      const pool = index === 0 ? level.items.filter(i => !isAppleMenu(i)) : level.items
      const matches = matchMenuItems(pool, name)
      if (!matches.length) {
        const available = pool.map(i => i.label).filter(Boolean)
        const listed = available.slice(0, MENU_LISTED), more = available.length - listed.length
        throw new MenuStop('stale_ref', `no menu item "${name}" in ${where}${listed.length ? `; it has ${listed.join(', ')}${more ? ` and ${more} more` : ''}` : ''}`,
          { reason: 'missing', ...base, missing: name, available: listed, ...(more ? { more } : {}) })
      }
      if (matches.length > 1) {
        const candidates = matches.map(m => ({ ref: m.ref, label: m.label, position: pool.indexOf(m) + 1, ...(m.disabled ? { disabled: true } : {}) }))
        throw new MenuStop('bad_request', `"${name}" fits ${matches.length} items of ${where}: ${candidates.map(c => `"${c.label}" (item ${c.position})`).join(', ')}; name one in full, or press it by ref`,
          { reason: 'ambiguous', ...base, candidates }, false)
      }
      const item = matches[0]!
      items.push(item)
      if (item.disabled) {
        throw front
          ? new MenuStop('unavailable', `menu item "${titles(items)}" is disabled with the app in front, so that is the app's own state (nothing selected, nothing to undo)`, { reason: 'disabled', ...base, item: item.label, front: true }, false)
          : new MenuStop('needs_foreground', `menu item "${titles(items)}" is disabled; an app in the background disables some of its menu items`, { reason: 'disabled', ...base, item: item.label }, true)
      }
      if (index === path.length - 1) break
      level = await this.menuLevel(window, item)
      // A first read can be what makes an app fill a menu, so one that lists nothing is read once more.
      if (!level.items.length && level.menu) { await this.settle(); level = await this.menuLevel(window, item) }
      if (!level.items.length && level.menu) return { items, unlisted: true }
      if (!level.items.length) {
        throw new MenuStop('stale_ref', `no menu item "${path[index + 1]}" in ${titles(items)}: "${item.label}" has no submenu`,
          { reason: 'missing', path: [...path], index: index + 1, found: items.map(i => i.label), missing: path[index + 1], available: [] })
      }
    }
    return { items }
  }

  /** The menu bar's own items, or with `parent` the items of the menu under it. Read fresh: menus follow their app's state. */
  private async menuLevel(window: number, parent?: AxNode): Promise<{ items: AxNode[]; menu?: AxNode; truncated: boolean }> {
    const reply = await this.helper.axTree({ window, menubar: true, ...(parent ? { ref: parent.ref, maxDepth: 2 } : { maxDepth: 1 }), fresh: true, maxBytes: MENU_BYTES })
    const nodes = parseAxText(reply.text)
    return parent ? { ...menuChildren(nodes), truncated: reply.truncated } : { items: nodes.filter(n => n.depth === 0), truncated: reply.truncated }
  }

  /** Whether a menu is on screen: an open one has a size, and a closed one has none. Undefined when the read does not say. */
  private async menuOpen(window: number, ref: string): Promise<boolean | undefined> {
    const frame = (await this.helper.axTree({ window, menubar: true, ref, maxDepth: 1, fresh: true })).raw.element?.frame
    return frame ? !(frame.width === 0 && frame.height === 0) : undefined
  }

  /**
   * Closes what this walk opened: cancel on the menu under the menu bar item takes its submenus with it. `seen` says
   * the menu was on screen, and `closed` that it reads closed now. A menu that does not say which it is gets the
   * cancel as well, and counts as neither.
   */
  private async closeMenu(window: number, bar: string, lease?: string): Promise<{ seen: boolean; closed: boolean }> {
    let seen = false
    try {
      const item = (await this.menuLevel(window)).items.find(i => i.label === bar)
      const menu = item && (await this.menuLevel(window, item)).menu
      if (!menu) return { seen, closed: false }
      const open = await this.menuOpen(window, menu.ref)
      if (open === false) return { seen, closed: true }
      seen = open === true
      await this.action(window, menu.ref, 'cancel', lease)
      await this.settle()
      return { seen, closed: await this.menuOpen(window, menu.ref) === false }
    } catch {
      return { seen, closed: false }
    }
  }

  private settle(): Promise<void> { return this.menuSettleMs > 0 ? new Promise(resolve => setTimeout(resolve, this.menuSettleMs)) : Promise.resolve() }
}
