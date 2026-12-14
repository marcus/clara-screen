/**
 * Every screenshot gets a shot id, and points come back in that image's pixels. Core maps them to the window's own
 * points from the scale and frame it recorded, so the agent never does arithmetic. A window shot stays valid when
 * the window moves; one taken before a resize, or before the user touched the window, is refused as stale.
 * A caller who sends a bare point after a look whose pixels are not window points is told so once for that window
 * (`hinted`).
 * A scroll sent through this tool marks the pictures of its window (`scrolled`): their content has moved.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ScreenRefusal } from './types.ts'
import type { Frame, Point, ShotPoint, Size } from './types.ts'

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
    width: shot.size.width, height: shot.size.height, scale: shot.scale, generation: shot.generation, at: shot.at, page: shot.page, hinted: shot.hinted, scrolled: shot.scrolled,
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
    ...(r.hinted === true ? { hinted: true } : {}), ...(typeof r.scrolled === 'string' ? { scrolled: r.scrolled } : {}),
  }
}

export class Shots {
  private shots = new Map<string, Shot>()
  private keepMs: number
  private max: number
  private path?: string
  private clock: () => number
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
    // What a caller was told about its pictures of a window goes on to its next picture of it.
    if (shot.kind === 'window' && shot.window !== undefined && this.newest(shot.caller, shot.window)?.hinted) shot.hinted = true
    this.shots.delete(shot.id)
    this.shots.set(shot.id, shot)
    while (this.shots.size > this.max) this.shots.delete(this.shots.keys().next().value!)
    this.save(shot)
    return shot
  }

  get(id: unknown): Shot {
    let shot = typeof id === 'string' ? this.shots.get(id) : undefined
    if (shot && !this.live(shot)) { this.shots.delete(shot.id); shot = undefined }
    // Not taken by this process: another one may have, and left it in the file.
    if (!shot && typeof id === 'string' && this.path) {
      shot = this.load().get(id)
      if (shot) this.shots.set(shot.id, shot)
    }
    if (!shot) {
      const where = this.path ? '' : '; this session keeps shots in memory only, so one taken by another process is not known here'
      throw new ScreenRefusal('no_shot', `no shot ${String(id)}; points come from a look taken in the last ${Math.round(this.keepMs / 60_000)} minutes${where}`)
    }
    return shot
  }

  /** The newest picture `caller` took of `window` that has not expired: one this process took, else one in the file. */
  newest(caller: string, window: number): Shot | undefined {
    const now = this.clock()
    const pick = (shots: Iterable<Shot>): Shot | undefined => {
      let found: Shot | undefined
      for (const s of shots) if (s.kind === 'window' && s.window === window && s.caller === caller && this.live(s, now) && (!found || s.at >= found.at)) found = s
      return found
    }
    let shot = pick(this.shots.values())
    if (!shot && this.path) {
      shot = pick(this.load().values())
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
   * mark is on the pictures, in the file too, so it holds in a later process and needs no clock. A picture of a
   * display or a region is not marked: it does not say which windows it shows.
   */
  noteScroll(window: number, by: string): void {
    const mark = (shots: Iterable<Shot>): boolean => {
      let marked = false
      for (const s of shots) if (s.kind === 'window' && s.window === window && s.scrolled === undefined) { s.scrolled = by; marked = true }
      return marked
    }
    mark(this.shots.values())
    // A run of scroll steps finds nothing new to mark after the first: the file is read each time and written once.
    this.write(all => mark(all.values()))
  }

  prune(now: number): void { for (const [id, s] of this.shots) if (!this.live(s, now)) this.shots.delete(id) }

  /** The file's shots that have not expired, oldest first. A missing or damaged file is no shots. */
  private load(): Map<string, Shot> {
    const found = new Map<string, Shot>()
    if (!this.path) return found
    let list: unknown
    try { list = (JSON.parse(readFileSync(this.path, 'utf8')) as { shots?: unknown }).shots } catch { return found }
    const now = this.clock()
    for (const raw of Array.isArray(list) ? list : []) {
      const shot = revived(raw)
      if (shot && this.live(shot, now)) found.set(shot.id, shot)
    }
    return found
  }

  /** Adds one shot to the file, or puts its newer state there. */
  private save(shot: Shot): void {
    this.write(all => { all.delete(shot.id); all.set(shot.id, shot); return true })
  }

  /**
   * Changes the file: read, drop what expired, apply the change, write whole to a temp file and rename, so a reader
   * never sees half a file. A change that says it changed nothing writes nothing. Two processes writing at once can
   * lose one of the two changes, never the file. A file that cannot be written costs only the next process what was
   * changed, so it never fails a look.
   */
  private write(change: (all: Map<string, Shot>) => boolean): void {
    if (!this.path) return
    try {
      const all = this.load()
      if (!change(all)) return
      const kept = [...all.values()].slice(-this.max)
      mkdirSync(dirname(this.path), { recursive: true })
      const temp = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
      writeFileSync(temp, JSON.stringify({ version: 1, shots: kept.map(stored) }), { mode: 0o600 })
      renameSync(temp, this.path)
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

/** A rectangle in a shot's pixels as a global-point frame, for watching a region. */
export function globalRegion(shot: Shot, r: Frame): Frame {
  return { x: round(shot.frame.x + r.x / shot.scale), y: round(shot.frame.y + r.y / shot.scale), width: round(r.width / shot.scale), height: round(r.height / shot.scale) }
}

const round = (n: number): number => Math.round(n * 100) / 100
