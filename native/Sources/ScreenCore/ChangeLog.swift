// A short log of what changed in each window under a lease: fed by accessibility notifications and by the lease
// tick, read with a cursor. Pure: the ring, merging, sequence numbers and gaps, what an entry may carry, who is told
// that a window changed, and when an app is observed. The live observers are the helper's (AXWatch.swift).
//
// A window's log begins with the first answered call that asks for its changes (ChangeWatch.answer), and its app is
// observed from then. Until somebody asks, nothing is observed and nothing is logged.
//
// The log only wakes a reader early. It is never the proof that nothing changed: an app may post no notification
// for a change, so a reply names what feeds the log and never says that a window is unchanged.
import Foundation

/// What saw a change: an accessibility notification, the lease tick, or a repainted frame (reserved).
public enum ChangeSource: String, Sendable { case notify, poll, pixels }

/// What changed, as an entry says it.
public enum ChangeKind: String, Sendable, CaseIterable {
  case focus, focusedWindow = "focused_window", windowCreated = "window_created", sheetCreated = "sheet_created"
  case value, created, destroyed, layout, title, selection
  case selectedChildren = "selected_children", selectedRows = "selected_rows"
  case menuOpened = "menu_opened", menuClosed = "menu_closed"
  case moved, resized, minimized, restored, closed

  /// The notifications asked of an app's element, which hears them for every element of the app.
  public static let appNotifications: [String] = [
    "AXFocusedUIElementChanged", "AXFocusedWindowChanged", "AXWindowCreated", "AXSheetCreated", "AXValueChanged",
    "AXCreated", "AXUIElementDestroyed", "AXLayoutChanged", "AXTitleChanged", "AXSelectedTextChanged",
    "AXSelectedChildrenChanged", "AXSelectedRowsChanged", "AXMenuOpened", "AXMenuClosed",
  ]
  /// The notifications asked of a leased window's own element.
  public static let windowNotifications: [String] = [
    "AXWindowMoved", "AXWindowResized", "AXWindowMiniaturized", "AXWindowDeminiaturized", "AXUIElementDestroyed",
  ]

  /// The kind a notification is logged as. `onWindow`: it was asked of a leased window's element, where an element
  /// that is destroyed is the window itself.
  public static func of(notification: String, onWindow: Bool) -> ChangeKind? {
    switch notification {
    case "AXFocusedUIElementChanged": return .focus
    case "AXFocusedWindowChanged": return .focusedWindow
    case "AXWindowCreated": return .windowCreated
    case "AXSheetCreated": return .sheetCreated
    case "AXValueChanged": return .value
    case "AXCreated": return .created
    case "AXUIElementDestroyed": return onWindow ? .closed : .destroyed
    case "AXLayoutChanged": return .layout
    case "AXTitleChanged": return .title
    case "AXSelectedTextChanged": return .selection
    case "AXSelectedChildrenChanged": return .selectedChildren
    case "AXSelectedRowsChanged": return .selectedRows
    case "AXMenuOpened": return .menuOpened
    case "AXMenuClosed": return .menuClosed
    case "AXWindowMoved": return .moved
    case "AXWindowResized": return .resized
    case "AXWindowMiniaturized": return .minimized
    case "AXWindowDeminiaturized": return .restored
    default: return nil
    }
  }

  /// Kinds that are about the app and not about one element inside a window: a menu, a window that opened, which
  /// window has the keyboard. They go to the log of every leased window of the app.
  public var appWide: Bool {
    switch self {
    case .focusedWindow, .windowCreated, .sheetCreated, .menuOpened, .menuClosed: return true
    default: return false
    }
  }
}

/// What an entry may say of the element a notification named: its role and its label, never its value, never its
/// selected text, and nothing at all of a password field.
public enum ChangeDetail: Equatable, Sendable {
  /// A password field: the notification is dropped whole. Its count would be the length of what was typed.
  case secure
  case element(role: String, label: String)

