// Window stacking: which window-server windows are an app's own, which one is really in front, and which sibling
// window takes a target window's input. Pure, so the macOS adapter's rules run under test.
import CoreGraphics
import Foundation

public enum Stacking {
  /// Open and Save panels run out of process, in AppKit's XPC service, not in the app that asked for them.
  public static let openSavePanelBundle = "com.apple.appkit.xpc.openAndSavePanelService"
  /// The app an Open or Save panel is shown for. The window server lists every panel under the service's own name
  /// ("Open and Save Panel Service"); only the service process's localized name says whose it is, in its last
  /// parentheses: "Open and Save Panel Service (TextEdit)", or "... (com.apple.Safari.SandboxBroker (Safari))".
  public static func panelHost(serviceName: String?) -> String? {
    guard let name = serviceName?.trimmingCharacters(in: .whitespaces), name.hasSuffix(")"),
          let open = name.lastIndex(of: "(") else { return nil }
    let host = name[name.index(after: open)...].trimmingCharacters(in: CharacterSet(charactersIn: ")").union(.whitespaces))
    return host.isEmpty ? nil : host
  }
  /// The highest window layer an app's own windows use: normal windows are 0, floating panels 3
  /// (kCGFloatingWindowLevel) and modal panels and alerts 8 (kCGModalPanelWindowLevel). Above that sit utility
  /// windows (19), the Dock (20), the menu bar (24), status items (25), pop-up menus (101) and overlays.
  public static let maxAppLayer = 8
  /// System chrome that can draw at an app layer but is never an app's window.
  public static let systemBundles: Set<String> = [
    "com.apple.dock", "com.apple.controlcenter", "com.apple.notificationcenterui", "com.apple.WindowManager",
    "com.apple.systemuiserver", "com.apple.Spotlight", "com.apple.TextInputMenuAgent", "com.apple.TextInputSwitcher",
    "com.apple.screencaptureui",
  ]
  public static let systemOwners: Set<String> = ["Window Server", "Dock", "WindowManager", "Control Centre", "Control Center"]

  /// Whether a window-server window is an app's own window. Layer 0 is every ordinary window (callers apply their
  /// own size and on-screen rules). Above it, up to modal panels, only a visible window of real size counts: not
  /// system chrome, and not a title-less window covering a whole display, which is an overlay, never a dialog.
  public static func isAppWindow(layer: Int, onscreen: Bool, alpha: Double, frame: CGRect, bundle: String, owner: String,
                                 displays: [CGRect]) -> Bool {
    if layer == 0 { return true }
    guard layer > 0, layer <= maxAppLayer, onscreen, alpha > 0, frame.width >= 40, frame.height >= 40 else { return false }
    if systemBundles.contains(bundle) || systemOwners.contains(owner) { return false }
    if displays.contains(where: { frame.contains($0) }) { return false }
    return true
  }

  /// The Dock's own window layer (kCGDockWindowLevel).
  public static let dockLayer = 20
  /// The highest layer system chrome is listed at: pop-up menus (kCGPopUpMenuWindowLevel), which Dock stacks, Dock
  /// menus and status item menus use. Above it sit drag images, the screen saver and the pointer.
  public static let maxChromeLayer = 101
  /// The smallest side of a system chrome window worth listing: a status item is about 24 points tall.
  public static let minChromeSide: CGFloat = 16

