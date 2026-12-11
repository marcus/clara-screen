import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { test } from 'node:test'
import { decode, encode } from '@msgpack/msgpack'
import { VLA_PROTOCOL_VERSION, VlaBackend, connectVlaWebSocket, decodeVla, encodeVla, validateVla } from '../src/capabilities/index.ts'
import type { MouseButton, MouseState, VlaConnector, VlaMessage, VlaRow, VlaSurface } from '../src/capabilities/index.ts'
import { ScreenRefusal } from '../src/types.ts'

// A stand-in for dexter-server: a real WebSocket endpoint that holds one client at a time and plays scripted rows.

type Script = (instruction: string) => { rows: VlaRow[]; status?: 'complete' | 'impossible' }
interface MockOptions { script?: Script; delayMs?: number; dieAfterObs?: number; controlHz?: number; refuseView?: string }
interface Mock {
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
  const mock: Mock = { url: '', connections: 0, refused: 0, maxOccupancy: 0, instructions: [], received: [], close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()) }) }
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
    const onMessage = async (data: Uint8Array) => {
      const m = decodeVla(data)
      mock.received.push(m)
      if (m.type === 'config') send({ type: 'server_config', protocol_version: VLA_PROTOCOL_VERSION, control_hz: options.controlHz ?? 1000, image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: true }, play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1 }, combine: { name: 'replace', numbers: {} }, allowed_features: [], model: 'mock-pointer' })
      else if (m.type === 'view') send(options.refuseView ? { type: 'view_refused', reason: options.refuseView } : { type: 'view_set', capture: m.wanted })
      else if (m.type === 'warmup') send({ type: 'warmup_done' })
      else if (m.type === 'session_begin') send({ type: 'session_ready', session_id: m.session_id })
      else if (m.type === 'session_end') send({ type: 'session_ended', session_id: m.session_id })
      else if (m.type === 'instruction') { mock.instructions.push(m.text); const s = script(m.text); current = { rows: s.rows, status: s.status } }
      else if (m.type === 'obs') {
        obsCount += 1
        if (options.dieAfterObs && obsCount >= options.dieAfterObs) { socket.destroy(); return }
        if (options.delayMs) await new Promise(r => setTimeout(r, options.delayMs))
        if (m.request) {
          // By frame f the client has played f rows, so what is left starts there.
          const left = current.rows.slice(m.frame_id)
          const rows = left.length ? left : [[m.state[0], m.state[1], 0, 0, 0] as VlaRow]
          send({ type: 'keepalive' })
          send({ type: 'actions', session_id: m.session_id, rows, first_frame_id: m.frame_id + 1, read_frame_id: m.frame_id, inference_ms: 12.5, ...(current.status && !left.length ? { step_status: current.status } : current.status && current.rows.length <= 1 ? { step_status: current.status } : {}) })
        }
        send({ type: 'obs_ack', session_id: m.session_id, frame_id: m.frame_id })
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
  readonly width = 800
  readonly height = 600
  private state: MouseState = { x: 400, y: 300, left: false, right: false }
  events: string[] = []
  frames = 0
  get mouse(): Readonly<MouseState> { return this.state }
  async captureJpeg(): Promise<Uint8Array> { this.frames += 1; return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }
  async applyMouse(x: number, y: number, left: boolean, right: boolean, scrollTicks: number): Promise<ReadonlySet<MouseButton>> {
    const released = new Set<MouseButton>()
    this.state.x = x; this.state.y = y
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
    { type: 'config', protocol_version: 106, package_version: '0.1.0', platform: 'macos', features: [] },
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
  const config = decode(encodeVla({ type: 'config', protocol_version: 106, package_version: '0.1.0', platform: 'macos', features: [] }))
  assert.deepEqual(config, { type: 'config', protocol_version: 106, package_version: '0.1.0', platform: 'macos', features: [] })
  assert.equal(VLA_PROTOCOL_VERSION, 106)
  const obs = decode(encodeVla({ type: 'obs', session_id: 'a-b_1', frame: new Uint8Array([1, 2]), state: [0, 0, 0, 0, 0], frame_id: 0, t: 0, request: true })) as Record<string, unknown>
  assert.ok(obs.frame instanceof Uint8Array, 'the frame goes as msgpack bin')
  assert.deepEqual(Object.keys(obs).sort(), ['frame', 'frame_id', 'request', 'session_id', 'state', 't', 'type'])
  // What a Python server packs decodes here too.
  assert.deepEqual(decodeVla(encode({ type: 'session_ready', session_id: 's9' })), { type: 'session_ready', session_id: 's9' })
})

test('malformed messages are refused in both directions', () => {
  const bad = (raw: unknown, pattern: RegExp) => assert.throws(() => decodeVla(encode(raw)), pattern)
  bad({ type: 'config', protocol_version: 105, package_version: '0.1.0', platform: 'macos', features: [] }, /protocol_version/)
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
    assert.deepEqual(types.slice(0, 4), ['config', 'view', 'session_begin', 'instruction'])
    assert.equal(types.at(-1), 'session_end')
    const view = mock.received[1] as Extract<VlaMessage, { type: 'view' }>
    assert.deepEqual(view.wanted, { x: 0, y: 0, w: 800, h: 600 })
    const obs = mock.received.filter(m => m.type === 'obs') as Extract<VlaMessage, { type: 'obs' }>[]
    assert.equal(obs[0]!.request, true)
    assert.deepEqual(obs[0]!.state, [0.5, 0.5, 0, 0, 0])
    assert.equal(obs[2]!.state[2], 1, 'the held button is reported back')
    assert.equal(surface.frames, obs.length)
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

test('an instruction the model never finishes times out and leaves no button held', async () => {
  const mock = await mockVlaServer({ script: () => ({ rows: [[0.3, 0.3, 0, 0, 0], [0.3, 0.3, 1, 0, 0], [0.31, 0.3, 1, 0, 0], [0.32, 0.3, 1, 0, 0], [0.33, 0.3, 1, 0, 0], [0.34, 0.3, 1, 0, 0], [0.35, 0.3, 1, 0, 0], [0.36, 0.3, 1, 0, 0]] }), delayMs: 15 })
  try {
    const surface = new FakeSurface()
    const result = await new VlaBackend({ endpoints: [mock.url] }).run(surface, 'Hold forever', { timeoutMs: 60 })
    assert.equal(result.outcome, 'timeout')
    assert.equal(result.ok, false)
    assert.equal(surface.mouse.left, false)
    assert.match(surface.events.at(-1)!, /^up /)
  } finally { await mock.close() }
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
    assert.equal(results[0]!.queuedMs, 0)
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
  const mock = await mockVlaServer({ script: DRAG, dieAfterObs: 3 })
  try {
    const vla = new VlaBackend({ endpoints: [mock.url], cooldownMs: 60_000, recvTimeoutMs: 500 })
    const surface = new FakeSurface()
    const first = vla.run(surface, 'Drag the card')
    const second = vla.run(new FakeSurface(), 'Click "Save"')
    const outcomes = await Promise.allSettled([first, second])
    assert.ok(outcomes.every(o => o.status === 'rejected' && refusal('vla_unavailable')(o.reason)))
    assert.equal(((outcomes[0] as PromiseRejectedResult).reason as ScreenRefusal).detail?.reason, 'failed_mid_run')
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
    await assert.rejects(vla.run(new FakeSurface(), 'Click "Save"'), (e: unknown) => refusal('vla_unavailable')(e) && /view too large/.test((e as Error).message))
    assert.equal(vla.status().endpoints[0]!.circuit, 'closed')
  } finally { await mock.close() }
})