  /// The attributes the log asks an element for, in one call. AXValue and AXSelectedText are not among them and are
  /// never asked, so a static text, which a tree read names by its value, has no label here unless it has a title.
  public static let readAttributes = ["AXRole", "AXSubrole", "AXTitle", "AXDescription"]
  /// How long that one call may take.
  public static let readTimeout: TimeInterval = 0.05
  /// A role is the app's own text: one line of it, this long at most.
  public static let roleWidth = 40

  /// The count an entry may carry for `count` notifications of a kind on one element. An element that was not read
  /// may be a password field, where the number of value and selection changes is the length of what was typed: it
  /// is counted once.
  public static func count(_ count: Int, kind: ChangeKind, detail: ChangeDetail?) -> Int {
    detail == nil && (kind == .value || kind == .selection) ? 1 : count
  }

  /// nil when the element gave no role (it is gone, or the app did not answer in time): the entry then carries
  /// neither role nor label. The label is the one a tree read shows without a value to draw on (the title, else the
  /// description, a radio button's description first, an untitled window button's subrole word), on one line, cut
  /// to the width of a tree line's label.
  public static func of(role: String?, subrole: String?, title: String?, description: String?) -> ChangeDetail? {
    guard let role, !role.isEmpty else { return nil }
    let subrole = subrole ?? ""
    if NodeInfo.isSecure(role: role, subrole: subrole) { return .secure }
    let named = AXTree.labelAndValue(role: role, subrole: subrole, labels: [title, description], value: nil, childText: { nil }, titleElement: { nil })
    let label = AXTree.displayLabel(NodeInfo(role: role, subrole: subrole, label: named.label))
    return .element(role: AXTree.clean(role, roleWidth), label: AXTree.clean(label, AXTree.labelWidth))
  }
}

/// What a source hands the log. `element` tells one element from another for merging and is never sent.
public struct ChangeNote: Equatable, Sendable {
  public var kind: ChangeKind
  public var source: ChangeSource
  public var count: Int
  /// When the first and the newest notification in it came, on the log's monotonic clock. nil: now.
  public var first: TimeInterval?
  public var last: TimeInterval?
  public var element: Int?
  public var detail: ChangeDetail?
  /// The element is in no window (a menu), or was not looked at: the note is for every leased window of its app.
  public var appWide: Bool
  public init(kind: ChangeKind, source: ChangeSource = .notify, count: Int = 1, first: TimeInterval? = nil, last: TimeInterval? = nil,
              element: Int? = nil, detail: ChangeDetail? = nil, appWide: Bool = false) {
    self.kind = kind; self.source = source; self.count = max(1, count); self.first = first; self.last = last
    self.element = element; self.detail = detail; self.appWide = appWide
  }
}

public struct ChangeEntry: Equatable, Sendable {
  public let seq: Int
  public let kind: ChangeKind
  public let source: ChangeSource
  public internal(set) var count: Int
  /// The newest notification in the entry, in seconds on the monotonic clock, and how long before it the first came.
  public internal(set) var mono: TimeInterval
  public internal(set) var span: TimeInterval
  public internal(set) var wall: Date
  public let role: String?
  public let label: String?
  public let appWide: Bool
  let element: Int?

  /// The fields a reply carries, and no others: there is no field for a value.
  public static let fields: Set<String> = ["seq", "kind", "count", "source", "mono_ms", "at_ms", "span_ms", "role", "label", "scope"]

  public var json: JSON {
    var j: JSON = ["seq": seq, "kind": kind.rawValue, "count": count, "source": source.rawValue,
                   "mono_ms": Int((mono * 1000).rounded()), "at_ms": Int((wall.timeIntervalSince1970 * 1000).rounded())]
    if count > 1 { j["span_ms"] = Int((span * 1000).rounded()) }
    if let role { j["role"] = role }
    if let label, !label.isEmpty { j["label"] = label }
    if appWide { j["scope"] = "app" }
    return j
  }
}

