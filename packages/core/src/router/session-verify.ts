/** Verification: what changed after an act, windows an act opened, and the `expect` checks (heading, ax, window, url, dialog). */
import { normaliseRole, parseAxText } from '../capabilities/ax-backend.ts'
import type { AxTreeReply } from '../capabilities/helper-port.ts'
import { listedAs } from '../leases.ts'
import type { ActionClass } from '../policy/index.ts'
import { ScreenRefusal } from '../types.ts'
import type { Caller, WindowInfo } from '../types.ts'
import { diffOutlines, fitChanged, topLines } from './outline-diff.ts'
import type { Changed, ChangedLines, OpenedWindow } from './types.ts'
import { SessionDecision } from './session-decision.ts'
import { CHANGED_BYTES, CHANGED_BYTES_MAX, CHANGED_BYTES_MIN, CHANGED_MS, CHANGED_MS_MAX, CHANGED_MS_MIN, CHANGED_REPLY_MS, OPENED_BYTES, OPENED_LINES, OPENED_WINDOWS, OPEN_SETTLE_MS, isObject, openedSince, poll, shownTitle, sleep, titleHas, waitBudget } from './session-support.ts'
import type { AxLook, Expectation, OwnerSnapshot, Staying, Verdict, Verification, VerificationVisual } from './session-types.ts'

const sameOwner = (a: WindowInfo, b: WindowInfo) => a.pid === b.pid && a.bundle === b.bundle && !!a.systemChrome === !!b.systemChrome && a.panelFor === b.panelFor
export function validateExpectation(value: unknown): asserts value is Expectation {
  const invalid = (message: string): never => { throw new ScreenRefusal('bad_request', 'expect ' + message) }
  if (!isObject(value) || Object.keys(value).some(k => !['ax', 'window', 'heading', 'visual', 'waitMs'].includes(k))
      || (value.ax === undefined && value.window === undefined && value.heading === undefined && value.visual === undefined)) {
    return invalid('needs ax, window, heading or visual and optional waitMs')
  }
  waitBudget(value.waitMs)
  if (value.heading !== undefined && (typeof value.heading !== 'string' || !value.heading.trim())) {
    invalid('heading must be a nonempty string')
  }
  for (const [section, keys] of [['ax', ['exactName', 'nameContains', 'role', 'value', 'valueChanged', 'selected', 'focused', 'exists']],
    ['window', ['opened', 'closed', 'titleContains', 'titleChanged', 'urlContains', 'dialog']]] as const) {
    const obj = value[section]
    if (obj === undefined) continue
    if (!isObject(obj) || !Object.keys(obj).length) return invalid(section + ' must be a nonempty object')
    for (const [key, field] of Object.entries(obj)) {
      if (!(keys as readonly string[]).includes(key)) invalid('does not support ' + section + '.' + key)
      if (['exactName', 'nameContains', 'role', 'titleContains', 'urlContains'].includes(key)) {
        if (typeof field !== 'string' || !field.trim()) invalid(key + ' must be a nonempty string')
      } else if (key === 'dialog') {
        if (typeof field !== 'boolean' && (typeof field !== 'string' || !field.trim())) invalid('dialog must be a boolean or nonempty string')
      } else if (key === 'value') {
        if (typeof field !== 'string' && typeof field !== 'boolean' && !Number.isFinite(field)) invalid('value must be text, a number or a boolean')
      } else if (typeof field !== 'boolean') invalid(key + ' must be a boolean')
    }
    if (section === 'ax' && obj.exactName !== undefined && obj.nameContains !== undefined) {
      invalid('ax takes exactName or nameContains, not both')
    }
    if (obj.exists === false && Object.keys(obj).some(k => !['exactName', 'nameContains', 'role', 'exists'].includes(k))) invalid('cannot test the state of an absent element')
  }
  if (value.visual !== undefined) {
    const vis = value.visual
    if (!isObject(vis)) return invalid('visual must be an object')
    for (const key of Object.keys(vis)) {
      if (!['condition', 'threshold', 'includeAx', 'model', 'localOnly'].includes(key)) invalid('does not support visual.' + key)
    }
    if (typeof vis.condition !== 'string' || !vis.condition.trim()) invalid('visual.condition must be a nonempty string')
    if (vis.threshold !== undefined && (typeof vis.threshold !== 'number' || !Number.isFinite(vis.threshold) || vis.threshold <= 0 || vis.threshold > 1)) {
      invalid('visual.threshold must be a number in (0, 1]')
    }
    if (vis.includeAx !== undefined && typeof vis.includeAx !== 'boolean') invalid('visual.includeAx must be a boolean')
    if (vis.model !== undefined && (typeof vis.model !== 'string' || !vis.model.trim())) invalid('visual.model must be a nonempty string')
    if (vis.localOnly !== undefined && typeof vis.localOnly !== 'boolean') invalid('visual.localOnly must be a boolean')
  }
}

function compare<T>(actual: T | undefined, wanted: T): Verdict {
  return actual === undefined ? 'inconclusive' : actual === wanted ? 'verified' : 'failed'
}
export function changed<T>(before: T | undefined, after: T | undefined): boolean | undefined {
  return before === undefined || after === undefined ? undefined : before !== after
}

/**
 * The windows that stay. What is listed first after something opens may be on its way out (a splash screen, a menu
 * that is closing, the frame a sheet animates in) or still growing, so the first look is not the answer. Once
 * anything is listed, the list is read again every `settleMs` until each window in it was there, at the same size,
 * the look before. Windows that went in between are left out. A list that empties goes back to waiting for one.
 *
 * `waitMs` limits the wait for a window and starting another look: the look that settles the list may end after
 * it. A `settleMs` of 0 answers with the first list that has a window.
 *
 * `settleLimitMs` is for a list that never holds still (a window that keeps changing size, windows that keep
 * coming). It limits the looks that settle the list, added up: when another one would pass it, what is listed is
 * the answer and `steady` is false. The first of those looks is always made, and the time with nothing listed is
 * not counted, being the wait for a window.
 */
