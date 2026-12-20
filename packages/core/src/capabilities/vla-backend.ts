/**
 * An optional pointer model (a Vision-Language-Action server such as Dexter-1) speaking vla_protocol: msgpack maps
 * over a WebSocket, protocol version 106. The backend is model-agnostic: it sends frames and pointer state, and
 * plays back the rows of (x, y, left, right, scroll) the server answers with on a VlaSurface.
 *
 * Optional by contract. With no endpoint, or with every endpoint failing, `health()` answers at once and `run()`
 * refuses as `vla_unavailable`; nothing else in the engine waits on it. A failed endpoint is left alone for
 * `cooldownMs` (circuit breaker). A server holds one client at a time, so instructions queue here and are spread
 * over however many endpoints are configured.
 *
 * The server answers a view with the rect it wants to see (`view_set.capture`), which can be smaller than the
 * surface. Every frame it gets must be exactly that size, and it takes a session only for a size it has been warmed
 * for. So the surface is told to cut its frames to the rect, and this file alone converts pointer positions between
 * the rect (what the model sees and answers in) and the whole surface (what a VlaSurface speaks).
 *
 * Playback follows the server's own client (its StepPlayer). The server acknowledges every observation at once and
 * answers a request with a chunk of rows some frames later. Each chunk is a step on the frame clock: it starts where
 * the one before it ends and is played to its last row, and the next request goes out only when the step it would
 * replace is nearly spent. Asking more often throws rows away and keeps the model busy for nothing.
 */
import { decode, encode } from '@msgpack/msgpack'
import { ScreenRefusal } from '../types.ts'
import type { Frame, Point, Size } from '../types.ts'
import { clamp, fitVlaDisplay, roiDisplay, RoiPressGuard } from './types.ts'
import type { ActEffect, ActResult, BackendHealth, CapabilityBackend, MouseButton, SurfaceTarget, VlaSurface, VlaSurfaceView } from './types.ts'

export const VLA_PROTOCOL_VERSION = 106
export const VLA_PACKAGE_VERSION = '0.11.3'
const ROW_WIDTH = 5
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/
/** dexter-server closes with this when it already has a client. */
export const VLA_CLOSE_REFUSED = 4400

// Messages

export interface VlaRect { x: number; y: number; w: number; h: number }
export type VlaRow = [number, number, number, number, number]
export type VlaStepStatus = 'none' | 'complete' | 'impossible'
export type VlaPlatform = 'macos' | 'linux'

export interface VlaConfig { type: 'config'; protocol_version: number; package_version: string; platform: VlaPlatform; features: string[] }
export interface VlaServerConfig {
  type: 'server_config'
  protocol_version: number
  control_hz: number
  image_schedule: { request_stride: number; images_per_request: number; image_stride: number; image_on_every_capture: boolean }
  play: { button_threshold: number; cursor_deadzone: number; scroll_threshold: number; scroll_gain: number }
  combine: { name: string; numbers: Record<string, number> }
  allowed_features: string[]
  model?: string
}
export interface VlaView { type: 'view'; display: VlaRect; wanted: VlaRect }
export interface VlaViewSet { type: 'view_set'; capture: VlaRect }
export interface VlaViewRefused { type: 'view_refused'; reason: string }
export interface VlaWarmup { type: 'warmup'; frame: Uint8Array }
export interface VlaSignal { type: 'warmup_done' | 'keepalive' }
export interface VlaSession { type: 'session_begin' | 'session_ready' | 'session_end' | 'session_ended'; session_id: string }
export interface VlaInstruction { type: 'instruction'; session_id: string; text: string; frame_id: number }
export interface VlaObs { type: 'obs'; session_id: string; frame: Uint8Array | null; state: VlaRow; frame_id: number; t: number; request: boolean }
export interface VlaObsAck { type: 'obs_ack'; session_id: string; frame_id: number }
export interface VlaActions { type: 'actions'; session_id: string; rows: VlaRow[]; first_frame_id: number; read_frame_id: number; inference_ms: number; step_status?: VlaStepStatus }

export type VlaMessage = VlaConfig | VlaServerConfig | VlaView | VlaViewSet | VlaViewRefused | VlaWarmup | VlaSignal | VlaSession | VlaInstruction | VlaObs | VlaObsAck | VlaActions

const TYPES: ReadonlySet<string> = new Set(['config', 'server_config', 'view', 'view_set', 'view_refused', 'warmup', 'warmup_done', 'session_begin', 'session_ready', 'session_end', 'session_ended', 'instruction', 'obs', 'obs_ack', 'actions', 'keepalive'])
const STEP_STATUSES: readonly string[] = ['none', 'complete', 'impossible']

class Reader {
  private raw: Record<string, unknown>
  private type: string
  constructor(raw: Record<string, unknown>, type: string) { this.raw = raw; this.type = type }
  private bad(name: string, what: string): never { throw new Error(`bad ${this.type} message: field ${name} ${what}`) }
  str(name: string, from: Record<string, unknown> = this.raw): string { const v = from[name]; return typeof v === 'string' ? v : this.bad(name, 'must be a string') }
  int(name: string, from: Record<string, unknown> = this.raw): number { const v = from[name]; return typeof v === 'number' && Number.isInteger(v) ? v : this.bad(name, 'must be an integer') }
  num(name: string, from: Record<string, unknown> = this.raw): number { const v = from[name]; return typeof v === 'number' && Number.isFinite(v) ? v : this.bad(name, 'must be a finite number') }
  bool(name: string, from: Record<string, unknown> = this.raw): boolean { const v = from[name]; return typeof v === 'boolean' ? v : this.bad(name, 'must be a boolean') }
  map(name: string, from: Record<string, unknown> = this.raw): Record<string, unknown> { const v = from[name]; return v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array) ? v as Record<string, unknown> : this.bad(name, 'must be a map') }
  list(name: string, from: Record<string, unknown> = this.raw): unknown[] { const v = from[name]; return Array.isArray(v) ? v : this.bad(name, 'must be a list') }
  strings(name: string): string[] { return this.list(name).map(v => typeof v === 'string' ? v : this.bad(name, 'must hold strings')) }
  session(): string { const id = this.str('session_id'); return SESSION_ID.test(id) ? id : this.bad('session_id', `is not a session id: ${JSON.stringify(id)}`) }
  version(): number { const v = this.raw.protocol_version; return v === VLA_PROTOCOL_VERSION ? v : this.bad('protocol_version', `is ${JSON.stringify(v)}, not ${VLA_PROTOCOL_VERSION}`) }
  rect(name: string): VlaRect {
    const m = this.map(name), r = { x: this.int('x', m), y: this.int('y', m), w: this.int('w', m), h: this.int('h', m) }
    return r.w >= 1 && r.h >= 1 ? r : this.bad(name, 'needs a positive size')
  }
  row(value: unknown, name: string): VlaRow {
    if (!Array.isArray(value) || value.length !== ROW_WIDTH || !value.every(n => typeof n === 'number' && Number.isFinite(n))) this.bad(name, `must have ${ROW_WIDTH} finite numbers`)
    return value as VlaRow
  }
  positive(name: string, from: Record<string, unknown>): number { const v = this.int(name, from); return v >= 1 ? v : this.bad(name, 'must be at least 1') }
}

