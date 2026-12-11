// The menu bar's status items, read from the processes that own them and listed against the menu bar's window.
import AppKit
import ApplicationServices
import ScreenCore

enum StatusItems {
  /// The system's own hosts, asked first: MenuBarAgent holds Control Center, Wi-Fi, Sound and the clock on macOS 26
  /// and later; Control Center and SystemUIServer held them before.
  static let systemHosts = ["com.apple.MenuBarAgent", "com.apple.controlcenter", "com.apple.systemuiserver", "com.apple.TextInputMenuAgent", "com.apple.Spotlight"]
  /// A read never waits longer than this: hosts still unanswered are left out and the reply says so.
  static let budget: TimeInterval = 0.7
  /// One host's answer may take this long; a hung app costs no more.
  static let hostTimeout: Float = 0.25

  private static let lock = NSLock()
  private static var known: (pids: Set<pid_t>, at: Date)?

  struct Read {
    var items: [(element: AXUIElement, frame: CGRect)] = []
    /// Hosts that had not answered when the budget ran out; their items are missing from this read.
    var skipped = 0
    var ms = 0
  }

  /// A scan's results as they come in. The caller takes what is there at the deadline; hosts that answer later
  /// still count toward which processes have items.
  private final class Scan: @unchecked Sendable {
    let lock = NSLock()
    var items: [(element: AXUIElement, frame: CGRect)] = []
    var withItems = Set<pid_t>()
    var answered = 0
  }

  /// Every status item on the menu bar, left to right. Hosts are asked in parallel, each with a short messaging
  /// timeout, and the read returns at `budget` with what has answered: a slow or hung app never holds it. Which
  /// processes have status items is remembered for 30 s (by the scan itself, even when it finishes after the
  /// reply), so the next read asks only those and the system's own. Hidden apps' items are never read.
  static func read() -> Read {
    let t0 = Date()
    let apps: [(pid: pid_t, bundle: String)] = onMain {
      NSWorkspace.shared.runningApplications.filter { $0.activationPolicy != .prohibited && !$0.isTerminated }
        .map { ($0.processIdentifier, $0.bundleIdentifier ?? "") }
    }.filter { $0.pid != selfPid && !hiddenApps.contains($0.bundle) }
    let listed = Date()
    let cached = lock.withLock { known.flatMap { Date().timeIntervalSince($0.at) < 30 ? $0.pids : nil } }
    // The system's hosts lead, so they are asked first whatever else is running.
    let hosts = apps.filter { systemHosts.contains($0.bundle) }
      + apps.filter { !systemHosts.contains($0.bundle) && (cached?.contains($0.pid) ?? true) }
    let scan = Scan(), done = DispatchSemaphore(value: 0)
    let pids = hosts.map(\.pid), whole = cached == nil
    DispatchQueue.global(qos: .userInitiated).async {
      DispatchQueue.concurrentPerform(iterations: pids.count) { i in
        let found = items(pid: pids[i])
        scan.lock.withLock {
          scan.answered += 1
          if !found.isEmpty { scan.items += found; scan.withItems.insert(pids[i]) }
        }
      }
      // Only a whole scan says which processes have items.
      if whole { lock.withLock { known = (scan.lock.withLock { scan.withItems }, Date()) } }
      done.signal()
    }
    _ = done.wait(timeout: .now() + budget)
    var out = Read()
    scan.lock.withLock { out.items = scan.items; out.skipped = pids.count - scan.answered }
    out.items.sort { $0.frame.minX < $1.frame.minX }
    out.ms = Int(Date().timeIntervalSince(t0) * 1000)
    log("status items: \(out.items.count) from \(pids.count) hosts in \(out.ms) ms (listing apps \(Int(listed.timeIntervalSince(t0) * 1000)) ms), \(out.skipped) unanswered")
    return out
  }

  /// One process's status items with their frames: the children of its AXExtrasMenuBar, looking through the hosting
  /// group SwiftUI wraps each of the system's in.
  static func items(pid: pid_t) -> [(element: AXUIElement, frame: CGRect)] {
    let a = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(a, hostTimeout)
    guard let bar = AX.element(AX.attr(a, "AXExtrasMenuBar")) else { return [] }
    var out: [(AXUIElement, CGRect)] = []
    for c in AX.children(bar).prefix(64) {
      var el = c
      if (AX.attr(c, kAXRoleAttribute) as? String) != kAXMenuBarItemRole,
         let inner = AX.children(c).prefix(4).first(where: { (AX.attr($0, kAXRoleAttribute) as? String) == kAXMenuBarItemRole }) { el = inner }
      // Later reads of the item (its label, a press) get the usual timeout, not the scan's short one.
      AXUIElementSetMessagingTimeout(el, 2)
      guard let f = AX.frame(el), f.width > 0, f.height > 0 else { continue }
      out.append((el, f))
    }
    return out
  }
}

/// The menu bar window's tree: one made-up root holding every process's status items. Each item is read once, all of
/// them in parallel (one slow app would otherwise hold up every item after it), and listed without its children: an
/// item's open menu lies below the bar, and is read through the item's ref. `shift` moves frames onto this display's
/// bar when accessibility reports the items on another display's (StatusBar.shift).
struct StatusBarAX: AXSource {
  let root: El
  let items: [El]
  let frame: CGRect
  let infos: [El: NodeInfo]

  init(items: [AXUIElement], frame: CGRect, shift: CGVector) {
    root = El(e: AXUIElementCreateSystemWide())
    self.frame = frame
    var read = [NodeInfo?](repeating: nil, count: items.count)
    read.withUnsafeMutableBufferPointer { buf in
      let out = UncheckedBuffer(buf)
      DispatchQueue.concurrentPerform(iterations: items.count) { i in out.set(i, AX.info(items[i])) }
    }
    var kept: [El] = [], infos: [El: NodeInfo] = [:]
    for (i, e) in items.enumerated() {
      guard var info = read[i] else { continue }   // gone between the scan and the read
      if shift != .zero, let f = info.frame { info.frame = f.offsetBy(dx: shift.dx, dy: shift.dy) }
      let el = El(e: e)
      if infos.updateValue(info, forKey: el) == nil { kept.append(el) }
    }
    self.items = kept; self.infos = infos
  }

  /// Each index is written by one iteration only.
  private struct UncheckedBuffer: @unchecked Sendable {
    let buf: UnsafeMutableBufferPointer<NodeInfo?>
    init(_ b: UnsafeMutableBufferPointer<NodeInfo?>) { buf = b }
    func set(_ i: Int, _ v: NodeInfo?) { buf[i] = v }
  }

  func info(_ e: El) -> NodeInfo {
    if e == root { return NodeInfo(role: kAXMenuBarRole, label: "Status items", frame: frame) }
    return infos[e] ?? NodeInfo(role: "AXUnknown")
  }
  func children(_ e: El) -> [El] { e == root ? items : [] }
}
