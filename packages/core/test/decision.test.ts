import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CapabilityRegistry, DecisionBackend, DesktopSession, PolicyEngine, ScreenRefusal,
  inferDecisionDialect,
} from '../src/index.ts'
import type { AuditEntry, AuditSink, Caller, HelperEvent, HelperPort, HelperReply, HelperState } from '../src/index.ts'
import { callTool, createRuntime, stopHolds } from '../../cli/src/mcp.ts'
import { toolCall } from '../../cli/src/cli.ts'

// Minimal valid 1x1 PNG bytes (two distinct pixel payloads for frameHash tests).
const PNG_A = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const PNG_B = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

const ALICE: Caller = { id: 'alice', name: 'Alice' }

async function withMockHttp(handler: (req: { url: string; headers: Record<string, string | string[] | undefined>; body: string }) => { status?: number; headers?: Record<string, string>; body: unknown } | Promise<{ status?: number; headers?: Record<string, string>; body: unknown }>) {
  const seen: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', async () => {
      const entry = { url: req.url ?? '/', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }
      seen.push(entry)
      try {
        const reply = await handler(entry)
        res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...(reply.headers ?? {}) })
        res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(error) } }))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

class FakeHelper implements HelperPort {
  treeText = 'e1 AXWindow "Settings"\n  e2 AXButton "More" (10,10 60x24)\n  e3 AXButton "More" (10,50 60x24)\n  e4 AXButton "Gear" (200,10 24x24)'
  bundle = 'com.example.demo'
  shotPath: string
  pressed: string[] = []
  acts: Record<string, unknown>[] = []
  ocrLines: [string, number, number, number, number][] = []
  readTextCalls = 0
  captureCalls = 0
  onAct?: (params: Record<string, unknown>) => void
  private listeners = new Set<(event: HelperEvent) => void>()