public final class ChangeLog: @unchecked Sendable {
  /// Entries kept for one window. Older ones go, and a cursor that needed them gets `gap`.
  public static let ringSize = 256
  /// Windows that have a log at one time.
  public static let maxWindows = 64
  /// A repeat on one element this soon after the one before joins its entry, while nobody has read that entry.
  public static let mergeWindow: TimeInterval = 0.05
  /// The longest a `changes` call holds, whatever `timeout_ms` asks. Under the 30 s a client gives a request.
  public static let maxHold: TimeInterval = 10
  /// Calls that hold at one time. Each holds a request worker, and the helper has 16.
  public static let maxHeld = 8
  /// Entries in one reply. More are said with `more`, and the next call gets them.
  public static let replyLimit = 64
  /// A tick's entry is not written when a notification said the same of the window this recently.
  public static let pollCovers: TimeInterval = 1
  /// Connections told of one window's changes.
  public static let maxListeners = 32
  /// How long a call waits for an app that is still being subscribed to, so that the cursor it is given is from
  /// when the app is heard.
  public static let settle: TimeInterval = 0.25

  /// Whether an app's notifications feed a window's log.
  public enum Notify: Equatable, Sendable {
    case on
    /// Observed, and the app is a Chromium or Electron app whose web accessibility is off: its page posts nothing.
    case webOff
    /// Not observed, with why: `pending`, `observer_cap`, `refused`, `own_process`, `no_grant`.
    case off(String)
    public var word: String { switch self { case .on: return "on"; case .webOff: return "web_off"; case .off: return "off" } }
    public var feeds: Bool { self == .on || self == .webOff }
    /// How much of the app is heard: nothing, all but its page, everything it posts.
    var rank: Int { switch self { case .off: return 0; case .webOff: return 1; case .on: return 2 } }
  }

  /// The low bits of every sequence number: random bits drawn when the helper starts, the same in every number of
  /// that run. A number from another run ends in other bits, so it is never a number of this run, whatever the
  /// clock did between the two.
  public static let runBits = 20
  /// The first sequence number of a helper that started at `startedAt` and drew `run`: the start in seconds above
  /// the run's bits. Each entry adds one above those bits.
  public static func firstSeq(startedAt: Date, run: Int) -> Int {
    (Int(startedAt.timeIntervalSince1970) << runBits) | (run & ((1 << runBits) - 1))
  }

  /// No lease holds the window, so nothing logs it. The same call will not work as asked.
  public static func notWatched(_ window: UInt32) -> ScreenError {
    ScreenError(.notLeased, "window \(window) is under no lease, so nothing logs its changes. Take a lease on it and ask again, or read the window",
                retryable: false, extra: ["reason": "not_watched", "window": Int(window)])
  }
  public static let busy = ScreenError(.failed, "\(maxHeld) change waits are held already. Ask with timeout_ms 0, or again shortly",
                                       retryable: true, extra: ["reason": "changes_busy"])
  /// `maxWindows` have a log, so this window has none, leased or not.
  public static let full = ScreenError(.failed, "\(maxWindows) windows have a change log already, so this one has none. Read the window, or ask again once a lease on another has ended",
                                       retryable: true, extra: ["reason": "changes_full"])

  public struct Reply {
    public let window: UInt32
    /// The cursor to send next.
    public let seq: Int
    public let entries: [ChangeEntry]
    public let gap: Bool
    public let more: Bool
    public let notify: Notify
    public let heard: Int
    public let waited: TimeInterval
    public let mono: TimeInterval

    public var sources: [String] { (notify.feeds ? [ChangeSource.notify.rawValue] : []) + [ChangeSource.poll.rawValue] }
    public var json: JSON {
      var j: JSON = ["window": Int(window), "seq": seq, "entries": entries.map(\.json), "sources": sources, "notify": notify.word,
                     "heard": heard, "waited_ms": Int((waited * 1000).rounded()), "mono_ms": Int((mono * 1000).rounded())]
      if gap { j["gap"] = true }
      if more { j["more"] = true }
      if case .off(let why) = notify { j["notify_why"] = why }
      return j
    }
  }