/** Checks a raw map and returns it as a typed message. Throws on anything the protocol does not allow. */
export function validateVla(raw: unknown): VlaMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw instanceof Uint8Array) throw new Error('a message must be a map')
  const map = raw as Record<string, unknown>
  const type = map.type
  if (typeof type !== 'string' || !TYPES.has(type)) throw new Error(`unknown message type ${JSON.stringify(type)}`)
  const r = new Reader(map, type)
  switch (type) {
    case 'config': {
      const platform = r.str('platform')
      if (platform !== 'macos' && platform !== 'linux') throw new Error(`bad config message: unknown platform ${platform}`)
      return { type, protocol_version: r.version(), package_version: r.str('package_version'), platform, features: r.strings('features') }
    }
    case 'server_config': {
      // The version first: a server on another protocol is named as that, not as a missing field.
      const version = r.version()
      const s = r.map('image_schedule'), p = r.map('play'), c = r.map('combine'), numbers = r.map('numbers', c)
      const model = map.model
      return {
        type, protocol_version: version, control_hz: r.positive('control_hz', map),
        image_schedule: { request_stride: r.positive('request_stride', s), images_per_request: r.positive('images_per_request', s), image_stride: r.positive('image_stride', s), image_on_every_capture: r.bool('image_on_every_capture', s) },
        play: { button_threshold: r.num('button_threshold', p), cursor_deadzone: r.num('cursor_deadzone', p), scroll_threshold: r.num('scroll_threshold', p), scroll_gain: r.num('scroll_gain', p) },
        combine: { name: r.str('name', c), numbers: Object.fromEntries(Object.keys(numbers).map(k => [k, r.num(k, numbers)])) },
        allowed_features: r.strings('allowed_features'),
        ...(typeof model === 'string' ? { model } : {}),
      }
    }
    case 'view': return { type, display: r.rect('display'), wanted: r.rect('wanted') }
    case 'view_set': return { type, capture: r.rect('capture') }
    case 'view_refused': return { type, reason: r.str('reason') }
    case 'warmup': {
      if (!(map.frame instanceof Uint8Array)) throw new Error('bad warmup message: field frame must be bytes')
      return { type, frame: map.frame }
    }
    case 'warmup_done': case 'keepalive': return { type }
    case 'session_begin': case 'session_ready': case 'session_end': case 'session_ended': return { type, session_id: r.session() }
    case 'instruction': {
      const text = r.str('text')
      if (!text.trim()) throw new Error('bad instruction message: the instruction is blank')
      return { type, session_id: r.session(), text, frame_id: r.int('frame_id') }
    }
    case 'obs': {
      const frame = map.frame ?? null
      if (frame !== null && !(frame instanceof Uint8Array)) throw new Error('bad obs message: field frame must be JPEG bytes or nil')
      return { type, session_id: r.session(), frame, state: r.row(map.state, 'state'), frame_id: r.int('frame_id'), t: r.num('t'), request: r.bool('request') }
    }
    case 'obs_ack': return { type, session_id: r.session(), frame_id: r.int('frame_id') }
    default: {
      const rows = r.list('rows').map(row => r.row(row, 'rows'))
      if (!rows.length) throw new Error('bad actions message: actions carry no rows')
      const first = r.int('first_frame_id'), read = r.int('read_frame_id'), status = map.step_status
      if (first <= read) throw new Error(`bad actions message: first_frame_id ${first} is not after read_frame_id ${read}`)
      if (status !== undefined && !STEP_STATUSES.includes(status as string)) throw new Error(`bad actions message: unknown step_status ${JSON.stringify(status)}`)
      return { type: 'actions', session_id: r.session(), rows, first_frame_id: first, read_frame_id: read, inference_ms: r.num('inference_ms'), ...(status !== undefined ? { step_status: status as VlaStepStatus } : {}) }
    }
  }
}

/** A message as the bytes that go on the wire. Validates first, so nothing malformed is ever sent. */
export function encodeVla(message: VlaMessage): Uint8Array { return encode(validateVla(message)) }

export function decodeVla(data: Uint8Array | ArrayBuffer): VlaMessage {
  let raw: unknown
  try { raw = decode(data instanceof Uint8Array ? data : new Uint8Array(data)) } catch (error) { throw new Error(`not msgpack: ${error instanceof Error ? error.message : String(error)}`) }
  return validateVla(raw)
}

// Steps

/** A chunk of rows on the frame clock: `source.rows[i]` plays at frame `start + i`, and `end` is the first frame after it. */
export interface VlaStep { start: number; end: number; source: VlaActions }

/** Whether a chunk presses the left or the right button twice (a double click), counted as rising edges. */
export function pressesTwice(rows: readonly VlaRow[], buttonAt: number): boolean {
  for (const column of [2, 3] as const) {
    let before = false, presses = 0
    for (const row of rows) {
      const now = row[column] >= buttonAt
      if (now && !before) presses += 1
      before = now
    }
    if (presses >= 2) return true
  }
  return false
}

/**
 * Which row plays at which frame, and at which frame the next chunk is asked for. Frames are counted by the caller:
 * one per observation sent.
 */
export class VlaStepPlayer {
  private steps: VlaStep[] = []
  private lastRequestFrame: number | undefined
  private requestAfter = 0
  private awaiting = false
  private requestStride: number
  private buttonAt: number

  constructor(requestStride: number, buttonAt: number) { this.requestStride = Math.max(1, requestStride); this.buttonAt = buttonAt }

  /** A request is out and its chunk has not come yet. */
  get awaitingStep(): boolean { return this.awaiting }
  /** The steps still to play, oldest first. */
  get pending(): readonly VlaStep[] { return this.steps }

  /** Takes a chunk that arrived before frame `frame` was played. It queues behind whatever is still playing. */
  accept(frame: number, source: VlaActions): VlaStep {
    const live = this.steps.filter(s => s.end > frame)
    const start = Math.max(frame, ...live.map(s => s.end))
    const step = { start, end: start + source.rows.length, source }
    this.steps = [...live, step]
    this.awaiting = false
    // A double click is played whole: a chunk asked for in the middle of it could cut the second press.
    this.requestAfter = pressesTwice(source.rows, this.buttonAt)
      ? step.end
      // The answer takes about as many frames as this one did, so ask that long before the step runs out.
      : step.start + Math.max(1, source.rows.length - (source.first_frame_id - source.read_frame_id))
    return step
  }

  /** Whether the observation for this frame should ask for a chunk. */
  requestDue(frame: number): boolean {
    if (this.lastRequestFrame === undefined) return true
    return !this.awaiting && frame >= this.requestAfter && frame - this.lastRequestFrame >= this.requestStride
  }

  /** The observation for this frame asked for a chunk. */
  requested(frame: number): void { this.lastRequestFrame = frame; this.awaiting = true }

  /** The row to play at this frame, if a step covers it. */
  row(frame: number): VlaRow | undefined {
    const step = this.steps.find(s => s.start <= frame && frame < s.end)
    return step?.source.rows[frame - step.start]
  }
}