  constructor(shotPath: string) { this.shotPath = shotPath }
  state(): HelperState { return { connected: true, socket: 'fake', hello: { protocol_version: 2, helper_version: '0.7.0', armed: true, grants: { ax: true, screen: true } } } }
  async connect(): Promise<boolean> { return true }
  async close(): Promise<void> {}
  onEvent(listener: (event: HelperEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  emit(event: HelperEvent): void { for (const fn of this.listeners) fn(event) }

  async request(op: string, params: Record<string, unknown> = {}): Promise<HelperReply> {
    if (op === 'hello') return { ok: true, protocol_version: 2, helper_version: '0.7.0', armed: true, grants: { ax: true, screen: true } }
    if (op === 'windows') {
      return {
        ok: true,
        windows: [{ window: 11, pid: 42, bundle: this.bundle, app: 'Demo', title: 'Settings', frame: { x: 0, y: 0, width: 800, height: 600 }, on_screen: true, generation: 1 }],
      }
    }
    if (op === 'window_info') {
      return {
        ok: true,
        window: { window: 11, pid: 42, bundle: this.bundle, app: 'Demo', title: 'Settings', frame: { x: 0, y: 0, width: 800, height: 600 }, on_screen: true, generation: 1 },
      }
    }
    if (op === 'ax_tree') {
      return { ok: true, window: 11, text: this.treeText, generation: 1 }
    }
    if (op === 'capture') {
      this.captureCalls += 1
      return {
        ok: true,
        window: 11,
        path: this.shotPath,
        frame: { x: 0, y: 0, width: 800, height: 600 },
        size: { width: 800, height: 600 },
        scale: 1,
        generation: 1,
        ...(params.annotate ? { ax: this.treeText } : {}),
      }
    }
    if (op === 'read_text') {
      this.readTextCalls += 1
      return {
        ok: true,
        window: 11,
        rect: { x: 0, y: 0, width: 800, height: 600 },
        scale: 1,
        lines: this.ocrLines,
        generation: 1,
      }
    }
    if (op === 'act') {
      this.acts.push(params)
      const target = params.target as { ref?: string } | undefined
      if (target?.ref) this.pressed.push(target.ref)
      this.onAct?.(params)
      return { ok: true, method_used: params.method === 'event' ? 'event' : 'ax', effect: 'changed', input_sent: true }
    }
    if (op === 'lease_set' || op === 'lease_clear') return { ok: true }
    return { ok: true }
  }
}

test('DecisionBackend speaks systemone and direct Google Decisions dialects cleanly', async () => {
  assert.equal(inferDecisionDialect('http://127.0.0.1:4110/v1/systemone'), 'systemone')
  assert.equal(inferDecisionDialect('https://generativelanguage.googleapis.com/v1beta/decisions'), 'google')

  const mock = await withMockHttp(req => {
    if (req.url === '/v1/systemone') {
      return {
        body: { model: 'systemone-gemini-2', answers: { done: { noul: 0.94, confidence: 0.97 } }, usage: { input_tokens: 120, output_tokens: 0 } },
      }
    }
    return {
      body: { answers: { pick: { choice: 'e3', probabilities: { e2: 0.05, e3: 0.95 }, confidence: 0.95 } }, usage: { total_input_tokens: 88, total_output_tokens: 0 } },
    }
  })
  try {
    // Loopback systemone endpoints default to hosted unless locality: 'local' is configured explicitly.
    const sys = new DecisionBackend({
      endpoint: { url: `${mock.url}/v1/systemone`, model: 'systemone-gemini-2', apiKey: 'gw-secret' },
    })
    const r1 = await sys.decide({
      state: { title: 'Settings' },
      images: [{ mimeType: 'image/png', data: PNG_A }],
      questions: { done: { type: 'noul', instructions: 'Is the modal closed?' } },
    })
    assert.deepEqual([r1.model, r1.dialect, r1.locality, r1.answers.done?.noul, r1.usage?.inputTokens], ['systemone-gemini-2', 'systemone', 'hosted', 0.94, 120])
    assert.equal(mock.seen[0]!.headers.authorization, 'Bearer gw-secret')
    const sysBody = JSON.parse(mock.seen[0]!.body)
    assert.ok(sysBody.images[0].startsWith('data:image/png;base64,'))

    // Explicit locality: 'local' is required for a single loopback endpoint to satisfy localOnly.
    await assert.rejects(
      sys.decide({ state: 'x', questions: { done: { type: 'noul', instructions: 'Local?' } } }, { localOnly: true }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'decision_unavailable' && e.detail?.reason === 'local_only',
    )

    const goog = new DecisionBackend({
      endpoint: { url: `${mock.url}/v1beta/decisions`, dialect: 'google', model: 'gemini-decision-2', apiKey: 'ai-key' },
    })
    const r2 = await goog.decide({
      state: 'Window outline',
      images: [{ mimeType: 'image/png', data: PNG_A }],
      questions: { pick: { type: 'choice', instructions: 'Pick target', criteria: { e2: 'Top More', e3: 'Bottom More' } } },
    })
    assert.deepEqual([r2.model, r2.dialect, r2.answers.pick?.choice, r2.usage?.inputTokens], ['gemini-decision-2', 'google', 'e3', 88])
    assert.equal(mock.seen[1]!.headers['x-goog-api-key'], 'ai-key')
    const gBody = JSON.parse(mock.seen[1]!.body)
    assert.deepEqual(gBody.input.map((p: { type: string }) => p.type), ['text', 'image'])
    assert.equal(gBody.input[1].mime_type, 'image/png')
  } finally {
    await mock.close()
  }
})

test('DecisionBackend enforces validation, text-only guard, localOnly routing, and circuit breaker', async () => {
  let failNext = true
  let clock = 1000
  const mock = await withMockHttp(req => {
    if (failNext) return { status: 503, body: { error: { message: 'busy' } } }
    return { body: { model: 'local-decision', answers: { ok: { noul: 0.9 } } } }
  })
  try {
    const backend = new DecisionBackend({
      endpoint: { url: `${mock.url}/v1/systemone`, model: 'systemone-gemini-2', supportsImages: false },
      localEndpoint: { url: `${mock.url}/v1/systemone`, model: 'local-decision', locality: 'local', requirementsHeader: 'X-Decision-Requirements' },
      cooldownMs: 5000,
      now: () => clock,
    })
    await assert.rejects(
      backend.decide({ state: 'x', images: [{ mimeType: 'image/png', data: PNG_A }], questions: { ok: { type: 'noul', instructions: 'Test?' } } }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && e.detail?.reason === 'images_unsupported',
    )
    await assert.rejects(
      backend.decide({ state: 'x', questions: { ok: { type: 'choice', instructions: 'Pick', criteria: { only_one: 'One' } } } }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request',
    )

    // 503 trips breaker; second call fails fast without hitting server; force health resets breaker.
    await assert.rejects(
      backend.decide({ state: 'x', questions: { ok: { type: 'noul', instructions: 'Check?' } } }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'decision_unavailable',
    )
    const callsAfterTrip = mock.seen.length
    await assert.rejects(
      backend.decide({ state: 'x', questions: { ok: { type: 'noul', instructions: 'Check?' } } }),
      (e: unknown) => e instanceof ScreenRefusal && e.detail?.reason === 'circuit_open',
    )
    assert.equal(mock.seen.length, callsAfterTrip)

    failNext = false
    const forced = await backend.health({ force: true })
    assert.equal(forced.available, true)

    // localOnly routes to localEndpoint and sends configured requirementsHeader.
    const localRes = await backend.decide({ state: 'x', questions: { ok: { type: 'noul', instructions: 'Local?' } } }, { localOnly: true })
    assert.equal(localRes.locality, 'local')
    assert.equal(mock.seen.at(-1)!.headers['x-decision-requirements'], '{"localOnly":true}')

    // Caller abort throws stopped without tripping the circuit breaker.
    const abortCtrl = new AbortController()
    abortCtrl.abort(new Error('caller cancelled'))
    await assert.rejects(
      backend.decide({ state: 'x', questions: { ok: { type: 'noul', instructions: 'Cancel?' } } }, { signal: abortCtrl.signal }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'stopped' && e.detail?.reason === 'aborted',
    )
    assert.equal((await backend.health()).available, true)

    // Stalled response body times out cleanly with ScreenRefusal('timeout').
    const slowBodyServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{"answers":')
      // Intentionally leave body open until client aborts.
    })
    await new Promise<void>(resolve => slowBodyServer.listen(0, '127.0.0.1', resolve))
    const slowPort = (slowBodyServer.address() as AddressInfo).port
    try {
      const slowBackend = new DecisionBackend({ endpoint: { url: `http://127.0.0.1:${slowPort}/v1/systemone`, timeoutMs: 80 } })
      await assert.rejects(
        slowBackend.decide({ state: 'x', questions: { ok: { type: 'noul', instructions: 'Slow?' } } }),
        (e: unknown) => e instanceof ScreenRefusal && e.code === 'timeout' && e.detail?.reason === 'timeout',
      )
    } finally {
      slowBodyServer.closeAllConnections()
      await new Promise<void>(resolve => slowBodyServer.close(() => resolve()))
    }

    // Hosted-only backend refuses localOnly cleanly.
    const hostedOnly = new DecisionBackend({ endpoint: { url: `${mock.url}/v1beta/decisions`, dialect: 'google', apiKey: 'k' } })
    await assert.rejects(
      hostedOnly.decide({ state: 'x', questions: { ok: { type: 'noul', instructions: 'Local?' } } }, { localOnly: true }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'decision_unavailable' && e.detail?.reason === 'local_only',
    )
  } finally {
    await mock.close()
  }
})

test('DesktopSession frame-hash gating, desktop_decide, generation fence, disambiguation, and visual expect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-decision-'))
  const shotPath = join(dir, 'frame.png')
  writeFileSync(shotPath, PNG_A)
  const helper = new FakeHelper(shotPath)

  let visualProb = 0.2
  let pickChoice = 'e3'
  let pickConf: number | undefined = 0.94
  let triggerWindowChange = false
  let failTargetStatus: number | undefined
  const mock = await withMockHttp(req => {
    const body = JSON.parse(req.body) as { questions: Record<string, { type: string }> }
    if (triggerWindowChange) {
      triggerWindowChange = false
      helper.emit({ event: 'window_changed', window: 11 })
    }
    if (body.questions.target_ref) {
      if (failTargetStatus) return { status: failTargetStatus, body: { error: { message: 'service busy' } } }
      return {
        body: {
          model: 'systemone-gemini-2',
          answers: {
            target_ref: pickConf === undefined
              ? { choice: pickChoice }
              : { choice: pickChoice, probabilities: { [pickChoice]: pickConf }, confidence: pickConf },
          },
        },
      }
    }
    if (body.questions.condition_met) {
      return {
        body: {
          model: 'systemone-gemini-2',
          answers: {
            condition_met: { noul: visualProb, confidence: 0.96 },
            loading: { noul: 0.05 },
            error_visible: { noul: 0.02 },
          },
        },
      }
    }
    return { body: { model: 'systemone-gemini-2', answers: { q1: { noul: 0.88, confidence: 0.91 } }, usage: { input_tokens: 50, output_tokens: 0 } } }
  })

  try {
    const decision = new DecisionBackend({ endpoint: { url: `${mock.url}/v1/systemone`, model: 'systemone-gemini-2' } })
    const rt = await createRuntime({ helper, decisionBackend: decision, shotsPath: 'off' })

    // 1. Frame-hash change gating on look.
    const l1 = await rt.session.look(ALICE, { window: 11 })
    const l2 = await rt.session.look(ALICE, { window: 11 })
    assert.ok(l1.frameHash && l1.frameHash.length === 16)
    assert.equal(l1.unchanged, undefined)
    assert.equal(l2.frameHash, l1.frameHash)
    assert.equal(l2.unchanged, true)
    writeFileSync(shotPath, PNG_B)
    const l3 = await rt.session.look(ALICE, { window: 11 })
    assert.notEqual(l3.frameHash, l1.frameHash)
    assert.equal(l3.unchanged, false)

    // 2. Plumbing desktop_decide via MCP and CLI toolCall, read-only STOP_HOLDS.
    assert.equal(stopHolds('desktop_decide', {}), false)
    const cliCall = toolCall(['decide'], { window: '11', questions: '{"q1":{"type":"noul","instructions":"Ready?"}}', shot: true })
    assert.equal(cliCall.name, 'desktop_decide')
    assert.equal(cliCall.args.includeShot, true)
    const decided = await callTool(rt, 'desktop_decide', {
      window: 11,
      includeShot: true,
      questions: { q1: { type: 'noul', instructions: 'Is Settings open?' } },
    }) as { ok: boolean; model: string; answers: Record<string, { noul?: number }>; frameHash?: string; timings: { observeMs: number; decideMs: number } }
    assert.equal(decided.ok, true)
    assert.equal(decided.model, 'systemone-gemini-2')
    assert.equal(decided.answers.q1?.noul, 0.88)
    assert.ok(decided.frameHash)
    assert.equal(typeof decided.timings.decideMs, 'number')

    // 3. Generation fence marks stale when window changes mid-flight.
    triggerWindowChange = true
    const staleRes = await rt.session.decide(ALICE, { window: 11, questions: { q1: { type: 'noul', instructions: 'Still open?' } } })
    assert.equal(staleRes.stale, true)

    // 4. Automatic annotated-ref disambiguation on target_ambiguous ("More" matches e2 and e3).
    helper.pressed = []
    pickChoice = 'e3'
    pickConf = 0.94
    const clicked = await rt.session.intent(ALICE, { verb: 'click', window: 11, target: 'More' })
    assert.equal(clicked.ok, true)
    assert.deepEqual(helper.pressed, ['e3'])
    assert.equal(clicked.detail?.decision?.ref, 'e3')

    // Low confidence falls back cleanly to target_ambiguous without pressing anything.
    helper.pressed = []
    pickConf = 0.45
    const ambig = await rt.session.intent(ALICE, { verb: 'click', window: 11, target: 'More' })
    assert.equal(ambig.ok, false)
    assert.equal(ambig.error?.detail?.reason, 'target_ambiguous')
    assert.deepEqual(helper.pressed, [])

    // Missing probabilities and confidence must NOT be treated as full confidence (never clicks).
    helper.pressed = []
    pickConf = undefined
    const noProbAmbig = await rt.session.intent(ALICE, { verb: 'click', window: 11, target: 'More' })
    assert.equal(noProbAmbig.ok, false)
    assert.equal(noProbAmbig.error?.detail?.reason, 'target_ambiguous')
    assert.deepEqual(helper.pressed, [])
    const noProbDecision = await rt.session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'the trash icon' } })
    assert.equal(noProbDecision.ok, false)
    assert.equal(noProbDecision.error?.detail?.reason, 'decision_no_match')
    assert.deepEqual(helper.pressed, [])

    // decisionThreshold applies to auto-mode ambiguous target disambiguation too.
    helper.pressed = []
    pickChoice = 'e3'
    pickConf = 0.94
    const highThresh = await rt.session.intent(ALICE, { verb: 'click', window: 11, target: 'More', decisionThreshold: 0.98 })
    assert.equal(highThresh.ok, false)
    assert.equal(highThresh.error?.detail?.reason, 'target_ambiguous')
    assert.deepEqual(helper.pressed, [])

    // 5. Explicit strategy: 'decision' resolves descriptive target and clicks via background AX.
    helper.pressed = []
    pickChoice = 'e4'
    pickConf = 0.92
    const strat = await rt.session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'the settings gear icon' } })
    assert.equal(strat.ok, true)
    assert.equal(strat.backendUsed, 'decision')
    assert.deepEqual(helper.pressed, ['e4'])

