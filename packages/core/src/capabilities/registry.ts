/**
 * The backends a host has, and whether each one works right now. Helper-backed backends (ax, window_event,
 * foreground_event) come from one HelperClient. CDP pages are attached one by one, either bound to a real window
 * or as a virtual window with a negative number, so every drivable thing is a window with a lease of its own. The
 * pointer model is optional and may be absent altogether.
 */
import { ScreenRefusal } from '../types.ts'
import type { Frame, WindowInfo } from '../types.ts'
import { AxBackend, axBounds, normaliseRole, parseAxText } from './ax-backend.ts'
import type { CdpBackend, PageCover, PageFrame, PageLayout } from './cdp-backend.ts'
import { EventBackend } from './event-backend.ts'
import { HelperClient, windowFromHelper } from './helper-port.ts'
import type { HelperPort, HelperReply } from './helper-port.ts'
import { BACKEND_IDS, blockerFromError, blockerFromWindows, blockerMessage } from './types.ts'
import type { BackendHealth, BackendId, BlockerInfo, SurfaceTarget } from './types.ts'
import type { VlaBackend } from './vla-backend.ts'
import type { DecisionBackend } from './decision-backend.ts'

export interface RegistryOptions {
  surface?: SurfaceTarget
  /** The helper connection. Leave out on a host with no Clara Screen.app (a headless CDP box, for one). */
  helper?: HelperPort | HelperClient
  vla?: VlaBackend
  decision?: DecisionBackend
  now?(): number
}

export type HealthReport = Record<BackendId, BackendHealth>
/** What policy says of a page from the browser that serves it: the bundle id it goes by, and whether it may be read. */
export type PageGovernor = (browser: import('./cdp-browser.ts').BrowserIdentity) => { bundle?: string; unread?: boolean }

/** A web area as a read of the window's tree lists it: its ref, its label (the page's title) and where it is. */
interface WebArea { ref: string; label: string; frame: Frame }
/**
 * How deep the first reads for a window's pages go. A read with a depth limit stops above what a page holds, so it
 * costs the same on a page of ten elements and of ten thousand, and the helper's limit on the elements of one read
 * cannot cut it short. A browser's page is two levels down: the window's titled group, then the page. The whole
 * tree is read only when these show no page, or one that another could stand beside.
 */
const AREA_DEPTHS: readonly number[] = [2, 3, 4]
/** How long the tree is given to catch up with the page: a new title, or a page just loaded, reaches it a moment late. */
const AREA_SETTLE_MS = 200

/** What the helper says is open over a window (a sheet, a dialog, a popover, a menu), each with its place when it has one. */
function covers(surfaces: unknown): PageCover[] {
  if (!Array.isArray(surfaces)) return []
  return surfaces.flatMap(raw => {
    if (!raw || typeof raw !== 'object') return []
    const { role, subrole, label, localFrame: f } = raw as Record<string, any>
    const kind = `${role ?? ''} ${subrole ?? ''}`
    const frame = f && [f.x, f.y, f.width, f.height].every(n => Number.isFinite(n)) && f.width > 0 && f.height > 0 ? { x: f.x, y: f.y, width: f.width, height: f.height } : undefined
    return [{
      surface: /menu/i.test(kind) ? 'menu' as const : /popover/i.test(kind) ? 'popover' as const : /sheet|drawer/i.test(kind) ? 'sheet' as const : 'dialog' as const,
      label: String(label ?? '').slice(0, 80), ...(frame ? { frame } : {}),
    }]
  })
}

