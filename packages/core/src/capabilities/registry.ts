/**
 * The backends a host has, and whether each one works right now. Helper-backed backends (ax, window_event,
 * foreground_event) come from one HelperClient. CDP pages are attached one by one, either bound to a real window
 * or as a virtual window with a negative number, so every drivable thing is a window with a lease of its own. The
 * pointer model is optional and may be absent altogether.
 */
import { ScreenRefusal } from '../types.ts'
import type { WindowInfo } from '../types.ts'
import { AxBackend } from './ax-backend.ts'
import type { CdpBackend } from './cdp-backend.ts'
import { EventBackend } from './event-backend.ts'
import { HelperClient } from './helper-port.ts'
import type { HelperPort } from './helper-port.ts'
import { BACKEND_IDS, blockerFromError, blockerFromWindows, blockerMessage } from './types.ts'
import type { BackendHealth, BackendId, BlockerInfo, SurfaceTarget } from './types.ts'
import type { VlaBackend } from './vla-backend.ts'

export interface RegistryOptions {
  surface?: SurfaceTarget
  /** The helper connection. Leave out on a host with no Clara Screen.app (a headless CDP box, for one). */
  helper?: HelperPort | HelperClient
  vla?: VlaBackend
  now?(): number
}

export type HealthReport = Record<BackendId, BackendHealth>
/** What policy says of a page from the browser that serves it: the bundle id it goes by, and whether it may be read. */
export type PageGovernor = (browser: import('./cdp-browser.ts').BrowserIdentity) => { bundle?: string; unread?: boolean }

export class CapabilityRegistry {
  readonly surface: SurfaceTarget
  readonly helper?: HelperClient
  readonly ax?: AxBackend
  readonly windowEvent?: EventBackend
  readonly foreground?: EventBackend
  vla?: VlaBackend
  private pages = new Map<number, CdpBackend>()
  private virtual = 0
  private last: Partial<HealthReport> = {}
  private now: () => number

  constructor(options: RegistryOptions = {}) {
    this.surface = options.surface ?? (options.helper ? 'local-macos' : 'headless-cdp')
    this.now = options.now ?? Date.now
    if (options.helper) {
      this.helper = options.helper instanceof HelperClient ? options.helper : new HelperClient(options.helper)
      this.ax = new AxBackend(this.helper, this.surface)
      this.windowEvent = new EventBackend(this.helper, 'window', this.surface)
      this.foreground = new EventBackend(this.helper, 'foreground', this.surface)
    }
    if (options.vla) this.vla = options.vla
  }

  /** Whether the surface shares its pointer and screen with a person. */
  get sharedWithUser(): boolean { return this.surface === 'local-macos' }

  /** Attaches a page. Bound to a real window when `window` is given; otherwise it becomes a virtual window. */
  attachCdp(cdp: CdpBackend, options: { window?: number } = {}): number {
    const window = options.window ?? -(++this.virtual)
    this.pages.set(window, cdp)
    return window
  }
  detachCdp(window: number): void { this.pages.get(window)?.close(); this.pages.delete(window) }
  cdpFor(window: number): CdpBackend | undefined { return this.pages.get(window) }
  cdpWindows(): number[] { return [...this.pages.keys()] }

