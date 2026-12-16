/**
 * Accessibility through the helper: read a window's tree, find elements, and act on them without touching the
 * pointer (AXPress, AXSetValue, named actions, the menu bar). Everything here runs in the background.
 */
import { ScreenRefusal } from '../types.ts'
import type { Frame } from '../types.ts'
import type { ScreenErrorCode } from '../types.ts'
import type { AxTreeOptions, AxTreeReply, HelperClient, MenuCloseCause, MenuReleased } from './helper-port.ts'
import { withoutPage } from './helper-port.ts'
import type { NoPage } from './helper-port.ts'
import type { ActResult, BackendHealth, BlockedBy, CapabilityBackend, SurfaceTarget } from './types.ts'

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
  /** One of the title bar's own buttons. The helper names them `close`, `minimize`, `zoom` and `full screen`. */
  titleBar?: boolean
}
export type AxScope = string | { ref?: string; role?: string; name?: string; text?: string }
export interface AxQuery { ref?: string; role?: string; name?: string; text?: string }
export interface AxMatchOptions {
  /** Put what is in an open surface first. Off for a menu-bar read, where every item is in a menu. Default true. */
  surfaces?: boolean
  /**
   * The roles a write means: a field where a value is being set, what holds options where one is being chosen. The
   * title bar's own buttons are neither, so they give way to a match of one of these roles (see matchAxNodes), and
   * bestAxNodes looks among these roles first.
   */
  prefer?: readonly string[]
  /** `false` leaves the title bar's own buttons out: for a caller that looks for a text in the window, which they never are. */
  titleBar?: false
}
export interface AxFindOptions {
  menubar?: boolean
  fresh?: boolean
  /** When nothing in view matches, look once past the visible part of the window. */
  offscreen?: boolean
  /** `false` leaves the title bar's own buttons out of the search, so that one of them in view is no match and no reason not to look past the view. */
  titleBar?: false
  /** `web`: look only inside the window's web page, and not among the browser's own controls. */
  in?: 'web'
  /** Restrict matches to controls inside a specific card, row, or dialog (by ref, text/label, or role). */
  within?: AxScope
  /**
   * For `only`: say when no match is not known to be none. With it, a search that matched nothing in a read that
   * was cut short or ran out of time answers as unresolved (`target_unknown`), and not as nothing. For a caller
   * that has no other way to the element and would else report it missing.
   */
  unsure?: boolean
}

/**
 * How the helper writes a line (AXTree.line): `<ref> <role> "<label>"`, then ` value="<value>"` when there is one,
 * then the element's own fields. It writes a label and a value with every double quote turned into a single one and
 * every line break into a space, and escapes nothing (AXTree.clean). So a quoted part ends at the next double quote,
 * whatever comes before it: a backslash is a backslash. An app chooses its labels and a page its title, so reading
 * an escape the helper never writes would let that text move the end of its own label.
 */
const LINE = /^(\s*)(\S+) (\S+) "([^"]*)"(.*)$/
const VALUE = /^ value="([^"]*)"/
const DISABLED = /(^|\s)disabled(\s|$)/
const OFFSCREEN = /(^|\s)offscreen(\s|$)/
const QUOTED = /"[^"]*"/g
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

/**
 * Whether a field holds a text, as the helper decides it before it confirms a write: line ends alike, an accented
 * letter the same letter however it is composed (an app may store `é` as `e` and an accent), and a stepper's number
 * as a number. `element` is the one a read by ref answers with. Undefined when it does not give its value: a secure
 * field, or a value too long to come whole.
 */
export function fieldHolds(element: Record<string, unknown>, text: string): boolean | undefined {
  const value = element.value
  if (element.secure || typeof value !== 'string' || element.valueTruncated === true) return undefined
  const plain = (s: string): string => s.normalize('NFC').replace(/\r\n?/g, '\n')
  if (plain(value) === plain(text)) return true
  const a = value.trim(), b = text.trim()
  return element.role === 'AXIncrementor' && a !== '' && b !== '' && Number(a) === Number(b)
}

/** `AXButton`, `button` and `Button` are the same role. */
export const normaliseRole = (role: string): string => role.replace(/^AX/, '').toLowerCase()
/** What may follow the bounds on a line: a skeleton's counts, then the breadcrumb of a flat result. */
const AFTER_BOUNDS = /(?: \(\d+ elements, \d+ actionable\))?(?: in [A-Za-z]+(?: "")?)?$/
const BOUNDS = /(?:^|\s)@(-?\d+),(-?\d+) (\d+)×(\d+)$/
/**
 * Where an element is, from the `@x,y w×h` on its line: window points from the window's top left. Not every line
 * has it. The bounds are read where the helper writes them, after the element's actions and state and before the
 * counts and the breadcrumb, and never from a quoted part: a label, a value and the label of what the element is in
 * are the app's own words, and words can look like bounds.
 */