// Transport

export interface VlaTransport {
  send(data: Uint8Array): void
  /** The next binary message. Rejects at the timeout or when the connection closes. */
  recv(timeoutMs: number): Promise<Uint8Array>
  /** Resolves once the other side has seen the close, so a single-occupant server is free for the next client. */
  close(): void | Promise<void>
}
export type VlaConnector = (url: string, timeoutMs: number) => Promise<VlaTransport>

export class VlaClosed extends Error {
  readonly code?: number
  constructor(message: string, code?: number) { super(message); this.name = 'VlaClosed'; if (code !== undefined) this.code = code }
}

/** The default transport: Node's built-in WebSocket with binary frames. */
export const connectVlaWebSocket: VlaConnector = (url, timeoutMs) => new Promise<VlaTransport>((resolve, reject) => {
  const inbox: Uint8Array[] = []
  let waiter: { resolve(data: Uint8Array): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | undefined
  let closed: VlaClosed | undefined
  let opened = false
  let socket: WebSocket
  try { socket = new WebSocket(url) } catch (error) { reject(new VlaClosed(error instanceof Error ? error.message : String(error))); return }
  socket.binaryType = 'arraybuffer'
  const connectTimer = setTimeout(() => { if (!opened) { closed = new VlaClosed(`no connection within ${timeoutMs} ms`); try { socket.close() } catch { /* never opened */ } reject(closed) } }, timeoutMs)
  const end = (error: VlaClosed) => {
    clearTimeout(connectTimer)
    closed ??= error
    if (!opened) reject(closed)
    if (waiter) { clearTimeout(waiter.timer); waiter.reject(closed); waiter = undefined }
  }
  socket.addEventListener('open', () => {
    clearTimeout(connectTimer)
    if (closed) { try { socket.close() } catch { /* closing anyway */ } return }
    opened = true
    resolve({
      send: data => { if (closed) throw closed; socket.send(data as Uint8Array<ArrayBuffer>) },
      recv: ms => new Promise<Uint8Array>((res, rej) => {
        const ready = inbox.shift()
        if (ready) { res(ready); return }
        if (closed) { rej(closed); return }
        waiter = { resolve: res, reject: rej, timer: setTimeout(() => { waiter = undefined; rej(new VlaClosed(`no message within ${ms} ms`)) }, ms) }
      }),
      close: () => new Promise<void>(done => {
        end(new VlaClosed('closed here'))
        if (socket.readyState === WebSocket.CLOSED) { done(); return }
        const timer = setTimeout(done, 500)
        socket.addEventListener('close', () => { clearTimeout(timer); done() })
        try { socket.close() } catch { clearTimeout(timer); done() }
      }),
    })
  })
  socket.addEventListener('message', event => {
    const data = typeof event.data === 'string' ? new TextEncoder().encode(event.data) : new Uint8Array(event.data as ArrayBuffer)
    if (waiter) { clearTimeout(waiter.timer); const w = waiter; waiter = undefined; w.resolve(data) } else inbox.push(data)
  })
  socket.addEventListener('error', () => end(new VlaClosed(`cannot reach ${url}`)))
  socket.addEventListener('close', event => end(new VlaClosed(`the server closed the connection${event.code ? ` (${event.code}${event.reason ? ` ${event.reason}` : ''})` : ''}`, event.code)))
})

// Backend

export interface VlaBackendOptions {
  /** WebSocket URLs, for example `['ws://127.0.0.1:8765/ws']`. None means the backend is unconfigured. */
  endpoints?: readonly string[]
  /** How long a failed endpoint is left alone. */
  cooldownMs?: number
  /** How long an endpoint that refused because it already has a client is left alone. */
  busyCooldownMs?: number
  /** How many times an instruction tries again when the server says it is occupied, and how long between. */
  busyRetries?: number
  busyRetryMs?: number
  /** Connect and handshake budget for a health probe. */
  healthTimeoutMs?: number
  /** How long a good probe is believed. */
  healthTtlMs?: number
  connectTimeoutMs?: number
  /** Budget for a single reply during a run. */
  recvTimeoutMs?: number
  /** How many `obs` frames may be sent before their `obs_ack` is back. Default 4; 1 is the old send-and-wait. */
  maxInFlightAcks?: number
  /** How long an instruction may wait for an endpoint. */
  queueTimeoutMs?: number
  platform?: VlaPlatform
  surface?: SurfaceTarget
  connect?: VlaConnector
  now?(): number
  sleep?(ms: number): Promise<void>
}

export type VlaEndRule = 'release' | 'status'
export interface VlaRunOptions {
  /** `release`: done when a button comes up (a click or a drag). `status`: done when the model says so. */
  endRule?: VlaEndRule
  timeoutMs?: number
  /**
   * Send one frame first so the model is warm for this frame size. Left out, it is sent only when this endpoint has
   * not yet been warmed for the size (the server takes no session for a size it has not seen). `true` always sends
   * it, `false` never does.
   */
  warmup?: boolean
  /** Include per-observation timing and pointer state, without images. */
  trace?: boolean
  /** Minimum time and number of inference chunks spent stuck before handing back. False disables. */
  noProgress?: false | { windowMs?: number; minCalls?: number }
}

interface FrameTrace {
  frameId: number
  sentMs: number
  request: boolean
  sourceSeq?: number
  frameAgeMs?: number
  pointer: Point & { left: boolean; right: boolean }
  streamFrameMs: number
  pointerStepMs?: number
  ackRttMs?: number
  actionRttMs?: number
  deadlineMissed: boolean
}

function latency(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b)
  const rank = (p: number): number | null => sorted.length ? Math.round(sorted[Math.ceil(sorted.length * p) - 1]! * 1000) / 1000 : null
  return { p50: rank(0.5), p95: rank(0.95) }
}

class RunTiming {
  private sources = new Set<number>()
  private reused = 0
  private acks = new Map<number, number>()
  private requests = new Map<number, number>()
  private ack: number[] = []
  private action: number[] = []
  pointer: number[] = []
  stream: number[] = []
  misses = 0
  trace?: FrameTrace[]
  constructor(trace?: boolean) { if (trace === true) this.trace = [] }
  get inFlight() { return this.acks.size }

  sent(id: number, at: number, request: boolean, seq?: number) {
    this.acks.set(id, at)
    if (request) this.requests.set(id, at)
    if (seq === undefined) return
    if (this.sources.has(seq)) this.reused++
    this.sources.add(seq)
  }

  received(m: VlaActions | VlaObsAck, now: number) {
    const ack = m.type === 'obs_ack'
    const id = ack ? m.frame_id : m.read_frame_id
    const pending = ack ? this.acks : this.requests
    const at = pending.get(id)
    if (at === undefined) return
    pending.delete(id)
    const rtt = now - at
    const entry = this.trace?.[id]
    if (entry) entry[ack ? 'ackRttMs' : 'actionRttMs'] = rtt
    if (ack) this.ack.push(rtt)
    else this.action.push(rtt)
  }

