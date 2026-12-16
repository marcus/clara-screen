/**
 * An optional fast decision-model backend answering bounded typed questions (`noul`, `choice`, `score`) over
 * structured state and optional PNG/JPEG screenshots in a single forward pass.
 *
 * Optional by contract (like `VlaBackend`). With no endpoint configured, `health()` answers `unconfigured` at once
 * and never triggers network calls or token spend. Transport/5xx failures trip a per-endpoint circuit breaker for
 * `cooldownMs`, allowing callers and routes to fall back cleanly to deterministic AX/CDP/event paths.
 *
 * Speaks two vendor-neutral HTTP JSON dialects with zero external dependencies:
 * - `systemone`: System One HTTP JSON protocol (`POST /v1/systemone`, `{ model, state, questions, images? }` with
 *   optional Bearer auth and configurable requirements header).
 * - `google`: Direct Google Decisions API (`POST .../v1beta/decisions`, `{ model, input, questions }` with
 *   `x-goog-api-key` auth and ordered text + image parts).
 */
import { ScreenRefusal } from '../types.ts'
import type { BackendHealth, CapabilityBackend, SurfaceTarget } from './types.ts'

export type DecisionDialect = 'systemone' | 'google'
export type DecisionLocality = 'local' | 'hosted'

export type DecisionQuestion =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] }

export interface DecisionImage {
  mimeType: 'image/png' | 'image/jpeg'
  /** Raw base64 payload (without `data:...;base64,` prefix) or raw bytes. */
  data: string | Uint8Array
}

export interface DecisionRequest {
  model?: string
  /** Structured state (AX outline, candidate table, or plain text). */
  state: unknown
  /** Optional ordered PNG/JPEG screenshots. Refused if the chosen endpoint does not support images. */
  images?: readonly DecisionImage[]
  questions: Readonly<Record<string, DecisionQuestion>>
  timeoutMs?: number
  /** Optional pass-through routing hints (sent on `systemone` when `requirementsHeader` is configured). */
  requirements?: Record<string, unknown>
}

export interface DecisionAnswer {
  noul?: number
  choice?: string
  score?: number
  probabilities?: Record<string, number> | number[]
  confidence?: number
}

export interface DecisionUsage {
  inputTokens?: number
  outputTokens?: number
}

export interface DecisionResult {
  model: string
  dialect: DecisionDialect
  locality: DecisionLocality
  answers: Record<string, DecisionAnswer>
  latencyMs: number
  usage?: DecisionUsage
}

export interface DecisionEndpointConfig {
  url: string
  dialect?: DecisionDialect
  model?: string
  apiKey?: string
  apiKeyEnv?: string
  locality?: DecisionLocality
  supportsImages?: boolean
  maxImages?: number
  maxImageBytes?: number
  maxBodyBytes?: number
  timeoutMs?: number
  headers?: Record<string, string>
  /** Optional header name used to send JSON routing hints (such as `localOnly: true`) on `systemone` endpoints. */
  requirementsHeader?: string
}

export interface DecisionBackendOptions {
  endpoint?: DecisionEndpointConfig
  /** Optional local endpoint used automatically when `localOnly: true` is requested. */
  localEndpoint?: DecisionEndpointConfig
  surface?: SurfaceTarget
  cooldownMs?: number
  fetch?: typeof globalThis.fetch
  env?: (name: string) => string | undefined
  now?(): number
}

export interface DecisionCallOptions {
  localOnly?: boolean
  signal?: AbortSignal
}

export const DECISION_MAX_QUESTIONS = 1000
export const DECISION_MAX_IMAGES = 4
export const DECISION_MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const DECISION_MAX_BODY_BYTES = 16 * 1024 * 1024
export const DECISION_DEFAULT_TIMEOUT_MS = 15_000
export const DECISION_DEFAULT_COOLDOWN_MS = 30_000
const QUESTION_ID = /^[A-Za-z0-9_-]{1,64}$/
const ALLOWED_MIME: ReadonlySet<string> = new Set(['image/png', 'image/jpeg'])

interface ResolvedEndpoint {
  url: string
  dialect: DecisionDialect
  model: string
  apiKey?: string
  apiKeyEnv?: string
  locality: DecisionLocality
  supportsImages: boolean
  maxImages: number
  maxImageBytes: number
  maxBodyBytes: number
  timeoutMs: number
  headers?: Record<string, string>
  requirementsHeader?: string
  failedAt?: number
  lastError?: string
}

export function inferDecisionDialect(url: string): DecisionDialect {
  try {
    const parsed = new URL(url)
    if (parsed.hostname.endsWith('googleapis.com') || /\/decisions\/?$/.test(parsed.pathname)) return 'google'
  } catch { /* fall through */ }
  return 'systemone'
}

