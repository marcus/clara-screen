/** drive: the micro-loop that looks, decides and acts until a goal is met or it has to hand back. */
import type { DecisionAnswer, DecisionDialect, DecisionImage, DecisionLocality, DecisionQuestion, DecisionUsage } from '../capabilities/decision-backend.ts'
import type { ActResult } from '../capabilities/types.ts'
import type { ActionClass } from '../policy/index.ts'
import { ScreenRefusal } from '../types.ts'
import type { Caller, Point } from '../types.ts'
import { SPARSE_AX_THRESHOLD } from './session-decision.ts'
import { pause, unidentified } from './session-support.ts'
import type { DriveEscalationReason, DriveOptions, DriveResult, DriveStepRecord } from './session-types.ts'
import { SessionVerify } from './session-verify.ts'

const DRIVE_DEFAULT_MAX_STEPS = 8
const DRIVE_MAX_STEPS_LIMIT = 25
const DRIVE_DEFAULT_SETTLE_MS = 120
const DRIVE_MAX_SETTLE_MS = 2000

export abstract class SessionDrive extends SessionVerify {
  /**
   * Bounded decision-model micro-loop (`desktop_drive`): executes short step-capped navigation sub-goals using one
   * batched forward pass per step (`status` + `action` + `target_ref`), with sparse-AX auto-OCR fallback, frame-hash
   * progress checks, generation fencing, and immediate escalation on `needs_text`, `blocked`, `low_confidence`, or
   * `no_progress`.
   */
  async drive(caller: Caller, options: DriveOptions): Promise<DriveResult> {
    const started = this.now()
    if (typeof options.goal !== 'string' || !options.goal.trim()) {
      throw new ScreenRefusal('bad_request', 'drive needs a non-empty goal string')
    }
    const maxSteps = options.maxSteps ?? DRIVE_DEFAULT_MAX_STEPS
    if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > DRIVE_MAX_STEPS_LIMIT) {
      throw new ScreenRefusal('bad_request', `maxSteps must be an integer between 1 and ${DRIVE_MAX_STEPS_LIMIT}`)
    }
    const threshold = options.threshold ?? 0.8
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      throw new ScreenRefusal('bad_request', 'threshold must be a number in (0, 1]')
    }
    const settleMs = options.settleMs ?? DRIVE_DEFAULT_SETTLE_MS
    if (!Number.isFinite(settleMs) || settleMs < 0 || settleMs > DRIVE_MAX_SETTLE_MS) {
      throw new ScreenRefusal('bad_request', `settleMs must be between 0 and ${DRIVE_MAX_SETTLE_MS}`)
    }

    const decision = this.registry.decision
    if (!decision?.configured) {
      throw new ScreenRefusal('decision_unavailable', 'no decision model endpoint is configured', { retryable: false, detail: { reason: 'unconfigured' } })
    }
    const health = await decision.health()
    if (!health.available) {
      throw new ScreenRefusal('decision_unavailable', `decision model is not reachable (${health.reason ?? 'unknown'})`, { retryable: true, detail: { reason: health.reason ?? 'unavailable' } })
    }

    this.refuseStopped(caller)
    const info = await this.windowInfo(options.window)
    const approved = new Set<ActionClass>()
    await this.authorize(caller, 'observe.ax', info, undefined, undefined, approved)
    await this.authorize(caller, this.actClass(info, false), info, undefined, undefined, approved)

    const supportsImages = health.detail?.supportsImages !== false
    const shotMode: 'always' | 'never' | 'auto' = options.includeShot === true ? 'always' : options.includeShot === false ? 'never' : 'auto'
    if (shotMode === 'always') {
      if (!supportsImages) {
        throw new ScreenRefusal('decision_unavailable', 'includeShot: true requires a decision endpoint that supports images', { retryable: false, detail: { reason: 'images_unsupported' } })
      }
      await this.authorize(caller, 'observe.pixels', info, undefined, undefined, approved)
    }
    const pixelsAllowed = approved.has('observe.pixels') || this.policy.evaluate({
      caller, actionClass: 'observe.pixels',
      ...(info.bundle ? { bundle: info.bundle } : {}), ...unidentified(info), ...(info.systemChrome ? { systemChrome: true } : {}), userActive: false,
    }).effect === 'allow'
    if (shotMode === 'auto' && pixelsAllowed) approved.add('observe.pixels')
    const canAttachShot = shotMode !== 'never' && supportsImages && pixelsAllowed

    const stopHeard = this.stopWatch(caller)
    const lease = await this.lease(caller, info.window)
    const steps: DriveStepRecord[] = []
    let stepsExecuted = 0
    let totalObserveMs = 0
    let totalDecideMs = 0
    let totalActMs = 0
    let inputTokens = 0
    let outputTokens = 0
    let sawUsage = false
    let lastModel: string | undefined
    let lastDialect: DecisionDialect | undefined
    let lastLocality: DecisionLocality | undefined
    let lastAx = ''
    let lastFrameHash: string | undefined
    let noProgressCount = 0

    let audited = false
    const finish = (
      outcome: DriveResult['outcome'],
      escalationReason?: DriveEscalationReason,
      escalationDetail?: Record<string, unknown>,
    ): DriveResult => {
      audited = true
      const totalMs = Math.max(0, this.now() - started)
      const usage: DecisionUsage | undefined = sawUsage ? { inputTokens, ...(outputTokens > 0 ? { outputTokens } : {}) } : undefined
      this.record('screen.drive', caller, {
        actionClass: this.actClass(info, false),
        ...(info.bundle ? { bundle: info.bundle } : {}),
        effect: outcome === 'done' ? 'ok' : 'refused',
        ...(escalationReason ? { reason: escalationReason } : {}),
        detail: {
          window: info.window, outcome, stepsExecuted,
          ...(lastModel ? { model: lastModel, dialect: lastDialect, locality: lastLocality } : {}),
          totalMs, totalObserveMs, totalDecideMs, totalActMs,
          ...(usage ? { usage } : {}),
        },
      })
      return {
        ok: outcome === 'done',
        outcome,
        ...(escalationReason ? { escalationReason } : {}),
        ...(escalationDetail ? { escalationDetail } : {}),
        window: info.window,
        goal: options.goal,
        ...(lastModel ? { model: lastModel, dialect: lastDialect, locality: lastLocality } : {}),
        stepsExecuted,
        steps,
        totalMs,
        totalObserveMs,
        totalDecideMs,
        totalActMs,
        ...(usage ? { usage } : {}),
      }
    }

    try {
      // Allow up to `maxSteps` executed actions plus one final observation/check pass after step `maxSteps` to confirm `done`.
      for (let step = 0; step <= maxSteps; step++) {
        let staleRetries = 0
        for (;;) {
          if (options.signal?.aborted) return finish('cancelled')
          const stopped = stopHeard(false)
          if (stopped) return finish('escalated', 'blocker', { code: stopped.code, message: stopped.message })

          const observeStart = this.now()
          let axText = ''
          let image: DecisionImage | undefined
          let frameHash: string | undefined
          let unchanged: boolean | undefined

          const obsTasks: Promise<void>[] = [
            this.readAx({ window: info.window, agent: caller, fresh: true, maxBytes: 24 * 1024 }).then(r => { axText = r.text }),
          ]
          if (shotMode === 'always') {
            obsTasks.push(this.takeLook(caller, { window: info.window, annotate: true }, undefined, { approved, trackFrameHash: false }).then(async r => {
              frameHash = r.frameHash
              if (lastFrameHash !== undefined && frameHash !== undefined) unchanged = frameHash === lastFrameHash
              image = await this.readImageForDecision(r.path)
            }))
          }
          await Promise.all(obsTasks)

          const { candidates: axCandidates, elements } = this.splitAxForDecision(axText, 250)
          const ocrPoints = new Map<string, Point>()
          let ocrFallback = false
          let ocrCached: boolean | undefined
          const candidates: { ref: string; short: string; line: string }[] = [...axCandidates]
          const sparseAx = axCandidates.length < SPARSE_AX_THRESHOLD
          if (shotMode !== 'never' && sparseAx && pixelsAllowed && info.window >= 0) {
            if (!frameHash) {
              try {
                const look = await this.takeLook(caller, { window: info.window, ...(canAttachShot ? { annotate: true } : {}) }, undefined, { approved, trackFrameHash: false })
                frameHash = look.frameHash
                if (lastFrameHash !== undefined && frameHash !== undefined) unchanged = frameHash === lastFrameHash
                if (canAttachShot && !image) image = await this.readImageForDecision(look.path)
              } catch { /* proceed with uncached OCR if look fails */ }
            }
            const ocr = await this.sparseOcrCandidates(caller, info, axCandidates.length, frameHash, Math.max(0, 250 - candidates.length))
            if (ocr && ocr.candidates.length > 0) {
              ocrFallback = true
              ocrCached = ocr.cached
              for (const c of ocr.candidates) {
                candidates.push({ ref: c.ref, short: c.line.slice(0, 96), line: c.line })
                elements.push(c.line.slice(0, 120))
                ocrPoints.set(c.ref, c.point)
              }
            }
          }
          let observeMs = Math.max(0, this.now() - observeStart)
          totalObserveMs += observeMs

          if (step > 0 && staleRetries === 0) {
            const stateUnchanged = axText === lastAx && (frameHash === undefined || frameHash === lastFrameHash)
            noProgressCount = stateUnchanged ? noProgressCount + 1 : 0
            if (noProgressCount >= 2) {
              return finish('escalated', 'no_progress', { step, message: 'two consecutive actions produced no observable AX or frame change' })
            }
          }

          const targetCriteria: Record<string, string> = {}
          for (const c of candidates) targetCriteria[c.ref] = c.short
          targetCriteria.none = 'No element needs to be clicked (goal is done, blocked, or action is scroll/back)'

          const questions: Record<string, DecisionQuestion> = {
            status: {
              type: 'choice',
              instructions: `Evaluate progress toward the goal: "${options.goal}". Choose "done" if already achieved, "continue" if another navigation action is needed, "needs_text" if free-form text entry is required, "blocked" if an unexpected dialog/error/login blocks progress, or "impossible" if unreachable.`,
              criteria: {
                done: 'The goal has been achieved on screen right now',
                continue: 'More navigation actions are needed to achieve the goal',
                needs_text: 'Achieving the goal requires typing or authoring text into a field',
                blocked: 'An unexpected modal, error banner, permission prompt, or login blocks progress',
                impossible: 'The goal cannot be reached from this window',
              },
            },
            action: {
              type: 'choice',
              instructions: `Choose the single next navigation action toward "${options.goal}", or "none" if status is not "continue".`,
              criteria: {
                click: 'Click or press the chosen target_ref element',
                scroll_down: 'Scroll down in the window to reveal more elements',
                scroll_up: 'Scroll up in the window to reveal earlier elements',
                back: 'Press Escape to dismiss a popover or navigate back',
                none: 'No action needed',
              },
            },
            ...(candidates.length > 0 ? {
              target_ref: {
                type: 'choice',
                instructions: 'If action is "click" (or status is "needs_text"), select the element ref to act on; if multiple valid uncompleted elements apply, deterministically pick the FIRST one in goal order. Otherwise choose "none".',
                criteria: targetCriteria,
              },
            } : {}),
          }

          const statePayload: Record<string, unknown> = {
            window: { window: info.window, ...(info.app ? { app: info.app } : {}), ...(info.title ? { title: info.title } : {}) },
            goal: options.goal,
            step,
            maxSteps,
            ...(steps.length > 0 ? { history: steps.slice(-6).map(s => ({ step: s.step, action: s.action, ...(s.targetRef ? { targetRef: s.targetRef } : {}), ...(s.effect ? { effect: s.effect } : {}) })) } : {}),
            ...(elements.length > 0 ? { elements } : {}),
            ...(ocrFallback ? { ocrFallback: true } : {}),
          }

          const stepFenceBefore = this.decisionFenceOf(info.window)
          const callDecision = async (attachedImage?: DecisionImage) => {
            const res = await decision.decide({
              ...(options.model ? { model: options.model } : {}),
              state: statePayload,
              ...(attachedImage ? { images: [attachedImage] } : {}),
              questions,
              ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            }, { localOnly: this.isLocalOnlyDecision(info, options.localOnly), ...(options.signal ? { signal: options.signal } : {}) })
            totalDecideMs += res.latencyMs
            lastModel = res.model
            lastDialect = res.dialect
            lastLocality = res.locality
            if (res.usage) {
              sawUsage = true
              inputTokens += res.usage.inputTokens ?? 0
              outputTokens += res.usage.outputTokens ?? 0
            }
            return { res, fenceMoved: this.decisionFenceOf(info.window) !== stepFenceBefore }
          }

          const scoreOf = (ans?: DecisionAnswer): { choice: string; score?: number } => {
            const choice = ans?.choice ?? 'none'
            const probs = ans?.probabilities && !Array.isArray(ans.probabilities) ? ans.probabilities : undefined
            return { choice, score: probs?.[choice] ?? ans?.confidence }
          }

          let { res, fenceMoved } = await callDecision(image)
          let stepDecideMs = res.latencyMs
          let visualRetry = false

          const evalConfidence = (r: typeof res) => {
            const st = scoreOf(r.answers.status)
            const actChoice = scoreOf(r.answers.action)
            const tgt = scoreOf(r.answers.target_ref)
            const validTarget = tgt.choice !== 'none' && candidates.some(c => c.ref === tgt.choice)
            const lowStatus = st.choice === 'continue' && (st.score === undefined || st.score < threshold)
            const lowDone = st.choice === 'done' && (st.score === undefined || st.score < threshold)
            const lowAction = st.choice === 'continue' && (actChoice.choice === 'none' || actChoice.score === undefined || actChoice.score < threshold)
            const lowTarget = st.choice === 'continue' && actChoice.choice === 'click' && (!validTarget || tgt.score === undefined || tgt.score < threshold)
            return { st, actChoice, tgt, validTarget, lowConf: lowStatus || lowDone || lowAction || lowTarget }
          }

          let evaluated = evalConfidence(res)
          // In adaptive mode (includeShot omitted), if fast text-only AX had low confidence, retry this single step once with an annotated screenshot before escalating.
          if (!fenceMoved && evaluated.lowConf && shotMode === 'auto' && !image && canAttachShot) {
            const retryObsStart = this.now()
            try {
              const look = await this.takeLook(caller, { window: info.window, annotate: true }, undefined, { approved, trackFrameHash: false })
              frameHash = look.frameHash
              if (lastFrameHash !== undefined && frameHash !== undefined) unchanged = frameHash === lastFrameHash
              image = await this.readImageForDecision(look.path)
            } catch { /* keep original text-only verdict */ }
            const extraObsMs = Math.max(0, this.now() - retryObsStart)
            observeMs += extraObsMs
            totalObserveMs += extraObsMs
            if (image) {
              visualRetry = true
              const retried = await callDecision(image)
              res = retried.res
              fenceMoved = retried.fenceMoved
              stepDecideMs += res.latencyMs
              evaluated = evalConfidence(res)
            }
          }

          if (fenceMoved) {
            if (options.signal?.aborted) return finish('cancelled')
            const stopNow = stopHeard(false)
            if (stopNow) return finish('escalated', 'blocker', { code: stopNow.code, message: stopNow.message })
            if (staleRetries < 1) {
              staleRetries += 1
              continue
            }
            const { st, actChoice, tgt, validTarget } = evaluated
            const targetSource: 'ax' | 'ocr' | undefined = validTarget ? (ocrPoints.has(tgt.choice) ? 'ocr' : 'ax') : undefined
            steps.push({
              step, status: st.choice, ...(st.score !== undefined ? { statusScore: st.score } : {}),
              action: actChoice.choice, ...(actChoice.score !== undefined ? { actionScore: actChoice.score } : {}),
              ...(validTarget ? { targetRef: tgt.choice, targetSource } : {}), ...(tgt.score !== undefined ? { targetScore: tgt.score } : {}),
              executed: false, ...(frameHash ? { frameHash } : {}), ...(unchanged !== undefined ? { unchanged } : {}),
              ...(image ? { shotUsed: true } : {}), ...(visualRetry ? { visualRetry: true } : {}),
              ...(ocrFallback ? { ocrFallback: true, ...(ocrCached !== undefined ? { ocrCached } : {}) } : {}),
              timings: { observeMs, decideMs: stepDecideMs },
            })
            return finish('escalated', 'stale_decision', { step, message: 'window changed or stopped while decision call was in flight' })
          }

          const { st, actChoice, tgt, validTarget } = evaluated
          const targetSource: 'ax' | 'ocr' | undefined = validTarget ? (ocrPoints.has(tgt.choice) ? 'ocr' : 'ax') : undefined

          const record: DriveStepRecord = {
            step,
            status: st.choice,
            ...(st.score !== undefined ? { statusScore: st.score } : {}),
            action: actChoice.choice,
            ...(actChoice.score !== undefined ? { actionScore: actChoice.score } : {}),
            ...(validTarget ? { targetRef: tgt.choice, targetSource } : {}),
            ...(tgt.score !== undefined ? { targetScore: tgt.score } : {}),
            executed: false,
            ...(frameHash ? { frameHash } : {}),
            ...(unchanged !== undefined ? { unchanged } : {}),
            ...(image ? { shotUsed: true } : {}),
            ...(visualRetry ? { visualRetry: true } : {}),
            ...(ocrFallback ? { ocrFallback: true, ...(ocrCached !== undefined ? { ocrCached } : {}) } : {}),
            timings: { observeMs, decideMs: stepDecideMs },
          }
          steps.push(record)

          if (st.choice === 'done' && st.score !== undefined && st.score >= threshold) {
            return finish('done')
          }
          if (st.choice === 'needs_text' || st.choice === 'blocked' || st.choice === 'impossible') {
            return finish('escalated', st.choice, {
              step,
              ...(validTarget ? { targetRef: tgt.choice, targetSource } : {}),
              ...(st.score !== undefined ? { score: st.score } : {}),
            })
          }
          if (step === maxSteps) {
            return finish('max_steps')
          }
          if (st.choice !== 'continue' || st.score === undefined || st.score < threshold) {
            return finish('escalated', 'low_confidence', { step, field: 'status', choice: st.choice, score: st.score, threshold })
          }
          if (actChoice.choice === 'none' || actChoice.score === undefined || actChoice.score < threshold) {
            return finish('escalated', 'low_confidence', { step, field: 'action', choice: actChoice.choice, score: actChoice.score, threshold })
          }
          if (actChoice.choice === 'click' && (!validTarget || tgt.score === undefined || tgt.score < threshold)) {
            return finish('escalated', 'low_confidence', { step, field: 'target_ref', choice: tgt.choice, score: tgt.score, threshold })
          }

          const actStart = this.now()
          try {
            let actRes: ActResult
            if (actChoice.choice === 'click') {
              const ocrPoint = ocrPoints.get(tgt.choice)
              actRes = await this.act(caller, {
                act: 'click',
                window: info.window,
                target: ocrPoint ? { point: ocrPoint } : { ref: tgt.choice },
                method: ocrPoint ? 'event' : 'auto',
              })
            } else if (actChoice.choice === 'scroll_down' || actChoice.choice === 'scroll_up') {
              actRes = await this.act(caller, {
                act: 'scroll',
                window: info.window,
                dx: 0,
                dy: actChoice.choice === 'scroll_down' ? 5 : -5,
                method: 'event',
              })
            } else if (actChoice.choice === 'back') {
              actRes = await this.act(caller, {
                act: 'keys',
                window: info.window,
                keys: ['escape'],
                method: 'auto',
              })
            } else {
              return finish('escalated', 'low_confidence', { step, field: 'action', choice: actChoice.choice })
            }
            const dispatchMs = Math.max(0, this.now() - actStart)
            totalActMs += dispatchMs
            record.executed = true
            record.methodUsed = actRes.methodUsed
            record.effect = actRes.effect
            record.timings.dispatchMs = dispatchMs
            stepsExecuted += 1

            if (actRes.blockedBy) {
              return finish('escalated', 'blocker', { step, blockedBy: actRes.blockedBy })
            }
          } catch (error) {
            const dispatchMs = Math.max(0, this.now() - actStart)
            totalActMs += dispatchMs
            record.timings.dispatchMs = dispatchMs
            const refusal = error instanceof ScreenRefusal ? error.toJSON() : { code: 'failed', message: error instanceof Error ? error.message : String(error) }
            const reason: DriveEscalationReason = error instanceof ScreenRefusal && ['stopped', 'user_active', 'locked', 'dialog_open'].includes(error.code) ? 'blocker' : 'action_failed'
            return finish('escalated', reason, { step, error: refusal })
          }

          lastAx = axText
          if (frameHash) lastFrameHash = frameHash
          if (settleMs > 0) {
            const appStart = this.now()
            await pause(settleMs, options.signal)
            record.timings.appResponseMs = Math.max(0, this.now() - appStart)
          }
          break
        }
      }
      return finish('max_steps')
    } catch (error) {
      if (options.signal?.aborted) return finish('cancelled')
      if (!audited) {
        this.record('screen.drive', caller, {
          actionClass: this.actClass(info, false),
          ...(info.bundle ? { bundle: info.bundle } : {}),
          effect: 'refused',
          reason: error instanceof ScreenRefusal ? error.code : 'failed',
          detail: { window: info.window, stepsExecuted, totalMs: Math.max(0, this.now() - started), totalObserveMs, totalDecideMs, totalActMs },
        })
      }
      throw error
    } finally {
      if (stepsExecuted === 0) await this.giveBack(caller, lease)
    }
  }
}
