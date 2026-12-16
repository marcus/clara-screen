/** Decisions on a window: decide, the target and scroll pickers an intent asks, and the mid-batch guard check. */
import { readFile } from 'node:fs/promises'
import { axLine, parseAxText } from '../capabilities/ax-backend.ts'
import { validateDecisionQuestions } from '../capabilities/decision-backend.ts'
import type { DecisionImage } from '../capabilities/decision-backend.ts'
import type { TextRow } from '../capabilities/helper-port.ts'
import type { ActionClass } from '../policy/index.ts'
import { ScreenRefusal } from '../types.ts'
import type { Caller, Frame, Point, WindowInfo } from '../types.ts'
import type { DecideTargetInput, DecisionPick, DecisionScrollCheck, DecisionScrollChoice, DecisionTimings } from './types.ts'
import { SessionObserve } from './session-observe.ts'
import { unidentified } from './session-support.ts'
import type { BatchGuardCheck, DecideOptions, DecideResult, LookResult } from './session-types.ts'

export const SPARSE_AX_THRESHOLD = 5
const OCR_CACHE_MAX = 64
const PASSIVE_AX_ROLES: ReadonlySet<string> = new Set([
  'AXStaticText', 'AXHeading', 'AXImage', 'AXScrollBar', 'AXRuler', 'AXRulerMarker', 'AXSplitter', 'AXValueIndicator', 'AXProgressIndicator', 'AXBusyIndicator',
])

export abstract class SessionDecision extends SessionObserve {
  protected isLocalOnlyDecision(info: WindowInfo, requested?: boolean): boolean {
    if (requested === true) return true
    return !!info.bundle && this.localDecisionBundles.has(info.bundle.toLowerCase())
  }

  protected async readImageForDecision(path: string): Promise<DecisionImage> {
    let bytes: Buffer
    try { bytes = await readFile(path) } catch (error) {
      throw new ScreenRefusal('unavailable', `could not read screenshot for decision model: ${error instanceof Error ? error.message : String(error)}`)
    }
    const isPng = bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    return { mimeType: isPng ? 'image/png' : 'image/jpeg', data: bytes }
  }