  summary(observationsSent: number) {
    return {
      observationsSent, distinctSourceFrames: this.sources.size, reusedFrames: this.reused,
      untrackedFrames: observationsSent - this.sources.size - this.reused, deadlineMisses: this.misses,
      pointerStepMs: latency(this.pointer), streamFrameMs: latency(this.stream),
      ackRttMs: latency(this.ack), actionRttMs: latency(this.action),
    }
  }
}

/** Only hand back after repeated model decisions in a stationary or reversing cluster. Measure in
 * stream pixels so magnification gives a small real approach more room. Never cut a queued press. */
class ProgressWindow {
  private samples: (Point & { at: number; call: number })[] = []
  private windowMs: number
  private minCalls: number
  constructor(options: Exclude<VlaRunOptions['noProgress'], false>) {
    this.windowMs = options?.windowMs ?? 2200
    this.minCalls = options?.minCalls ?? 10
    if (!Number.isFinite(this.windowMs) || this.windowMs <= 0 || !Number.isSafeInteger(this.minCalls) || this.minCalls < 2) {
      throw new ScreenRefusal('bad_request', 'noProgress requires positive windowMs and integer minCalls >= 2')
    }
  }

  stuck(point: Point, at: number, call: number): boolean {
    const path = this.samples
    path.push({ x: point.x, y: point.y, at, call })
    while (path.length > 1 && path[1]!.at <= at - this.windowMs && call - path[1]!.call + 1 >= this.minCalls) path.shift()
    const first = path[0]!
    if (at - first.at < this.windowMs || call - first.call + 1 < this.minCalls) return false
    // Reject sustained drift even when each individual step is tiny. Compare the two halves to
    // avoid mistaking a long approach followed by a single return to its start for a loop.
    const half = Math.floor(path.length / 2)
    for (const axis of ['x', 'y'] as const) {
      let min = Infinity, max = -Infinity, early = 0, late = 0, travel = 0
      for (const [i, sample] of path.entries()) {
        const v = sample[axis]
        min = Math.min(min, v); max = Math.max(max, v)
        if (i < half) early += v
        else if (i >= path.length - half) late += v
        if (i) travel += Math.abs(v - path[i - 1]![axis])
      }
      const span = max - min
      if (span > 32 || Math.abs(early - late) / half > Math.max(1, span * 0.2) || (span > 0.5 && travel < 3 * span)) return false
    }
    return true
  }
}

interface PartialDrag {
  partialDelivery: true
  /** True only when cleanup lifted live input. Discarded buffered presses do not count. */
  releasedByCleanup?: true
  dragStart: Point
  dragEnd: Point
  displacement: { dx: number; dy: number }
}

class InterruptedDrag extends Error {
  delivery: PartialDrag
  constructor(cause: unknown, delivery: PartialDrag) {
    super(errorText(cause), { cause })
    this.delivery = delivery
  }
}

interface VlaRunView extends VlaSurfaceView {
  /** Pixels before view_set. */
  surfaceSize: Size
  /** Negotiated model stream dimensions, also named explicitly for JPEG consumers. */
  streamSize: Size
  jpegSize: Size
  /** Model crop in surface pixels, including any padding beyond the window. */
  capture: VlaRect
  /** Intersection of the surface and capture, relative to the JPEG's top left. */
  contentInJpeg: Frame
  padded: boolean
  endJpeg: Point
  magnification: number
}

/** One half-open rectangle for both the press boundary and the receipt. */
function jpegContent(surface: Size, capture: VlaRect): Frame {
  const x = clamp(-capture.x, 0, capture.w), y = clamp(-capture.y, 0, capture.h)
  const width = clamp(surface.width - capture.x, x, capture.w) - x
  const height = clamp(surface.height - capture.y, y, capture.h) - y
  return { x, y, width, height }
}

function runView(surface: VlaSurface, capture: VlaRect): VlaRunView {
  const surfaceSize = { width: surface.width, height: surface.height }
  // A virtual surface has only its own pixel coordinate system.
  const whole = { x: 0, y: 0, ...surfaceSize }
  const view = surface.view ?? { windowFrame: whole, requestedRoi: null, effectiveRoi: whole, fullStreamSize: surfaceSize }
  const longest = (size: Size) => Math.max(size.width, size.height)
  // Use the source stream density. Neither a JPEG crop nor black padding rescales its pixels.
  const magnification = (longest(surfaceSize) / longest(view.effectiveRoi)) / (longest(view.fullStreamSize) / longest(view.windowFrame))
  const jpegSize = { width: capture.w, height: capture.h }
  const contentInJpeg = jpegContent(surface, capture)
  const padded = contentInJpeg.width !== capture.w || contentInJpeg.height !== capture.h
  const endJpeg = { x: surface.mouse.x - capture.x, y: surface.mouse.y - capture.y }
  return { ...view, surfaceSize, capture, streamSize: jpegSize, jpegSize, contentInJpeg, padded, endJpeg, magnification }
}

export interface VlaRunResult extends Partial<PartialDrag> {
  view: VlaRunView
  telemetry: ReturnType<RunTiming['summary']>
  trace?: FrameTrace[]
  reason?: 'no_progress'
  /** Final pointer relative to the JPEG origin. end remains in surface pixels. */
  endJpeg: Point
  /** Count of blocked button downs, once per suppressed gesture per button. */
  suppressedOutOfRoiPresses?: number
  /** Final pointer in window points for helper surfaces. */
  endWindow?: Point
  ok: boolean
  instruction: string
  /** `released:left`, `released:right`, `status:complete`, `status:impossible`, `no_progress` or `timeout`. */
  outcome: string
  elapsedMs: number
  queuedMs: number
  frames: number
  calls: number
  inferenceMsAvg?: number
  end: { x: number; y: number }
  endpoint: string
  model?: string
  /** Whether this instruction paid for a warmup frame first. In a sequence only the first one can. */
  warmed?: boolean
  /** How long that warmup took. Not part of `elapsedMs`. Present when `warmed`. */
  warmupMs?: number
  /** What the surface's last act of this instruction did, when the surface reports it (a helper window does). */
  effect?: ActEffect
  /** Whether any act of this instruction took the foreground. */
  tookFocus?: boolean
  /** Foreground restoration is only known after lease handback. Null until reported, or if no take. */
  focusRestored?: boolean | null
  /** Why the front was left as it is, beside a false `focusRestored`, when the helper says. */
  focusNote?: string
}

/** One connection, past the handshake. */
interface VlaLink { endpoint: Endpoint; transport: VlaTransport; config: VlaServerConfig; capture: VlaRect; queuedMs: number; warmed: boolean; warmupMs?: number }

export interface VlaEndpointStatus {
  url: string
  circuit: 'closed' | 'open'
  /** Milliseconds until the endpoint is tried again. */
  retryInMs: number
  active: boolean
  failures: number
  lastError?: string
  lastOkAt?: number
  model?: string
  controlHz?: number
  latencyMs?: number
}