  private final class Log {
    let window: UInt32, pid: Int32
    let began: TimeInterval
    var ring: [ChangeEntry] = []
    /// The number this log began at, then the newest entry the ring let go. A cursor that is this number has missed
    /// nothing: everything after it is in the ring.
    var lost: Int
    /// The newest entry a reader was given. One at or below it is never changed again.
    var sealed: Int
    var heard = 0
    var notify: Notify
    /// The connections to tell, and whether each is armed: it was answered and has not been told since.
    var listeners: [String: Bool] = [:]
    var ended: ScreenError?
    /// A cursor was handed out since the log began, or began again.
    var answered = false
    init(window: UInt32, pid: Int32, floor: Int, notify: Notify, began: TimeInterval) {
      self.began = began
      self.window = window; self.pid = pid; lost = floor; sealed = floor; self.notify = notify
    }
    var newest: Int { ring.last?.seq ?? lost }
    /// Whether `cursor` is a number this log gave out and has everything after: its newest lost number, or an entry
    /// it still has. Any other number has missed something or is not this log's at all: one from before the lease,
    /// from another run of the helper, or above the newest entry.
    func follows(_ cursor: Int) -> Bool { cursor == lost || ring.contains { $0.seq == cursor } }
  }

  private let state = NSCondition()
  private var logs: [UInt32: Log] = [:]
  private var issued: Int
  private let stride: Int
  private var held = 0
  private let ringSize: Int
  private let settle: TimeInterval
  private let monotonic: () -> TimeInterval
  private let wall: () -> Date

  /// Called with the connections to tell that a window changed, after the entry is in the log and outside its lock.
  public var onDirty: (_ clients: [String], _ window: UInt32, _ seq: Int) -> Void = { _, _, _ in }

  /// `firstSeq` is the number before the first one handed out, and `stride` what each log and each entry adds: one
  /// above the run's bits (`firstSeq(startedAt:run:)`), so every number of the run ends in them.
  public init(firstSeq: Int, stride: Int = 1 << ChangeLog.runBits, ringSize: Int = ChangeLog.ringSize, settle: TimeInterval = ChangeLog.settle,
              monotonic: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
              wall: @escaping () -> Date = { Date() }) {
    issued = max(0, firstSeq); self.stride = max(1, stride); self.ringSize = max(1, ringSize); self.settle = max(0, settle)
    self.monotonic = monotonic; self.wall = wall
  }

  // MARK: which windows have a log

  /// Starts a log for a window under a lease. False when it has one already, or `maxWindows` do.
  /// `notify` nil: as the logs of the app's other windows stand, else not yet known.
  /// Not public, like `end` and `endAll`: a log begins through `ChangeWatch.answer` and in no other way.
  @discardableResult
  func begin(window: UInt32, pid: Int32, notify: Notify? = nil) -> Bool {
    state.withLock {
      guard logs[window] == nil, logs.count < Self.maxWindows else { return false }
      let known = notify ?? logs.values.first { $0.pid == pid }?.notify ?? .off("pending")
      // The log begins at a number of its own, handed to nobody before: a cursor from an earlier lease on the
      // window, when nothing was logged for it in between, is not that number.
      issued += stride
      logs[window] = Log(window: window, pid: pid, floor: issued, notify: known, began: monotonic())
      return true
    }
  }

  /// The lease on a window is gone, or nobody asks about it any more: its log goes, and nothing is logged for it
  /// from here on. A call that is held on it answers with what it has not read, else with `why`.
  func end(window: UInt32, _ why: ScreenError? = nil) {
    state.withLock {
      guard let log = logs.removeValue(forKey: window) else { return }
      log.ended = why ?? Self.notWatched(window)
      state.broadcast()
    }
  }

  /// Stop, or the screen locked: every log goes.
  func endAll(_ why: ScreenError) {
    state.withLock {
      for log in logs.values { log.ended = why }
      logs = [:]
      state.broadcast()
    }
  }

  public var windows: [UInt32] { state.withLock { Array(logs.keys) } }
  public func windows(ofPid pid: Int32) -> [UInt32] { state.withLock { logs.values.filter { $0.pid == pid }.map(\.window) } }
  public func pid(ofWindow window: UInt32) -> Int32? { state.withLock { logs[window]?.pid } }