    // Decision-model 503 before any input is sent is unsent: expect does NOT run and retryable stays true.
    helper.pressed = []
    failTargetStatus = 503
    const unsent503 = await rt.session.intent(ALICE, {
      verb: 'click', window: 11, strategy: 'decision', target: { description: 'the settings gear icon' },
      expect: { window: { titleContains: 'Settings' }, waitMs: 0 },
    })
    failTargetStatus = undefined
    await decision.health({ force: true })
    assert.equal(unsent503.ok, false)
    assert.equal(unsent503.error?.code, 'decision_unavailable')
    assert.equal(unsent503.error?.retryable, true)
    assert.equal(unsent503.verification, undefined)
    assert.deepEqual(helper.pressed, [])

    // 6. Visual expect: verifies when noul >= threshold, deduplicates identical frames during waitMs polling,
    // and does NOT clobber the caller's lastFrameHash for subsequent looks.
    writeFileSync(shotPath, PNG_B)
    const beforeVisLook = await rt.session.look(ALICE, { window: 11 })
    visualProb = 0.15
    const callsBeforePoll = mock.seen.length
    const failedVis = await rt.session.intent(ALICE, {
      verb: 'click', window: 11, target: { ref: 'e4' },
      expect: { visual: { condition: 'Confirmation toast is visible', threshold: 0.75 }, waitMs: 120 },
    })
    assert.equal(failedVis.ok, false)
    assert.equal(failedVis.verification?.outcome, 'failed')
    // Identical frame bytes across waitMs poll iterations -> only ONE decision call made!
    assert.equal(mock.seen.length - callsBeforePoll, 1)