function resolveEndpoint(cfg: DecisionEndpointConfig): ResolvedEndpoint {
  const url = cfg.url.trim()
  if (!url) throw new ScreenRefusal('bad_config', 'decision endpoint url must not be empty')
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new ScreenRefusal('bad_config', `invalid decision endpoint url: ${url}`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ScreenRefusal('bad_config', `decision endpoint url must be http or https: ${url}`)
  }
  const dialect = cfg.dialect ?? inferDecisionDialect(url)
  const model = (cfg.model?.trim()) || (dialect === 'google' ? 'gemini-decision-2' : 'systemone')
  // Require locality to be configured explicitly; assume hosted otherwise so loopback gateways are never misclassified as local.
  const locality: DecisionLocality = cfg.locality ?? 'hosted'
  return {
    url,
    dialect,
    model,
    ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
    ...(cfg.apiKeyEnv !== undefined ? { apiKeyEnv: cfg.apiKeyEnv } : {}),
    locality,
    supportsImages: cfg.supportsImages ?? true,
    maxImages: cfg.maxImages ?? DECISION_MAX_IMAGES,
    maxImageBytes: cfg.maxImageBytes ?? DECISION_MAX_IMAGE_BYTES,
    maxBodyBytes: cfg.maxBodyBytes ?? DECISION_MAX_BODY_BYTES,
    timeoutMs: cfg.timeoutMs ?? DECISION_DEFAULT_TIMEOUT_MS,
    ...(cfg.headers ? { headers: { ...cfg.headers } } : {}),
    ...(cfg.requirementsHeader ? { requirementsHeader: cfg.requirementsHeader } : {}),
  }
}

export function validateDecisionQuestions(questions: unknown): asserts questions is Record<string, DecisionQuestion> {
  if (!questions || typeof questions !== 'object' || Array.isArray(questions)) {
    throw new ScreenRefusal('bad_request', 'questions must be a non-empty object mapping ids to noul, choice, or score definitions')
  }
  const entries = Object.entries(questions as Record<string, unknown>)
  if (entries.length === 0 || entries.length > DECISION_MAX_QUESTIONS) {
    throw new ScreenRefusal('bad_request', `questions must have between 1 and ${DECISION_MAX_QUESTIONS} entries`)
  }
  for (const [id, raw] of entries) {
    if (!QUESTION_ID.test(id)) {
      throw new ScreenRefusal('bad_request', `question id ${JSON.stringify(id)} must match [A-Za-z0-9_-]{1,64}`)
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ScreenRefusal('bad_request', `question ${id} must be an object`)
    }
    const q = raw as Record<string, unknown>
    if (typeof q.instructions !== 'string' || !q.instructions.trim()) {
      throw new ScreenRefusal('bad_request', `question ${id} needs non-empty instructions`)
    }
    if (q.type === 'noul') continue
    if (q.type === 'choice') {
      if (!q.criteria || typeof q.criteria !== 'object' || Array.isArray(q.criteria)) {
        throw new ScreenRefusal('bad_request', `choice question ${id} needs a criteria map of 2 to 255 options`)
      }
      const opts = Object.entries(q.criteria as Record<string, unknown>)
      if (opts.length < 2 || opts.length > 255) {
        throw new ScreenRefusal('bad_request', `choice question ${id} needs between 2 and 255 criteria options`)
      }
      for (const [key, desc] of opts) {
        if (!key.trim() || typeof desc !== 'string' || !desc.trim()) {
          throw new ScreenRefusal('bad_request', `choice question ${id} option ${JSON.stringify(key)} needs a non-empty description`)
        }
      }
      continue
    }
    if (q.type === 'score') {
      if (!Array.isArray(q.criteria) || q.criteria.length < 2 || q.criteria.length > 10) {
        throw new ScreenRefusal('bad_request', `score question ${id} needs a criteria array of 2 to 10 levels`)
      }
      if (q.criteria.some(level => typeof level !== 'string' || !level.trim())) {
        throw new ScreenRefusal('bad_request', `score question ${id} criteria levels must be non-empty strings`)
      }
      continue
    }
    throw new ScreenRefusal('bad_request', `question ${id} type must be noul, choice, or score`)
  }
}