  /// How an app's notifications feed the logs of its windows, as the observer found it.
  ///
  /// When more of the app is heard than when a log last handed out a cursor (its subscription finished after the
  /// answer, its page began to post), what the app did in between was not heard. The log then begins again at a
  /// number of its own: a cursor from before is a gap, a call held on one answers, and the connections that wait
  /// to be told are told, so that none waits on a change that was missed.
  public func setNotify(pid: Int32, _ notify: Notify) {
    var tell: [(clients: [String], window: UInt32, seq: Int)] = []
    state.lock()
    for log in logs.values where log.pid == pid && log.notify != notify {
      if notify.rank > log.notify.rank, log.answered {
        issued += stride
        log.ring = []; log.lost = issued; log.sealed = issued; log.answered = false
        let armed = log.listeners.filter { $0.value }.map { $0.key }
        for client in armed { log.listeners[client] = false }
        if !armed.isEmpty { tell.append((armed, log.window, issued)) }
      }
      log.notify = notify
    }
    state.broadcast()
    state.unlock()
    for t in tell { onDirty(t.clients, t.window, t.seq) }
  }

  /// A connection ended: it is told nothing more. Returns the windows it was the last to ask about.
  @discardableResult
  public func forget(client: String) -> [UInt32] {
    state.withLock {
      logs.values.filter { $0.listeners.removeValue(forKey: client) != nil && $0.listeners.isEmpty }.map(\.window)
    }
  }

  /// A connection that may not see the window (its request was refused) is not told of it.
  @discardableResult
  public func forget(client: String, window: UInt32) -> Bool {
    state.withLock {
      guard let log = logs[window] else { return false }
      return log.listeners.removeValue(forKey: client) != nil && log.listeners.isEmpty
    }
  }

  /// A connection asks about a window: it counts as asking from here on, and is not armed until it is answered.
  /// Nothing happens for a window that has no log.
  func ask(client: String, window: UInt32) {
    state.withLock {
      guard let log = logs[window], log.listeners[client] == nil, log.listeners.count < Self.maxListeners else { return }
      log.listeners[client] = false
    }
  }

  // MARK: writing

  /// Where a note goes. `placed` is the window its element is in, when that could be told; `leased` are the app's
  /// windows that have a log. A change in a window nobody leased is in no log.
  public static func route(kind: ChangeKind, placed: UInt32?, leased: [UInt32]) -> (windows: [UInt32], appWide: Bool) {
    if kind.appWide { return (leased, true) }
    guard let placed else { return (leased, true) }
    return (leased.contains(placed) ? [placed] : [], false)
  }

  /// Adds a note to a window's log. Nothing is added for a window that has no log, and nothing of a password field.
  public func append(_ note: ChangeNote, window: UInt32) {
    if note.detail == .secure { return }
    var tell: [String] = []
    var seq = 0
    state.lock()
    guard let log = logs[window] else { state.unlock(); return }
    let now = monotonic()
    var first = note.first ?? now
    let last = max(first, note.last ?? now)
    var count = note.count
    // A delayed observer drain may span two leases. What ended before this log began is not this log's. What
    // began before it and ended in it cannot be split, so it is one change at its last time: how often the
    // element changed before the log is not told, and a change that a cursor of this log waits for is not lost.
    if first < log.began {
      guard last >= log.began else { state.unlock(); return }
      first = last; count = 1
    }
    if note.source == .notify { log.heard += count }
    // The tick sees a move or a resize that the app has said already.
    if note.source == .poll, log.ring.contains(where: { $0.source == .notify && $0.kind == note.kind && now - $0.mono <= Self.pollCovers }) {
      state.unlock(); return
    }
    var role: String?, label: String?
    if case .element(let r, let l)? = note.detail { role = r; label = l }
    // A repeat joins the entry of the same element and kind while nobody has been given that entry.
    let joins = log.ring.lastIndex { e in
      e.seq > log.sealed && e.kind == note.kind && e.source == note.source && e.element == note.element && e.appWide == note.appWide
        && first - e.mono <= Self.mergeWindow
    }
    if let i = joins {
      let began = log.ring[i].mono - log.ring[i].span
      log.ring[i].count += count
      log.ring[i].mono = max(log.ring[i].mono, last)
      log.ring[i].span = max(0, log.ring[i].mono - began)
      log.ring[i].wall = wall()
      state.unlock(); return
    }
    issued += stride
    seq = issued
    log.ring.append(ChangeEntry(seq: seq, kind: note.kind, source: note.source, count: count, mono: last, span: max(0, last - first),
                                wall: wall(), role: role, label: label, appWide: note.appWide, element: note.element))
    if log.ring.count > ringSize { log.lost = log.ring.removeFirst().seq }
    for (client, armed) in log.listeners where armed { tell.append(client); log.listeners[client] = false }
    state.broadcast()
    state.unlock()
    if !tell.isEmpty { onDirty(tell, window, seq) }
  }