  /**
   * Ask the optional decision backend a batch of typed questions (`noul`, `choice`, `score`) over a window's AX
   * outline and/or screenshot. Reuses existing `observe.ax` and `observe.pixels` policy with zero extra prompts.
   */
  async decide(caller: Caller, options: DecideOptions): Promise<DecideResult> {
    validateDecisionQuestions(options.questions)
    const decision = this.registry.decision
    if (!decision?.configured) {
      throw new ScreenRefusal('decision_unavailable', 'no decision model endpoint is configured', { retryable: false, detail: { reason: 'unconfigured' } })
    }
    const info = await this.windowInfo(options.window)
    if (options.includeShot === false && (options.annotate || options.crop)) {
      throw new ScreenRefusal('bad_request', 'annotate and crop require a screenshot (omit includeShot: false)')
    }
    const includeAx = options.includeAx ?? true
    const includeShot = options.includeShot ?? Boolean(options.annotate || options.crop)
    if (includeAx) await this.authorize(caller, 'observe.ax', info)
    if (includeShot) await this.authorize(caller, 'observe.pixels', info)
    if (!includeAx && !includeShot) await this.authorize(caller, 'observe.metadata', info)

    const fenceBefore = this.decisionFenceOf(info.window)
    const observeStart = this.now()
    let axText: string | undefined
    let lookResult: LookResult | undefined
    let image: DecisionImage | undefined

    const tasks: Promise<void>[] = []
    if (includeAx) {
      tasks.push(this.readAx({ window: info.window, agent: caller, maxBytes: 24 * 1024 }).then(r => { axText = r.text }))
    }
    if (includeShot) {
      tasks.push(this.takeLook(caller, {
        window: info.window,
        ...(options.annotate ? { annotate: true } : {}),
        ...(options.crop ? { crop: options.crop } : {}),
      }).then(async r => {
        lookResult = r
        image = await this.readImageForDecision(r.path)
      }))
    }
    await Promise.all(tasks)
    const observeMs = Math.max(0, this.now() - observeStart)

    const state: Record<string, unknown> = {
      window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
      ...(axText ? { ax: axText } : {}),
      ...(options.context !== undefined ? { context: options.context } : {}),
    }
    const localOnly = this.isLocalOnlyDecision(info, options.localOnly)
    const res = await decision.decide({
      ...(options.model ? { model: options.model } : {}),
      state,
      ...(image ? { images: [image] } : {}),
      questions: options.questions,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }, { localOnly })

    const stale = this.decisionFenceOf(info.window) !== fenceBefore
    const timings: DecisionTimings = { observeMs, decideMs: res.latencyMs }
    const actionClass: ActionClass = includeShot ? 'observe.pixels' : includeAx ? 'observe.ax' : 'observe.metadata'
    this.record('screen.decide', caller, {
      actionClass,
      ...(info.bundle ? { bundle: info.bundle } : {}),
      effect: 'ok',
      detail: {
        window: info.window, model: res.model, dialect: res.dialect, locality: res.locality,
        questions: Object.keys(options.questions).length,
        ...(lookResult?.frameHash ? { frameHash: lookResult.frameHash } : {}),
        ...(lookResult?.unchanged !== undefined ? { unchanged: lookResult.unchanged } : {}),
        ...(stale ? { stale: true } : {}),
        ...(res.usage ? { usage: res.usage } : {}),
        timings,
      },
    })
    return {
      ok: true,
      window: info.window,
      model: res.model,
      dialect: res.dialect,
      locality: res.locality,
      answers: res.answers,
      ...(lookResult ? { shot: lookResult.shot } : {}),
      ...(lookResult?.frameHash ? { frameHash: lookResult.frameHash } : {}),
      ...(lookResult?.unchanged !== undefined ? { unchanged: lookResult.unchanged } : {}),
      ...(stale ? { stale: true as const } : {}),
      ...(res.usage ? { usage: res.usage } : {}),
      timings,
    }
  }

  /**
   * Whether `caller` may read this window's pixels with nobody asked: policy allows it, or a person said yes to it
   * earlier in the same intent (`approved`).
   */
  protected pixelsAllowed(caller: Caller, info: WindowInfo, approved?: Set<ActionClass>): boolean {
    return approved?.has('observe.pixels') === true || this.policy.evaluate({
      caller, actionClass: 'observe.pixels',
      ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false,
    }).effect === 'allow'
  }

  /**
   * Text off a window's pixels for a route of an intent: a click by OCR, and the OCR checks of a scroll. Boxes in
   * window points, `crop` limiting the read to that part of the window. Only where the pixels may be read with nobody
   * asked (pixelsAllowed): nothing back otherwise, and the route goes on without it. The audit trail gets the window
   * and a count, never the text.
   */
  protected async readTextFor(caller: Caller, info: WindowInfo, crop: Frame | undefined, approved?: Set<ActionClass>): Promise<{ lines: TextRow[] } | undefined> {
    if (info.window < 0 || !this.registry.helper || !this.pixelsAllowed(caller, info, approved)) return undefined
    const reply = await this.registry.helper.readText({ window: info.window, agent: caller, ...(crop ? { rect: crop } : {}) })
    this.record('screen.read_text', caller, {
      actionClass: 'observe.pixels', ...(info.bundle ? { bundle: info.bundle } : {}), effect: 'ok',
      detail: { window: info.window, lines: reply.lines.length, source: 'route_ocr', ...(crop ? { cropped: true } : {}) },
    })
    return { lines: reply.lines }
  }