function encodeImage(image: DecisionImage, maxImageBytes: number): { mimeType: 'image/png' | 'image/jpeg'; base64: string; bytes: number } {
  if (!ALLOWED_MIME.has(image.mimeType)) {
    throw new ScreenRefusal('bad_request', `decision image mimeType must be image/png or image/jpeg, got ${String(image.mimeType)}`)
  }
  let base64: string
  let bytes: number
  if (typeof image.data === 'string') {
    const stripped = image.data.replace(/^data:image\/(?:png|jpeg);base64,/i, '')
    base64 = stripped
    bytes = Buffer.byteLength(stripped, 'base64')
  } else {
    bytes = image.data.byteLength
    base64 = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString('base64')
  }
  if (bytes === 0) throw new ScreenRefusal('bad_request', 'decision image must not be empty')
  if (bytes > maxImageBytes) {
    throw new ScreenRefusal('bad_request', `decision image is ${bytes} bytes, over the ${maxImageBytes} byte limit`)
  }
  return { mimeType: image.mimeType, base64, bytes }
}

function stateToGoogleText(state: unknown): string {
  if (typeof state === 'string') return state
  if (state === undefined || state === null) return ''
  return JSON.stringify(state)
}

export function buildSystemOnePayload(model: string, request: DecisionRequest, images: readonly { mimeType: 'image/png' | 'image/jpeg'; base64: string }[]): string {
  const body: Record<string, unknown> = {
    model,
    state: request.state ?? '',
    questions: request.questions,
    ...(images.length ? { images: images.map(img => `data:${img.mimeType};base64,${img.base64}`) } : {}),
  }
  return JSON.stringify(body)
}

export function buildGoogleDecisionsPayload(model: string, request: DecisionRequest, images: readonly { mimeType: 'image/png' | 'image/jpeg'; base64: string }[]): string {
  const text = stateToGoogleText(request.state)
  let input: unknown = text
  if (images.length > 0) {
    const parts: Record<string, string>[] = []
    if (text) parts.push({ type: 'text', text })
    for (const img of images) parts.push({ type: 'image', mime_type: img.mimeType, data: img.base64 })
    input = parts
  }
  return JSON.stringify({ model, input, questions: request.questions })
}

function parseAnswer(raw: unknown): DecisionAnswer {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const obj = raw as Record<string, unknown>
  const out: DecisionAnswer = {}
  if (typeof obj.noul === 'number' && Number.isFinite(obj.noul)) out.noul = obj.noul
  else if (typeof obj.probability === 'number' && Number.isFinite(obj.probability)) out.noul = obj.probability
  if (typeof obj.choice === 'string') out.choice = obj.choice
  if (typeof obj.score === 'number' && Number.isFinite(obj.score)) out.score = obj.score
  if (Array.isArray(obj.probabilities) && obj.probabilities.every(n => typeof n === 'number' && Number.isFinite(n))) {
    out.probabilities = obj.probabilities
  } else if (obj.probabilities && typeof obj.probabilities === 'object' && !Array.isArray(obj.probabilities)) {
    const probs: Record<string, number> = {}
    for (const [k, v] of Object.entries(obj.probabilities as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) probs[k] = v
    }
    out.probabilities = probs
  }
  if (typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)) out.confidence = obj.confidence
  return out
}

function parseUsage(raw: unknown): DecisionUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const u = raw as Record<string, unknown>
  const input = typeof u.input_tokens === 'number' ? u.input_tokens
    : typeof u.total_input_tokens === 'number' ? u.total_input_tokens
      : typeof u.inputTokens === 'number' ? u.inputTokens : undefined
  const output = typeof u.output_tokens === 'number' ? u.output_tokens
    : typeof u.total_output_tokens === 'number' ? u.total_output_tokens
      : typeof u.outputTokens === 'number' ? u.outputTokens : undefined
  if (input === undefined && output === undefined) return undefined
  return { ...(input !== undefined ? { inputTokens: input } : {}), ...(output !== undefined ? { outputTokens: output } : {}) }
}

export class DecisionBackend implements CapabilityBackend {
  readonly id = 'decision' as const
  readonly surface: SurfaceTarget
  private readonly primary?: ResolvedEndpoint
  private readonly local?: ResolvedEndpoint
  private readonly cooldownMs: number
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly env: (name: string) => string | undefined
  private readonly now: () => number

  constructor(options: DecisionBackendOptions = {}) {
    this.surface = options.surface ?? 'local-macos'
    this.primary = options.endpoint ? resolveEndpoint(options.endpoint) : undefined
    this.local = options.localEndpoint ? resolveEndpoint(options.localEndpoint) : undefined
    this.cooldownMs = options.cooldownMs ?? DECISION_DEFAULT_COOLDOWN_MS
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.env = options.env ?? (name => process.env[name])
    this.now = options.now ?? Date.now
  }