  // MARK: reading

  /// What is newer than `after` in a window's log, at once. `after` nil: from now. `client` is the connection that
  /// asks: once answered it is told the next time the window changes.
  public func read(window: UInt32, after: Int?, client: String? = nil) throws -> Reply {
    try wait(window: window, after: after, timeout: 0, client: client)
  }

  /// As `read`, holding for up to `timeout` (and `maxHold`) while nothing is newer than `after`.
  public func wait(window: UInt32, after: Int?, timeout: TimeInterval, client: String? = nil) throws -> Reply {
    state.lock()
    defer { state.unlock() }
    guard let log = logs[window] else { throw logs.count >= Self.maxWindows ? Self.full : Self.notWatched(window) }
    // The connection counts as asking from here on, also while its call is held: a window's log is kept for as
    // long as a connection asks about it.
    if let client, log.listeners[client] == nil, log.listeners.count < Self.maxListeners { log.listeners[client] = false }
    let began = ProcessInfo.processInfo.systemUptime
    // An app that is still being subscribed to has not been heard yet. A call waits that out, briefly, so that the
    // cursor it is given is from when the app is heard, and not from before.
    while log.notify == .off("pending"), log.ended == nil {
      let left = began + settle - ProcessInfo.processInfo.systemUptime
      if left <= 0 { break }
      _ = state.wait(until: Date().addingTimeInterval(left))
    }
    let cursor = after ?? log.newest
    func pending() -> Bool { log.ring.last.map { $0.seq > cursor } ?? false }
    let hold = min(Self.maxHold, max(0, timeout))
    if hold > 0, log.follows(cursor), !pending(), log.ended == nil {
      guard held < Self.maxHeld else { throw Self.busy }
      held += 1
      defer { held -= 1 }
      let deadline = began + hold
      while log.follows(cursor), !pending(), log.ended == nil {
        let left = deadline - ProcessInfo.processInfo.systemUptime
        if left <= 0 { break }
        // In short waits: the deadline is on the monotonic clock, whatever the wall clock does meanwhile.
        _ = state.wait(until: Date().addingTimeInterval(min(left, 1)))
      }
    }
    // A cursor that is not a number of this log has missed something the log cannot name: nothing is listed for it.
    let gap = !log.follows(cursor)
    if let ended = log.ended, gap || !pending() { throw ended }
    let newer = gap ? [] : log.ring.filter { $0.seq > cursor }
    let entries = Array(newer.prefix(Self.replyLimit))
    let more = newer.count > entries.count
    let seq = more ? entries[entries.count - 1].seq : log.newest
    // Every entry up to the cursor this reply hands out counts as read, listed or not: a repeat that joined one of
    // them would never be shown to the caller that holds the cursor.
    log.sealed = max(log.sealed, seq)
    if let client, log.ended == nil, !more, log.listeners[client] != nil { log.listeners[client] = true }
    log.answered = true
    return Reply(window: window, seq: seq, entries: entries, gap: gap, more: more, notify: log.notify, heard: log.heard,
                 waited: ProcessInfo.processInfo.systemUptime - began, mono: monotonic())
  }
}

/// What the observer thread keeps between two drains: a count for each element and kind, in a table of fixed size.
/// A notification costs one lookup here and no accessibility call, however many an app posts.
public struct ChangeIntake<Element: Hashable> {
  public struct Key: Hashable {
    public let pid: Int32
    /// The leased window the notification was asked of, for the ones asked of a window.
    public let window: UInt32?
    public let kind: ChangeKind
    /// nil for a window's own notifications, and for what came once the table was full.
    public let element: Element?
  }
  public struct Bucket {
    public let key: Key
    public var count: Int
    public var first: TimeInterval
    public var last: TimeInterval
  }