export function axBounds(node: Pick<AxNode, 'rest'>): Frame | undefined {
  const m = BOUNDS.exec(node.rest.replace(QUOTED, '""').replace(AFTER_BOUNDS, ''))
  return m ? { x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) } : undefined
}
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
    // An anonymous group can contain a lowercase close button. Only the native subrole identifies window chrome.
    const titleBar = role === 'button' && /(?:^|\s)titlebar(?:\s|$)/.test(bare)
    nodes.push({
      ref: m[2]!, role: m[3]!, label: m[4]!, depth: Math.floor(indent / 2), rest: m[5]!.trim(),
      ...(value ? { value: value[1]! } : {}), ...(disabled ? { disabled: true } : {}), ...(offscreen ? { offscreen: true } : {}),
      ...(surface ? { surface } : {}), ...(titleBar ? { titleBar } : {}),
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
 *
 * The title bar's own buttons give way to a match that is as good as they are by 1 to 3, and to nothing less. Every
 * titled window has them, so a `Close` button in the window would never be the only one: beside it the title bar's
 * is no match. A label that only holds the word is less than the button of that very name and does not set it
 * aside: `Close` beside `Close Tab` is the window's own. A text, a heading or a cell of that very name is less by
 * the order too, and stays in the list after the button: bestAxNodes makes the two a tie.
 *
 * A title bar button is matched by its whole label and by nothing less. Letters inside it are no name for it: `Min`
 * is in `minimize`, `OS` in `close` and `Screen` in `full screen`, and a press on one of these buttons cannot be
 * taken back. One that only holds the words is no match, whatever else matches or does not (titleBarHolders lists
 * them for an answer that names them). And where a value is being written or an option chosen (`prefer`), the
 * button gives way to a match of a role that takes one, also to one that only holds the words: `Zoom` is then the
 * field `Zoom level`, since the window's zoom button takes no value. With `titleBar: false` they are left out.
 */
export function matchAxNodes(nodes: readonly AxNode[], query: AxQuery, options: AxMatchOptions = {}): AxNode[] {
  return rankAxNodes(nodes, query, options).map(r => r.node)
}

/** How many of their lines come back when a name is not one element. */
export const AX_CANDIDATES = 8
/** An element as the tree writes it, without its indent. The first word is a ref that can be used at once. */
export const axLine = (node: AxNode): string => `${node.ref} ${node.role} "${node.label}"${node.rest ? ` ${node.rest}` : ''}`

/**
 * The best match, and with it every match the order cannot tell from it: one of the same role in the same open
 * surface. Where a label is exact, the order has already left out the ones of that role that only hold the words.
 * One node back is the answer to the query. More are the candidates, and taking the first of them would be a
 * guess: three tabs each have a `Close` button. A role in `prefer` is looked for first (a field, when a value is
 * being set). Elements of different roles are never alike: a flat read lists a row and the text inside it as two
 * matches of one label, and the order already says which of them a press means.
 *
 * Scroll areas asked for by role alone are the panes of a window, and the one meant is the biggest, when one is:
 * the content, not the sidebar beside it. The helper lists a split view's panes by size for the same reason.
 *
 * The title bar's own button wins no tie. Where it is the best match, what else is in the list has the name whole
 * (matchAxNodes leaves out what only holds the word beside an exact match), and every such element that is not
 * behind the surface the button is in stands beside it, whatever its role: a text, a heading or a cell named
 * `Close` and the window's close button are two, since the press that closes a window cannot be taken back.
 */
export function bestAxNodes(nodes: readonly AxNode[], query: AxQuery, options: AxMatchOptions = {}): AxNode[] {
  const ranked = rankAxNodes(nodes, query, options)
  const best = (options.prefer ? ranked.find(r => options.prefer!.includes(normaliseRole(r.node.role))) : undefined) ?? ranked[0]
  if (!best) return []
  const role = normaliseRole(best.node.role), seen = new Set<string>()
  const tied = (r: (typeof ranked)[number]): boolean => best.node.titleBar === true && !r.node.titleBar && r.surface >= best.surface
  const alike = ranked.filter(r => (normaliseRole(r.node.role) === role && r.surface === best.surface) || tied(r))
  // A read can list one element twice (a dialog under `open surfaces:` and again in the tree).
  const found = alike.filter(r => !seen.has(r.node.ref) && seen.add(r.node.ref)).map(r => r.node)
  if (found.length > 1 && role === 'scrollarea' && !fold(query.name ?? query.text ?? '')) {
    const sizes = found.map(node => { const at = axBounds(node); return at ? at.width * at.height : undefined })
    const most = Math.max(...sizes.map(size => size ?? 0))
    const biggest = found.filter((_, i) => sizes[i] === most)
    // Two of one size are two panes, and a pane with no size on its line is one nothing is known about.
    if (biggest.length === 1 && sizes.every(size => size !== undefined)) return biggest
  }
  return found
}

export function normaliseAxScope(within: AxScope | undefined): { ref?: string; role?: string; text?: string } | undefined {
  if (within === undefined) return undefined
  if (typeof within === 'string') {
    const trimmed = within.trim()
    return trimmed ? { text: trimmed } : undefined
  }
  const ref = typeof within.ref === 'string' && within.ref.trim() ? within.ref.trim() : undefined
  const role = typeof within.role === 'string' && within.role.trim() ? within.role.trim() : undefined
  const rawText = within.name ?? within.text
  const text = typeof rawText === 'string' && rawText.trim() ? rawText.trim() : undefined
  if (!ref && !role && !text) return undefined
  return { ...(ref ? { ref } : {}), ...(role ? { role } : {}), ...(text ? { text } : {}) }
}

const PAGE_LEVEL_ROLES: ReadonlySet<string> = new Set([
  'window', 'application', 'webarea', 'scrollarea', 'list', 'table', 'outline', 'grid', 'browser', 'splitgroup',
])
const EXPLICIT_BOUNDARY_ROLES: ReadonlySet<string> = new Set([
  'dialog', 'sheet', 'systemdialog', 'alert', 'popover', 'row', 'cell',
])
const DIRECT_SCOPE_ROLES: ReadonlySet<string> = new Set([
  ...EXPLICIT_BOUNDARY_ROLES, 'group', 'list', 'table', 'outline', 'tabgroup', 'toolbar', 'webarea',
])

/**
 * Filters parsed indented AX nodes down to descendants belonging to cards, rows, or dialogs matching `scope`.
 * Used as a fallback when the running helper predates native `ax_within` or in mock-helper tests.
 */
export function scopeAxNodes(nodes: readonly AxNode[], scope: { role?: string; text?: string }, target?: AxQuery): AxNode[] {
  const { selected, children } = scopeSelect(nodes, scope, target)
  const outIdx = new Set<number>()
  const collectDesc = (idx: number) => {
    for (const c of children[idx]!) { outIdx.add(c); collectDesc(c) }
  }
  for (const sc of selected) {
    if (!target) outIdx.add(sc)
    collectDesc(sc)
  }
  return [...outIdx].sort((a, b) => a - b).map(i => nodes[i]!)
}

/**
 * The containers (cards, rows, dialogs) that `scope` names, by the same rule and the same guard against crossing
 * into a neighbouring card as scopeAxNodes. A container inside another that is also named is left out: a lookup
 * scoped to both reads the outer one whole. Each comes with its descendants, in tree order.
 */
export function scopeAxContainers(nodes: readonly AxNode[], scope: { role?: string; text?: string }): { node: AxNode; descendants: AxNode[] }[] {
  const { selected, children, parent } = scopeSelect(nodes, scope)
  const inside = (i: number): boolean => { for (let p = parent[i]; p !== undefined; p = parent[p]) if (selected.has(p)) return true; return false }
  const below = (i: number): AxNode[] => children[i]!.flatMap(c => [nodes[c]!, ...below(c)])
  return [...selected].filter(i => !inside(i)).sort((a, b) => a - b).map(i => ({ node: nodes[i]!, descendants: below(i) }))
}

function scopeSelect(nodes: readonly AxNode[], scope: { role?: string; text?: string }, target?: AxQuery): { selected: Set<number>; children: number[][]; parent: (number | undefined)[] } {
  const n = nodes.length
  const parent: (number | undefined)[] = Array(n).fill(undefined)
  const children: number[][] = Array.from({ length: n }, () => [])
  const stack: number[] = []
  for (let i = 0; i < n; i++) {
    const d = nodes[i]!.depth
    while (stack.length && nodes[stack.at(-1)!]!.depth >= d) stack.pop()
    const p = stack.at(-1)
    if (p !== undefined) { parent[i] = p; children[p]!.push(i) }
    stack.push(i)
  }

  const scopeRole = scope.role ? normaliseRole(scope.role) : undefined
  const scopeWant = scope.text ? fold(scope.text) : ''
  const matchesScope = (i: number): boolean => {
    const node = nodes[i]!
    if (scopeRole && normaliseRole(node.role) !== scopeRole) return false
    if (!scopeWant) return true
    return has(node, s => s.includes(scopeWant))
  }

  const targetWant = target ? fold(target.name ?? target.text ?? '') : ''
  const targetRole = target?.role ? normaliseRole(target.role) : undefined
  const matchesTarget = (i: number): boolean => {
    if (!target) return true
    const node = nodes[i]!
    if (targetRole && normaliseRole(node.role) !== targetRole) return false
    if (!targetWant) return Boolean(targetRole)
    return has(node, s => s.includes(targetWant))
  }
  const isItemAnchor = (i: number): boolean => {
    const r = normaliseRole(nodes[i]!.role)
    return (r === 'heading' || r === 'link') && Boolean(nodes[i]!.label)
  }

  const subTargets: number[][] = Array.from({ length: n }, () => [])
  const subHasAnchor: boolean[] = Array(n).fill(false)
  for (let i = n - 1; i >= 0; i--) {
    const list = matchesTarget(i) ? [i] : []
    let anchor = isItemAnchor(i)
    for (const c of children[i]!) {
      list.push(...subTargets[c]!)
      if (subHasAnchor[c]) anchor = true
    }
    subTargets[i] = list
    subHasAnchor[i] = anchor
  }

  const directBranch = (ancestor: number, desc: number): number | undefined => {
    let cur: number | undefined = desc
    while (cur !== undefined) {
      if (parent[cur] === ancestor) return cur
      cur = parent[cur]
    }
    return undefined
  }
  const hasOtherAnchor = (branch: number, excluding: ReadonlySet<number>): boolean => {
    const st = [branch]
    while (st.length) {
      const cur = st.pop()!
      if (!excluding.has(cur) && isItemAnchor(cur)) return true
      st.push(...children[cur]!)
    }
    return false
  }

  const selected = new Set<number>()
  for (let s = 0; s < n; s++) {
    if (!matchesScope(s)) continue
    const role = normaliseRole(nodes[s]!.role)
    const isDirect = children[s]!.length > 0 && (scopeRole !== undefined || DIRECT_SCOPE_ROLES.has(role))
    if (isDirect && (!target || subTargets[s]!.length > 0)) {
      selected.add(s)
      continue
    }
    if (scopeRole !== undefined) continue
    let cur = parent[s]
    while (cur !== undefined) {
      const cRole = normaliseRole(nodes[cur]!.role)
      if (PAGE_LEVEL_ROLES.has(cRole)) break
      const targets = subTargets[cur]!.filter(t => t !== s || !target)
      const isExplicit = EXPLICIT_BOUNDARY_ROLES.has(cRole)
      if (targets.length) {
        if (!isExplicit) {
          const sBranch = directBranch(cur, s)
          if (sBranch !== undefined && subHasAnchor[sBranch]) {
            const tSet = new Set(targets)
            const crosses = targets.some(t => {
              const tBranch = directBranch(cur!, t)
              return tBranch !== undefined && tBranch !== sBranch && hasOtherAnchor(tBranch, tSet)
            })
            if (crosses) break
          }
        }
        selected.add(cur)
        break
      }
      if (isExplicit) break
      cur = parent[cur]
    }
  }
  return { selected, children, parent }
}

/** The element a name stands for, with its line where the read has one. `offscreen`: it lies outside the visible part of the window. */
export interface AxFound { ref: string; line?: string; offscreen?: true }
/**
 * What became of an element that was asked to scroll into view (AxBackend.reveal).
 *   shown   the helper says it is in view now
 *   away    the app took the scroll, and the element did not move and is still outside the window, or outside a
 *           scroll area above it: no scroll reaches it. A page parks a skip link or a trap field that way
 *           (`left: -9999px`)
 *   unsure  the app took the scroll and the element is not known to be in view: the frames cannot say where it is,
 *           or it moved and has not arrived, as on a page that scrolls more slowly than the helper waits
 *   stayed  it could not scroll itself there, and nothing moved
 *   maybe   the scroll failed and may have gone all the same, as when the app answers it with an error once it was
 *           sent: the view may have moved, and where the element is now is not known
 */
export type AxReveal = 'shown' | 'away' | 'unsure' | 'stayed' | 'maybe'
/**
 * Why an act by name is not sent to an element that stayed out of view when asked to scroll there (AxReveal
 * `away`): a person cannot see it, so a name is not enough to act on it. The act was not sent to it, and the
 * scroll it was asked to make is all that was: the words say so, beside a `sent` that is true for that scroll. The
 * same call would end the same way, and its ref is the way on: `detail.candidates` holds its line, which starts
 * with it.
 */
export function awayFromView(found: AxFound, named: { name?: string; role?: string }): { message: string; detail: { reason: 'out_of_view'; matches: 1; candidates?: string[]; ref: string; offscreen: true; scrolledIntoView: false } } {
  const what = named.name ? `${JSON.stringify(named.name)} is ${found.ref}` : `The one ${named.role ?? ''} element is ${found.ref}`.replace('  ', ' ')
  return {
    message: `${what}, which is outside the visible part of the window and stayed there when asked to scroll into view. A page parks what a person is not meant to see that way, and one that is slow to scroll shows it a moment later: read the window to tell. That scroll is all that was sent to it, and the act itself was not: if it is the one meant, act on it by its ref.`,
    detail: { reason: 'out_of_view', matches: 1, ...(found.line ? { candidates: [found.line] } : {}), ref: found.ref, offscreen: true, scrolledIntoView: false },
  }
}

/**
 * Which way a name is not one element. `target_ambiguous`: it fits several. `target_not_found`: a whole read found
 * none. `target_unknown`: the read fell short of saying which, so it says neither.
 */
export type AxUnresolvedReason = 'target_ambiguous' | 'target_not_found' | 'target_unknown'
/**
 * Why a name is not one element: what to say, which way (`reason`), how many it fits, and up to AX_CANDIDATES of
 * their lines. Nothing was sent. `retryable`: the same lookup may answer the next time, which only a read that ran
 * out of time or came from a cache leaves open. Several and none stay so until the name or the window changes.
 * `offscreen`: nothing in view matched, and these are what a look past the visible part of the window found.
 * `ref`: the one match of words or a role in a read that fell short (AxBackend.only), which an act on it reaches.
 * With `matches` 0 and `candidates`: no element has the words, and these are the title bar's own buttons that only
 * hold them, which are no match (AxBackend.only).
 */
export interface AxUnresolved { message: string; retryable: boolean; detail: { reason: AxUnresolvedReason | NoPage['reason']; noPage?: NoPage; matches: number; truncated?: boolean; candidates?: string[]; ref?: string; offscreen?: true } }
/**
 * The matches of a search, best first. `truncated`: the read that listed them was cut short or ran out of time, so
 * there may be more. `timedOut`: it ran out of time, which the next read may not. `held`: the title bar's own
 * buttons that hold the words, which only hold them where nothing was found (titleBarHolders).
 */
interface AxSearch { noPage?: NoPage; found: AxNode[]; held: AxNode[]; truncated: boolean; timedOut: boolean }
/** A read by exact name, as the helper answered it. */
export interface AxNamedRead { window: number; text: string; refs: number; truncated: boolean; uniqueRef?: string; generation?: number; cached?: boolean; timedOut?: boolean; offscreen?: number; noPage?: NoPage }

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
 * A read that falls short of that says neither "none" nor "one" and is refused in the words it always was, with
 * what it fell short by when it was cut or ran out of time. A whole read says which: no element has the name, or
 * this many do. The lines of the ones it counted come back with it.
 *
 * A read of a browser's window that has no page in it (`noPage`) is whole and lists nothing of the page. It says
 * neither "none" nor "one" either: the name may be an element of the page, and the one element it found outside
 * the page may share the name with one in it. Such a read is refused with why the page is not there, as `reason`
 * and `noPage` in the detail, and `retryable` says whether the same call may find the element.
 */
export function exactAxTarget(read: AxNamedRead, query: { window: number; exactName: string; role?: string }): AxFound | AxUnresolved {
  const nodes = parseAxText(read.text), lines = nodes.map(axLine)
  const here = read.window === query.window
  const whole = here && !read.truncated && !read.timedOut && !read.cached && Number.isInteger(read.generation)
  // What a whole read without its page leaves open: that none has the name, or that the one found is the only one.
  const noPage = whole && read.refs <= 1 ? read.noPage : undefined
  if (whole && !noPage && read.refs === 1 && read.uniqueRef) {
    const at = nodes.findIndex(n => n.ref === read.uniqueRef)
    return { ref: read.uniqueRef, ...(at >= 0 ? { line: lines[at]! } : {}), ...(nodes[at]?.offscreen ? { offscreen: true as const } : {}) }
  }
  const named = `named ${JSON.stringify(query.exactName)}${query.role ? ` with role ${query.role}` : ''}`
  const reason: AxUnresolvedReason = here && read.refs > 1 ? 'target_ambiguous' : whole && read.refs === 0 ? 'target_not_found' : 'target_unknown'
  const pageless = (): string => read.refs === 0
    ? `No element is ${named} in what was read, and the window's page was not in it: ${withoutPage(noPage!)}.${noPage!.retryable ? ' The same call may find it.' : ''}`
    : `One element is ${named} in what was read, and the window's page was not in it, where another may have the name: ${withoutPage(noPage!)}. If this one is meant, aim at it by its ref.`
  const message = here && read.refs > 1 ? `${read.refs}${read.truncated || read.timedOut ? ' or more' : ''} elements are ${named}. Aim at one by its ref${query.role ? '' : ', or narrow by role'}.`
    : noPage ? pageless()
    : whole && read.refs === 0 ? `No element is ${named}. An exact name is the whole label, in the same case. Read the window for what is there.`
    : `No unique AX target${here && (read.truncated || read.timedOut) ? `: the read ${read.truncated ? 'was cut short' : 'ran out of time'} and may not list every match` : ''}. Read the window and narrow by role or use a ref.`
  // A read that ran out of time or was answered from a cache may be whole the next time. One that was cut is cut again.
  const retryable = reason === 'target_unknown' && here && (read.timedOut === true || read.cached === true)
  // A read that counted nothing has no candidates, whatever its text is.
  return { message, retryable: noPage?.retryable ?? retryable, detail: { reason: noPage?.reason ?? reason, ...(noPage ? { noPage } : {}), matches: read.refs, truncated: read.truncated, ...(read.refs > 0 && lines.length ? { candidates: lines.slice(0, AX_CANDIDATES) } : {}) } }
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
  const pool = nodes.filter(n => (!role || normaliseRole(n.role) === role) && !(options.titleBar === false && n.titleBar))
  const rank = (node: AxNode, index: number, exact: boolean) => {
    const t = tier(node), surface = options.surfaces === false || !node.surface ? 0 : SURFACE_RANK[node.surface]
    return { node, index, exact, tier: t, top: t === 0 ? surface : 0, surface }
  }
  type Ranked = ReturnType<typeof rank>
  // How good a match is, apart from where the tree lists it.
  const standing = (a: Ranked, b: Ranked): number => b.top - a.top || a.tier - b.tier || Number(b.exact) - Number(a.exact) || b.surface - a.surface
  const order = (a: Ranked, b: Ranked): number => standing(a, b) || a.index - b.index
  // What matched in the window itself, and the title bar's own buttons where nothing there sets them aside. A title
  // bar button is matched by its whole label alone: one that only holds the words has letters of them inside its
  // label and no name in them. A match as good as the button sets it aside. And for a write, a match of a role the
  // write means does: the button is not one.
  const inWindow = (matched: Ranked[]): Ranked[] => {
    const inside = matched.filter(r => !r.node.titleBar)
    const written = inside.some(r => options.prefer?.includes(normaliseRole(r.node.role)))
    return matched.filter(r => !r.node.titleBar || (r.exact && !written && !inside.some(other => standing(other, r) <= 0)))
  }
  if (!want) return role ? inWindow(pool.map((n, i) => rank(n, i, true))).sort(order) : []
  const ranked = inWindow(pool.flatMap((n, i) => has(n, s => s === want) ? [rank(n, i, true)] : has(n, s => s.includes(want)) ? [rank(n, i, false)] : [])).sort(order)
  const best = ranked.find(r => r.exact)
  if (!best) return ranked
  return ranked.filter(r => r.exact || r.top > best.top || (r.top === best.top && r.tier < best.tier))
}

/**
 * The title bar's own buttons, of the role a query names, whose label holds its words. Where the query has no match
 * they only hold them: one with the words as its whole label would be the match, or have given way to one
 * (rankAxNodes). The answer then names them, since the letters are in a button the caller may have meant, and its
 * whole label or its ref reaches it.
 */
function titleBarHolders(nodes: readonly AxNode[], query: AxQuery): AxNode[] {
  const want = fold(query.name ?? query.text ?? ''), role = query.role ? normaliseRole(query.role) : undefined
  return nodes.filter(n => n.titleBar === true && (!role || normaliseRole(n.role) === role) && has(n, s => s.includes(want)))
}

export interface MenuOptions {
  lease?: string
  /**
   * The app was brought forward for this walk, and is held there for as long as it runs. A disabled item is then
   * not the background's doing, and it is taken for the app's own state once the menu that holds it has been
   * opened, which only a walk in front does (see AxBackend.menu).
   */
  front?: boolean
}

const MENU_ITEM_ROLES: ReadonlySet<string> = new Set(['menuitem', 'menubaritem'])
/** The most the helper gives one read: a level of a menu fits many times over. */
const MENU_BYTES = 64 * 1024
/** How much of a menu a refusal lists: this many titles at most, and about this many characters of them. */
const MENU_LISTED = 30
const MENU_LISTED_CHARS = 600
/**
 * English titles of menus that list what the owner has open or has been to, and not commands: Window, History,
 * Bookmarks, Open Recent and the other "Recent" menus. Accessibility has no mark for such a menu, so past a list of
 * windows (see AxBackend.namesWindows) the title is all there is to go by.
 */
const OWNERS_LIST = /^(window|history|bookmarks)$|\brecent(ly)?\b/
const isMenuItem = (node: AxNode): boolean => MENU_ITEM_ROLES.has(normaliseRole(node.role))
/**
 * The Apple menu, by its title. A line of the helper's listing says no more of an item than its role and title,
 * and the helper knows the menu by one thing more: it stands first in the app's menu bar, whatever it is titled.
 * So a read of the bar names the item the helper kept shut (`AxTreeReply.appleMenu`), and a menu path holds that
 * item to be the Apple menu as well (AxBackend.menuPath).
 */
const isAppleMenu = (node: AxNode): boolean => normaliseRole(node.role) === 'menubaritem' && node.label === 'Apple'
/**
 * A menu title as it is compared. Case and runs of space do not matter, and three dots at the end are an ellipsis,
 * with or without a space before it. Punctuation is read as it is typed, the way the helper folds a query
 * (AXTree.fold): apps write "What's New" with a curly apostrophe and "Wi-Fi" with a non-breaking hyphen, which
 * nobody types. So every quote and prime is an apostrophe (the helper lists a straight double quote as one too), the
 * typographic hyphens and the minus sign are "-", no-break and thin spaces are spaces, and direction marks are
 * dropped. An accent is the same letter composed or not: Swift compares strings that way, and a file name in a menu
 * comes decomposed. Folding cannot pick the wrong item: two titles that fold alike are one title twice, which the
 * walk refuses.
 */
const menuTitle = (s: string): string => s.normalize('NFC').replace(/[\u200e\u200f]/g, '')
  .replace(/["\u2018\u2019\u201b\u2032\u201c\u201d\u201f\u2033]/g, "'").replace(/[\u2010-\u2013\u2212]/g, '-')
  .trim().replace(/\s+/g, ' ').replace(/ ?(?:…|\.\.\.)$/, '…').toLowerCase()
const withoutEllipsis = (title: string): string => title.replace(/\s*…$/, '')
const titles = (items: readonly AxNode[]): string => items.map(i => i.label).join(' > ')
/** One title is the other, or the other with more after a mark: `Sailings` and `Sailings - Edited`. */
const sameDocument = (a: string, b: string): boolean => a === b || (b.startsWith(a) && /^ [^\p{L}\p{N} ]/u.test(b.slice(a.length)))

/**
 * The items of one menu that a name of a menu path means: the ones with that whole title, as titles are compared
 * (menuTitle). A name given without an ellipsis also finds the title that ends in one, when no item has the bare
 * title: `Save` finds `Save…`. Not the other way round. The ellipsis says a dialog comes first, so `Print…` does not
 * find a `Print` that prints at once.
 *
 * A title that only contains the name is no match at any level of a path: `Pin` is not `Unpin Route`, and a menu
 * picked by part of its title would decide which command is reached just as much as the last name does.
 * More than one item is an ambiguity for the caller to refuse. The first in tree order is never taken for it.
 *
 * This is stricter than a query of the tree, on purpose, and is to stay so. A query finds what contains its words
 * and drops an ellipsis on either side (fold here, AXTree.matches in the helper), which suits looking for an
 * element. A path chooses a command with no look at what was found, so only punctuation is folded the helper's way.
 *
 * The helper lists a title of more than 80 characters cut short, with an ellipsis. Such an item is found by its
 * title as listed and not by the whole one: what was cut could be all that tells it from a namesake.
 */
export function matchMenuItems(items: readonly AxNode[], name: string): AxNode[] {
  const want = menuTitle(name)
  if (!withoutEllipsis(want)) return []
  const whole = items.filter(i => menuTitle(i.label) === want)
  if (whole.length || want.endsWith('…')) return whole
  return items.filter(i => { const title = menuTitle(i.label); return title.endsWith('…') && withoutEllipsis(title) === want })
}

/** A menu's titles for a refusal, cut to what a caller should pay for once. `more` counts the ones left out. */
function listed(items: readonly AxNode[]): { available: string[]; more?: number } {
  const all = items.map(i => i.label).filter(Boolean)
  const available: string[] = []
  let chars = 0
  for (const title of all) {
    if (available.length === MENU_LISTED || chars + title.length > MENU_LISTED_CHARS) break
    available.push(title)
    chars += title.length
  }
  return { available, ...(all.length > available.length ? { more: all.length - available.length } : {}) }
}

type MenuHeld = { available: string[]; more?: number } | { withheld: true }
/** A refusal's words for what a menu holds (see AxBackend.holds). `ref` is the item the menu is under, to read it by. */
function said(held: MenuHeld, ref?: string): string {
  const read = (what: string): string => ref ? `: read ${what} with menubar: true and ref ${ref}` : ''
  if ('withheld' in held) return `its items are not listed here, because the menu names windows, documents or pages of the owner${read('it')}`
  if (!held.available.length) return 'it lists no items while it is closed'
  return `its items are in detail.available${held.more ? `, but for ${held.more}${read('them all')}` : ''}`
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

/**
 * Whether a press that was refused may have reached the app all the same, judged as the router judges a click
 * (mayHaveLanded). Whoever sent it may say so itself: detail.reason `delivery_unknown`. A helper that names no reason
 * says it by what is missing: a failure or a timeout of its own that it did not mark retryable (nothing had left it
 * yet) and that does not say the element has no such action. That is an app that answered the press with an error,
 * or a press that did not return in time, which is what one that opens a dialog looks like.
 */
function mayHaveRun(thrown: unknown): thrown is ScreenRefusal {
  if (!(thrown instanceof ScreenRefusal)) return false
  const detail = thrown.detail
  if (detail?.reason === 'delivery_unknown') return true
  if (detail?.helper !== true || thrown.retryable === true || detail.reason !== undefined) return false
  return (thrown.code === 'timeout' || detail.helperCode === 'failed') && !/ is not supported here \(/.test(thrown.message)
}

/**
 * What became of the menus a walk opened, once it set out to close them (AxBackend.closeMenu). `seen`: one was on
 * screen. `closed`: they read closed now. `cause`: the helper had closed them itself, or tried to, and why.
 * `refused`: the cancel was sent as an act, to a helper that does not close menus itself, and was refused with
 * this code, so the menu is still up. `unconfirmed`: the helper said that it had closed them, and the menu under
 * the menu bar item did not read shut after that. It holds what was read in its place, in the words of a refusal,
 * and `closed` is false with it.
 */
interface MenuShut { seen: boolean; closed: boolean; cause?: MenuCloseCause; kind?: string; refused?: ScreenErrorCode; unconfirmed?: string }

/**
 * The code a menu path ends with once the helper has closed its menu for a cause of its own: the one the next
 * press would have been refused with.
 */
const CLOSED_AS: Record<MenuCloseCause, ScreenErrorCode> = { stopped: 'stopped', user_input: 'user_active', lease_ended: 'not_leased', locked: 'locked' }
/**
 * The refusals of input that leave a menu up when the cancel that closes it is sent as an act: the helper's four,
 * and a session's own for a lease that has gone (`not_held`), which the session then says the reason of.
 */
const LEFT_UP: ReadonlySet<ScreenErrorCode> = new Set<ScreenErrorCode>([...Object.values(CLOSED_AS), 'not_held'])

/** What the helper closed a menu for, as the words of a refusal name it. */
function closedWhen(cause: MenuCloseCause, kind?: string): string {
  const words: Record<MenuCloseCause, string> = {
    stopped: 'screen control was stopped', user_input: `the person's own input${kind ? ` (${kind})` : ''} was seen`,
    lease_ended: 'the lease the menu was opened under ended', locked: 'the screen locked',
  }
  return words[cause]
}

/** What became of the menus a walk opened, as the last words of its refusal. */
function became(shut: MenuShut | undefined): string {
  if (shut?.unconfirmed) return `may still be open: the helper said it had closed it${shut.cause ? ` when ${closedWhen(shut.cause, shut.kind)}` : ''}, but ${shut.unconfirmed}`
  if (shut?.cause) return `${shut.closed ? 'was closed by the helper when' : 'may still be open: the helper could not close it when'} ${closedWhen(shut.cause, shut.kind)}`
  if (shut?.closed) return 'is closed again'
  return shut?.refused ? `may still be open: the cancel that closes it was refused (${shut.refused})` : 'may still be open'
}

/** Where a menu path stopped before its command: a refusal that still lacks its last words on what was opened. */
class MenuStop {
  readonly code: ScreenErrorCode
  readonly message: string
  readonly detail: Record<string, unknown>
  /** Whether the same path may work when it is sent again as it is: only for a read that ran out of time. */
  readonly retryable: boolean
  constructor(code: ScreenErrorCode, message: string, detail: Record<string, unknown>, retryable: boolean) {
    this.code = code; this.message = message; this.detail = detail; this.retryable = retryable
  }
  /** The refusal a caller gets. `after` says what was opened to be read, and `aside` is the same for the detail. */
  refusal(after?: string, aside?: Record<string, unknown>): ScreenRefusal {
    return new ScreenRefusal(this.code, `${this.message}. ${after ? `No command was pressed. ${after}.` : 'Nothing was pressed.'}`,
      { retryable: this.retryable, detail: { ...this.detail, pressed: false, ...aside } })
  }
}

/**
 * Where a menu path stops at an item that is disabled while a dialog of the app holds the menu bar's commands back
 * from the window. The helper names that dialog on its read of the menu bar: the one it would refuse a press for.
 * The menus are the dialog's until it is answered, with the app in front or not, so this is no `disabled` to get
 * around by bringing the window forward. The refusal has the shape of the helper's own for a command it holds back
 * for a dialog: `needs_foreground`, not retryable, detail.reason `blocked` and the dialog in detail.blockedBy. Its
 * words name the way that works, with the dialog's title as the helper writes one into its own refusal: on one line
 * (a line break is a space) and with double quotes as single ones. The detail keeps the title as it came.
 */
function underDialog(window: number, dialog: BlockedBy, item: string, base: Record<string, unknown>): MenuStop {
  const title = dialog.title?.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, ' ').replaceAll('"', "'") ?? ''
  const named = `${dialog.window !== undefined ? `window ${dialog.window}` : 'a window'}${title ? ` "${title.length > 60 ? `${title.slice(0, 59)}…` : title}"` : ''}${dialog.app ? ` (${dialog.app})` : ''}`
  return new MenuStop('needs_foreground', `menu item "${item}" is disabled while a dialog of the app is open: ${named} is in front of window ${window}; act in ${dialog.window !== undefined ? `window ${dialog.window}` : 'that window'} instead`,
    { reason: 'blocked', ...base, blockedBy: dialog }, false)
}

/** A path has names, and each name a title to look up: refused before anything is read. */
function checkNames(path: readonly string[]): void {
  const refused = (message: string): ScreenRefusal => new ScreenRefusal('bad_request', message, { retryable: false, detail: { reason: 'nameless', path: [...path], pressed: false } })
  if (!path.length) throw refused('a menu path needs at least one item')
  if (path.some(name => !withoutEllipsis(menuTitle(name)))) throw refused('every item of a menu path needs a name')
}

/**
 * A path that stopped at a disabled item with the app in front (see AxBackend.menu). `trail` holds the items from the
 * menu bar down to that one. Gives the menu that holds the item, by its titles, and the items to press to open it,
 * the menu bar's first: all of the trail but the item itself. An item of the menu bar is held by no menu. Undefined
 * for any other stop.
 */
function disabledInFront(stop: unknown, trail: readonly AxNode[]): { stop: MenuStop; menu?: string; openers: readonly AxNode[] } | undefined {
  if (!(stop instanceof MenuStop) || stop.detail.reason !== 'disabled' || stop.detail.front !== true || !trail.length) return undefined
  const openers = trail.slice(0, -1)
  return { stop, openers, ...(openers.length ? { menu: titles(openers) } : {}) }
}

/**
 * The roles `choose` takes a name for: the controls that hold options. A pop-up button (a page's select is one), a
 * menu button, a combo box, and a list itself: a list box, or the table or outline an app draws one as. The helper
 * holds a ref to the same rule, and there a text field counts too where it names a list of its own.
 */
export const AX_CHOICE_ROLES: ReadonlySet<string> = new Set(['popupbutton', 'menubutton', 'combobox', 'list', 'table', 'outline'])
/**
 * Why a name is not one dropdown: what to say, how many elements it fits, and up to eight of their lines. `reason`
 * is `target_ambiguous` where several dropdowns are alike, as for any other name that fits several elements.
 */
export interface AxChoiceUnresolved { message: string; detail: { reason?: 'target_ambiguous'; matches: number; candidates: string[] } }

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
    detail: { reason: 'target_ambiguous', matches: alike.length, candidates: lines(alike) },
  }
}

/**
 * What a lookup of a name asks of a read: the most the helper gives one. A read that was cut short lists some of
 * what matches, and cannot say that its match is the only one or the best of them. A name that many elements hold
 * fills a smaller read before the listing reaches the one that has it whole, so a lookup leaves no byte unasked for.
 */
const LOOKUP_BYTES = 64 * 1024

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

  /**
   * The matches of a query in what is in view, best first, and `past`: the same search once more, past the visible
   * part of the window, whose matches there are marked `offscreen`. `past` is there only when the read in view left
   * elements outside it. Only a helper that reads past the visible part counts what it left there, so the count is
   * also the go-ahead.
   *
   * `truncated`: the read that listed them was cut at its byte budget or ran out of time. What it lists is then
   * some of what matches, and a count of it is a floor.
   */
  private async search(window: number, query: AxQuery, options: AxFindOptions & Pick<AxMatchOptions, 'prefer'>): Promise<AxSearch & { past?: () => Promise<AxSearch> }> {
    const words = query.name ?? query.text
    if (!words && !query.role) return { found: [], held: [], truncated: false, timedOut: false }
    const scope = normaliseAxScope(options.within)
    const nativeWithin = scope && !scope.ref && this.helper.port.state().hello?.capabilities?.ax_within === true
    const read = (offscreen: boolean) => {
      if (scope?.ref) {
        return this.helper.axTree({
          window, ref: scope.ref, ...(words ? { query: words } : {}), ...(query.role ? { role: query.role } : {}),
          fresh: true, ...(offscreen ? { offscreen: true } : {}), maxBytes: LOOKUP_BYTES,
        })
      }
      if (scope && !nativeWithin) {
        // Older helper or mock helper without ax_within: read the full indented tree and scope in TypeScript.
        return this.helper.axTree({
          window, ...(options.menubar ? { menubar: true } : {}), fresh: true, ...(offscreen ? { offscreen: true } : {}),
          ...(options.in ? { in: options.in } : {}), maxBytes: LOOKUP_BYTES,
        })
      }
      return this.helper.axTree({
        window, ...(words ? { query: words } : {}), ...(query.role ? { role: query.role } : {}),
        ...(nativeWithin && scope?.text ? { within: scope.text } : {}),
        ...(nativeWithin && scope?.role ? { withinRole: scope.role } : {}),
        ...(options.menubar ? { menubar: true } : {}), ...(options.fresh ? { fresh: true } : {}), ...(offscreen ? { offscreen: true } : {}),
        ...(options.in ? { in: options.in } : {}), maxBytes: LOOKUP_BYTES,
      })
    }
    // What a write prefers is told to the order here too: it leaves out what only holds the words beside an exact
    // match, and the title bar's button must not be that exact match where a field holds them.
    const how: AxMatchOptions = { ...(options.menubar ? { surfaces: false } : {}), ...(options.prefer ? { prefer: options.prefer } : {}), ...(options.titleBar === false ? { titleBar: false as const } : {}) }
    const match = (reply: AxTreeReply): AxSearch => {
      let nodes = parseAxText(reply.text)
      if (scope?.ref) nodes = nodes.filter(n => n.ref !== scope.ref)
      else if (scope && !nativeWithin) nodes = scopeAxNodes(nodes, scope, query)
      return { ...(reply.noPage ? { noPage: reply.noPage } : {}), found: matchAxNodes(nodes, query, how), held: titleBarHolders(nodes, query), truncated: reply.truncated || reply.raw.timed_out === true, timedOut: reply.raw.timed_out === true }
    }
    const reply = await read(false)
    return { ...match(reply), ...(reply.offscreen ? { past: async () => match(await read(true)) } : {}) }
  }

  /**
   * Elements matching a query, best match first (see matchAxNodes). Empty when nothing matches. The search is of what
   * is in view. With `offscreen`, a search that finds nothing there and left elements outside the visible part of the
   * window looks once more, past it: those matches are marked `offscreen`. For a caller that will act on what it
   * finds, never for one asking what is on screen. With `titleBar: false` the title bar's own buttons are no
   * matches, in view or past it: a scroll that looks for a text is not at its end because the window has a close
   * button.
   */
  async findAll(window: number, query: AxQuery, options: AxFindOptions = {}): Promise<AxNode[]> {
    if (query.ref) return [{ ref: query.ref, role: query.role ?? '', label: query.name ?? '', depth: 0, rest: '' }]
    const { found, past } = await this.search(window, query, options)
    return found.length || !options.offscreen || !past ? found : (await past()).found
  }

  async find(window: number, query: AxQuery, options: AxFindOptions = {}): Promise<AxNode | undefined> {
    return (await this.findAll(window, query, options))[0]
  }

  /**
   * The one element with exactly this name, read fresh, or why there is not one (see exactAxTarget). With
   * `offscreen`, a name that nothing in view has is looked for once past the visible part of the window, by the same
   * rule: one element there is found and marked `offscreen`, several are not one element.
   */
  async named(window: number, exactName: string, role?: string, options: Pick<AxFindOptions, 'offscreen' | 'in' | 'within'> = {}): Promise<AxFound | AxUnresolved> {
    const query = { window, exactName, ...(role ? { role } : {}) }
    const scope = normaliseAxScope(options.within)
    const nativeWithin = scope && !scope.ref && this.helper.port.state().hello?.capabilities?.ax_within === true
    const read = async (offscreen: boolean): Promise<AxNamedRead> => {
      if (scope?.ref) {
        const reply = await this.helper.axTree({
          window, ref: scope.ref, query: exactName, ...(role ? { role } : {}), fresh: true,
          ...(offscreen ? { offscreen: true } : {}), maxBytes: LOOKUP_BYTES,
        })
        const nodes = parseAxText(reply.text).filter(n => n.ref !== scope.ref && (!role || normaliseRole(n.role) === normaliseRole(role)) && n.label === exactName)
        return {
          ...reply, text: nodes.map(axLine).join('\n'), refs: nodes.length,
          ...(nodes.length === 1 && !reply.truncated ? { uniqueRef: nodes[0]!.ref } : { uniqueRef: undefined }),
          cached: reply.raw.cached === true, timedOut: reply.raw.timed_out === true,
        }
      }
      if (scope && !nativeWithin) {
        const reply = await this.helper.axTree({
          window, fresh: true, ...(offscreen ? { offscreen: true } : {}), ...(options.in ? { in: options.in } : {}), maxBytes: LOOKUP_BYTES,
        })
        const scoped = scopeAxNodes(parseAxText(reply.text), scope, { name: exactName, ...(role ? { role } : {}) })
        const nodes = scoped.filter(n => (!role || normaliseRole(n.role) === normaliseRole(role)) && n.label === exactName)
        return {
          ...reply, text: nodes.map(axLine).join('\n'), refs: nodes.length,
          ...(nodes.length === 1 && !reply.truncated ? { uniqueRef: nodes[0]!.ref } : { uniqueRef: undefined }),
          cached: reply.raw.cached === true, timedOut: reply.raw.timed_out === true,
        }
      }
      const reply = await this.helper.axTree({
        ...query, fresh: true, ...(offscreen ? { offscreen: true } : {}), ...(options.in ? { in: options.in } : {}),
        ...(nativeWithin && scope?.text ? { within: scope.text } : {}),
        ...(nativeWithin && scope?.role ? { withinRole: scope.role } : {}),
      })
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
   * settles it: a control of that very name. The second read lists what is in view and what is not, in one order,
   * and its best match is what the name means when
   *   - nothing in view matched,
   *   - it is exact and the match in view only holds the words, or
   *   - it is a control of that very name and the match in view is no control: a text or a heading that says
   *     `Send order` must not hide the button of that name below the fold, as it would not hide it in view.
   * Otherwise the answer in view stands as it was: what merely holds the words out of view never joins it or takes
   * its place, and neither does a text, a row or an image of that name.
   *
   * The title bar's own buttons are in view in every window. One answers to its whole label alone, and gives way
   * to a match that is as good as it is (see matchAxNodes). So where one is the match in view, or one of several,
   * the name is looked for past the view too: a `Close` button further down the window is what `Close` means, and
   * not the window's own. What is found there is ranked together with what matched in view, since a read that was
   * cut may not list it, and the answer is taken from that look, by the order that holds in view. A control of
   * that very name there takes the button's place, and so does one in a sheet or a dialog on top that holds the
   * words. A text, a heading or a cell of that very name stands beside it as a tie (see bestAxNodes). A link that
   * only holds the word changes nothing. And for a write (`prefer`), a match there of a role the write means takes
   * the button's place whether it has the name whole or only holds it: a field below the fold named `Zoom level`
   * is what `Zoom` is written to, and the window's zoom button is not.
   *
   * A read that was cut at its byte budget, or ran out of time, lists some of what matches: the count of several
   * alike says `or more`, and `truncated` is set. Such a read may have lost a match, in view as past it, so one
   * match taken from it is not one element either: it comes back as a candidate, with `truncated`, its `ref` and
   * the reason `target_unknown`, since the read fell short of saying whether it is the only one. A whole read is
   * believed, and the second one lists the view too: where its answer is taken it decides, whatever the read in
   * view was. So the title bar's own button is the element only after a whole look past the view, where one was
   * made. A look that fell short has not shown that the window holds no button of that name, and the title bar's
   * button comes back as the candidate. No match in a read that fell short is nothing all the same, unless the
   * caller asked to be told (`unsure`): then it is unresolved, with reason `target_unknown`.
   *
   * No match in a whole read where a title bar button only holds the words is none, with that button named: it is
   * unresolved with reason `target_not_found`, `matches` 0 and the button's line in `candidates`. A caller with
   * other ways to the name goes on to them, and one with none says so with the line.
   */
  async only(window: number, query: AxQuery, options: AxFindOptions & Pick<AxMatchOptions, 'prefer'> = {}): Promise<AxFound | AxUnresolved | undefined> {
    if (query.ref) return { ref: query.ref }
    const words = query.name ?? query.text
    const best = (nodes: readonly AxNode[]) => bestAxNodes(nodes, query, { ...(options.menubar ? { surfaces: false } : {}), ...(options.prefer ? { prefer: options.prefer } : {}) })
    const exact = (nodes: readonly AxNode[]) => nodes.length > 0 && isExactAxMatch(nodes[0]!, query)
    // A role alone names nothing more exactly than the element in view that has it.
    const settled = (nodes: readonly AxNode[]) => exact(nodes) && (!words || tier(nodes[0]!) === 0)
    const inView = await this.search(window, query, options)
    // `truncated`: the read the answer is taken from fell short, so one match in it may be one of several.
    let noPage = inView.noPage, alike = best(inView.found), held = inView.held, truncated = inView.truncated, timedOut = inView.timedOut
    // A title bar button among the matches in view: alone, or tied with an element of its whole name.
    const titleBar = alike.some(n => n.titleBar)
    if (options.offscreen && inView.past && (!settled(alike) || titleBar)) {
      const past = await inView.past()
      // A read past the view lists the title bar last, and one that was cut may not have got as far. What matched
      // in view beside a title bar button is ranked with what was found there, whether or not that read lists it.
      const there = best(titleBar ? [...past.found, ...alike] : past.found)
      if (!alike.length || titleBar || (exact(there) && (!exact(alike) || tier(there[0]!) === 0))) {
        // The look past the view lists the view too, so where its answer is taken it decides: whole, it is believed
        // whatever the read in view was, and one that fell short may have lost a match. For a title bar button in
        // view it is always taken: a look that fell short has not shown that nothing else in the window has the
        // name, and only one that ran out of time may be whole the next time.
        noPage = past.noPage; alike = there; held = past.held; truncated = past.truncated; timedOut = past.timedOut
      }
    }
    const first = alike[0]
    // A named target needs one definite match. A toolbar match can have a namesake on the missing page.
    if (noPage && alike.length <= 1) {
      return {
        message: `The window's page was missing from the read: ${withoutPage(noPage)}. ${first ? 'Use the ref if you meant the visible match.' : 'Read the page before choosing a target.'}`,
        retryable: noPage.retryable,
        detail: { reason: noPage.reason, noPage, matches: alike.length, truncated, ...(first ? { candidates: [axLine(first)] } : {}) },
      }
    }
    if (!first) {
      // None in a whole read, where a title bar button holds the words: the button is no match (matchAxNodes), and
      // the answer names it, since the letters are in a button the caller may have meant. Only a whole read says so.
      const button = truncated ? undefined : held[0]
      if (button) {
        const which = held.length === 1 ? `The title bar's own button ${JSON.stringify(button.label)} (${button.ref}) only holds those letters, and it answers to its whole label: aim at it by that label or by its ref`
          : `${held.length} of the title bar's own buttons only hold those letters, and each answers to its whole label: aim at one by its label or by its ref`
        return {
          message: `No element matches ${JSON.stringify(words)}${query.role ? ` with role ${query.role}` : ''}. ${which} if it is the one meant.`,
          retryable: false,
          detail: { reason: 'target_not_found', matches: 0, candidates: held.slice(0, AX_CANDIDATES).map(axLine) },
        }
      }
      // No match in a whole read is none. In one that fell short it is not known, and a caller that asked is told
      // so, in the words an exact name gets (exactAxTarget). Only a read that ran out of time may be whole the next time.
      if (!truncated || !options.unsure) return undefined
      return {
        message: `No unique AX target: the read ${timedOut ? 'ran out of time' : 'was cut short'} and may not list every match. Read the window and narrow by role or use a ref.`,
        retryable: timedOut,
        detail: { reason: 'target_unknown', matches: 0, truncated: true },
      }
    }
    // Out of view is said of the one element found there, and of candidates when every one of them is there.
    if (alike.length === 1 && !truncated) return { ref: first.ref, line: axLine(first), ...(first.offscreen ? { offscreen: true as const } : {}) }
    const count = `${alike.length}${truncated ? ' or more' : ''}`
    // Several are several. One that a read that fell short lists is not known to be the only one: the read did not
    // get as far as saying so, and only one that ran out of time may be whole the next time. Nothing was sent to
    // it. Its ref is the way on where it is the one meant, so the sentence and the detail name it.
    const several = alike.length > 1
    // The title bar's own button beside an element of its whole name: a tie, and the button wins none (bestAxNodes).
    const tie = alike.some(n => n.titleBar) && alike.some(n => !n.titleBar)
    const one = (what: string, narrower: string) => `One ${what} in a read that ${timedOut ? 'ran out of time' : 'was cut short'}, so it is not known to be the only one: aim at it by its ref (${first.ref}) if it is the one meant, or ${narrower}, or read that part of the window.`
    return {
      message: tie ? `${count} elements have the whole name ${JSON.stringify(words)}, the title bar's own button among them, and that button wins no tie. Aim at one by its ref, or add a role.`
        : several ? (words ? `${count} ${first.role} elements match ${JSON.stringify(words)}. Aim at one by its ref.` : `${count} elements have role ${first.role}. Aim at one by its ref, or add a name.`)
        : words ? one(`${first.role} matches ${JSON.stringify(words)}`, query.role ? 'narrow the name' : 'narrow the name, add a role') : one(`element has role ${first.role}`, 'add a name'),
      retryable: !several && timedOut,
      detail: { reason: several ? 'target_ambiguous' : 'target_unknown', matches: alike.length, ...(truncated ? { truncated } : {}), candidates: alike.slice(0, AX_CANDIDATES).map(axLine), ...(several ? {} : { ref: first.ref }), ...(alike.every(n => n.offscreen) ? { offscreen: true as const } : {}) },
    }
  }

  press(window: number, ref: string, lease?: string): Promise<ActResult> {
    return this.helper.act({ act: 'press', window, target: { ref }, method: 'ax', ...(lease ? { lease } : {}) })
  }

  /**
   * Where an element is now that a read by its ref no longer finds, by what was known of it: its role and its whole
   * label. The helper drops a window's refs when the window changes size, so a ref it refuses says nothing about
   * the element. This is one fresh read of the window for that role and label and, when it found none and left
   * elements outside the visible part, one more past it. `ref`: exactly one element is that, under this ref now.
   * `gone`: a whole read found none, from a helper that says what a read left out of view. Nothing when the reads
   * do not settle it: several such elements, or a read that fell short (cut at its size limit, out of time, from a
   * cache, of another window, with rows it did not list, or of a browser's window without its page: `noPage`, where
   * the element may be in the page that the read does not hold).
   */
  async again(window: number, role: string, label: string, options: { inViewOnly?: boolean } = {}): Promise<{ ref: string } | { gone: true } | undefined> {
    const like = normaliseRole(role)
    const read = async (offscreen: boolean): Promise<{ matches: AxNode[]; outside: boolean } | undefined> => {
      const reply = await this.helper.axTree({ window, role, ...(label ? { exactName: label } : {}), fresh: true, maxBytes: 65536, ...(offscreen ? { offscreen: true } : {}) })
      if (reply.window !== window || reply.truncated || reply.raw.cached || reply.raw.timed_out || Number(reply.raw.omitted) > 0 || !Number.isInteger(reply.raw.refs)) return undefined
      if (reply.noPage) return undefined
      const nodes = parseAxText(reply.text)
      if (nodes.length < reply.refs) return undefined
      // By name the helper keeps the elements whose whole label it is. A read for a role alone lists every element
      // of that role, and the ones with no label are picked out here.
      return { matches: nodes.filter(n => normaliseRole(n.role) === like && (label !== '' || n.label === '')), outside: Boolean(reply.offscreen) }
    }
    let seen = await read(false)
    if (!seen || seen.matches.length > 1) return undefined
    if (options.inViewOnly) {
      if (seen.matches.length === 1) {
        // When elements were left out of view, confirm there is no offscreen duplicate of the same (role, label)
        // before auto-re-resolving (e.g. a scrolled-off product card's identical "Add to cart" button).
        if (seen.outside) {
          const all = await read(true)
          if (!all || all.matches.length !== 1 || all.matches[0]!.offscreen) return undefined
          return { ref: all.matches[0]!.ref }
        }
        return { ref: seen.matches[0]!.ref }
      }
      return !seen.outside && this.helper.port.state().hello?.capabilities?.ax_offscreen === true ? { gone: true } : undefined
    }
    if (!seen.matches.length && seen.outside) seen = await read(true)
    if (!seen || seen.matches.length > 1) return undefined
    if (seen.matches.length) return { ref: seen.matches[0]!.ref }
    return !seen.outside && this.helper.port.state().hello?.capabilities?.ax_offscreen === true ? { gone: true } : undefined
  }

  /**
   * Why an act on an element that changed nothing may have had nothing to do, read off the element now. Without
   * `text`, for a press: it is the chosen one of its kind (`selected`: a radio button or a tab), or it is a text
   * field that has the keyboard (`focused`). With `text`, for a write: it holds that text (an empty answer).
   * Undefined for anything else, and when the element cannot be read: a checkbox or a switch is toggled by a press,
   * and a button that has the keyboard still does its work when pressed.
   *
   * Chosen is read as the helper's `select` reads it: what the app answers for AXSelected and, where it answers
   * nothing, the element's value. Where the app gives both and they differ (a value of 1 on a tab it calls not
   * selected), neither is believed and nothing is said.
   */
  async alreadySo(window: number, ref: string, text?: string): Promise<{ selected?: true; focused?: true } | undefined> {
    const reply = await this.helper.axTree({ window, ref, fresh: true, maxDepth: 1, maxBytes: 4096 })
    const element = reply.raw.element
    if (reply.raw.cached || reply.raw.timed_out || reply.window !== window || !element || typeof element !== 'object' || element.ref !== ref) return undefined
    const role = normaliseRole(String(element.role ?? ''))
    if (text !== undefined) return fieldHolds(element, text) ? {} : undefined
    if (role === 'radiobutton' || role === 'tab') {
      const { value, selected } = element
      const byValue = ['1', 'true', 1, true].includes(value) ? true : ['0', 'false', 0, false].includes(value) ? false : undefined
      const said = typeof selected === 'boolean' ? selected : undefined
      return (said ?? byValue) === true && (byValue ?? said) === true ? { selected: true } : undefined
    }
    if (['textfield', 'textarea', 'searchfield', 'combobox', 'securetextfield'].includes(role) && element.focused === true) return { focused: true }
    return undefined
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

  /**
   * Writes a field's value. With `repair` the helper makes up for a text field that acknowledges the write and
   * ignores it, as WebKit inputs do (`method: auto`): it replaces the field's selection, or pastes or types when
   * the window has the keyboard, and reads the field back. `paste: false` keeps the pasteboard out of the repair,
   * for a caller whose policy does not allow the clipboard: the text is typed where it would have been pasted.
   */
  setValue(window: number, ref: string, text: string, options: { lease?: string; confirm?: boolean; repair?: boolean; paste?: false } = {}): Promise<ActResult> {
    return this.helper.act({ act: 'set_value', window, target: { ref }, text, method: options.repair ? 'auto' : 'ax', ...(options.confirm ? { confirm: true } : {}), ...(options.lease ? { lease: options.lease } : {}), ...(options.paste === false ? { paste: false as const } : {}) })
  }

  /** Roles whose value is the text in them. A password field is told apart by `secure`. */
  private static readonly textRoles: ReadonlySet<string> = new Set(['textfield', 'textarea', 'searchfield', 'combobox'])

  /**
   * One element as one fresh read of its ref gives it. Nothing when this read did not give it and another may: it
   * came from a cache, ran out of time, failed, or answered for another element.
   */
  private async freshElement(window: number, ref: string): Promise<Record<string, any> | undefined> {
    try {
      const read = await this.tree({ window, ref, fresh: true, maxDepth: 1, maxBytes: 65536 })
      const element = read.raw.element
      return read.window !== window || read.raw.cached || read.raw.timed_out || !element || typeof element !== 'object' || element.ref !== ref ? undefined : element
    } catch {
      return undefined
    }
  }

  /**
   * What a text field holds now, from one fresh read of that element: its `value`, and its `role` without the AX.
   * `never` is a field whose value no read here gives: a password field, an element that is not a text field, a
   * value cut at the byte budget. Neither is there when this read did not give the value and another may: it came
   * from a cache, ran out of time, failed, answered for another element, or the app did not give the value.
   *
   * A value that was not given is not an empty one, and the helper leaves it out of the element. An older helper
   * sends "" for it, and nothing in its reply tells that from an empty field: with such a helper it reads as empty.
   */
  async fieldRead(window: number, ref: string): Promise<{ value?: string; role?: string; never?: true }> {
    const element = await this.freshElement(window, ref)
    if (!element) return {}
    if (element.secure || typeof element.role !== 'string' || !AxBackend.textRoles.has(normaliseRole(element.role))) return { never: true }
    const value = element.value
    if (typeof value !== 'string') return {}
    if (!(element.valueTruncated === false || (element.valueTruncated === undefined && value.length < 32768))) return { never: true }
    return { value, role: normaliseRole(element.role) }
  }

  /** Roles a set_field goes on to type into: the text roles, a password field under its own role, and a stepper's field. */
  private static readonly typingRoles: ReadonlySet<string> = new Set([...AxBackend.textRoles, 'securetextfield', 'incrementor'])

  /**
   * Whether a set_field goes on to type into an element, from one fresh read of it. The helper types a value
   * into a text field, a text area, a search field, a combo box and a stepper's field, and into nothing else
   * (ValueLadder.takesKeys), so any other element keeps a value that it would not let be written. A password
   * field counts here as well, by its mark or by its own role: the next route is still tried for it, and ends
   * the intent if it is refused the same way. `role` is the element's role as a read prints it, and `presses`
   * whether it lists the press action, which a click sends. Nothing when this read did not give the element and
   * another may.
   */
  async typingRead(window: number, ref: string): Promise<{ takesTyping: boolean; role: string; presses: boolean } | undefined> {
    const element = await this.freshElement(window, ref)
    if (!element || typeof element.role !== 'string') return undefined
    const bare = element.role.replace(/^AX/, '')
    return { takesTyping: element.secure === true || AxBackend.typingRoles.has(normaliseRole(element.role)), role: bare.charAt(0).toLowerCase() + bare.slice(1),
      presses: Array.isArray(element.actions) && element.actions.includes('press') }
  }

  /**
   * The actions an element lists, by the helper's short names (`press`, `confirm`), from one fresh read of that
   * element. Nothing when the read did not give them.
   */
  async actionsOf(window: number, ref: string): Promise<string[] | undefined> {
    const actions = (await this.freshElement(window, ref))?.actions
    return Array.isArray(actions) ? actions.filter((action): action is string => typeof action === 'string') : undefined
  }

  focus(window: number, ref: string, lease?: string): Promise<ActResult> {
    return this.helper.act({ act: 'focus', window, target: { ref }, method: 'ax', ...(lease ? { lease } : {}) })
  }

  /** Brings an element into view inside its scroll area (AXScrollToVisible). */
  scrollTo(window: number, ref: string, lease?: string): Promise<ActResult> { return this.action(window, ref, 'scroll_to', lease) }

  /**
   * Asks an element found outside the visible part of the window to scroll into view before an act on it, and says
   * what became of it (AxReveal). An element that could not scroll itself there (it has no AXScrollToVisible, or the
   * action failed) stays where it is, where an accessibility act still reaches it and a pointer act says that it is
   * outside the window. Any other refusal (a lost lease, a stale ref, a timeout) is the act's own.
   *
   * `went` is the caller's reading of such a failure: whether the scroll may have gone all the same, which only a
   * refusal that says nothing was sent rules out. Where it says so the element is not said to have stayed (`maybe`).
   * The reading is the caller's because the router holds it, for every scroll it sends (mayHaveScrolled). Without
   * `went` a failure is read as before.
   */
  async reveal(window: number, ref: string, lease?: string, generation?: number, went?: (refusal: ScreenRefusal) => boolean): Promise<AxReveal> {
    try {
      const result = await this.helper.act({ act: 'action', window, target: { ref }, name: 'scroll_to', method: 'ax', ...(lease ? { lease } : {}), ...(generation !== undefined ? { generation } : {}) })
      // Out of view and moved: a scroll does reach it, and it is on its way. Only one that stayed where it was is away.
      return result.raw.visible === true ? 'shown' : result.raw.visible === false && result.raw.effect !== 'changed' ? 'away' : 'unsure'
    } catch (error) {
      if (error instanceof ScreenRefusal && error.detail?.helperCode === 'failed') return went?.(error) ? 'maybe' : 'stayed'
      throw error
    }
  }

  /**
   * Chooses a command by its path from the menu bar down, such as File > Export > PNG. Each name is the whole title
   * of an item of the one before it (see matchMenuItems), never looked up over the whole bar, where the same title
   * can stand in another menu. The path is resolved by reading, and only its last item is pressed: a closed menu
   * lists its items, so nothing opens on the way. A menu that lists nothing until it opens is opened to be read, and
   * cancelled again when the path fails after that.
   *
   * A path that cannot be followed is refused before any command is pressed, and the refusal says where it stopped:
   *   - no such item: `stale_ref` (detail.reason `missing`), with what the menu holds in detail.available
   *   - two items of one menu have the title: `bad_request` (`ambiguous`), with both in detail.candidates
   *   - the path ends at a menu, not a command: `bad_request` (`submenu`), its items in detail.available. It is not
   *     opened: an open menu left on screen takes the next keys and clicks
   *   - an item is disabled: `needs_foreground` (`disabled`), because macOS disables some items while their app is
   *     in the background, and the refusal names the way on, strategy foreground; `unavailable` when it already is
   *     in front
   *   - an item is disabled and a dialog of the app holds the commands back from the window: `needs_foreground`
   *     (`blocked`), in front or not, with the dialog in detail.blockedBy. The way on is in the dialog (see underDialog)
   *   - a menu was not read whole: `timeout` (`slow`) when the app took too long, to be tried again, and
   *     `bad_request` (`truncated`) when it holds more than one read lists
   *   - the Apple menu and the Services menu: `bad_request`. Their items are the Mac's (Restart, Shut Down, Log Out)
   *     and other apps', not this app's.
   *   - the press that opens a menu to be read went out and was not confirmed: the helper's code (`opening`), to be
   *     tried again. That press is not the command, and opening a menu twice does nothing more.
   * detail.found has the titles resolved before the stop, detail.pressed is false, and detail.opened and
   * detail.closed are there when a menu was opened to be read. A menu's items are listed once, in detail and not
   * in the message, and not at all for a menu that names what the owner has open (see holds): detail.withheld.
   * Every one of them names its reason and says whether the same path may be sent again as it is: only where a
   * read ran out of time or an opening press was not confirmed. The rest are not retryable, and their words name
   * what to do instead.
   *
   * With the app in front (options.front) a closed menu is not taken at its word for a disabled item. An app decides
   * which items of a menu it enables when the menu opens, so a closed one shows what was decided the last time,
   * which can be from while the app was behind. The menu that holds the item is therefore opened once and cancelled
   * again (the menus above it first, as a person opens a submenu), and the path is read again from the menu bar:
   * what is still disabled then is the app's own state. Only then does the refusal say so, with the menu that was
   * opened and detail.validated. Where the app was not seen to decide again, the refusal says why and makes no
   * claim: the item stands in the menu bar itself, its menu did not read open, an item on the way down read
   * disabled in the open menu above it, or the helper does not say that it looks for a dialog. No menu is opened
   * over a dialog of the app: a read of the menu bar names one (see underDialog) and the path ends there, so a
   * menu is opened only for a helper whose hello says that its read looks (`capabilities.ax_menubar_dialog`). The
   * command itself is pressed once the menus opened for this are shut again: when the cancel is not confirmed,
   * the path ends there (`unclosed`) and the command is not pressed. A walk in the background opens nothing for
   * this, and neither does the check of a path (checkMenuPath).
   *
   * The press of the last item is the command, and it goes out once. When it was not confirmed (mayHaveRun) the
   * refusal keeps the helper's code and says that the command may have run: detail.reason `delivery_unknown`, not
   * retryable, and no detail.pressed. It is for the caller to read the window before the path is chosen again. Any
   * other refusal of that press says itself that nothing was done, and is passed on as it came.
   */
  async menu(window: number, path: readonly string[], options: MenuOptions = {}): Promise<ActResult> {
    checkNames(path)
    const front = options.front === true
    // The menus this call pressed open, for whatever reason, as a refusal names them.
    const opened: string[] = []
    // Those it opened to have them listed: they stay open for the walk that reads them.
    const filled = new Set<string>()
    // The menus this call had open and cancelled again so that the app would decide which of their items it enables.
    // Each has `true` once it was seen open, and else what was seen in its place, in the words of the refusal.
    const asked = new Map<string, string | true>()
    // The menu bar item over what this call opens, and the menu whose opening press has not come back yet.
    let bar: string | undefined, opening: string | undefined
    // Whether that press opens a menu to have its items decided, not to have them listed.
    let checking = false
    // Set once the path's last item is pressed: the one press that is the command.
    let chosen = false
    // What the helper said of the menus it had closed itself. It says so once, so it is not asked a second time.
    let told: MenuShut | undefined
    try {
      for (;;) {
        // Filled as the path resolves: where the path stops, these are the items down to that one.
        const trail: AxNode[] = []
        let walk: { items: AxNode[]; unlisted?: true }
        try { walk = await this.menuPath(window, path, front, trail) }
        catch (stop) {
          // In front, an item that reads disabled is asked for again once its menu has been open (see above).
          const held = front ? disabledInFront(stop, trail) : undefined
          if (!held) throw stop
          const item = titles(trail), said = held.stop.message, detail = held.stop.detail
          const unseen = (why: string): MenuStop => new MenuStop('unavailable', `${said}, and ${why}`, detail, false)
          if (!held.menu) throw unseen('it stands in the menu bar itself, where no menu holds it that could be opened for the app to decide again')
          // A menu that this call opened to be read is open now, and what it lists was decided as it opened.
          const seen = asked.get(held.menu) ?? (filled.has(held.menu) ? true : undefined)
          if (seen === true) {
            throw new MenuStop('unavailable', `${said}, and was still disabled after ${held.menu} had been open, so that is the app's own state (nothing selected, nothing to undo)`, { ...detail, validated: true }, false)
          }
          if (seen !== undefined) throw unseen(`${seen}, so the app was not seen to decide it again`)
          // No menu is opened over a dialog of the app. A read of the menu bar names one, and the path then ends
          // before it gets here (underDialog): that holds for a helper whose read looks, which its hello says.
          const hello = await this.helper.hello()
          if (hello.capabilities?.ax_menubar_dialog !== true) {
            throw unseen(`${held.menu} was not opened for the app to decide it again: the running Clara Screen helper${hello.helper_version ? ` (${hello.helper_version})` : ''} does not say that its read of the menu bar looks for a dialog of the app, so update the app`)
          }
          bar = trail[0]!.label
          checking = true
          // `reached` is the lowest menu that came up, and `unopened` says why the one that holds the item did not.
          let reached: string | undefined, unopened: string | undefined, under: AxNode[] = []
          for (const [index, prior] of held.openers.entries()) {
            const menu = titles(held.openers.slice(0, index + 1))
            // Below the bar an item is looked up again by its title in the open menu, where it can be a new element.
            const now = index ? under.filter(i => i.label === prior.label) : []
            if (index && now.length !== 1) throw unseen(`${menu} was not unique or was missing in the open menu`)
            const opener = index ? now[0]! : prior
            // An item that reads disabled in the open menu above it was decided just now. It is not pressed: the path
            // is read again and stops at it.
            if (opener.disabled) { unopened = `${menu} was not opened, since "${opener.label}" read disabled in the open ${reached}`; break }
            opening = menu
            const came = await this.openMenu(window, opener, options.lease)
            opening = undefined
            if (!came.up && !came.pressed) throw unseen(`${menu} no longer reads as a menu`)
            if (came.pressed && !opened.includes(menu)) opened.push(menu)
            under = came.items
            // Nothing under a menu that is not up is pressed: with every menu shut that press would be a command.
            if (!came.up) { unopened = `${menu} did not read open after the press that opens it`; asked.set(menu, unopened); break }
            asked.set(menu, true)
            reached = menu
          }
          checking = false
          asked.set(held.menu, unopened ?? true)
          const shut = await this.closeMenu(window, bar, options.lease)
          // What the helper said of a menu it had closed is kept, since it says so once (see the catch below).
          if (shut.cause || shut.unconfirmed) told = shut
          // The helper closed the menu itself, or tried to: a stop came, the person used the Mac, the lease ended or
          // the screen locked. Nothing more is pressed, and the path ends as that cause (see the catch below).
          if (shut.cause) throw new MenuStop(CLOSED_AS[shut.cause], `"${item}" was not pressed: ${closedWhen(shut.cause, shut.kind)} while its menu was open`, { path: [...path] }, false)
          if (!shut.closed) {
            // A helper that does not close menus itself was sent the cancel as an act. Where it refused that as it
            // refuses input (a stop, the person's input, the lease, a lock), the path ends with that code. One that
            // closes menus itself said that it had, and the menu under the menu bar item did not read shut after it.
            const left = shut.refused ? `the cancel that closes it was refused (${shut.refused})`
              : shut.unconfirmed ? `the helper said it had closed it, but ${shut.unconfirmed}` : 'the cancel that closes it was not confirmed'
            throw new MenuStop(shut.refused && LEFT_UP.has(shut.refused) ? shut.refused : 'unavailable',
              `${reached ?? bar} was opened for the app to decide which of its items it enables, and ${left}, so "${item}" was not pressed`,
              { ...detail, reason: 'unclosed' }, false)
          }
          // A menu that was open to be listed went with the rest, and is opened again by the walk that needs it.
          filled.clear()
          continue
        }
        const last = walk.items.at(-1)!
        if (!walk.unlisted) {
          chosen = true
          return await this.press(window, last.ref, options.lease)
        }
        // The menu under this item lists nothing while it is closed. Open it once, then walk the path again from
        // the menu bar: what an open menu holds can be new elements.
        const menu = titles(walk.items), index = walk.items.length, base = { path: [...path], index, found: walk.items.map(i => i.label) }
        if (filled.has(menu)) {
          throw front
            ? new MenuStop('stale_ref', `no menu item "${path[index]}" in ${menu}: it lists no items, opened or closed`, { reason: 'missing', ...base, missing: path[index], available: [] }, false)
            : new MenuStop('needs_foreground', `${menu} lists no items, opened or closed; an app in the background does not always fill its menus, so choose the path with strategy foreground`, { reason: 'empty', ...base }, false)
        }
        bar = walk.items[0]!.label
        opening = menu
        await this.press(window, last.ref, options.lease)
        if (!opened.includes(menu)) opened.push(menu)
        filled.add(menu)
        opening = undefined
        await this.settle()
      }
    } catch (thrown) {
      // What the helper told of a menu it had closed is told once. One it could not close is asked for again. One it
      // said it had closed, and that did not read shut here, is not: the helper has it on no record any more, and
      // the cancel that would then go as an act could close a menu that is not this caller's.
      const again = told?.closed || told?.unconfirmed || bar === undefined ? undefined : await this.closeMenu(window, bar, options.lease)
      const shut: MenuShut | undefined = told && again ? { ...again, seen: again.seen || told.seen, cause: again.cause ?? told.cause, kind: again.kind ?? told.kind } : again ?? told
      // A press that was refused opened nothing. One that failed later can have: then its menu was on screen just now.
      // Under a menu that was already open for the check, what was on screen says nothing of the one below it. The
      // helper speaks of every menu the lease opened, so where it says that nothing of the press went out, what it
      // saw on screen was a menu from before this press.
      const unsent = thrown instanceof ScreenRefusal && thrown.sent === false
      if (opening && shut?.seen && !unsent && (!checking || opening === bar) && !opened.includes(opening)) opened.push(opening)
      if (shut?.cause && opened.length && !chosen && (thrown instanceof MenuStop || thrown instanceof ScreenRefusal)) {
        // The helper closed what this walk had opened for a cause of its own. Whatever the walk met after that (a
        // press that was refused, a menu that lists nothing any more) follows from it, so the path ends as that
        // cause: with the code the next press would have been refused with, and with no reason of the walk's own.
        // The person's input is held back by nothing, so it may have gone into the menu before the menu closed.
        const read = shut.cause === 'user_input' ? ' That input may have gone into the menu: read the window before choosing the path again.' : ''
        const helper = shut.closed ? 'closed it' : shut.unconfirmed ? `said it had closed it, but ${shut.unconfirmed}, so it may still be open` : 'could not close it, so it may still be open'
        throw new ScreenRefusal(CLOSED_AS[shut.cause],
          `"${path.join(' > ')}" was not pressed: ${closedWhen(shut.cause, shut.kind)} while ${opened.join(', ')} was open, and the helper ${helper}.${read}`,
          { retryable: false, detail: { path: [...path], pressed: false, opened: [...opened], closed: shut.closed, closedBy: shut.cause } })
      }
      const aside = opened.length ? { opened: [...opened], closed: shut?.closed === true, ...(shut?.cause ? { closedBy: shut.cause } : shut?.refused ? { closeRefused: shut.refused } : {}) } : undefined
      const after = aside ? `${opened.join(', ')} was opened to be read and ${became(shut)}` : undefined
      if (thrown instanceof MenuStop) throw thrown.refusal(after, aside)
      if ((chosen || opening) && mayHaveRun(thrown)) {
        // A press went out and was not confirmed. The path's last one is the command, and it may have run: it is not
        // to be chosen again unread, by the caller or by another route. A press that only opens a menu is not the
        // command, whatever became of it, and opening a menu twice does nothing more: the path may be chosen again.
        const closing = after ? ` ${after}.` : ''
        throw chosen
          ? new ScreenRefusal(thrown.code, `"${path.join(' > ')}" was pressed and the press was not confirmed (${thrown.message}). The command may have run: read the window before choosing it again.${closing}`,
            { retryable: false, detail: { ...thrown.detail, reason: 'delivery_unknown', path: [...path], ...aside } })
          : new ScreenRefusal(thrown.code, `${checking ? `${opening} was being opened so that the app would decide which of its items it enables` : `${opening} lists nothing while it is closed`}, and the press that opens it was not confirmed (${thrown.message}). No command was pressed.${closing}`,
            { retryable: true, detail: { ...thrown.detail, reason: 'opening', path: [...path], pressed: false, ...aside } })
      }
      if (!aside || !(thrown instanceof ScreenRefusal)) throw thrown
      throw new ScreenRefusal(thrown.code, `${thrown.message} (${after})`, { ...(thrown.retryable !== undefined ? { retryable: thrown.retryable } : {}), detail: { ...thrown.detail, ...aside } })
    }
  }

  /**
   * Refuses a path that no app in front would change: one with a nameless item, one into the Apple menu, one that
   * ends at a menu, and one that stops at an item disabled under a dialog of the app, which holds the commands
   * back wherever the app stands. It is for a caller about to bring the app forward to walk the path there, so
   * that it need not. The path is read as the walk reads it, in the background, and nothing is pressed or opened.
   * Whatever else the walk can meet (an item disabled with no dialog about, a name that is missing, a read that
   * failed) is left to the walk in front, where it can come out otherwise.
   */
  async checkMenuPath(window: number, path: readonly string[]): Promise<void> {
    checkNames(path)
    try { await this.menuPath(window, path, false) }
    catch (thrown) { if (thrown instanceof MenuStop && ['apple_menu', 'submenu', 'blocked'].includes(String(thrown.detail.reason))) throw thrown.refusal() }
  }

  /**
   * Follows a menu path by reading, one level a read. Ends at the path's last item, a command, or sooner with
   * `unlisted` at an item whose menu lists nothing. Throws where the path stops: a name that is missing or the title
   * of two items, a disabled item (with the dialog of the app that holds the commands back, when the read of the
   * bar named one), a last name that is a menu, the Apple or the Services menu, or a level that was not read whole.
   */
  private async menuPath(window: number, path: readonly string[], front: boolean, items: AxNode[] = []): Promise<{ items: AxNode[]; unlisted?: true }> {
    let level = await this.menuLevel(window)
    const dialog = level.dialog
    // The Apple menu is the item titled so and the item the helper kept shut in this read of the bar: the first of
    // the bar, whatever it is titled. The path does not read under it, so it is known before the first name is looked
    // up. A helper from before the place was asked names no item, and the title is then all there is.
    const keptShut = level.apple
    const isApple = (node: AxNode): boolean => isAppleMenu(node) || (keptShut !== undefined && node.ref === keptShut)
    const appleMenus = level.items.filter(isApple)
    // The application menu stands right after the Apple menu. The one menu in it that fills only when it opens is
    // Services, in any language: other apps' commands, which a path neither opens nor walks.
    const application = level.items[0] && isApple(level.items[0]) ? level.items[1] : undefined
    const services = (base: Record<string, unknown>): MenuStop => new MenuStop('bad_request',
      `"${titles(items)}" is the Services menu: it holds other apps' commands and fills only when it opens, so a menu path does not go into it; press one of its items by ref if you mean to`, { reason: 'services', ...base }, false)
    for (const [index, name] of path.entries()) {
      const where = items.length ? titles(items) : 'the menu bar'
      const base = { path: [...path], index, found: items.map(i => i.label) }
      const named = index === 0 ? matchMenuItems(appleMenus, name)[0] : undefined
      if (index === 0 && appleMenus.length && (named || withoutEllipsis(menuTitle(name)) === 'apple')) {
        // Refused by where it stands, the refusal says which item was taken for it: an app whose bar starts with a
        // menu of its own has that menu refused, and its caller is told why.
        const said = named && !isAppleMenu(named)
          ? `the first item of the menu bar ("${named.label}") is the Apple menu, whatever it is titled: it is the Mac's (Restart, Shut Down, Log Out), and a menu path does not go into it`
          : 'the Apple menu is the Mac\'s, not this app\'s (Restart, Shut Down, Log Out), and a menu path does not go into it'
        throw new MenuStop('bad_request', said, { reason: 'apple_menu', ...base }, false)
      }
      if (level.slow) {
        throw new MenuStop('timeout', `${where} was not read in time, so "${name}" was not looked up; the app is slow to answer, so try again`, { reason: 'slow', ...base }, true)
      }
      if (level.truncated) {
        throw new MenuStop('bad_request', `${where} has more items than one read lists, so "${name}" cannot be told from a namesake; find it with a menu bar read and a query, and press it by ref`, { reason: 'truncated', ...base }, false)
      }
      const pool = index === 0 ? level.items.filter(i => !isApple(i)) : level.items
      const matches = matchMenuItems(pool, name)
      if (!matches.length) {
        const held = await this.holds(window, items, pool), under = items.at(-1)?.ref
        // The ref of the item the menu is under goes along when the menu has to be read to see all of it.
        throw new MenuStop('stale_ref', `no menu item "${name}" in ${where}; ${said(held, under)}`,
          { reason: 'missing', ...base, missing: name, ...held, ...(under && ('withheld' in held || held.more) ? { ref: under } : {}) }, false)
      }
      if (matches.length > 1) {
        const candidates = matches.map(m => ({ ref: m.ref, label: m.label, position: pool.indexOf(m) + 1, ...(m.disabled ? { disabled: true } : {}) }))
        throw new MenuStop('bad_request', `${matches.length} items of ${where} are titled "${name}" (items ${candidates.map(c => c.position).join(', ')}); press the one you mean by its ref, from detail.candidates`,
          { reason: 'ambiguous', ...base, candidates }, false)
      }
      const item = matches[0]!
      items.push(item)
      const inApplication = index === 1 && application !== undefined && items[0]!.ref === application.ref
      if (inApplication && menuTitle(item.label) === 'services') throw services(base)
      if (item.disabled) {
        if (dialog) throw underDialog(window, dialog, titles(items), { ...base, item: item.label })
        throw front
          ? new MenuStop('unavailable', `menu item "${titles(items)}" is disabled with the app in front`, { reason: 'disabled', ...base, item: item.label, front: true }, false)
          : new MenuStop('needs_foreground', `menu item "${titles(items)}" is disabled; an app in the background disables some of its menu items, so choose the path with strategy foreground`, { reason: 'disabled', ...base, item: item.label }, false)
      }
      level = await this.menuLevel(window, item)
      const last = index === path.length - 1
      if (last && !level.menu && !level.items.length) {
        // Nothing under it was read. That makes it a command, unless the read stopped short of saying.
        if (level.slow) throw new MenuStop('timeout', `"${titles(items)}" was not read in time; the app is slow to answer, so try again`, { reason: 'slow', ...base }, true)
        break
      }
      if (last) {
        // A menu is not a command. Pressing it would leave it open on screen, where it takes the next keys and clicks.
        const held = await this.holds(window, items, level.items)
        throw new MenuStop('bad_request', `"${titles(items)}" is a menu, not a command, and a menu path ends at the item to choose; ${said(held, item.ref)}`,
          { reason: 'submenu', path: [...path], index, found: items.map(i => i.label), ...held, ref: item.ref }, false)
      }
      // A first read can be what makes an app fill a menu, so one that lists nothing is read once more.
      if (!level.items.length && level.menu) { await this.settle(); level = await this.menuLevel(window, item) }
      if (!level.items.length && level.menu) {
        if (inApplication) throw services(base)
        return { items, unlisted: true }
      }
      if (!level.items.length) {
        throw new MenuStop('stale_ref', `no menu item "${path[index + 1]}" in ${titles(items)}: "${item.label}" has no submenu`,
          { reason: 'missing', path: [...path], index: index + 1, found: items.map(i => i.label), missing: path[index + 1], available: [] }, false)
      }
    }
    return { items }
  }

  /**
   * The menu bar's own items, or with `parent` the items of the menu under it. Read fresh: menus follow their app's
   * state. `slow` says the helper's time for one read ran out, so what is here is only what it got to.
   */
  private async menuLevel(window: number, parent?: AxNode): Promise<{ items: AxNode[]; menu?: AxNode; truncated: boolean; slow: boolean; dialog?: BlockedBy; apple?: string }> {
    const reply = await this.helper.axTree({ window, menubar: true, ...(parent ? { ref: parent.ref, maxDepth: 2 } : { maxDepth: 1 }), fresh: true, maxBytes: MENU_BYTES })
    const nodes = parseAxText(reply.text)
    const read = { truncated: reply.truncated, slow: reply.raw.timed_out === true }
    // The read of the bar itself names the dialog of the app that holds its commands back (see underDialog), and
    // the item the helper kept shut as the Apple menu (see menuPath).
    if (parent) return { ...menuChildren(nodes), ...read }
    return { items: nodes.filter(n => n.depth === 0), ...read, ...(reply.blockedBy ? { dialog: reply.blockedBy } : {}), ...(reply.appleMenu ? { apple: reply.appleMenu } : {}) }
  }

  /**
   * What a refusal may say a menu holds: its titles, cut short (see listed), or nothing at all. A menu that names
   * what the owner has open or has been to (windows, recent files, pages) is not listed: a caller that asked for a
   * command did not ask for those, and can read the menu itself when it may. Such a menu is known by a title on the
   * way down to it (OWNERS_LIST), or by naming one of its app's windows. `above` are the items from the menu bar
   * down to the menu, and `items` what it holds.
   */
  private async holds(window: number, above: readonly AxNode[], items: readonly AxNode[]): Promise<MenuHeld> {
    if (above.some(i => OWNERS_LIST.test(menuTitle(i.label))) || (above.length > 0 && await this.namesWindows(window, items))) return { withheld: true }
    return listed(items)
  }

  /** Whether a menu holds an item with the title of one of its app's windows: a list of windows, in any language. */
  private async namesWindows(window: number, items: readonly AxNode[]): Promise<boolean> {
    if (!items.length) return false
    let windows: string[] = []
    try {
      const all = await this.helper.windows()
      const target = all.find(w => w.window === window)
      windows = all.filter(w => target?.pid !== undefined ? w.pid === target.pid : w.window === window).map(w => menuTitle(w.title ?? '')).filter(Boolean)
    } catch { /* then the titles on the way down are all there is to go by */ }
    return items.some(i => { const title = menuTitle(i.label); return windows.some(w => sameDocument(title, w) || sameDocument(w, title)) })
  }

  /** Whether a menu is on screen: an open one has a size, and a closed one has none. Undefined when the read does not say. */
  private async menuOpen(window: number, ref: string): Promise<boolean | undefined> {
    const frame = (await this.helper.axTree({ window, menubar: true, ref, maxDepth: 1, fresh: true })).raw.element?.frame
    return frame ? !(frame.width === 0 && frame.height === 0) : undefined
  }

  /**
   * Opens the menu under `opener`, an item of the menu bar or of a menu that is open, with one press: an app decides
   * which items of a menu it enables as the menu opens. Answers whether the menu reads open, what it lists, and
   * whether it was pressed. A menu that is open already is left as it is: a press would close it. After the press the
   * menu is read until it is up, three times at most, since one that comes up after the last look would be left
   * open. A press that went out and was not confirmed (mayHaveRun) counts when its menu reads open, since a press
   * can be held until the menu it opened closes again. Any other refusal of the press is thrown as it came, and so
   * is an unconfirmed press whose menu does not read open.
   */
  private async openMenu(window: number, opener: AxNode, lease?: string): Promise<{ up: boolean; items: AxNode[]; pressed: boolean }> {
    const read = async () => {
      const level = await this.menuLevel(window, opener)
      // Opening the parent can replace a submenu with a command of the same name.
      // Only press a confirmed menu, and only use a complete listing for the next lookup.
      return { up: level.menu !== undefined && await this.menuOpen(window, level.menu.ref) === true,
        menu: level.menu, items: level.slow || level.truncated ? [] : level.items }
    }
    let now = await read()
    if (now.up || !now.menu) return { ...now, pressed: false }
    let unconfirmed: unknown
    try { await this.press(window, opener.ref, lease) }
    catch (thrown) {
      if (!mayHaveRun(thrown)) throw thrown
      unconfirmed = thrown
    }
    for (let looks = 0; looks < 3 && !now.up; looks++) { await this.settle(); now = await read() }
    if (!now.up && unconfirmed) throw unconfirmed
    return { ...now, pressed: true }
  }

  /**
   * Closes what this walk opened. The helper is asked to close the menus that acts under this lease opened
   * (`menu_release`), which it does whatever it would refuse of an act: after a stop, after the person's own input,
   * once the lease has ended and under a lock. That is no act, so no policy is asked for it either: it only lets go.
   * Where the helper had closed the menu itself by then, it says why (`cause`).
   *
   * The helper speaks of the menus on its record, and `closed` is said here of the menu under the menu bar item.
   * So once the helper says that it closed what the lease had opened, that menu is read, and it counts as closed
   * only where it reads shut (unshut). One that still reads open, or that was not read, is told as not closed
   * with what was read in its place (`unconfirmed`), and gets no cancel from here: sent as an act, a cancel on it
   * could close a menu that is not this caller's, and every menu that was has had the same cancel from the helper.
   *
   * A helper that does not say `menu_release`, or has no menu of this lease on its record, gets the cancel as an
   * act: cancel on the menu under the menu bar item takes its submenus with it. A menu that does not say whether it
   * is open gets the cancel as well, and counts as neither. An act can be refused, and then the menu is still up:
   * `refused` is the code it was refused with.
   *
   * `seen` says the menu was on screen, and `closed` that it reads closed now.
   */
  private async closeMenu(window: number, bar: string, lease?: string): Promise<MenuShut> {
    if (lease !== undefined) {
      let released: MenuReleased | undefined
      try { released = await this.helper.menuRelease(lease) } catch { /* then the cancel goes as an act, as for a helper that has no such request */ }
      if (released?.known) {
        const said: MenuShut = { seen: released.seen, closed: released.closed, ...(released.cause ? { cause: released.cause } : {}), ...(released.kind ? { kind: released.kind } : {}) }
        const unconfirmed = said.closed ? await this.unshut(window, bar) : undefined
        return unconfirmed === undefined ? said : { ...said, closed: false, unconfirmed }
      }
    }
    let seen = false
    try {
      const item = (await this.menuLevel(window)).items.find(i => i.label === bar)
      const menu = item && (await this.menuLevel(window, item)).menu
      if (!menu) return { seen, closed: false }
      const open = await this.menuOpen(window, menu.ref)
      if (open === false) return { seen, closed: true }
      seen = open === true
      try { await this.action(window, menu.ref, 'cancel', lease) }
      catch (thrown) {
        // A cancel that was refused went nowhere. One that was not confirmed may have gone, and counts as not closed.
        const code = thrown instanceof ScreenRefusal ? thrown.code : undefined
        return { seen, closed: false, ...(code !== undefined && !mayHaveRun(thrown) ? { refused: code } : {}) }
      }
      await this.settle()
      return { seen, closed: await this.menuOpen(window, menu.ref) === false }
    } catch {
      return { seen, closed: false }
    }
  }

  /**
   * Reads the menu under the menu bar item `bar` after the helper has said that it closed what a lease had opened
   * there. Undefined where the menu reads shut. Else what was read in its place, as the words of a refusal say it:
   * a menu that is still open, or one that was not read (the item is gone from the bar, its menu does not say
   * whether it is open, or the read was refused, as every read is while the screen is locked). The helper's word
   * alone is taken for neither: it closes the menus on its record, and what a cancel on one of them takes along,
   * or leaves up above it, is the app's to decide.
   */
  private async unshut(window: number, bar: string): Promise<string | undefined> {
    const unread = (code?: ScreenErrorCode): string => `the menu under ${bar} could not be read to confirm that${code ? ` (${code})` : ''}`
    try {
      const item = (await this.menuLevel(window)).items.find(i => i.label === bar)
      const menu = item && (await this.menuLevel(window, item)).menu
      const open = menu && await this.menuOpen(window, menu.ref)
      if (open === false) return undefined
      return open ? `the menu under ${bar} still reads open` : unread()
    } catch (thrown) {
      return unread(thrown instanceof ScreenRefusal ? thrown.code : undefined)
    }
  }

  private settle(): Promise<void> { return this.menuSettleMs > 0 ? new Promise(resolve => setTimeout(resolve, this.menuSettleMs)) : Promise.resolve() }
}