export async function windowsThatStay(read: () => Promise<WindowInfo[]>, waitMs: number, settleMs: number, restMs: number, settleLimitMs = Infinity): Promise<Staying> {
  const start = performance.now()
  const left = (): number => waitMs - (performance.now() - start)
  const seen = new Map<number, number>()
  const look = async (): Promise<WindowInfo[]> => {
    const listed = await read()
    const at = performance.now() - start
    for (const w of listed) if (!seen.has(w.window)) seen.set(w.window, at)
    return listed
  }
  let windows = await look()
  let first: number[] | undefined
  let steady = true
  let settling = 0
  for (;;) {
    while (!windows.length && left() > 0) {
      await sleep(Math.min(restMs, Math.max(1, left())))
      windows = await look()
    }
    if (!windows.length || settleMs <= 0) break
    first ??= windows.map(w => w.window)
    if (settling > 0 && settling + settleMs > settleLimitMs) { steady = false; break }
    const before = windows, from = performance.now()
    await sleep(settleMs)
    windows = await look()
    settling += performance.now() - from
    steady = windows.every(w => before.some(b => b.window === w.window && b.frame.width === w.frame.width && b.frame.height === w.frame.height))
    if (windows.length && (steady || left() <= 0)) break
  }
  return {
    windows, steady, ...(first ? { first } : {}), gone: [...seen.keys()].filter(id => !windows.some(w => w.window === id)),
    waitedMs: Math.round(performance.now() - start),
    ...(windows.length ? { shownMs: Math.min(...windows.map(w => seen.get(w.window) ?? 0)) } : {}),
  }
}

/**
 * Windows as a refusal lists them for a caller to choose from: the number, the title and the size, and the layer
 * of one that is not an ordinary window (a pop-up menu is at 101, a sheet at 0), which is what tells two with no
 * title apart.
 */
const candidatesOf = (windows: WindowInfo[]): { window: number; title: string; width: number; height: number; layer?: number }[] =>
  windows.map(w => ({ window: w.window, title: w.title ?? '', width: w.frame.width, height: w.frame.height, ...(w.layer ? { layer: w.layer } : {}) }))
const namedWindows = (windows: WindowInfo[]): string => candidatesOf(windows).map(w =>
  `${w.window} ${w.title ? JSON.stringify(w.title.length > 40 ? w.title.slice(0, 40) + '…' : w.title) : '(no title)'} ${w.width}×${w.height}${w.layer ? ` layer ${w.layer}` : ''}`).join(', ')

