/** Observation: pictures (look), text read off a window (readText), and the accessibility tree (ax) with the outlines kept of it. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countCutTexts, normaliseRole, parseAxText } from '../capabilities/ax-backend.ts'
import { sentBefore, withoutPage } from '../capabilities/helper-port.ts'
import type { AxTreeOptions, HelperReadTextReply, TextRow } from '../capabilities/helper-port.ts'
import type { ActionClass } from '../policy/index.ts'
import { hashFrameBytes, shotRegion, windowRegion } from '../shots.ts'
import type { Shot } from '../shots.ts'
import { ScreenRefusal } from '../types.ts'
import type { Caller, Frame, ShotRegion, WindowInfo } from '../types.ts'
import { isDialogRefusal, refusalWithoutDialogWords } from './act-text.ts'
import type { OutlineRead } from './outline-diff.ts'
import type { AfterShot } from './types.ts'
import { AFTER_SHOT_FRONT_MS, AX_ONLY_MATCH_BYTES, GONE_READ_BYTES, NEVER_SEEN_MS, OUTLINES_PER_CALLER, OUTLINE_CALLERS, TEXT_COLUMNS, TIMER_MAX_MS, axByteLimit, axElement, cancelledWait, collapsed, firstLines, isUnknownOp, matchLines, pause, restAfter, unidentified, waitBudget, wholeNumber } from './session-support.ts'
import type { AxOptions, AxResult, KeptOutline, LookOptions, LookResult, OutlineView, ReadTextOptions, ReadTextResult } from './session-types.ts'
import { SessionWindows } from './session-windows.ts'

export abstract class SessionObserve extends SessionWindows {
  /**
   * The part of a window a crop names, in window points: itself when it was given that way, and for a rectangle in
   * the pixels of an earlier look the part of the window that picture shows there, under the checks a shot point
   * gets. This is the one place that turns a picture's rectangle into window points, for a look and for anything
   * else that reads a region of a window. `cut` is set when the rectangle ran past the picture and its edge cut it.
   * A crop with less than a point of the window inside it, across or down, is refused here with its size: the helper
   * takes no such crop and would only say that it is outside the window. The size is judged as the helper judges it,
   * not rounded, so there is one rule and one message. `ignored` is for a look that takes no crop at all (a page's):
   * the size of a crop nobody cuts is nothing to refuse.
   *
   * No time of last use is passed for the picture (the 0), on purpose. A crop only chooses what to read, and a read
   * returns what is there now: when the owner has used the window since, or the caller has scrolled it, the caller
   * sees the content that moved in what comes back, and nothing was sent to the window. A click by a picture's
   * pixels is another matter: it lands unseen on whatever is under them now, so act targets go through target()
   * and spec(). A window that was resized or rebuilt since the picture is refused either way, because the rectangle
   * no longer names the same part of it.
   */
  protected cropRegion(crop: Frame | ShotRegion, info: WindowInfo, ignored = false): { rect: Frame; cut?: true } {
    const short = (n: number): number => Math.round(n * 100) / 100
    // Under a point is never shown as 1.
    const shown = (n: number): number => n < 1 ? Math.min(short(n), 0.99) : short(n)
    let rect: Frame, cut = false, inPixels = ''
    if ('shot' in crop) {
      const shot = this.shots.get(crop.shot)
      rect = windowRegion(shot, crop, info, 0, info.generation)
      cut = crop.x < 0 || crop.y < 0 || crop.x + crop.width > shot.size.width || crop.y + crop.height > shot.size.height
      inPixels = `, which is ${short(shot.scale)} px in shot ${shot.id}`
    } else rect = crop
    const wide = Math.min(rect.x + rect.width, info.frame.width) - Math.max(rect.x, 0), high = Math.min(rect.y + rect.height, info.frame.height) - Math.max(rect.y, 0)
    // A crop that misses the window altogether is the helper's to answer, as before.
    if (!ignored && short(wide) > 0 && short(high) > 0 && (wide < 1 || high < 1)) {
      throw new ScreenRefusal('bad_request', `crop is ${shown(wide)}x${shown(high)} points inside window ${info.window}: it needs at least 1 point each way${inPixels}`)
    }
    return { rect, ...(cut ? { cut: true } : {}) }
  }

  /** A screenshot of a window, registered as a shot so its pixels can be used as targets. */
  async look(caller: Caller, options: LookOptions): Promise<LookResult> { return this.takeLook(caller, options).catch(async (error: unknown) => { throw await this.lookRefused(caller, options.window, error) }) }

  /**
   * The picture after an act, an intent or a batch (`afterShot`): a look at the window as it is now, whole and at
   * the default size. To policy and to the trail it is a look like any other (`observe.pixels`, a `screen.look`
   * line), with two differences. Nobody is asked: where a look needs a person's yes there is no picture, because
   * an act that is done does not wait for an answer about its picture. A yes given to a look earlier in the same
   * intent (`approved`) still holds. And it is not a picture the caller chose to look at, so no bare point is read
   * as a pixel of it (`Shot.after`). It takes no lease and never the foreground, so it waits for no other caller.
   * Whatever goes wrong comes back as `error`, never as a refusal: the answer of the act it follows stands.
   *
   * While its caller holds the foreground the picture has a short time of its own (`afterShotFrontMs`): an act
   * that took the foreground gives it back after its picture, and a batch that holds it goes on to its next step,
   * so a picture that does not come would keep the foreground from the person for as long as a capture can take.
   * One that is not there in time is given up as `timeout`, and it is not kept when it comes: no shot, no line of
   * its own, and for a page no file. What the helper wrote of it by then is removed by age, like every file there.
   */
  async lookAfter(caller: Caller, window: number, approved?: Set<ActionClass>): Promise<AfterShot> {
    const inFront = this.leases.holds('foreground', caller.id)
    const limit = Math.min(Math.max(0, this.options.afterShotFrontMs ?? AFTER_SHOT_FRONT_MS), TIMER_MAX_MS)
    let late = false, timer: ReturnType<typeof setTimeout> | undefined
    try {
      const look = this.takeLook(caller, { window }, { approved, ...(inFront ? { late: () => late } : {}) })
      // A look that loses against its time ends by itself, later. The race goes on listening to it, so that end
      // is nobody's error.
      const { shot, path, size, scale } = !inFront ? await look : await Promise.race([look, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          late = true
          reject(new ScreenRefusal('timeout', `the picture after the act was not there in ${limit / 1000} s, and its caller holds the foreground, which is not kept for a picture. A look of your own waits for it`))
        }, limit)
      })])
      return { shot, path, size, scale }
    } catch (thrown) {
      const error = await this.lookRefused(caller, window, thrown)
      return { error: error instanceof ScreenRefusal ? { code: error.code, message: error.message } : { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
    } finally { clearTimeout(timer) }
  }

  /**
   * `after` is set for the picture after an act (lookAfter), with what a person approved earlier in the same intent,
   * and with `late` where the picture has a time of its own: once that says so, the picture is not kept.
   */
  protected async takeLook(
    caller: Caller,
    options: LookOptions,
    after?: { approved?: Set<ActionClass>; late?: () => boolean },
    internal?: { approved?: Set<ActionClass>; trackFrameHash?: boolean },
  ): Promise<LookResult> {
    const info = await this.windowInfo(options.window)
    // A page is looked at whole: its look takes no crop, and says so (`applied: false`). The same test as below.
    const whole = this.registry.cdpFor(options.window) !== undefined && (options.window < 0 || !this.registry.helper)
    const region = () => options.crop ? this.cropRegion(options.crop, info, whole) : undefined
    // A crop that cannot be taken, such as one read off a picture that is gone, is refused before anyone is asked to allow the look.
    // For the picture after an act nobody is asked at all: it is refused where a person would be.
    const approved = after?.approved ?? internal?.approved
    const unasked = (): void => {
      if (!approved?.has('observe.pixels')) throw new ScreenRefusal('approval_unavailable', 'a look at this window needs approval, and nobody is asked for the picture after an act. A look of your own asks')
    }
    await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approved, after ? unasked : region)
    // The picture after an act may have a time of its own (lookAfter). Once that is over, whoever waited for it has
    // gone on, so the look ends where it is: it asks for no picture, keeps none that came, and leaves no file.
    const inTime = (): void => { if (after?.late?.()) throw new ScreenRefusal('timeout', 'the picture came after its time') }
    inTime()
    const crop = region()
    const id = `shot_${randomUUID().slice(0, 12)}`
    const page = this.registry.cdpFor(options.window)
    let result: LookResult, shot: Shot
    let edgeMax: number | undefined, clamped: boolean | undefined, cropped: Frame | undefined
    // The picture is as old as the request for it: input that arrives while it is taken counts as after it.
    const at = this.now()
    if (page && (options.window < 0 || !this.registry.helper)) {
      const [jpeg, view] = await Promise.all([page.screenshot({ format: 'jpeg', quality: Math.round((options.quality ?? 0.85) * 100) }), page.viewport()])
      inTime()
      const dir = this.options.shotDir ?? join(tmpdir(), 'clara-screen-shots')
      const path = options.out ?? join(dir, `${id}.jpg`)
      if (!options.out) await mkdir(dir, { recursive: true })
      // A place of this tool's own is the person's alone before the picture goes into it: the folder it chose, and
      // the file under the picture's name. A place the caller named (`out`) is the caller's.
      if (!options.out) await this.pagePictures.place(dir, path, this.options.shotDir === undefined)
      await writeFile(path, jpeg)
      // Its time ran out while its file was written: the file goes with it.
      if (after?.late?.()) { await rm(path, { force: true }); inTime() }
      const size = { width: Math.round(view.width * view.scale), height: Math.round(view.height * view.scale) }
      const frame = { x: 0, y: 0, width: view.width, height: view.height }
      shot = { id, caller: caller.id, kind: 'window', window: options.window, frame, scale: view.scale, size, at, path, page: true }
      result = { shot: id, path, size, scale: view.scale, window: options.window }
    } else {
      const helper = after ? this.helperAfterAnAct() : this.requireHelper()
      const reply = await helper.capture({ window: options.window, agent: caller, ...(options.out ? { out: options.out } : {}), ...(options.edge ? { edge: options.edge } : {}), ...(options.quality ? { quality: options.quality } : {}), ...(options.annotate ? { annotate: true } : {}), ...(crop ? { rect: crop.rect } : {}) })
      inTime()
      if (reply.edge !== undefined) edgeMax = reply.edge
      if (reply.clamped !== undefined) clamped = reply.clamped
      if (reply.rect) cropped = reply.rect
      shot = {
        id, caller: caller.id, kind: 'window', window: options.window, frame: reply.frame, scale: reply.scale, size: reply.size, at, path: reply.path,
        ...(reply.windowFrame ? { windowFrame: reply.windowFrame } : {}), ...(reply.generation !== undefined ? { generation: reply.generation } : {}),
      }
      result = { shot: id, path: reply.path, size: reply.size, scale: reply.scale, window: options.window, ...(reply.generation !== undefined ? { generation: reply.generation } : {}), ...this.legend(caller, info, reply.ax) }
      // What the look cost: the helper's time for it and the size of the file it wrote.
      if (wholeNumber(reply.raw.ms)) result.ms = reply.raw.ms
      if (wholeNumber(reply.raw.bytes)) result.bytes = reply.raw.bytes
      if (reply.raw.occluded === true) {
        result.occluded = true
        const covers = reply.raw.occludedBy ?? reply.raw.occluded_by
        if (Array.isArray(covers)) result.occludedBy = covers.filter(id => Number.isInteger(id) && id > 0 && id !== options.window)
      }
    }
    if (options.edge) {
      const longest = Math.max(result.size.width, result.size.height)
      result.edge = { requested: options.edge, longest, clamped: clamped ?? longest < options.edge, ...(edgeMax !== undefined ? { max: edgeMax } : {}) }
    }
    if (crop) result.crop = { requested: crop.rect, applied: cropped !== undefined, ...(cropped ? { rect: cropped } : {}), ...(crop.cut ? { cut: true } : {}) }
    if (after) shot.after = true
    let frameHash: string | undefined
    if (result.path) {
      try { frameHash = hashFrameBytes(await readFile(result.path)) } catch { /* synthetic mock path may not exist on disk */ }
    }
    const trackFrameHash = internal?.trackFrameHash ?? !after
    if (frameHash) {
      shot.frameHash = frameHash
      result.frameHash = frameHash
      if (!crop && !options.annotate && trackFrameHash) {
        const key = `${caller.id}:${options.window}`
        const prev = this.lastFrameHash.get(key)
        if (prev !== undefined) result.unchanged = prev === frameHash
        this.lastFrameHash.delete(key)
        this.lastFrameHash.set(key, frameHash)
        if (this.lastFrameHash.size > 256) this.lastFrameHash.delete(this.lastFrameHash.keys().next().value!)
      }
    }
    this.shots.add(shot)
    this.foregroundHolds.get(caller.id)?.looks.add(id)
    // The line of a picture taken after an act says where its file is. The act's line says it too, and a batch
    // that asked for a picture of its own writes no line: there this one is the only line that has it.
    // A look that gave its legend handed over the text of the window's tree, and its line says so (`ax`). A read of
    // the tree leaves a decision on the trail, and the same text through a look is not to leave a plain look's line.
    this.record('screen.look', caller, { actionClass: 'observe.pixels', ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { window: options.window, shot: id, ...(after ? { path: result.path, after: true } : {}), ...(result.ax !== undefined ? { ax: true } : {}), ...(result.axWithheld ? { axWithheld: result.axWithheld } : {}) } })
    return result
  }

  /**
   * The legend of an annotated look, for the caller it may go to. The helper draws a mark on each element and
   * sends the window's tree with the picture, as a read lists it: roles, labels, the values of fields, state. That
   * is more than the picture shows (a label that is not drawn, the whole window when the picture is a crop of it),
   * and it is what `observe.ax` decides, whatever let the look through. So the text goes only to a caller that may
   * read this window's tree without anyone being asked. Any other gets the picture with its marks and one word for
   * why the text is not there. Nobody is asked: a look that was allowed does not wait on a second question, and a
   * read of the tree asks for itself.
   */
  protected legend(caller: Caller, info: WindowInfo, ax: string | undefined): Pick<LookResult, 'ax' | 'axWithheld'> {
    if (!ax) return {}
    const axWithheld = this.axWithheldFrom(caller, info)
    return axWithheld ? { axWithheld } : { ax }
  }

  /**
   * What a look at a window threw, as `caller` is told it. A page that waits on a dialog gives no picture, and its
   * refusal is of that dialog. The look was let through as a picture and not as a read of the page's text, so the
   * refusal says the dialog's words only to a caller that is given that text (dialogTold). Anything else that a
   * look throws is as it came. This is asked where the look is called: the page refuses in the middle of it.
   */
  protected async lookRefused(caller: Caller, window: number, error: unknown): Promise<unknown> {
    return isDialogRefusal(error) ? refusalWithoutDialogWords(error, await this.axWithheldOn(caller, window)) : error
  }

  /**
   * The text drawn in a window, for what accessibility cannot see: a canvas grid, a chart, a terminal, a remote
   * view. It is a look that comes back as words, so policy treats it as one. The picture never leaves the helper,
   * and the audit trail gets the window and a count, never the text.
   */
  async readText(caller: Caller, options: ReadTextOptions): Promise<ReadTextResult> {
    const info = await this.windowInfo(options.window)
    const region = () => options.crop ? this.cropRegion(options.crop, info) : undefined
    // As for a look: a crop that cannot be taken is refused before anyone is asked to allow the read.
    await this.authorize(caller, 'observe.pixels', info, undefined, undefined, undefined, region)
    if (options.window < 0) throw new ScreenRefusal('unavailable', 'text is recognized in native windows only; read a page attached over CDP with desktop_ax or desktop_cdp')
    const helper = this.requireHelper()
    const crop = region()
    // Read through a look's pixels, the answer goes back into them.
    const shot = options.crop && 'shot' in options.crop ? this.shots.get(options.crop.shot) : undefined
    let reply: HelperReadTextReply
    try {
      reply = await helper.readText({ window: options.window, agent: caller, ...(crop ? { rect: crop.rect } : {}), ...(options.languages?.length ? { languages: options.languages } : {}) })
    } catch (error) {
      if (!isUnknownOp(error)) throw error
      throw new ScreenRefusal('unavailable', 'the Clara Screen helper that is running is older than this command and cannot read text; update the app, then try again', { detail: { reason: 'read_text_unsupported' } })
    }
    const box = (r: Frame): Frame => shot ? shotRegion(shot, r, info) : r
    const lines = shot
      ? reply.lines.map(([text, x, y, width, height]): TextRow => { const b = box({ x, y, width, height }); return [text, b.x, b.y, b.width, b.height] })
      : reply.lines
    const result: ReadTextResult = {
      window: options.window, ...(shot ? { shot: shot.id } : {}), unit: shot ? 'shot pixels' : 'window points', region: box(reply.rect), ...(crop?.cut ? { cut: true } : {}),
      scale: shot ? shot.scale : reply.scale, columns: TEXT_COLUMNS, lines,
      ...(reply.dropped > 0 ? { dropped: reply.dropped } : {}),
      ...(reply.generation !== undefined ? { generation: reply.generation } : {}),
    }
    if (reply.raw.occluded === true) {
      result.occluded = true
      const covers = reply.raw.occludedBy ?? reply.raw.occluded_by
      if (Array.isArray(covers)) result.occludedBy = covers.filter(id => Number.isInteger(id) && id > 0 && id !== options.window)
    }
    if (typeof reply.raw.ms === 'number') result.ms = reply.raw.ms
    this.record('screen.read_text', caller, { actionClass: 'observe.pixels', ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok', detail: { window: options.window, lines: lines.length, ...(shot ? { shot: shot.id } : {}) } })
    return result
  }

  /** A window's accessibility tree as text with refs; for a page, an outline of what can be acted on. */
  async ax(caller: Caller, options: AxOptions): Promise<AxResult> {
    const { waitMs, gone, loaded, signal, ...query } = options
    const readQuery: AxTreeOptions = { ...query, agent: caller }
    if (gone !== undefined && typeof gone !== 'boolean') throw new ScreenRefusal('bad_request', 'gone must be a boolean')
    if (loaded !== undefined && typeof loaded !== 'boolean') throw new ScreenRefusal('bad_request', 'loaded must be a boolean')
    if (loaded) return this.axLoaded(caller, readQuery, waitMs, gone, signal)
    if (waitMs === undefined) {
      if (gone) throw new ScreenRefusal('bad_request', 'gone is a wait: give waitMs beside it, the time to wait for no match (0 looks once)')
      await this.authorize(caller, 'observe.ax', await this.windowInfo(query.window))
      const read = await this.readAx(readQuery)
      this.noteOutline(caller, readQuery, read)
      this.recordSeenRefs(caller, query.window, read.text)
      return read
    }
    waitBudget(waitMs)
    const filters = [query.query, query.exactName, query.role].filter(v => v !== undefined)
    if (!filters.length || filters.some(v => typeof v !== 'string' || !v.trim()) || query.skeleton) {
      throw new ScreenRefusal('bad_request', 'an AX wait needs a nonempty query, role or exactName without skeleton')
    }
    const outline = this.registry.cdpFor(query.window) && (query.window < 0 || !this.registry.ax)
    if (outline && (query.ref || query.menubar)) {
      throw new ScreenRefusal('bad_request', 'waiting for a CDP outline supports query, role and exactName')
    }
    // A page's outline holds controls, headings and labels only: text that is not in it was never there to go.
    if (outline && gone) throw new ScreenRefusal('bad_request', 'a gone wait needs the accessibility tree: the outline of a CDP page cannot show that text has gone')
    if (signal?.aborted) throw cancelledWait({ window: query.window, reads: 0, waitedMs: 0 })
    const authorized = await this.windowInfo(query.window)
    await this.authorize(caller, 'observe.ax', authorized)
    const start = this.now()
    const elapsed = () => Math.round(this.now() - start)
    // While the element is still there, a gone wait needs a line of it, not a page of matches on every look.
    const read: AxTreeOptions = { ...readQuery, fresh: true, ...(gone && query.maxBytes === undefined ? { maxBytes: GONE_READ_BYTES } : {}) }
    let reads = 0
    let seen = false   // a look of this wait found a match
    for (;;) {
      if (signal?.aborted) throw cancelledWait({ window: query.window, reads, waitedMs: elapsed() })
      const began = this.now()
      let result: AxResult | undefined
      let unread: ScreenRefusal | undefined
      let changed = false
      try {
        if (reads) {
          const current = await this.windowInfo(query.window)
          changed = current.bundle !== authorized.bundle || current.pid !== authorized.pid || current.systemChrome !== authorized.systemChrome
        }
        if (!changed) result = await this.readAx(read)
      } catch (error) {
        // A gone wait outlives a window it cannot read. Closed, the window took the element with it. Still listed,
        // it is closing or its app is not answering, which is not a read with no match: the next look may tell.
        // Every other refusal ends either wait at once, a locked screen among them.
        if (!gone || !(error instanceof ScreenRefusal) || error.code !== 'no_window') throw error
        if (await this.windowIsGone(query.window, authorized.bundle)) {
          return { window: query.window, text: '', refs: 0, truncated: false, gone: true, windowClosed: true, ...(seen ? {} : { neverSeen: true as const }), reads: reads + 1, waitedMs: elapsed() }
        }
        unread = error
      }
      if (changed) throw new ScreenRefusal('no_window', 'The target window changed during the AX wait.')
      reads++
      if (result?.sheetInParentWindow) throw new ScreenRefusal('no_window', 'Read the sheet in its parent window.', {
        detail: { window: query.window, sheetInParentWindow: result.sheetInParentWindow },
      })
      // Open surface headers, truncation notices and omitted rows can all produce text with no matches.
      const matched = result !== undefined && (outline ? result.text.trim() !== '' : result.refs > 0)
      if (!gone && result && matched && !result.cached) {
        this.recordSeenRefs(caller, query.window, result.text)
        return { ...result, reads, waitedMs: elapsed() }
      }
      seen ||= matched
      // Gone is said only by a read that could have found the element: fresh, not cut by bytes, nodes or time, and
      // with the window's page in it. A browser's window read without its page (`noPage`) lists nothing of the page,
      // so an element of the page is not in it whether it has gone or not: the wait goes on, and the next look asks
      // the app again.
      const whole = result !== undefined && !matched && !result.cached && !result.truncated && !result.timedOut && !result.noPage
      const left = waitMs - elapsed()
      // An element that was seen and is no longer listed has gone. One that never was may not have shown yet, as
      // right after the act that starts the work: the wait goes on looking for NEVER_SEEN_MS, or to the end of its
      // budget if that is sooner, before it says that it never saw one.
      const unseenFor = seen ? 0 : Math.min(left, NEVER_SEEN_MS - elapsed())
      if (gone && result && whole && unseenFor <= 0) return { ...result, gone: true, ...(seen ? {} : { neverSeen: true as const }), reads, waitedMs: elapsed() }
      // The last look is taken when the time is up, so a slow read's long rest costs none of the budget.
      if (left > 0) { await pause(Math.min(left, restAfter(this.now() - began), ...(gone && unseenFor > 0 ? [unseenFor] : [])), signal); continue }
      // Why the last read had no page in it, where it had none: that is not the same as nothing having matched.
      const pageless = result?.noPage
      const detail = { window: query.window, reads, waitedMs: elapsed(), ...(result ? { truncated: result.truncated } : {}), ...(pageless ? { noPage: pageless } : {}) }
      // A read is of what is in view. Where the last one left elements outside it, no match is not absence: the
      // count says so, as it does on a read, and the words name the wait that looks there too. Only a read of what
      // is in view counts any, so the count is also the word that this wait did not look there.
      const outside = result?.offscreen ?? 0
      if (!gone) throw new ScreenRefusal('timeout', 'No matching element appeared within the AX wait budget.' + (pageless ? ` The last read had no page in it: ${withoutPage(pageless)}.` : '')
        + (outside ? ` The last read was of the visible part of the window, and elements lie outside it (offscreen: ${outside}): the same wait with offscreen looks there too.` : ''), { retryable: true, detail: { ...detail, ...(outside ? { offscreen: outside } : {}) } })
      if (!result) throw new ScreenRefusal('timeout', `Window ${query.window} is still listed but could not be read when the AX wait budget ended, so the wait cannot tell: ${unread?.message}`, {
        retryable: true, detail: { ...detail, reason: unread?.code },
      })
      // A read without its page ends the wait as a window that cannot be read does: it cannot tell. Whether the same
      // wait may tell is the reason's to say: a page just asked for may come, one that is hidden does not.
      if (!matched && pageless) throw new ScreenRefusal('timeout', `Window ${query.window} was read without its page when the AX wait budget ended, so the wait cannot tell whether the element is gone: ${withoutPage(pageless)}.`, {
        retryable: pageless.retryable, detail: { ...detail, reason: pageless.reason },
      })
      if (!matched) throw new ScreenRefusal('timeout', 'The last read found no match, but it was cached, cut short or timed out and cannot show that it is gone. Give ref to read a smaller part, or raise maxBytes.', {
        retryable: true, detail: { ...detail, ...(result.cached ? { cached: true } : {}), ...(result.timedOut ? { timedOut: true } : {}) },
      })
      // What stayed, so the caller need not read again to see it. A widget collapsed to a line is listed all the
      // same, so the wait does not call it gone: the refusal says that it may only look so. One that the app reports
      // with no size at all is not listed by a read, and does count as gone.
      const lines = matchLines(result.text, result.refs)
      const hidden = !result.truncated && lines.length >= result.refs && lines.every(collapsed)
      throw new ScreenRefusal('timeout', 'A matching element was still there when the AX wait budget ended.' + (hidden ? ' What is left is at most one point high or wide, so it may be hidden rather than removed.' : ''), {
        retryable: true, detail: { ...detail, matches: result.refs, still: firstLines(lines), ...(hidden ? { collapsed: true } : {}) },
      })
    }
  }

  /**
   * A read held until the window's page says it has loaded. A page can load without end (an ad, a stream), so the end
   * of the budget is no failure: the last read is the answer, without `loaded`.
   */
  private async axLoaded(caller: Caller, query: AxTreeOptions, waitMs?: number, gone?: boolean, signal?: AbortSignal): Promise<AxResult> {
    if (waitMs === undefined) throw new ScreenRefusal('bad_request', 'loaded is a wait: give waitMs beside it, the time to wait for the page (0 looks once)')
    waitBudget(waitMs)
    const beside = gone ? 'gone' : query.menubar ? 'menubar' : query.ref ? 'ref' : query.skeleton ? 'skeleton' : undefined
    if (beside) throw new ScreenRefusal('bad_request', `loaded waits for the page of a window: leave ${beside} out`)
    if (this.registry.cdpFor(query.window) && (query.window < 0 || !this.registry.ax)) throw new ScreenRefusal('bad_request', 'loaded waits on the accessibility tree of a native window, which a CDP page does not have')
    const authorized = await this.windowInfo(query.window)
    await this.authorize(caller, 'observe.ax', authorized)
    const start = this.now()
    const elapsed = () => Math.round(this.now() - start)
    for (let reads = 1; ; reads++) {
      if (signal?.aborted) throw cancelledWait({ window: query.window, reads: reads - 1, waitedMs: elapsed() })
      const began = this.now()
      if (reads > 1) {
        const current = await this.windowInfo(query.window)
        if (current.bundle !== authorized.bundle || current.pid !== authorized.pid || current.systemChrome !== authorized.systemChrome) throw new ScreenRefusal('no_window', 'The target window changed during the AX wait.')
      }
      const result = await this.readAx({ ...query, fresh: true, loaded: true })
      if (result.sheetInParentWindow) throw new ScreenRefusal('no_window', 'Read the sheet in its parent window.', { detail: { window: query.window, sheetInParentWindow: result.sheetInParentWindow } })
      const left = waitMs - elapsed()
      // A page that is hidden does not come. Any other that has not said it is loaded may yet say so.
      if (left > 0 && !result.loaded && result.noPage?.retryable !== false) { await pause(Math.min(left, restAfter(this.now() - began)), signal); continue }
      this.recordSeenRefs(caller, query.window, result.text)
      return { ...result, reads, waitedMs: elapsed() }
    }
  }

  /**
   * Whether a window has closed, by a fresh look past the cache. Only the helper saying there is no such window, or
   * a list of its own without it, counts. Any other refusal is thrown: it is not an answer.
   */
  protected async windowIsGone(window: number, bundle?: string): Promise<boolean> {
    this.windowCache.delete(window)
    try {
      if (await this.helperWindow(window)) return false
      // A helper without the one-window op: its list answers.
      return !(await this.requireHelper().windows(bundle ? { ownerBundle: bundle } : {})).some(w => w.window === window)
    } catch (error) {
      if (error instanceof ScreenRefusal && error.code === 'no_window') return true
      throw error
    }
  }

  protected async readAx(options: AxTreeOptions): Promise<AxResult> {
    if (options.in !== undefined && options.in !== 'web') throw new ScreenRefusal('bad_request', 'in takes "web": only what is inside the window\'s web page')
    const page = this.registry.cdpFor(options.window)
    if (page && (options.window < 0 || !this.registry.ax)) {
      // The outline of an attached page is of the page alone and of all of it, in view or not: `in` and `offscreen` already hold.
      if (options.full) throw new ScreenRefusal('bad_request', 'full reads a native window. A page attached over DevTools has an outline only, its labels cut at 80 characters: read the page text with desktop_cdp')
      // A page has no refs, no menu bar and no skeleton: saying so beats an answer to another question.
      const none = options.ref !== undefined ? 'ref: a page read lists elements with their place and gives no refs'
        : options.menubar ? 'menubar: a page has no menu bar' : options.skeleton ? 'skeleton: a page read has none' : undefined
      if (none) throw new ScreenRefusal('bad_request', `a page read does not take ${none}. Narrow it with query, role or exactName, and size it with maxBytes`)
      const read = await page.outline({ query: options.query, role: options.role, exactName: options.exactName, maxBytes: options.maxBytes })
      // What the text says, as the read of a window says it: how many elements are listed (`refs`: a line of a page
      // has no ref to give, and is counted all the same) and how many matched and did not fit (`omitted`).
      const left = read.total - read.shown
      return { window: options.window, text: read.text, refs: read.shown, truncated: read.truncated, ...(read.clipped ? { clipped: read.clipped } : {}), ...(left > 0 ? { omitted: left } : {}) }
    }
    if (!this.registry.ax) throw new ScreenRefusal('unavailable', 'no ax backend is registered')
    const reply = await this.registry.ax.tree(options)
    const parent = reply.raw.sheet_in_parent_window
    // A helper from before `clipped` cut the same texts without counting them.
    const clipped = reply.clipped ?? countCutTexts(reply.text)
    // The element a ref names has the read's bytes for each text. The only match of a search has a small fixed size.
    const element = axElement(reply.raw.element, options.ref ? axByteLimit(options) : Math.min(axByteLimit(options), AX_ONLY_MATCH_BYTES))
    return {
      ...(Number.isInteger(parent) && parent > 0 && parent !== options.window ? { sheetInParentWindow: parent } : {}),
      window: options.window, text: reply.text, refs: reply.refs, truncated: reply.truncated,
      ...(clipped > 0 ? { clipped } : {}), ...(reply.offscreen ? { offscreen: reply.offscreen } : {}), ...(reply.noPage ? { noPage: reply.noPage } : {}),
      ...(element ? { element } : {}),
      ...(typeof reply.raw.cached === 'boolean' ? { cached: reply.raw.cached } : {}),
      // What the read cost. A reply from the helper's cache says neither, and a helper from before `visited` only its time.
      ...(wholeNumber(reply.raw.ms) ? { ms: reply.raw.ms } : {}), ...(wholeNumber(reply.raw.visited) ? { visited: reply.raw.visited } : {}),
      ...(reply.raw.timed_out === true ? { timedOut: true } : {}),
      ...(Number(reply.raw.omitted) > 0 ? { omitted: Number(reply.raw.omitted) } : {}),
      ...(reply.generation !== undefined ? { generation: reply.generation } : {}), ...(reply.uniqueRef ? { uniqueRef: reply.uniqueRef } : {}),
      // The dialog a read of the menu bar names: a caller that presses a command by its ref has it from here.
      ...(reply.blockedBy ? { blockedBy: reply.blockedBy } : {}),
      ...(reply.url ? { url: reply.url } : {}), ...(reply.loading ? { loading: true } : {}),
      // Only the page's own word counts: between two pages WebKit has none in the tree for a moment.
      ...(options.loaded && reply.loading === false ? { loaded: true } : {}),
    }
  }

  /**
   * Records the authorized AX ref identities this caller just observed in `window`, bounded per caller/window.
   * Only refs the caller was legitimately shown are kept, so auto-re-resolve never leaks unseen tree text.
   */
  protected recordSeenRefs(caller: Caller, window: number, text: string): void {
    if (!text) return
    const key = `${caller.id}\n${window}`
    let map = this.seenRefs.get(key)
    if (!map) {
      map = new Map()
      this.seenRefs.set(key, map)
      if (this.seenRefs.size > 200) {
        const oldest = this.seenRefs.keys().next().value
        if (oldest !== undefined) this.seenRefs.delete(oldest)
      }
    }
    for (const node of parseAxText(text)) {
      if (!node.ref || !node.role) continue
      const secure = normaliseRole(node.role) === 'securetextfield'
      map.set(node.ref, {
        role: node.role,
        label: node.label,
        ...(node.titleBar ? { titleBar: true } : {}),
        ...(secure ? { secure: true } : {}),
      })
      if (map.size > 600) {
        const first = map.keys().next().value
        if (first !== undefined) map.delete(first)
      }
    }
  }

  /**
   * Safe stale-ref auto-re-resolve after a DOM re-render: recovers ONLY when the first action was definitely unsent,
   * the ref did not suffer identity drift, no explicit generation fence or target policy applies, the caller may
   * read AX without prompting, and a fresh whole in-view read finds one unique new ref matching `(role, label)`.
   */
  protected async tryReResolveStaleRef(
    caller: Caller,
    info: WindowInfo,
    oldRef: string,
    error: unknown,
    options: { pinnedGeneration?: boolean; hint?: { role?: string; label?: string } } = {},
  ): Promise<{ ref: string; role: string; label: string } | undefined> {
    if (options.pinnedGeneration || this.policy.requiresFacts) return undefined
    if (!(error instanceof ScreenRefusal) || error.code !== 'stale_ref') return undefined
    if (sentBefore(error)) return undefined
    // Never silently re-resolve when the element itself mutated its role or label in place.
    if (/changed since it was read|was .* and is now /i.test(error.message)) return undefined
    const ax = this.registry.ax
    if (!ax || info.window < 0) return undefined
    const verdict = this.policy.evaluate({
      caller, actionClass: 'observe.ax', bundle: info.bundle, ...unidentified(info),
      ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false,
    })
    if (verdict.effect !== 'allow') return undefined
    const seen = this.seenRefs.get(`${caller.id}\n${info.window}`)?.get(oldRef)
    const role = seen?.role ?? options.hint?.role
    const label = seen?.label ?? options.hint?.label
    if (!role || !label || !label.trim()) return undefined
    if (seen?.titleBar || seen?.secure || normaliseRole(role) === 'securetextfield') return undefined
    let hit: { ref: string } | { gone: true } | undefined
    try {
      hit = await ax.again(info.window, role, label, { inViewOnly: true })
    } catch { return undefined }
    if (!hit || !('ref' in hit) || hit.ref === oldRef) return undefined
    this.seenRefs.get(`${caller.id}\n${info.window}`)?.set(hit.ref, { role, label })
    return { ref: hit.ref, role, label }
  }

  /** A read as the comparison of two outlines takes it (outline-diff.ts). */
  protected outlineOf(window: number, read: AxResult): OutlineRead {
    const page = this.registry.cdpFor(window) !== undefined && (window < 0 || !this.registry.ax)
    return {
      text: read.text, ...(page ? { page } : {}), ...(read.generation !== undefined ? { generation: read.generation } : {}),
      ...(read.truncated || read.timedOut || read.noPage ? { cut: true } : {}),
    }
  }

  /** Keeps `read` as the outline `caller` was last given of `window`, in place of the one kept before. */
  protected keepOutline(caller: Caller, window: number, read: OutlineRead, view: OutlineView): void {
    const kept = this.outlines.get(caller.id) ?? new Map<number, KeptOutline>()
    // The newest is last, of the callers as of one caller's windows, so the first is the one that was given an
    // outline longest ago: that one goes.
    this.outlines.delete(caller.id)
    this.outlines.set(caller.id, kept)
    kept.delete(window)
    kept.set(window, { read, view, at: this.now() })
    if (kept.size > OUTLINES_PER_CALLER) kept.delete(kept.keys().next().value!)
    if (this.outlines.size > OUTLINE_CALLERS) this.outlines.delete(this.outlines.keys().next().value!)
  }

  /**
   * A caller's own read of a whole window is the outline its next `changed` block is compared with. A read that was
   * narrowed (a query, a role, a name, a ref, a skeleton, the menu bar) lists something else and is not one. Neither
   * is a read that ran out of time or that lacks the page of a browser's window: what it does not list would all
   * be new to the next one.
   */
  protected noteOutline(caller: Caller, query: AxTreeOptions, read: AxResult): void {
    const narrowed = [query.query, query.role, query.exactName, query.ref].some(filter => filter !== undefined) || query.skeleton === true || query.menubar === true
    if (narrowed || read.sheetInParentWindow !== undefined || read.timedOut || read.noPage) return
    this.keepOutline(caller, query.window, this.outlineOf(query.window, read), {
      ...(query.offscreen !== undefined ? { offscreen: query.offscreen } : {}), ...(query.in !== undefined ? { in: query.in } : {}),
      ...(query.full !== undefined ? { full: query.full } : {}), ...(query.maxBytes !== undefined ? { maxBytes: query.maxBytes } : {}),
      ...(query.maxDepth !== undefined ? { maxDepth: query.maxDepth } : {}), ...(query.inline !== undefined ? { inline: query.inline } : {}),
    })
  }
}
