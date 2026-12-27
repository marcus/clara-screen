// Windows, displays and focus, read from the window server and the system-wide accessibility element.
import AppKit
import ApplicationServices
import ScreenCore

let selfPid = getpid()

/// The apps hidden from agents, as the request a thread is handling sees them: the built-in list (password managers,
/// sign-in and payment sheets stay hidden whatever a client says) and the app rules that request states itself.
/// HiddenRules reads them as core does. Nothing is kept: a request that states no rules is judged by the built-in
/// list alone, so one client's rules never outlive its request and never decide for another client.
final class HiddenApps {
  private static let key = "clara-screen.app-rules"
  private let builtinOnly = HiddenRules()

  /// Handles a request under the app rules it states, in two lists.
  func judging<T>(_ r: Request, _ body: () throws -> T) rethrows -> T {
    try with(HiddenRules(hidden: r.strings("hidden_bundles") ?? [], visible: r.strings("visible_bundles") ?? []), body)
  }
  /// Runs `body` with `rules` in force on this thread, then puts back what was in force before.
  func with<T>(_ rules: HiddenRules, _ body: () throws -> T) rethrows -> T {
    let values = Thread.current.threadDictionary, before = values[Self.key]
    values[Self.key] = rules
    defer { values[Self.key] = before }
    return try body()
  }
  /// Work a request leaves running (a watch for an app that takes focus late) is still that request's: the returned
  /// closure runs it under the rules in force here, on whatever thread it is called.
  func carrying(_ work: @escaping () -> Void) -> () -> Void {
    let rules = current
    return { [self] in with(rules, work) }
  }
  /// The rules in force on this thread: a request's while it is handled, the built-in list otherwise.
  var current: HiddenRules { Thread.current.threadDictionary[Self.key] as? HiddenRules ?? builtinOnly }
  func contains(_ bundle: String) -> Bool { current.isHidden(bundle) }
}
let hiddenApps = HiddenApps()

enum Displays {
  private static let frameLock = NSLock()
  private static var frames: [UInt32: CGRect] = [:]

  /// Seed before serving requests. AppKit reads happen outside the lock so a
  /// busy main thread can never delay window_frame's snapshot.
  static func watchVisibleFrames() {
    refreshVisibleFrames()
    _ = NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                                object: nil, queue: .main) { _ in refreshVisibleFrames() }
  }

  private static func refreshVisibleFrames() {
    precondition(Thread.isMainThread)
    let snapshot = Dictionary(NSScreen.screens.compactMap { screen in
      (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber).map { ($0.uint32Value, screen.visibleFrame) }
    }, uniquingKeysWith: { first, _ in first })
    frameLock.withLock { frames = snapshot }
  }

  static func visibleFrames() -> [UInt32: CGRect] { frameLock.withLock { frames } }

  /// `offMain` takes each display's scale from its current mode (the window server) instead of NSScreen, which has
  /// to be read on the main thread: for callers, like hello, that must never wait on it.
  static func current(offMain: Bool = false) -> DisplayMap {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16), n: UInt32 = 0
    CGGetActiveDisplayList(16, &ids, &n)
    let mainID = CGMainDisplayID()
    let scales: [CGDirectDisplayID: CGFloat] = offMain ? [:] : onMain {
      Dictionary(NSScreen.screens.compactMap { s in
        (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber).map { (CGDirectDisplayID($0.uint32Value), s.backingScaleFactor) }
      }, uniquingKeysWith: { a, _ in a })
    }
    return DisplayMap(ids.prefix(Int(n)).map { id in
      Display(id: id, frame: CGDisplayBounds(id), scale: scales[id] ?? modeScale(id) ?? 2, main: id == mainID)
    })
  }

  /// Pixels per point from the display's current mode, for a display NSScreen does not list yet (just after it is
  /// plugged in). Exact and safe off the main thread. Follows vercel-labs/agent-desktop (Apache-2.0), system/display.rs.
  static func modeScale(_ id: CGDirectDisplayID) -> CGFloat? {
    guard let mode = CGDisplayCopyDisplayMode(id), mode.width > 0, mode.pixelWidth > 0 else { return nil }
    return CGFloat(mode.pixelWidth) / CGFloat(mode.width)
  }
}

/// Run on the main thread and wait, unless already there.
func onMain<T>(_ f: () -> T) -> T { Thread.isMainThread ? f() : DispatchQueue.main.sync(execute: f) }

