// Hearing an app change: accessibility observers for the apps that have a window under a lease. They feed the
// change log (ScreenCore/ChangeLog.swift), which decides what is kept and who is told.
//
// This file only listens. Of an element it asks its role, subrole, title and description in one call, and which
// window it is in. Of an app it asks which element has its keyboard, and that element the same four. It sets
// nothing on an app, presses nothing, brings nothing forward and never switches an app's web accessibility on: a
// Chromium or Electron page that was never read posts nothing, and the log says so.
//
// What is kept of all that is not decided here: every notification goes to ChangeLog.drain, and every read of where
// an app's keyboard is to ChangeLog.keyboard.
//
// Three places run code here, and none is the main thread or a request's:
//   - the observers' own thread, with a run loop of its own (the main run loop has the input tap). A notification
//     costs one lock and one count in a table of fixed size there, and no accessibility call
//   - a serial queue, which subscribes and unsubscribes, and drains that table at most once per merge window:
//     it places each element in its window, reads role and label within a time limit, and adds to the log
//   - whoever asks the log (a request worker): it never waits on either of the two above
import ApplicationServices
import Foundation
import ScreenCore

final class AXWatch: ChangeObserving {
  private let changes: ChangeLog
  private let queue = DispatchQueue(label: "clara-screen.axwatch.read", qos: .utility)
  private var runLoop: CFRunLoop?

  /// What a notification is told apart by: a number given to the observer, never a pointer to something that can
  /// go away. A callback that is already on its way when its number is dropped finds nothing and does nothing.
  private struct Tag { let pid: pid_t; let window: UInt32? }
  private let lock = NSLock()
  private var tags: [Int: Tag] = [:]
  private var nextTag = 1
  private var intake = ChangeIntake<El>()
  private var lastDrain: TimeInterval = 0

  /// One app's observer and what it was asked for. Touched on `queue` only.
  private final class Observed {
    let observer: AXObserver
    let app: AXUIElement
    /// The app once more, for the reads of where its keyboard is: an element of its own, with the time limit of
    /// the log's reads.
    let keys: AXUIElement
    let appTag: Int
    var windows: [UInt32: (element: AXUIElement, tag: Int)] = [:]
    var checked: TimeInterval = 0
    /// When the next read of where its keyboard is was asked for, 0 for none.
    var again: TimeInterval = 0
    init(observer: AXObserver, app: AXUIElement, keys: AXUIElement, appTag: Int) {
      self.observer = observer; self.app = app; self.keys = keys; self.appTag = appTag
    }
  }
  private var observed: [pid_t: Observed] = [:]
  /// What was asked for, kept so that an app that could not be subscribed to (Accessibility not granted yet, or
  /// the app did not answer) is tried again when a caller asks for its changes. Touched on `queue` only.
  private var wanted: [pid_t: Set<UInt32>] = [:]
  private var tried: [pid_t: TimeInterval] = [:]
  /// How often such an app is tried again at most: a try can take as long as the app takes to answer.
  private static let retryEvery: TimeInterval = 5

  /// The one watch of this helper, for the observers' callback, which can carry no context of its own.
  private static weak var shared: AXWatch?
  private static let attributes = ChangeDetail.readAttributes as CFArray

  init(changes: ChangeLog) {
    self.changes = changes
    AXWatch.shared = self
  }

  // MARK: ChangeObserving. Each returns at once: the work is on the queue, in the order it was asked.

  func attach(pid: Int32) -> ChangeLog.Notify {
    queue.async { [self] in wanted[pid] = wanted[pid] ?? []; subscribe(pid) }
    return .off("pending")
  }
  func observe(window: UInt32, pid: Int32) { queue.async { [self] in wanted[pid]?.insert(window); subscribe(window: window, pid: pid) } }
  func ignore(window: UInt32, pid: Int32) { queue.async { [self] in wanted[pid]?.remove(window); unsubscribe(window: window, pid: pid) } }
  func detach(pid: Int32) { queue.async { [self] in wanted[pid] = nil; tried[pid] = nil; unsubscribe(pid) } }

  /// Looks at an app again when a caller asks for its changes, never on the caller's thread. One that is observed:
  /// where its keyboard is, and whether its page can post now (a read since may have switched its web accessibility
  /// on), at most once a second. One that could not be subscribed to: it is tried again, at most once in
  /// `retryEvery`.
  func refresh(pid: pid_t) {
    queue.async { [self] in
      let now = ProcessInfo.processInfo.systemUptime
      guard let o = observed[pid] else {
        guard let windows = wanted[pid], now - (tried[pid] ?? 0) >= Self.retryEvery else { return }
        subscribe(pid)
        for window in windows { subscribe(window: window, pid: pid) }
        return
      }
      guard now - o.checked >= 1 else { return }
      o.checked = now
      sample(pid)
      changes.setNotify(pid: pid, Self.feeds(pid: pid, app: o.app))
    }
  }

