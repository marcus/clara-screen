/**
 * What differs between two outlines of one window: the text a read of its accessibility tree answers, or the text
 * of a page attached over DevTools. It is one comparison for whatever needs it: the `changed` block of an act says
 * what differs from the outline its caller was last given, and a read that answers only what is new since an
 * earlier one would say the same of its two reads.
 *
 * A window's lines are compared by their refs. A ref stays with its element for as long as the element lives and
 * is never given to another in the same window, so a ref the earlier read did not list is an element that was not
 * listed, and one the later read does not list is an element that is no longer listed. A page's lines have no
 * refs: they are compared by what they say, apart from where the element is.
 *
 * Nothing here reads a window, and nothing here knows who asks: the session reads, under the caller's policy, and
 * hands the two texts over.
 */
import { parseAxText } from '../capabilities/ax-backend.ts'
import { PLACE_AND_SIZE } from '../capabilities/cdp-backend.ts'
import type { Changed, ChangedLines, OpenedWindow } from './types.ts'

/** One read of a window's outline, as the comparison takes it. */
export interface OutlineRead {
  text: string
  /** The outline of a page attached over DevTools: its lines have no refs and are compared by what they say. */
  page?: boolean
  /** The window's generation at the read, where the helper says it. The refs of one generation are not those of another. */
  generation?: number
  /**
   * The read does not list all it could have listed: it was cut at its byte limit or at its deadline, or the page
   * of a browser's window is missing from it. A line it does not list is then not known to be gone.
   */
  cut?: boolean
}

/** How the later of two outlines differs from the earlier. Every line is trimmed of its indent. */
export interface OutlineDiff {
  /** Lines the later read lists and the earlier does not, as the read writes them and in its order. Beside `replaced`: the later read from its top. */
  appeared: string[]
  /**
   * Lines the earlier read listed and the later does not: `<ref> <role> "<label>"`, or for a page what the line
   * says before its place. Absent where the later read cannot say it (`OutlineRead.cut`), and beside `replaced`.
   * An empty list is the statement that nothing went.
   */
  gone?: string[]
  /**
   * Lines both reads list whose words differ, as they are now. A line that only moved, went out of view or came
   * into it, or gained or lost the keyboard is not one: `focus` says where the keyboard is. Absent for a page,
   * where a line that says something else is one that went and one that appeared, and beside `replaced`.
   */
  updated?: string[]
  /** The line the later read marks as having the keyboard: `<ref> <role> "<label>"`. A page's outline marks none. */
  focus?: string
  /**
   * The two reads are not of one view: there is no earlier read, one is of a page and the other is not, the
   * window's refs are of another generation, or more than half of the earlier lines are gone. The lists would be
   * the two outlines, so only the later one is given, from its top, as `appeared`.
   */
  replaced?: true
}

interface Line {
  /** What tells the line's element from every other: its ref, or for a page what the line says before its place. */
  key: string
  /** The line as the read wrote it, without its indent. */
  said: string
  /** What the line says, apart from where its element is and whether it has the keyboard. */
  words: string
  /** The short form a line that went is named by, and the keyboard's place. */
  head: string
  focused: boolean
}

const QUOTED = /("[^"]*")/
/** Where an element is, as the helper writes it after the element's actions and state: `@12,340 80×24`. */
const BOUNDS = /(^|\s)@-?\d+,-?\d+ \d+×\d+(?=\s|$)/g
/** The words a line gains and loses as its element moves or takes the keyboard, with nothing else about it changed. */
const PASSING = /(^|\s)(?:focused|offscreen)(?=\s|$)/g
const FOCUSED = /(^|\s)focused(\s|$)/

/**
 * A window's lines, one for each ref. A label and a value are the app's own words and can look like anything a
 * line says of itself, so only what stands outside the quoted parts is read as bounds or as a mark. A surface that
 * is open over the window is listed at the head of the text and again where it is in the tree: its first line is
 * the one compared.
 */
function windowLines(text: string): Line[] {
  const lines: Line[] = [], seen = new Set<string>()
  for (const node of parseAxText(text)) {
    if (seen.has(node.ref)) continue
    seen.add(node.ref)
    const head = `${node.ref} ${node.role} "${node.label}"`
    const parts = node.rest.split(QUOTED)
    const bare = (part: string): string => part.replace(BOUNDS, '$1').replace(PASSING, '$1').replace(/\s+/g, ' ')
    lines.push({
      key: node.ref, head, said: node.rest ? `${head} ${node.rest}` : head,
      words: `${node.role} "${node.label}" ${parts.map((part, i) => i % 2 ? part : bare(part)).join('').trim()}`,
      focused: parts.some((part, i) => i % 2 === 0 && FOCUSED.test(part)),
    })
  }
  return lines
}

/**
 * A page's lines: every line of the text but the closing ones that count what was left out, which begin with an
 * ellipsis. Two elements that say the same are two lines with one key, and are counted.
 */
function pageLines(text: string): Line[] {
  return text.split('\n').map(line => line.trim()).filter(line => line !== '' && !line.startsWith('…')).map(said => {
    const words = said.replace(PLACE_AND_SIZE, '')
    return { key: words, said, words, head: words, focused: false }
  })
}

