/**
 * The backends a host has, and whether each one works right now. Helper-backed backends (ax, window_event,
 * foreground_event) come from one HelperClient. CDP pages are attached one by one, either bound to a real window
 * or as a virtual window with a negative number, so every drivable thing is a window with a lease of its own. The
 * pointer model is optional and may be absent altogether.
 */
import { ScreenRefusal } from '../types.ts'
import type { Frame, WindowInfo } from '../types.ts'
import { AxBackend, axBounds, normaliseRole, parseAxText } from './ax-backend.ts'
import type { CdpBackend, PageFrame } from './cdp-backend.ts'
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
   * a page it hides unread: listed with no size and no title.
   */
  async virtualWindows(govern: PageGovernor = browser => ({ ...(browser.bundle ? { bundle: browser.bundle } : {}) })): Promise<WindowInfo[]> {
    const out: WindowInfo[] = []
    for (const [window, cdp] of this.pages) {
      if (window >= 0) continue
      const { bundle, unread } = govern(await cdp.browser())
      let width = 0, height = 0
      if (!unread) {
        try {
          const [view, info] = await Promise.all([cdp.viewport(), cdp.pageInfo()])
          width = view.width; height = view.height
          if (info.title) cdp.title = info.title
        } catch {
          // An unreachable page is still listed, with no size. One that waits on a dialog keeps the size it last gave.
          if (cdp.dialog) { width = cdp.lastViewport?.width ?? 0; height = cdp.lastViewport?.height ?? 0 }
        }
      }
      out.push({ window, frame: { x: 0, y: 0, width, height }, ...(bundle ? { bundle } : {}), app: 'CDP page', ...(unread ? {} : { title: cdp.title, ...(cdp.dialog ? { dialog: cdp.dialog } : {}) }), onScreen: true })
    }
    return out
  }

  /**
   * Where the page attached to a real window shows inside it, in window points, and its zoom: what turns a point
   * of the window into the page's own (see pagePoint). Undefined for a virtual window, whose points are the page's
   * already, and for a window with no page.
   *
   * The place is measured each time, not assumed: it is the web area in the window's accessibility tree that has
   * the size the page gives for its own viewport at its own zoom. So it stays right when the page is scrolled or
   * zoomed, and when a bookmarks bar, an infobar, a side panel or docked DevTools moves the page. A page that
   * cannot be placed (a background tab, a pinch zoom, a tree with no such web area) is refused as `bad_point`
   * before anything is sent, so the point can go by window events instead.
   */
  async pageFrame(window: number): Promise<PageFrame | undefined> {
    const page = this.pages.get(window)
    if (!page || window < 0) return undefined
    const lost = (reason: string, why: string): never => {
      throw new ScreenRefusal('bad_point', `a point of window ${window} cannot be placed in its page: ${why}; use method event for a point, or name the element`, { detail: { reason, window } })
    }
    if (!this.ax) return lost('no_accessibility', 'there is no accessibility backend to say where the page is')
    const [view, tree] = await Promise.all([page.layout(), this.ax.tree({ window, role: 'AXWebArea', fresh: true, maxBytes: 64 * 1024 })])
    if (!view.visible) return lost('page_hidden', 'the page is not the one showing there (a background tab, or a window that is minimized or not displayed)')
    if (Math.abs(view.scale - 1) > 0.01) return lost('pinch_zoom', 'the page is pinch-zoomed')
    // Whole points on one side, whole CSS pixels on the other: they differ by less than one zoomed pixel.
    const width = view.width * view.zoom, height = view.height * view.zoom, slack = view.zoom + 1
    const areas = parseAxText(tree.text).flatMap(node => {
      const frame = normaliseRole(node.role) === 'webarea' ? axBounds(node) : undefined
      return frame && Math.abs(frame.width - width) <= slack && Math.abs(frame.height - height) <= slack ? [{ frame, label: node.label }] : []
    })
    // Two pages side by side in one window can be the same size. The title says which one this is.
    const title = view.title.replace(/"/g, "'")
    const named = areas.filter(a => title && (a.label === title || (a.label.endsWith('…') && title.startsWith(a.label.slice(0, -1)))))
    const found = named.length ? named : areas
    const first = found[0]
    if (!first) return lost('page_not_found', `no web area of the window is ${Math.round(width)}x${Math.round(height)}, the size of the page`)
    // A frame that fills its page comes after it and lies inside it. One that does not is another page.
    const inside = (a: Frame, b: Frame): boolean => a.x >= b.x - slack && a.y >= b.y - slack && a.x + a.width <= b.x + b.width + slack && a.y + a.height <= b.y + b.height + slack
    if (found.some(a => !inside(a.frame, first.frame))) return lost('ambiguous', 'the window shows more than one page of that size and title')
    return { ...first.frame, zoom: view.zoom }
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