  /// Whether a window-server window is system chrome an agent may see and drive: the Dock (layer 20) and its stacks,
  /// flyouts and menus (up to 101), the menu bar and status items (24 and 25), Notification Center, Control Centre,
  /// Spotlight and the like. Never an app's own window (`isAppWindow`), an invisible or degenerate one, anything
  /// below the app layers (wallpaper, desktop icons, widgets), or a title-less surface covering a whole display (a
  /// compositor backstop or a transparent catch-all, such as Notification Center's). An auto-hidden Dock reports
  /// `onscreen: false`, but its accessibility tree stays live and pressable, so the Dock's own layer-20 window is
  /// still listed while hidden. Windows of a known system process count at any layer above 0; anyone else's only from
  /// above the app layers up to pop-up menus.
  public static func isSystemChrome(layer: Int, onscreen: Bool, alpha: Double, frame: CGRect, bundle: String, owner: String,
                                    title: String, displays: [CGRect]) -> Bool {
    let autoHiddenDock = !onscreen && layer == dockLayer && title == "Dock" && (bundle == "com.apple.dock" || owner == "Dock")
    guard layer > 0, (onscreen || autoHiddenDock), alpha > 0, frame.width >= minChromeSide, frame.height >= minChromeSide else { return false }
    if isAppWindow(layer: layer, onscreen: onscreen, alpha: alpha, frame: frame, bundle: bundle, owner: owner, displays: displays) { return false }
    if title.isEmpty, displays.contains(where: { frame.contains($0) }) { return false }
    if systemBundles.contains(bundle) { return true }
    if layer > maxChromeLayer { return false }
    return layer > maxAppLayer || systemOwners.contains(owner)
  }

  /// The app in front. The accessibility focus and the workspace's front app can each be wrong: the system-wide AX
  /// read fails for some apps (Safari web apps return kAXErrorCannotComplete), and the workspace's answer can lag.
  /// The window server's front window settles a disagreement: whichever claim owns it wins. Otherwise accessibility,
  /// then the workspace (the menu bar's owner).
  public static func frontPid(ax: Int32?, workspace: Int32?, topWindowPid: Int32?) -> Int32? {
    if let top = topWindowPid, top == ax || top == workspace { return top }
    return ax ?? workspace
  }

  /// One window as the window server lists it, front to back. `panel`: an Open or Save panel, whose process is
  /// AppKit's service rather than the app that asked for it. `chrome`: system chrome (the Dock, the menu bar), which
  /// sits over every app window without being any app's front window or covering one.
  public struct Listed: Equatable {
    public var id: UInt32, pid: Int32, frame: CGRect, panel: Bool, chrome: Bool
    public init(id: UInt32, pid: Int32, frame: CGRect, panel: Bool = false, chrome: Bool = false) {
      self.id = id; self.pid = pid; self.frame = frame; self.panel = panel; self.chrome = chrome
    }
  }

  /// The window in front: the front app's topmost on-screen window, unless another app's window sits over it. An Open
  /// or Save panel's pid is AppKit's service, never the front app's, so a panel is in front when it is the topmost
  /// window and sits over the front app's topmost window (the app it serves); an uncovered panel elsewhere, say on
  /// another display while an unrelated app is active, is not. `windows` are on-screen windows, front to back; system
  /// chrome among them is ignored, so the Dock or menu bar never covers a window or stands in as the front one.
  public static func frontWindow(_ all: [Listed], frontPid: Int32?) -> UInt32? {
    let windows = all.filter { !$0.chrome }
    guard let frontPid, let i = windows.firstIndex(where: { $0.pid == frontPid }) else { return nil }
    if let first = windows.first, first.panel, first.frame.intersects(windows[i].frame) { return first.id }
    let w = windows[i]
    return windows[..<i].contains { $0.pid != frontPid && $0.frame.intersects(w.frame) } ? nil : w.id
  }

  /// The opaque windows that together hide the entire captured region in global points.
  /// Subtract each cover from the remaining rectangles so overlaps never count twice.
  public static func occludedBy(_ target: UInt32, region: CGRect, windows: [WindowInfo]) -> [UInt32] {
    guard !region.isEmpty, let index = windows.firstIndex(where: { $0.id == target }) else { return [] }
    var visible = [region], covers: [UInt32] = []
    for w in windows[..<index] where w.onscreen && !w.minimized && !w.systemChrome &&
      !systemBundles.contains(w.bundle) && !systemOwners.contains(w.app) {
      var remaining: [CGRect] = []
      var contributed = false
      for part in visible {
        let cut = part.intersection(w.frame)
        guard !cut.isEmpty else { remaining.append(part); continue }
        contributed = true
        if part.minY < cut.minY { remaining.append(CGRect(x: part.minX, y: part.minY, width: part.width, height: cut.minY - part.minY)) }
        if cut.maxY < part.maxY { remaining.append(CGRect(x: part.minX, y: cut.maxY, width: part.width, height: part.maxY - cut.maxY)) }
        if part.minX < cut.minX { remaining.append(CGRect(x: part.minX, y: cut.minY, width: cut.minX - part.minX, height: cut.height)) }
        if cut.maxX < part.maxX { remaining.append(CGRect(x: cut.maxX, y: cut.minY, width: part.maxX - cut.maxX, height: cut.height)) }
      }
      if contributed { covers.append(w.id) }
      if remaining.isEmpty { return covers }
      visible = remaining
    }
    return []
  }
}

