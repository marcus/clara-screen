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
  /// A name or id as another client is told it: what it has of printable characters, on one line, `limit` at most.
  /// Both are free text from the agent's own client, and a refusal or a window list that carries them is read by
  /// another agent: it is data there, never a sentence of the helper's own.
  public static func shown(_ text: String, limit: Int = 40) -> String {
    var out = String.UnicodeScalarView()
    var gap = false
    for scalar in text.unicodeScalars {
      // Any run of spaces, tabs and line ends is one space, and none begins or ends the line.
      if scalar.properties.isWhitespace { gap = !out.isEmpty; continue }
      switch scalar.properties.generalCategory {
      case .control, .format, .surrogate, .privateUse, .unassigned: continue
      default: break
      }
      if out.count + (gap ? 2 : 1) > limit { break }
      if gap { out.append(" "); gap = false }
      // A sentence puts the text in double quotation marks, so it holds none of its own.
      out.append(scalar == "\"" ? "'" : scalar)
    }
    return String(out)
  }
  /// The name another client is told: the name, else the id, each as `shown`. Never empty.
  public var shownName: String { [Agent.shown(name), Agent.shown(id)].first { !$0.isEmpty } ?? "another agent" }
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
  /// How long a window lease keeps other clients out from when it was set or renewed, at most. Core asks for this
  /// term and renews well inside it, and before an act whose text may go by keys it asks for this term and the time
  /// of those keys. A client that asked for longer, core too, keeps its lease while nobody else wants the window,
  /// and a holder that has gone this long without renewing gives way to another client.
  public static let longestHold: TimeInterval = 60

  private let lock = StopLock()   // the stop key and a Stop on an agent take it
  private var leases: [String: Lease] = [:]
  /// The client (a socket connection) that set each lease last, and until when the lease keeps other clients out.
  /// `also`: the other clients that set it before and are still there. None: nobody said.
  private var clients: [String: (id: String, until: Date, also: Set<String>)] = [:]
  private var lastUserInput: [UInt32: Date] = [:]
  private var lastUserClick: [UInt32: Date] = [:]
  private var lastForegroundInput: Date?
  private var lastUserActivity: Date?
  private var foregroundGraceUntil: Date?
  /// `opens`: a plain Return or Enter. It cannot switch apps, as a shortcut can, but it opens what is selected.
  private struct SwitchInput { let at: Date; let click: Bool; var placed: Bool; var pid: Int32?; var opens = false }
  private var switchInputs: [SwitchInput] = []
  private var _armed = true
  /// When everything was stopped last, and each agent. What began before a stop and waited (for a person, for
  /// its turn, for an app) does not go on after it, re-armed since or not (`stopSince`).
  private var stoppedAt: Date?
  private var agentStoppedAt: [String: Date] = [:]

  public init() {}

  public var armed: Bool { lock.withLock { _armed } }
  public var all: [Lease] { lock.withLock { Array(leases.values) } }
  public var foregroundLease: Lease? { lock.withLock { leases.values.first(where: \.foreground) } }

  /// A borrowed key returns focus immediately, even under its own foreground hold. Two clients can
  /// use the same agent name, so the window and hold must belong to the same connection too (`heldTogether`).
  func canReturnFocus(for lease: Lease, borrowingUnder holdID: String?, now: Date) -> Bool {
    lock.withLock {
      guard _armed else { return false }
      guard let front = leases.values.first(where: \.foreground) else { return true }
      return front.id == holdID && front.expires > now && leases[lease.id]?.agent.id == lease.agent.id
        && heldTogether(lease.id, front, agent: lease.agent.id)
    }
  }

  /// Under the lock. Whether `client` holds the foreground lease `front` for `agent`: the lease is that agent's,
  /// and the connection set or renewed it and is still there. A lease that another connection renewed stays the
  /// first one's too while that one is there (`set`), so either of the two holds it. A lease that nobody named a
  /// connection for is held by a caller that names none, and by no connection. Every request over the socket
  /// carries its connection, which the helper names and not the client, so such a caller is one inside this
  /// process: no client gets under another's hold by naming nothing.
  ///
  /// It asks for no lease of the caller's, so it serves what has a connection and names no lease (an opener, a
  /// guard on a launch) as it serves input (`heldTogether`).
  private func sameConnection(holds front: Lease, agent: String, client: String?) -> Bool {
    guard front.agent.id == agent else { return false }
    guard let holder = clients[front.id] else { return client == nil }
    guard let client else { return false }
    return holder.id == client || holder.also.contains(client)
  }

  /// Under the lock. Whether the lease `id` and the foreground lease `front` are held through the same connection.
  /// An act names its lease and not its connection, and a lease id is its holder's proof (`set`): the connections
  /// that set or renewed the lease are the ones the act can have come from.
  private func heldTogether(_ id: String, _ front: Lease, agent: String) -> Bool {
    guard let mine = clients[id] else { return sameConnection(holds: front, agent: agent, client: nil) }
    return sameConnection(holds: front, agent: agent, client: mine.id)
      || mine.also.contains { sameConnection(holds: front, agent: agent, client: $0) }
  }

  public func lease(forWindow w: UInt32) -> Lease? { lock.withLock { leases.values.first { $0.window == w } } }
  public func agent(id: String) -> Agent? { lock.withLock { leases.values.first { $0.agent.id == id }?.agent } }

  /// Replaces any lease with the same id, and another lease on the same window when the same client set it (core
  /// moved it), when it has lapsed or gone `longestHold` without being renewed, or when its client named none or is
  /// gone (`connected` says). Each core knows only its own leases, so a live window lease of another client stands:
  /// the request is refused, naming the holder and when its hold lapses unless renewed. A lease id is its holder's
  /// proof: whoever sends it renews the lease, and the lease is that client's too from then on.
  ///
  /// The foreground lease of another holder stands in the same way while its client is there and has set or renewed
  /// it within `longestHold`, and gives way after that. One whose client nobody named stands until it ends.
  ///
  /// A client that has gone holds nothing (`clear(client:)`), so a lease it asked for as it went is not kept.
  @discardableResult
  public func set(_ l: Lease, client: String? = nil, now: Date = Date(), connected: (String) -> Bool = { _ in true }) throws -> [Lease] {
    try lock.withLock {
      guard _armed else { throw ScreenError(.stopped, "Screen control is stopped. The user can re-arm it") }
      if let client, !connected(client) { throw Self.clientGone }
      if l.foreground, let refusal = heldForeground(against: l.id, client: client, now: now, connected: connected) { throw refusal }
      if let w = l.window, let other = leases.values.first(where: {
        guard $0.window == w, $0.id != l.id, let holder = clients[$0.id], holder.until > now else { return false }
        return holder.id != client && connected(holder.id)
      }), let until = clients[other.id]?.until {
        let ms = Int((until.timeIntervalSince(now) * 1000).rounded(.up))
        // The other client reads who holds the window. It is told a name, not whatever that client put in one.
        let id = Agent.shown(other.agent.id)
        let name = other.agent.shownName
        throw ScreenError(.notLeased, "window \(w) is held by \"\(name)\" through another client. The hold lapses in \((ms + 999) / 1000) s unless it is renewed",
                          retryable: true, extra: ["held_by": id, "held_by_name": name, "expires_in_ms": ms])
      }
      // A lease renewed from another connection is still the lease of the one that set it before, while that one is there.
      let before = Set(clients[l.id].map { $0.also.union([$0.id]).filter(connected) } ?? [])
      var displaced: [Lease] = []
      for (k, v) in leases where v.id == l.id || (l.window != nil && v.window == l.window) || (l.foreground && v.foreground) {
        if v.id != l.id { displaced.append(v) }
        leases[k] = nil; clients[k] = nil
      }
      leases[l.id] = l
      // The holder chose its own expiry. It keeps others out no longer than `longestHold`, unless it renews.
      clients[l.id] = client.map { ($0, min(l.expires, now.addingTimeInterval(Self.longestHold)), before.subtracting([$0])) }
      return displaced
    }
  }

  /// The foreground lease that keeps a request for the lease `id` out, when one does (see `set`).
  public func foregroundHolder(against id: String, now: Date, connected: (String) -> Bool = { _ in true }) -> Lease? {
    lock.withLock { standingForeground(against: id, now: now, connected: connected) }
  }
  /// The refusal that a request by `client` for the foreground lease `id` meets while another holder keeps it, when
  /// one does. The runner asks before it asks a person about a request that cannot stand.
  public func foregroundRefusal(against id: String, client: String? = nil, now: Date, connected: (String) -> Bool = { _ in true }) -> ScreenError? {
    lock.withLock { heldForeground(against: id, client: client, now: now, connected: connected) }
  }
  /// Under the lock.
  private func standingForeground(against id: String, now: Date, connected: (String) -> Bool) -> Lease? {
    guard let other = leases.values.first(where: { $0.foreground && $0.id != id }) else { return nil }
    guard let holder = clients[other.id] else { return other }
    return holder.until > now && connected(holder.id) ? other : nil
  }
  /// Under the lock. The refusal for a foreground lease that another holder keeps. Its name is data from that
  /// holder's client. One that another client holds is refused as a window it holds is: the request can be made
  /// again, and the refusal says who holds the foreground and when the hold lapses unless it is renewed. A lease
  /// whose client nobody named, or that this client set under another id, says only who holds it.
  private func heldForeground(against id: String, client: String?, now: Date, connected: (String) -> Bool) -> ScreenError? {
    guard let other = standingForeground(against: id, now: now, connected: connected) else { return nil }
    let name = other.agent.shownName
    guard let holder = clients[other.id], holder.id != client else {
      return ScreenError(.notLeased, "foreground lease held by \"\(name)\"")
    }
    let ms = Int((holder.until.timeIntervalSince(now) * 1000).rounded(.up))
    return ScreenError(.notLeased, "foreground lease held by \"\(name)\" through another client. The hold lapses in \((ms + 999) / 1000) s unless it is renewed",
                       retryable: true, extra: ["held_by": Agent.shown(other.agent.id), "held_by_name": name, "expires_in_ms": ms])
  }

  /// The refusal for a lease whose client went away while it was asked for. Nobody is there to read it.
  public static var clientGone: ScreenError { ScreenError(.notLeased, "the client that asked for this lease has gone") }

  /// Who holds a window, as a list of windows names it: the holder's id as `shown`, or its name when the id shows
  /// nothing. The id is free text from the holder's client and is read by every agent that lists windows.
  public func holder(ofWindow w: UInt32) -> String? {
    lease(forWindow: w).map { l in [Agent.shown(l.agent.id)].first { !$0.isEmpty } ?? l.agent.shownName }
  }

  @discardableResult
  public func clear(_ id: String) -> Lease? { lock.withLock { clients[id] = nil; return leases.removeValue(forKey: id) } }

  /// A client has gone: its connection ended. Everything it set ends with it, at once and not when another client
  /// next asks. Input in flight under those leases ends at its next check, as under any lease that is cleared, so
  /// a call whose process is gone stops typing. A lease that another client set too, and that is still there, stays
  /// that client's: a core that connected again goes on with the lease it has when its old connection ends.
  public func clear(client id: String) -> [Lease] {
    lock.withLock {
      var gone: [Lease] = []
      for (k, holder) in clients {
        if holder.id != id { clients[k]?.also.remove(id); continue }
        if let heir = holder.also.first {
          clients[k] = (heir, holder.until, holder.also.subtracting([heir]))
        } else {
          if let l = leases.removeValue(forKey: k) { gone.append(l) }
          clients[k] = nil
        }
      }
      return gone
    }
  }

  public func clear(agent id: String) -> [Lease] {
    lock.withLock {
      let gone = leases.values.filter { $0.agent.id == id }
      for l in gone { leases[l.id] = nil; clients[l.id] = nil }
      return gone
    }
  }

  /// The person's Stop on one agent: everything it holds ends. `announce` is called first, with what is about to
  /// end, while all of it is still held. Input in flight ends when its lease does, and its client says that the
  /// person stopped the agent only if it has heard so by then. Told afterwards, it can say no more than that a
  /// lease went (`not_leased`). `announce` writes to sockets, so it is never called under the lock.
  public func stop(agent id: String, now: Date = Date(), announce: ([Lease]) -> Void) -> [Lease] {
    let held: [Lease] = lock.withLock {
      agentStoppedAt[id] = now
      return leases.values.filter { $0.agent.id == id }
    }
    announce(held)
    return clear(agent: id)
  }

  public func expire(now: Date) -> [Lease] {
    lock.withLock {
      let gone = leases.values.filter { $0.expires <= now }
      for l in gone { leases[l.id] = nil; clients[l.id] = nil }
      return gone
    }
  }

  /// The stop key: every lease ends and input is refused until re-armed. `announce` is called first, while
  /// everything is still held and input is still taken, as for a stop on one agent: a client that reads the end of
  /// its input has read of the stop by then, and says it as that stop. It writes to sockets, so it is never called
  /// under the lock.
  public func stop(now: Date = Date(), announce: () -> Void = {}) -> [Lease] {
    lock.withLock { stoppedAt = now }
    announce()
    return lock.withLock {
      _armed = false
      let gone = Array(leases.values)
      leases = [:]; clients = [:]
      return gone
    }
  }
  public func arm() { lock.withLock { _armed = true } }

  /// Why something that began at `since` for an agent goes no further, or nil: screen control is stopped, or it
  /// or the agent was stopped at or after `since`. A call that waits before it sends (for a person to answer
  /// macOS, for its turn, for an app) asks this again before each thing it sends: what held when it began says
  /// nothing of now, and a stop that screen control was re-armed after holds what was under way all the same.
  /// `shown` is the agent's name as a message gives it.
  public func stopSince(_ since: Date, agent: String, shown: String) -> ScreenError? {
    lock.withLock {
      if !_armed { return ScreenError(.stopped, "screen control is stopped") }
      if let at = stoppedAt, at >= since {
        return ScreenError(.stopped, "The user stopped screen control while this was under way, and nothing more is sent for it. Start again once screen control is re-armed",
                           retryable: false, extra: ["reason": "all_stopped"])
      }
      if let at = agentStoppedAt[agent], at >= since {
        return ScreenError(.stopped, "The user stopped \(shown)", retryable: false, extra: ["reason": "agent_stopped"])
      }
      return nil
    }
  }

  /// May `leaseID` send input to `window` now? Foreground input also needs the foreground lease, held by the same
  /// agent through the same connection (`heldTogether`). Two connections can use one agent id, and the front is
  /// its holder's to arrange: an act in front of the other connection would bring its window forward over that,
  /// and keys go wherever the keyboard is.
  ///
  /// Input in front that passes is the holder at work, so the foreground lease it goes under keeps other clients
  /// out for `longestHold` from now, within its own term. A text typed by keys is checked here before every key,
  /// and its client says nothing to the helper while it waits for the reply: without this the hold of a text that
  /// takes longer than `longestHold` would give way to another client in the middle of the text.
  public func check(lease leaseID: String?, window: UInt32, foreground: Bool, now: Date) throws -> Lease {
    try lock.withLock {
      guard _armed else { throw ScreenError(.stopped, "Screen control is stopped. The user can re-arm it") }
      guard let id = leaseID, let l = leases[id], l.expires > now else {
        throw ScreenError(.notLeased, "window \(window) is not leased to this caller")
      }
      var hold: Lease?
      if l.foreground {
        // The foreground lease covers any window, except one another agent holds.
        if let other = leases.values.first(where: { $0.window == window && $0.agent.id != l.agent.id && $0.expires > now }) {
          throw ScreenError(.notLeased, "window \(window) is held by \"\(other.agent.shownName)\"")
        }
        hold = l
      } else if l.window != window {
        throw ScreenError(.notLeased, "lease \(id) holds window \(l.window ?? 0), not \(window)")
      } else if foreground {
        let front = leases.values.first { $0.foreground && $0.agent.id == l.agent.id && $0.expires > now }
        guard let front else { throw ScreenError(.notLeased, "foreground input needs the foreground lease") }
        guard heldTogether(id, front, agent: l.agent.id) else {
          throw ScreenError(.notLeased, "foreground input needs the foreground lease, and \"\(front.agent.shownName)\" holds it through another client")
        }
        hold = front
      }
      if let t = lastUserInput[window], now.timeIntervalSince(t) < Self.userIdleInterval {
        throw ScreenError(.userActive, "The user is using this window. Try again after \(Int(Self.userIdleInterval)) seconds without user input")
      }
      if foreground, let t = lastForegroundInput, now.timeIntervalSince(t) < Self.userIdleInterval {
        throw ScreenError(.userActive, "The user is using the Mac. The foreground lease is paused")
      }
      if foreground, let hold, let holder = clients[hold.id] {
        clients[hold.id]?.until = max(holder.until, min(hold.expires, now.addingTimeInterval(Self.longestHold)))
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

  /// Includes activity outside leases and before the input tap has identified a window.
  public func userActiveSince(_ start: Date) -> Bool {
    lock.withLock { lastUserActivity.map { $0 >= start } ?? false }
  }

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
  /// A plain Return or Enter of the person's (`TapClassifier.couldOpen`). It switches no app by itself, so
  /// `switchInput` does not count it. It opens what is selected where they are, a link, a file or a launcher's
  /// result, and the app that shows it comes forward a moment later (`openedSince`).
  public func noteOpenInput(now: Date) {
    lock.withLock {
      switchInputs.append(SwitchInput(at: now, click: false, placed: true, pid: nil, opens: true))
      switchInputs.removeAll { now.timeIntervalSince($0.at) > 10 }
    }
  }

  public enum SwitchSince: Equatable {
    case none          // no input could have switched apps
    case pending       // a click whose app is not known yet: look again shortly
    case intoTarget    // the user clicked the app that came forward
    case could         // a shortcut, swipe, or click outside the front app
  }
  /// What the user did since `start` that bears on `target` coming forward over `front`. A click inside `front` cannot
  /// bring another app forward. A click in `target` is theirs for certain only while nothing they did after it may
  /// have taken them away again: a click anywhere else, a shortcut or a swipe. `start` can lie before the act that
  /// is asked about, so they may have clicked in the app, left it, and have it brought forward over them.
  public func switchInput(since start: Date, front: Int32, target: Int32) -> SwitchSince {
    lock.withLock {
      let recent = switchInputs.filter { $0.at > start && !$0.opens }
      if recent.contains(where: { !$0.placed }) { return .pending }
      if let into = recent.filter({ $0.click && $0.pid == target }).map(\.at).max(),
         !recent.contains(where: { $0.at > into && (!$0.click || $0.pid != target) }) { return .intoTarget }
      if recent.contains(where: { !$0.click || $0.pid == nil || $0.pid != front }) { return .could }
      return .none
    }
  }

  /// Whether the person may have opened something from where they were since `start`: a click in `front`, which
  /// `switchInput` reads as unable to switch apps, or a Return or Enter. A link, a button that opens a page,
  /// a file or a launcher's result opened that way brings its app forward a moment later, and that is the person's
  /// choice: the helper cannot tell it from an app that an agent's act brought forward at the same time.
  public func openedSince(_ start: Date, front: Int32) -> Bool {
    lock.withLock { switchInputs.contains { $0.at > start && ($0.opens || ($0.click && $0.placed && $0.pid == front)) } }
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
