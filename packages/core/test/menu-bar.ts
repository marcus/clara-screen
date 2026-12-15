import type { HelperReply } from '../src/capabilities/index.ts'
import { ScreenRefusal } from '../src/types.ts'

const LINE = /^(\s*)(\S+) (\S+) "([^"]*)"(.*)$/
const CLOSED = { x: 0, y: 0, width: 0, height: 0 }

const menuRows = (bar: string) => bar.split('\n').flatMap(line => {
  const m = LINE.exec(line)
  return m ? [{ depth: m[1]!.length / 2, ref: m[2]!, role: m[3]!, label: m[4]!, rest: m[5]!, text: line.trimStart() }] : []
})

/**
 * A menu bar that is not there, read the way the helper reads one. `bar` is the whole bar as the helper prints it,
 * two spaces a level. A read gets what the helper gives for its fields: the bar's own items for `max_depth` 1, with
 * the Apple menu left shut; under a `ref` that element first and what is below it down to `max_depth`; a note where
 * the read stops above more; and the element behind the ref, with the size a menu has while it is open (`open` holds
 * the refs of the open ones) and none while it is closed.
 *
 * The helper keeps the Apple menu shut and names the item in `apple_menu`: the one titled "Apple", and the one that
 * stands first in the app's menu bar, whatever it is titled. Most bars in these tests are written without their
 * Apple menu and start at a menu of the app's own, so the first row is not taken for it here. A test of a bar whose
 * Apple menu has another title says which row that is: `first`, its ref.
 */
export function readMenuBar(bar: string, fields: Record<string, any>, open: ReadonlySet<string> = new Set(), first?: string): HelperReply {
  const rows = menuRows(bar)
  const at = fields.ref === undefined ? -1 : rows.findIndex(r => r.ref === fields.ref)
  if (fields.ref !== undefined && at < 0) throw new ScreenRefusal('stale_ref', `${fields.ref} is not in window ${fields.window}'s current tree`)
  const root = rows[at]
  // A read of the bar starts one level above its items, as the helper's does: the bar itself is never listed.
  const top = root ? root.depth : -1
  const limit = Number(fields.max_depth ?? 40)
  const out: string[] = []
  let refs = 0
  let apple: string | undefined
  for (let i = Math.max(at, 0); i < rows.length; i++) {
    const row = rows[i]!
    if (root && i > at && row.depth <= root.depth) break
    const level = row.depth - top
    if (level > limit) continue
    const indent = '  '.repeat(root ? level : level - 1)
    out.push(indent + row.text)
    refs += 1
    const end = rows.findIndex((r, j) => j > i && r.depth <= row.depth)
    const below = rows.slice(i + 1, end < 0 ? rows.length : end)
    const children = below.filter(r => r.depth === row.depth + 1).length
    if (!root && row.role === 'AXMenuBarItem' && (row.label === 'Apple' || row.ref === first)) {
      out.push(`${indent}  … Apple menu not expanded; read it with ref ${row.ref}`)
      apple ??= row.ref
      i += below.length
    } else if (level === limit && children) {
      out.push(`${indent}  … ${children} children at depth limit; read with ref ${row.ref}`)
    }
  }
  const element = root && {
    ref: root.ref, role: root.role, label: root.label, enabled: !/(^|\s)disabled(\s|$)/.test(root.rest),
    frame: root.role !== 'AXMenu' ? { x: 0, y: 0, width: 60, height: 24 } : open.has(root.ref) ? { x: 0, y: 24, width: 220, height: 180 } : CLOSED,
  }
  return { text: out.join('\n'), refs, truncated: false, window: fields.window, ...(element ? { element } : {}), ...(apple ? { apple_menu: apple } : {}) }
}

/**
 * What the helper's `describe` says of a menu item in `bar`: its role, its title, and as `menuPath` the titles from
 * the menu bar down to it. The helper reads those off the items above the element, not from any path of names.
 */
export function describeMenuItem(bar: string, ref: string): { role: string; label: string; menuPath: string[] } {
  const rows = menuRows(bar)
  let at = rows.findIndex(r => r.ref === ref)
  if (at < 0) throw new ScreenRefusal('stale_ref', `${ref} is not in the current tree`)
  const { role, label } = rows[at]!
  const menuPath = [label]
  for (let depth = rows[at]!.depth - 1; depth >= 0; depth--) {
    while (rows[at]!.depth !== depth) at--
    if (rows[at]!.role !== 'AXMenu') menuPath.unshift(rows[at]!.label)
  }
  return { role, label, menuPath }
}
