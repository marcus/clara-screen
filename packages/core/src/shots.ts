/**
 * Every screenshot gets a shot id, and points come back in that image's pixels. Core maps them to the window's own
 * points from the scale and frame it recorded, so the agent never does arithmetic. A window shot stays valid when
 * the window moves; one taken before a resize, or before the user touched the window, is refused as stale.
 * A caller who sends a bare point after a look whose pixels are not window points is told so once for that window
 * (`hinted`).
 * A scroll sent through this tool marks the pictures of its window (`scrolled`): their content has moved. The mark
 * is in the shots file, and a process that holds a picture reads the file again when it changed, so a scroll sent by
 * one process holds in every other. A DevTools method that a caller sends to the window's page by its name marks
 * them the same way, and the mark says that it is of one (`byMethod`): such a method may have done anything to what
 * the page shows.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ScreenRefusal } from './types.ts'
import type { Frame, Point, ShotPoint, ShotRegion, Size } from './types.ts'

export type ShotKind = 'window' | 'display' | 'desktop' | 'region'

export interface Shot {
  id: string
  /** Caller id the shot was taken for. */
  caller: string
  kind: ShotKind
  window?: number
  display?: number
  generation?: number
  /** What the image covers, in global points. */
  frame: Frame
  /** A window shot that covers only the window's on-screen part keeps the whole window's frame here. */
  windowFrame?: Frame
  /**
   * The image is a page's own viewport, taken over DevTools, so its pixels are the page's and not a window's. That
   * is the same thing only where the page is the whole window: a virtual window.
   */
  page?: true
  /** Image pixels per point. */
  scale: number
  /** The image, in pixels. */
  size: Size
  at: number
  path?: string
  /**
   * The caller has been told that a bare point may be a pixel of its picture of this window. Said once for a caller
   * and window: the next picture of the window inherits it, also in a later process.
   */
  hinted?: true
  /** The id of a caller whose scroll, sent through this tool, moved the window's content after this picture was taken. */
  scrolled?: string
  /**
   * The mark is not of a scroll: that caller sent a DevTools method to the window's page by its name after this
   * picture was taken. What such a method did is not known: it may have moved or changed anything the page shows.
   */
  byMethod?: true
  /**
   * Taken after an act, for the record (`afterShot`), and not because the caller asked to look. Its id is a target
   * like any other. It is never the picture a bare point is taken to have been read off (`newest`): the caller was
   * not shown it, and its scale is not the scale of the look the caller did read.
   */
  after?: true
  /** 16-hex SHA-256 prefix of the captured image bytes, for change-gated observation and OCR caching. */
  frameHash?: string
}

/** Fast 64-bit hex fingerprint of captured frame bytes for change-gated decisions and OCR caching. */
export function hashFrameBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
}

export const SHOT_KEEP_MS = 30 * 60_000
export const SHOT_MAX = 500

export interface ShotsOptions {
  keepMs?: number
  max?: number
  /**
   * A JSON file the shots are also kept in, so a shot taken by one process (one `clara-screen look`) resolves in the
   * next (`clara-screen act --target shot:<id>:x,y`). Unset: memory only.
   */
  path?: string
  now?(): number
}

const isFrame = (v: unknown): v is Frame => !!v && typeof v === 'object' && (['x', 'y', 'width', 'height'] as const).every(k => Number.isFinite((v as Record<string, unknown>)[k]))

/** What the file holds for one shot: enough to map its pixels to window points and to tell that it went stale. */
function stored(shot: Shot): Record<string, unknown> {
  return {
    id: shot.id, caller: shot.caller, kind: shot.kind, window: shot.window, display: shot.display, frame: shot.frame, windowFrame: shot.windowFrame,
    width: shot.size.width, height: shot.size.height, scale: shot.scale, generation: shot.generation, at: shot.at, page: shot.page, hinted: shot.hinted, scrolled: shot.scrolled, byMethod: shot.byMethod,
    after: shot.after,
  }
}
function revived(raw: unknown): Shot | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !isFrame(r.frame) || ![r.width, r.height, r.scale, r.at].every(n => typeof n === 'number' && Number.isFinite(n)) || (r.scale as number) <= 0) return undefined
  const kind = (['window', 'display', 'desktop', 'region'] as const).find(k => k === r.kind)
  if (!kind) return undefined
  return {
    id: r.id, caller: typeof r.caller === 'string' ? r.caller : '', kind, frame: r.frame, scale: r.scale as number, size: { width: r.width as number, height: r.height as number }, at: r.at as number,
    ...(typeof r.window === 'number' ? { window: r.window } : {}), ...(typeof r.display === 'number' ? { display: r.display } : {}),
    ...(typeof r.generation === 'number' ? { generation: r.generation } : {}), ...(isFrame(r.windowFrame) ? { windowFrame: r.windowFrame } : {}),
    ...(r.page === true ? { page: true as const } : {}),
    ...(r.hinted === true ? { hinted: true } : {}), ...(typeof r.scrolled === 'string' ? { scrolled: r.scrolled, ...(r.byMethod === true ? { byMethod: true as const } : {}) } : {}),
    ...(r.after === true ? { after: true as const } : {}),
  }
}

