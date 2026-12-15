/**
 * Synthesised input through the helper. In `window` mode events are posted to the target window's process and the
 * person's pointer and front app stay where they are. In `foreground` mode the window is brought forward and the
 * real pointer is used, which is the only way macOS delivers a drag.
 *
 * This layer sends what it is asked to send. Whether a background drag is worth attempting is the router's call.
 */
import { ScreenRefusal } from '../types.ts'
import type { HelperClient } from './helper-port.ts'
import type { ActRequest, ActResult, ActTarget, BackendHealth, CapabilityBackend, MouseButton, SurfaceTarget } from './types.ts'

export type EventMode = 'window' | 'foreground'
export interface EventOptions { lease?: string; mods?: string[] }

export class EventBackend implements CapabilityBackend {
  readonly id: 'window_event' | 'foreground_event'
  readonly surface: SurfaceTarget
  readonly mode: EventMode
  readonly helper: HelperClient

  constructor(helper: HelperClient, mode: EventMode = 'window', surface: SurfaceTarget = 'local-macos') {
    this.helper = helper; this.mode = mode; this.surface = surface
    this.id = mode === 'window' ? 'window_event' : 'foreground_event'
  }

  private get method(): 'event' | 'foreground' { return this.mode === 'window' ? 'event' : 'foreground' }

  async health(): Promise<BackendHealth> {
    const base = { id: this.id, surface: this.surface, checkedAt: Date.now() }
    try {
      const hello = await this.helper.hello()
      if (hello.locked) return { ...base, available: false, reason: 'locked' }
      if (hello.armed === false) return { ...base, available: false, reason: 'stopped' }
      if (hello.grants && !hello.grants.ax) return { ...base, available: false, reason: 'no_grant', detail: { grant: 'accessibility' } }
      const skylight = hello.capabilities?.skylight_post
      if (this.mode === 'window' && skylight === false) return { ...base, available: false, reason: 'no background event posting on this macOS' }
      return { ...base, available: true }
    } catch (error) {
      return { ...base, available: false, reason: error instanceof ScreenRefusal ? error.message : String(error) }
    }
  }

  /** Any act, delivered this backend's way. */
  send(request: Omit<ActRequest, 'method'>): Promise<ActResult> { return this.helper.act({ ...request, method: this.method }) }

  /**
   * Brings the window and its app forward with no input after it. Only the foreground backend can: a window event
   * never changes which app is active. An app that is active enables the menu items it keeps disabled in the
   * background, so this is what lets the menu bar be walked by accessibility again.
   */
  focusWindow(window: number, lease?: string): Promise<ActResult> {
    if (this.mode !== 'foreground') return Promise.reject(new ScreenRefusal('needs_foreground', 'only the foreground backend can bring a window forward'))
    return this.send({ act: 'focus', window, ...(lease ? { lease } : {}) })
  }

  private base(window: number, options: EventOptions): Pick<ActRequest, 'window' | 'lease' | 'mods'> {
    return { window, ...(options.lease ? { lease: options.lease } : {}), ...(options.mods?.length ? { mods: options.mods } : {}) }
  }

  click(window: number, target: ActTarget, options: EventOptions & { button?: MouseButton; count?: number } = {}): Promise<ActResult> {
    return this.send({ ...this.base(window, options), act: 'click', target, ...(options.button ? { button: options.button } : {}), ...(options.count ? { count: options.count } : {}) })
  }

  drag(window: number, from: ActTarget, to: ActTarget, options: EventOptions & { waypoints?: ActTarget[] } = {}): Promise<ActResult> {
    return this.send({ ...this.base(window, options), act: 'drag', target: from, path: [...(options.waypoints ?? []), to] })
  }

  scroll(window: number, target: ActTarget, dx: number, dy: number, options: EventOptions & { unit?: 'line' | 'pixel' } = {}): Promise<ActResult> {
    return this.send({ ...this.base(window, options), act: 'scroll', target, dx, dy, unit: options.unit ?? 'line' })
  }

  /** `paste: false` keeps the pasteboard out of the act, for a caller whose policy does not allow the clipboard: text the helper would paste is typed. */
  type(window: number, text: string, options: EventOptions & { target?: ActTarget; confirm?: boolean; paste?: false } = {}): Promise<ActResult> {
    return this.send({ ...this.base(window, options), act: 'type', text, ...(options.target ? { target: options.target } : {}), ...(options.confirm ? { confirm: true } : {}), ...(options.paste === false ? { paste: false as const } : {}) })
  }

  /**
   * Replaces what a field holds, this backend's way. In window mode that is the keyboard alone: what the field holds
   * is selected, then the text is typed. With the window in front the accessibility write goes first and the keys
   * follow if the field does not hold the text. Either way the helper reads the field back, so ok means it holds the
   * text. Only for a helper whose hello says `capabilities.set_value_keys`: an older one answers a `set_value` with
   * a plain accessibility write whatever the method. `paste: false` is as for `type`.
   */
  setValue(window: number, ref: string, text: string, options: EventOptions & { confirm?: boolean; paste?: false } = {}): Promise<ActResult> {
    return this.send({ ...this.base(window, options), act: 'set_value', target: { ref }, text, ...(options.confirm ? { confirm: true } : {}), ...(options.paste === false ? { paste: false as const } : {}) })
  }

  keys(window: number, keys: string[], options: EventOptions & { target?: ActTarget } = {}): Promise<ActResult> {
    return this.send({ ...this.base(window, options), act: 'keys', keys, ...(options.target ? { target: options.target } : {}) })
  }

  /**
   * Whether keys sent to the window from behind would be held back as things stand, asked of the helper with nothing
   * sent (`keys_reach`). Keys from behind go to the app's key window, and the helper asks which that is when the
   * keys come, which for a caller that clicks first is after its click. So such a caller asks here before it
   * clicks. The answer is the refusal those keys would get, as the helper gives it: `needs_foreground`, with the
   * window that has the keyboard where the helper names one, `reason: "key_window"`, or `reason: "blocked"` for a
   * dialog of the app, where the keys would not go in front either. Nothing where the keys would go.
   *
   * Nothing either where this is not known: in front, where the window comes forward for its keys; from a helper
   * whose hello lacks `capabilities.keys_reach`; and where the question itself failed, since a window that is gone
   * or locked is answered for by the act that follows. It says how things stand, not what a click would change: a
   * click sent to a window can bring its app's keyboard to it, and nothing read before the click tells whether
   * this app does that. So a caller that clicks for the keyboard asks again once its click was answered.
   */
  async keysHeld(window: number): Promise<ScreenRefusal | undefined> {
    if (this.mode !== 'window') return undefined
    try {
      if ((await this.helper.hello()).capabilities?.keys_reach !== true) return undefined
      await this.helper.request('keys_reach', { window })
      return undefined
    } catch (thrown) {
      return thrown instanceof ScreenRefusal && thrown.code === 'needs_foreground' && thrown.detail?.helper === true ? thrown : undefined
    }
  }
}