  // MARK: on the queue

  private func subscribe(_ pid: pid_t) {
    guard observed[pid] == nil else { return }
    tried[pid] = ProcessInfo.processInfo.systemUptime
    guard AXIsProcessTrusted() else { changes.setNotify(pid: pid, .off("no_grant")); return }
    startThread()
    var made: AXObserver?
    guard AXObserverCreate(pid, AXWatch.heard, &made) == .success, let observer = made, let runLoop else {
      changes.setNotify(pid: pid, .off("refused")); return
    }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    let tag = newTag(pid: pid, window: nil)
    var accepted = 0
    for name in ChangeKind.appNotifications {
      let result = AXObserverAddNotification(observer, app, name as CFString, UnsafeMutableRawPointer(bitPattern: tag))
      if result == .success { accepted += 1 }
      // An app that does not answer is not asked thirteen times more.
      if result == .cannotComplete { break }
    }
    guard accepted > 0 else { dropTag(tag); changes.setNotify(pid: pid, .off("refused")); return }
    CFRunLoopAddSource(runLoop, AXObserverGetRunLoopSource(observer), .defaultMode)
    let keys = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(keys, Float(ChangeDetail.readTimeout))
    let o = Observed(observer: observer, app: app, keys: keys, appTag: tag)
    o.checked = ProcessInfo.processInfo.systemUptime
    observed[pid] = o
    // Where the keyboard is comes first: an app is not said to be heard before that was read. A field that has the
    // keyboard already posts nothing to say so.
    sample(pid)
    changes.setNotify(pid: pid, Self.feeds(pid: pid, app: app))
  }

  private func subscribe(window: UInt32, pid: pid_t) {
    guard let o = observed[pid], o.windows[window] == nil, let element = AX.window(pid: pid, id: window) else { return }
    let tag = newTag(pid: pid, window: window)
    var accepted = 0
    for name in ChangeKind.windowNotifications
    where AXObserverAddNotification(o.observer, element, name as CFString, UnsafeMutableRawPointer(bitPattern: tag)) == .success {
      accepted += 1
    }
    if accepted == 0 { dropTag(tag); return }
    o.windows[window] = (element, tag)
  }

  private func unsubscribe(window: UInt32, pid: pid_t) {
    guard let o = observed[pid], let w = o.windows.removeValue(forKey: window) else { return }
    dropTag(w.tag)
    for name in ChangeKind.windowNotifications { AXObserverRemoveNotification(o.observer, w.element, name as CFString) }
  }

  private func unsubscribe(_ pid: pid_t) {
    guard let o = observed.removeValue(forKey: pid) else { return }
    dropTag(o.appTag)
    for w in o.windows.values { dropTag(w.tag) }
    if let runLoop { CFRunLoopRemoveSource(runLoop, AXObserverGetRunLoopSource(o.observer), .defaultMode) }
    // The observer is let go here, and with it everything it had asked the app for.
  }

  /// Whether an app's notifications cover its content. A Chromium or Electron app tells of its page only once its
  /// web accessibility is on. That is read here and never set: only a tree read sets it (AX.enableWeb..., once a
  /// process), and the log leaves that as it is.
  private static func feeds(pid: pid_t, app: AXUIElement) -> ChangeLog.Notify {
    let kind = AX.kind(pid: pid)
    guard kind == .chromium || kind == .electron else { return .on }
    let on = ["AXManualAccessibility", "AXEnhancedUserInterface"].contains { (AX.attr(app, $0) as? Bool) == true }
    return on ? .on : .webOff
  }

  private func newTag(pid: pid_t, window: UInt32?) -> Int {
    lock.withLock {
      let tag = nextTag
      nextTag += 1
      tags[tag] = Tag(pid: pid, window: window)
      return tag
    }
  }
  private func dropTag(_ tag: Int) { lock.withLock { tags[tag] = nil } }