/** What is known about a picture only grows: a mark another process made on it is taken over, and none is dropped. */
function takeMarks(mine: Shot, theirs: Shot): void {
  if (mine.scrolled === undefined && theirs.scrolled !== undefined) { mine.scrolled = theirs.scrolled; if (theirs.byMethod) mine.byMethod = true }
  if (theirs.hinted) mine.hinted = true
}

/**
 * Keeps the newest `max` of the pictures, which are held oldest first. One taken after an act for the record goes
 * before a look does (`after`): a host may have one taken after every act, and that must not cost a caller the look
 * it still aims by.
 */
function trim(shots: Map<string, Shot>, max: number): void {
  for (const [id, shot] of shots) {
    if (shots.size <= max) return
    if (shot.after) shots.delete(id)
  }
  while (shots.size > max) shots.delete(shots.keys().next().value!)
}

/** A file as it is now: its inode, time and size. Empty when there is none, nothing when that cannot be told. */
function stamp(path: string): string | undefined {
  try {
    const s = statSync(path, { throwIfNoEntry: false })
    return s ? `${s.ino}:${s.mtimeMs}:${s.size}` : ''
  } catch { return undefined }
}

/** A write that finds the file changed under it starts over, this many tries in all. */
const WRITE_TRIES = 3

export class Shots {
  private shots = new Map<string, Shot>()
  private keepMs: number
  private max: number
  private path?: string
  private clock: () => number
  /** The file as this process last read or wrote it. Every write is a new file under the same name, so one stat tells a change. */
  private seen?: string
  constructor(options: ShotsOptions = {}) {
    this.keepMs = options.keepMs ?? SHOT_KEEP_MS
    this.max = options.max ?? SHOT_MAX
    if (options.path) this.path = options.path
    this.clock = options.now ?? Date.now
  }

  get size(): number { return this.shots.size }
  /** Where shots are kept between processes, if anywhere. */
  get file(): string | undefined { return this.path }

  /** How long a picture can be used: one rule, by its id, as the newest of its window, and from the file. */
  private live(shot: Shot, now = this.clock()): boolean { return now - shot.at <= this.keepMs }

  add(shot: Shot): Shot {
    // Each new picture sweeps the ones that expired, so a process that lives long does not collect them.
    this.prune(this.clock())
    // What a caller was told about its pictures of a window goes on to its next picture of it. A picture taken after
    // an act is not one of them (`after`): no point is read off it, so it has nothing to carry and is not looked up.
    if (!shot.after && shot.kind === 'window' && shot.window !== undefined && this.newest(shot.caller, shot.window)?.hinted) shot.hinted = true
    this.shots.delete(shot.id)
    this.shots.set(shot.id, shot)
    trim(this.shots, this.max)
    this.save(shot)
    return shot
  }

  get(id: unknown): Shot {
    // Another process may have marked a picture this one holds.
    const fresh = this.refresh()
    let shot = typeof id === 'string' ? this.shots.get(id) : undefined
    if (shot && !this.live(shot)) { this.shots.delete(shot.id); shot = undefined }
    // Not taken by this process: another one may have, and left it in the file.
    if (!shot && typeof id === 'string' && this.path) {
      shot = (fresh ?? this.load()).get(id)
      if (shot) this.shots.set(shot.id, shot)
    }
    if (!shot) {
      const where = this.path ? '' : '; this session keeps shots in memory only, so one taken by another process is not known here'
      throw new ScreenRefusal('no_shot', `no shot ${String(id)}; points come from a look taken in the last ${Math.round(this.keepMs / 60_000)} minutes${where}`)
    }
    return shot
  }

  /**
   * The newest picture `caller` took of `window` that has not expired: one this process took, else one in the file.
   * A picture taken after an act for the record is not among them (`Shot.after`): this is the picture the caller
   * last looked at.
   */
  newest(caller: string, window: number): Shot | undefined {
    const now = this.clock()
    const pick = (shots: Iterable<Shot>): Shot | undefined => {
      let found: Shot | undefined
      for (const s of shots) if (s.kind === 'window' && s.window === window && s.caller === caller && !s.after && this.live(s, now) && (!found || s.at >= found.at)) found = s
      return found
    }
    const fresh = this.refresh()
    let shot = pick(this.shots.values())
    if (!shot && this.path) {
      shot = pick((fresh ?? this.load()).values())
      if (shot) this.shots.set(shot.id, shot)
    }
    return shot
  }