  /// Elements told apart between two drains. Past it, an app's notifications are counted by kind alone.
  public static var slots: Int { 64 }

  private var table: [Key: Bucket] = [:]
  private var order: [Key] = []
  private var elements = 0
  public init() {}

  public var isEmpty: Bool { table.isEmpty }
  public var count: Int { table.count }

  /// Counts a notification. True when the table was empty: the caller then asks for a drain.
  @discardableResult
  public mutating func note(pid: Int32, window: UInt32?, kind: ChangeKind, element: Element?, at: TimeInterval) -> Bool {
    let was = table.isEmpty
    var key = Key(pid: pid, window: window, kind: kind, element: element)
    if table[key] == nil, element != nil, elements >= Self.slots { key = Key(pid: pid, window: nil, kind: kind, element: nil) }
    if var bucket = table[key] {
      bucket.count += 1; bucket.last = max(bucket.last, at)
      table[key] = bucket
    } else {
      table[key] = Bucket(key: key, count: 1, first: at, last: at)
      order.append(key)
      if key.element != nil { elements += 1 }
    }
    return was
  }

  /// Everything counted since the last drain, in the order each first came, and an empty table.
  public mutating func drain() -> [Bucket] {
    let out = order.compactMap { table[$0] }
    table = [:]; order = []; elements = 0
    return out
  }
}

/// The live side of the log. The helper's observes apps through accessibility; a test's records what it was asked.
/// It has no way to write to an app: subscribing sends an app nothing a person could notice.
public protocol ChangeObserving: AnyObject {
  /// Subscribes to an app's notifications. What it returns is how they feed the log as far as it knows at once;
  /// one that finds out later says so through `ChangeLog.setNotify`.
  func attach(pid: Int32) -> ChangeLog.Notify
  /// Subscribes to the notifications of one leased window of an app that is attached.
  func observe(window: UInt32, pid: Int32)
  func ignore(window: UInt32, pid: Int32)
  func detach(pid: Int32)
}

/// Which apps are observed: one observer for each app with a leased window that a caller asked about, up to a cap,
/// never the helper's own process, and none once the last such window is gone.
public final class ChangeWatch: @unchecked Sendable {
  /// Apps observed at one time. A window of an app past it has a log that the tick alone feeds.
  public static let maxObservers = 16

  public let log: ChangeLog
  private let source: ChangeObserving
  private let own: Int32
  private let limit: Int
  private let lock = NSLock()
  /// The observed apps, and the windows a log was begun for under each.
  private var apps: [Int32: Set<UInt32>] = [:]
  /// Windows whose app is not observed: the helper's own, or one past the cap.
  private var unobserved: [UInt32: Int32] = [:]

  public init(log: ChangeLog, source: ChangeObserving, own: Int32, maxObservers: Int = ChangeWatch.maxObservers) {
    self.log = log; self.source = source; self.own = own; limit = max(0, maxObservers)
  }

  public var observed: [Int32] { lock.withLock { Array(apps.keys) } }

  /// Answers a call that asks what changed in a window. Nothing is observed and nothing is logged for a window
  /// until such a call is answered: the first one, for a window whose lease `held` says holds, begins its log and
  /// its app's observer and lists nothing (from now). So a client that never asks costs an app nothing. A window
  /// whose lease does not hold has no log, and the call is refused as `ChangeLog.wait` refuses it.
  public func answer(window: UInt32, pid: Int32, after: Int?, timeout: TimeInterval, client: String? = nil,
                     held: () -> Bool) throws -> ChangeLog.Reply {
    guard held() else { throw ChangeLog.notWatched(window) }
    watch(window: window, pid: pid, client: client, held: held)
    return try log.wait(window: window, after: after, timeout: timeout, client: client)
  }

