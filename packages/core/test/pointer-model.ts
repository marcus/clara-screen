import { VlaBackend, decodeVla, encodeVla } from '../src/capabilities/index.ts'
import type { VlaConnector, VlaMessage, VlaRect, VlaRow } from '../src/capabilities/index.ts'

/** A pointer model server in memory: one client at a time, scripted rows per instruction. */
export function pointerModel(options: { rows?: (text: string) => VlaRow[]; status?: 'complete' | 'impossible'; down?: boolean; delayMs?: number; capture?: VlaRect; refuseView?: boolean } = {}) {
  const model = { connections: 0, attempts: 0, warmups: 0, instructions: [] as string[], occupied: 0, maxOccupancy: 0, down: options.down ?? false }
  const connect: VlaConnector = async () => {
    model.attempts += 1
    if (model.down) throw new Error('ECONNREFUSED')
    model.connections += 1
    model.occupied += 1
    model.maxOccupancy = Math.max(model.maxOccupancy, model.occupied)
    const inbox: Uint8Array[] = []
    let waiter: ((data: Uint8Array) => void) | undefined
    let disconnected: (() => void) | undefined
    let open = true
    let rows: VlaRow[] = []
    const push = (m: VlaMessage) => { const bytes = encodeVla(m); if (waiter) { const w = waiter; waiter = undefined; w(bytes) } else inbox.push(bytes) }
    return {
      send(data) {
        const m = decodeVla(data)
        if (m.type === 'config') push({ type: 'server_config', protocol_version: 106, control_hz: 1000, image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: true }, play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1 }, combine: { name: 'replace', numbers: {} }, allowed_features: [], model: 'memory-pointer' })
        else if (m.type === 'view') push(options.refuseView ? { type: 'view_refused', reason: 'unsupported size' } : { type: 'view_set', capture: options.capture ?? m.wanted })
        else if (m.type === 'warmup') { model.warmups += 1; push({ type: 'warmup_done' }) }
        else if (m.type === 'session_begin') push({ type: 'session_ready', session_id: m.session_id })
        else if (m.type === 'session_end') push({ type: 'session_ended', session_id: m.session_id })
        else if (m.type === 'instruction') { model.instructions.push(m.text); rows = options.rows?.(m.text) ?? [[0.5, 0.5, 0, 0, 0], [0.5, 0.5, 1, 0, 0], [0.5, 0.5, 0, 0, 0]] }
        else if (m.type === 'obs') {
          const answer = () => {
            if (m.request) {
              const left = rows.slice(m.frame_id)
              push({ type: 'actions', session_id: m.session_id, rows: left.length ? left : [[m.state[0], m.state[1], 0, 0, 0]], first_frame_id: m.frame_id + 1, read_frame_id: m.frame_id, inference_ms: 5, ...(options.status ? { step_status: options.status } : {}) })
            }
            push({ type: 'obs_ack', session_id: m.session_id, frame_id: m.frame_id })
          }
          if (options.delayMs) setTimeout(answer, options.delayMs); else answer()
        }
      },
      recv: ms => new Promise<Uint8Array>((resolve, reject) => {
        const ready = inbox.shift()
        if (ready) { resolve(ready); return }
        const timer = setTimeout(() => { waiter = undefined; reject(new Error(`no message within ${ms} ms`)) }, ms)
        disconnected = () => { clearTimeout(timer); reject(new Error('connection closed')) }
        waiter = data => { clearTimeout(timer); resolve(data) }
      }),
      close() { if (open) { open = false; model.occupied -= 1; disconnected?.() } },
    }
  }
  return { model, connect, vla: new VlaBackend({ endpoints: ['ws://pointer/ws'], connect, healthTimeoutMs: 200, cooldownMs: 30_000 }) }
}