enum Windows {
  /// The app of a process. Now and then macOS answers nil for an app that is running, for up to some 30 ms. Its
  /// windows would then belong to no app: an act on them is refused, and a hidden app is not known as hidden. The
  /// workspace's own list still has the app in that time. That list changes only as the main run loop turns, so it is
  /// asked only where the lookup has no answer.
  static func app(_ pid: pid_t, lookup: (pid_t) -> NSRunningApplication? = NSRunningApplication.init(processIdentifier:),
                  running: () -> [NSRunningApplication] = { NSWorkspace.shared.runningApplications }) -> NSRunningApplication? {
    lookup(pid) ?? running().first { $0.processIdentifier == pid }
  }

  /// Looked up every time: a cache keyed by pid could give a reused pid the old app's bundle and unhide a password manager.
  static func bundle(_ pid: pid_t) -> String { app(pid)?.bundleIdentifier ?? "" }

  struct Raw { let id: UInt32; let pid: pid_t; let app: String; let title: String; let frame: CGRect; let onscreen: Bool; let layer: Int; let alpha: Double }

  /// Display bounds in global points, straight from the window server (no main-thread hop).
  static func displayFrames() -> [CGRect] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16), n: UInt32 = 0
    CGGetActiveDisplayList(16, &ids, &n)
    return ids.prefix(Int(n)).map { CGDisplayBounds($0) }
  }

  /// What one call reads about processes, kept for that call only: each pid's app and bundle are looked up once, and
  /// each app's accessibility windows are read once however many of its windows are off screen. It lives for
  /// milliseconds, so a reused pid cannot be given the old app's bundle.
  final class Reads {
    private var apps: [pid_t: NSRunningApplication?] = [:]
    private var bundles: [pid_t: String] = [:]
    private var axWindows: [pid_t: AXWindows] = [:]
    private(set) lazy var activeSpace = Spaces.activeSpaceID()
    private(set) lazy var axTrusted = AXIsProcessTrusted()

    func app(_ pid: pid_t) -> NSRunningApplication? {
      if let known = apps[pid] { return known }
      let a = Windows.app(pid)
      apps[pid] = a
      return a
    }
    func bundle(_ pid: pid_t) -> String {
      if let known = bundles[pid] { return known }
      let b = app(pid)?.bundleIdentifier ?? ""
      bundles[pid] = b
      return b
    }
    /// The app an Open or Save panel process shows panels for; nil for any other process.
    func panelHost(_ pid: pid_t) -> String? {
      bundle(pid) == Stacking.openSavePanelBundle ? Stacking.panelHost(serviceName: app(pid)?.localizedName) : nil
    }
    func ax(_ pid: pid_t) -> AXWindows {
      if let known = axWindows[pid] { return known }
      let w = axTrusted ? AXWindows(pid: pid) : AXWindows()
      axWindows[pid] = w
      return w
    }
  }

  /// One app's accessibility windows by window number, from a single read of its window list (with its main and
  /// focused windows, which AXWindows can leave out in full screen). Every read here gets `timeout` rather than the
  /// usual 2 s, so a sluggish app costs a listing a quarter of a second once, not seconds per window. `answered` is
  /// false when the app did not answer in time: nothing is known of its windows then, and none is called closed.
  struct AXWindows {
    static let timeout: Float = 0.25
    let answered: Bool
    private let byID: [UInt32: AXUIElement]

    init() { answered = false; byID = [:] }
    init(pid: pid_t) {
      let app = AXUIElementCreateApplication(pid)
      AXUIElementSetMessagingTimeout(app, Self.timeout)
      var v: AnyObject?
      guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &v) == .success else { answered = false; byID = [:]; return }
      var map: [UInt32: AXUIElement] = [:]
      for w in v as? [AXUIElement] ?? [] { if let id = AX.windowID(w), map[id] == nil { map[id] = w } }
      for a in [kAXMainWindowAttribute, kAXFocusedWindowAttribute] {
        var w: AnyObject?
        if AXUIElementCopyAttributeValue(app, a as CFString, &w) == .success, let el = AX.element(w), let id = AX.windowID(el), map[id] == nil { map[id] = el }
      }
      answered = true; byID = map
    }

    func has(_ id: UInt32) -> Bool { byID[id] != nil }
    func isSheet(_ id: UInt32) -> Bool? {
      guard let w = byID[id] else { return nil }
      AXUIElementSetMessagingTimeout(w, Self.timeout)
      guard let role = AX.attr(w, kAXRoleAttribute) as? String else { return nil }
      return role == kAXSheetRole || AX.attr(w, kAXSubroleAttribute) as? String == kAXSheetRole
    }
    func isMinimized(_ id: UInt32) -> Bool {
      guard let w = byID[id] else { return false }
      // The timeout is per element: one set on the application does not carry to its windows.
      AXUIElementSetMessagingTimeout(w, Self.timeout)
      var v: AnyObject?
      return AXUIElementCopyAttributeValue(w, kAXMinimizedAttribute as CFString, &v) == .success && (v as? Bool) == true
    }
  }

  /// An app's own window: any ordinary (layer 0) window, or a visible floating panel, modal dialog or Open and Save
  /// panel up to the modal-panel layer. Never the helper's own overlay.
  static func isAppWindow(_ r: Raw, displays: [CGRect], bundle: (pid_t) -> String = Windows.bundle) -> Bool {
    r.pid != selfPid && Stacking.isAppWindow(layer: r.layer, onscreen: r.onscreen, alpha: r.alpha, frame: r.frame,
                                             bundle: r.layer == 0 ? "" : bundle(r.pid), owner: r.app, displays: displays)
  }

  /// System chrome an agent may see and drive (Stacking.isSystemChrome): the Dock and its flyouts, the menu bar,
  /// status items, Notification Center, Spotlight. Never the helper's own overlay.
  static func isSystemChrome(_ r: Raw, displays: [CGRect], bundle: (pid_t) -> String = Windows.bundle) -> Bool {
    r.pid != selfPid && r.layer > 0 && Stacking.isSystemChrome(layer: r.layer, onscreen: r.onscreen, alpha: r.alpha, frame: r.frame,
                                                              bundle: bundle(r.pid), owner: r.app, title: r.title, displays: displays)
  }

  static func raw(_ options: CGWindowListOption, _ relativeTo: CGWindowID = kCGNullWindowID) -> [Raw] {
    let list = CGWindowListCopyWindowInfo(options, relativeTo) as? [[String: Any]] ?? []
    return list.compactMap { w in
      guard let id = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
            let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
            let b = w[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: b) else { return nil }
      return Raw(id: id, pid: pid, app: w[kCGWindowOwnerName as String] as? String ?? "", title: w[kCGWindowName as String] as? String ?? "",
                 frame: frame, onscreen: (w[kCGWindowIsOnscreen as String] as? Bool) ?? false,
                 layer: (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0, alpha: (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1)
    }
  }

  /// A geometry warning only. The window server supplies stacking order and whole-window
  /// alpha, but cannot tell us whether individual pixels are transparent or stale.
  static func occludedBy(_ target: UInt32, region: CGRect) -> [UInt32] {
    let reads = Reads(), displays = displayFrames()
    var windows: [WindowInfo] = []
    for r in raw([.optionOnScreenOnly, .excludeDesktopElements]) {
      if r.id != target {
        guard r.onscreen, r.alpha >= 1, r.frame.intersects(region),
              isAppWindow(r, displays: displays, bundle: reads.bundle), !hiddenApps.contains(reads.bundle(r.pid)) else { continue }
      }
      windows.append(WindowInfo(id: r.id, pid: r.pid, bundle: reads.bundle(r.pid), app: r.app, frame: r.frame))
      if r.id == target { break }
    }
    return Stacking.occludedBy(target, region: region, windows: windows)
  }

  /// A window by number: an app window (ordinary ones, floating panels, modal dialogs and Open and Save panels) or,
  /// unless `systemChrome` is false, system chrome (the Dock, the menu bar, Notification Center), marked as such.
  /// Never the helper's own overlay.
  static func info(_ id: UInt32, systemChrome: Bool = true) -> WindowInfo? {
    // optionIncludingWindow omits minimized windows on macOS, so fall back to optionAll to find them (for restore).
    let match = raw([.optionIncludingWindow], id).first(where: { $0.id == id })
      ?? raw([.optionAll, .excludeDesktopElements]).first(where: { $0.id == id })
    guard let r = match else { return nil }
    let displays = displayFrames(), reads = Reads()
    guard isAppWindow(r, displays: displays, bundle: reads.bundle) else {
      guard systemChrome, isSystemChrome(r, displays: displays, bundle: reads.bundle) else { return nil }
      return WindowInfo(id: r.id, pid: r.pid, bundle: reads.bundle(r.pid), app: r.app, title: r.title, frame: r.frame,
                        onscreen: r.onscreen, minimized: false, systemChrome: true, layer: r.layer)
    }
    // An on-screen window is neither minimized nor a zombie, so it costs no accessibility read at all. An off-screen
    // one is found once (through sheets too, unlike a listing), and both answers come from that element.
    var minimized = false
    if !r.onscreen {
      let ax = reads.axTrusted ? AX.window(pid: r.pid, id: r.id) : nil
      minimized = ax.map { (AX.attr($0, kAXMinimizedAttribute) as? Bool) ?? false } ?? false
      if isZombie(r, minimized: minimized, activeSpace: reads.activeSpace, hasAXWindow: { ax != nil }) { return nil }
    }
    return WindowInfo(id: r.id, pid: r.pid, bundle: reads.bundle(r.pid), app: r.app, title: r.title, frame: r.frame,
                      onscreen: r.onscreen, minimized: minimized, layer: r.layer)
  }

  /// Whether window `id` is the one in front, from on-screen windows alone: the same answer a listing gives it,
  /// with no accessibility read of any window.
  static func isFront(_ id: UInt32) -> Bool {
    let reads = Reads()
    return frontWindow(raw([.optionOnScreenOnly, .excludeDesktopElements]), displays: displayFrames(), bundle: reads.bundle) == id
  }

  static func frontmostWindow(pid: pid_t) -> UInt32? {
    let displays = displayFrames()
    return raw([.optionOnScreenOnly, .excludeDesktopElements]).first {
      $0.pid == pid && $0.onscreen && $0.alpha > 0 && $0.frame.width >= 40 && $0.frame.height >= 40 &&
        isAppWindow($0, displays: displays)
    }?.id
  }

  /// The window in front among on-screen windows (front to back), as Stacking.frontWindow has it. System chrome is
  /// never among `shown`, so it never counts.
  static func frontWindow(_ onscreen: [Raw], displays: [CGRect], bundle: (pid_t) -> String) -> UInt32? {
    let shown = onscreen.filter { $0.alpha > 0 && $0.frame.width >= 40 && $0.frame.height >= 40 && isAppWindow($0, displays: displays, bundle: bundle) }
    return Stacking.frontWindow(shown.map { Stacking.Listed(id: $0.id, pid: $0.pid, frame: $0.frame, panel: bundle($0.pid) == Stacking.openSavePanelBundle) },
                                frontPid: Focus.focusedPid(topWindowPid: shown.first { $0.layer == 0 }?.pid))
  }

  /// Which windows sit on a Space other than the active one, so off-Space windows are never mistaken for closed
  /// zombies. Follows vercel-labs/agent-desktop (Apache-2.0), system/window/window_spaces.rs.
  enum Spaces {
    typealias MainConnectionFn = @convention(c) () -> Int32
    typealias ActiveSpaceFn = @convention(c) (Int32) -> UInt64
    typealias SpacesForWindowsFn = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
    private static let handle = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
    private static let mainConn: MainConnectionFn? = handle.flatMap { dlsym($0, "CGSMainConnectionID") }.map { unsafeBitCast($0, to: MainConnectionFn.self) }
    private static let activeSpace: ActiveSpaceFn? = handle.flatMap { dlsym($0, "CGSGetActiveSpace") }.map { unsafeBitCast($0, to: ActiveSpaceFn.self) }
    private static let spacesForWindows: SpacesForWindowsFn? = handle.flatMap { dlsym($0, "CGSCopySpacesForWindows") }.map { unsafeBitCast($0, to: SpacesForWindowsFn.self) }
    static var available: Bool { mainConn != nil && activeSpace != nil && spacesForWindows != nil }

    /// The Space in front, or nil when Space membership cannot be read. Asked once per listing.
    static func activeSpaceID() -> UInt64? {
      guard available, let mainConn, let activeSpace else { return nil }
      return activeSpace(mainConn())
    }

    /// Whether the window is only on Spaces other than `active`. False when either cannot be read.
    static func isOnAnotherSpace(_ id: UInt32, active: UInt64?) -> Bool {
      guard let active, let mainConn, let spacesForWindows else { return false }
      let arr = [NSNumber(value: id)] as CFArray
      guard let raw = spacesForWindows(mainConn(), 0x7, arr)?.takeRetainedValue() as? [NSNumber] else { return false }
      let spaces = raw.map(\.uint64Value)
      return !spaces.isEmpty && !spaces.contains(active)
    }
  }

  /// A closed browser window can linger in the window server's list, off screen. A window on another Space is still
  /// open (AXWindows often omits off-Space windows), so it is never dropped as a zombie. When Space membership cannot
  /// be read, only Chromium/Electron windows (where the lingering bug occurs) undergo the zombie check.
  /// `activeSpace` and `hasAXWindow` are the caller's, so a listing reads the Space once and each app's windows once.
  static func isZombie(_ r: Raw, minimized: Bool, activeSpace: UInt64?, hasAXWindow: () -> Bool) -> Bool {
    guard !r.onscreen, !minimized else { return false }
    if Spaces.available {
      if Spaces.isOnAnotherSpace(r.id, active: activeSpace) { return false }
    } else {
      let k = AX.kind(pid: r.pid)
      guard k == .chromium || k == .electron else { return false }
    }
    return Liveness.zombie(onscreen: r.onscreen, minimized: minimized, axTrusted: AXIsProcessTrusted(), hasAXWindow: hasAXWindow)
  }

  /// The topmost app window under a global point (a modal dialog or Open panel included), on screen, ignoring the
  /// helper's own overlay.
  static func top(at p: CGPoint, includingChrome: Bool = false) -> WindowInfo? {
    let displays = displayFrames()
    for r in raw([.optionOnScreenOnly, .excludeDesktopElements]) where r.pid != selfPid && r.alpha > 0 && r.frame.contains(p) {
      if isAppWindow(r, displays: displays) || hiddenApps.contains(bundle(r.pid)) || (includingChrome && isSystemChrome(r, displays: displays)) {
        return WindowInfo(id: r.id, pid: r.pid, bundle: bundle(r.pid), app: r.app, title: r.title, frame: r.frame)
      }
    }
    return nil
  }

  /// The helper's own panels that let clicks through (Overlay's cursors, outlines, borders and toast), by window
  /// number, for clickedPid, which runs off the main thread.
  private static let passThrough = PassThroughWindows()
  static func notePassThrough(_ number: Int) {
    passThrough.add(number) { Set(raw([.optionAll]).filter { $0.pid == selfPid }.map(\.id)) }
  }

  /// The app a click at a point goes to, by accessibility hit test (the Dock and menu bar included), or nil. The
  /// topmost window there can be another app's: NotificationCenter keeps a transparent window over the whole screen.
  static func clickedPid(at p: CGPoint) -> pid_t? {
    // A click on one of the helper's own windows is placed from the window list. A hit test there would be answered
    // inside the helper, on this thread, and this runs off the main one (OwnProcess).
    let hits = raw([.optionOnScreenOnly, .excludeDesktopElements]).filter { $0.alpha > 0 && $0.frame.contains(p) }
    if hits.contains(where: { $0.pid == selfPid }) {
      let displays = displayFrames(), passes = passThrough.all
      let windows = hits.map {
        OwnProcess.Window(pid: $0.pid, alpha: $0.alpha, frame: $0.frame, appWindow: isAppWindow($0, displays: displays), passes: passes.contains($0.id))
      }
      if case .app(let pid) = OwnProcess.click(at: p, windows: windows, own: selfPid) { return pid }
    }
    var el: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &el) == .success, let el else { return nil }
    var pid: pid_t = 0
    AXUIElementGetPid(el, &pid)
    return pid > 0 ? pid : nil
  }

  /// On-screen app windows of other apps that overlap `w`, in front of it or behind it (the list is front to back).
  /// Empty when `w` itself is not on screen (minimised, hidden, another Space).
  static func overlapping(_ w: WindowInfo, behind: Bool) -> Set<UInt32> {
    let list = raw([.optionOnScreenOnly, .excludeDesktopElements]), displays = displayFrames()
    guard let at = list.firstIndex(where: { $0.id == w.id }) else { return [] }
    let side = behind ? list[(at + 1)...] : list[..<at]
    return Set(side.filter { $0.pid != w.pid && $0.alpha > 0 && $0.frame.intersects(w.frame) && isAppWindow($0, displays: displays) }.map(\.id))
  }

  /// Windows in front of `w` that can take its input, front to back: the same process's other on-screen windows, and
  /// Open and Save panels over it (AppKit runs those in an XPC service, so their pid is not the app's). A window at
  /// the modal-panel layer, or one accessibility marks AXModal, is modal: it takes the whole app's input. A panel is
  /// not marked modal; Blocker.pick asks whether it held the keyboard or sat under the pointer.
  static func blockers(_ w: WindowInfo) -> [Blocker] {
    let list = raw([.optionOnScreenOnly, .excludeDesktopElements]), displays = displayFrames()
    guard let at = list.firstIndex(where: { $0.id == w.id }) else { return [] }
    return list[..<at].compactMap { r -> Blocker? in
      guard r.alpha > 0, r.frame.width >= 40, r.frame.height >= 40, isAppWindow(r, displays: displays) else { return nil }
      let b = bundle(r.pid)
      let panel = b == Stacking.openSavePanelBundle
      guard r.pid == w.pid || (panel && r.frame.intersects(w.frame)), !hiddenApps.contains(b) else { return nil }
      // A panel is judged by where each input went (Blocker.pick), not taken as modal over every window.
      let modal = !panel && (r.layer >= Int(CGWindowLevelForKey(.modalPanelWindow)) || AX.isModal(pid: r.pid, window: r.id))
      return Blocker(window: WindowInfo(id: r.id, pid: r.pid, bundle: b, app: r.app, title: r.title, frame: r.frame), modal: modal)
    }
  }

  /// On-screen windows above the app layer, whoever owns them: system chrome and its panels (Control Center, a
  /// status menu, Notification Center), and pop-up menus. Never the helper's own overlay, and never the menu bar's
  /// status windows (a clock, a meter, the mark shown while the screen is captured), which come and go whatever an
  /// action did (StatusBar.chrome). One window-server read.
  static func chromeWindows() -> Set<UInt32> {
    let above = raw([.optionOnScreenOnly, .excludeDesktopElements]).filter {
      $0.layer > 0 && $0.pid != selfPid && $0.alpha > 0 && $0.frame.width >= Stacking.minChromeSide && $0.frame.height >= Stacking.minChromeSide
    }
    return StatusBar.chrome(above.map { WindowInfo(id: $0.id, pid: $0.pid, bundle: "", app: $0.app, title: $0.title, frame: $0.frame, systemChrome: true) },
                            displays: displayFrames())
  }

  /// One app's own windows on screen: ordinary ones, sheets, floating panels and dialogs (isAppWindow). An action
  /// that opened or closed one did something. One window-server read.
  static func appWindows(pid: pid_t) -> Set<UInt32> {
    let displays = displayFrames()
    return Set(raw([.optionOnScreenOnly, .excludeDesktopElements]).filter {
      $0.pid == pid && $0.alpha > 0 && $0.frame.width >= 40 && $0.frame.height >= 40 && isAppWindow($0, displays: displays)
    }.map(\.id))
  }

  /// The pid owning the frontmost ordinary on-screen window.
  static func topAppWindowPid() -> pid_t? {
    raw([.optionOnScreenOnly, .excludeDesktopElements]).first {
      $0.layer == 0 && $0.pid != selfPid && $0.alpha > 0 && $0.frame.width >= 40 && $0.frame.height >= 40
    }?.pid
  }

  /// Apps and their windows for screen_windows, and with `systemChrome` the system's own (the Dock, the menu bar,
  /// status items), each marked `system_chrome`. Hidden apps are left out entirely. System chrome never counts toward
  /// which window is in front. `opened` gives the mark of the agent that opened a window of a process itself, when one did.
  static func list(displays: DisplayMap, systemChrome: Bool = true, app: String? = nil, ownerBundle: String? = nil,
                   onScreenOnly: Bool = false, opened: (UInt32, pid_t) -> String? = { _, _ in nil }, leased: (UInt32) -> String?) -> [JSON] {
    let frames = displayFrames(), reads = Reads()
    let filter = WindowFilter.normalize(app)
    let onscreen = raw([.optionOnScreenOnly, .excludeDesktopElements])
    let order = Dictionary(onscreen.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
    let front = frontWindow(onscreen, displays: frames, bundle: reads.bundle)
    var out: [(Int, JSON)] = []
    // A visible-only read already has its candidates in stacking order. Never ask an off-screen app for AX here.
    let candidates = onScreenOnly ? onscreen : raw([.optionAll, .excludeDesktopElements])
    for r in candidates {
      let chrome = !isAppWindow(r, displays: frames, bundle: reads.bundle)
      if chrome { guard systemChrome, isSystemChrome(r, displays: frames, bundle: reads.bundle) else { continue } }
      else if r.frame.width < 40 || r.frame.height < 40 { continue }
      let b = reads.bundle(r.pid)
      if hiddenApps.contains(b) { continue }
      guard WindowFilter.candidate(bundle: b, owner: ownerBundle, onscreen: r.onscreen, onScreenOnly: onScreenOnly) else { continue }
      // An app filter decides per process, before any off-screen accessibility read of its windows.
      if let filter, !WindowFilter.matches(filter, app: r.app, bundle: b, panelFor: reads.panelHost(r.pid)) { continue }
      var minimized = false
      if !chrome, !r.onscreen {
        if reads.app(r.pid)?.activationPolicy != .regular { continue }
        // Only an off-screen window of a regular app needs accessibility, and its app is asked once for them all.
        let ax = reads.ax(r.pid)
        minimized = ax.isMinimized(r.id)
        if !minimized && r.title.isEmpty { continue }   // offscreen helper windows, other Spaces' unnamed panels
        // An app that did not answer says nothing about its windows: they stay listed rather than vanish as zombies.
        if ax.answered, isZombie(r, minimized: minimized, activeSpace: reads.activeSpace, hasAXWindow: { ax.has(r.id) }) { continue }
      }
      let w = WindowInfo(id: r.id, pid: r.pid, bundle: b, app: r.app, title: r.title, frame: r.frame,
                         onscreen: r.onscreen, minimized: minimized, systemChrome: chrome, layer: r.layer)
      out.append((order[r.id] ?? Int.max, w.listing(display: displays.display(for: r.frame)?.id, front: r.id == front, heldBy: leased(r.id),
                                                                panelFor: reads.panelHost(r.pid), openedBy: chrome ? nil : opened(r.id, r.pid))))
    }
    return out.sorted { $0.0 < $1.0 }.map(\.1)
  }
}

enum Focus {
  /// The app in front. The system-wide accessibility element's focused app, read on the main thread (NSWorkspace's
  /// frontmost application went stale for minutes off the main thread of an accessory app in phase 0), and the menu
  /// bar's owner, are checked against the window server's front window: a Safari web app fails the AX read
  /// (kAXErrorCannotComplete), which left a stale answer naming the app it covered.
  static func focusedPid(topWindowPid: pid_t?? = nil) -> pid_t? {
    let (ax, workspace): (pid_t?, pid_t?) = onMain {
      let sys = AXUIElementCreateSystemWide()
      var v: AnyObject?
      var ax: pid_t?
      if AXUIElementCopyAttributeValue(sys, kAXFocusedApplicationAttribute as CFString, &v) == .success, let v {
        var pid: pid_t = 0
        AXUIElementGetPid(v as! AXUIElement, &pid)
        if pid > 0 { ax = pid }
      }
      let ws = NSWorkspace.shared
      return (ax, (ws.menuBarOwningApplication ?? ws.frontmostApplication)?.processIdentifier)
    }
    let top = topWindowPid ?? Windows.topAppWindowPid()
    return Stacking.frontPid(ax: ax, workspace: workspace, topWindowPid: top)
  }

  /// The process owning keyboard focus: the system-wide focused element's pid, read on the main thread. For an Open
  /// or Save panel that is AppKit's service, not the app in front. Nil when the read fails (a Safari web app in front).
  static func keyboardPid() -> pid_t? {
    onMain {
      var v: AnyObject?
      guard AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute as CFString, &v) == .success,
            let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
      var pid: pid_t = 0
      AXUIElementGetPid(v as! AXUIElement, &pid)
      return pid > 0 ? pid : nil
    }
  }

  /// Asks the app to come forward: NSRunningApplication first, then accessibility's AXFrontmost, which a background
  /// accessory helper's request reaches even when cooperative activation turns the first down.
  static func activate(_ pid: pid_t) -> Bool {
    let ok = onMain { Windows.app(pid)?.activate(options: []) ?? false }
    // The helper's own app is asked on the main thread: a call on one's own process runs where it is made (OwnProcess).
    let front = { AXUIElementSetAttributeValue(AX.app(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue) == .success }
    let ax = pid == selfPid ? onMain(front) : front()
    return ok || ax
  }

  static func pointer() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }
}