  /** The caller was given the hint about its pictures of this window. Kept in the file too, so the next process does not repeat it. */
  noteHint(shot: Shot): void {
    shot.hinted = true
    this.save(shot)
  }

  /**
   * `by` scrolled `window` through this tool: every picture of it taken until now shows content that has moved. The
   * mark is on the pictures, in the file too, so it holds in every process that reads the file, a later one and one
   * that is running, and needs no clock. A picture of a display or a region is not marked: it does not say which
   * windows it shows. Returns the ids of the pictures this scroll marked, which are those that showed the window as it
   * was until now.
   *
   * `byMethod`: what `by` sent was a DevTools method to the window's page by its name, which is not known to be a
   * scroll and may have done anything to what the page shows. The pictures are marked as after a scroll, and the mark
   * says which of the two it is of.
   */
  noteScroll(window: number, by: string, byMethod = false): string[] {
    const marked = new Set<string>()
    const mark = (shots: Iterable<Shot>): boolean => {
      let any = false
      for (const s of shots) if (s.kind === 'window' && s.window === window && s.scrolled === undefined) { s.scrolled = by; if (byMethod) s.byMethod = true; marked.add(s.id); any = true }
      return any
    }
    // A picture another process's scroll marked first keeps that mark.
    this.refresh()
    mark(this.shots.values())
    // A run of scroll steps finds nothing new to mark after the first: the file is read each time and written once.
    this.write(all => mark(all.values()))
    return [...marked]
  }

  prune(now: number): void { for (const [id, s] of this.shots) if (!this.live(s, now)) this.shots.delete(id) }

  /**
   * Takes in what another process wrote since this one last read the file: the marks on the pictures held here. One
   * stat, and no read when nothing changed. Returns the file's shots when it did read them.
   */
  private refresh(): Map<string, Shot> | undefined {
    if (!this.path) return undefined
    const now = stamp(this.path)
    return now !== undefined && now === this.seen ? undefined : this.load()
  }

  /**
   * The file's shots that have not expired, oldest first. A missing or damaged file is no shots. Every read brings the
   * marks of the pictures held here up to what the file says.
   */
  private load(): Map<string, Shot> {
    const found = new Map<string, Shot>()
    if (!this.path) return found
    // Taken before the read: a change that lands between the two is read at the next stat.
    const now = stamp(this.path)
    let text: string
    try { text = readFileSync(this.path, 'utf8') } catch { if (now === '') this.seen = now; return found }
    this.seen = now
    let list: unknown
    try { list = (JSON.parse(text) as { shots?: unknown }).shots } catch { return found }
    const time = this.clock()
    for (const raw of Array.isArray(list) ? list : []) {
      const shot = revived(raw)
      if (shot && this.live(shot, time)) found.set(shot.id, shot)
    }
    for (const [id, theirs] of found) {
      const mine = this.shots.get(id)
      if (mine) takeMarks(mine, theirs)
    }
    return found
  }

  /** Adds one shot to the file, or puts its newer state there, with the marks the file already has on it. */
  private save(shot: Shot): void {
    this.write(all => {
      const theirs = all.get(shot.id)
      if (theirs) takeMarks(shot, theirs)
      all.delete(shot.id); all.set(shot.id, shot)
      return true
    })
  }

  /**
   * Changes the file: read, drop what expired, apply the change, write whole to a temp file and rename, so a reader
   * never sees half a file. A change that says it changed nothing writes nothing. When another process changed the
   * file between the read and the rename, the write starts over from what that process wrote, so neither change is
   * lost. There is no lock: two renames in the same instant can still lose one of the two changes, never the file.
   * A file that cannot be written costs only the other processes what was changed, so it never fails a look.
   */
  private write(change: (all: Map<string, Shot>) => boolean): void {
    if (!this.path) return
    try {
      for (let tries = 1; ; tries++) {
        const all = this.load()
        const read = this.seen
        if (!change(all)) return
        trim(all, this.max)
        const kept = [...all.values()]
        mkdirSync(dirname(this.path), { recursive: true })
        const temp = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
        writeFileSync(temp, JSON.stringify({ version: 1, shots: kept.map(stored) }), { mode: 0o600 })
        if (tries < WRITE_TRIES && stamp(this.path) !== read) { rmSync(temp, { force: true }); continue }
        // The rename keeps the temp file's inode, time and size: what this process wrote is what it has seen.
        const mine = stamp(temp)
        renameSync(temp, this.path)
        this.seen = mine
        return
      }
    } catch { /* memory still has it */ }
  }
}

/**
 * A point in a shot's pixels as a point in the window's own top-left coordinates. `window` is the window as it is
 * now; `touched` is when the user last used it, which makes earlier shots of it stale.
 */
