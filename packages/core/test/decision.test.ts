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
  private listeners = new Set<(event: HelperEvent) => void>()

  constructor(shotPath: string) { this.shotPath = shotPath }
  state(): HelperState { return { connected: true, socket: 'fake', hello: { protocol_version: 2, helper_version: '0.6.3', armed: true, grants: { ax: true, screen: true } } } }
  async connect(): Promise<boolean> { return true }
  async close(): Promise<void> {}
  onEvent(listener: (event: HelperEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  emit(event: HelperEvent): void { for (const fn of this.listeners) fn(event) }

  async request(op: string, params: Record<string, unknown> = {}): Promise<HelperReply> {
    if (op === 'hello') return { ok: true, protocol_version: 2, helper_version: '0.6.3', armed: true, grants: { ax: true, screen: true } }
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
    if (op === 'act') {
      const target = params.target as { ref?: string } | undefined
      if (target?.ref) this.pressed.push(target.ref)
      return { ok: true, method_used: 'ax', effect: 'changed', input_sent: true }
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