  get configured(): boolean { return this.primary !== undefined || this.local !== undefined }

  private isOpen(ep: ResolvedEndpoint): boolean {
    return ep.failedAt !== undefined && this.now() - ep.failedAt < this.cooldownMs
  }

  private resetCircuit(ep?: ResolvedEndpoint): void {
    if (!ep) return
    ep.failedAt = undefined
    ep.lastError = undefined
  }

  private resolveKey(ep: ResolvedEndpoint): string | undefined {
    if (ep.apiKey !== undefined) return ep.apiKey
    if (ep.apiKeyEnv) return this.env(ep.apiKeyEnv)
    return undefined
  }

  /**
   * Health never sends a billable prediction call. A configured endpoint with a closed circuit breaker is reported
   * available; `force: true` resets open circuit breakers so the next call retries immediately.
   */
  async health(options: { force?: boolean } = {}): Promise<BackendHealth> {
    const checkedAt = this.now()
    if (!this.configured) {
      return { id: 'decision', available: false, reason: 'unconfigured', surface: this.surface, checkedAt }
    }
    if (options.force) {
      this.resetCircuit(this.primary)
      this.resetCircuit(this.local)
    }
    const active = [this.primary, this.local].filter((ep): ep is ResolvedEndpoint => ep !== undefined)
    const ready = active.find(ep => !this.isOpen(ep))
    const describe = (ep: ResolvedEndpoint) => ({
      dialect: ep.dialect,
      model: ep.model,
      locality: ep.locality,
      supportsImages: ep.supportsImages,
      circuitOpen: this.isOpen(ep),
      ...(ep.lastError ? { lastError: ep.lastError } : {}),
    })
    if (!ready) {
      const remaining = Math.min(...active.map(ep => Math.max(0, this.cooldownMs - (checkedAt - (ep.failedAt ?? checkedAt)))))
      return {
        id: 'decision', available: false, reason: 'circuit_open', surface: this.surface, checkedAt,
        detail: { cooldownRemainingMs: remaining, endpoints: active.map(describe) },
      }
    }
    return {
      id: 'decision', available: true, surface: this.surface, checkedAt,
      detail: {
        dialect: ready.dialect,
        model: ready.model,
        locality: ready.locality,
        supportsImages: ready.supportsImages,
        ...(this.local && this.primary ? { localModel: this.local.model } : {}),
      },
    }
  }

  private selectEndpoint(options: DecisionCallOptions): { endpoint: ResolvedEndpoint; injectLocalOnly: boolean } {
    if (!this.configured) {
      throw new ScreenRefusal('decision_unavailable', 'no decision model endpoint is configured', { retryable: false, detail: { reason: 'unconfigured' } })
    }
    if (options.localOnly) {
      if (this.local) return { endpoint: this.local, injectLocalOnly: this.local.dialect === 'systemone' }
      if (this.primary && this.primary.locality === 'local') {
        return { endpoint: this.primary, injectLocalOnly: this.primary.dialect === 'systemone' }
      }
      throw new ScreenRefusal('decision_unavailable', 'this app requires a local decision model, and only a hosted endpoint is configured', { retryable: false, detail: { reason: 'local_only' } })
    }
    const chosen = this.primary ?? this.local!
    return { endpoint: chosen, injectLocalOnly: false }
  }