interface Endpoint {
  url: string
  openUntil: number
  failures: number
  active: boolean
  lastError?: string
  lastOkAt?: number
  model?: string
  controlHz?: number
  latencyMs?: number
  probing?: Promise<boolean>
  /** Frame sizes (`<w>x<h>`) this endpoint has been warmed for since it last failed. */
  warmed: Set<string>
}
interface Waiter { resolve(endpoint: Endpoint): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

const unavailable = (message: string, detail: Record<string, unknown> = {}, retryable = true): ScreenRefusal => new ScreenRefusal('vla_unavailable', message, { retryable, detail })
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** The surface (a window stream, a page) failed, not the pointer model. Carries what it threw. */
class SurfaceFailure extends Error {
  readonly thrown: unknown
  constructor(thrown: unknown) { super(errorText(thrown)); this.name = 'SurfaceFailure'; this.thrown = thrown }
}
/** A surface call, with whatever it throws marked as the surface's own, so it is never counted against an endpoint. */
async function onSurface<T>(call: () => Promise<T>): Promise<T> {
  try { return await call() } catch (thrown) { throw new SurfaceFailure(thrown) }
}

export class VlaBackend implements CapabilityBackend {
  readonly id = 'vla' as const
  readonly surface: SurfaceTarget
  private endpoints: Endpoint[]
  private waiters: Waiter[] = []
  private sessions = 0
  private options: VlaBackendOptions

  constructor(options: VlaBackendOptions = {}) {
    this.options = options
    this.surface = options.surface ?? 'local-macos'
    this.endpoints = [...new Set(options.endpoints ?? [])].filter(Boolean).map(url => ({ url, openUntil: 0, failures: 0, active: false, warmed: new Set<string>() }))
  }

  get configured(): boolean { return this.endpoints.length > 0 }
  get cooldownMs(): number { return this.options.cooldownMs ?? 30_000 }
  /** Instructions waiting for an endpoint. */
  get queued(): number { return this.waiters.length }

  private now(): number { return this.options.now?.() ?? Date.now() }
  private sleep(ms: number): Promise<void> { return this.options.sleep?.(ms) ?? new Promise(r => setTimeout(r, ms)) }
  private connector(): VlaConnector { return this.options.connect ?? connectVlaWebSocket }
  private isOpen(e: Endpoint): boolean { return this.now() < e.openUntil }

  status(): { configured: boolean; queued: number; endpoints: VlaEndpointStatus[] } {
    const now = this.now()
    return {
      configured: this.configured, queued: this.waiters.length,
      endpoints: this.endpoints.map(e => ({
        url: e.url, circuit: now < e.openUntil ? 'open' as const : 'closed' as const, retryInMs: Math.max(0, e.openUntil - now), active: e.active, failures: e.failures,
        ...(e.lastError ? { lastError: e.lastError } : {}), ...(e.lastOkAt !== undefined ? { lastOkAt: e.lastOkAt } : {}),
        ...(e.model ? { model: e.model } : {}), ...(e.controlHz ? { controlHz: e.controlHz } : {}), ...(e.latencyMs !== undefined ? { latencyMs: e.latencyMs } : {}),
      })),
    }
  }

  /** Forget every failure and probe result, so the next call probes again. */
  reset(): void { for (const e of this.endpoints) { e.openUntil = 0; e.failures = 0; e.lastOkAt = undefined; e.lastError = undefined; e.warmed.clear() } }

  /**
   * Whether a pointer model can be reached. Never slow: unconfigured and open circuits answer without I/O, a recent
   * good probe is believed, and a fresh probe has `healthTimeoutMs`.
   */
  async health(options: { force?: boolean } = {}): Promise<BackendHealth> {
    const base = { id: this.id, surface: this.surface }
    if (!this.configured) return { ...base, available: false, reason: 'unconfigured', checkedAt: this.now() }
    if (options.force) for (const e of this.endpoints) { e.openUntil = 0; e.lastOkAt = undefined }
    const wasOpen = this.endpoints.every(e => this.isOpen(e))
    const up = await Promise.all(this.endpoints.map(e => this.endpointHealthy(e)))
    const status = this.status()
    const available = up.some(Boolean)
    return {
      ...base, available, checkedAt: this.now(),
      // `circuit_open`: not even tried, a recent failure is still cooling down. `unreachable`: tried just now.
      ...(available ? {} : { reason: wasOpen ? 'circuit_open' : 'unreachable' }),
      detail: { endpoints: status.endpoints, queued: status.queued },
    }
  }

  async isAvailable(): Promise<boolean> { return (await this.health()).available }

  private endpointHealthy(e: Endpoint): Promise<boolean> {
    // In use by one of our own instructions: it is plainly alive, and a probe would be refused as a second client.
    if (e.active) return Promise.resolve(true)
    if (this.isOpen(e)) return Promise.resolve(false)
    if (e.lastOkAt !== undefined && this.now() - e.lastOkAt < (this.options.healthTtlMs ?? 5_000)) return Promise.resolve(true)
    return e.probing ??= this.probe(e).finally(() => { e.probing = undefined })
  }

  private async probe(e: Endpoint): Promise<boolean> {
    e.active = true
    const started = this.now()
    let transport: VlaTransport | undefined
    try {
      const budget = this.options.healthTimeoutMs ?? 1_500
      transport = await this.connector()(e.url, budget)
      await this.hello(e, transport, budget)
      e.latencyMs = this.now() - started
      return true
    } catch (error) {
      this.trip(e, error)
      return false
    } finally {
      try { await transport?.close() } catch { /* already closed */ }
      this.release(e)
    }
  }

  private async hello(e: Endpoint, transport: VlaTransport, timeoutMs: number): Promise<VlaServerConfig> {
    transport.send(encodeVla({ type: 'config', protocol_version: VLA_PROTOCOL_VERSION, package_version: VLA_PACKAGE_VERSION, platform: this.options.platform ?? 'macos', features: [] }))
    const reply = decodeVla(await transport.recv(timeoutMs))
    if (reply.type !== 'server_config') throw new Error(`expected server_config, got ${reply.type}`)
    e.lastOkAt = this.now(); e.failures = 0; e.lastError = undefined; e.openUntil = 0
    e.controlHz = reply.control_hz
    if (reply.model) e.model = reply.model
    return reply
  }

  private trip(e: Endpoint, error: unknown): void {
    const busy = error instanceof VlaClosed && error.code === VLA_CLOSE_REFUSED
    e.failures += 1
    e.lastError = busy ? 'the server already has a client' : errorText(error)
    e.lastOkAt = undefined
    // A server that failed may have restarted cold. One that is merely occupied has not.
    if (!busy) e.warmed.clear()
    e.openUntil = this.now() + (busy ? this.options.busyCooldownMs ?? 2_000 : this.cooldownMs)
    // Nobody left to serve the queue: say so now instead of at each waiter's timeout.
    if (this.endpoints.every(x => this.isOpen(x)) && !this.endpoints.some(x => x !== e && x.active)) {
      for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.reject(unavailable(`no pointer model endpoint is reachable (${e.lastError})`, { endpoints: this.status().endpoints })) }
    }
  }