  protected async readTextCached(
    caller: Caller,
    info: WindowInfo,
    frameHash: string | undefined,
    crop?: Frame,
  ): Promise<{ lines: TextRow[]; cached: boolean } | undefined> {
    if (info.window < 0 || !this.registry.helper) return undefined
    const key = `${caller.id}:${info.window}${crop ? `:${crop.x},${crop.y},${crop.width},${crop.height}` : ''}`
    if (frameHash) {
      const hit = this.ocrCache.get(key)
      if (hit && hit.frameHash === frameHash && (info.generation === undefined || hit.generation === undefined || hit.generation === info.generation)) {
        return { lines: hit.lines, cached: true }
      }
    }
    try {
      const reply = await this.registry.helper.readText({ window: info.window, agent: caller, ...(crop ? { rect: crop } : {}) })
      this.record('screen.read_text', caller, {
        actionClass: 'observe.pixels',
        ...(info.bundle ? { bundle: info.bundle } : {}),
        effect: 'ok',
        detail: { window: info.window, lines: reply.lines.length, source: 'sparse_ax_ocr' },
      })
      if (frameHash) {
        this.ocrCache.delete(key)
        this.ocrCache.set(key, { frameHash, ...(info.generation !== undefined ? { generation: info.generation } : {}), lines: reply.lines })
        while (this.ocrCache.size > OCR_CACHE_MAX) {
          const oldest = this.ocrCache.keys().next().value
          if (oldest !== undefined) this.ocrCache.delete(oldest)
          else break
        }
      }
      return { lines: reply.lines, cached: false }
    } catch {
      return undefined
    }
  }

  protected async sparseOcrCandidates(
    caller: Caller,
    info: WindowInfo,
    axCount: number,
    frameHash: string | undefined,
    maxCandidates: number,
    crop?: Frame,
  ): Promise<{ candidates: { ref: string; line: string; point: Point }[]; cached: boolean } | undefined> {
    if (axCount >= SPARSE_AX_THRESHOLD || info.window < 0 || maxCandidates <= 0) return undefined
    if (info.frame.width <= 0 || info.frame.height <= 0) return undefined
    const ocr = await this.readTextCached(caller, info, frameHash, crop)
    if (!ocr || ocr.lines.length === 0) return undefined
    const candidates: { ref: string; line: string; point: Point }[] = []
    for (const [text, x, y, width, height] of ocr.lines) {
      if (candidates.length >= maxCandidates) break
      const clean = text.trim()
      if (!clean || !(width > 0) || !(height > 0)) continue
      const idx = candidates.length + 1
      const ref = `ocr_${idx}`
      candidates.push({
        ref,
        line: `${ref} text ${JSON.stringify(clean.slice(0, 120))} rect=(${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)})`,
        point: { x: Math.round(x + width / 2), y: Math.round(y + height / 2) },
      })
    }
    return { candidates, cached: ocr.cached }
  }