  /**
   * Pages with no real window, as windows: number below zero, the page title, and the bundle id of the browser that
   * serves the page when that is known. `govern` lets policy say which bundle id a page goes by instead, and keep
   * a page it hides unread: listed with no size and no title. A page that goes by a bundle id while its browser is
   * not known says so in `detail`: it is held to that app's rule, and is not known to be that app. Each page's
   * browser lookup is waited for as long as a call waits (see CdpBackend.browserNow), all of them together.
   */
  async virtualWindows(govern: PageGovernor = browser => ({ ...(browser.bundle ? { bundle: browser.bundle } : {}) })): Promise<WindowInfo[]> {
    const out: WindowInfo[] = []
    const pages = [...this.pages].filter(([window]) => window < 0)
    const browsers = pages.map(([, cdp]) => cdp.browserNow())
    for (const [index, [window, cdp]] of pages.entries()) {
      const browser = await browsers[index]!
      const { bundle, unread } = govern(browser)
      let width = 0, height = 0
      if (!unread) {
        try {
          const [view, info] = await Promise.all([cdp.viewport(), cdp.pageInfo()])
          width = view.width; height = view.height
          if (info.title) cdp.title = info.title
        } catch { /* an unreachable page is still listed, with no size */ }
      }
      const held = bundle && !browser.bundle ? { detail: { heldAs: bundle, unidentified: browser.reason ?? 'unknown', ...(browser.undecided ? { undecided: true as const } : {}), ...(browser.unasked ? { unasked: true as const } : {}) } } : {}
      out.push({ window, frame: { x: 0, y: 0, width, height }, ...(bundle ? { bundle } : {}), app: 'CDP page', ...(unread ? {} : { title: cdp.title }), onScreen: true, ...held })
    }
    return out
  }

  backends(): BackendId[] {
    return BACKEND_IDS.filter(id => id === 'ax' ? this.ax : id === 'window_event' ? this.windowEvent : id === 'foreground_event' ? this.foreground : id === 'cdp' ? this.pages.size > 0 : this.vla?.configured)
  }

  /** Every backend's state, asked in parallel. A backend that is not registered reports `unconfigured`. */
  async health(options: { force?: boolean } = {}): Promise<HealthReport> {
    const missing = (id: BackendId): BackendHealth => ({ id, available: false, reason: 'unconfigured', surface: this.surface, checkedAt: this.now() })
    const pages = [...this.pages.entries()]
    const [ax, windowEvent, foreground, vla, ...cdp] = await Promise.all([
      this.ax?.health() ?? missing('ax'),
      this.windowEvent?.health() ?? missing('window_event'),
      this.foreground?.health() ?? missing('foreground_event'),
      this.vla?.health(options) ?? missing('vla'),
      ...pages.map(([, page]) => page.health()),
    ])
    const up = cdp.filter(h => h.available).length
    const report: HealthReport = {
      ax: ax!, window_event: windowEvent!, foreground_event: foreground!,
      cdp: cdp.length
        ? { id: 'cdp', available: up > 0, surface: cdp[0]!.surface, checkedAt: this.now(), ...(up ? {} : { reason: cdp[0]!.reason ?? 'unreachable' }), detail: { targets: pages.map(([window], i) => ({ window, available: cdp[i]!.available, ...cdp[i]!.detail })) } }
        : missing('cdp'),
      vla: vla!,
    }
    this.last = report
    return report
  }

  /** The last health report, without asking again. */
  status(): Partial<HealthReport> { return this.last }

  /** Whether the pointer model can be used right now. False at once when there is none. */
  async vlaAvailable(): Promise<boolean> {
    if (!this.vla?.configured) return false
    const health = await this.vla.health()
    this.last = { ...this.last, vla: health }
    return health.available
  }

  /** What the OS has put in the way, if anything: a lock screen, a consent prompt, an auth sheet, a gate. */
  async detectBlocker(window?: number): Promise<BlockerInfo | undefined> {
    const page = window !== undefined ? this.pages.get(window) : undefined
    if (page) { try { const found = await page.blocker(); if (found) return { ...found, window } } catch { /* the page cannot say */ } }
    if (!this.helper) return undefined
    try {
      const hello = await this.helper.hello()
      if (hello.locked) return { kind: 'locked', message: blockerMessage('locked'), surface: this.surface, detectedBy: 'helper.hello' }
      return blockerFromWindows(await this.helper.windows({ onScreenOnly: true }), this.surface)
    } catch (error) {
      return error instanceof ScreenRefusal ? blockerFromError(error, this.surface) : undefined
    }
  }
}
