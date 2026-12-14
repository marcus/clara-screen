/**
 * Every screenshot gets a shot id, and points come back in that image's pixels. Core maps them to the window's own
 * points from the scale and frame it recorded, so the agent never does arithmetic. A window shot stays valid when
 * the window moves; one taken before a resize, or before the user touched the window, is refused as stale.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
  /** Image pixels per point. */
  scale: number
  /** The image, in pixels. */
  size: Size
  at: number
  path?: string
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
    width: shot.size.width, height: shot.size.height, scale: shot.scale, generation: shot.generation, at: shot.at,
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

  add(shot: Shot): Shot {
    this.shots.delete(shot.id)
    this.shots.set(shot.id, shot)
    while (this.shots.size > this.max) this.shots.delete(this.shots.keys().next().value!)
    this.save(shot)
    return shot
  }

  get(id: unknown): Shot {
    let shot = typeof id === 'string' ? this.shots.get(id) : undefined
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

  prune(now: number): void { for (const [id, s] of this.shots) if (now - s.at > this.keepMs) this.shots.delete(id) }

  /** The file's shots that have not expired, oldest first. A missing or damaged file is no shots. */
  private load(): Map<string, Shot> {
    const found = new Map<string, Shot>()
    if (!this.path) return found
    let list: unknown
    try { list = (JSON.parse(readFileSync(this.path, 'utf8')) as { shots?: unknown }).shots } catch { return found }
    const now = this.clock()
    for (const raw of Array.isArray(list) ? list : []) {
      const shot = revived(raw)
      if (shot && now - shot.at <= this.keepMs) found.set(shot.id, shot)
    }
    return found
  }

  /**
   * Adds one shot to the file: read, drop what expired, write whole to a temp file and rename, so a reader never
   * sees half a file. Two processes writing at once can lose one of the two shots, never the file. A file that
   * cannot be written costs only the next process its shot, so it never fails a look.
   */
  private save(shot: Shot): void {
    if (!this.path) return
    try {
      const all = this.load()
      all.delete(shot.id)
      all.set(shot.id, shot)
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
  if (touched > shot.at) throw new ScreenRefusal('stale_shot', `the user used window ${window.window} after shot ${shot.id}; look again`, { retryable: true, detail: { window: window.window } })
  if (shot.kind === 'window') {
    if (shot.window !== window.window) throw new ScreenRefusal('bad_point', `shot ${shot.id} is of window ${shot.window}, not ${window.window}`)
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