  protected splitAxForDecision(axText: string, maxCandidates = 250): { candidates: { ref: string; short: string; line: string }[]; elements: string[] } {
    const nodes = parseAxText(axText)
    const interactive: { ref: string; short: string; line: string }[] = []
    const passive: { ref: string; short: string; line: string }[] = []
    const readout: string[] = []
    let readoutChars = 0
    const unquoted = (rest: string): string => rest.replace(/"(?:\\.|[^"\\])*"/g, ' ')
    const stateTokens = (n: ReturnType<typeof parseAxText>[number], tail: string): string => {
      const marks: string[] = []
      if (n.disabled) marks.push('disabled')
      for (const word of ['focused', 'selected', 'checked', 'expanded', 'collapsed', 'running']) {
        if (new RegExp(`\\b${word}\\b`).test(tail)) marks.push(word)
      }
      const lvl = /\blevel=\d+\b/.exec(tail)
      if (lvl) marks.push(lvl[0])
      return marks.length ? ` ${marks.join(' ')}` : ''
    }
    const shortOf = (n: ReturnType<typeof parseAxText>[number], tail: string): string => {
      const role = n.role.replace(/^AX/, '')
      const lbl = n.label ? ` "${n.label.slice(0, 48)}"` : ''
      const val = n.value !== undefined && n.value !== '' ? ` val="${n.value.slice(0, 32)}"` : ''
      return `${role}${lbl}${val}${stateTokens(n, tail)}`.trim() || n.ref
    }
    for (const n of nodes) {
      if (n.ref === 'e1' || n.role === 'AXWindow' || n.role === 'AXApplication') continue
      const line = axLine(n)
      const tail = unquoted(n.rest)
      const short = shortOf(n, tail)
      const hasAction = /\b(press|menu|confirm|increment|decrement|showmenu|pick)\b/i.test(tail)
      const isPassive = PASSIVE_AX_ROLES.has(n.role) || (n.role === 'AXGroup' && !hasAction)
      if (!isPassive || (hasAction && n.role !== 'AXRuler' && n.role !== 'AXRulerMarker')) {
        interactive.push({ ref: n.ref, short, line })
        continue
      }
      if ((n.label || n.value) && n.role !== 'AXRulerMarker' && n.role !== 'AXScrollBar') {
        passive.push({ ref: n.ref, short, line })
        if (readout.length < 40 && readoutChars < 2048) {
          const compact = line.slice(0, 140)
          readout.push(compact)
          readoutChars += compact.length
        }
      }
    }
    const candidates = (interactive.length > 0 ? interactive : passive).slice(0, maxCandidates)
    // Compact single list for `state.elements` so `status`, `action`, and `target_ref` all see interactive state
    // (selected, value="0"/"1") plus passive display readouts without repeating the full raw AX tree.
    const elements: string[] = []
    let chars = 0
    for (const c of candidates) {
      const compact = `${c.ref} ${c.short}`
      if (chars + compact.length > 5000) break
      elements.push(compact)
      chars += compact.length
    }
    for (const r of readout) {
      if (chars + r.length > 7000) break
      elements.push(r)
      chars += r.length
    }
    return { candidates, elements }
  }

  /**
   * Disambiguate or select one AX ref (or sparse-AX OCR candidate) from candidate lines using the optional decision
   * backend (with an annotated screenshot when pixels are allowed and the endpoint accepts images). Drops stale
   * replies if the fence moved. `crop` is the container a `within` names: the picture and the text read for the
   * decision are of it alone. OCR boxes the router read already (`ocrCandidates`) stand in for a read of its own.
   */
  protected async decideTargetFor(
    caller: Caller,
    info: WindowInfo,
    input: DecideTargetInput,
    approved?: Set<ActionClass>,
  ): Promise<DecisionPick | undefined> {
    const decision = this.registry.decision
    const allowOcr = input.allowOcr !== false
    const given = allowOcr ? input.ocrCandidates ?? [] : []
    if (!decision?.configured || (input.candidates.length === 0 && !allowOcr)) return undefined
    const health = await decision.health()
    if (!health.available) return undefined

    const fenceBefore = this.decisionFenceOf(info.window)
    const observeStart = this.now()
    let image: DecisionImage | undefined
    let unchanged: boolean | undefined
    let frameHash: string | undefined
    const supportsImages = health.detail?.supportsImages !== false
    const pixelsAllowed = this.pixelsAllowed(caller, info, approved)
    const wantOcr = allowOcr && !given.length && input.candidates.length < SPARSE_AX_THRESHOLD && pixelsAllowed && info.window >= 0
    if ((supportsImages && pixelsAllowed && input.annotate !== false) || wantOcr) {
      try {
        const look = await this.takeLook(caller, { window: info.window, ...(supportsImages && input.annotate !== false ? { annotate: true } : {}), ...(input.crop ? { crop: input.crop } : {}) }, undefined, { approved, trackFrameHash: false })
        unchanged = look.unchanged
        frameHash = look.frameHash
        if (supportsImages && input.annotate !== false) image = await this.readImageForDecision(look.path)
      } catch { /* fall back to text-only candidate selection if capture fails */ }
    }

    const ocrPoints = new Map<string, Point>()
    let ocrFallback = false
    let ocrCached: boolean | undefined
    const combined: { ref: string; line: string }[] = [...input.candidates.slice(0, 253)]
    if (given.length) {
      ocrFallback = true
      for (const c of given.slice(0, Math.max(0, 253 - combined.length))) {
        combined.push({ ref: c.ref, line: c.line })
        ocrPoints.set(c.ref, c.point)
      }
    } else if (wantOcr) {
      const ocr = await this.sparseOcrCandidates(caller, info, input.candidates.length, frameHash, Math.max(0, 253 - combined.length), input.crop)
      if (ocr && ocr.candidates.length > 0) {
        ocrFallback = true
        ocrCached = ocr.cached
        for (const c of ocr.candidates) {
          combined.push({ ref: c.ref, line: c.line })
          ocrPoints.set(c.ref, c.point)
        }
      }
    }
    const observeMs = Math.max(0, this.now() - observeStart)
    if (combined.length === 0) return undefined

    const criteria: Record<string, string> = {}
    for (const c of combined) criteria[c.ref] = c.line.slice(0, 200)
    criteria.none = 'None of the listed elements match the requested target'
    criteria.need_scroll = 'The requested target is not visible here and requires scrolling'

    const res = await decision.decide({
      state: {
        window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
        target: input.description,
        ...(ocrFallback ? { ocrFallback: true } : {}),
      },
      ...(image ? { images: [image] } : {}),
      questions: {
        target_ref: {
          type: 'choice',
          instructions: `Select the single element ref that best matches the target "${input.description}". Choose "none" if none match or "need_scroll" if scrolling is needed.`,
          criteria,
        },
      },
    }, { localOnly: this.isLocalOnlyDecision(info) })

    if (this.decisionFenceOf(info.window) !== fenceBefore) return undefined
    const ans = res.answers.target_ref
    const choice = ans?.choice ?? 'none'
    const probMap = ans?.probabilities && !Array.isArray(ans.probabilities) ? ans.probabilities : undefined
    const probability = probMap?.[choice]
    const score = probability ?? ans?.confidence
    const threshold = input.threshold ?? 0.8
    const validRef = choice !== 'none' && choice !== 'need_scroll' && combined.some(c => c.ref === choice) && score !== undefined && score >= threshold
    const ocrPoint = validRef ? ocrPoints.get(choice) : undefined
    const timings: DecisionTimings = { observeMs, decideMs: res.latencyMs }
    return {
      ...(validRef ? { ref: choice, source: ocrPoint ? ('ocr' as const) : ('ax' as const), ...(ocrPoint ? { point: ocrPoint } : {}) } : {}),
      ...(ocrFallback ? { ocrFallback: true, ...(ocrCached !== undefined ? { ocrCached } : {}) } : {}),
      choice,
      ...(ans?.confidence !== undefined ? { confidence: ans.confidence } : {}),
      ...(probability !== undefined ? { probability } : {}),
      model: res.model,
      dialect: res.dialect,
      locality: res.locality,
      ...(unchanged !== undefined ? { unchanged } : {}),
      timings,
    }
  }

  /**
   * Visual/semantic scroll checker for `scroll_until` with `visual`. Uses frame-hash change gating to skip redundant
   * decision calls when consecutive frames are identical, and enforces the generation fence.
   */
  protected async decideScrollFor(
    caller: Caller,
    info: WindowInfo,
    input: { window: number; description: string; step: number; direction?: 'down' | 'up'; lastFrameHash?: string; threshold?: number },
    approved?: Set<ActionClass>,
  ): Promise<DecisionScrollCheck | undefined> {
    const decision = this.registry.decision
    if (!decision?.configured) return undefined
    const health = await decision.health()
    if (!health.available) return undefined
    if (health.detail?.supportsImages === false) {
      throw new ScreenRefusal('decision_unavailable', 'visual scroll_until requires a decision endpoint that supports images', { retryable: false, detail: { reason: 'images_unsupported' } })
    }
    await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approved)

    const fenceBefore = this.decisionFenceOf(info.window)
    const observeStart = this.now()
    const look = await this.takeLook(caller, { window: info.window }, undefined, { approved, trackFrameHash: false })
    if (input.step > 0 && look.frameHash && input.lastFrameHash && look.frameHash === input.lastFrameHash) {
      return {
        unchanged: true,
        frameHash: look.frameHash,
        timings: { observeMs: Math.max(0, this.now() - observeStart), decideMs: 0 },
      }
    }
    const image = await this.readImageForDecision(look.path)
    const observeMs = Math.max(0, this.now() - observeStart)

    const res = await decision.decide({
      state: {
        window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
        target: input.description,
        step: input.step,
        preferredDirection: input.direction ?? 'down',
      },
      images: [image],
      questions: {
        scroll_state: {
          type: 'choice',
          instructions: `Look at this window while scrolling for "${input.description}". Choose "found" if it is clearly visible now, "scroll_down" or "scroll_up" to keep looking, or "stuck" if the view cannot reach it.`,
          criteria: {
            found: `The target "${input.description}" is clearly visible in the current view`,
            scroll_down: 'The target is not visible yet; scroll down to continue searching',
            scroll_up: 'The target is not visible yet; scroll up to continue searching',
            stuck: 'The scrollable view reached its limit or the target does not belong to this screen',
          },
        },
      },
    }, { localOnly: this.isLocalOnlyDecision(info) })

    const timings: DecisionTimings = { observeMs, decideMs: res.latencyMs }
    const ans = res.answers.scroll_state
    const rawChoice = ans?.choice
    const choice: DecisionScrollChoice = rawChoice === 'found' || rawChoice === 'scroll_down' || rawChoice === 'scroll_up' || rawChoice === 'stuck'
      ? rawChoice
      : (input.direction === 'up' ? 'scroll_up' : 'scroll_down')
    const probMap = ans?.probabilities && !Array.isArray(ans.probabilities) ? ans.probabilities : undefined
    const probability = probMap?.[choice]
    const score = probability ?? ans?.confidence
    const stale = this.decisionFenceOf(info.window) !== fenceBefore
    return {
      unchanged: false,
      ...(look.frameHash ? { frameHash: look.frameHash } : {}),
      choice,
      ...(score !== undefined ? { score } : {}),
      ...(ans?.confidence !== undefined ? { confidence: ans.confidence } : {}),
      ...(probability !== undefined ? { probability } : {}),
      model: res.model,
      dialect: res.dialect,
      locality: res.locality,
      ...(stale ? { stale: true as const } : {}),
      timings,
    }
  }

  /**
   * Fast mid-batch `step_done?` / `plan_stale?` check between planned batch steps. Runs text-only AX diff first,
   * attaching a screenshot only when `visual: true` is requested.
   */
  async checkBatchGuard(
    caller: Caller,
    options: {
      window: number
      goal?: string
      completedStep: { index: number; tool: string; summary: string; effect?: string }
      nextStep: { index: number; tool: string; summary: string }
      previousAx?: string
      visual?: boolean
      threshold?: number
      model?: string
      localOnly?: boolean
      timeoutMs?: number
      signal?: AbortSignal
    },
  ): Promise<BatchGuardCheck> {
    const decision = this.registry.decision
    if (!decision?.configured) {
      throw new ScreenRefusal('decision_unavailable', 'batch guard requires a configured decision model endpoint', { retryable: false, detail: { reason: 'unconfigured' } })
    }
    const threshold = options.threshold ?? 0.8
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      throw new ScreenRefusal('bad_request', 'guard.threshold must be a number in (0, 1]')
    }
    const info = await this.windowInfo(options.window)
    await this.authorize(caller, 'observe.ax', info)
    if (options.visual === true) await this.authorize(caller, 'observe.pixels', info)

    const observeStart = this.now()
    let axText = ''
    let lookResult: LookResult | undefined
    let image: DecisionImage | undefined
    const tasks: Promise<void>[] = [
      this.readAx({ window: info.window, agent: caller, fresh: true, maxBytes: 16 * 1024 }).then(r => { axText = r.text }),
    ]
    if (options.visual === true) {
      tasks.push(this.takeLook(caller, { window: info.window }, undefined, { trackFrameHash: false }).then(async r => {
        lookResult = r
        image = await this.readImageForDecision(r.path)
      }))
    }
    await Promise.all(tasks)
    const observeMs = Math.max(0, this.now() - observeStart)
    // Snapshot the fence right after observation so late window_changed events from the step that just finished
    // do not falsely abort the batch, while changes arriving while inference is in flight still trip the fence.
    const fenceBefore = this.decisionFenceOf(info.window)

    let axDiff: { added: string[]; removed: string[]; unchanged: boolean } | undefined
    if (options.previousAx !== undefined) {
      const prevLines = new Set(options.previousAx.split('\n').map(l => l.trim()).filter(Boolean))
      const currLines = axText.split('\n').map(l => l.trim()).filter(Boolean)
      const currSet = new Set(currLines)
      const added = currLines.filter(l => !prevLines.has(l)).slice(0, 40)
      const removed = [...prevLines].filter(l => !currSet.has(l)).slice(0, 40)
      axDiff = { added, removed, unchanged: added.length === 0 && removed.length === 0 }
    }

    const res = await decision.decide({
      ...(options.model ? { model: options.model } : {}),
      state: {
        window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
        ...(options.goal ? { goal: options.goal } : {}),
        completedStep: options.completedStep,
        nextStep: options.nextStep,
        ...(axDiff ? { axDiff } : {}),
        ax: axText.slice(0, 8192),
      },
      ...(image ? { images: [image] } : {}),
      questions: {
        step_done: {
          type: 'noul',
          instructions: `Did step ${options.completedStep.index} (${options.completedStep.summary}) leave the UI in a valid state so the planned batch can proceed to step ${options.nextStep.index} (${options.nextStep.summary})?`,
        },
        plan_stale: {
          type: 'noul',
          instructions: `Has the UI diverged (unexpected modal, error banner, wrong screen, or missing next target) such that running step ${options.nextStep.index} (${options.nextStep.summary}) would now be wrong or unsafe?`,
        },
      },
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }, { localOnly: this.isLocalOnlyDecision(info, options.localOnly), ...(options.signal ? { signal: options.signal } : {}) })

    const fenceStale = this.decisionFenceOf(info.window) !== fenceBefore
    const stepDone = res.answers.step_done?.noul
    const planStale = res.answers.plan_stale?.noul
    const stale = fenceStale || (planStale !== undefined && planStale >= threshold)
    const timings: DecisionTimings = { observeMs, decideMs: res.latencyMs }

    this.record('screen.batch_guard', caller, {
      actionClass: options.visual === true ? 'observe.pixels' : 'observe.ax',
      ...(info.bundle ? { bundle: info.bundle } : {}),
      effect: 'ok',
      detail: {
        window: info.window,
        afterStep: options.completedStep.index,
        nextStep: options.nextStep.index,
        stale,
        ...(fenceStale ? { fenceStale: true } : {}),
        ...(stepDone !== undefined ? { stepDone } : {}),
        ...(planStale !== undefined ? { planStale } : {}),
        model: res.model,
        dialect: res.dialect,
        locality: res.locality,
        timings,
      },
    })

    return {
      afterStep: options.completedStep.index,
      nextStep: options.nextStep.index,
      window: info.window,
      ...(stepDone !== undefined ? { stepDone } : {}),
      ...(planStale !== undefined ? { planStale } : {}),
      stale,
      ...(fenceStale ? { fenceStale: true as const } : {}),
      threshold,
      model: res.model,
      dialect: res.dialect,
      locality: res.locality,
      ...(lookResult?.frameHash ? { frameHash: lookResult.frameHash } : {}),
      ...(lookResult?.unchanged !== undefined ? { unchanged: lookResult.unchanged } : {}),
      ...(res.usage ? { usage: res.usage } : {}),
      timings,
      axText,
    }
  }
}