/// An empty AX read can offer a parent hint, but a single unresponsive sibling can
/// outlast the whole budget. Allow at most one such scan per process, even after timeout.
public final class SheetParentLookup {
  private let lock = NSLock()
  private var scanning = Set<Int32>()
  public init() {}

  public func parent(of target: WindowInfo, among windows: [WindowInfo], timeout: TimeInterval = 0.15,
                     sheets: @escaping (WindowInfo, DispatchTime) -> [CGRect?]) -> UInt32? {
    let siblings = windows.filter { $0.pid == target.pid && $0.id != target.id && $0.onscreen &&
      !$0.minimized && !$0.systemChrome && $0.frame.intersects(target.frame) }
    guard !target.systemChrome, !siblings.isEmpty, lock.withLock({ scanning.insert(target.pid).inserted }) else { return nil }
    let deadline = DispatchTime.now() + timeout
    var parent: UInt32?
    let work = DispatchWorkItem { [self] in
      defer { _ = lock.withLock { scanning.remove(target.pid) } }
      parent = WindowMatch.sheetParent(of: target, among: siblings) { sibling in
        DispatchTime.now() < deadline ? sheets(sibling, deadline) : []
      }
    }
    DispatchQueue.global(qos: .userInitiated).async(execute: work)
    // Never use a partial scan as evidence that a parent is unique.
    guard work.wait(timeout: deadline) == .success, DispatchTime.now() < deadline else { return nil }
    return parent
  }
}

/// A look into an app for one thing, which never holds its caller up for longer than `timeout`. A single read of an app
/// that is busy can outlast that many times over, so the work runs on a thread of its own and is left behind when the
/// time is up. What it finds is handed over as it is found, whatever the rest of the work still has to read. One look
/// per process at a time, also after the time was up: an app that does not answer is not asked by more and more threads.
public final class BoundedLook<Value> {
  private let lock = NSLock()
  private var looking = Set<Int32>()
  public init() {}

  public func first(pid: Int32, timeout: TimeInterval, _ work: @escaping (_ deadline: DispatchTime, _ found: @escaping (Value) -> Void) -> Void) -> Value? {
    guard lock.withLock({ looking.insert(pid).inserted }) else { return nil }
    let deadline = DispatchTime.now() + timeout, done = DispatchSemaphore(value: 0)
    var value: Value?
    DispatchQueue.global(qos: .userInitiated).async { [self] in
      work(deadline) { v in
        self.lock.withLock { if value == nil { value = v } }
        done.signal()
      }
      _ = lock.withLock { looking.remove(pid) }
      done.signal()
    }
    _ = done.wait(timeout: deadline)
    return lock.withLock { value }
  }
}

/// A window in front of a target that can take its input: one of the same app's windows, or an Open or Save panel.
/// `modal`: one of the app's own windows at the modal-panel layer or marked AXModal, which takes all the app's input.
/// An Open or Save panel is never `modal` here: whether it took an input depends on where the input went.
public struct Blocker: Equatable {
  public var window: WindowInfo
  public var modal: Bool
  public init(window: WindowInfo, modal: Bool) { self.window = window; self.modal = modal }
  public var panel: Bool { window.bundle == Stacking.openSavePanelBundle }

