// The kind that holds for each app that runs.
//
// What kind of app a process is, is told from its bundle (AppKindRules), and that means reading a disk. A disk can
// be slow, and one on a volume that has gone away may not answer at all, so the bundle is read on a thread of its
// own and whoever asks waits for it no longer than a ceiling: until the answer is there the app is taken by its
// identifier alone. The answer is kept for the process and its launch, since a process id comes round again, and a
// bundle is read once for each.
//
// What the bundle says does not hold at once for an app that only the rule for a helper app marks. That rule sees
// what the bundle holds, not which process draws a page, and taking an AppKit app for a Chromium or Electron one
// costs it a flag written on its application element, waits for a page it does not have, and events sent by
// another call. So such an app is an AppKit app here until a page was seen in one of its windows, and the kind its
// bundle says from then on.
import Foundation

public final class AppKinds: @unchecked Sendable {
  /// What is known of a process without a look at its bundle: its bundle identifier, and how the bundle is read off
  /// its disk. `read` is nil for a process that has no bundle.
  public struct Facts {
    public var identifier: String?
    public var read: (() -> AppKindRules.Reading)?
    public init(identifier: String?, read: (() -> AppKindRules.Reading)?) { self.identifier = identifier; self.read = read }
  }

  /// How long a caller waits for a bundle to be read, in seconds, and the most bundles that are being read at one
  /// time. A read that does not end keeps its thread for good, so the second bounds what a disk that never answers
  /// can hold.
  public let ceiling: TimeInterval
  public let atOnce: Int
  /// Seconds on a clock that never runs backwards. A test steps it.
  public var now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  /// Starts the read of a bundle off the caller's thread, on a thread of its own. A test runs it inline or holds on to it.
  public var start: (@escaping () -> Void) -> Void = { job in Thread.detachNewThread { job() } }
  /// Waits for an answer for so many seconds at most, with `held` locked on the way in and on the way out. A test
  /// replaces it.
  public var rest: (NSCondition, TimeInterval) -> Void = { held, seconds in _ = held.wait(until: Date(timeIntervalSinceNow: seconds)) }
  /// A line for the helper's log. It names a process id and never a path.
  public var trace: (String) -> Void = { _ in }

  private enum State { case reading(since: TimeInterval), told(AppKindRules.Reading) }
  private struct Record {
    /// When the process started: what tells it from a later one with the same process id.
    var launch: UInt64
    var state: State
    /// The number of the read that was started for this record. An answer lands only where its number stands.
    var read = 0
    /// A read came to a page in one of the app's windows.
    var page = false
  }
  private var records: [Int32: Record] = [:]
  private var running = 0, reads = 0
  /// A read was held back because `atOnce` are running. Said once, until one of them ends.
  private var full = false
  private let held = NSCondition()

  public init(ceiling: TimeInterval = AppKindRules.readCeiling, atOnce: Int = AppKindRules.readsAtOnce) {
    self.ceiling = ceiling; self.atOnce = atOnce
  }

  /// The kind that holds now for the app that process `pid`, started at `launch`, is. `facts` is asked the first
  /// time a launch is seen, and its `read` runs once, on a thread of its own:
  ///
  /// - A browser known by its identifier, and a process with no bundle, are told at once and nothing is read.
  /// - Otherwise the caller waits for the read, `ceiling` seconds at most counted from its start, and gets
  ///   `.appKit` when it has not ended by then. Whoever asks later does not wait again, and gets the bundle's
  ///   answer once it is there.
  /// - While `atOnce` bundles are being read, another is not started: its app is `.appKit` for this call, and the
  ///   next call tries again.
  /// - An app that only the rule for a helper app marks is `.appKit` until `sawPage`.
  public func kind(pid: Int32, launch: UInt64, facts: () -> Facts) -> AppKind {
    held.lock()
    if let known = records[pid], known.launch == launch { return leave(settled(pid, launch), pid) }
    held.unlock()
    let about = facts()
    let alone = AppKindRules.reading(identifier: about.identifier, plist: { [:] }, exists: { _ in false }, list: { _ in [] })
    held.lock()
    // Another caller may have come first while the facts were looked up.
    if let known = records[pid], known.launch == launch { return leave(settled(pid, launch), pid) }
    guard alone.kind == .appKit, let read = about.read else {
      records[pid] = Record(launch: launch, state: .told(alone))
      held.unlock()
      return alone.kind
    }
    guard running < atOnce else {
      let first = !full
      full = true
      held.unlock()
      if first { trace("app kind: as many bundles are being read as may be at one time (\(atOnce)), so the bundle of pid \(pid) is not read now; its app is taken for an AppKit app until one of them ends") }
      return .appKit
    }
    running += 1; reads += 1
    let mine = reads
    records[pid] = Record(launch: launch, state: .reading(since: now()), read: mine)
    held.unlock()
    start { [self] in
      let reading = read()
      held.lock()
      running -= 1; full = false
      if let record = records[pid], record.read == mine { records[pid]?.state = .told(reading) }
      held.broadcast()
      held.unlock()
    }
    held.lock()
    return leave(settled(pid, launch), pid)
  }

  /// A read of one of the app's windows came to a web area. For an app that only the rule for a helper app marks
  /// this puts the kind its bundle says in force, for as long as the process runs. True when it did so just now.
  @discardableResult
  public func sawPage(pid: Int32, launch: UInt64) -> Bool {
    held.lock(); defer { held.unlock() }
    guard let record = records[pid], record.launch == launch, !record.page else { return false }
    records[pid]?.page = true
    if case .told(let reading) = record.state { return reading.byHelperAlone }
    return false
  }

  /// With `held` locked: the kind that holds for the record of `pid`, after a wait for a read that is still within
  /// its ceiling. `late`: this call waited the ceiling out.
  private func settled(_ pid: Int32, _ launch: UInt64) -> (kind: AppKind, late: Bool) {
    var rested = false
    while let record = records[pid], record.launch == launch, case .reading(let since) = record.state {
      let left = since + ceiling - now()
      guard left > 0 else { return (.appKit, rested) }
      rest(held, left)
      rested = true
    }
    guard let record = records[pid], record.launch == launch, case .told(let reading) = record.state else { return (.appKit, false) }
    return (reading.byHelperAlone && !record.page ? .appKit : reading.kind, false)
  }

  /// Unlocks `held` and says so where the call waited its ceiling out.
  private func leave(_ answer: (kind: AppKind, late: Bool), _ pid: Int32) -> AppKind {
    held.unlock()
    if answer.late { trace("app kind: the bundle of pid \(pid) was not read within \(ceiling) s; its app is taken for an AppKit app until it is") }
    return answer.kind
  }
}
