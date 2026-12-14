// The windows each agent opened itself: what `open_url` records, and nothing else. An agent's own windows are
// the ones a listing marks for it and the ones counted against its cap. The ledger is kept in memory: a helper
// that restarts has forgotten it, and the windows stay where they are, the person's to close.
import CryptoKit
import Foundation

/// A browser's own name for one of its windows, as its scripting gives it: a number in the Safari family, where
/// it is the window's number, and a text in the Chromium family.
public enum ScriptingID: Equatable {
  case number(Int32)
  case text(String)
}

/// One window an agent opened. `agent` is core's stable agent id, as on a lease.
public struct OwnedWindow: Equatable {
  public let window: UInt32
  public let agent: String
  public let pid: Int32
  public let bundle: String
  public let scripting: ScriptingID
  public let opened: Date
  public init(window: UInt32, agent: String, pid: Int32, bundle: String, scripting: ScriptingID, opened: Date) {
    self.window = window; self.agent = agent; self.pid = pid; self.bundle = bundle; self.scripting = scripting; self.opened = opened
  }
}

public final class WindowLedger {
  /// How many windows of its own an agent may have open when its client names no other number.
  public static let defaultCap = 3

  private let lock = NSLock()
  private var owned: [UInt32: OwnedWindow] = [:]
  /// Windows that are being opened now, by agent: counted against the cap, so two opens at once cannot both take the last place.
  private var opening: [String: Int] = [:]

  public init() {}

  /// Takes a place for a window that is about to be opened. False when the agent has `cap` windows already, the
  /// ones being opened now among them. A place is given back with `release`, or becomes a window with `record`.
  public func reserve(agent: String, cap: Int) -> Bool {
    lock.withLock {
      let has = owned.values.filter { $0.agent == agent }.count + (opening[agent] ?? 0)
      guard has < cap else { return false }
      opening[agent, default: 0] += 1
      return true
    }
  }

  /// Gives back a place that `reserve` took and no window came of.
  public func release(agent: String) {
    lock.withLock {
      guard let n = opening[agent] else { return }
      opening[agent] = n > 1 ? n - 1 : nil
    }
  }

  /// The window that came of a place `reserve` took: it is the agent's from here on, and the place is used up.
  public func record(_ w: OwnedWindow) {
    lock.withLock {
      owned[w.window] = w
      if let n = opening[w.agent] { opening[w.agent] = n > 1 ? n - 1 : nil }
    }
  }

  /// Who opened a window, when it is still that process's: a window number that another process has since been
  /// given is nobody's.
  public func owner(of window: UInt32, pid: Int32) -> String? {
    lock.withLock { owned[window].flatMap { $0.pid == pid ? $0.agent : nil } }
  }

  /// The mark a list of windows carries for the agent that opened one (`opened_by`): the SHA-256 of the agent's id,
  /// in hexadecimal. The id is free text from the agent's own client and a list is read by every client, so the id
  /// itself is never listed. A client knows the mark of its own agent and so tells its windows exactly; of another
  /// agent it reads nothing. A shortened id, as `held_by` lists one, would make two long ids one.
  public static func mark(of agent: String) -> String {
    SHA256.hash(data: Data(agent.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// The mark of the agent that opened a window, for a listing. Nil for a window nobody opened.
  public func mark(of window: UInt32, pid: Int32) -> String? { owner(of: window, pid: pid).map(Self.mark(of:)) }

  public func entry(_ window: UInt32) -> OwnedWindow? { lock.withLock { owned[window] } }

  /// An agent's windows, the one opened first leading.
  public func windows(of agent: String) -> [OwnedWindow] {
    lock.withLock { owned.values.filter { $0.agent == agent }.sorted { ($0.opened, $0.window) < ($1.opened, $1.window) } }
  }

  public var all: [OwnedWindow] { lock.withLock { Array(owned.values) } }

  @discardableResult
  public func forget(_ window: UInt32) -> OwnedWindow? { lock.withLock { owned.removeValue(forKey: window) } }

  /// Forgets every window `alive` no longer finds: one the person closed, or whose browser has quit. `alive` reads
  /// the window server, so it is never called under the lock, and a window recorded again meanwhile is kept.
  @discardableResult
  public func prune(alive: (OwnedWindow) -> Bool) -> [OwnedWindow] {
    let gone = all.filter { !alive($0) }
    guard !gone.isEmpty else { return [] }
    return lock.withLock { gone.filter { owned[$0.window] == $0 && owned.removeValue(forKey: $0.window) != nil } }
  }
}
