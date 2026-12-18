import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { test } from 'node:test'
import { decode, encode } from '@msgpack/msgpack'
import { VLA_PROTOCOL_VERSION, VlaBackend, connectVlaWebSocket, decodeVla, encodeVla, validateVla } from '../src/capabilities/index.ts'
import type { CaptureRect, MouseButton, MouseState, VlaActions, VlaConnector, VlaMessage, VlaObs, VlaRect, VlaRow, VlaServerConfig, VlaStepStatus, VlaSurface } from '../src/capabilities/index.ts'
import { VlaStepPlayer, pressesTwice } from '../src/capabilities/vla-backend.ts'
import { ScreenRefusal } from '../src/types.ts'

// A stand-in for dexter-server: a real WebSocket endpoint that holds one client at a time and plays scripted rows.

type Script = (instruction: string) => { rows: VlaRow[]; status?: 'complete' | 'impossible' }
interface MockOptions {
  script?: Script; delayMs?: number; dieAfterObs?: number; controlHz?: number; refuseView?: string
  /** The rect the server asks to see, given the one it was offered. Default: all of it. */
  capture?: (wanted: VlaRect) => VlaRect
  /**
   * Like dexter-server: a warmup or obs frame whose size is not the capture's is rejected, and so is a session for a
   * size that has not been warmed. A rejection drops the connection. Frame sizes are read from FakeSurface's bytes.
   */
  strict?: boolean
  /** Like dexter-server: the acknowledgement goes at once and the chunk this long after it, on a real timer. */
  chunkAfterMs?: number
  /** The acknowledgement of each frame goes this long after it, without holding up the frames behind it. */
  ackLagMs?: number
  /**
   * The connection drops at the first observation that reports a button held. The press has then gone before the
   * server died, however fast the machine is: a death counted in observations may come before any row was played.
   */
  dieWhenHeld?: boolean
}
interface Mock {
  /** Sizes warmed so far. They outlive a connection, as they do in the real server. */
  warmed: Set<string>
  warmups: number
  rejections: string[]
  url: string
  connections: number
  refused: number
  maxOccupancy: number
  instructions: string[]
  received: VlaMessage[]
  close(): Promise<void>
}

const CLICK: Script = () => ({ rows: [[0.25, 0.5, 0, 0, 0], [0.25, 0.5, 1, 0, 0], [0.25, 0.5, 0, 0, 0]] })
const DRAG: Script = () => ({ rows: [[0.1, 0.1, 0, 0, 0], [0.1, 0.1, 1, 0, 0], [0.4, 0.4, 1, 0, 0], [0.8, 0.8, 1, 0, 0], [0.8, 0.8, 0, 0, 0]] })

function frame(opcode: number, payload: Uint8Array): Buffer {
  const n = payload.length
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h })()
  return Buffer.concat([head, payload])
}

