/**
 * Every screenshot gets a shot id, and points come back in that image's pixels. Core maps them to the window's own
 * points from the scale and frame it recorded, so the agent never does arithmetic. A window shot stays valid when
 * the window moves; one taken before a resize, or before the user touched the window, is refused as stale.
 */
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
  /** Image pixels per point. */
  scale: number
  /** The image, in pixels. */
  size: Size
  at: number
  path?: string
}

export const SHOT_KEEP_MS = 30 * 60_000
export const SHOT_MAX = 500

export class Shots {
  private shots = new Map<string, Shot>()
  private keepMs: number
  private max: number
  constructor(options: { keepMs?: number; max?: number } = {}) {
    this.keepMs = options.keepMs ?? SHOT_KEEP_MS
    this.max = options.max ?? SHOT_MAX
  }

  get size(): number { return this.shots.size }

  add(shot: Shot): Shot {
    this.shots.delete(shot.id)
    this.shots.set(shot.id, shot)
    while (this.shots.size > this.max) this.shots.delete(this.shots.keys().next().value!)
    return shot
  }

  get(id: unknown): Shot {
    const shot = typeof id === 'string' ? this.shots.get(id) : undefined
    if (!shot) throw new ScreenRefusal('no_shot', `no shot ${String(id)}; points come from a look taken in the last ${Math.round(this.keepMs / 60_000)} minutes`)
    return shot
  }

  prune(now: number): void { for (const [id, s] of this.shots) if (now - s.at > this.keepMs) this.shots.delete(id) }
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

/** A rectangle in a shot's pixels as a global-point frame, for watching a region. */
export function globalRegion(shot: Shot, r: Frame): Frame {
  return { x: round(shot.frame.x + r.x / shot.scale), y: round(shot.frame.y + r.y / shot.scale), width: round(r.width / shot.scale), height: round(r.height / shot.scale) }
}

const round = (n: number): number => Math.round(n * 100) / 100