export class CapabilityRegistry {
  readonly surface: SurfaceTarget
  readonly helper?: HelperClient
  readonly ax?: AxBackend
  readonly windowEvent?: EventBackend
  readonly foreground?: EventBackend
  vla?: VlaBackend
  decision?: DecisionBackend
  private pages = new Map<number, CdpBackend>()
  /** The web area a window's page was last found as, and how deep in the tree: read again by itself while it stays. */
  private areas = new Map<number, { ref: string; depth?: number }>()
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
    if (options.decision) this.decision = options.decision
  }

  /** Whether the surface shares its pointer and screen with a person. */
  get sharedWithUser(): boolean { return this.surface === 'local-macos' }

  /** Attaches a page. Bound to a real window when `window` is given; otherwise it becomes a virtual window. */
  attachCdp(cdp: CdpBackend, options: { window?: number } = {}): number {
    const window = options.window ?? -(++this.virtual)
    this.pages.set(window, cdp)
    this.areas.delete(window)
    return window
  }
  detachCdp(window: number): void { this.pages.get(window)?.close(); this.pages.delete(window); this.areas.delete(window) }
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
        } catch {
          // An unreachable page is still listed, with no size. One that waits on a dialog keeps the size it last gave.
          if (cdp.dialog) { width = cdp.lastViewport?.width ?? 0; height = cdp.lastViewport?.height ?? 0 }
        }
      }
      const held = bundle && !browser.bundle ? { detail: { heldAs: bundle, unidentified: browser.reason ?? 'unknown', ...(browser.undecided ? { undecided: true as const } : {}), ...(browser.unasked ? { unasked: true as const } : {}) } } : {}
      out.push({ window, frame: { x: 0, y: 0, width, height }, ...(bundle ? { bundle } : {}), app: 'CDP page', ...(unread ? {} : { title: cdp.title, ...(cdp.dialog ? { dialog: cdp.dialog } : {}) }), onScreen: true, ...held })
    }
    return out
  }

  /**
   * Where the page attached to a real window shows inside it, in window points, its zoom, and what is open over the
   * window: what turns a point of the window into the page's own (see pagePoint). Undefined for a virtual window,
   * whose points are the page's already, and for a window with no page.
   *
   * The place is measured each time, not assumed: it is the web area in the window's accessibility tree that has
   * the size the page gives for its own viewport at its own zoom, and the page's title. So it stays right when the
   * page is scrolled or zoomed, and when a bookmarks bar, an infobar, a side panel or docked DevTools moves the
   * page. A page that cannot be placed for certain (a background tab, a scaled page, a tree with no such web area,
   * or one cut short where another page could be) is refused as `bad_point` before anything is sent, so the point
   * can go by window events instead. `size` is how large the caller last saw the window, for a helper that cannot
   * be asked for one window.
   */
  async pageFrame(window: number, size?: { width: number; height: number }): Promise<PageFrame | undefined> {
    const page = this.pages.get(window)
    if (!page || window < 0) return undefined
    const lost = (reason: string, why: string, way = '; use method event for a point, or name the element'): never => {
      throw new ScreenRefusal('bad_point', `a point of window ${window} cannot be placed in its page: ${why}${way}`, { detail: { reason, window } })
    }
    if (!this.ax) return lost('no_accessibility', 'there is no accessibility backend to say where the page is')
    for (let settled = false; ; settled = true) {
      const view = await page.layout()
      // Window events are no sure way to a page that is not showing. They go to what the window shows, which for a
      // background tab is another page, and where a window of the same app covers this one they go to that window.
      // The window's tree may hold no page either. What finds an element in the page itself needs no point.
      if (!view.visible) return lost('page_hidden', 'the page is not showing there (a background tab, or a window that is minimized, fully covered or on another desktop)',
        '. A point by method event goes to what the window shows, which may not be this page: name an element of this page by its text or a selector instead (an intent with strategy cdp needs no point), or show the page first')
      if (Math.abs(view.scale - 1) > 0.01) return lost('page_scaled', 'the page is shown at a scale of its own (a pinch zoom, or a device emulated with one)')
      const placed = await this.place(window, view, size)
      if ('zoom' in placed) return placed
      if (settled || !placed.settle) return lost(placed.reason, placed.why)
      await new Promise(resolve => setTimeout(resolve, AREA_SETTLE_MS))
    }
  }

  /**
   * The web area that is this page, among those a read of the window lists. `settle` on a miss says the tree may
   * only be behind the page, so a second look a moment later is worth it.
   *
   * Three things keep the answer from being another page's. The title must be the page's own, not only the size:
   * a lone area of the right size under another title is some other page. A read that did not reach the whole tree
   * (one with a depth limit, or one the helper cut short at its limit of elements or time) proves that there is no
   * second such page only when none would fit: when no area of that size could stand in the window beside the one
   * found. And a page found before is known by its element, so it is read again by itself.
   */
  private async place(window: number, view: PageLayout, size?: { width: number; height: number }): Promise<PageFrame | { reason: string; why: string; settle?: boolean }> {
    // Whole points on one side, whole CSS pixels on the other: they differ by less than one zoomed pixel.
    const width = view.width * view.zoom, height = view.height * view.zoom, slack = view.zoom + 1
    const fits = (f: Frame): boolean => Math.abs(f.width - width) <= slack && Math.abs(f.height - height) <= slack
    const at = (area: WebArea, over: PageCover[]): PageFrame => ({ ...area.frame, zoom: view.zoom, ...(over.length ? { over } : {}) })

    const held = this.areas.get(window)
    if (held) {
      const read = await this.webAreas(window, held.depth)
      const area = read.areas.find(a => a.ref === held.ref)
      if (area && fits(area.frame)) return at(area, read.over)
      this.areas.delete(window)
    }

    // The title as the tree writes it (AXTree.clean): a double quote as a single one, a line break as a space, and
    // of a long one the first 80 characters and an ellipsis. A shorter label that ends in one is not a cut title.
    const title = view.title.replace(/"/g, "'").replace(/\r\n|[\n\r\u000B\u000C\u0085\u2028\u2029]/g, ' ')
    const named = (a: WebArea): boolean => a.label === title || (a.label.endsWith('…') && [...a.label].length > 80 && title.startsWith(a.label.slice(0, -1)))
    // A frame that fills its page comes after it and lies inside it. One that does not is another page.
    const inside = (a: Frame, b: Frame): boolean => a.x >= b.x - slack && a.y >= b.y - slack && a.x + a.width <= b.x + b.width + slack && a.y + a.height <= b.y + b.height + slack
    const depths: (number | undefined)[] = [...AREA_DEPTHS, undefined]
    let shallow: number | undefined, any = false, sized = false, cut = false
    for (let i = 0; i < depths.length; i++) {
      const depth = depths[i]
      const read = await this.webAreas(window, depth)
      const same = read.areas.filter(a => fits(a.frame)), mine = same.filter(named), first = mine[0]
      any ||= read.areas.length > 0; sized ||= same.length > 0; cut = read.truncated
      if (!first) continue
      if (mine.some(a => !inside(a.frame, first.frame))) return { reason: 'ambiguous', why: 'the window shows more than one page of that size and title' }
      shallow ??= depth
      if ((depth === undefined && !read.truncated) || !await this.roomBeside(window, first.frame, slack, size)) {
        this.areas.set(window, { ref: first.ref, ...(shallow ? { depth: shallow } : {}) })
        return at(first, read.over)
      }
      // Another page of that size would fit beside this one, and only the whole tree says whether one is there.
      if (depth === undefined) break
      i = depths.length - 2
    }
    const wanted = `${Math.round(width)}x${Math.round(height)}`
    if (cut) return { reason: 'page_frame_unknown', why: `the window's accessibility tree was cut short before all of its pages were listed, so a web area that is ${wanted} cannot be told from another page's` }
    if (sized) return { reason: 'page_not_found', why: `no web area of the window that is ${wanted}, the size of the page, has the page's title`, settle: true }
    return { reason: 'page_not_found', why: `no web area of the window is ${wanted}, the size of the page`, ...(any ? {} : { settle: true }) }
  }

  /** The web areas one read of a window's tree lists, down to `depth` (all of it with none), and what is open over the window. */
  private async webAreas(window: number, depth?: number): Promise<{ areas: WebArea[]; over: PageCover[]; truncated: boolean }> {
    const reply = await this.ax!.tree({ window, role: 'AXWebArea', fresh: true, maxBytes: 64 * 1024, ...(depth ? { maxDepth: depth } : {}) })
    const areas = parseAxText(reply.text).flatMap(node => {
      const frame = normaliseRole(node.role) === 'webarea' ? axBounds(node) : undefined
      return frame ? [{ ref: node.ref, label: node.label, frame }] : []
    })
    return { areas, over: covers(reply.raw.surfaces), truncated: reply.truncated }
  }

  /**
   * Whether another area of this size could stand in the window beside this one: left or right of it, above or
   * below. The window's size is asked for now; `known` is what the caller last saw, for a helper too old to be
   * asked. Yes when neither says.
   */
  private async roomBeside(window: number, area: Frame, slack: number, known?: { width: number; height: number }): Promise<boolean> {
    let size = known
    try {
      const reply = await this.helper!.request('window_info', { window })
      if (reply.window && typeof reply.window === 'object') size = windowFromHelper(reply.window as HelperReply).frame
    } catch { /* a helper that cannot say leaves it to what the caller saw */ }
    if (!size || !(size.width > 0 && size.height > 0)) return true
    return area.x >= area.width - slack || size.width - (area.x + area.width) >= area.width - slack
      || area.y >= area.height - slack || size.height - (area.y + area.height) >= area.height - slack
  }

  backends(): BackendId[] {
    return BACKEND_IDS.filter(id => id === 'ax' ? this.ax : id === 'window_event' ? this.windowEvent : id === 'foreground_event' ? this.foreground : id === 'cdp' ? this.pages.size > 0 : id === 'vla' ? this.vla?.configured : this.decision?.configured)
  }

  /** Every backend's state, asked in parallel. A backend that is not registered reports `unconfigured`. */
  async health(options: { force?: boolean } = {}): Promise<HealthReport> {
    const missing = (id: BackendId): BackendHealth => ({ id, available: false, reason: 'unconfigured', surface: this.surface, checkedAt: this.now() })
    const pages = [...this.pages.entries()]
    const [ax, windowEvent, foreground, vla, decision, ...cdp] = await Promise.all([
      this.ax?.health() ?? missing('ax'),
      this.windowEvent?.health() ?? missing('window_event'),
      this.foreground?.health() ?? missing('foreground_event'),
      this.vla?.health(options) ?? missing('vla'),
      this.decision?.health(options) ?? missing('decision'),
      ...pages.map(([, page]) => page.health()),
    ])
    const up = cdp.filter(h => h.available).length
    // Health is available without a window read. Dialog text belongs to the policy-checked window listing.
    const targets = pages.map(([window], i) => {
      const { dialog, ...detail } = cdp[i]!.detail ?? {}
      return { window, available: cdp[i]!.available, ...detail }
    })
    const report: HealthReport = {
      ax: ax!, window_event: windowEvent!, foreground_event: foreground!,
      cdp: cdp.length
        ? { id: 'cdp', available: up > 0, surface: cdp[0]!.surface, checkedAt: this.now(), ...(up ? {} : { reason: cdp[0]!.reason ?? 'unreachable' }), detail: { targets } }
        : missing('cdp'),
      vla: vla!,
      decision: decision!,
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

  /** Whether the decision model can be used right now. False at once when there is none. */
  async decisionAvailable(): Promise<boolean> {
    if (!this.decision?.configured) return false
    const health = await this.decision.health()
    this.last = { ...this.last, decision: health }
    return health.available
  }

  /**
   * What the OS has put in the way, if anything: a lock screen, a consent prompt, an auth sheet, a gate. With a
   * window that has a page, the page is read first for a verification wall: its title and its text, in the page.
   * Nothing here knows of policy. Whoever names a window has made sure that its page may be read for whom it asks
   * (DesktopSession.unhidden), and names none where it may not.
   */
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
