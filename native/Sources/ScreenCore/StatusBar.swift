// The menu bar's status items, and what a click on system chrome opened or closed.
// The menu bar's own window belongs to the window server, which has no accessibility tree: each status item is an
// element of the process that owns it (MenuBarAgent or Control Center for the system's, an app for its own), under
// that process's AXExtrasMenuBar. They are read from there and listed against the menu bar's window.
import CoreGraphics
import Foundation

public enum StatusBar {
  /// Whether `w` is a display's menu bar strip: the window server's "Menubar" window, or an untitled strip of its
  /// own across the top of a display.
  public static func isMenuBar(_ w: WindowInfo, displays: [CGRect]) -> Bool {
    guard w.systemChrome, w.app == "Window Server" else { return false }
    if w.title == "Menubar" { return true }
    guard w.title.isEmpty, w.frame.height <= 64 else { return false }
    return displays.contains { abs($0.minY - w.frame.minY) <= 1 && abs($0.minX - w.frame.minX) <= 1 && abs($0.width - w.frame.width) <= 1 }
  }

  /// How far to move the status items' frames so they lie in `menubar`. Accessibility reports the items once, on
  /// one display's menu bar, while every display shows the same items against its own right edge. Zero when most of
  /// them are in `menubar` already; otherwise the offset from the bar they are on (the display top strip holding
  /// most of them) to this one, right edge to right edge. Nil when they are on no display's bar, so nothing is
  /// guessed.
  public static func shift(items: [CGRect], menubar: CGRect, displays: [CGRect]) -> CGVector? {
    guard !items.isEmpty else { return .zero }
    func count(in bar: CGRect) -> Int { items.filter { bar.insetBy(dx: 0, dy: -4).contains(CGPoint(x: $0.midX, y: $0.midY)) }.count }
    if count(in: menubar) * 2 > items.count { return .zero }
    let bars = displays.map { CGRect(x: $0.minX, y: $0.minY, width: $0.width, height: menubar.height) }
    guard let source = bars.max(by: { count(in: $0) < count(in: $1) }), count(in: source) * 2 > items.count else { return nil }
    return CGVector(dx: menubar.maxX - source.maxX, dy: menubar.minY - source.minY)
  }

  /// The tallest a status window is beyond its menu bar, and the largest side of one the window server draws
  /// where no menu bar shows.
  static let statusOverhang: CGFloat = 8, serverStatusSide: CGFloat = 64

  /// Whether a window above the app layer is one of the menu bar's status windows rather than something an action
  /// opened: a clock, a meter, or the mark the system shows while the screen is captured, which the helper's own
  /// look before a click raises. Such a window lies in a menu bar (`bars`) and is no taller than it. Where the bar
  /// is hidden the window server still draws its own marks, small, at the top edge of a display. Neither is a
  /// panel or a menu, which hang below the bar, nor the bar itself.
  public static func isStatusWindow(_ w: WindowInfo, bars: [CGRect], displays: [CGRect]) -> Bool {
    if isMenuBar(w, displays: displays) { return false }
    let f = w.frame
    if bars.contains(where: { bar in
      f.midY >= bar.minY - 1 && f.midY <= bar.maxY + 1 && f.midX >= bar.minX - 1 && f.midX <= bar.maxX + 1
        && f.height <= bar.height + statusOverhang
    }) { return true }
    guard w.app == "Window Server", f.width <= serverStatusSide, f.height <= serverStatusSide else { return false }
    return displays.contains { d in
      f.minY >= d.minY - 1 && f.maxY <= d.minY + serverStatusSide && f.midX >= d.minX && f.midX <= d.maxX
    }
  }

  /// Of the windows above the app layer, the ones whose coming or going can be an action's doing: all but the
  /// menu bar's status windows, which come and go on their own.
  public static func chrome(_ windows: [WindowInfo], displays: [CGRect]) -> Set<UInt32> {
    let bars = windows.filter { isMenuBar($0, displays: displays) }.map(\.frame)
    return Set(windows.filter { !isStatusWindow($0, bars: bars, displays: displays) }.map(\.id))
  }

  /// Windows above the app layer that came or went across an action on system chrome: Control Center's panel after
  /// a click on its status item, a status menu closing. The clicked window itself does not change when its panel
  /// opens, so this is what tells such a click from one that did nothing.
  public static func changes(before: Set<UInt32>, after: Set<UInt32>) -> (opened: [UInt32], closed: [UInt32])? {
    let opened = after.subtracting(before).sorted(), closed = before.subtracting(after).sorted()
    return opened.isEmpty && closed.isEmpty ? nil : (opened, closed)
  }
}

/// Cache negative AXExtrasMenuBar results only for processes we actually asked.
/// A scan can outlive its caller's deadline and finish after a newer scan.
public struct StatusItemCache {
  public struct Scan {
    public let pids: [pid_t]
    fileprivate let running: Set<pid_t>
    fileprivate let full: Bool
    fileprivate let started: Date
  }

  private var scanned = Set<pid_t>()
  private var withItems = Set<pid_t>()
  private var lastFull: Date?
  private var latest: Date?

  public init() {}

  public func select(running: [pid_t], systemHosts: Set<pid_t>, now: Date) -> Scan {
    let full = lastFull.map { now.timeIntervalSince($0) >= 30 } ?? true
    let pids = running.filter(systemHosts.contains) + running.filter {
      !systemHosts.contains($0) && (full || withItems.contains($0) || !scanned.contains($0))
    }
    return Scan(pids: pids, running: Set(running), full: full, started: now)
  }

  public mutating func record(_ scan: Scan, found: Set<pid_t>, launching: Set<pid_t> = []) {
    if let latest, latest > scan.started { return }
    latest = scan.started
    if scan.full {
      lastFull = scan.started
      withItems = found
    } else {
      // Keep checking known hosts through transient misses until the next full scan.
      withItems.formIntersection(scan.running)
      withItems.formUnion(found)
    }
    // A process still starting up may not have registered its first item yet.
    scanned = scan.running.subtracting(launching)
  }
}