const TIMED_OUT = Symbol('timed out')
/** `work`, or `TIMED_OUT` once `ms` have passed. Work that is left behind is not waited for, and what it throws then is not thrown. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T | typeof TIMED_OUT> {
  work.catch(() => {})
  if (!(ms > 0)) return TIMED_OUT
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(resolve, ms, TIMED_OUT) })])
  } finally { clearTimeout(timer) }
}

export abstract class SessionVerify extends SessionDecision {
  /**
   * For an act, an intent or a batch that is to say what changed (`changed: true`): called before it starts, this
   * answers with the function that makes the block once the call is done, for the window the call went to. Undefined
   * when no block was asked for. `changedBytes` and `changedMs` are checked either way.
   *
   * The block says how the window's outline differs from the last one this caller was given: its own read of the
   * whole window (`ax` with no query, role, name, ref, skeleton or menu bar), or the read of an earlier block. It is
   * read once, after the call, with the options of that earlier read, so that the two list the same view. Nothing
   * is read before the call but the list of windows, which tells afterwards which ones are new.
   *
   * To policy the read is a read of the tree like any other (`observe.ax`, decided for this caller and this window,
   * with its `policy.decision` line), with one difference: nobody is asked. Where a read would need a person's yes
   * the block is `error`, since a call that is done does not wait for an answer about what it changed. A yes given
   * to a read of the tree earlier in the same intent (`approved`) still holds. It takes no lease and never the
   * foreground. Whatever goes wrong comes back as `error`, never as a refusal: the answer of the call stands.
   */
  async watchChanged(caller: Caller, asked: { changed?: unknown; changedBytes?: unknown; changedMs?: unknown }): Promise<((window: number, approved?: Set<ActionClass>) => Promise<Changed>) | undefined> {
    const cap = (value: unknown, name: string, least: number, most: number, usual: number): number => {
      if (value === undefined) return usual
      if (typeof value !== 'number' || !Number.isInteger(value) || value < least || value > most) throw new ScreenRefusal('bad_request', `${name} is a whole number from ${least} to ${most}`, { sent: false })
      return value
    }
    if (asked.changed !== undefined && typeof asked.changed !== 'boolean') throw new ScreenRefusal('bad_request', 'changed is true or false', { sent: false })
    const bytes = cap(asked.changedBytes, 'changedBytes', CHANGED_BYTES_MIN, CHANGED_BYTES_MAX, CHANGED_BYTES)
    const ms = cap(asked.changedMs, 'changedMs', CHANGED_MS_MIN, CHANGED_MS_MAX, CHANGED_MS)
    if (asked.changed !== true) return undefined
    const before = await this.windowsBefore(caller)
    return (window, approved) => this.changedAfter(caller, window, { bytes, ms }, before, approved)
  }

  /**
   * The helper's windows as they are listed before a call that is to say what changed. Undefined where there is no
   * helper, where it does not answer, where this caller is stopped, or where it may not list windows without
   * someone being asked: the block then names no window that opened.
   */
  protected async windowsBefore(caller: Caller): Promise<WindowInfo[] | undefined> {
    const helper = this.registry.helper
    if (!helper) return undefined
    try {
      // A caller that is stopped is refused the call itself, so nothing is listed for it.
      this.refuseStopped(caller)
      await this.authorize(caller, 'observe.metadata', undefined, 'List the windows before an act, to say afterwards which ones opened', undefined, undefined, () => {
        throw new ScreenRefusal('approval_unavailable', 'a list of windows needs approval, and nobody is asked for what changed after an act')
      })
      return await helper.windows()
    } catch { return undefined }
  }

  protected async changedAfter(caller: Caller, window: number, caps: { bytes: number; ms: number }, before: WindowInfo[] | undefined, approved?: Set<ActionClass>): Promise<Changed> {
    const began = this.now()
    // A front this caller holds is not kept for the look: the look ends where that hold would, and renews nothing.
    const hold = this.leases.holds('foreground', caller.id) ? this.leases.remaining('foreground') : undefined
    const until = began + Math.min(caps.ms, hold ?? caps.ms)
    const left = (): number => until - this.now()
    // What a read is given: less than what is left, so that what it had read when its time ran out still arrives.
    const readMs = (): number => Math.max(1, Math.floor(left() - Math.min(CHANGED_REPLY_MS, left() / 2)))
    const lines: ChangedLines = { lookedMs: 0 }
    // Once the block is made, a read that comes back late changes neither the block nor the outline that is kept.
    let open = true
    let failed: unknown
    const look = async (): Promise<void> => {
      const info = await this.windowInfo(window)
      const name = info.app ?? info.title ?? `window ${window}`
      await this.authorize(caller, 'observe.ax', info, `Read what changed in ${name} after an act`, undefined, approved, () => {
        if (!approved?.has('observe.ax')) throw new ScreenRefusal('approval_unavailable', `a read of ${name} needs approval, and nobody is asked for what changed after an act. A read of your own asks`)
      })
      const kept = this.outlines.get(caller.id)?.get(window)
      const read = await this.readAx({ window, ...kept?.view, fresh: true, agent: caller, maxMs: readMs() })
      if (!open) return
      if (read.sheetInParentWindow !== undefined) throw new ScreenRefusal('no_window', `window ${window} is a sheet, and its controls are read in its parent window ${read.sheetInParentWindow}`)
      const now = this.outlineOf(window, read)
      Object.assign(lines, diffOutlines(kept?.read, now))
      if (kept) lines.sinceMs = Math.max(0, Math.round(began - kept.at))
      if (kept?.read.cut || read.truncated || read.noPage) lines.more = true
      if (read.timedOut) lines.timedOut = true
      // The next block is compared with this read, unless it stopped part-way or lacks its page: then with the one before.
      else if (!read.noPage) this.keepOutline(caller, window, now, kept?.view ?? {})
      if (before && window >= 0) await this.openedAfter(caller, info, before, lines, () => open, readMs).catch(() => {})
    }
    // With no time left nothing is begun: not the read, and not the question to policy that comes before it.
    if (left() <= 0 || await within(left(), look().catch(error => { if (open) failed = error })) === TIMED_OUT) lines.timedOut = true
    open = false
    if (failed !== undefined) {
      const refused = failed instanceof ScreenRefusal ? failed : undefined
      // A window that is gone has no outline to compare the next read with.
      if (refused?.code === 'no_window') this.dropOutline(caller.id, window)
      return fitChanged({ error: { code: refused?.code ?? 'failed', message: failed instanceof Error ? failed.message : String(failed) } }, caps.bytes)
    }
    const { appeared, gone, updated, windows, focus, sinceMs, more, timedOut, replaced } = lines
    return fitChanged({
      ...(appeared ? { appeared } : {}), ...(gone ? { gone } : {}), ...(updated ? { updated } : {}), ...(windows?.length ? { windows } : {}),
      ...(focus !== undefined ? { focus } : {}), ...(sinceMs !== undefined ? { sinceMs } : {}), lookedMs: Math.max(0, Math.round(this.now() - began)),
      ...(more ? { more } : {}), ...(timedOut ? { timedOut } : {}), ...(replaced ? { replaced } : {}),
    }, caps.bytes)
  }

  /**
   * The windows of the same app that are listed now and were not before the call, as `$new` tells them
   * (`openedSince`), into `lines.windows`. Each is decided for itself, as a read of it by this caller would be and
   * with nobody asked, before anything of it is given: its title and its first lines where the read is allowed,
   * and where it is not, its number and the code of the refusal. A yes given for the window that was acted in is
   * no yes for another.
   */
  protected async openedAfter(caller: Caller, info: WindowInfo, before: WindowInfo[], lines: ChangedLines, open: () => boolean, readMs: () => number): Promise<void> {
    const opened = openedSince({ owner: info, windows: before }, await this.ownerWindows(info)).filter(w => w.window !== info.window)
    if (!open() || !opened.length) return
    const listed: OpenedWindow[] = lines.windows = []
    if (opened.length > OPENED_WINDOWS) lines.more = true
    for (const w of opened.slice(0, OPENED_WINDOWS)) {
      const name = w.app ?? w.title ?? `window ${w.window}`
      try {
        await this.authorize(caller, 'observe.ax', w, `Read window ${w.window} of ${name}, which opened after an act`, undefined, undefined, () => {
          throw new ScreenRefusal('approval_unavailable', `a read of ${name} needs approval, and nobody is asked for what changed after an act`)
        })
      } catch (error) {
        if (!open()) return
        listed.push({ window: w.window, reason: error instanceof ScreenRefusal ? error.code : 'failed' })
        continue
      }
      if (!open()) return
      const entry: { window: number; title: string; lines?: string[] } = { window: w.window, title: shownTitle(w.title ?? '') }
      listed.push(entry)
      try {
        const read = await this.readAx({ window: w.window, fresh: true, maxBytes: OPENED_BYTES, agent: caller, maxMs: readMs() })
        if (!open()) return
        const first = read.sheetInParentWindow === undefined ? topLines(this.outlineOf(w.window, read), OPENED_LINES) : []
        if (first.length) entry.lines = first
      } catch { /* Its number and title stand: it may have closed again, or have no tree to read. */ }
    }
  }

  protected async snapshot(info: WindowInfo): Promise<OwnerSnapshot> {
    const windows = await this.ownerWindows(info)
    const owner = windows.find(w => w.window === info.window)
    if (!owner || !sameOwner(owner, info)) throw new ScreenRefusal('no_window', 'The original window is gone or has changed owner.')
    return { owner, windows }
  }

  /** Take the baseline just before the opening act. Reuse the same binding for later reads and input.
   * Listing never grants input permission. Recheck the live owner and geometry after taking the lease.
   *
   * The window bound is the one new window that stays (`windowsThatStay`, as `open` waits out a splash screen): a
   * window that opened and went again is passed over, and one still changing size is looked at again. Two or more
   * that stay are refused with their numbers, titles and sizes. Once bound, the same window is the answer for
   * every later call, whatever else has opened since.
   *
   * `waitMs` is the wait for the window to show. Binding it takes longer than that: it is watched for
   * `openSettleMs`, then taken. A caller that goes on to wait for something in the window with what is left of the
   * same `waitMs` passes `took`, and gets back in `bindingMs` the part that was the binding's own and is not to be
   * charged to that wait.
   *
   * No watch is set for an act in the menu bar's window: what is watched for is a new window of the window's own
   * app, and none comes after an act there. That window is told as the helper tells it (`StatusBar.isMenuBar`
   * starts so): system chrome whose owner is named Window Server, with a bundle id or with none. It is refused
   * here, before the act, with the way to a status item's menu in the sentence. That is said to a caller who may
   * know of the window, by the test of every listing: where policy hides its owner or system chrome is switched
   * off, the call is answered as for any other window, and no word says what the window is. */
  async watchOpened(caller: Caller, window: number, options: { foreground?: boolean; sensitive?: boolean } = {}): Promise<(waitMs?: number, took?: { bindingMs?: number }) => Promise<WindowInfo>> {
    this.refuseStopped(caller)
    await this.authorize(caller, 'observe.metadata')
    const info = await this.windowInfo(window)
    if (info.systemChrome === true && info.app === 'Window Server' && this.systemChrome && this.policy.access(info.bundle) !== 'hidden') {
      throw new ScreenRefusal('no_window', `Window ${window} is the menu bar's: "$new" watches for a new window of the window's own app, and none comes after an act there. Nothing was sent. For a status item's menu, press the item, read the same window with desktop_ax, ref set to the status item and fresh: true, and press the menu entry by its own ref.`,
        { detail: { reason: 'menu_bar', window } })
    }
    if (window < 0 || !info.bundle || this.policy.access(info.bundle) === 'hidden') throw new ScreenRefusal('no_window', 'A new window needs a visible native owner.')
    await this.authorize(caller, this.actClass(info, options.foreground === true, options.sensitive), info, 'Open a window from ' + window)
    // Do not include windows someone else opened while we waited for the parent.
    const openingLease = await this.lease(caller, window)
    const before = await this.snapshot(info)
    let bound: WindowInfo | undefined
    const candidates = async () => {
      // A stop ends the lease this wait rests on: the wait is told that stop, not that a lease went.
      if (this.leases.get(window) !== openingLease) throw this.explain(caller, new ScreenRefusal('not_held', 'The opening window lease ended.'), openingLease)
      const { owner, windows } = await this.snapshot(info)
      if (changed(before.owner.generation, owner.generation)) throw new ScreenRefusal('stale_generation', 'The opening window changed generation.')
      return openedSince(before, windows)
    }
    const check = (expected: WindowInfo, actual: WindowInfo) => {
      if (actual.window !== expected.window || !sameOwner(expected, actual)) throw new ScreenRefusal('no_window', 'The newly opened window changed owner or was replaced.')
      if (changed(expected.generation, actual.generation) || expected.frame.width !== actual.frame.width || expected.frame.height !== actual.frame.height) {
        throw new ScreenRefusal('stale_generation', `The newly opened window changed generation or size: now ${namedWindows([actual])}.`, { detail: { candidates: candidatesOf([actual]) } })
      }
      // Older helpers list the full ID. Current helpers display a shortened name. The helper still arbitrates the lease.
      if ('heldBy' in actual && actual.heldBy && actual.heldBy !== caller.id && actual.heldBy !== listedAs(caller)) throw new ScreenRefusal('busy', 'Another caller holds the newly opened window.')
    }
    const settleMs = Math.max(0, this.options.openSettleMs ?? OPEN_SETTLE_MS)
    /** The window to bind: the one bound before while it is listed, else the one new window that stays. `shownMs` is how long it took to show. */
    const find = async (budget: number): Promise<{ child: WindowInfo; shownMs: number }> => {
      if (bound) {
        // One look: a window that was bound and is not listed has closed, and waiting does not bring it back.
        const window = bound.window, from = performance.now()
        const listed = await candidates()
        const still = listed.find(w => w.window === window)
        if (!still) throw new ScreenRefusal('no_window', `The new window bound before (${window}) is gone.${listed.length ? ` New since: ${namedWindows(listed)}.` : ''}`,
          { detail: { window, waitedMs: Math.round(performance.now() - from), ...(listed.length ? { candidates: candidatesOf(listed) } : {}) } })
        return { child: still, shownMs: 0 }
      }
      const { windows, steady, gone, waitedMs, shownMs } = await windowsThatStay(candidates, budget, settleMs, 100)
      const detail = { matches: windows.length, windows: windows.map(w => w.window), waitedMs }
      if (!windows.length) throw new ScreenRefusal('timeout', gone.length ? `No new window stayed for the owner: ${gone.join(', ')} showed and went.` : 'No new window appeared for the owner.',
        { detail: { ...detail, ...(gone.length ? { gone } : {}) } })
      if (!steady) throw new ScreenRefusal('timeout', `New windows were still changing when the wait ended: ${namedWindows(windows)}. Use a window number once they settle.`,
        { detail: { ...detail, candidates: candidatesOf(windows), settling: true } })
      if (windows.length > 1) throw new ScreenRefusal('stale_ref', `${windows.length} new windows stayed where one was expected: ${namedWindows(windows)}. Use the number of the one you mean.`,
        { detail: { ...detail, candidates: candidatesOf(windows) } })
      return { child: windows[0]!, shownMs: shownMs ?? waitedMs }
    }
    return async (waitMs, took) => {
      const start = performance.now()
      const { child, shownMs } = await find(waitBudget(waitMs))
      check(bound ?? child, child)
      const lease = await this.lease(caller, child.window, 0)
      try {
        const again = await candidates()
        const same = again.find(w => w.window === child.window)
        // Before it is bound the window has to be the only new one still; afterwards another may open beside it.
        if (!same || (!bound && again.length !== 1)) throw new ScreenRefusal('stale_ref', `The set of new windows changed during acquisition${again.length ? `: now ${namedWindows(again)}` : ''}.`,
          { detail: { matches: again.length, ...(again.length ? { candidates: candidatesOf(again) } : {}) } })
        check(child, same)
        const live = await this.helperWindow(child.window) ?? same
        check(child, live)
        // Current native listings give geometry, while a fresh AX read carries the generation.
        let generation = live.generation ?? child.generation
        if (generation === undefined && this.registry.ax) {
          await this.authorize(caller, 'observe.ax', live)
          const tree = await this.registry.ax.tree({ window: child.window, fresh: true, maxBytes: 512, maxDepth: 1 })
          if (tree.raw.cached || tree.window !== child.window) throw new ScreenRefusal('stale_generation', 'No fresh generation for the new window.')
          generation = tree.generation
        }
        if (!Number.isInteger(generation)) throw new ScreenRefusal('stale_generation', 'The new window has no verified generation.')
        if (this.leases.get(child.window) !== lease || this.leases.get(window) !== openingLease) throw this.explain(caller, new ScreenRefusal('not_held', 'The new window lease ended.'), lease, openingLease)
        const resolved = { ...live, generation }
        if (bound) check(bound, resolved)
        bound = resolved
        this.windowCache.set(child.window, { info: resolved, at: this.now() })
        // Everything after the window showed was the binding's own time, not the wait for it.
        if (took) took.bindingMs = Math.max(0, Math.round(performance.now() - start - shownMs))
        return resolved
      } catch (error) {
        await this.giveBack(caller, lease)
        throw error
      }
    }
  }

  /**
   * One fresh look for an `expect.ax`. A read that settles nothing says which kind it was. A read that left part of
   * the window out (rows of a long table it did not list, or a text cut at the size limit) still shows what it
   * found: that is `cut`, and only what the read cannot show (that an element is gone, or after a cut text that it is
   * the only one) is left open.
   *
   * The look is at what is in view. Where that shows nothing of the element and says it left elements outside the
   * visible part of the window, the element may only have scrolled out of view, so the look goes on past it, once:
   * a button a press scrolled away is not gone, and a row out of view has a state to read. Only a whole first read
   * counts, as for a named target (leftOutOfView), and only a helper that reads past the view counts what it left.
   * `beyond` starts there: the act's target was found out of view and stayed there.
   */
  protected async observeAx(info: WindowInfo, query: NonNullable<Expectation['ax']>, ref?: string, beyond = false): Promise<AxLook> {
    const ax = this.registry.ax
    if (!ax || info.window < 0) return { unread: 'not_native' }
    const { exactName, nameContains, role } = query
    const read = (past: boolean) => ax.tree({
      window: info.window, fresh: true, exactName,
      ...(nameContains ? { query: nameContains } : {}),
      role, ref, maxBytes: 65536, ...(past ? { offscreen: true } : {}),
    })
    const unread = (tree: AxTreeReply): AxLook | undefined => {
      // A sheet's controls are listed in its parent window: its own read is empty, and marked cut so that it proves nothing.
      const sheet = tree.raw.sheet_in_parent_window
      if (sheet) return { unread: 'sheet_in_parent_window', ...(Number.isInteger(sheet) ? { sheet } : {}) }
      if (tree.window !== info.window) return { unread: 'another_window' }
      if (tree.raw.cached) return { unread: 'cached' }
      if (tree.raw.timed_out) return { unread: 'timed_out' }
      return undefined
    }
    let tree = await read(beyond)
    let settlesNothing = unread(tree)
    if (settlesNothing) return settlesNothing
    if (!beyond && tree.refs === 0 && tree.offscreen && !tree.truncated) {
      tree = await read(true)
      settlesNothing = unread(tree)
      if (settlesNothing) return settlesNothing
    }
    const nodes = parseAxText(tree.text)
    if (!Number.isInteger(tree.raw.refs) || tree.refs < 0 || nodes.length < tree.refs) return { unread: 'unreadable' }
    const omitted = Number(tree.raw.omitted) > 0 ? Number(tree.raw.omitted) : 0
    const partial = {
      ...(tree.truncated ? { cut: 'truncated' as const } : omitted ? { cut: 'omitted' as const } : {}), ...(omitted ? { omitted } : {}),
      ...(tree.noPage ? { noPage: tree.noPage } : {}),
    }
    const unique = ref ?? (nameContains ? undefined : tree.uniqueRef)
    const needle = nameContains?.trim().toLowerCase()
    const matches = nodes.filter(n => unique ? n.ref === unique :
      (!role || normaliseRole(n.role) === normaliseRole(role))
      && (!exactName || n.label === exactName)
      && (!needle || n.label.toLowerCase().includes(needle) || (n.value !== undefined && n.value.toLowerCase().includes(needle))))
    // The native exact-name filter also matches folded punctuation and AX subroles.
    if (!matches.length && !needle && (tree.refs || ref)) return { unread: ref ? 'unreadable' : 'inexact_match' }
    // Found, and all of it outside the visible part of the window: said beside the verdict, which holds either way.
    const away = matches.length > 0 && matches.every(n => n.offscreen) ? { offscreen: true as const } : {}
    // A cut text may have lost another match: the one it kept is there, and is not known to be the one meant. Nor is
    // the one found in a browser's window whose page the read does not hold.
    if (matches.length !== 1 || tree.truncated || tree.noPage) return { matches: matches.length, ...partial, ...away }
    const node = matches[0]!
    const flags = node.rest.replace(/"(?:[^"\\]|\\.)*"/g, '').split(/\s+/)
    let value = node.value
    let focused = flags.includes('focused') || flags.includes('focused=true')
    let selected = flags.includes('selected') || flags.includes('selected=true') ? true : flags.includes('selected=false') ? false : undefined
    // Even a complete ref line flattens line breaks. Prefer the original value from the same read.
    const hasRefValue = ref && isObject(tree.raw.element) && 'value' in tree.raw.element
    const needsValue = query.value !== undefined || query.valueChanged !== undefined
    if ((needsValue && (hasRefValue || value === undefined || /[…']/.test(value))) ||
        (query.selected !== undefined && selected === undefined && value === undefined)) {
      const full = ref ? tree : await ax.tree({ window: info.window, ref: node.ref, fresh: true, maxDepth: 1, maxBytes: 65536 })
      const element = full.raw.element
      if (full.raw.cached) return { unread: 'cached' }
      if (full.raw.timed_out) return { unread: 'timed_out' }
      if (full.generation !== tree.generation || full.window !== info.window) return { unread: 'changed_under_read' }
      if (isObject(element) && element.ref === node.ref && !element.secure) {
        value = typeof element.value === 'boolean' ? String(element.value)
          : typeof element.value === 'string' && (element.valueTruncated === false ||
            (element.valueTruncated === undefined && element.value.length < 32768)) ? element.value : undefined
        if (typeof element.selected === 'boolean') selected = element.selected
        if (typeof element.focused === 'boolean') focused = element.focused
      } else if (needsValue) value = undefined
    }
    // For binary controls AXValue is the selection state. Ordinary rows without AXSelected are unknown.
    if (selected === undefined && ['radiobutton', 'checkbox', 'switch', 'tab'].includes(normaliseRole(node.role))) {
      if (value === '1' || value === 'true') selected = true
      if (value === '0' || value === 'false') selected = false
    }
    return { matches: 1, ref: node.ref, generation: tree.generation, value, focused, selected, ...partial, ...away }
  }

  /** Reads the active URL of a browser window: from CDP when attached, else from AXWebArea/address bar. */
  protected async observeWindowUrl(info: WindowInfo): Promise<string | undefined> {
    const page = this.registry.cdpFor(info.window)
    if (page) {
      try {
        const pi = await page.pageInfo()
        if (pi.url) return pi.url
      } catch { /* fall through to AX */ }
    }
    const ax = this.registry.ax
    if (!ax || info.window < 0) return undefined
    try {
      const reply = await ax.tree({ window: info.window, fresh: true, role: 'AXWebArea', maxBytes: 8192 })
      if (reply.url) return reply.url
      // Fallback for older helpers or mock helpers: inspect address bar textfield or webarea value/label if URL-like.
      const bar = await ax.tree({ window: info.window, fresh: true, role: 'AXTextField', maxBytes: 8192 })
      if (bar.url) return bar.url
      for (const node of parseAxText(bar.text)) {
        const candidate = node.value?.trim()
        if (!candidate) continue
        const looksUrl = /^https?:\/\//i.test(candidate)
        const addressBarLabel = /\b(address|url|location|smart search)\b/i.test(node.label) && !/\b(email|e-mail|mail|street|home|shipping|billing|postal|ip)\b/i.test(node.label)
        if (looksUrl || (addressBarLabel && /[a-z0-9-]+\.[a-z]{2,}/i.test(candidate))) {
          return candidate
        }
      }
    } catch { /* unavailable */ }
    return undefined
  }

  /** Checks whether an open dialog/sheet/popover/JS dialog is visible (and optionally contains `want` text). */
  protected async observeWindowDialog(info: WindowInfo, before: OwnerSnapshot | undefined, after: WindowInfo[] | undefined, want: boolean | string): Promise<{ verdict: Verdict; reason?: string }> {
    const needle = typeof want === 'string' ? want.trim().toLowerCase() : undefined
    const page = this.registry.cdpFor(info.window)
    const jsDialog = page?.dialog
    let foundAny = false
    let matchedText = false
    if (jsDialog) {
      foundAny = true
      if (!needle || (jsDialog.message && jsDialog.message.toLowerCase().includes(needle))) matchedText = true
    }
    if (before && after) {
      for (const w of openedSince(before, after)) {
        foundAny = true
        if (!needle || (w.title && w.title.toLowerCase().includes(needle))) matchedText = true
      }
    }
    const ax = this.registry.ax
    let incomplete = false
    if (ax && info.window >= 0) {
      try {
        const reply = await ax.tree({ window: info.window, fresh: true, maxBytes: 32768 })
        if (reply.truncated || reply.raw.timed_out || reply.raw.cached) incomplete = true
        const nodes = parseAxText(reply.text)
        const dialogRoles = new Set(['dialog', 'sheet', 'systemdialog', 'alert', 'popover'])
        const dialogNodes = nodes.filter(n => dialogRoles.has(normaliseRole(n.role)) || n.surface === 'dialog' || n.surface === 'sheet' || n.surface === 'popover')
        if (dialogNodes.length) {
          foundAny = true
          if (!needle || dialogNodes.some(n => n.label.toLowerCase().includes(needle) || (n.value?.toLowerCase().includes(needle) ?? false))) {
            matchedText = true
          }
        }
      } catch { incomplete = true }
    }
    if (typeof want === 'string') return { verdict: matchedText ? 'verified' : 'failed' }
    if (want === true) return { verdict: foundAny ? 'verified' : 'failed' }
    // want === false: absence requires a complete read.
    if (foundAny) return { verdict: 'failed' }
    return incomplete ? { verdict: 'inconclusive', reason: 'truncated' } : { verdict: 'verified' }
  }

  /** Checks whether a visible heading matching `heading` (case-insensitive substring) is present. */
  protected async observeHeading(info: WindowInfo, heading: string): Promise<{ verdict: Verdict; matches?: number; ref?: string; reason?: string }> {
    const needle = heading.trim().toLowerCase()
    const page = this.registry.cdpFor(info.window)
    if (page && (info.window < 0 || !this.registry.ax)) {
      const read = await page.outline({ query: heading, role: 'heading', maxBytes: 16384 })
      const hit = read.text.toLowerCase().includes(needle)
      return { verdict: hit ? 'verified' : 'failed', matches: hit ? read.shown : 0 }
    }
    const ax = this.registry.ax
    if (!ax || info.window < 0) return { verdict: 'inconclusive', reason: 'not_native' }
    const reply = await ax.tree({ window: info.window, fresh: true, role: 'AXHeading', query: heading, maxBytes: 32768 })
    if (reply.raw.cached) return { verdict: 'inconclusive', reason: 'cached' }
    if (reply.raw.timed_out) return { verdict: 'inconclusive', reason: 'timed_out' }
    const nodes = parseAxText(reply.text).filter(n => normaliseRole(n.role) === 'heading'
      && (n.label.toLowerCase().includes(needle) || (n.value?.toLowerCase().includes(needle) ?? false)))
    if (nodes.length > 0) return { verdict: 'verified', matches: nodes.length, ref: nodes[0]!.ref }
    return { verdict: 'failed', matches: 0 }
  }

  /**
   * The check after an act, prepared before it. `beyond`, or `found.offscreen` when the check is run, has its AX
   * reads look past the visible part of the window: the act's target was found there and was not brought into view,
   * so a read of what is in view could not see it and would call a delivered act a failure.
   */
  protected async prepareVerification(caller: Caller, info: WindowInfo, expect: Expectation, target: unknown, approvedEarlier?: Set<ActionClass>, beyond = false, refHolder?: { ref?: string }): Promise<(found?: { offscreen?: boolean }) => Promise<Verification>> {
    validateExpectation(expect)
    const win = expect.window
    const vis = expect.visual
    const heading = expect.heading
    let ax = expect.ax
    let ref: string | undefined
    if (ax && !ax.exactName && !ax.nameContains && !ax.role) {
      const spec = isObject(target) ? target : {}
      const name = typeof target === 'string' ? target : spec.exactName ?? spec.name
      if (typeof spec.ref === 'string' && spec.ref) ref = spec.ref
      else if (typeof name === 'string' && name.trim()) ax = { ...ax, exactName: name, ...(typeof spec.role === 'string' ? { role: spec.role } : {}) }
      else throw new ScreenRefusal('bad_request', 'expect.ax needs an exactName, nameContains or role when the action has no named or ref target.')
    }
    if (ax || heading || win?.urlContains || win?.dialog !== undefined || vis?.includeAx) await this.authorize(caller, 'observe.ax', info, undefined, undefined, approvedEarlier)
    if (win) await this.authorize(caller, 'observe.metadata', info, undefined, undefined, approvedEarlier)
    if (vis) await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approvedEarlier)
    const before = win ? await this.snapshot(info) : undefined
    const prior = ax?.valueChanged !== undefined ? await this.observeAx(info, ax, refHolder?.ref ?? ref, beyond) : undefined
    let lastVisualHash: string | undefined
    let lastVisualOutcome: { verdict: Verdict; detail?: VerificationVisual; reason?: string } | undefined
    return async found => {
      const past = beyond || found?.offscreen === true
      const currentRef = refHolder?.ref ?? ref
      // `final`: no later read can say anything else (the read was refused, or the window has gone), so a wait ends here.
      const read = async (): Promise<Omit<Verification, 'reads' | 'waitedMs'> & { final?: true }> => {
        const checks: Verification['checks'] = {}
        const evidence: Pick<Verification, 'matches' | 'ref' | 'opened' | 'omitted' | 'offscreen' | 'closed' | 'sheetInParentWindow' | 'noPage' | 'visual'> = {}
        // Why the first check that could not be made could not. A check that was made is a verdict, and needs no reason.
        let reason: string | undefined
        const settle = (check: string, verdict: Verdict, why: string) => { checks[check] = verdict; if (verdict === 'inconclusive') reason ??= why }
        try {
          if (!this.leases.holds(info.window, caller.id)) throw new ScreenRefusal('not_held', 'The target lease ended.')
          if (win && before) {
            const after = await this.ownerWindows(info)
            const current = after.find(w => w.window === info.window)
            if (current && !sameOwner(current, info)) throw new ScreenRefusal('no_window', 'Window ownership changed.')
            if (win.opened !== undefined) {
              evidence.opened = openedSince(before, after).map(w => w.window)
              checks.opened = compare(evidence.opened.length > 0, win.opened)
            }
            if (win.closed !== undefined) checks.closed = compare(!current, win.closed)
            if (win.titleContains !== undefined) checks.titleContains = compare(titleHas(current?.title, win.titleContains), true)
            if (win.titleChanged !== undefined) checks.titleChanged = compare(changed(before.owner.title, current?.title), win.titleChanged)
            if (!current) evidence.closed = true
            // A title is not read off a window that has gone, or off one that gives none.
            if (checks.titleContains === 'inconclusive' || checks.titleChanged === 'inconclusive') reason ??= current ? 'no_title' : 'window_closed'
            if (win.urlContains !== undefined) {
              if (!current) {
                settle('urlContains', 'inconclusive', 'window_closed')
              } else {
                const url = await this.observeWindowUrl(info)
                const want = win.urlContains.trim().toLowerCase()
                settle('urlContains', url === undefined ? 'inconclusive' : url.toLowerCase().includes(want) ? 'verified' : 'failed', 'no_url')
              }
            }
            if (win.dialog !== undefined) {
              if (!current) {
                settle('dialog', win.dialog === false ? 'verified' : 'inconclusive', 'window_closed')
              } else {
                const dlg = await this.observeWindowDialog(info, before, after, win.dialog)
                settle('dialog', dlg.verdict, dlg.reason ?? 'read_failed')
              }
            }
          }
          if (heading !== undefined) {
            if (evidence.closed) {
              settle('heading', 'inconclusive', 'window_closed')
            } else {
              const h = await this.observeHeading(info, heading)
              if (h.matches !== undefined) evidence.matches = h.matches
              if (h.ref !== undefined) evidence.ref = h.ref
              settle('heading', h.verdict, h.reason ?? 'read_failed')
            }
          }
          if (ax) {
            let look: AxLook | undefined
            if (!evidence.closed) {
              try {
                const current = await this.helperWindow(info.window) ?? await this.windowInfo(info.window)
                if (!sameOwner(current, info)) throw new ScreenRefusal('no_window', 'Window ownership changed.')
                look = await this.observeAx(info, ax, currentRef, past)
              } catch (error) {
                if (!(error instanceof ScreenRefusal) || error.code !== 'no_window') throw error
                // The helper refuses a window that has gone, asked for the window or for its tree. It refuses one
                // that has no tree with the same code, so the owner's list decides. A window still listed may be on
                // its way out: the next read says.
                if (await this.goneFromOwner(info)) evidence.closed = true
                else look = { unread: 'no_window' }
              }
            }
            const state = (['value', 'focused', 'selected', 'valueChanged'] as const).filter(check => ax[check] !== undefined)
            if (!look) {
              // What was in a window that has gone went with it. Nothing else can be read off it.
              settle('exists', ax.exists === false ? 'verified' : 'inconclusive', 'window_closed')
              for (const check of state) settle(check, 'inconclusive', 'window_closed')
            } else if ('unread' in look) {
              if (look.sheet !== undefined) evidence.sheetInParentWindow = look.sheet
              for (const check of ['exists', ...state]) settle(check, 'inconclusive', look.unread)
            } else {
              const hit = look
              Object.assign(evidence, { matches: hit.matches, ref: hit.ref }, hit.omitted ? { omitted: hit.omitted } : {}, hit.offscreen ? { offscreen: true } : {},
                hit.noPage ? { noPage: hit.noPage } : {})
              // A read that found the element shows it is there, whatever it left out. One that found nothing shows
              // that it is gone only when it left nothing out, and a browser's window read without its page leaves
              // the page out: the reason is then the one the read gave for that.
              const short = hit.cut ?? hit.noPage?.reason
              settle('exists', hit.matches > 0 || !short ? compare(hit.matches > 0, ax.exists ?? true) : 'inconclusive', short ?? 'read_failed')
              // A state is read off one element: not off none, not off several, not off the one a cut text kept, and
              // not off the one found beside a page that is not in the read.
              const none = hit.matches === 0 ? short ?? 'not_found' : hit.matches > 1 ? 'ambiguous' : hit.cut === 'truncated' ? 'truncated' : hit.noPage?.reason
              if (ax.value !== undefined) {
                const value = hit.value
                const binary = value === '1' ? 'true' : value === '0' ? 'false' : value
                settle('value', none ? 'inconclusive' : compare(typeof ax.value === 'boolean' ? binary : value, String(ax.value)), none ?? 'unreadable_value')
              }
              if (ax.focused !== undefined) settle('focused', none ? 'inconclusive' : compare(hit.focused, ax.focused), none ?? 'unreadable_state')
              if (ax.selected !== undefined) settle('selected', none ? 'inconclusive' : compare(hit.selected, ax.selected), none ?? 'unreadable_state')
              if (ax.valueChanged !== undefined) {
                const same = prior && !('unread' in prior) && prior.ref && prior.ref === hit.ref && prior.generation === hit.generation
                settle('valueChanged', none || !same ? 'inconclusive' : compare(changed(prior.value, hit.value), ax.valueChanged), none ?? (same ? 'unreadable_value' : 'no_baseline'))
              }
            }
          }
          if (vis) {
            // OS predicate first: skip spending a decision call if deterministic window/ax checks already failed.
            if (evidence.closed) {
              settle('visual', 'inconclusive', 'window_closed')
            } else if (!Object.values(checks).includes('failed')) {
              const decision = this.registry.decision
              if (!decision?.configured) {
                settle('visual', 'inconclusive', 'decision_unavailable')
              } else {
                const verifyStart = this.now()
                const fenceBefore = this.decisionFenceOf(info.window)
                const observeStart = this.now()
                const shot = await this.takeLook(caller, { window: info.window }, undefined, { approved: approvedEarlier, trackFrameHash: false })
                if (shot.frameHash && shot.frameHash === lastVisualHash && lastVisualOutcome) {
                  if (lastVisualOutcome.detail) {
                    evidence.visual = { ...lastVisualOutcome.detail, unchanged: true, timings: { observeMs: Math.max(0, this.now() - observeStart), decideMs: 0, verifyMs: Math.max(0, this.now() - verifyStart) } }
                  }
                  settle('visual', lastVisualOutcome.verdict, lastVisualOutcome.reason ?? 'decision_unavailable')
                } else {
                  const image = await this.readImageForDecision(shot.path)
                  let axText: string | undefined
                  if (vis.includeAx) {
                    try { axText = (await this.readAx({ window: info.window, agent: caller, maxBytes: 16 * 1024 })).text } catch { /* image stands alone */ }
                  }
                  const observeMs = Math.max(0, this.now() - observeStart)
                  try {
                    const res = await decision.decide({
                      ...(vis.model ? { model: vis.model } : {}),
                      state: {
                        window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
                        ...(axText ? { ax: axText } : {}),
                      },
                      images: [image],
                      questions: {
                        condition_met: { type: 'noul', instructions: `Is this condition currently true in the window? ${vis.condition}` },
                        loading: { type: 'noul', instructions: 'Is the window currently showing a loading spinner, progress bar, or skeleton placeholder?' },
                        error_visible: { type: 'noul', instructions: 'Is an error banner, warning alert, or failure message visibly shown in this window?' },
                      },
                    }, { localOnly: this.isLocalOnlyDecision(info, vis.localOnly) })
                    if (this.decisionFenceOf(info.window) !== fenceBefore) {
                      settle('visual', 'inconclusive', 'stale_decision')
                    } else {
                      const met = res.answers.condition_met
                      const prob = met?.noul
                      const threshold = vis.threshold ?? 0.75
                      const verdict: Verdict = prob === undefined ? 'inconclusive' : prob >= threshold ? 'verified' : 'failed'
                      const detail: VerificationVisual = {
                        ...(prob !== undefined ? { probability: prob } : {}),
                        ...(met?.confidence !== undefined ? { confidence: met.confidence } : {}),
                        ...(res.answers.loading?.noul !== undefined ? { loading: res.answers.loading.noul } : {}),
                        ...(res.answers.error_visible?.noul !== undefined ? { errorVisible: res.answers.error_visible.noul } : {}),
                        model: res.model,
                        ...(shot.unchanged !== undefined ? { unchanged: shot.unchanged } : {}),
                        timings: { observeMs, decideMs: res.latencyMs, verifyMs: Math.max(0, this.now() - verifyStart) },
                      }
                      evidence.visual = detail
                      lastVisualHash = shot.frameHash
                      lastVisualOutcome = { verdict, detail, ...(verdict === 'inconclusive' ? { reason: 'decision_unavailable' } : {}) }
                      settle('visual', verdict, 'decision_unavailable')
                    }
                  } catch (error) {
                    const why = error instanceof ScreenRefusal ? error.code : 'decision_unavailable'
                    settle('visual', 'inconclusive', why)
                  }
                }
              }
            }
          }
        } catch (error) {
          return { outcome: 'inconclusive', checks, ...evidence, reason: error instanceof ScreenRefusal ? error.code : 'read_failed', final: true }
        }
        const values = Object.values(checks)
        const outcome = values.includes('failed') ? 'failed' : values.includes('inconclusive') ? 'inconclusive' : 'verified'
        // A window that has gone does not come back, and nothing in it will change. Another may still open.
        const final = evidence.closed && (checks.opened ?? 'verified') === 'verified'
        return { outcome, checks, ...evidence, ...(outcome === 'inconclusive' ? { reason: reason ?? 'read_failed' } : {}), ...(final ? { final } : {}) }
      }
      const { result: { final, ...result }, reads, waitedMs } = await poll(waitBudget(expect.waitMs), read, r => r.outcome === 'verified' || r.final === true)
      return { ...result, reads, waitedMs }
    }
  }

  /** Whether the window an act went to has gone: the list of its owner's windows, read now, does not have it. */
  protected async goneFromOwner(info: WindowInfo): Promise<boolean> {
    return !(await this.ownerWindows(info)).some(w => w.window === info.window)
  }
}