  /// Everything counted since the last drain goes to the log, which decides what is kept of it (`ChangeLog.drain`):
  /// it asks where each app's keyboard is, then for each of its elements. The elements of one app share one time
  /// limit in a drain, from when its keyboard was read. Past it an element is not read.
  private func drain() {
    let buckets = lock.withLock { () -> [ChangeIntake<El>.Bucket] in
      lastDrain = ProcessInfo.processInfo.systemUptime
      return intake.drain()
    }
    var limit: TimeInterval = 0
    func inTime() -> Bool { ProcessInfo.processInfo.systemUptime < limit }
    let again = changes.drain(buckets, keyboard: { pid in
      let keyboard = observed[pid].map { Self.keyboard($0.keys) } ?? .unread
      limit = ProcessInfo.processInfo.systemUptime + ChangeDetail.readTimeout
      return keyboard
    }, read: { element, kind in
      guard inTime() else { return ChangeRead() }
      AXUIElementSetMessagingTimeout(element.e, Float(ChangeDetail.readTimeout))
      let detail = Self.describe(element.e)
      // What is not logged is not looked for either.
      guard ChangeDetail.logs(kind, of: detail) else { return ChangeRead(detail: detail) }
      return ChangeRead(detail: detail, placed: !kind.appWide && inTime() ? Self.window(of: element.e) : nil)
    })
    for (pid, wait) in again { readAgain(pid, after: wait) }
  }

  /// Reads where an app's keyboard is and hands that to the log, which says when to read again.
  private func sample(_ pid: pid_t) {
    guard let o = observed[pid] else { return }
    readAgain(pid, after: changes.keyboard(pid: pid, Self.keyboard(o.keys)))
  }

  /// One read is waited for at a time, for each app. A wait that is asked for while one runs is not lost: the read
  /// that ends the running one is told how long is left.
  private func readAgain(_ pid: pid_t, after wait: TimeInterval?) {
    guard let wait, let o = observed[pid] else { return }
    let now = ProcessInfo.processInfo.systemUptime
    guard o.again <= now else { return }
    o.again = now + wait
    queue.asyncAfter(deadline: .now() + wait) { [weak self] in
      guard let self, let o = self.observed[pid] else { return }
      o.again = 0
      self.sample(pid)
    }
  }

  /// Where an app's keyboard is: which element it names as having it, and that element's role. A value is never
  /// asked for, and nothing is set.
  private static func keyboard(_ app: AXUIElement) -> ChangeKeyboard {
    var value: AnyObject?
    let code = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value).rawValue
    return ChangeKeyboard.of(FocusReading.read(code: code, element: AX.element(value).map(El.init))) { element in
      AXUIElementSetMessagingTimeout(element.e, Float(ChangeDetail.readTimeout))
      return describe(element.e)
    }
  }

  /// Role and label, in one call. A value is never asked for.
  private static func describe(_ element: AXUIElement) -> ChangeDetail? {
    var out: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, attributes, [], &out) == .success,
          let values = out as? [AnyObject], values.count == ChangeDetail.readAttributes.count else { return nil }
    func text(_ i: Int) -> String? { values[i] as? String }
    return ChangeDetail.of(role: text(0), subrole: text(1), title: text(2), description: text(3))
  }

  /// The window an element is in: the one its sheet, popover or dialog belongs to, when it is in one of those.
  private static func window(of element: AXUIElement) -> UInt32? {
    guard let holder = AX.element(AX.attr(element, kAXWindowAttribute)) else { return AX.windowID(element) }
    AXUIElementSetMessagingTimeout(holder, Float(ChangeDetail.readTimeout))
    return AX.owningWindowID(holder)
  }

  // MARK: the observers' thread

  private func startThread() {
    guard runLoop == nil else { return }
    let ready = DispatchSemaphore(value: 0)
    let thread = Thread { [self] in
      runLoop = CFRunLoopGetCurrent()
      // A source that never fires keeps the loop running while no app is observed.
      var context = CFRunLoopSourceContext()
      CFRunLoopAddSource(CFRunLoopGetCurrent(), CFRunLoopSourceCreate(nil, 0, &context), .defaultMode)
      ready.signal()
      CFRunLoopRun()
    }
    thread.name = "clara-screen.axwatch"
    thread.start()
    ready.wait()
  }

  /// Called on the observers' thread for every notification. No accessibility call is made here.
  private static let heard: AXObserverCallback = { _, element, name, context in
    guard let context else { return }
    AXWatch.shared?.count(tag: Int(bitPattern: context), element: element, name: name as String)
  }

  private func count(tag: Int, element: AXUIElement, name: String) {
    let at = ProcessInfo.processInfo.systemUptime
    let wait = lock.withLock { () -> TimeInterval? in
      guard let t = tags[tag], let kind = ChangeKind.of(notification: name, onWindow: t.window != nil) else { return nil }
      let first = intake.note(pid: t.pid, window: t.window, kind: kind, element: t.window == nil ? El(e: element) : nil, at: at)
      // The first after a gap in notifications is drained at once; one that follows a drain waits out the merge window.
      return first ? max(0, lastDrain + ChangeLog.mergeWindow - at) : nil
    }
    if let wait { queue.asyncAfter(deadline: .now() + wait) { [weak self] in self?.drain() } }
  }
}