    visualProb = 0.93
    writeFileSync(shotPath, PNG_A)
    const okVis = await rt.session.intent(ALICE, {
      verb: 'click', window: 11, target: { ref: 'e4' },
      expect: { visual: { condition: 'Confirmation toast is visible', threshold: 0.75 }, waitMs: 0 },
    })
    assert.equal(okVis.ok, true)
    assert.equal(okVis.verification?.outcome, 'verified')
    assert.equal(okVis.verification?.visual?.probability, 0.93)
    // Caller's previous look saw PNG_B; internal expect.visual saw PNG_A, so caller's next look must still report unchanged: false.
    const afterVisLook = await rt.session.look(ALICE, { window: 11 })
    assert.notEqual(afterVisLook.frameHash, beforeVisLook.frameHash)
    assert.equal(afterVisLook.unchanged, false)

    // 7. OS predicate first: when deterministic window.closed fails, visual check does NOT call decision model.
    const callsBeforeOs = mock.seen.length
    const osFirst = await rt.session.intent(ALICE, {
      verb: 'click', window: 11, target: { ref: 'e4' },
      expect: { window: { closed: true }, visual: { condition: 'Anything' }, waitMs: 0 },
    })
    assert.equal(osFirst.ok, false)
    assert.equal(mock.seen.length, callsBeforeOs)