  private acquire(): Promise<Endpoint> {
    const usable = this.endpoints.filter(e => !this.isOpen(e))
    if (!this.configured) return Promise.reject(unavailable('no pointer model endpoint is configured', { reason: 'unconfigured' }, false))
    if (!usable.length) return Promise.reject(unavailable(`every pointer model endpoint failed recently; trying again in ${Math.ceil(Math.min(...this.endpoints.map(e => e.openUntil - this.now())) / 1000)} s`, { reason: 'circuit_open', endpoints: this.status().endpoints }))
    const free = usable.find(e => !e.active)
    if (free && !this.waiters.length) { free.active = true; return Promise.resolve(free) }
    const timeoutMs = this.options.queueTimeoutMs ?? 60_000
    return new Promise<Endpoint>((resolve, reject) => {
      const waiter: Waiter = {
        resolve, reject,
        timer: setTimeout(() => {
          const position = this.waiters.indexOf(waiter) + 1
          this.waiters = this.waiters.filter(w => w !== waiter)
          reject(new ScreenRefusal('busy', `the pointer model is busy; still queued at position ${position} after ${Math.round(timeoutMs / 1000)} s`, { retryable: true, detail: { position } }))
        }, timeoutMs),
      }
      this.waiters.push(waiter)
    })
  }

  private release(e: Endpoint): void {
    e.active = false
    if (this.isOpen(e)) return
    const waiter = this.waiters.shift()
    if (!waiter) return
    clearTimeout(waiter.timer)
    e.active = true
    waiter.resolve(e)
  }

  /** One instruction, played on the surface. Queues behind other callers when every endpoint is in use. */
  async run(surface: VlaSurface, instruction: string, options: VlaRunOptions = {}): Promise<VlaRunResult> {
    return (await this.runSequence(surface, [instruction], options))[0]!
  }

  /**
   * Several instructions over one connection, in order, stopping at the first that does not succeed (a nested menu
   * is one instruction per level). The endpoint is held for the whole sequence.
   */
  async runSequence(surface: VlaSurface, instructions: readonly string[], options: VlaRunOptions = {}): Promise<VlaRunResult[]> {
    if (!instructions.length || instructions.some(i => !i.trim())) throw new ScreenRefusal('bad_request', 'a pointer model instruction cannot be blank')
    return this.connected(surface, options, async link => {
      const results: VlaRunResult[] = []
      for (const instruction of instructions) {
        // The warmup was paid once, before the first instruction.
        const result = await this.play(results.length ? { ...link, warmed: false, warmupMs: undefined } : link, surface, instruction, options)
        results.push(result)
        if (!result.ok) break
      }
      return results
    }).catch(error => {
      // Includes queue and handshake refusals, before a session or act exists.
      // Lease handback can replace null with the helper's actual restoration result.
      if (!surface.foreground || !(error instanceof ScreenRefusal)) throw error
      const { tookFocus = surface.lastAct?.tookFocus ?? false } = surface
      throw new ScreenRefusal(error.code, error.message, {
        retryable: error.retryable,
        detail: { tookFocus, focusRestored: surface.lastAct?.focusRestored ?? null, ...error.detail },
      })
    })
  }

  /**
   * Warms an endpoint for this surface's frame size ahead of time, so the first instruction does not pay for it.
   * `warmed` is false when the endpoint already was. Queues like an instruction does.
   */
  async warm(surface: VlaSurface): Promise<{ endpoint: string; capture: VlaRect; warmed: boolean }> {
    return this.connected(surface, {}, async link => ({ endpoint: link.endpoint.url, capture: link.capture, warmed: link.warmed }))
  }

  /**
   * One connection to an endpoint, taken through the handshake: config, the view, the captured rect set on the
   * surface, and a warmup when this frame size needs one. `body` then has the endpoint to itself.
   */
  private async connected<T>(surface: VlaSurface, options: VlaRunOptions, body: (link: VlaLink) => Promise<T>): Promise<T> {
    const queuedAt = this.now()
    let busyTries = 0
    for (;;) {
      const e = await this.acquire()
      const queuedMs = this.now() - queuedAt
      let transport: VlaTransport | undefined
      let started = false
      let cut = false
      let negotiated: VlaRect | undefined
      try {
        transport = await this.connector()(e.url, this.options.connectTimeoutMs ?? 3_000)
        const config = await this.hello(e, transport, this.options.recvTimeoutMs ?? 20_000)
        const width = Math.round(surface.width), height = Math.round(surface.height)
        const capture = await this.negotiate(transport, e.url, width, height, Boolean(surface.view?.requestedRoi))
        negotiated = capture
        const whole = capture.x === 0 && capture.y === 0 && capture.w === width && capture.h === height
        if (!whole && !surface.setCaptureRect) {
          throw new ScreenRefusal('vla_unavailable', `the pointer model wants a ${capture.w}x${capture.h} frame of a ${width}x${height} surface that cannot cut its frames`, { detail: { endpoint: e.url, reason: 'capture_unsupported', capture } })
        }
        surface.setCaptureRect?.(whole ? undefined : capture)
        cut = !whole
        // After the rect is set, so the warmup frame is the size every later frame will be.
        const size = `${capture.w}x${capture.h}`
        const warm = options.warmup === true || (options.warmup !== false && !e.warmed.has(size))
        let warmupMs: number | undefined
        if (warm) {
          const warmAt = this.now()
          const frame = await onSurface(() => surface.captureJpeg())
          transport.send(encodeVla({ type: 'warmup', frame }))
          for (let m = await this.next(transport, 60_000); m.type !== 'warmup_done'; m = await this.next(transport, 60_000)) { /* drain */ }
          e.warmed.add(size)
          warmupMs = this.now() - warmAt
        }
        started = true
        return await body({ endpoint: e, transport, config, capture, queuedMs, warmed: warm, ...(warmupMs !== undefined ? { warmupMs } : {}) })
      } catch (failure) {
        const delivery = failure instanceof InterruptedDrag ? failure.delivery : undefined
        const receipt = {
          ...(negotiated && surface.view ? { view: runView(surface, negotiated) } : {}),
          ...delivery,
        }
        const error = failure instanceof InterruptedDrag ? failure.cause : failure
        // The window or page failed, not the server: the endpoint stays in service for the next caller.
        const refusal = error instanceof SurfaceFailure ? error.thrown : error
        if (refusal instanceof ScreenRefusal) {
          if (!Object.keys(receipt).length) throw refusal
          throw new ScreenRefusal(refusal.code, refusal.message, { retryable: delivery ? false : refusal.retryable, detail: { ...refusal.detail, ...receipt } })
        }
        if (error instanceof SurfaceFailure) {
          throw new ScreenRefusal('unavailable', `the surface the pointer model was driving failed: ${error.message}`, { retryable: !delivery, detail: { reason: 'surface_failed', endpoint: e.url, ...receipt } })
        }
        // Occupied is a passing state (a client that is just leaving), so it gets a moment before it counts.
        if (!started && error instanceof VlaClosed && error.code === VLA_CLOSE_REFUSED && busyTries++ < (this.options.busyRetries ?? 2)) {
          try { await transport?.close() } catch { /* already closed */ }
          transport = undefined
          await this.sleep(this.options.busyRetryMs ?? 150)
          continue
        }
        this.trip(e, error)
        // Nothing touched the surface yet, so another endpoint can take the instruction from the start.
        if (!started && this.endpoints.some(x => x !== e && !this.isOpen(x))) continue
        throw unavailable(`the pointer model at ${e.url} failed: ${errorText(error)}`, { endpoint: e.url, reason: started ? 'failed_mid_run' : 'unreachable', ...receipt }, !delivery)
      } finally {
        if (cut) { try { surface.setCaptureRect?.(undefined) } catch { /* the surface is gone */ } }
        try { await transport?.close() } catch { /* already closed */ }
        this.release(e)
      }
    }
  }

