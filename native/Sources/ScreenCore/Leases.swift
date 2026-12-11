// The helper's copy of who may drive what. Core owns leases and queues; the helper only refuses input to a window
// core has not leased, lapses leases on their expiry if core goes away, and tracks stop and the user's own input.
import Foundation

/// Who drives: `id` is core's stable agent id (cursor and agent_stop name it), `name` is what the pill says.
public struct Agent: Equatable {
  public let id: String
  public let name: String
  public let colour: String   // "#rrggbb"
  public init(id: String? = nil, name: String, colour: String) { self.id = id ?? name; self.name = name; self.colour = colour }
  /// `{id, name, colour}`, or a bare id string (cursor's form).
  public static func parse(_ v: Any?) -> Agent? {
    if let s = v as? String, !s.isEmpty { return Agent(id: s, name: s, colour: "") }
    guard let o = v as? JSON else { return nil }
    let id = (o["id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    guard let name = (o["name"] as? String).flatMap({ $0.isEmpty ? nil : $0 }) ?? id else { return nil }
    return Agent(id: id ?? name, name: name, colour: (o["colour"] as? String) ?? (o["color"] as? String) ?? "")
  }
}

public struct Lease: Equatable {
  public let id: String
  public let agent: Agent
  public let window: UInt32?      // nil: the foreground lease
  public let expires: Date
  public var foreground: Bool { window == nil }
  public init(id: String, agent: Agent, window: UInt32?, expires: Date) {
    self.id = id; self.agent = agent; self.window = window; self.expires = expires
  }
}

public final class LeaseTable {
  public static let userIdleInterval: TimeInterval = 5
  /// How long recent input warrants asking before an agent takes the foreground.
  public static let userRecent: TimeInterval = 15

  private let lock = NSLock()
  private var leases: [String: Lease] = [:]
  private var lastUserInput: [UInt32: Date] = [:]
  private var lastUserClick: [UInt32: Date] = [:]
  private var lastForegroundInput: Date?
  private var lastUserActivity: Date?
  private var foregroundGraceUntil: Date?
  private struct SwitchInput { let at: Date; let click: Bool; var placed: Bool; var pid: Int32? }
  private var switchInputs: [SwitchInput] = []
  private var _armed = true

  public init() {}

  public var armed: Bool { lock.withLock { _armed } }
  public var all: [Lease] { lock.withLock { Array(leases.values) } }
  public var foregroundLease: Lease? { lock.withLock { leases.values.first(where: \.foreground) } }
  public func lease(forWindow w: UInt32) -> Lease? { lock.withLock { leases.values.first { $0.window == w } } }
  public func agent(id: String) -> Agent? { lock.withLock { leases.values.first { $0.agent.id == id }?.agent } }

  /// Replaces any lease with the same id, and any other lease on the same window (core moved it).
  @discardableResult
  public func set(_ l: Lease) throws -> [Lease] {
    try lock.withLock {
      guard _armed else { throw ScreenError(.stopped, "Screen control is stopped. The user can re-arm it") }
      if l.foreground, let other = leases.values.first(where: { $0.foreground && $0.id != l.id }) {
        throw ScreenError(.notLeased, "foreground lease held by \(other.agent.name)")
      }
      var displaced: [Lease] = []
      for (k, v) in leases where v.id == l.id || (l.window != nil && v.window == l.window) {
        if v.id != l.id { displaced.append(v) }
        leases[k] = nil
      }
      leases[l.id] = l
      return displaced
    }
  }

  @discardableResult
  public func clear(_ id: String) -> Lease? { lock.withLock { leases.removeValue(forKey: id) } }

  public func clear(agent id: String) -> [Lease] {
    lock.withLock {
      let gone = leases.values.filter { $0.agent.id == id }
      for l in gone { leases[l.id] = nil }
      return gone
    }
  }

  public func expire(now: Date) -> [Lease] {
    lock.withLock {
      let gone = leases.values.filter { $0.expires <= now }
      for l in gone { leases[l.id] = nil }
      return gone
    }
  }

  /// The stop key: every lease ends and input is refused until re-armed.
  public func stop() -> [Lease] {
    lock.withLock {
      _armed = false
      let gone = Array(leases.values)
      leases = [:]
      return gone
    }
  }
  public func arm() { lock.withLock { _armed = true } }

  /// May `leaseID` send input to `window` now? Foreground input also needs the foreground lease, held by the same agent.
  public func check(lease leaseID: String?, window: UInt32, foreground: Bool, now: Date) throws -> Lease {
    try lock.withLock {
      guard _armed else { throw ScreenError(.stopped, "Screen control is stopped. The user can re-arm it") }
      guard let id = leaseID, let l = leases[id], l.expires > now else {
        throw ScreenError(.notLeased, "window \(window) is not leased to this caller")
      }
      if l.foreground {
        // The foreground lease covers any window, except one another agent holds.
        if let other = leases.values.first(where: { $0.window == window && $0.agent.id != l.agent.id && $0.expires > now }) {
          throw ScreenError(.notLeased, "window \(window) is held by \(other.agent.name)")
        }
      } else if l.window != window {
        throw ScreenError(.notLeased, "lease \(id) holds window \(l.window ?? 0), not \(window)")
      } else if foreground, !leases.values.contains(where: { $0.foreground && $0.agent.id == l.agent.id && $0.expires > now }) {
        throw ScreenError(.notLeased, "foreground input needs the foreground lease")
      }
      if let t = lastUserInput[window], now.timeIntervalSince(t) < Self.userIdleInterval {
        throw ScreenError(.userActive, "The user is using this window. Try again after \(Int(Self.userIdleInterval)) seconds without user input")
      }
      if foreground, let t = lastForegroundInput, now.timeIntervalSince(t) < Self.userIdleInterval {
        throw ScreenError(.userActive, "The user is using the Mac. The foreground lease is paused")
      }
      return l
    }
  }

  /// Whether a lease is still live, for cancelling an action in flight when it is cleared, stopped or expires.
  public func holds(_ id: String?, now: Date) -> Bool {
    lock.withLock { id.flatMap { leases[$0] }.map { $0.expires > now } ?? false }
  }
  public var isEmpty: Bool { lock.withLock { leases.isEmpty } }

  /// The user touched `window` (nil when it could not be told). Returns whether an agent's work is affected:
  /// the window is leased, or a foreground lease is held, which pauses on any input at all.
  public func noteUserInput(window: UInt32?, now: Date, kind: String = "") -> Bool {
    lock.withLock {
      lastUserActivity = max(lastUserActivity ?? now, now)
      var affected = false
      if let window, leases.values.contains(where: { $0.window == window }) {
        lastUserInput[window] = now; affected = true
        if kind == "click" { lastUserClick[window] = now }
      }
      if leases.values.contains(where: \.foreground) {
        // Ignore pointer movement immediately after the user clicks Allow.
        if let g = foregroundGraceUntil, now < g { return affected }
        lastForegroundInput = now; affected = true
      }
      return affected
    }
  }

  /// Record any user activity, including input outside leased windows.
  public func noteUserActivity(now: Date) { lock.withLock { lastUserActivity = max(lastUserActivity ?? now, now) } }

  /// Ask before taking the foreground if the user was active within this interval.
  public func userRecentlyActive(now: Date, within: TimeInterval = LeaseTable.userRecent) -> Bool {
    lock.withLock { lastUserActivity.map { now.timeIntervalSince($0) < within } ?? false }
  }

  /// After approval, ignore earlier input and give the user time to move away from the Allow button.
  public func forgiveForegroundInput(now: Date, grace: TimeInterval) {
    lock.withLock { lastForegroundInput = nil; foregroundGraceUntil = now.addingTimeInterval(grace) }
  }

  /// A click, shortcut or trackpad gesture anywhere could explain a change of foreground app.
  /// A click is noted at once (`click: true`) and the app it went to filled in by `placeSwitchInput` after the hit
  /// test, because the app it brings forward can be in front before that finishes. Keys and swipes have no app.
  public func noteSwitchInput(now: Date, click: Bool = false) {
    lock.withLock {
      switchInputs.append(SwitchInput(at: now, click: click, placed: !click, pid: nil))
      switchInputs.removeAll { now.timeIntervalSince($0.at) > 10 }
    }
  }
  public func placeSwitchInput(at: Date, pid: Int32?) {
    lock.withLock { if let i = switchInputs.lastIndex(where: { $0.at == at }) { switchInputs[i].pid = pid; switchInputs[i].placed = true } }
  }

  public enum SwitchSince: Equatable {
    case none          // no input could have switched apps
    case pending       // a click whose app is not known yet: look again shortly
    case intoTarget    // the user clicked the app that came forward
    case could         // a shortcut, swipe, or click outside the front app
  }
  /// What the user did since `start` that bears on `target` coming forward over `front`. A click inside `front` cannot
  /// bring another app forward.
  public func switchInput(since start: Date, front: Int32, target: Int32) -> SwitchSince {
    lock.withLock {
      let recent = switchInputs.filter { $0.at > start }
      if recent.contains(where: { !$0.placed }) { return .pending }
      if recent.contains(where: { $0.click && $0.pid == target }) { return .intoTarget }
      if recent.contains(where: { !$0.click || $0.pid == nil || $0.pid != front }) { return .could }
      return .none
    }
  }

  /// A user click in the window explains why it came forward.
  public func userClickedSince(_ start: Date, window: UInt32) -> Bool {
    lock.withLock { lastUserClick[window].map { $0 > start } ?? false }
  }

  /// When the window last saw the user's input; actions in flight that started before it are cancelled.
  public func userInputSince(_ start: Date, window: UInt32, foreground: Bool) -> Bool {
    lock.withLock {
      if let t = lastUserInput[window], t > start { return true }
      if foreground, let t = lastForegroundInput, t > start { return true }
      return false
    }
  }
}
