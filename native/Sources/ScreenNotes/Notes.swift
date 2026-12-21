// The notes that are up, kept in place while they are. The app holds one of these and tells it of requests, stops,
// clicks and scrolls. It asks the app for the desktop and for nothing else.
import AppKit
import ScreenCore

public struct NotesHost {
  /// The desktop now, with the windows named listed whatever kind they are. Never called under a lock.
  public var desk: (Set<UInt32>) -> NoteDesk
  /// Whether a window that is not on screen still exists.
  public var exists: (UInt32) -> Bool
  public var visible: () -> Bool
  public var inRecordings: () -> Bool
  /// A click-through panel was made: its window number.
  public var madePanel: (Int) -> Void
  public init(desk: @escaping (Set<UInt32>) -> NoteDesk, exists: @escaping (UInt32) -> Bool, visible: @escaping () -> Bool,
              inRecordings: @escaping () -> Bool, madePanel: @escaping (Int) -> Void) {
    self.desk = desk; self.exists = exists; self.visible = visible; self.inRecordings = inRecordings; self.madePanel = madePanel
  }
}

public final class Notes: @unchecked Sendable {
  private let host: NotesHost
  private let lock = NSLock()
  private var board = NoteBoard()
  private var timer: DispatchSourceTimer?
  private var hurry: TimeInterval = 0, looking = false
  private let queue = DispatchQueue(label: "clara-screen.notes", qos: .userInitiated)
  private lazy var panels = NotePanels(made: host.madePanel)
  private var ticks = 0
  private static let every: TimeInterval = 0.1
  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

  public init(host: NotesHost) { self.host = host }

  /// Puts notes up and says how each new mark stands, in the order given. nil: the person has notes turned off.
  public func show(agent: Agent, say: String?, marks: [NoteMark]?, window: UInt32?, seconds: TimeInterval?) -> [NoteShowing]? {
    guard host.visible() else { clear(agent: agent.id); return nil }
    let ids = lock.withLock { () -> [Int] in
      let ids = board.put(agent: agent, say: say, marks: marks, window: window, seconds: seconds, now: now)
      if !board.isEmpty { start() }
      return ids
    }
    // Only its own marks: another agent's can be on an app that hangs.
    let showing = refresh(asking: Set(ids))
    return ids.map { showing[$0] ?? .gone }
  }

  public func clear(agent: String? = nil) { change { $0.clear(agent: agent) } }
  /// Safe on the event tap's thread: the drawing is brought up to date elsewhere.
  public func clicked(at p: CGPoint) { change { $0.clicked(at: p) } }
  public func scrolled(window: UInt32) { change { $0.scrolled(window: window) }; follow() }
  /// The person scrolled at a point: over which window is looked up only when marks are up.
  public func scrolled(at p: CGPoint) {
    // One look at a time: a scroll is many events.
    guard lock.withLock({ () -> Bool in
      guard !looking, !board.windows.isEmpty else { return false }
      looking = true
      return true
    }) else { return }
    queue.async { [self] in
      lock.withLock { looking = false }
      guard let top = host.desk([]).windows.first(where: { $0.frame.contains(p) }) else { return }
      scrolled(window: top.id)
    }
  }
  /// The person turned notes off or on, or into recordings.
  public func preferencesChanged() {
    if !host.visible() { clear() }
    guard lock.withLock({ !board.isEmpty }) else { return }
    queue.async { [self] in _ = refresh(asking: []) }
  }

  /// Elements are asked at every tick for a second, so that marks keep up with a scroll.
  private func follow() { lock.withLock { hurry = now + 1 } }

  private func change(_ f: (inout NoteBoard) -> Void) {
    let changed = lock.withLock { () -> Bool in let before = board.revision; f(&board); return board.revision != before }
    // Not on `queue`, which can be waiting for an app that hangs: a stop takes the notes down at once.
    if changed { DispatchQueue.global(qos: .userInteractive).async { [self] in _ = refresh(asking: []) } }
  }

  /// Under the lock.
  private func start() {
    guard timer == nil else { return }
    let t = DispatchSource.makeTimerSource(queue: queue)
    t.schedule(deadline: .now() + Self.every, repeating: Self.every, leeway: .milliseconds(20))
    t.setEventHandler { [weak self] in self?.tick() }
    timer = t
    t.resume()
  }

  private func tick() {
    ticks += 1
    // Everything that takes a note down comes before the refresh, which draws the board without it.
    if ticks % 20 == 0 {
      for w in lock.withLock({ board.windows }) where !host.exists(w) { lock.withLock { board.closed(window: w) } }
    }
    let ask = lock.withLock { () -> Bool in
      board.expire(now: now)
      return now < hurry || ticks % 3 == 0
    }
    _ = refresh(asking: ask ? nil : [])
    lock.withLock { if board.isEmpty { timer?.cancel(); timer = nil } }
  }

  /// `asking`: the marks whose elements are asked where they are, nil for all of them.
  private func refresh(asking: Set<Int>?) -> [Int: NoteShowing] {
    var spots: [Int: NoteSpot?] = [:]
    for e in lock.withLock({ board.elements }) where asking?.contains(e.id) ?? true {
      // An app that gives no answer in time leaves its mark where it was.
      do { spots[e.id] = .some(try e.ask()) } catch { continue }
    }
    let desk = host.desk(lock.withLock { board.windows })
    let (drawing, showing, revision) = lock.withLock { () -> (NoteDrawing, [Int: NoteShowing], Int) in
      board.found(spots, desk: desk)
      let made = board.draw(desk)
      return (made.drawing, made.showing, board.revision)
    }
    DispatchQueue.main.async { [self] in
      // Made before something was taken down: the change that took it down brings a drawing of its own.
      guard lock.withLock({ board.revision == revision }) else { return }
      panels.show(drawing, displays: desk.displays, room: desk.room, inRecordings: host.inRecordings())
    }
    return showing
  }
}