  private async negotiate(transport: VlaTransport, endpoint: string, width: number, height: number, roi: boolean): Promise<VlaRect> {
    const offer = (rect: VlaRect) => {
      transport.send(encodeVla({ type: 'view', display: rect, wanted: rect }))
      return this.next(transport, this.options.recvTimeoutMs ?? 20_000)
    }
    // Keep the real pixels anchored at (0, 0). WindowStream draws black past
    // those pixels. An unusual grid may need more room than the known grids.
    const first = roi ? roiDisplay(width, height) : { width, height }
    let rect = { x: 0, y: 0, w: first.width, h: first.height }
    let reply = await offer(rect)
    if (roi && reply.type === 'view_refused') {
      const fit = fitVlaDisplay(width, height)
      const fallback = fit.width !== rect.w || fit.height !== rect.h
        ? fit : { width: Math.max(width, 1280), height: Math.max(height, 960) }
      if (fallback.width !== rect.w || fallback.height !== rect.h) {
        rect = { x: 0, y: 0, w: fallback.width, h: fallback.height }
        reply = await offer(rect)
      }
    }
    if (reply.type === 'view_refused') throw new ScreenRefusal('vla_unavailable', `the pointer model refused a ${rect.w}x${rect.h} view: ${reply.reason}`, { detail: { endpoint, reason: 'view_refused' } })
    if (reply.type !== 'view_set') throw new Error(`expected view_set, got ${reply.type}`)
    return reply.capture
  }

  /** The next message that is not a keepalive. */
  private async next(transport: VlaTransport, timeoutMs: number): Promise<VlaMessage> {
    for (;;) {
      const m = decodeVla(await transport.recv(timeoutMs))
      if (m.type !== 'keepalive') return m
    }
  }