async function mockVlaServer(options: MockOptions = {}): Promise<Mock> {
  const script = options.script ?? CLICK
  const sockets = new Set<Duplex>()
  let occupied = 0
  const mock: Mock = { warmed: new Set(), warmups: 0, rejections: [], url: '', connections: 0, refused: 0, maxOccupancy: 0, instructions: [], received: [], close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()) }) }
  const server: Server = createServer((_req, res) => { res.statusCode = 404; res.end() })
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sockets.add(socket)
    socket.on('error', () => {})
    const closeWith = (code: number, reason: string) => { const body = Buffer.alloc(2 + reason.length); body.writeUInt16BE(code, 0); body.write(reason, 2); socket.write(frame(8, body)); socket.end() }
    if (occupied >= 1) { mock.refused += 1; closeWith(4400, 'occupied'); return }
    occupied += 1
    mock.connections += 1
    mock.maxOccupancy = Math.max(mock.maxOccupancy, occupied)
    let released = false
    const release = () => { if (!released) { released = true; occupied -= 1 } sockets.delete(socket) }
    socket.on('close', release)
    const send = (message: VlaMessage) => socket.write(frame(2, encodeVla(message)))
    let current = { rows: [] as VlaRow[], status: undefined as 'complete' | 'impossible' | undefined }
    let obsCount = 0
    let capture: VlaRect = { x: 0, y: 0, w: 1, h: 1 }
    const reject = (why: string) => { mock.rejections.push(why); socket.destroy() }
    const sizeOf = (jpeg: Uint8Array) => `${(jpeg[2]! << 8) | jpeg[3]!}x${(jpeg[4]! << 8) | jpeg[5]!}`
    const want = () => `${capture.w}x${capture.h}`
    const onMessage = async (data: Uint8Array) => {
      const m = decodeVla(data)
      mock.received.push(m)
      if (options.strict) {
        if ((m.type === 'warmup' || (m.type === 'obs' && m.frame)) && sizeOf(m.frame!) !== want()) return reject(`${m.type} frame is ${sizeOf(m.frame!)}, not ${want()}`)
        if (m.type === 'session_begin' && !mock.warmed.has(want())) return reject(`session_begin before a ${want()} warmup`)
      }
      if (m.type === 'config') send({ type: 'server_config', protocol_version: VLA_PROTOCOL_VERSION, control_hz: options.controlHz ?? 1000, image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: true }, play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1 }, combine: { name: 'replace', numbers: {} }, allowed_features: [], model: 'mock-pointer' })
      else if (m.type === 'view') { capture = options.capture?.(m.wanted) ?? m.wanted; send(options.refuseView ? { type: 'view_refused', reason: options.refuseView } : { type: 'view_set', capture }) }
      else if (m.type === 'warmup') { mock.warmups += 1; mock.warmed.add(want()); send({ type: 'warmup_done' }) }
      else if (m.type === 'session_begin') send({ type: 'session_ready', session_id: m.session_id })
      else if (m.type === 'session_end') send({ type: 'session_ended', session_id: m.session_id })
      else if (m.type === 'instruction') { mock.instructions.push(m.text); const s = script(m.text); current = { rows: s.rows, status: s.status } }
      else if (m.type === 'obs') {
        obsCount += 1
        if (options.dieAfterObs && obsCount >= options.dieAfterObs) { socket.destroy(); return }
        if (options.dieWhenHeld && (m.state[2] || m.state[3])) { socket.destroy(); return }
        if (options.delayMs) await new Promise(r => setTimeout(r, options.delayMs))
        if (m.request && options.chunkAfterMs !== undefined) {
          const rows = current.rows.length ? current.rows : [[m.state[0], m.state[1], 0, 0, 0] as VlaRow]
          current = { rows: [], status: current.status }
          send({ type: 'obs_ack', session_id: m.session_id, frame_id: m.frame_id })
          setTimeout(() => send({ type: 'actions', session_id: m.session_id, rows, first_frame_id: m.frame_id + 2, read_frame_id: m.frame_id, inference_ms: options.chunkAfterMs! }), options.chunkAfterMs)
          return
        }
        if (m.request) {
          // By frame f the client has played f rows, so what is left starts there.
          const left = current.rows.slice(m.frame_id)
          const rows = left.length ? left : [[m.state[0], m.state[1], 0, 0, 0] as VlaRow]
          send({ type: 'keepalive' })
          send({ type: 'actions', session_id: m.session_id, rows, first_frame_id: m.frame_id + 1, read_frame_id: m.frame_id, inference_ms: 12.5, ...(current.status && !left.length ? { step_status: current.status } : current.status && current.rows.length <= 1 ? { step_status: current.status } : {}) })
        }
        if (options.ackLagMs) setTimeout(() => { if (!socket.destroyed) send({ type: 'obs_ack', session_id: m.session_id, frame_id: m.frame_id }) }, options.ackLagMs)
        else send({ type: 'obs_ack', session_id: m.session_id, frame_id: m.frame_id })
      }
    }
    let buffer = Buffer.alloc(0), parts: Buffer[] = []
    let chain: Promise<unknown> = Promise.resolve()
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        if (buffer.length < 2) return
        const fin = (buffer[0]! & 0x80) !== 0, opcode = buffer[0]! & 0x0f, masked = (buffer[1]! & 0x80) !== 0
        let length = buffer[1]! & 0x7f, offset = 2
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4 }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10 }
        const maskAt = offset
        if (masked) offset += 4
        if (buffer.length < offset + length) return
        const payload = Buffer.from(buffer.subarray(offset, offset + length))
        if (masked) for (let i = 0; i < payload.length; i++) payload[i]! ^= buffer[maskAt + (i % 4)]!
        buffer = buffer.subarray(offset + length)
        // The seat is free before the close is acknowledged, so a client that waits for the acknowledgement can be followed at once.
        if (opcode === 8) { release(); socket.write(frame(8, payload.subarray(0, 2))); socket.end(); return }
        if (opcode === 9) { socket.write(frame(10, payload)); continue }
        if (opcode === 10) continue
        parts.push(payload)
        if (fin) { const whole = Buffer.concat(parts); parts = []; chain = chain.then(() => onMessage(whole)).catch(() => socket.destroy()) }
      }
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  mock.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`
  return mock
}

class FakeSurface implements VlaSurface {
  readonly width: number
  readonly height: number
  private state: MouseState
  events: string[] = []
  /** Where every applyMouse put the pointer, button or not. */
  points: string[] = []
  frames = 0
  /** What the backend last asked frames to be cut to, and every value it was given. */
  rect: CaptureRect | undefined
  rects: (CaptureRect | undefined)[] = []
  /** Throw this from the nth captureJpeg (1 is the first), or from every applyMouse. */
  failCapture?: { at: number; error: Error }
  failMouse?: Error
  constructor(width = 800, height = 600) { this.width = width; this.height = height; this.state = { x: width / 2, y: height / 2, left: false, right: false } }
  get mouse(): Readonly<MouseState> { return this.state }
  place(x: number, y: number): this { this.state.x = x; this.state.y = y; return this }
  setCaptureRect(rect: CaptureRect | undefined): void { this.rect = rect; this.rects.push(rect) }
  /** Not a JPEG: a marker and the frame's size, which is all the strict mock server reads. */
  async captureJpeg(): Promise<Uint8Array> {
    this.frames += 1
    if (this.failCapture && this.frames === this.failCapture.at) throw this.failCapture.error
    const w = this.rect?.w ?? this.width, h = this.rect?.h ?? this.height
    return new Uint8Array([0xff, 0xd8, w >> 8, w & 255, h >> 8, h & 255])
  }
  async applyMouse(x: number, y: number, left: boolean, right: boolean, scrollTicks: number): Promise<ReadonlySet<MouseButton>> {
    if (this.failMouse) throw this.failMouse
    const released = new Set<MouseButton>()
    this.state.x = x; this.state.y = y
    this.points.push(`${x},${y}`)
    if (left && !this.state.left) { this.state.left = true; this.events.push(`down ${x},${y}`) }
    else if (!left && this.state.left) { this.state.left = false; this.events.push(`up ${x},${y}`); released.add('left') }
    else if (this.state.left) this.events.push(`move ${x},${y}`)
    if (right !== this.state.right) { this.state.right = right; if (!right) released.add('right') }
    if (scrollTicks) this.events.push(`scroll ${scrollTicks}`)
    return released
  }
}

const refusal = (code: string) => (error: unknown) => error instanceof ScreenRefusal && error.code === code
const DEAD = 'ws://127.0.0.1:9/ws'
/** Counts connection attempts on the real transport. */
const counting = (): { connect: VlaConnector; attempts: string[] } => {
  const attempts: string[] = []
  return { attempts, connect: (url, ms) => { attempts.push(url); return connectVlaWebSocket(url, ms) } }
}

// Protocol

test('every message type survives encode and decode', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3])
  const messages: VlaMessage[] = [
    { type: 'config', protocol_version: 106, package_version: '0.11.0', platform: 'macos', features: [] },
    { type: 'server_config', protocol_version: 106, control_hz: 30, image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: false }, play: { button_threshold: 0.5, cursor_deadzone: 0.01, scroll_threshold: 0.5, scroll_gain: 1.5 }, combine: { name: 'replace', numbers: { blend: 0.25 } }, allowed_features: ['debug_data'], model: 'Dexter-1-0.8B' },
    { type: 'view', display: { x: 0, y: 0, w: 1280, h: 800 }, wanted: { x: 0, y: 0, w: 1280, h: 800 } },
    { type: 'view_set', capture: { x: 0, y: 0, w: 1280, h: 800 } },
    { type: 'view_refused', reason: 'too small' },
    { type: 'warmup', frame: jpeg },
    { type: 'warmup_done' }, { type: 'keepalive' },
    { type: 'session_begin', session_id: 's1' }, { type: 'session_ready', session_id: 's1' }, { type: 'session_end', session_id: 's1' }, { type: 'session_ended', session_id: 's1' },
    { type: 'instruction', session_id: 's1', text: 'Click the "Save" button', frame_id: 0 },
    { type: 'obs', session_id: 's1', frame: jpeg, state: [0.5, 0.25, 1, 0, 0], frame_id: 3, t: 0.1, request: true },
    { type: 'obs', session_id: 's1', frame: null, state: [0.5, 0.25, 0, 0, -1.5], frame_id: 4, t: 0.5, request: false },
    { type: 'obs_ack', session_id: 's1', frame_id: 3 },
    { type: 'actions', session_id: 's1', rows: [[0.1, 0.2, 0, 0, 0], [0.1, 0.2, 1, 0, 0]], first_frame_id: 4, read_frame_id: 3, inference_ms: 41.5, step_status: 'complete' },
    { type: 'actions', session_id: 's1', rows: [[0.1, 0.2, 0, 0, 0]], first_frame_id: 1, read_frame_id: 0, inference_ms: 9 },
  ]
  for (const message of messages) assert.deepEqual(decodeVla(encodeVla(message)), message, message.type)
})

test('the wire form is the msgpack map vla_protocol 106 expects', () => {
  const config = decode(encodeVla({ type: 'config', protocol_version: 106, package_version: '0.11.0', platform: 'macos', features: [] }))
  assert.deepEqual(config, { type: 'config', protocol_version: 106, package_version: '0.11.0', platform: 'macos', features: [] })
  assert.equal(VLA_PROTOCOL_VERSION, 106)
  const obs = decode(encodeVla({ type: 'obs', session_id: 'a-b_1', frame: new Uint8Array([1, 2]), state: [0, 0, 0, 0, 0], frame_id: 0, t: 0, request: true })) as Record<string, unknown>
  assert.ok(obs.frame instanceof Uint8Array, 'the frame goes as msgpack bin')
  assert.deepEqual(Object.keys(obs).sort(), ['frame', 'frame_id', 'request', 'session_id', 'state', 't', 'type'])
  // What a Python server packs decodes here too.
  assert.deepEqual(decodeVla(encode({ type: 'session_ready', session_id: 's9' })), { type: 'session_ready', session_id: 's9' })
})

test('malformed messages are refused in both directions', () => {
  const bad = (raw: unknown, pattern: RegExp) => assert.throws(() => decodeVla(encode(raw)), pattern)
  bad({ type: 'config', protocol_version: 105, package_version: '0.11.0', platform: 'macos', features: [] }, /protocol_version/)
  bad({ type: 'server_config', protocol_version: true }, /protocol_version/)
  bad({ type: 'teleport' }, /unknown message type/)
  bad([1, 2], /must be a map/)
  bad({ type: 'session_begin', session_id: 'has space' }, /session id/)
  bad({ type: 'instruction', session_id: 's1', text: '   ', frame_id: 0 }, /blank/)
  bad({ type: 'obs', session_id: 's1', frame: 'not bytes', state: [0, 0, 0, 0, 0], frame_id: 0, t: 0, request: true }, /JPEG bytes or nil/)
  bad({ type: 'obs', session_id: 's1', frame: null, state: [0, 0, 0, 0], frame_id: 0, t: 0, request: true }, /5 finite numbers/)
  bad({ type: 'actions', session_id: 's1', rows: [], first_frame_id: 1, read_frame_id: 0, inference_ms: 1 }, /no rows/)
  bad({ type: 'actions', session_id: 's1', rows: [[0, 0, 0, 0, 0]], first_frame_id: 3, read_frame_id: 3, inference_ms: 1 }, /not after/)
  bad({ type: 'actions', session_id: 's1', rows: [[0, 0, 0, 0, 0]], first_frame_id: 4, read_frame_id: 3, inference_ms: 1, step_status: 'maybe' }, /step_status/)
  bad({ type: 'view', display: { x: 0, y: 0, w: 0, h: 10 }, wanted: { x: 0, y: 0, w: 10, h: 10 } }, /positive size/)
  assert.throws(() => decodeVla(new Uint8Array([0xc1])), /not msgpack/)
  assert.throws(() => encodeVla({ type: 'obs', session_id: 'bad id', frame: null, state: [0, 0, 0, 0, 0], frame_id: 0, t: 0, request: true }), /session id/)
  assert.throws(() => validateVla(null), /must be a map/)
})

// Optional by contract

test('an unconfigured backend answers at once and never opens a connection', async () => {
  const { connect, attempts } = counting()
  const vla = new VlaBackend({ connect })
  assert.equal(vla.configured, false)
  const health = await vla.health()
  assert.equal(health.available, false)
  assert.equal(health.reason, 'unconfigured')
  assert.equal(await vla.isAvailable(), false)
  await assert.rejects(vla.run(new FakeSurface(), 'Click "Save"'), (e: unknown) => refusal('vla_unavailable')(e) && (e as ScreenRefusal).detail?.reason === 'unconfigured')
  assert.deepEqual(attempts, [])
  assert.deepEqual(vla.status(), { configured: false, queued: 0, endpoints: [] })
})

test('an offline endpoint trips the circuit breaker, which then answers without touching the network', async () => {
  let now = 1_000_000
  const { connect, attempts } = counting()
  const vla = new VlaBackend({ endpoints: [DEAD], cooldownMs: 30_000, healthTimeoutMs: 800, connect, now: () => now })
  const t0 = Date.now()
  const first = await vla.health()
  assert.equal(first.available, false)
  assert.equal(first.reason, 'unreachable')
  assert.ok(Date.now() - t0 < 1_500, 'the probe is fast')
  assert.equal(attempts.length, 1)
  const [endpoint] = vla.status().endpoints
  assert.equal(endpoint!.circuit, 'open')
  assert.equal(endpoint!.retryInMs, 30_000)
  assert.equal(endpoint!.failures, 1)

  // While the circuit is open nothing is tried: health and run both answer from memory.
  now += 10_000
  const t1 = Date.now()
  const second = await vla.health()
  assert.equal(second.reason, 'circuit_open')
  await assert.rejects(vla.run(new FakeSurface(), 'Click "Save"'), (e: unknown) => refusal('vla_unavailable')(e) && (e as ScreenRefusal).detail?.reason === 'circuit_open' && (e as ScreenRefusal).retryable === true)
  assert.ok(Date.now() - t1 < 400, 'no waiting on an open circuit')
  assert.equal(attempts.length, 1)

  // After the cooldown it is tried again.
  now += 20_001
  await vla.health()
  assert.equal(attempts.length, 2)
})

test('the breaker closes again when the server comes back', async () => {
  let now = 5_000
  const mock = await mockVlaServer()
  try {
    let url = DEAD
    const connect: VlaConnector = (_url, ms) => connectVlaWebSocket(url, ms)
    const vla = new VlaBackend({ endpoints: ['ws://pointer/ws'], cooldownMs: 1_000, healthTimeoutMs: 800, connect, now: () => now })
    assert.equal(await vla.isAvailable(), false)
    url = mock.url
    assert.equal(await vla.isAvailable(), false, 'still cooling down')
    now += 1_001
    const health = await vla.health()
    assert.equal(health.available, true)
    const [endpoint] = vla.status().endpoints
    assert.equal(endpoint!.circuit, 'closed')
    assert.equal(endpoint!.failures, 0)
    assert.equal(endpoint!.model, 'mock-pointer')
    assert.equal(endpoint!.controlHz, 1000)
    // A good probe is believed for a while: no second connection.
    await vla.health()
    assert.equal(mock.connections, 1)
    // force probes again.
    await vla.health({ force: true })
    assert.equal(mock.connections, 2)
  } finally { await mock.close() }
})

// Runs over a real WebSocket

test('a click instruction plays the model\'s rows on the surface and ends at the release', async () => {
  const mock = await mockVlaServer()
  try {
    const vla = new VlaBackend({ endpoints: [mock.url] })
    const surface = new FakeSurface()
    const result = await vla.run(surface, 'Click the "Save" button')
    assert.equal(result.ok, true)
    assert.equal(result.outcome, 'released:left')
    assert.equal(result.endpoint, mock.url)
    assert.equal(result.model, 'mock-pointer')
    assert.equal(result.calls, 1)
    assert.equal(result.inferenceMsAvg, 12.5)
    assert.deepEqual(result.end, { x: 200, y: 300 })
    assert.deepEqual(surface.events, ['down 200,300', 'up 200,300'])
    assert.deepEqual(mock.instructions, ['Click the "Save" button'])
    const types = mock.received.map(m => m.type)
    assert.deepEqual(types.slice(0, 5), ['config', 'view', 'warmup', 'session_begin', 'instruction'], 'a size the endpoint has not seen is warmed first')
    assert.equal(types.at(-1), 'session_end')
    const view = mock.received[1] as Extract<VlaMessage, { type: 'view' }>
    assert.deepEqual(view.wanted, { x: 0, y: 0, w: 800, h: 600 })
    const obs = mock.received.filter(m => m.type === 'obs') as Extract<VlaMessage, { type: 'obs' }>[]
    assert.equal(obs[0]!.request, true)
    assert.deepEqual(obs[0]!.state, [0.5, 0.5, 0, 0, 0])
    // Acks are pipelined, so which frame the chunk lands on depends on timing: some observation reports the press.
    assert.ok(obs.some(o => o.state[2] === 1), 'the held button is reported back')
    assert.equal(surface.frames, obs.length + 1, 'one frame per observation, and the warmup frame')
    assert.deepEqual(surface.rects, [undefined], 'the server took the whole surface, so nothing is cut')
  } finally { await mock.close() }
})

test('a drag holds the button along the path', async () => {
  const mock = await mockVlaServer({ script: DRAG })
  try {
    const surface = new FakeSurface()
    const result = await new VlaBackend({ endpoints: [mock.url] }).run(surface, 'Drag the "Buy milk" card to the "Done" column')
    assert.equal(result.outcome, 'released:left')
    assert.deepEqual(surface.events, ['down 80,60', 'move 320,240', 'move 640,480', 'up 640,480'])
  } finally { await mock.close() }
})

test('the status rule ends when the model says so, and an impossible step is a failure under either rule', async () => {
  const done = await mockVlaServer({ script: () => ({ rows: [[0.5, 0.5, 0, 0, -1]], status: 'complete' }) })
  const stuck = await mockVlaServer({ script: () => ({ rows: [[0.5, 0.5, 0, 0, 0]], status: 'impossible' }) })
  try {
    const result = await new VlaBackend({ endpoints: [done.url] }).run(new FakeSurface(), 'Scroll down until "Chapter 9" is visible', { endRule: 'status' })
    assert.equal(result.outcome, 'status:complete')
    assert.equal(result.ok, true)
    const failed = await new VlaBackend({ endpoints: [stuck.url] }).run(new FakeSurface(), 'Click the unicorn')
    assert.equal(failed.outcome, 'status:impossible')
    assert.equal(failed.ok, false)
  } finally { await done.close(); await stuck.close() }
})

test('a nested menu is several instructions over one connection, stopping at the first that fails', async () => {
  const mock = await mockVlaServer({ script: text => text.includes('Export') ? { rows: [[0.5, 0.5, 0, 0, 0]], status: 'impossible' } : CLICK(text) })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url] })
    const all = await vla.runSequence(new FakeSurface(), ['Click "File" in the menu bar', 'Click "Print" in the menu'])
    assert.deepEqual(all.map(r => r.outcome), ['released:left', 'released:left'])
    assert.equal(mock.connections, 1)
    const stopped = await vla.runSequence(new FakeSurface(), ['Click "File" in the menu bar', 'Click "Export" in the menu', 'Click "PNG" in the menu'])
    assert.deepEqual(stopped.map(r => r.outcome), ['released:left', 'status:impossible'])
    assert.equal(mock.instructions.includes('Click "PNG" in the menu'), false)
    await assert.rejects(vla.runSequence(new FakeSurface(), ['ok', ' ']), refusal('bad_request'))
  } finally { await mock.close() }
})

// Many agents, one occupant

test('concurrent agents share a single-occupant server through the queue, in arrival order', async () => {
  const mock = await mockVlaServer({ delayMs: 8 })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url] })
    const agents = ['alpha', 'bravo', 'charlie', 'delta']
    const pending = agents.map(name => vla.run(new FakeSurface(), `Click for ${name}`))
    assert.equal(vla.queued, 3)
    const results = await Promise.all(pending)
    assert.ok(results.every(r => r.ok && r.outcome === 'released:left'))
    assert.equal(mock.maxOccupancy, 1, 'never two clients at once')
    assert.equal(mock.refused, 0, 'no agent was turned away by the server')
    assert.deepEqual(mock.instructions, agents.map(name => `Click for ${name}`))
    // The first waits behind nobody. Not `=== 0`: on a busy machine the clock can tick between asking and starting.
    assert.ok(results[0]!.queuedMs < results[1]!.queuedMs, 'the first agent did not wait for a run ahead of it')
    assert.ok(results[3]!.queuedMs >= results[1]!.queuedMs && results[1]!.queuedMs > 0)
    assert.equal(vla.queued, 0)
    assert.equal(vla.status().endpoints[0]!.active, false)
  } finally { await mock.close() }
})

test('a health check during a run does not open a second connection', async () => {
  const mock = await mockVlaServer({ delayMs: 10 })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url] })
    const run = vla.run(new FakeSurface(), 'Click "Save"')
    await new Promise(r => setTimeout(r, 15))
    const health = await vla.health({ force: true })
    assert.equal(health.available, true)
    assert.equal((await run).ok, true)
    assert.equal(mock.connections, 1)
    assert.equal(mock.refused, 0)
  } finally { await mock.close() }
})

test('instructions fan out across several endpoints', async () => {
  const a = await mockVlaServer({ delayMs: 10 }), b = await mockVlaServer({ delayMs: 10 })
  try {
    const vla = new VlaBackend({ endpoints: [a.url, b.url] })
    const results = await Promise.all(['one', 'two', 'three', 'four'].map(n => vla.run(new FakeSurface(), `Click ${n}`)))
    assert.ok(results.every(r => r.ok))
    assert.equal(a.instructions.length + b.instructions.length, 4)
    assert.ok(a.instructions.length >= 1 && b.instructions.length >= 1, 'both endpoints took work')
    assert.equal(a.maxOccupancy, 1)
    assert.equal(b.maxOccupancy, 1)
    assert.deepEqual(new Set(results.map(r => r.endpoint)), new Set([a.url, b.url]))
  } finally { await a.close(); await b.close() }
})

test('a dead endpoint is passed over for a live one', async () => {
  const live = await mockVlaServer()
  try {
    const vla = new VlaBackend({ endpoints: [DEAD, live.url], connectTimeoutMs: 800 })
    const result = await vla.run(new FakeSurface(), 'Click "Save"')
    assert.equal(result.ok, true)
    assert.equal(result.endpoint, live.url)
    const [dead, up] = vla.status().endpoints
    assert.equal(dead!.circuit, 'open')
    assert.equal(up!.circuit, 'closed')
    // The next instruction goes straight to the live one.
    assert.equal((await vla.run(new FakeSurface(), 'Click "Open"')).endpoint, live.url)
    assert.equal((await vla.health()).available, true)
  } finally { await live.close() }
})

test('a server that dies mid-instruction is vla_unavailable, the button comes up, and waiting agents are told at once', async () => {
  // The model presses and never lets go, and the server dies at the observation that reports the press. So the button
  // is down when the server dies, however fast the machine is, and nothing but the backend can let go of it. No limit
  // of real time is set that could end the run before the press.
  const mock = await mockVlaServer({ script: () => ({ rows: DRAG('').rows.slice(0, -1) }), dieWhenHeld: true })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url], cooldownMs: 60_000 })
    const surface = new FakeSurface()
    const first = vla.run(surface, 'Drag the card')
    const second = vla.run(new FakeSurface(), 'Click "Save"')
    const outcomes = await Promise.allSettled([first, second])
    assert.ok(outcomes.every(o => o.status === 'rejected' && refusal('vla_unavailable')(o.reason)))
    const detail = ((outcomes[0] as PromiseRejectedResult).reason as ScreenRefusal).detail
    assert.deepEqual([detail?.reason, detail?.releasedByCleanup], ['failed_mid_run', true])
    assert.equal(surface.events[0], 'down 80,60', 'the press went before the server died')
    assert.match(surface.events.at(-1)!, /^up /)
    assert.equal(surface.mouse.left, false, 'the held button was released')
    assert.equal(vla.status().endpoints[0]!.circuit, 'open')
    assert.equal(vla.queued, 0)
  } finally { await mock.close() }
})

test('a server occupied by someone else backs off briefly instead of for the whole cooldown', async () => {
  const mock = await mockVlaServer({ delayMs: 20 })
  try {
    let now = 0
    const other = new VlaBackend({ endpoints: [mock.url] })
    const occupying = other.run(new FakeSurface(), 'Click "Save"')
    await new Promise(r => setTimeout(r, 10))
    const vla = new VlaBackend({ endpoints: [mock.url], cooldownMs: 30_000, busyCooldownMs: 2_000, now: () => now })
    assert.equal((await vla.health()).available, false)
    const [endpoint] = vla.status().endpoints
    assert.equal(endpoint!.lastError, 'the server already has a client')
    assert.equal(endpoint!.retryInMs, 2_000)
    await occupying
    now += 2_001
    assert.equal((await vla.health()).available, true)
  } finally { await mock.close() }
})

test('a queued instruction that waits too long is refused as busy, not as unavailable', async () => {
  const mock = await mockVlaServer({ script: DRAG, delayMs: 30 })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url], queueTimeoutMs: 20 })
    const first = vla.run(new FakeSurface(), 'Drag slowly')
    await assert.rejects(vla.run(new FakeSurface(), 'Click "Save"'), (e: unknown) => refusal('busy')(e) && (e as ScreenRefusal).retryable === true)
    assert.equal((await first).ok, true)
  } finally { await mock.close() }
})

test('a refused view is reported without tripping the breaker', async () => {
  const mock = await mockVlaServer({ refuseView: 'view too large' })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url] })
    const surface = Object.assign(new FakeSurface(), { foreground: true, tookFocus: false })
    await assert.rejects(vla.run(surface, 'Click "Save"'), (e: ScreenRefusal) => {
      assert.deepEqual([e.code, e.detail?.reason, e.detail?.tookFocus, e.detail?.focusRestored], ['vla_unavailable', 'view_refused', false, null])
      assert.match(e.message, /view too large/)
      return true
    })
    assert.equal(vla.status().endpoints[0]!.circuit, 'closed')
  } finally { await mock.close() }
})

// The captured rect

test('a capture smaller than the surface cuts the frames, and the pointer round-trips between the rect and the surface', async () => {
  // What Dexter answered for a real 1280x753 window: a narrower frame from the same origin.
  const narrow = await mockVlaServer({ strict: true, capture: () => ({ x: 0, y: 0, w: 1250, h: 753 }) })
  // An offset rect, so a mistake in either direction shows in both axes.
  const inset = await mockVlaServer({ strict: true, capture: () => ({ x: 10, y: 20, w: 780, h: 560 }) })
  try {
    const wide = new FakeSurface(1280, 753)
    const first = await new VlaBackend({ endpoints: [narrow.url] }).run(wide, 'Click the "Slice plate" button')
    assert.deepEqual([first.ok, first.outcome], [true, 'released:left'])
    assert.deepEqual(narrow.rejections, [], 'every frame was the size the server asked for')
    assert.deepEqual((narrow.received[1] as Extract<VlaMessage, { type: 'view' }>).wanted, { x: 0, y: 0, w: 1280, h: 753 })
    assert.deepEqual(wide.rects, [{ x: 0, y: 0, w: 1250, h: 753 }, undefined], 'cut for the run, whole again after it')
    // The row is a fraction of the 1250 pixels the model saw, not of the 1280 the window has.
    assert.deepEqual(wide.events, ['down 312.5,376.5', 'up 312.5,376.5'])
    const seen = narrow.received.filter(m => m.type === 'obs') as Extract<VlaMessage, { type: 'obs' }>[]
    assert.deepEqual(seen[0]!.state.slice(0, 2), [640 / 1250, 0.5], 'the pointer is reported as a fraction of the rect')
    assert.deepEqual(seen.at(-1)!.state.slice(0, 2), [0.25, 0.5], 'what the model sent comes back as what it sent')

    const surface = new FakeSurface(800, 600)
    const result = await new VlaBackend({ endpoints: [inset.url] }).run(surface, 'Click "Save"')
    assert.equal(result.ok, true)
    assert.deepEqual(inset.rejections, [])
    assert.deepEqual(surface.events, ['down 205,300', 'up 205,300'], 'the rect origin is added back: 10 + 0.25 * 780, 20 + 0.5 * 560')
    assert.deepEqual(result.end, { x: 205, y: 300 }, 'the result speaks whole-surface pixels')
    const obs = inset.received.filter(m => m.type === 'obs') as Extract<VlaMessage, { type: 'obs' }>[]
    assert.deepEqual(obs[0]!.state.slice(0, 2), [0.5, 0.5], '(400 - 10) / 780 and (300 - 20) / 560')
    assert.deepEqual(obs.at(-1)!.state.slice(0, 2), [0.25, 0.5])

    // A pointer resting outside the rect is reported at its edge, never as a fraction below 0 or above 1.
    const outside = new FakeSurface(800, 600).place(799, 2)
    await new VlaBackend({ endpoints: [inset.url] }).run(outside, 'Click "Save"')
    const first2 = (inset.received.filter(m => m.type === 'obs') as Extract<VlaMessage, { type: 'obs' }>[]).find(o => o.state[0] === 1)
    assert.deepEqual(first2?.state.slice(0, 2), [1, 0])
  } finally { await narrow.close(); await inset.close() }
})

test('a surface that cannot cut its frames is refused for a smaller capture, and the breaker stays closed', async () => {
  const mock = await mockVlaServer({ strict: true, capture: () => ({ x: 0, y: 0, w: 780, h: 560 }) })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url] })
    const whole: VlaSurface = { width: 800, height: 600, mouse: { x: 0, y: 0, left: false, right: false }, captureJpeg: async () => new Uint8Array(6), applyMouse: async () => new Set<MouseButton>() }
    await assert.rejects(vla.run(whole, 'Click "Save"'), (e: unknown) => refusal('vla_unavailable')(e) && (e as ScreenRefusal).detail?.reason === 'capture_unsupported')
    assert.deepEqual([mock.rejections, mock.warmups], [[], 0], 'no wrong-sized frame was ever sent')
    assert.equal(vla.status().endpoints[0]!.circuit, 'closed')
  } finally { await mock.close() }
})

// Warmup

test('a frame size is warmed once per endpoint: the first run sends a warmup frame of the captured size, later runs do not', async () => {
  const mock = await mockVlaServer({ strict: true, capture: w => ({ x: 0, y: 0, w: w.w - 30, h: w.h }) })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url] })
    const warmupsSent = () => mock.received.filter(m => m.type === 'warmup').length
    assert.equal((await vla.run(new FakeSurface(1280, 753), 'Click "Save"')).ok, true)
    assert.equal(warmupsSent(), 1)
    const warm = mock.received.find(m => m.type === 'warmup') as Extract<VlaMessage, { type: 'warmup' }>
    assert.deepEqual([...warm.frame.slice(2)], [1250 >> 8, 1250 & 255, 753 >> 8, 753 & 255], 'captured after the rect was set, so it is the size the server asked for')
    assert.ok(mock.received.findIndex(m => m.type === 'warmup') < mock.received.findIndex(m => m.type === 'session_begin'))

    assert.equal((await vla.run(new FakeSurface(1280, 753), 'Click "Open"')).ok, true)
    assert.equal(warmupsSent(), 1, 'the same size again needs no warmup')

    // Another window, another size: warmed before its first session, or the server would refuse the session.
    assert.equal((await vla.run(new FakeSurface(1280, 1090), 'Click "Print"')).ok, true)
    assert.equal(warmupsSent(), 2)
    assert.deepEqual([...mock.warmed].sort(), ['1250x1090', '1250x753'])

    // Asked for by name it is always sent; refused by name it never is.
    await vla.run(new FakeSurface(1280, 753), 'Click "Save"', { warmup: true })
    assert.equal(warmupsSent(), 3)
    await vla.run(new FakeSurface(1280, 753), 'Click "Save"', { warmup: false })
    assert.equal(warmupsSent(), 3)
    assert.deepEqual(mock.rejections, [])
  } finally { await mock.close() }
})

test('a failed endpoint is taken as cold again, and warmup false on a cold size is the server\'s refusal to make', async () => {
  const mock = await mockVlaServer({ strict: true })
  try {
    let now = 0
    const vla = new VlaBackend({ endpoints: [mock.url], cooldownMs: 1_000, recvTimeoutMs: 500, now: () => now })
    await assert.rejects(vla.run(new FakeSurface(), 'Click "Save"', { warmup: false }), refusal('vla_unavailable'))
    assert.deepEqual(mock.rejections, ['session_begin before a 800x600 warmup'])
    assert.equal(vla.status().endpoints[0]!.circuit, 'open', 'the server dropped us: that is its failure')

    now += 1_001
    assert.equal((await vla.run(new FakeSurface(), 'Click "Save"')).ok, true)
    assert.equal(mock.warmups, 1)
    // The server restarts and forgets what it was warmed for. The run that finds out fails, and the next one warms again.
    mock.warmed.clear()
    await assert.rejects(vla.run(new FakeSurface(), 'Click "Save"'), refusal('vla_unavailable'))
    now += 1_001
    assert.equal((await vla.run(new FakeSurface(), 'Click "Save"')).ok, true)
    assert.equal(mock.warmups, 2)
    // reset forgets it too.
    vla.reset()
    await vla.run(new FakeSurface(), 'Click "Save"')
    assert.equal(mock.warmups, 3)
  } finally { await mock.close() }
})

test('an endpoint can be warmed ahead of time, so the first instruction does not pay for it', async () => {
  const mock = await mockVlaServer({ strict: true, capture: () => ({ x: 31, y: 0, w: 1138, h: 600 }) })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url] })
    const surface = new FakeSurface(1200, 600)
    assert.deepEqual(await vla.warm(surface), { endpoint: mock.url, capture: { x: 31, y: 0, w: 1138, h: 600 }, warmed: true })
    assert.deepEqual([mock.warmups, [...mock.warmed]], [1, ['1138x600']])
    assert.equal(mock.received.some(m => m.type === 'session_begin'), false, 'no session is opened to warm')
    assert.equal(surface.rect, undefined, 'the surface is whole again afterwards')
    assert.equal((await vla.warm(surface)).warmed, false, 'already warm: nothing is sent')
    assert.equal((await vla.run(surface, 'Click "Export"')).ok, true)
    assert.equal(mock.warmups, 1)
    assert.deepEqual(surface.events, ['down 315.5,300', 'up 315.5,300'], '31 + 0.25 * 1138')
  } finally { await mock.close() }
})

// The surface is not the server

test('a surface that fails mid-run does not trip the endpoint breaker', async () => {
  const mock = await mockVlaServer({ script: DRAG })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url], cooldownMs: 30_000 })
    const closed = () => { const [e] = vla.status().endpoints; return [e!.circuit, e!.failures, e!.retryInMs] }

    // The window stream breaks on the third frame (the warmup is the first): a plain error from the surface.
    const frames = new FakeSurface()
    frames.failCapture = { at: 3, error: new Error('the window stream ended') }
    await assert.rejects(vla.run(frames, 'Drag the card'), (e: unknown) => refusal('unavailable')(e) && (e as ScreenRefusal).detail?.reason === 'surface_failed' && /window stream ended/.test((e as Error).message))
    assert.deepEqual(closed(), ['closed', 0, 0])

    // The helper refuses the input: the caller gets that refusal as it is, not a pointer model failure.
    const input = new FakeSurface()
    input.failMouse = new ScreenRefusal('user_active', 'The user is using the Mac', { retryable: true })
    await assert.rejects(vla.run(input, 'Drag the card'), refusal('user_active'))
    assert.deepEqual(closed(), ['closed', 0, 0])

    // A warmup frame that cannot be captured is the surface's failure as well.
    const cold = new VlaBackend({ endpoints: [mock.url], cooldownMs: 30_000 })
    const blind = new FakeSurface()
    blind.failCapture = { at: 1, error: new ScreenRefusal('no_grant', 'screen recording is not granted') }
    await assert.rejects(cold.run(blind, 'Drag the card'), refusal('no_grant'))
    assert.equal(cold.status().endpoints[0]!.circuit, 'closed')

    // So the next caller is served at once, by the same endpoint, with no cooldown to sit out.
    const next = await vla.run(new FakeSurface(), 'Drag the card')
    assert.deepEqual([next.ok, next.endpoint], [true, mock.url])
    assert.equal((await vla.health()).available, true)
    // A server failure still trips it: only the surface is exempt.
    const dying = await mockVlaServer({ script: DRAG, dieAfterObs: 2 })
    try {
      const other = new VlaBackend({ endpoints: [dying.url], recvTimeoutMs: 500 })
      await assert.rejects(other.run(new FakeSurface(), 'Drag the card'), refusal('vla_unavailable'))
      assert.equal(other.status().endpoints[0]!.circuit, 'open')
    } finally { await dying.close() }
  } finally { await mock.close() }
})

// The step player: chunks on the frame clock

interface Answer { rows: VlaRow[]; /** first_frame_id - read_frame_id. */ offset?: number; status?: VlaStepStatus }
interface ScriptedOptions {
  answer(obs: VlaObs, call: number): Answer
  hz?: number
  stride?: number
  play?: Partial<VlaServerConfig['play']>
  /** The chunk comes after the acknowledgement of the observation this many frames after the one that asked. */
  lagObs?: number
  ackLagMs?: number
  advanceClock?: boolean
  manual?: boolean
  /** The chunk comes this long after the acknowledgement, on a real timer. */
  delayMs?: number
}

/**
 * A pointer model in memory that answers like dexter-server: each observation gets its own acknowledgement, and the
 * chunk a request asked for comes after it, on its own. The clock is the model's (`t`), and it stands still unless a
 * test moves it, so every frame has its whole rest and nothing depends on how fast the machine is.
 */
function scriptedModel(options: ScriptedOptions) {
  const model = { t: 0, deliver: undefined as (() => void) | undefined, obs: [] as VlaObs[], reading: 0, opened: 0, closed: 0, sent: [] as VlaMessage[], requests: () => model.obs.filter(o => o.request).map(o => o.frame_id) }
  const connect: VlaConnector = async () => {
    model.opened += 1
    const inbox: Uint8Array[] = []
    let waiter: { resolve(data: Uint8Array): void; timer: ReturnType<typeof setTimeout> } | undefined
    let calls = 0
    const owed: { at: number; message: VlaActions }[] = []
    const push = (m: VlaMessage) => { const bytes = encodeVla(m); if (waiter) { const w = waiter; waiter = undefined; clearTimeout(w.timer); model.reading -= 1; w.resolve(bytes) } else inbox.push(bytes) }
    return {
      send(data) {
        const m = decodeVla(data)
        model.sent.push(m)
        if (m.type === 'config') push({ type: 'server_config', protocol_version: 106, control_hz: options.hz ?? 1000, image_schedule: { request_stride: options.stride ?? 4, images_per_request: 1, image_stride: 1, image_on_every_capture: true }, play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1, ...options.play }, combine: { name: 'replace', numbers: {} }, allowed_features: [], model: 'scripted-pointer' })
        else if (m.type === 'view') push({ type: 'view_set', capture: m.wanted })
        else if (m.type === 'warmup') { model.t += 40; push({ type: 'warmup_done' }) }
        else if (m.type === 'session_begin') { calls = 0; push({ type: 'session_ready', session_id: m.session_id }) }
        else if (m.type === 'session_end') push({ type: 'session_ended', session_id: m.session_id })
        else if (m.type === 'obs') {
          model.obs.push(m)
          const ack = () => push({ type: 'obs_ack', session_id: m.session_id, frame_id: m.frame_id })
          if (options.ackLagMs) setTimeout(ack, options.ackLagMs)
          else ack()
          if (m.request) {
            const a = options.answer(m, calls++)
            const message: VlaActions = { type: 'actions', session_id: m.session_id, rows: a.rows, first_frame_id: m.frame_id + (a.offset ?? 1), read_frame_id: m.frame_id, inference_ms: 40, ...(a.status ? { step_status: a.status } : {}) }
            if (options.manual) model.deliver = () => push(message)
            else if (options.delayMs) setTimeout(() => push(message), options.delayMs)
            else owed.push({ at: m.frame_id + (options.lagObs ?? 0), message })
          }
          while (owed.length && owed[0]!.at <= m.frame_id) push(owed.shift()!.message)
        }
      },
      recv: ms => new Promise<Uint8Array>((resolve, reject) => {
        const ready = inbox.shift()
        if (ready) { resolve(ready); return }
        model.reading += 1
        waiter = { resolve, timer: setTimeout(() => { waiter = undefined; model.reading -= 1; reject(new Error(`no message within ${ms} ms`)) }, ms) }
      }),
      close() { model.closed += 1 },
    }
  }
  // A reply that has to be waited for longer than this fails the run, so a loop that reads when nothing is owed shows.
  const vla = new VlaBackend({
    endpoints: ['ws://scripted/ws'], connect, recvTimeoutMs: 300, now: () => model.t,
    sleep: async ms => {
      // Allow the independent reader to drain both the ack and the chunk between ticks.
      if (options.delayMs) await new Promise(r => setTimeout(r, ms))
      else await new Promise<void>(resolve => setImmediate(resolve))
      if (options.advanceClock || options.delayMs) model.t += ms
    },
  })
  return { model, vla, connect }
}

const move = (x: number, y = 0.5): VlaRow => [x, y, 0, 0, 0]
const DONE: Answer = { rows: [move(0.5)], status: 'complete' }

test('pressesTwice counts presses of one button, and the player places chunks end to end', () => {
  const down = (left: number, right = 0): VlaRow => [0.5, 0.5, left, right, 0]
  assert.equal(pressesTwice([down(0), down(1), down(0), down(1), down(0)], 0.5), true)
  assert.equal(pressesTwice([down(0, 1), down(0, 0), down(0, 1)], 0.5), true, 'the right button counts too')
  assert.equal(pressesTwice([down(0), down(1), down(1), down(1), down(0)], 0.5), false, 'a held button is one press')
  assert.equal(pressesTwice([down(1, 0), down(0, 1)], 0.5), false, 'one press of each is not a double click')
  assert.equal(pressesTwice([down(0.5), down(0.4), down(0.5)], 0.5), true, 'at the threshold is down')

  const chunk = (rows: VlaRow[], read: number, offset = 1): VlaActions => ({ type: 'actions', session_id: 's', rows, first_frame_id: read + offset, read_frame_id: read, inference_ms: 1 })
  const player = new VlaStepPlayer(4, 0.5)
  assert.equal(player.requestDue(0), true, 'the first observation always asks')
  player.requested(0)
  assert.equal(player.awaitingStep, true)
  assert.equal(player.requestDue(4), false, 'nothing is asked for while a chunk is owed, however many frames go by')
  const first = player.accept(1, chunk([move(0.1), move(0.2), move(0.3), move(0.4), move(0.5), move(0.6)], 0, 3))
  assert.deepEqual([first.start, first.end, player.awaitingStep], [1, 7, false])
  assert.deepEqual([player.row(0), player.row(1), player.row(6), player.row(7)], [undefined, move(0.1), move(0.6), undefined])
  assert.deepEqual([3, 4, 5].map(f => player.requestDue(f)), [false, true, true], 'due three frames before the step ends, and a stride after the last request')
  player.requested(4)
  // A chunk that comes while the one before is still playing waits its turn; it does not replace it.
  const second = player.accept(5, chunk([move(0.7), move(0.8)], 4))
  assert.deepEqual([second.start, second.end], [7, 9])
  assert.deepEqual([player.row(6), player.row(7), player.row(8)], [move(0.6), move(0.7), move(0.8)])
  assert.deepEqual(player.pending.map(s => s.start), [1, 7])
  // One that comes late starts at the frame it came at, and what has been played is dropped.
  const late = player.accept(12, chunk([move(0.9)], 8))
  assert.deepEqual([late.start, late.end, player.pending.length], [12, 13, 1])
})

test('a chunk longer than the request stride is played to its last row, with no request in the middle of it', async () => {
  const xs = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
  const rows: VlaRow[] = [...xs.map(x => move(x)), [0.9, 0.5, 1, 0, 0], [0.9, 0.5, 0, 0, 0]]
  const { model, vla } = scriptedModel({ answer: () => ({ rows }) })
  const surface = new FakeSurface(1000, 600)
  const result = await vla.run(surface, 'Click "Save"')
  assert.deepEqual([result.ok, result.outcome, result.calls, result.frames], [true, 'released:left', 1, 11])
  assert.deepEqual(surface.points, [...xs, 0.9, 0.9].map(x => `${x * 1000},300`), 'all eleven rows, in order: none thrown away at frames 4 and 8')
  assert.deepEqual(surface.events, ['down 900,300', 'up 900,300'])
  assert.deepEqual(model.requests(), [0], 'one chunk was enough, so one was asked for')
  assert.deepEqual(model.obs.map(o => o.frame_id), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'an observation every frame all the same')
  assert.deepEqual([model.reading, model.closed], [0, 1], 'nothing is left reading the connection')
})

test('the next request goes out as the step runs out: early by the answer\'s delay, never inside a stride, and after a double click', async () => {
  const six = (from: number): VlaRow[] => [0, 1, 2, 3, 4, 5].map(i => move((from + i) / 100))
  // Chunks the server says took three frames to make: asked for three frames before each one ends.
  const delayed = scriptedModel({ answer: (_obs, call) => call === 0 ? { rows: six(1), offset: 3 } : call === 1 ? { rows: six(11), offset: 3 } : DONE })
  const surface = new FakeSurface(1000, 600)
  const result = await delayed.vla.run(surface, 'Scroll to the end', { endRule: 'status' })
  assert.deepEqual([result.outcome, result.calls], ['status:complete', 3])
  assert.deepEqual(delayed.model.requests(), [0, 4, 10], 'the first step is frames 1 to 6, the second 7 to 12')
  assert.deepEqual(surface.points.map(p => Number(p.split(',')[0])), [10, 20, 30, 40, 50, 60, 110, 120, 130, 140], 'the second chunk came at frame 5 and waited for the first to finish')

  // Short chunks cannot make it ask more often than the stride.
  const short = scriptedModel({ answer: (_obs, call) => call < 2 ? { rows: [move(0.1 + call / 10), move(0.15 + call / 10)] } : DONE })
  const brief = new FakeSurface(1000, 600)
  await short.vla.run(brief, 'Scroll to the end', { endRule: 'status' })
  assert.deepEqual(short.model.requests(), [0, 4, 8])
  assert.deepEqual(brief.points, ['100,300', '150,300', '200,300', '250,300'], 'with no row to play the pointer stays where it is')

  // Seven rows with one press: asked for at the last row. With two presses: only once the whole step has played.
  const press = (left: number): VlaRow => [0.5, 0.5, left, 0, 0]
  const once = scriptedModel({ answer: (_obs, call) => call === 0 ? { rows: [press(0), press(1), press(1), press(1), press(0), press(0), press(0)] } : DONE })
  await once.vla.run(new FakeSurface(), 'Press and hold', { endRule: 'status' })
  assert.deepEqual(once.model.requests(), [0, 7])
  const twice = scriptedModel({ answer: (_obs, call) => call === 0 ? { rows: [press(0), press(1), press(0), press(1), press(0), press(0), press(0)] } : DONE })
  const clicked = new FakeSurface()
  await twice.vla.run(clicked, 'Double click the file', { endRule: 'status' })
  assert.deepEqual(twice.model.requests(), [0, 8])
  assert.deepEqual(clicked.events, ['down 400,300', 'up 400,300', 'down 400,300', 'up 400,300'])
})

test('a chunk that comes after its acknowledgement is taken in when it lands, and the loop never waits when none is owed', async () => {
  // Inference takes two frames: the acknowledgements come at once, the chunk after the third.
  const slow = scriptedModel({ lagObs: 2, answer: () => CLICK('') })
  const surface = new FakeSurface()
  const result = await slow.vla.run(surface, 'Click "Save"')
  assert.deepEqual([result.outcome, result.calls, result.frames], ['released:left', 1, 5])
  assert.deepEqual(surface.events, ['down 200,300', 'up 200,300'])
  assert.deepEqual(slow.model.requests(), [0], 'frames 1 and 2 were sent without asking again while the chunk was owed')
  assert.deepEqual(surface.points.length, 3, 'played at frames 3, 4 and 5: the frame after it came, not the one after the next observation')
  assert.deepEqual(slow.model.sent.slice(-2).map(m => m.type), ['obs', 'session_end'])
  assert.deepEqual([slow.model.reading, slow.model.closed], [0, 1])

  // On a real timer, inside the frame's rest (5 ms of 20): it starts at the very next frame.
  const timed = scriptedModel({ hz: 50, delayMs: 5, answer: () => CLICK('') })
  const quick = await timed.vla.run(new FakeSurface(), 'Click "Save"')
  assert.deepEqual([quick.outcome, quick.frames, timed.model.requests()], ['released:left', 3, [0]])
  assert.deepEqual([timed.model.reading, timed.model.closed], [0, 1])

  // A second instruction on the same connection starts clean: its session_ended is not eaten by a leftover read.
  const both = scriptedModel({ lagObs: 1, answer: () => CLICK('') })
  const pair = await both.vla.runSequence(new FakeSurface(), ['Click "File"', 'Click "Print"'])
  assert.deepEqual(pair.map(r => [r.outcome, r.calls]), [['released:left', 1], ['released:left', 1]])
  assert.deepEqual([both.model.opened, both.model.reading], [1, 0])
})

test('the server\'s play settings are honoured: the deadzone holds the pointer, the gain scales scrolling, and a release lands where the press was', async () => {
  // Moves under a twentieth of the frame are not made. The release row drifts a long way and is not followed either.
  const steady = scriptedModel({ play: { cursor_deadzone: 0.05 }, answer: () => ({ rows: [move(0.5), move(0.52), move(0.6), [0.61, 0.5, 1, 0, 0], [0.7, 0.5, 0, 0, 0]] }) })
  const surface = new FakeSurface(1000, 600)
  const result = await steady.vla.run(surface, 'Click "Save"')
  assert.deepEqual(surface.points, ['500,300', '500,300', '600,300', '600,300', '600,300'])
  assert.deepEqual(surface.events, ['down 600,300', 'up 600,300'])
  assert.deepEqual(result.end, { x: 600, y: 300 })
  assert.deepEqual(steady.model.obs.at(-1)!.state.slice(0, 3), [0.6, 0.5, 1], 'the model is told where the pointer really is')

  // With no deadzone every move is made, and the button still comes up at the last point before the release row.
  const jitter = scriptedModel({ answer: () => ({ rows: [move(0.25), [0.26, 0.5, 1, 0, 0], [0.3, 0.55, 0, 0, 0]] }) })
  const plain = new FakeSurface(1000, 600)
  await jitter.vla.run(plain, 'Click "Save"')
  assert.deepEqual(plain.events, ['down 260,300', 'up 260,300'])
  // A drag is not shortened by it: the last held row is where it ends.
  const drag = scriptedModel({ answer: () => DRAG('') })
  const dragged = new FakeSurface()
  await drag.vla.run(dragged, 'Drag the card')
  assert.deepEqual(dragged.events, ['down 80,60', 'move 320,240', 'move 640,480', 'up 640,480'])

  // Two rows of one notch each at a gain of 2.5 are five ticks, the half carried over; a row under the threshold is none.
  const scroll = (s: number): VlaRow => [0.5, 0.5, 0, 0, s]
  const geared = scriptedModel({ play: { scroll_gain: 2.5 }, answer: (_obs, call) => call === 0 ? { rows: [scroll(1), scroll(1), scroll(0.2)] } : DONE })
  const wheel = new FakeSurface()
  await geared.vla.run(wheel, 'Scroll down', { endRule: 'status' })
  assert.deepEqual(wheel.events, ['scroll 2', 'scroll 3'])
  assert.deepEqual(geared.model.obs.slice(1, 4).map(o => o.state[4]), [1, 1, 0], 'the model is told what it scrolled, not what the gain made of it')
  const ungeared = scriptedModel({ answer: (_obs, call) => call === 0 ? { rows: [scroll(-1), scroll(-1)] } : DONE })
  const even = new FakeSurface()
  await ungeared.vla.run(even, 'Scroll up', { endRule: 'status' })
  assert.deepEqual(even.events, ['scroll -1', 'scroll -1'])
})

test('a result says whether its instruction paid for a warmup, and how long that took', async () => {
  const { vla } = scriptedModel({ answer: () => CLICK('') })
  const cold = await vla.run(new FakeSurface(), 'Click "Save"')
  assert.deepEqual([cold.warmed, cold.warmupMs, cold.elapsedMs], [true, 40, 0], 'the warmup is counted apart from the instruction')
  const warm = await vla.run(new FakeSurface(), 'Click "Save"')
  assert.deepEqual([warm.warmed, 'warmupMs' in warm], [false, false])
  // In a sequence the connection is warmed once, before the first instruction.
  const sequence = await vla.runSequence(new FakeSurface(640, 480), ['Click "File"', 'Click "Print"'])
  assert.deepEqual(sequence.map(r => [r.warmed, r.warmupMs]), [[true, 40], [false, undefined]])
  // A surface that reports nothing about its acts adds nothing.
  assert.deepEqual(['effect' in cold, 'tookFocus' in cold, 'focusRestored' in cold], [false, false, false])
})

test('over a real WebSocket, a chunk slower than a frame (45 ms at 30 Hz) is taken in a frame later, not lost or fatal', async () => {
  const mock = await mockVlaServer({ controlHz: 30, chunkAfterMs: 45 })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url], connect: connectVlaWebSocket, recvTimeoutMs: 2_000 })
    const surface = new FakeSurface()
    const first = await vla.run(surface, 'Click "Save"')
    assert.deepEqual([first.ok, first.outcome, first.calls], [true, 'released:left', 1])
    assert.deepEqual(surface.events, ['down 200,300', 'up 200,300'])
    const requests = mock.received.filter((m): m is VlaObs => m.type === 'obs' && m.request).map(m => m.frame_id)
    assert.deepEqual(requests, [0], 'no second request while the slow chunk was owed')
    assert.ok(first.frames >= 4, `the chunk landed after at least one empty frame (${first.frames} frames)`)
    // The connection is still in step: a second instruction on a fresh session works.
    const second = await vla.run(new FakeSurface(), 'Click "Save"')
    assert.equal(second.outcome, 'released:left')
  } finally { await mock.close() }
})

test('a 50 ms acknowledgement lag allows 30 Hz pipelined but caps send-and-wait at 20 Hz', async t => {
  // Even a fraction of a millisecond early per real timer can admit a thirteenth serial frame.
  // Drive the frame clock, ack delivery and the writer's deadline timer together.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const frames = async (maxInFlightAcks: number) => {
    const { connect, model } = scriptedModel({ hz: 30, ackLagMs: 50, answer: () => ({ rows: [move(0.5)] }) })
    const vla = new VlaBackend({
      endpoints: ['ws://scripted/ws'], connect, maxInFlightAcks, now: Date.now,
      sleep: ms => new Promise(resolve => setTimeout(resolve, Math.round(ms))),
    })
    const run = vla.run(new FakeSurface(), 'Wait', { timeoutMs: 600, warmup: false })
    // Let the reader and writer finish each tick, including the writer's setImmediate on overruns.
    for (let ms = 0; ms < 600; ms++) {
      await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)))
      t.mock.timers.tick(1)
    }
    const result = await run
    assert.equal(result.outcome, 'timeout')
    assert.deepEqual(result.telemetry.ackRttMs, { p50: 50, p95: 50 })
    assert.equal(model.obs.length, result.frames)
    return result.frames
  }
  assert.equal(await frames(4), 18)
  assert.equal(await frames(1), 12)
})

test('a WebSocket session can time out with acknowledgements owed and release the server for the next client', async () => {
  const mock = await mockVlaServer({ controlHz: 30, ackLagMs: 50, script: () => ({ rows: [move(0.5)] }) })
  try {
    for (const maxInFlightAcks of [4, 1, 4]) {
      const vla = new VlaBackend({ endpoints: [mock.url], connect: connectVlaWebSocket, recvTimeoutMs: 2_000, maxInFlightAcks })
      const result = await vla.run(new FakeSurface(), 'Wait', { timeoutMs: 100 })
      assert.equal(result.outcome, 'timeout')
    }
    assert.equal(mock.received.filter(m => m.type === 'session_end').length, 3)
    assert.equal(mock.refused, 0)
  } finally { await mock.close() }
})

test('a pipelined run holds at maxInFlightAcks unacknowledged frames and stops waiting once the model says it is done', async () => {
  const mock = await mockVlaServer({ controlHz: 1000, ackLagMs: 40, script: () => ({ rows: [[0.5, 0.5, 0, 0, 0]], status: 'complete' }) })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url], connect: connectVlaWebSocket, recvTimeoutMs: 2_000, maxInFlightAcks: 2 })
    const result = await vla.run(new FakeSurface(), 'Wait', { endRule: 'status', timeoutMs: 2_000 })
    assert.equal(result.outcome, 'status:complete')
    // At 1000 Hz the loop would run away; with two frames allowed in flight it sits at the ack lag instead.
    assert.ok(result.frames <= 2 + Math.ceil(result.elapsedMs / 40) * 2, `${result.frames} frames in ${result.elapsedMs} ms`)
  } finally { await mock.close() }
})

test('timings use the observation clock for RTT correlation and count misses without dropping rows', async () => {
  const { model, vla } = scriptedModel({ hz: 100, advanceClock: true, lagObs: 1, answer: () => CLICK('') })
  class Timed extends FakeSurface {
    async captureJpeg() {
      model.t += [1, 3, 12, 4][this.frames] ?? 1
      return super.captureJpeg()
    }
    async applyMouse(...args: Parameters<FakeSurface['applyMouse']>) {
      model.t += [2, 3, 5][this.points.length]!
      return super.applyMouse(...args)
    }
  }
  const surface = new Timed()
  const result = await vla.run(surface, 'Click', { trace: true, warmup: false })
  assert.deepEqual(result.telemetry, {
    observationsSent: 4, distinctSourceFrames: 0, reusedFrames: 0, untrackedFrames: 4, deadlineMisses: 2,
    pointerStepMs: { p50: 3, p95: 5 }, streamFrameMs: { p50: 3, p95: 12 },
    ackRttMs: { p50: 0, p95: 0 }, actionRttMs: { p50: 12, p95: 12 },
  })
  assert.deepEqual(result.trace?.map(t => [t.sentMs, t.actionRttMs, t.deadlineMissed]), [
    [1, 12, false], [13, undefined, false], [34, undefined, true], [41, undefined, true],
  ])
  assert.deepEqual(model.obs.map(m => m.t), [0, 0.01, 0.02, 0.03])
  assert.deepEqual(surface.events, ['down 200,300', 'up 200,300'])
})

test('a chunk arriving inside an overdue capture starts at the next playable tick, including the first down', async () => {
  const { model, vla } = scriptedModel({
    manual: true, hz: 30, advanceClock: true,
    answer: () => ({ rows: [[0.25, 0.5, 1, 0, 0], [0.75, 0.5, 1, 0, 0], move(0.9)] }),
  })
  class Slow extends FakeSurface {
    async captureJpeg() {
      model.t += 75
      if (this.frames === 1) {
        model.deliver!()
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      return super.captureJpeg()
    }
  }
  const surface = new Slow()
  const result = await vla.run(surface, 'Drag', { timeoutMs: 600, warmup: false })
  assert.equal(result.telemetry.deadlineMisses, 4)
  assert.deepEqual(surface.events, ['down 200,300', 'move 600,300', 'up 600,300'])
  assert.deepEqual([result.frames, result.calls, model.reading], [4, 1, 0])
  assert.equal('trace' in result, false)
})

test('no progress requires sustained evidence across inferences, and excludes slow approaches and queued presses', async () => {
  const run = (answer: ScriptedOptions['answer']) => scriptedModel({ hz: 30, advanceClock: true, answer }).vla
  for (const size of [0, 0.01]) {
    const idle = run((_obs, i) => ({ rows: [move(0.5 + (i % 2) * size)] }))
    const result = await idle.run(new FakeSurface(), 'Click', { timeoutMs: 5500 })
    assert.deepEqual([result.ok, result.reason, result.outcome], [false, 'no_progress', 'no_progress'])
    assert.ok(result.calls >= 10 && result.elapsedMs >= 2200 && result.elapsedMs < 3000)
    assert.equal(result.partialDelivery, undefined)
  }
  const short = run(() => ({ rows: [move(0.5)] }))
  const tuned = await short.run(new FakeSurface(), 'Click', { timeoutMs: 1500, noProgress: { windowMs: 300, minCalls: 6 } })
  assert.deepEqual([tuned.reason, tuned.calls], ['no_progress', 6])
  assert.equal((await short.run(new FakeSurface(), 'Click', { timeoutMs: 3500, noProgress: false })).outcome, 'timeout')
  const slow = run((_obs, i) => i < 24 ? { rows: [move(0.5 + i * 0.0002)] } : CLICK(''))
  assert.equal((await slow.run(new FakeSurface(), 'Click')).outcome, 'released:left')
  const queued = run((_obs, i) => i < 17 ? { rows: [move(0.25)] } : CLICK(''))
  assert.equal((await queued.run(new FakeSurface(), 'Click')).outcome, 'released:left')
  const waiting = run(() => ({ rows: [move(0.5)] }))
  assert.equal((await waiting.run(new FakeSurface(), 'Wait', { endRule: 'status', timeoutMs: 3000 })).outcome, 'timeout')
})

test('a deadzone cannot hide a down on padding, and a fresh drag stays within the strip', async () => {
  const roi = { x: 442, y: 0, width: 618, height: 118 }
  const surface = Object.assign(new FakeSurface(1280, 244), { view: {
    requestedRoi: roi, effectiveRoi: roi, windowFrame: { x: 0, y: 0, width: 1280, height: 800 },
    fullStreamSize: { width: 1280, height: 800 },
  } })
  const { vla } = scriptedModel({ advanceClock: true, play: { cursor_deadzone: 0.05 }, answer: () => ({ rows: [
    move(0.5, 240 / 512), [0.5, 245 / 512, 1, 0, 0], move(0.5, 240 / 512),
    [0.25, 0.125, 1, 0, 0], [0.75, 0.75, 1, 0, 0], move(0.5),
  ] }) })
  const result = await vla.run(surface, 'Drag', { timeoutMs: 20 })
  assert.deepEqual(surface.events, ['down 320,64', 'move 960,243', 'up 960,243'])
  assert.equal(result.suppressedOutOfRoiPresses, 1)
  assert.equal(result.outcome, 'released:left')
  assert.equal(result.releasedByCleanup, undefined)
})

test('an instruction the model never finishes times out and leaves no button held', async () => {
  // The clock is the test's own and moves only by the rest the backend takes after a frame, so the limit is sixty
  // frames however fast the machine is. The press is the second row, played long before the limit, and the model
  // never lets go: the release at the end is the backend's.
  const held = (x: number): VlaRow => [x, 0.3, 1, 0, 0]
  const { connect } = scriptedModel({ answer: (_obs, call) => ({ rows: call ? [held(0.36)] : [move(0.3, 0.3), held(0.3), held(0.31), held(0.32), held(0.33), held(0.34), held(0.35), held(0.36)] }) })
  let now = 0
  const vla = new VlaBackend({
    endpoints: ['ws://scripted/ws'], connect, now: () => now,
    sleep: async ms => { now += ms; await new Promise<void>(resolve => setImmediate(resolve)) },
  })
  const surface = new FakeSurface()
  const result = await vla.run(surface, 'Hold forever', { timeoutMs: 60 })
  assert.equal(result.outcome, 'timeout')
  assert.equal(result.ok, false)
  assert.deepEqual(surface.events.filter(e => !e.startsWith('move')), ['down 240,180', 'up 288,180'], 'one press, and one release after it')
  assert.equal(surface.mouse.left, false)
  assert.equal(result.releasedByCleanup, true)
})

test('an interrupted drag keeps the original refusal, identifies the last delivered move and releases', async () => {
  const { vla } = scriptedModel({ hz: 30, advanceClock: true, answer: () => DRAG('') })
  const surface = new FakeSurface()
  surface.failCapture = { at: 4, error: new ScreenRefusal('user_active', 'Person took over', { retryable: true, detail: { window: 4 } }) }
  await assert.rejects(vla.run(surface, 'Drag', { warmup: false }), (e: ScreenRefusal) => {
    assert.deepEqual([e.code, e.retryable], ['user_active', false])
    assert.deepEqual(e.detail, {
      window: 4, partialDelivery: true, releasedByCleanup: true, dragStart: { x: 80, y: 60 }, dragEnd: { x: 320, y: 240 }, displacement: { dx: 240, dy: 180 },
    })
    return true
  })
  assert.deepEqual(surface.events, ['down 80,60', 'move 320,240', 'up 320,240'])
  assert.equal(vla.status().endpoints[0]!.circuit, 'closed')
})

test('a live press that throws before updating the mouse still blocks replay for either button', async () => {
  for (const left of [true, false]) {
    const { vla } = scriptedModel({ hz: 30, advanceClock: true, answer: () => ({ rows: [[0.25, 0.75, +left, +!left, 0]] }) })
    const surface = new FakeSurface()
    surface.failMouse = new Error('lost acknowledgement')
    await assert.rejects(vla.run(surface, 'Press'), (e: ScreenRefusal) => {
      assert.deepEqual([e.code, e.retryable, e.detail?.partialDelivery], ['unavailable', false, true])
      assert.deepEqual(e.detail?.dragStart, { x: 200, y: 450 })
      assert.deepEqual(e.detail?.dragEnd, e.detail?.dragStart)
      return true
    })
    assert.deepEqual(surface.points, [])
  }
})