    // 8. decide() with includeAx: false and no screenshot checks observe.metadata policy and audits accurately;
    // includeShot: false with crop/annotate is refused.
    await assert.rejects(
      rt.session.decide(ALICE, { window: 11, includeShot: false, crop: { x: 0, y: 0, width: 10, height: 10 }, questions: { q1: { type: 'noul', instructions: 'Crop?' } } }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request',
    )
    const auditEvents: AuditEntry[] = []
    const audit: AuditSink = { record(entry) { auditEvents.push(entry) } }
    const metaReg = new CapabilityRegistry({ helper, decision })
    const metaSession = new DesktopSession({ registry: metaReg, audit })
    await metaSession.decide(ALICE, { window: 11, includeAx: false, questions: { q1: { type: 'noul', instructions: 'Metadata only?' } } })
    assert.equal(auditEvents.find(e => e.event === 'screen.decide')?.actionClass, 'observe.metadata')

    const denyMeta = new DesktopSession({
      registry: metaReg,
      policy: new PolicyEngine({
        defaultProfile: 'no_meta',
        profiles: {
          no_meta: {
            name: 'no_meta',
            effects: {
              'observe.metadata': 'deny',
              'observe.ax': 'allow',
              'observe.pixels': 'allow',
              'act.background': 'allow',
              'act.foreground': 'deny',
              'act.sensitive': 'deny',
            },
          },
        },
      }),
    })
    await assert.rejects(
      denyMeta.decide(ALICE, { window: 11, includeAx: false, questions: { q1: { type: 'noul', instructions: 'Denied?' } } }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'policy_denied',
    )

    // 9. Unconfigured strategy: 'decision' returns decision_unavailable.
    const bare = await createRuntime({ helper, shotsPath: 'off' })
    const noDec = await bare.session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'Gear' } })
    assert.equal(noDec.ok, false)
    assert.equal(noDec.error?.code, 'decision_unavailable')
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 2: sparse-AX auto-OCR with frame-hash cache, visual scroll_until, mid-batch plan_stale guard, and desktop_drive micro-loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-decision-p2-'))
  const shotPath = join(dir, 'frame.png')
  writeFileSync(shotPath, PNG_A)
  const helper = new FakeHelper(shotPath)

  let mode: 'ocr' | 'scroll' | 'guard' | 'drive' = 'ocr'
  let scrollSeq: { choice: string; score: number }[] = []
  let guardStaleProb = 0.05
  let drivePlan: { status: string; statusScore: number; action: string; actionScore: number; target: string; targetScore: number }[] = []
  let triggerFenceCount = 0

  const mock = await withMockHttp(req => {
    const body = JSON.parse(req.body) as { state: Record<string, unknown>; images?: string[]; questions: Record<string, { type: string; criteria?: Record<string, string> }> }
    if (triggerFenceCount > 0) {
      triggerFenceCount -= 1
      helper.emit({ event: 'window_changed', window: 11 })
    }
    if (mode === 'ocr' && body.questions.target_ref) {
      const choice = Object.keys(body.questions.target_ref.criteria ?? {}).includes('ocr_1') ? 'ocr_1' : 'e2'
      return { body: { model: 'systemone-gemini-2', answers: { target_ref: { choice, probabilities: { [choice]: 0.95 }, confidence: 0.95 } } } }
    }
    if (mode === 'scroll' && body.questions.scroll_state) {
      const next = scrollSeq.shift() ?? { choice: 'found', score: 0.94 }
      return { body: { model: 'systemone-gemini-2', answers: { scroll_state: { choice: next.choice, probabilities: { [next.choice]: next.score }, confidence: next.score } } } }
    }
    if (mode === 'guard' && body.questions.plan_stale) {
      return {
        body: {
          model: 'systemone-gemini-2',
          answers: {
            step_done: { noul: 1 - guardStaleProb, confidence: 0.92 },
            plan_stale: { noul: guardStaleProb, confidence: 0.92 },
          },
          usage: { input_tokens: 40, output_tokens: 0 },
        },
      }
    }
    if (mode === 'drive' && body.questions.status) {
      const next = drivePlan.shift() ?? { status: 'done', statusScore: 0.96, action: 'none', actionScore: 0.96, target: 'none', targetScore: 0.96 }
      return {
        body: {
          model: 'systemone-gemini-2',
          answers: {
            status: { choice: next.status, probabilities: { [next.status]: next.statusScore }, confidence: next.statusScore },
            action: { choice: next.action, probabilities: { [next.action]: next.actionScore }, confidence: next.actionScore },
            ...(body.questions.target_ref ? { target_ref: { choice: next.target, probabilities: { [next.target]: next.targetScore }, confidence: next.targetScore } } : {}),
          },
          usage: { input_tokens: 60, output_tokens: 0 },
        },
      }
    }
    return { body: { model: 'systemone-gemini-2', answers: {} } }
  })

  try {
    const decision = new DecisionBackend({ endpoint: { url: `${mock.url}/v1/systemone`, model: 'systemone-gemini-2' } })
    const rt = await createRuntime({ helper, decisionBackend: decision, shotsPath: 'off' })

    // 1. Sparse-AX auto-OCR (< 5 interactive lines, including empty canvas) + frame-hash OCR cache.
    mode = 'ocr'
    helper.treeText = 'e1 AXWindow "Canvas"'
    helper.ocrLines = [['Launch Demo', 100, 200, 120, 40], ['Cancel', 260, 200, 80, 40]]
    helper.acts = []
    helper.readTextCalls = 0
    const ocr1 = await rt.session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'Launch Demo button' } })
    assert.equal(ocr1.ok, true)
    assert.equal(helper.readTextCalls, 1)
    assert.equal(ocr1.detail?.decision?.ref, 'ocr_1')
    assert.equal(ocr1.detail?.decision?.source, 'ocr')
    assert.equal(ocr1.detail?.decision?.ocrFallback, true)
    assert.equal(ocr1.detail?.decision?.ocrCached, false)
    assert.deepEqual(ocr1.detail?.point, { x: 160, y: 220 })
    assert.deepEqual((helper.acts[0] as { target?: unknown }).target, { point: { x: 160, y: 220 } })

    // Same frameHash reuses cached OCR without calling helper read_text again.
    const ocr2 = await rt.session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'Launch Demo button' } })
    assert.equal(ocr2.ok, true)
    assert.equal(helper.readTextCalls, 1)
    assert.equal(ocr2.detail?.decision?.ocrCached, true)

    // Changing frame bytes invalidates the OCR cache.
    writeFileSync(shotPath, PNG_B)
    const ocr3 = await rt.session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'Launch Demo button' } })
    assert.equal(ocr3.ok, true)
    assert.equal(helper.readTextCalls, 2)
    assert.equal(ocr3.detail?.decision?.ocrCached, false)

    // Dense AX (>= 5 interactive lines) skips OCR fallback.
    helper.treeText = [
      'e1 AXWindow "Dense"',
      '  e2 AXButton "One" (10,10 60x20)',
      '  e3 AXButton "Two" (10,40 60x20)',
      '  e4 AXButton "Three" (10,70 60x20)',
      '  e5 AXButton "Four" (10,100 60x20)',
      '  e6 AXButton "Five" (10,130 60x20)',
    ].join('\n')
    const dense = await rt.session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'One' } })
    assert.equal(dense.ok, true)
    assert.equal(helper.readTextCalls, 2)
    assert.equal(dense.detail?.decision?.ocrFallback, undefined)

    // 2. Visual scroll_until: scrolls down, skips decision on unchanged frames, finds on frame change, and uses OS predicate first when targetText is present.
    mode = 'scroll'
    const scrollCli = toolCall(['intent', 'scroll_until'], { window: '11', visual: 'Dark Mode toggle' })
    assert.equal(scrollCli.name, 'desktop_intent')
    assert.equal(scrollCli.args.visual, 'Dark Mode toggle')

    let scrollCount = 0
    helper.onAct = params => {
      if (params.act === 'scroll') {
        scrollCount += 1
        if (scrollCount === 1) writeFileSync(shotPath, PNG_A)
      }
    }
    writeFileSync(shotPath, PNG_B)
    scrollSeq = [{ choice: 'scroll_down', score: 0.91 }, { choice: 'found', score: 0.95 }]
    const vScroll = await rt.session.intent(ALICE, { verb: 'scroll_until', window: 11, visual: 'Dark Mode toggle', maxSteps: 5 })
    assert.equal(vScroll.ok, true)
    assert.equal(vScroll.backendUsed, 'decision')
    assert.equal(vScroll.detail?.steps, 1)
    assert.equal(vScroll.detail?.decisionCalls, 2)

    // Identical frames stop scrolling with end_reached without extra decision calls.
    helper.onAct = undefined
    const callsBeforeStill = mock.seen.length
    scrollSeq = [{ choice: 'scroll_down', score: 0.92 }]
    const stuckScroll = await rt.session.intent(ALICE, { verb: 'scroll_until', window: 11, visual: 'Missing banner', maxSteps: 6 })
    assert.equal(stuckScroll.ok, false)
    assert.equal(stuckScroll.error?.detail?.reason, 'end_reached')
    assert.equal(mock.seen.length - callsBeforeStill, 1)

    // OS predicate first: when targetText is visible in AX, visual scroll_until succeeds with 0 decision calls.
    const callsBeforeAxScroll = mock.seen.length
    const axFirstScroll = await rt.session.intent(ALICE, { verb: 'scroll_until', window: 11, targetText: 'Three', visual: 'Three button' })
    assert.equal(axFirstScroll.ok, true)
    assert.equal(axFirstScroll.detail?.via, 'ax')
    assert.equal(mock.seen.length, callsBeforeAxScroll)

    // 3. Mid-batch plan_stale guard in desktop_batch: text-only by default, proceeds when fresh, aborts before step 1 when plan_stale >= threshold.
    await rt.session.release(ALICE, 11)
    mode = 'guard'
    const batchCli = toolCall(['batch'], { steps: '[{"tool":"desktop_act","args":{"act":"press","window":11,"target":"ref:e2"}}]', guard: '{"goal":"Save"}' })
    assert.equal(batchCli.name, 'desktop_batch')
    assert.deepEqual(batchCli.args.guard, { goal: 'Save' })

    helper.acts = []
    helper.captureCalls = 0
    guardStaleProb = 0.08
    const okBatch = await callTool(rt, 'desktop_batch', {
      guard: { goal: 'Click One then Two' },
      steps: [
        { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e2' } },
        { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } },
      ],
    }) as { ok: boolean; completed: number; guardChecks?: { planStale?: number; stale: boolean }[] }
    assert.equal(okBatch.ok, true)
    assert.equal(okBatch.completed, 2)
    assert.equal(okBatch.guardChecks?.length, 1)
    assert.equal(okBatch.guardChecks?.[0]?.stale, false)
    assert.equal(helper.captureCalls, 0, 'text-only batch guard must not take screenshots unless visual: true')

    helper.acts = []
    guardStaleProb = 0.91
    const staleBatch = await callTool(rt, 'desktop_batch', {
      guard: { goal: 'Click One then Two', threshold: 0.8 },
      steps: [
        { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e2' } },
        { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } },
      ],
    }) as { ok: boolean; stopped?: boolean; completed: number; results: unknown[]; error?: { detail?: { reason?: string; nextStep?: number } } }
    assert.equal(staleBatch.ok, false)
    assert.equal(staleBatch.stopped, true)
    assert.equal(staleBatch.completed, 1)
    assert.equal(staleBatch.results.length, 1)
    assert.equal(staleBatch.error?.detail?.reason, 'plan_stale')
    assert.equal(staleBatch.error?.detail?.nextStep, 1)
    assert.equal(helper.acts.length, 1, 'step 1 must not execute after plan_stale abort')

    // Batch guard without a configured decision backend fails fast before step 0.
    const unconfiguredRt = await createRuntime({ helper, shotsPath: 'off' })
    await assert.rejects(
      callTool(unconfiguredRt, 'desktop_batch', {
        guard: { goal: 'Safe run' },
        steps: [{ tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e2' } }],
      }),
      (e: unknown) => e instanceof ScreenRefusal && e.code === 'decision_unavailable',
    )
    await unconfiguredRt.session.close()

    // 4. Bounded decision micro-loop (desktop_drive + CLI + escalation paths).
    mode = 'drive'
    assert.equal(stopHolds('desktop_drive', {}), true)
    const driveCli = toolCall(['drive'], { window: '11', goal: 'Switch to Dark mode', 'max-steps': '6', 'no-shot': true })
    assert.equal(driveCli.name, 'desktop_drive')
    assert.equal(driveCli.args.maxSteps, 6)
    assert.equal(driveCli.args.includeShot, false)

    // Happy path: click e2 -> scroll_down -> done (mutating AX each step so progress check passes).
    let driveStepIdx = 0
    helper.treeText = 'e1 AXWindow "Settings"\n  e2 AXButton "Appearance" (10,10 80x24)\n  e3 AXButton "General" (10,40 80x24)'
    helper.ocrLines = []
    helper.acts = []
    helper.onAct = () => {
      driveStepIdx += 1
      helper.treeText = `e1 AXWindow "Settings"\n  e2 AXButton "Appearance" (10,10 80x24)\n  e4 AXButton "Dark ${driveStepIdx}" (10,80 80x24)`
      writeFileSync(shotPath, driveStepIdx % 2 === 1 ? PNG_A : PNG_B)
    }
    drivePlan = [
      { status: 'continue', statusScore: 0.94, action: 'click', actionScore: 0.95, target: 'e2', targetScore: 0.93 },
      { status: 'continue', statusScore: 0.92, action: 'scroll_down', actionScore: 0.91, target: 'none', targetScore: 0.9 },
      { status: 'done', statusScore: 0.97, action: 'none', actionScore: 0.97, target: 'none', targetScore: 0.97 },
    ]
    const driven = await callTool(rt, 'desktop_drive', { window: 11, goal: 'Open Appearance and scroll to Dark', maxSteps: 5, settleMs: 0 }) as {
      ok: boolean; outcome: string; stepsExecuted: number; steps: { action: string; targetRef?: string; executed: boolean }[]; usage?: { inputTokens?: number }
    }
    assert.equal(driven.ok, true)
    assert.equal(driven.outcome, 'done')
    assert.equal(driven.stepsExecuted, 2)
    assert.equal(driven.steps.length, 3)
    assert.equal(driven.steps[0]?.action, 'click')
    assert.equal(driven.steps[0]?.targetRef, 'e2')
    assert.equal(driven.steps[1]?.action, 'scroll_down')
    assert.equal(driven.steps[2]?.executed, false)
    assert.equal(driven.usage?.inputTokens, 180)

    // Escalation: needs_text hands back targetRef immediately without clicking.
    await rt.session.release(rt.caller, 11)
    helper.acts = []
    drivePlan = [{ status: 'needs_text', statusScore: 0.95, action: 'none', actionScore: 0.95, target: 'e2', targetScore: 0.91 }]
    const needsText = await rt.session.drive(ALICE, { window: 11, goal: 'Enter search query', settleMs: 0 })
    assert.equal(needsText.ok, false)
    assert.equal(needsText.outcome, 'escalated')
    assert.equal(needsText.escalationReason, 'needs_text')
    assert.equal(needsText.escalationDetail?.targetRef, 'e2')
    assert.equal(helper.acts.length, 0)

    // Escalation: low confidence does not dispatch.
    drivePlan = [{ status: 'continue', statusScore: 0.95, action: 'click', actionScore: 0.95, target: 'e2', targetScore: 0.42 }]
    const lowConf = await rt.session.drive(ALICE, { window: 11, goal: 'Click unclear icon', settleMs: 0 })
    assert.equal(lowConf.ok, false)
    assert.equal(lowConf.outcome, 'escalated')
    assert.equal(lowConf.escalationReason, 'low_confidence')
    assert.equal(helper.acts.length, 0)

    // Escalation: transient single fence move discards stale verdict and re-observes once; repeated fence moves escalate stale_decision.
    triggerFenceCount = 1
    drivePlan = [
      { status: 'continue', statusScore: 0.96, action: 'click', actionScore: 0.96, target: 'e2', targetScore: 0.96 },
      { status: 'done', statusScore: 0.97, action: 'none', actionScore: 0.97, target: 'none', targetScore: 0.97 },
    ]
    const transientDrive = await rt.session.drive(ALICE, { window: 11, goal: 'Click Appearance', settleMs: 0 })
    assert.equal(transientDrive.ok, true, 'single transient fence move discards stale reply and re-observes cleanly')
    assert.equal(helper.acts.length, 0, 'stale verdict before retry must never execute')

    triggerFenceCount = 2
    drivePlan = [
      { status: 'continue', statusScore: 0.96, action: 'click', actionScore: 0.96, target: 'e2', targetScore: 0.96 },
      { status: 'continue', statusScore: 0.96, action: 'click', actionScore: 0.96, target: 'e2', targetScore: 0.96 },
    ]
    const staleDrive = await rt.session.drive(ALICE, { window: 11, goal: 'Click Appearance', settleMs: 0 })
    assert.equal(staleDrive.ok, false)
    assert.equal(staleDrive.outcome, 'escalated')
    assert.equal(staleDrive.escalationReason, 'stale_decision')
    assert.equal(helper.acts.length, 0)

    // Escalation: two unchanged steps trigger no_progress.
    helper.onAct = undefined
    drivePlan = [
      { status: 'continue', statusScore: 0.95, action: 'click', actionScore: 0.95, target: 'e2', targetScore: 0.95 },
      { status: 'continue', statusScore: 0.95, action: 'click', actionScore: 0.95, target: 'e2', targetScore: 0.95 },
      { status: 'continue', statusScore: 0.95, action: 'click', actionScore: 0.95, target: 'e2', targetScore: 0.95 },
    ]
    const stalled = await rt.session.drive(ALICE, { window: 11, goal: 'Stuck button', maxSteps: 5, settleMs: 0 })
    assert.equal(stalled.ok, false)
    assert.equal(stalled.outcome, 'escalated')
    assert.equal(stalled.escalationReason, 'no_progress')
    assert.equal(stalled.stepsExecuted, 2)

    await rt.session.close()
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 2 review invariants: no foreground scroll leak, OCR audit, --no-shot pixel opt-out, allowOcr guards, and mid-batch guard failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-decision-p2-inv-'))
  const shotPath = join(dir, 'frame.png')
  writeFileSync(shotPath, PNG_A)
  const helper = new FakeHelper(shotPath)
  helper.treeText = 'e1 AXWindow "Canvas"'
  helper.ocrLines = [['Secret Label', 50, 60, 100, 24]]

  let failGuard = false
  const mock = await withMockHttp(req => {
    const body = JSON.parse(req.body) as { questions: Record<string, { type: string; criteria?: Record<string, string> }> }
    if (body.questions.plan_stale) {
      if (failGuard) return { status: 503, body: { error: { message: 'guard backend down' } } }
      return { body: { model: 'systemone-gemini-2', answers: { step_done: { noul: 0.9 }, plan_stale: { noul: 0.1 } } } }
    }
    if (body.questions.target_ref) {
      const keys = Object.keys(body.questions.target_ref.criteria ?? {})
      const choice = keys.includes('e3') ? 'e3' : keys.includes('ocr_1') ? 'ocr_1' : 'none'
      return { body: { model: 'systemone-gemini-2', answers: { target_ref: { choice, probabilities: { [choice]: 0.95 }, confidence: 0.95 } } } }
    }
    if (body.questions.scroll_state) {
      return { body: { model: 'systemone-gemini-2', answers: { scroll_state: { choice: 'scroll_down', probabilities: { scroll_down: 0.95 }, confidence: 0.95 } } } }
    }
    if (body.questions.status) {
      return { body: { model: 'systemone-gemini-2', answers: { status: { choice: 'done', probabilities: { done: 0.96 }, confidence: 0.96 }, action: { choice: 'none', probabilities: { none: 0.96 }, confidence: 0.96 } } } }
    }
    return { body: { model: 'systemone-gemini-2', answers: {} } }
  })

  try {
    const decision = new DecisionBackend({ endpoint: { url: `${mock.url}/v1/systemone`, model: 'systemone-gemini-2' } })
    const auditEvents: AuditEntry[] = []
    const audit: AuditSink = { record(entry) { auditEvents.push(entry) } }
    const reg = new CapabilityRegistry({ helper, decision })
    const session = new DesktopSession({ registry: reg, audit })

    // 1. Sparse-AX OCR emits screen.read_text audit (count only, never text) on cache miss and not on cache hit.
    helper.readTextCalls = 0
    const ocrClick1 = await session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'Secret Label' } })
    assert.equal(ocrClick1.ok, true)
    const ocrAudits1 = auditEvents.filter(e => e.event === 'screen.read_text')
    assert.equal(ocrAudits1.length, 1)
    assert.equal(ocrAudits1[0]?.detail?.lines, 1)
    assert.equal(JSON.stringify(ocrAudits1[0]).includes('Secret Label'), false)

    const ocrClick2 = await session.intent(ALICE, { verb: 'click', window: 11, strategy: 'decision', target: { description: 'Secret Label' } })
    assert.equal(ocrClick2.ok, true)
    assert.equal(auditEvents.filter(e => e.event === 'screen.read_text').length, 1, 'cache hit must not duplicate screen.read_text audit')

    // 2. drive({ includeShot: false }) skips both captures and OCR even on sparse AX (< 5 elements).
    helper.captureCalls = 0
    helper.readTextCalls = 0
    const noShotDrive = await session.drive(ALICE, { window: 11, goal: 'Check window', includeShot: false, settleMs: 0 })
    assert.equal(noShotDrive.ok, true)
    assert.equal(helper.captureCalls, 0)
    assert.equal(helper.readTextCalls, 0)

    // 3. set_field with strategy: 'decision' does NOT use OCR boxes (never clicks a text label and types blindly).
    helper.readTextCalls = 0
    helper.acts = []
    const noOcrField = await session.intent(ALICE, { verb: 'set_field', window: 11, strategy: 'decision', target: { description: 'Secret Label' }, text: 'hello' })
    assert.equal(noOcrField.ok, false)
    assert.equal(helper.readTextCalls, 0)
    assert.equal(helper.acts.length, 0)

    // 4. Phase 1 target_ambiguous disambiguation passes allowOcr: false (0 OCR calls even with 2 AX candidates).
    helper.treeText = 'e1 AXWindow "Settings"\n  e2 AXButton "More" (10,10 60x24)\n  e3 AXButton "More" (10,50 60x24)'
    helper.readTextCalls = 0
    const disambig = await session.intent(ALICE, { verb: 'click', window: 11, target: 'More' })
    assert.equal(disambig.ok, true)
    assert.equal(helper.readTextCalls, 0)
    assert.equal(disambig.detail?.decision?.ref, 'e3')

    // 5. Visual scroll_until skips decision route when windowEvent is unavailable (never uses foreground under background gate).
    const noBgReg = new CapabilityRegistry({ helper, decision })
    Object.defineProperty(noBgReg, 'windowEvent', { value: undefined })
    const noBgSession = new DesktopSession({ registry: noBgReg })
    helper.acts = []
    const noBgScroll = await noBgSession.intent(ALICE, { verb: 'scroll_until', window: 11, visual: 'Bottom item', strategy: 'decision' })
    assert.equal(noBgScroll.ok, false)
    assert.equal(helper.acts.length, 0)
    assert.ok(noBgScroll.skipped.some(s => s.backend === 'decision' && s.reason.includes('background-scroll')))
    await noBgSession.close()

    // 6. Mid-batch guard backend failure (503) aborts remaining steps cleanly.
    const rt = await createRuntime({ helper, decisionBackend: decision, shotsPath: 'off' })
    failGuard = true
    helper.acts = []
    const guardFailBatch = await callTool(rt, 'desktop_batch', {
      guard: { goal: 'Two presses' },
      steps: [
        { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e2' } },
        { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } },
      ],
    }) as { ok: boolean; stopped?: boolean; results: unknown[]; error?: { code?: string } }
    assert.equal(guardFailBatch.ok, false)
    assert.equal(guardFailBatch.stopped, true)
    assert.equal(guardFailBatch.results.length, 1)
    assert.equal(guardFailBatch.error?.code, 'decision_unavailable')
    assert.equal(helper.acts.length, 1)
    await rt.session.close()
    await session.close()
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Eval optimizations: deduplicated AX payload, passive readout split, and adaptive visual retry on low confidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-decision-opt-'))
  const shotPath = join(dir, 'frame.png')
  writeFileSync(shotPath, PNG_A)
  const helper = new FakeHelper(shotPath)
  helper.treeText = [
    'e1 AXWindow "Calculator"',
    '  e2 AXStaticText "Display" value="42"',
    '  e3 AXButton "7" press (10,10 40x30)',
    '  e4 AXRow "Appearance" selected level=1 (10,40 120x24)',
    '  e5 AXButton "9" disabled press (110,10 40x30)',
    '  e6 AXButton "Multiply" press (160,10 40x30)',
    '  e7 AXButton "Equals" press (210,10 40x30)',
  ].join('\n')

  const seenBodies: { state: Record<string, unknown>; images?: string[]; questions: Record<string, { criteria?: Record<string, string> }> }[] = []
  let retryMode = false
  const mock = await withMockHttp(req => {
    const body = JSON.parse(req.body) as { state: Record<string, unknown>; images?: string[]; questions: Record<string, { criteria?: Record<string, string> }> }
    seenBodies.push(body)
    if (body.questions.status) {
      if (retryMode && !body.images?.length) {
        return {
          body: {
            model: 'systemone-gemini-2',
            answers: {
              status: { choice: 'continue', probabilities: { continue: 0.94 } },
              action: { choice: 'click', probabilities: { click: 0.94 } },
              target_ref: { choice: 'e3', probabilities: { e3: 0.55 } },
            },
          },
        }
      }
      if (retryMode && body.images?.length) {
        retryMode = false
        return {
          body: {
            model: 'systemone-gemini-2',
            answers: {
              status: { choice: 'continue', probabilities: { continue: 0.96 } },
              action: { choice: 'click', probabilities: { click: 0.96 } },
              target_ref: { choice: 'e3', probabilities: { e3: 0.95 } },
            },
          },
        }
      }
      return {
        body: {
          model: 'systemone-gemini-2',
          answers: {
            status: { choice: 'done', probabilities: { done: 0.97 } },
            action: { choice: 'none', probabilities: { none: 0.97 } },
            target_ref: { choice: 'none', probabilities: { none: 0.97 } },
          },
        },
      }
    }
    return { body: { model: 'systemone-gemini-2', answers: {} } }
  })

  try {
    const decision = new DecisionBackend({ endpoint: { url: `${mock.url}/v1/systemone`, model: 'systemone-gemini-2' } })
    const rt = await createRuntime({ helper, decisionBackend: decision, shotsPath: 'off' })

    // 1. Rich AX (>= 5 interactive buttons) with omitted includeShot runs fast text-only AX, zero captures, zero duplicated state.candidates/state.ax, and keeps AXStaticText in readout.
    helper.captureCalls = 0
    const fast = await rt.session.drive(ALICE, { window: 11, goal: 'Confirm display shows 42', settleMs: 0 })
    assert.equal(fast.ok, true)
    assert.equal(helper.captureCalls, 0)
    const firstReq = seenBodies[0]!
    assert.equal('candidates' in firstReq.state, false, 'candidates must not be duplicated in state')
    assert.equal('ax' in firstReq.state, false, 'raw AX tree must not be duplicated in state')
    assert.ok(Array.isArray(firstReq.state.elements) && (firstReq.state.elements as string[]).some(l => l.includes('value="42"')))
    const critKeys = Object.keys(firstReq.questions.target_ref?.criteria ?? {})
    assert.equal(critKeys.includes('e2'), false, 'passive AXStaticText must not pollute target_ref criteria')
    assert.equal(critKeys.includes('e3'), true)
    assert.match(firstReq.questions.target_ref?.criteria?.e4 ?? '', /\bselected\b.*\blevel=1\b/)
    assert.match(firstReq.questions.target_ref?.criteria?.e5 ?? '', /\bdisabled\b/)
    assert.ok((firstReq.state.elements as string[]).some(l => l.startsWith('e4 ') && l.includes('selected') && l.includes('level=1')))
    assert.ok((firstReq.state.elements as string[]).some(l => l.startsWith('e5 ') && l.includes('disabled')))

    // 2. Adaptive visual retry: low-confidence text-only step automatically captures annotated screenshot and retries once before escalating.
    retryMode = true
    helper.captureCalls = 0
    helper.acts = []
    const adaptive = await rt.session.drive(ALICE, { window: 11, goal: 'Press 7', maxSteps: 2, settleMs: 0 })
    assert.equal(adaptive.ok, true)
    assert.equal(adaptive.stepsExecuted, 1)
    assert.equal(helper.captureCalls, 1)
    assert.equal(adaptive.steps[0]?.visualRetry, true)
    assert.equal(adaptive.steps[0]?.shotUsed, true)
    assert.deepEqual(helper.pressed.at(-1), 'e3')

    // 3. Low confidence with includeShot: false or denied observe.pixels never captures or retries visually.
    retryMode = true
    helper.captureCalls = 0
    const noShotLow = await rt.session.drive(ALICE, { window: 11, goal: 'Press 7', includeShot: false, maxSteps: 2, settleMs: 0 })
    assert.equal(noShotLow.ok, false)
    assert.equal(noShotLow.escalationReason, 'low_confidence')
    assert.equal(helper.captureCalls, 0)

    const denyPixelsSession = new DesktopSession({
      registry: new CapabilityRegistry({ helper, decision }),
      policy: new PolicyEngine({
        defaultProfile: 'no_pixels',
        profiles: {
          no_pixels: {
            name: 'no_pixels',
            effects: {
              'observe.metadata': 'allow',
              'observe.ax': 'allow',
              'observe.pixels': 'deny',
              'act.background': 'allow',
              'act.foreground': 'deny',
              'act.sensitive': 'deny',
            },
          },
        },
      }),
    })
    retryMode = true
    helper.captureCalls = 0
    const deniedLow = await denyPixelsSession.drive(ALICE, { window: 11, goal: 'Press 7', maxSteps: 2, settleMs: 0 })
    assert.equal(deniedLow.ok, false)
    assert.equal(deniedLow.escalationReason, 'low_confidence')
    assert.equal(helper.captureCalls, 0)
    await denyPixelsSession.close()

    await rt.session.close()
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