  /// Where an input went. Keys go to the keyboard's owner: the app's key window, and the process owning keyboard
  /// focus. A pointer event goes to what is under its global point; nil for an accessibility press, which reaches
  /// its element through any window in front.
  public enum Input: Equatable {
    case keyboard(keyWindow: UInt32?, keyboardPid: Int32?)
    case pointer(CGPoint?)
  }

  public var json: JSON { ["window": Int(window.id), "title": window.title, "app": window.app] }

  /// What blocked an input: a window that was already in front of the target before it and still is. One of the
  /// app's modal windows always counts. Anything else counts only when the input could not have reached the target
  /// (its effect is not `changed`) and evidence says it went to that window: keys when it owns the keyboard (the
  /// app's key window, or for a panel its process holding keyboard focus), never a palette while the target is key;
  /// a pointer event when its point is inside it and nothing changed. A window the input itself opened (an Open panel
  /// after clicking Open…) was not there before, so it is never blamed.
  public static func pick(before: [Blocker], after: [Blocker], target: WindowInfo, effect: Effect?, input: Input) -> Blocker? {
    let earlier = Set(before.map(\.window.id))
    // System chrome is over everything and takes no app's input: it is never what blocked one.
    let stayed = after.filter { earlier.contains($0.window.id) && !$0.window.systemChrome }
    if let m = stayed.first(where: \.modal) { return m }
    guard effect != .changed else { return nil }
    switch input {
    case let .keyboard(keyWindow, keyboardPid):
      return stayed.first { $0.panel ? keyboardPid == $0.window.pid : keyWindow == $0.window.id && keyWindow != target.id }
    case let .pointer(point):
      guard let point, effect == .noEffect else { return nil }
      return stayed.first { $0.window.frame.contains(point) }
    }
  }

  /// The window in front of the target that has the app's keyboard, so that keys meant for the target would go to
  /// it: the one the app names as its key window. What that window is decides the answer. A modal one keeps the
  /// keyboard with the target in front too, and any other gives it up. A modal window that only stands in front
  /// while another window has the keyboard is not what holds the keys: a panel an app floats at the modal-panel
  /// level, a sheet on another document. Naming it would send the caller to a window that does not have the
  /// keyboard, and say that bringing the target forward is no use where it is. Only where no key window is named is
  /// the frontmost modal window taken for it, since a modal window takes all its app's input.
  public static func holdingKeys(_ all: [Blocker], keyWindow: UInt32?) -> Blocker? {
    let blockers = all.filter { !$0.window.systemChrome }
    guard let keyWindow else { return blockers.first(where: \.modal) }
    return blockers.first { $0.window.id == keyWindow }
  }

  /// What this window is once the target was raised and it still has the keyboard, in front of the target. A window
  /// of the app is what its mark says. An Open or Save panel is never marked: it may be a sheet on another window,
  /// which is modal for that window alone. One that kept the keyboard through the raise and still stands in front
  /// has shown what the mark would say, so it is answered as a dialog: not one to send again, with the reason a
  /// caller acts on.
  public var keptThroughRaise: Blocker { panel ? Blocker(window: window, modal: true) : self }

  /// The dialog of the app that stands in front of a window, among the windows in front of it, front to back: the
  /// frontmost modal one. It takes all the app's input, so a command of the app's menu bar meant for the window
  /// behind it is the dialog's until it is answered, with the app in front or not. A window that merely has the
  /// keyboard is not one, and system chrome is nobody's dialog. Whoever finds that a menu command would not act on
  /// its window asks here whether a dialog is why: the press of one (checkKeyWindowForMenu), and a read of the menu
  /// bar, which names the dialog (dialogHoldingMenuCommands).
  public static func dialog(_ inFront: [Blocker]) -> Blocker? {
    inFront.first { $0.modal && !$0.window.systemChrome }
  }

  /// A short phrase for a reply's detail: `window 57729 "New version" (Bambu Studio)`.
  public var phrase: String {
    "window \(window.id)\(window.title.isEmpty ? "" : " \"\(AXTree.clean(window.title, 60))\"") (\(window.app))"
  }
}