export function windowPoint(shot: Shot, p: ShotPoint, window: { window: number; frame: Frame }, touched = 0, generation?: number): Point {
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.y < 0 || p.x > shot.size.width || p.y > shot.size.height) {
    throw new ScreenRefusal('bad_point', `point ${p.x},${p.y} is outside shot ${shot.id} (${shot.size.width}x${shot.size.height})`)
  }
  // A picture of another window is that, whatever the user did in this one.
  if (shot.kind === 'window' && shot.window !== window.window) throw new ScreenRefusal('bad_point', `shot ${shot.id} is of window ${shot.window}, not ${window.window}`)
  if (touched > shot.at) throw new ScreenRefusal('stale_shot', `the user used window ${window.window} after shot ${shot.id}; look again`, { retryable: true, detail: { window: window.window } })
  if (shot.kind === 'window') {
    // Page pixels are not the pixels of a real window: the page starts below its toolbar. Never read one as the other.
    if (shot.page && window.window >= 0) throw new ScreenRefusal('bad_point', `shot ${shot.id} is of the page in window ${window.window}, not of the window itself; look at the window again`)
    // A shot of only part of the window starts that far into it.
    const wf = shot.windowFrame ?? shot.frame
    if ((generation !== undefined && shot.generation !== undefined && generation !== shot.generation) || Math.abs(wf.width - window.frame.width) > 0.5 || Math.abs(wf.height - window.frame.height) > 0.5) {
      throw new ScreenRefusal('stale_shot', `window ${window.window} changed after shot ${shot.id}; look again`, { retryable: true, detail: { window: window.window } })
    }
    return { x: round(shot.frame.x - wf.x + p.x / shot.scale), y: round(shot.frame.y - wf.y + p.y / shot.scale) }
  }
  const local = { x: round(shot.frame.x + p.x / shot.scale - window.frame.x), y: round(shot.frame.y + p.y / shot.scale - window.frame.y) }
  if (local.x < 0 || local.y < 0 || local.x > window.frame.width || local.y > window.frame.height) {
    throw new ScreenRefusal('bad_point', `that point in shot ${shot.id} is not inside window ${window.window}`)
  }
  return local
}

/**
 * A rectangle in a shot's pixels as a rectangle in the window's own top-left coordinates, for a crop of what an
 * earlier look showed. Both corners pass the checks `windowPoint` makes. An edge past the image is cut at the image,
 * as the helper cuts a crop at the window's edge; a rectangle with nothing in the image is refused.
 */
export function windowRegion(shot: Shot, r: ShotRegion, window: { window: number; frame: Frame }, touched = 0, generation?: number): Frame {
  const left = Math.max(0, r.x), top = Math.max(0, r.y), right = Math.min(shot.size.width, r.x + r.width), bottom = Math.min(shot.size.height, r.y + r.height)
  if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || !(right > left) || !(bottom > top)) {
    throw new ScreenRefusal('bad_point', `rectangle ${r.x},${r.y} ${r.width}x${r.height} has nothing inside shot ${shot.id} (${shot.size.width}x${shot.size.height})`)
  }
  const from = windowPoint(shot, { shot: shot.id, x: left, y: top }, window, touched, generation)
  const to = windowPoint(shot, { shot: shot.id, x: right, y: bottom }, window, touched, generation)
  return { x: from.x, y: from.y, width: round(to.x - from.x), height: round(to.y - from.y) }
}

/**
 * The way back: a rectangle in the window's own points as whole pixels of the shot, so that `{shot, x, y}` inside
 * it lands on the same place. Each edge is rounded on its own, and nothing comes back thinner than a pixel.
 */
export function shotRegion(shot: Shot, r: Frame, window: { frame: Frame }): Frame {
  const wf = shot.windowFrame ?? shot.frame
  const origin = shot.kind === 'window' ? { x: shot.frame.x - wf.x, y: shot.frame.y - wf.y } : { x: shot.frame.x - window.frame.x, y: shot.frame.y - window.frame.y }
  const edge = (at: number, start: number): number => Math.round((at - start) * shot.scale)
  const x = edge(r.x, origin.x), y = edge(r.y, origin.y)
  return { x, y, width: Math.max(1, edge(r.x + r.width, origin.x) - x), height: Math.max(1, edge(r.y + r.height, origin.y) - y) }
}

/** A rectangle in a shot's pixels as a global-point frame, for watching a region. */
export function globalRegion(shot: Shot, r: Frame): Frame {
  return { x: round(shot.frame.x + r.x / shot.scale), y: round(shot.frame.y + r.y / shot.scale), width: round(r.width / shot.scale), height: round(r.height / shot.scale) }
}

const round = (n: number): number => Math.round(n * 100) / 100