  /** Answer a batch of typed questions (`noul`, `choice`, `score`) in one forward pass. */
  async decide(request: DecisionRequest, options: DecisionCallOptions = {}): Promise<DecisionResult> {
    validateDecisionQuestions(request.questions)
    const { endpoint, injectLocalOnly } = this.selectEndpoint(options)

    if (this.isOpen(endpoint)) {
      const remaining = Math.max(0, this.cooldownMs - (this.now() - (endpoint.failedAt ?? this.now())))
      throw new ScreenRefusal('decision_unavailable', `decision backend circuit breaker is open (${endpoint.lastError ?? 'recent failure'})`, {
        retryable: true, detail: { reason: 'circuit_open', cooldownRemainingMs: remaining },
      })
    }

    const rawImages = request.images ?? []
    if (rawImages.length > 0 && !endpoint.supportsImages) {
      throw new ScreenRefusal('bad_request', `decision model ${request.model ?? endpoint.model} does not accept images`, {
        detail: { reason: 'images_unsupported', model: request.model ?? endpoint.model },
      })
    }
    if (rawImages.length > endpoint.maxImages) {
      throw new ScreenRefusal('bad_request', `decision request has ${rawImages.length} images, over the ${endpoint.maxImages} image limit`)
    }
    const images = rawImages.map(img => encodeImage(img, endpoint.maxImageBytes))

    const model = request.model?.trim() || endpoint.model
    const payload = endpoint.dialect === 'google'
      ? buildGoogleDecisionsPayload(model, request, images)
      : buildSystemOnePayload(model, request, images)
    const bodyBytes = Buffer.byteLength(payload, 'utf8')
    if (bodyBytes > endpoint.maxBodyBytes) {
      throw new ScreenRefusal('bad_request', `decision request body is ${bodyBytes} bytes, over the ${endpoint.maxBodyBytes} byte limit`)
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(endpoint.headers ?? {}),
    }
    const key = this.resolveKey(endpoint)
    if (endpoint.dialect === 'google') {
      if (!key) {
        throw new ScreenRefusal('decision_unavailable', `missing API key for Google Decisions endpoint${endpoint.apiKeyEnv ? ` (${endpoint.apiKeyEnv})` : ''}`, {
          retryable: false, detail: { reason: 'missing_key' },
        })
      }
      headers['x-goog-api-key'] = key
    } else {
      if (key) headers.Authorization = `Bearer ${key}`
      const reqs = injectLocalOnly ? { ...(request.requirements ?? {}), localOnly: true } : request.requirements
      if (reqs && Object.keys(reqs).length > 0 && endpoint.requirementsHeader) {
        headers[endpoint.requirementsHeader] = JSON.stringify(reqs)
      }
    }

    const timeoutMs = request.timeoutMs ?? endpoint.timeoutMs
    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason)
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    const started = this.now()
    let response: Response
    let rawText: string
    try {
      response = await this.fetchImpl(endpoint.url, {
        method: 'POST',
        headers,
        body: payload,
        redirect: 'error',
        signal: controller.signal,
      })
      rawText = await response.text()
    } catch (error) {
      if (options.signal?.aborted) {
        throw new ScreenRefusal('stopped', 'decision request was cancelled', {
          retryable: false, detail: { reason: 'aborted', dialect: endpoint.dialect },
        })
      }
      const timedOut = controller.signal.aborted
      const msg = timedOut ? `decision request timed out after ${timeoutMs} ms` : (error instanceof Error ? error.message : String(error))
      endpoint.failedAt = this.now()
      endpoint.lastError = msg
      throw new ScreenRefusal(timedOut ? 'timeout' : 'decision_unavailable', msg, {
        retryable: true, detail: { reason: timedOut ? 'timeout' : 'transport_error', dialect: endpoint.dialect },
      })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const latencyMs = Math.max(0, this.now() - started)
    if (!response.ok) {
      let detailMsg = rawText.slice(0, 300)
      try {
        const errJson = JSON.parse(rawText) as { error?: { message?: string; code?: string; reason?: string } }
        if (errJson?.error?.message) detailMsg = errJson.error.message
      } catch { /* keep raw slice */ }
      if (response.status >= 500 || response.status === 429) {
        endpoint.failedAt = this.now()
        endpoint.lastError = `HTTP ${response.status}: ${detailMsg}`
        throw new ScreenRefusal('decision_unavailable', `decision backend returned HTTP ${response.status}: ${detailMsg}`, {
          retryable: true, detail: { status: response.status, dialect: endpoint.dialect },
        })
      }
      throw new ScreenRefusal('bad_request', `decision backend rejected request (HTTP ${response.status}): ${detailMsg}`, {
        retryable: false, detail: { status: response.status, dialect: endpoint.dialect },
      })
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>
    } catch {
      endpoint.failedAt = this.now()
      endpoint.lastError = 'invalid JSON reply'
      throw new ScreenRefusal('decision_unavailable', 'decision backend returned invalid JSON', { retryable: true, detail: { dialect: endpoint.dialect } })
    }

    const rawAnswers = parsed.answers
    if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
      endpoint.failedAt = this.now()
      endpoint.lastError = 'reply missing answers object'
      throw new ScreenRefusal('decision_unavailable', 'decision backend reply did not include an answers object', { retryable: true, detail: { dialect: endpoint.dialect } })
    }

    this.resetCircuit(endpoint)
    const answers: Record<string, DecisionAnswer> = {}
    for (const key of Object.keys(request.questions)) {
      if (Object.hasOwn(rawAnswers, key)) answers[key] = parseAnswer((rawAnswers as Record<string, unknown>)[key])
    }
    const answeredModel = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model : model
    const usage = parseUsage(parsed.usage)
    return {
      model: answeredModel,
      dialect: endpoint.dialect,
      locality: endpoint.locality,
      answers,
      latencyMs,
      ...(usage ? { usage } : {}),
    }
  }
}
