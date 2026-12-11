/**
 * Accessibility through the helper: read a window's tree, find elements, and act on them without touching the
 * pointer (AXPress, AXSetValue, named actions, the menu bar). Everything here runs in the background.
 */
import { ScreenRefusal } from '../types.ts'
import type { AxTreeOptions, AxTreeReply, HelperClient } from './helper-port.ts'
import type { ActResult, BackendHealth, CapabilityBackend, SurfaceTarget } from './types.ts'

export interface AxNode { ref: string; role: string; label: string; depth: number; value?: string; rest: string; /** The tree marks it `disabled`: it takes no press. */ disabled?: boolean }
export interface AxQuery { ref?: string; role?: string; name?: string; text?: string }

const LINE = /^(\s*)(\S+) (\S+) "((?:[^"\\]|\\.)*)"(.*)$/
const VALUE = / value="((?:[^"\\]|\\.)*)"/
const DISABLED = /(^|\s)disabled(\s|$)/

/** `AXButton`, `button` and `Button` are the same role. */
export const normaliseRole = (role: string): string => role.replace(/^AX/, '').toLowerCase()
const fold = (s: string): string => s.trim().replace(/\s+/g, ' ').replace(/…$|\.\.\.$/, '').toLowerCase()

/** The helper's tree text as nodes: `<indent><ref> <role> "<label>" ...`. Lines that are notes are skipped. */
export function parseAxText(text: string): AxNode[] {
  const nodes: AxNode[] = []
  for (const line of text.split('\n')) {
    const m = LINE.exec(line)
    if (!m) continue
    const value = VALUE.exec(m[5]!)
    // The flag is a bare word after the quoted parts, so a value that says "disabled" is not one.
    const disabled = DISABLED.test(m[5]!.replace(/"(?:[^"\\]|\\.)*"/g, '""'))
    nodes.push({ ref: m[2]!, role: m[3]!, label: m[4]!, depth: Math.floor(m[1]!.length / 2), rest: m[5]!.trim(), ...(value ? { value: value[1]! } : {}), ...(disabled ? { disabled: true } : {}) })
  }
  return nodes
}

/** Exact label first, then a label that contains the words. A role, when given, must match. */
export function matchAxNodes(nodes: readonly AxNode[], query: AxQuery): AxNode[] {
  const want = fold(query.name ?? query.text ?? '')
  const role = query.role ? normaliseRole(query.role) : undefined
  const pool = nodes.filter(n => !role || normaliseRole(n.role) === role)
  if (!want) return role ? pool : []
  const exact = pool.filter(n => fold(n.label) === want || (n.value !== undefined && fold(n.value) === want))
  return exact.length ? exact : pool.filter(n => fold(n.label).includes(want) || (n.value !== undefined && fold(n.value).includes(want)))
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
      if (hello.locked) return { ...base, available: false, reason: 'locked' }
      if (hello.grants && !hello.grants.ax) return { ...base, available: false, reason: 'no_grant', detail: { grant: 'accessibility' } }
      return { ...base, available: true, detail: { helperVersion: hello.helper_version } }
    } catch (error) {
      return { ...base, available: false, reason: error instanceof ScreenRefusal ? error.message : String(error) }
    }
  }

  tree(options: AxTreeOptions): Promise<AxTreeReply> { return this.helper.axTree(options) }

  /** Elements matching a query, best match first. Empty when nothing matches. */
  async findAll(window: number, query: AxQuery, options: { menubar?: boolean; fresh?: boolean } = {}): Promise<AxNode[]> {
    if (query.ref) return [{ ref: query.ref, role: query.role ?? '', label: query.name ?? '', depth: 0, rest: '' }]
    const words = query.name ?? query.text
    if (!words && !query.role) return []
    const reply = await this.helper.axTree({
      window, ...(words ? { query: words } : {}), ...(query.role ? { role: query.role } : {}),
      ...(options.menubar ? { menubar: true } : {}), ...(options.fresh ? { fresh: true } : {}), maxBytes: 16 * 1024,
    })
    return matchAxNodes(parseAxText(reply.text), query)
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
