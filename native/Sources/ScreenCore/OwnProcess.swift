// The helper's own process and accessibility: when a call must not be made, and where a click of the user's lands as
// far as the helper's own windows go. Pure, so the rules run under test.
import CoreGraphics
import Foundation

/// An accessibility call on the caller's own process is not sent anywhere: it is answered inside the process, on the
/// thread that made it. Off the main thread that runs AppKit's accessibility code beside the main thread, which is
/// using the same views. A released helper crashed that way, at a click of the user's on one of its own windows.
/// So the helper asks accessibility about itself on the main thread only, and about a click not at all.
public enum OwnProcess {
  /// Whether an accessibility call on `pid` may be made on this thread.
  public static func mayAsk(_ pid: Int32, own: Int32, mainThread: Bool) -> Bool { pid != own || mainThread }

  /// The pid of an element for a call that must not reach the helper: one that names no process, so that every
  /// call on it fails at once, as for an app that is gone.
  public static let noProcess: Int32 = -1

  /// The pid to make an app's element with on this thread: `pid` itself, or `noProcess` for the helper's own off
  /// the main thread.
  public static func askable(_ pid: Int32, own: Int32, mainThread: Bool) -> Int32 {
    mayAsk(pid, own: own, mainThread: mainThread) ? pid : noProcess
  }

  /// A window on screen, as the window list has it. `appWindow`: another app's own window (Stacking.isAppWindow).
  /// `passes`: one of the helper's panels that lets clicks through.
  public struct Window: Equatable {
    public let pid: Int32, alpha: Double, frame: CGRect, appWindow: Bool, passes: Bool
    public init(pid: Int32, alpha: Double = 1, frame: CGRect, appWindow: Bool = false, passes: Bool = false) {
      self.pid = pid; self.alpha = alpha; self.frame = frame; self.appWindow = appWindow; self.passes = passes
    }
  }

  public enum Click: Equatable {
    /// No window of the helper's that takes clicks is at the point: a hit test there cannot land in the helper.
    case ask
    /// The app the click went to, known from the window list: the helper itself, or the app whose window is in
    /// front of the helper's at the point.
    case app(Int32)
  }

  /// Where a click at `p` went, as far as the window list can say without a hit test. `windows` are the windows on
  /// screen, front to back. The hit test is still the way to tell for every other click, because it goes through
  /// windows that let clicks through, which the list cannot see (a transparent window over the whole screen).
  ///
  /// A window of the helper's that is not known to let clicks through counts as taking them. That is the safe side:
  /// a wrong "the helper's" only makes a change of front app look as if it could be the user's
  /// (Leases.switchInput), a hit test that lands in the helper can crash it. And once such a window is at the
  /// point, the answer comes from the list even when another app's window is in front of it there: that window may
  /// let clicks through, and the hit test would land in the helper after all.
  public static func click(at p: CGPoint, windows: [Window], own: Int32) -> Click {
    var front: Int32?
    for w in windows where w.alpha > 0 && w.frame.contains(p) {
      if w.pid == own {
        if w.passes { continue }
        return .app(front ?? own)
      }
      if front == nil, w.appWindow { front = w.pid }
    }
    return .ask
  }
}

/// The window numbers of the helper's panels that let clicks through, kept where any thread can read them: the panels
/// are AppKit's and the main thread's, a click is placed off it.
public final class PassThroughWindows: @unchecked Sendable {
  private let lock = NSLock()
  private var numbers = Set<UInt32>()
  private var limit: Int
  /// `limit`: how many numbers are kept before the ones of windows that are gone are dropped.
  public init(limit: Int = 256) { self.limit = max(1, limit) }

  /// Notes a panel's window number. A panel is not taken out when it goes away (nothing tells this set), so past
  /// `limit` numbers the set asks `existing` for the helper's window numbers that are still there and keeps only
  /// those; it stays small however long the helper runs. A number that is not a window's (zero, negative) is not kept.
  public func add(_ number: Int, existing: () -> Set<UInt32>) {
    guard number > 0, let n = UInt32(exactly: number) else { return }
    lock.withLock {
      numbers.insert(n)
      guard numbers.count > limit else { return }
      numbers.formIntersection(existing().union([n]))
      // Still that many live panels: look again only when the set has doubled, not at every panel from now on.
      limit = max(limit, numbers.count * 2)
    }
  }

  public var all: Set<UInt32> { lock.withLock { numbers } }
}
