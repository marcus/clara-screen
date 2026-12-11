// Window stacking: which window-server windows are an app's own, which one is really in front, and which sibling
// window takes a target window's input. Pure, so the macOS adapter's rules run under test.
import CoreGraphics
import Foundation

public enum Stacking {
  /// Open and Save panels run out of process, in AppKit's XPC service, not in the app that asked for them.
  public static let openSavePanelBundle = "com.apple.appkit.xpc.openAndSavePanelService"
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

  /// The app in front. The accessibility focus and the workspace's front app can each be wrong: the system-wide AX
  /// read fails for some apps (Safari web apps return kAXErrorCannotComplete), and the workspace's answer can lag.
  /// The window server's front window settles a disagreement: whichever claim owns it wins. Otherwise accessibility,
  /// then the workspace (the menu bar's owner).
  public static func frontPid(ax: Int32?, workspace: Int32?, topWindowPid: Int32?) -> Int32? {
    if let top = topWindowPid, top == ax || top == workspace { return top }
    return ax ?? workspace
  }

  /// One app window as the window server lists it, front to back. `panel`: an Open or Save panel, whose process is
  /// AppKit's service rather than the app that asked for it.
  public struct Listed: Equatable {
    public var id: UInt32, pid: Int32, frame: CGRect, panel: Bool
    public init(id: UInt32, pid: Int32, frame: CGRect, panel: Bool = false) { self.id = id; self.pid = pid; self.frame = frame; self.panel = panel }
  }

  /// The window in front: the front app's topmost on-screen window, unless another app's window sits over it. An Open
  /// or Save panel's pid is AppKit's service, never the front app's, so a panel is in front when it is the topmost
  /// window and sits over the front app's topmost window (the app it serves); an uncovered panel elsewhere, say on
  /// another display while an unrelated app is active, is not. `windows` are on-screen app windows, front to back.
  public static func frontWindow(_ windows: [Listed], frontPid: Int32?) -> UInt32? {
    guard let frontPid, let i = windows.firstIndex(where: { $0.pid == frontPid }) else { return nil }
    if let first = windows.first, first.panel, first.frame.intersects(windows[i].frame) { return first.id }
    let w = windows[i]
    return windows[..<i].contains { $0.pid != frontPid && $0.frame.intersects(w.frame) } ? nil : w.id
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
    let stayed = after.filter { earlier.contains($0.window.id) }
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

  /// The blocker that holds keyboard focus away from the target: a modal window, or the key window itself.
  public static func holdingKeys(_ blockers: [Blocker], keyWindow: UInt32?) -> Blocker? {
    blockers.first(where: \.modal) ?? blockers.first { $0.window.id == keyWindow }
  }

  /// A short phrase for a reply's detail: `window 57729 "New version" (Bambu Studio)`.
  public var phrase: String {
    "window \(window.id)\(window.title.isEmpty ? "" : " \"\(AXTree.clean(window.title, 60))\"") (\(window.app))"
  }
}
