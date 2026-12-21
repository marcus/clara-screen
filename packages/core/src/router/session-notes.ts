/**
 * Notes: a subtitle, and marks that point at things in a window, drawn over the screen for the person. They send no
 * input, take no lease and no focus, and no capture of this tool shows them. The helper draws them (ScreenNotes) and
 * keeps them in place. This module is the whole of it on this side: nothing else in the session reads or needs it.
 */
import { ScreenRefusal } from '../types.ts'
import type { Caller, Frame, ShotRegion, WindowInfo } from '../types.ts'
import { SessionOpen } from './session-open.ts'
import { isObject } from './session-support.ts'
import type { NamedActTarget, PointInput } from './session-types.ts'
import type { TargetScope } from './types.ts'

export const NOTE_KINDS = ['box', 'circle', 'arrow'] as const
export const MAX_NOTE_TEXT = 200, MAX_NOTE_LABEL = 80, MAX_NOTE_MARKS = 12, MAX_NOTE_SECONDS = 600

export interface NoteMark {
  kind: typeof NOTE_KINDS[number]
  /** An act's target, or a rectangle as a look's crop is given. One of the two. */
  target?: PointInput | NamedActTarget | { name?: string; text?: string; role?: string; in?: 'web'; within?: TargetScope }
  region?: Frame | ShotRegion
  text?: string
  step?: number
}
export interface NoteRequest {
  /** The subtitle. It replaces the caller's last one; an empty text takes that down. */
  say?: string
  /** The marks. They replace the caller's last ones; an empty list takes those down. */
  marks?: NoteMark[]
  window?: number
  /** How long what this call puts up stays. Left out: as long as a subtitle takes to read, and a minute for marks. */
  seconds?: number
  /** Takes down everything of the caller's. */
  clear?: boolean
}
export interface NoteResult {
  /** False when the person has notes turned off: nothing was drawn. */
  shown: boolean
  reason?: string
  /** For each mark, whether the person can see it now. One that is covered or scrolled away shows once it is in view. */
  marks?: { shown: boolean; reason?: string }[]
}

export abstract class SessionNotes extends SessionOpen {
  async note(caller: Caller, request: NoteRequest): Promise<NoteResult> {
    const { say, marks, window, seconds, clear } = request
    if (window !== undefined && window < 0) throw new ScreenRefusal('bad_request', 'notes are drawn over native windows: give the number of the browser window that shows the page')
    if (marks?.length && window === undefined) throw new ScreenRefusal('bad_request', 'marks need the window they are in')
    await this.refuseStoppedOnceAsked(caller)
    const helper = this.requireHelper()
    if ((await helper.hello()).capabilities?.notes !== true) {
      throw new ScreenRefusal('unavailable', 'this Clara Screen helper is from before notes: update the app', { retryable: false, detail: { reason: 'helper_outdated' } })
    }
    const info = window === undefined ? undefined : await this.windowInfo(window)
    await this.authorize(caller, 'observe.metadata', info)
    const placed: Record<string, unknown>[] = []
    for (const { target, region, ...mark } of marks ?? []) {
      placed.push({ ...mark, ...(region ? { region: this.cropRegion(region, info!).rect } : { target: await this.noteTarget(caller, info!, target) }) })
    }
    const reply = await helper.request('note', {
      agent: { id: caller.id, name: caller.name, colour: caller.colour ?? '' },
      ...(clear ? { clear: true } : { ...(say !== undefined ? { say } : {}), ...(marks ? { marks: placed } : {}) }),
      ...(window !== undefined ? { window } : {}), ...(seconds !== undefined ? { seconds } : {}),
    })
    // What was said is not kept: the trail has that a note went up and over which app.
    this.record('screen.note', caller, { actionClass: 'observe.metadata', ...(info?.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { ...(window !== undefined ? { window } : {}), say: Boolean(say), marks: placed.length, shown: reply.shown === true } })
    return {
      shown: reply.shown === true, ...(typeof reply.reason === 'string' ? { reason: reply.reason } : {}),
      ...(Array.isArray(reply.marks) && placed.length ? { marks: reply.marks as NonNullable<NoteResult['marks']> } : {}),
    }
  }

  /** A mark's target as the helper takes one. A name is looked up as an act looks it up, and nothing is scrolled for it. */
  private async noteTarget(caller: Caller, info: WindowInfo, target: NoteMark['target']): Promise<Record<string, unknown>> {
    if (!isObject(target) || 'ref' in target || 'point' in target || 'shot' in target) return { ...this.target(target as PointInput, info, caller) }
    const { exactName, name, text, role, in: web, within } = target as Record<string, string | undefined> & { within?: TargetScope }
    const ax = this.registry.ax
    if (!ax) throw new ScreenRefusal('unavailable', 'no ax backend is registered')
    await this.authorize(caller, 'observe.ax', info)
    const scope = { offscreen: true, ...(web === 'web' ? { in: 'web' as const } : {}), ...(within !== undefined ? { within } : {}) }
    const words = name ?? text
    const hit = exactName !== undefined ? await ax.named(info.window, exactName, role, scope)
      : await ax.only(info.window, { ...(role ? { role } : {}), ...(words ? { name: words } : {}) }, { fresh: true, unsure: true, ...scope })
    if (hit && 'ref' in hit) return { ref: hit.ref }
    throw new ScreenRefusal('stale_ref', hit?.message ?? `No element matches ${JSON.stringify(words ?? role)}. Read the window for what is there.`,
      { retryable: hit?.retryable ?? false, detail: { window: info.window, ...(hit?.detail ?? { reason: 'target_not_found', matches: 0 }) } })
  }
}
