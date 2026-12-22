// Element refs. Each window keeps a table from short refs (e42) to the live elements the helper read, per window
// generation. Refs are never resolved by child-index paths, which pressed the wrong element in phase 0 when Xcode's
// tree reordered. A ref stays the same across reads while the element lives, and ref numbers are never reused within
// a window, so a stale ref fails as stale rather than pressing something else.
// A ref is also a claim about the past: each records when it was read and, when the reader says, the role and label
// the agent saw. A ref older than `maxAge` is refused, and the runner checks role and label live before acting.
import Foundation

/// What a ref named when it was read.
public struct RefEntry<E> {
  public let element: E
  public let role: String?
  public let label: String?
  public let observedAt: Date
}

public final class RefTable<E: Hashable> {
  private struct WindowRefs {
    var generation = 1
    var size: CGSize?
    var byRef: [String: RefEntry<E>] = [:]
    var byElement: [E: String] = [:]
    var next = 1

    mutating func ref(for element: E, role: String?, label: String?, at: Date) -> String {
      let ref: String
      if let existing = byElement[element] {
        ref = existing
      } else {
        ref = "e\(next)"
        next += 1
        byElement[element] = ref
      }
      // A read without identity keeps what an earlier read recorded, so the live check still has something to hold.
      let old = byRef[ref]
      byRef[ref] = RefEntry(element: element, role: role ?? old?.role, label: role == nil ? old?.label : label, observedAt: at)
      return ref
    }
  }
  private let lock = NSLock()
  private var windows: [UInt32: WindowRefs] = [:]
  public var now: () -> Date
  public var maxAge: TimeInterval

  public init(now: @escaping () -> Date = Date.init, maxAge: TimeInterval = 60) {
    self.now = now; self.maxAge = maxAge
  }

  public func generation(_ w: UInt32) -> Int { lock.withLock { windows[w]?.generation ?? 1 } }

  /// Records the window's current size. A size change starts a new generation and drops its refs.
  /// Returns (generation, whether it changed).
  @discardableResult
  public func observe(_ w: UInt32, size: CGSize) -> (generation: Int, changed: Bool) {
    lock.withLock {
      var t = windows[w] ?? WindowRefs()
      var changed = false
      if let old = t.size, abs(old.width - size.width) > 0.5 || abs(old.height - size.height) > 0.5 {
        t.generation += 1; t.byRef = [:]; t.byElement = [:]; changed = true
      }
      t.size = size
      windows[w] = t
      return (t.generation, changed)
    }
  }

  public func ref(for e: E, window w: UInt32) -> String { ref(for: e, window: w, role: nil, label: nil) }

  /// A ref that also records the role and label the agent read, for the live identity check.
  public func ref(for e: E, window w: UInt32, role: String?, label: String?) -> String {
    let at = now()
    return lock.withLock { windows[w, default: WindowRefs()].ref(for: e, role: role, label: label, at: at) }
  }

  public func ref(for e: E, window w: UInt32, info: NodeInfo?) -> String {
    ref(for: e, window: w, role: info?.role, label: info.map(AXTree.displayLabel))
  }

  public func resolve(_ ref: String, window w: UInt32, generation: Int? = nil) throws -> E {
    try entry(ref, window: w, generation: generation).element
  }

  /// The ref's element and what it was when read. Refuses a ref read more than `maxAge` ago.
  public func entry(_ ref: String, window w: UInt32, generation: Int? = nil) throws -> RefEntry<E> {
    let at = now()
    return try lock.withLock {
      guard let t = windows[w] else { throw ScreenError(.staleRef, "no accessibility read of window \(w) yet; call ax_tree") }
      if let g = generation, g != t.generation {
        throw ScreenError(.staleGeneration, "window \(w) is at generation \(t.generation), not \(g); look again")
      }
      guard let e = t.byRef[ref] else { throw ScreenError(.staleRef, "\(ref) is not in window \(w)'s current tree; read it again") }
      let age = at.timeIntervalSince(e.observedAt)
      if age > maxAge {
        throw ScreenError(.staleRef, "\(ref) was read \(Int(age)) s ago and refs last \(Int(maxAge)) s; read the window again")
      }
      return e
    }
  }

  /// Forget a dead element so its ref reports stale.
  public func drop(_ ref: String, window w: UInt32) {
    lock.withLock {
      guard var t = windows[w], let e = t.byRef.removeValue(forKey: ref) else { return }
      t.byElement[e.element] = nil
      windows[w] = t
    }
  }

  public var windowIDs: [UInt32] { lock.withLock { Array(windows.keys) } }

  public func forget(_ w: UInt32) { lock.withLock { _ = windows.removeValue(forKey: w) } }
}

/// Wraps a tree source and keeps the last info it read per element, so a render's ref callback can record the role
/// and label the agent is shown without a second accessibility read.
public final class RecordingSource<S: AXSource>: AXSource {
  public typealias Element = S.Element
  private let base: S
  private var seen: [S.Element: NodeInfo] = [:]
  public init(_ base: S) { self.base = base }
  public func info(_ e: S.Element) -> NodeInfo { let i = base.info(e); seen[e] = i; return i }
  public func children(_ e: S.Element) -> [S.Element] { base.children(e) }
  public var unanswered: Int { base.unanswered }
  public func childCount(_ e: S.Element) -> Int? { base.childCount(e) }
  public func children(_ e: S.Element, from index: Int, maxCount: Int) -> [S.Element]? { base.children(e, from: index, maxCount: maxCount) }
  public func visibleRowPage(_ e: S.Element) -> AXRowPage<S.Element>? { base.visibleRowPage(e) }
  public func visibleRows(_ e: S.Element) -> [S.Element]? { base.visibleRows(e) }
  public func canOpen(_ e: S.Element) -> Bool { base.canOpen(e) }
  public func countRows(_ e: S.Element) -> Int? { base.countRows(e) }
  public func countSelectedRows(_ e: S.Element) -> Int? { base.countSelectedRows(e) }
  public func url(_ e: S.Element) -> String? { base.url(e) }
  public func isLoading(_ e: S.Element) -> Bool? { base.isLoading(e) }
  public func last(_ e: S.Element) -> NodeInfo? { seen[e] }
}