  private async play(link: VlaLink, surface: VlaSurface, instruction: string, options: VlaRunOptions): Promise<VlaRunResult> {
    const { endpoint: e, transport, config, capture } = link
    const endRule = options.endRule ?? 'release'
    const timeoutMs = options.timeoutMs ?? 8_000
    const recvMs = this.options.recvTimeoutMs ?? 20_000
    const maxInFlightAcks = Math.max(1, Math.floor(this.options.maxInFlightAcks ?? 4))
    const sid = `cs-${process.pid}-${++this.sessions}`
    const stepMs = 1000 / config.control_hz
    const buttonAt = config.play.button_threshold || 0.5
    const scrollAt = config.play.scroll_threshold || 0.5
    const scrollGain = config.play.scroll_gain || 1
    const deadzone = config.play.cursor_deadzone || 0
    const guard = surface.view?.requestedRoi ? new RoiPressGuard() : undefined
    const content = jpegContent(surface, capture)
    const inside = (u: number, v: number) => {
      const x = u * capture.w, y = v * capture.h
      return x >= content.x && x < content.x + content.width && y >= content.y && y < content.y + content.height
    }
    const player = new VlaStepPlayer(config.image_schedule.request_stride, buttonAt)
    const timing = new RunTiming(options.trace)
    let progress = endRule === 'release' && options.noProgress !== false ? new ProgressWindow(options.noProgress) : undefined
    // Keep health timestamps on wall time. The control loop needs a monotonic clock.
    const now = this.options.now ?? (() => performance.now())
    transport.send(encodeVla({ type: 'session_begin', session_id: sid }))
    while ((await this.next(transport, recvMs)).type !== 'session_ready') { /* drain */ }
    transport.send(encodeVla({ type: 'instruction', session_id: sid, text: instruction, frame_id: 0 }))

    let scrollAcc = 0, unreportedScroll = 0, frames = 0, calls = 0, inferenceMs = 0
    let outcome = 'timeout'
    let status: VlaStepStatus | undefined
    /** Where the pointer is held, as the model's fractions of the captured rect. */
    let held: [number, number] | undefined
    // What the surface says its acts did. Only acts of this instruction count, not ones left from the one before.
    let seenAct: ActResult | undefined = surface.lastAct, act: ActResult | undefined, tookFocus: boolean | undefined
    const noteAct = () => {
      const last = surface.lastAct
      if (!last || last === seenAct) return
      seenAct = act = last
      if (last.tookFocus !== undefined) tookFocus = tookFocus || last.tookFocus
    }
    const point = (x = surface.mouse.x, y = surface.mouse.y) => surface.windowPoint?.(x, y) ?? { x, y }
    let down: Point | undefined, partial: PartialDrag | undefined, moved = false
    const noteDrag = (pressed: boolean) => {
      if (!down && pressed) { down = point(); moved = false }
      if (!down) return
      const end = point()
      const displacement = { dx: end.x - down.x, dy: end.y - down.y }
      moved ||= displacement.dx !== 0 || displacement.dy !== 0
      if (moved && (!surface.bufferedMouse || !pressed)) {
        partial = { partialDelivery: true, dragStart: down, dragEnd: end, displacement }
      }
      if (!pressed) down = undefined
    }

    const ended = () => status === 'impossible' || (status !== undefined && endRule === 'status')
    const t0 = now(), stopAt = t0 + timeoutMs
    let deadline = t0 + stepMs
    let nextPlayable = 0, finishing = false
    let wake: (() => void) | undefined
    let receiveError: Error | undefined
    // A single reader owns the connection through session_ended. While the writer is in a
    // pointer or frame RPC, the current tick has already picked a row, even if it picked none.
    const receive = async () => {
      for (;;) {
        const m = decodeVla(await transport.recv(recvMs))
        if (!('session_id' in m) || m.session_id !== sid) continue
        if (m.type === 'session_ended') {
          if (!finishing) throw new VlaClosed('server ended the active session')
          return
        }
        if (m.type !== 'obs_ack' && m.type !== 'actions') continue
        timing.received(m, now())
        if (m.type === 'actions' && !finishing) {
          calls += 1; inferenceMs += m.inference_ms
          player.accept(nextPlayable, m)
          if (m.rows.some(r => r[2] >= buttonAt || r[3] >= buttonAt || Math.abs(r[4]) >= scrollAt)) progress = undefined
          if (m.step_status === 'complete' || m.step_status === 'impossible') status = m.step_status
        }
        if (timing.inFlight < maxInFlightAcks || ended()) wake?.()
      }
    }
    const pump = receive().catch(error => {
      receiveError = error instanceof Error ? error : new Error(String(error))
      wake?.()
    })
    const playRows = async () => {
      while (now() < stopAt && !ended()) {
        if (receiveError) throw receiveError
        nextPlayable = frames + 1
        const row = player.row(frames)
        let pointerStepMs: number | undefined
        if (row) {
          const scroll = Math.abs(row[4]) >= scrollAt ? row[4] : 0
          scrollAcc += scroll * scrollGain
          const ticks = Math.trunc(scrollAcc)
          scrollAcc -= ticks
          if (Math.abs(scroll) > Math.abs(unreportedScroll)) unreportedScroll = scroll
          let left = row[2] >= buttonAt, right = row[3] >= buttonAt
          // Release at the last held point, even if the release row wanders.
          const releasing = (surface.mouse.left && !left) || (surface.mouse.right && !right)
          if (!held || !releasing) {
            const dx = held ? row[0] - held[0] : 0, dy = held ? row[1] - held[1] : 0
            if (!held || deadzone === 0 || dx * dx + dy * dy >= deadzone * deadzone) held = [row[0], row[1]]
          }
          if (guard) {
            // Check both the prediction and the deadzone-filtered target. Clamping
            // first would turn a press on padding into a press on an edge control.
            const buttons = guard.filter(surface.mouse, left, right, inside(row[0], row[1]) && inside(...held))
            left = buttons.left
            right = buttons.right
          }
          // Model fractions -> negotiated capture -> magnified stream. The surface converts
          // stream pixels to window points, exactly once, for both cursor and pointer.
          const x = clamp(capture.x + clamp(held[0] * capture.w, 0, capture.w - 1), 0, surface.width - 1)
          const y = clamp(capture.y + clamp(held[1] * capture.h, 0, capture.h - 1), 0, surface.height - 1)
          // A lost acknowledgement does not mean a live press was never delivered.
          // Save the intended down point even on surfaces that update mouse only on reply.
          if (!surface.bufferedMouse && !down && ((left && !surface.mouse.left) || (right && !surface.mouse.right))) {
            down = point(x, y)
            moved = false
          }
          const before = now()
          const released: ReadonlySet<MouseButton> = await onSurface(() => surface.applyMouse(x, y, left, right, ticks))
          pointerStepMs = now() - before
          timing.pointer.push(pointerStepMs)
          noteAct()
          noteDrag(surface.mouse.left || surface.mouse.right)
          if (endRule === 'release' && released.size) { outcome = `released:${[...released].sort()[0]}`; break }
          if (progress?.stuck(surface.mouse, now(), calls) && !player.awaitingStep) { outcome = 'no_progress'; break }
          if (receiveError || ended() || now() >= stopAt) break
        }
        const before = now()
        const jpeg = await onSurface(() => surface.captureJpeg())
        const streamFrameMs = now() - before
        if (receiveError || ended() || now() >= stopAt) break
        const mouse = surface.mouse
        const request = player.requestDue(frames)
        const bytes = encodeVla({
          type: 'obs', session_id: sid, frame: jpeg,
          state: [clamp((mouse.x - capture.x) / capture.w, 0, 1), clamp((mouse.y - capture.y) / capture.h, 0, 1), mouse.left ? 1 : 0, mouse.right ? 1 : 0, unreportedScroll],
          frame_id: frames, t: frames / config.control_hz, request,
        })
        const sent = now()
        transport.send(bytes)
        timing.stream.push(streamFrameMs)
        timing.sent(frames, sent, request, surface.lastFrame?.sourceSeq)
        timing.trace?.push({
          frameId: frames, sentMs: sent - t0, request, ...surface.lastFrame,
          pointer: { ...point(), left: mouse.left, right: mouse.right }, pointerStepMs, streamFrameMs, deadlineMissed: false,
        })
        if (request) player.requested(frames)
        unreportedScroll = 0
        frames += 1
        if (timing.inFlight >= maxInFlightAcks) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, Math.max(0, stopAt - now()))
            wake = () => { clearTimeout(timer); resolve() }
          })
          wake = undefined
        }
        if (receiveError || ended()) break
        // Skip expired wall-clock slots, never protocol rows. Yield even on an overrun so
        // socket callbacks get a turn with a fast in-memory surface.
        const finished = now()
        if (finished > deadline) {
          timing.misses++
          if (timing.trace) timing.trace[frames - 1]!.deadlineMissed = true
          deadline += Math.floor((finished - deadline) / stepMs) * stepMs
        }
        const rest = Math.min(stopAt, deadline) - finished
        deadline += stepMs
        if (rest > 0) await this.sleep(rest)
        else await new Promise<void>(resolve => setImmediate(resolve))
      }
      if (ended()) outcome = `status:${status}`
    }

    let releasedByCleanup = false
    try {
      let playError: unknown
      try { await playRows() } catch (error) { playError = error }
      finishing = true
      // A live down was delivered even if the first move lost its reply. The start
      // is the last confirmed point in that case. Replaying could drag twice.
      if (down && !surface.bufferedMouse && !partial) {
        partial = { partialDelivery: true, dragStart: down, dragEnd: down, displacement: { dx: 0, dy: 0 } }
      }
      // A buffered press is still reversible. Committing it here would create new input on timeout.
      if (surface.mouse.left || surface.mouse.right) {
        try {
          if (surface.cancelMouse) releasedByCleanup = (await surface.cancelMouse()) ?? !surface.bufferedMouse
          else releasedByCleanup = (await surface.applyMouse(surface.mouse.x, surface.mouse.y, false, false, 0)).size > 0
          if (partial && releasedByCleanup) partial.releasedByCleanup = true
        } catch (error) {
          // Preserve the original refusal (e.g. takeover) if the release also fails.
          playError ??= new SurfaceFailure(error)
        }
      }
      noteAct()
      if (playError) throw playError
      if (receiveError) throw receiveError
      transport.send(encodeVla({ type: 'session_end', session_id: sid }))
      await pump
      if (receiveError) throw receiveError
    } catch (error) {
      if (partial) throw new InterruptedDrag(error, partial)
      throw error
    }
    const ok = outcome.startsWith('released') || outcome === 'status:complete'
    const done: ActResult | undefined = act
    const view = runView(surface, capture)
    return {
      ok, view, endJpeg: view.endJpeg,
      ...(guard?.suppressed ? { suppressedOutOfRoiPresses: guard.suppressed } : {}),
      ...(releasedByCleanup ? { releasedByCleanup: true } : {}),
      telemetry: timing.summary(frames), ...(timing.trace ? { trace: timing.trace } : {}),
      ...(outcome === 'no_progress' ? { reason: 'no_progress' as const } : {}),
      ...(!ok && partial ? partial : {}), ...(surface.windowPoint ? { endWindow: point() } : {}),
      instruction, outcome, elapsedMs: Math.round(now() - t0), queuedMs: link.queuedMs, frames, calls,
      ...(calls ? { inferenceMsAvg: Math.round(inferenceMs / calls * 10) / 10 } : {}),
      end: { x: surface.mouse.x, y: surface.mouse.y },
      endpoint: e.url, ...(e.model ? { model: e.model } : {}),
      warmed: link.warmed, ...(link.warmupMs !== undefined ? { warmupMs: link.warmupMs } : {}),
      ...(done?.effect ? { effect: done.effect } : {}),
      ...(tookFocus !== undefined || surface.foreground ? { tookFocus: tookFocus ?? false } : {}),
      ...(done?.focusRestored !== undefined || surface.foreground ? { focusRestored: done?.focusRestored ?? null } : {}),
    }
  }
}