const counted = (lines: Line[]): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const line of lines) counts.set(line.key, (counts.get(line.key) ?? 0) + 1)
  return counts
}
/** The lines of `lines` that `others` does not account for, one of `others` standing for one of `lines`. */
const beyond = (lines: Line[], others: Line[]): Line[] => {
  const left = counted(others)
  return lines.filter(line => {
    const n = left.get(line.key) ?? 0
    if (n > 0) left.set(line.key, n - 1)
    return n === 0
  })
}

/** How `after` differs from `before`, the earlier read of the same window, or from nothing when there is none. */
export function diffOutlines(before: OutlineRead | undefined, after: OutlineRead): OutlineDiff {
  const page = after.page === true
  const now = page ? pageLines(after.text) : windowLines(after.text)
  const keyboard = now.findLast(line => line.focused)
  const focus = keyboard ? { focus: keyboard.head } : {}
  const anew = (): OutlineDiff => ({ appeared: now.map(line => line.said), ...focus, replaced: true })
  if (!before || (before.page === true) !== page) return anew()
  if (before.generation !== undefined && after.generation !== undefined && before.generation !== after.generation) return anew()
  const was = page ? pageLines(before.text) : windowLines(before.text)
  const appeared = beyond(now, was)
  const gone = after.cut ? undefined : beyond(was, now)
  if (gone && gone.length * 2 > was.length) return anew()
  const earlier = new Map(was.map(line => [line.key, line.words]))
  const updated = page ? undefined : now.filter(line => { const words = earlier.get(line.key); return words !== undefined && words !== line.words })
  return {
    appeared: appeared.map(line => line.said),
    ...(gone ? { gone: gone.map(line => line.head) } : {}),
    ...(updated ? { updated: updated.map(line => line.said) } : {}),
    ...focus,
  }
}

/** The first lines of an outline, as a read writes them and without their indent: what a window that just opened shows. */
export function topLines(read: OutlineRead, count: number): string[] {
  return (read.page ? pageLines(read.text) : windowLines(read.text)).slice(0, count).map(line => line.said)
}

const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

/** A text held to `bytes` bytes, ending in an ellipsis where it was cut, and never cut inside a character. */
function held(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text
  let out = ''
  for (const ch of text) {
    if (Buffer.byteLength(out + ch) + 3 > bytes) break
    out += ch
  }
  return `${out}…`
}

/**
 * The block held to `maxBytes` bytes as JSON. What fits is kept in this order: the windows that opened, by number
 * and title, then the keyboard's place, then the lines that appeared, the lines that were updated, the lines that
 * went, and last the first lines of the windows that opened. Each list keeps its order and ends at the first line
 * that does not fit. A block that lost anything says `more`. One that says why there is no comparison keeps its
 * code and as much of its sentence as fits.
 */
export function fitChanged(block: Changed, maxBytes: number): Changed {
  if (size(block) <= maxBytes) return block
  if ('error' in block) {
    const { code } = block.error
    // What a sentence takes as JSON is more than its bytes where it holds a quotation mark or a line break.
    let message = block.error.message
    for (let room = maxBytes - size({ error: { code, message: '' } }); size({ error: { code, message } }) > maxBytes && message !== ''; room -= 8) {
      message = room > 3 ? held(block.error.message, room) : ''
    }
    return { error: { code, message } }
  }
  const { appeared, gone, updated, windows, focus, sinceMs, lookedMs, timedOut, replaced } = block
  const kept: { appeared?: string[]; gone?: string[]; updated?: string[]; windows?: OpenedWindow[]; focus?: string } = {
    ...(appeared ? { appeared: [] } : {}), ...(gone ? { gone: [] } : {}), ...(updated ? { updated: [] } : {}),
  }
  const whole = (): ChangedLines => ({
    ...(kept.appeared ? { appeared: kept.appeared } : {}), ...(kept.gone ? { gone: kept.gone } : {}), ...(kept.updated ? { updated: kept.updated } : {}),
    ...(kept.windows?.length ? { windows: kept.windows } : {}), ...(kept.focus !== undefined ? { focus: kept.focus } : {}),
    ...(sinceMs !== undefined ? { sinceMs } : {}), lookedMs, more: true, ...(timedOut ? { timedOut } : {}), ...(replaced ? { replaced } : {}),
  })
  const fits = (): boolean => size(whole()) <= maxBytes
  /** As many of `from` as fit, in order, put into `into`. */
  const fill = <T>(from: readonly T[] | undefined, into: T[]): void => {
    for (const item of from ?? []) {
      into.push(item)
      if (!fits()) { into.pop(); return }
    }
  }
  fill(windows?.map((opened): OpenedWindow => 'reason' in opened ? opened : { window: opened.window, title: opened.title }), kept.windows = [])
  if (focus !== undefined) { kept.focus = focus; if (!fits()) delete kept.focus }
  fill(appeared, kept.appeared ?? [])
  fill(updated, kept.updated ?? [])
  fill(gone, kept.gone ?? [])
  for (const [i, listed] of kept.windows.entries()) {
    const opened = windows![i]!
    if ('reason' in listed || 'reason' in opened || !opened.lines?.length) continue
    listed.lines = []
    fill(opened.lines, listed.lines)
    if (!listed.lines.length) delete listed.lines
  }
  return whole()
}