  /// A hidden window loses this connection only, leaving its other listeners in place. With no other listener
  /// the window is observed no longer. Under the lock, as `gone(client:)` is.
  public func gone(client: String, window: UInt32) {
    lock.withLock { if log.forget(client: client, window: window) { end(window: window, nil) } }
  }

  /// A connection ended. It is told nothing more, and a window it was the last to ask about is observed no longer:
  /// its log ends as it began, with the asking. The next call for it begins anew, and a cursor from before is a gap.
  ///
  /// Forgetting it and ending the log are one step under the lock a call takes to count as asking (`watch`). So a
  /// connection that asks while the last other one goes away keeps the log, or begins a new one. It is never
  /// answered from a log that then ends under it, and never told that a window whose lease holds is not watched.
  public func gone(client: String) {
    lock.withLock { for window in log.forget(client: client) { end(window: window, nil) } }
  }

  /// A window under a lease is asked about: it gets a log, and its app an observer. Asked again, nothing happens,
  /// but for a window whose app was past the cap: it is observed once an observer is free. Not public: `answer`
  /// is the one way in.
  ///
  /// `held` is asked once the log is begun: whether the lease still holds. One that ended meanwhile (a stop, a
  /// locked screen, a client that went away) had its log ended before this one began, and must leave none behind.
  ///
  /// `client` is the connection that asks. It counts as asking from here, under the lock, and not only once its
  /// call is answered: see `gone(client:)`.
  func watch(window: UInt32, pid: Int32, client: String? = nil, held: () -> Bool = { true }) {
    lock.withLock {
      begin(window: window, pid: pid)
      if let client { log.ask(client: client, window: window) }
    }
    if !held() { unwatch(window: window) }
  }

  /// Under the lock.
  private func begin(window: UInt32, pid: Int32) {
    if apps[pid]?.contains(window) == true { return }
    // A window that waits for an observer has its log already, fed by the tick alone.
    let waiting = unobserved[window] != nil
    // An accessibility call on the helper's own process is answered inside it (OwnProcess): it is never observed.
    if pid == own {
      if !waiting, log.begin(window: window, pid: pid, notify: .off("own_process")) { unobserved[window] = pid }
      return
    }
    if apps[pid] == nil {
      guard apps.count < limit else {
        if !waiting, log.begin(window: window, pid: pid, notify: .off("observer_cap")) { unobserved[window] = pid }
        return
      }
      guard waiting || log.begin(window: window, pid: pid, notify: .off("pending")) else { return }
      apps[pid] = [window]
      log.setNotify(pid: pid, source.attach(pid: pid))
    } else {
      // The app is observed already: a new log starts as the logs of its other windows stand.
      guard waiting || log.begin(window: window, pid: pid) else { return }
      apps[pid]!.insert(window)
    }
    unobserved[window] = nil
    source.observe(window: window, pid: pid)
  }

  /// The lease on a window ended: its log goes, and its app's observer with its last window.
  public func unwatch(window: UInt32, _ why: ScreenError? = nil) {
    lock.withLock { end(window: window, why) }
  }

  /// Under the lock.
  private func end(window: UInt32, _ why: ScreenError?) {
    log.end(window: window, why)
    if unobserved.removeValue(forKey: window) != nil { return }
    guard let pid = apps.first(where: { $0.value.contains(window) })?.key else { return }
    source.ignore(window: window, pid: pid)
    apps[pid]!.remove(window)
    if apps[pid]!.isEmpty { apps[pid] = nil; source.detach(pid: pid) }
  }

  /// Stop, or the screen locked: every log and every observer goes.
  public func unwatchAll(_ why: ScreenError) {
    lock.withLock {
      log.endAll(why)
      for pid in apps.keys { source.detach(pid: pid) }
      apps = [:]; unobserved = [:]
    }
  }

  /// An app quit: its observer goes at once, and the logs of its windows with it.
  public func retire(pid: Int32) {
    lock.withLock {
      for (w, p) in unobserved where p == pid { log.end(window: w); unobserved[w] = nil }
      guard let windows = apps.removeValue(forKey: pid) else { return }
      for w in windows { log.end(window: w) }
      source.detach(pid: pid)
    }
  }
}
