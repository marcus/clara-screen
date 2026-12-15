import CoreGraphics
import XCTest
@testable import ScreenCore

/// A stop and a step of the live pointer on threads of their own, as in the helper. A step runs on a worker. The
/// stop key and the person's Stop on an agent are handled on the main thread, and that is also where the platform
/// asks which app is in front and brings one forward, so a worker that asks waits for the main thread. A queue
/// stands in for the main thread here: a stop runs on it, and what the fake platform does on the main thread waits
/// for it. Were a stop to need a lock that a waiting step holds, the stop would wait for the step and the step for
/// the stop. Neither would return, and the test fails at its time limit.
final class PointerStopTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  var t = Date(timeIntervalSince1970: 3_000_000)
  let clara = Agent(id: "a1", name: "Clara", colour: "#0a0")

  /// The main thread, stood in for. What runs on it runs in turn, as on the real one.
  let mainThread = DispatchQueue(label: "PointerStopTests.mainThread")
  private static let onMainThread = DispatchSpecificKey<Bool>()
  /// What a test does, once, as a worker reaches a call on the main thread, before the worker waits there. `after`:
  /// only once the platform's log has that line.
  private var hook: (after: String?, then: () -> Void)?
  private let hookLock = NSLock()
  /// How long a stop or a step may take before it counts as waiting for ever.
  let limit = DispatchTimeInterval.seconds(5)
  static let waitsForEver = "the stop and the step wait for each other: the stop for a lock that the step holds, and the step for the main thread, where the stop is handled"

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t }
    runner.spawn = { _ in }
    runner.promptsForForeground = false
    try! runner.setForegroundLease(fg())
    hook = nil
    mainThread.setSpecific(key: Self.onMainThread, value: true)
    mac.onMainThread = { [unowned self] in
      // On the main thread the call is made where it is. From a worker it waits for the main thread.
      guard DispatchQueue.getSpecific(key: Self.onMainThread) != true else { return }
      let then: (() -> Void)? = hookLock.withLock {
        guard let h = hook, h.after.map({ mac.log.contains($0) }) ?? true else { return nil }
        hook = nil
        return h.then
      }
      then?()
      mainThread.sync {}
    }
  }

  func fg(_ id: String = "F") -> Lease { Lease(id: id, agent: clara, window: nil, expires: t.addingTimeInterval(600)) }
  func step(_ x: Double, _ y: Double, left: Bool = false) throws -> JSON {
    try runner.pointerStep(lease: "F", window: 7, x: x, y: y, left: left, right: false)
  }
  /// The mouse events posted so far, as kind and button, and where each went.
  var kinds: [String] { mac.posted.compactMap { if case let .mouse(k, b, _, _, _, _) = $0 { return "\(k)-\(b)" }; return nil } }
  var points: [CGPoint] { mac.posted.compactMap { if case let .mouse(_, _, g, _, _, _) = $0 { return g }; return nil } }

  /// `then`, once: as a worker next reaches a call on the main thread, before it waits there. With `after`, the
  /// first such call once the platform's log has that line.
  func atTheMainThread(after logged: String? = nil, _ then: @escaping () -> Void) {
    hookLock.withLock { hook = (logged, then) }
  }
  /// How a call on a thread of its own ended.
  final class Outcome<T> {
    var reply: T?
    var refusal: ScreenError?
    let done = DispatchSemaphore(value: 0)
    /// Whether it is done within `limit`. May be asked again.
    func isDone(within limit: DispatchTimeInterval) -> Bool {
      guard done.wait(timeout: .now() + limit) == .success else { return false }
      done.signal()
      return true
    }
  }
  /// `body` on a worker thread, as the helper runs a request.
  func onAWorker<T>(_ body: @escaping () throws -> T) -> Outcome<T> {
    let o = Outcome<T>()
    Thread.detachNewThread {
      do { o.reply = try body() } catch { o.refusal = error as? ScreenError }
      o.done.signal()
    }
    return o
  }
  /// The stop key, as the helper handles it: the leases end, then the runner lets every button go.
  func stopKey() { _ = leases.stop(); runner.foregroundStopped() }
  /// Stop on the agent's pill, as the helper handles it: the agent's leases end, and the foreground's is handed
  /// back. Answers what its end said of the front.
  func stopOnThePill() -> ForegroundHandback {
    var said = ForegroundHandback()
    let gone = leases.stop(agent: clara.id) { _ in }
    runner.revokeForegroundGrant(agent: clara.id)
    for l in gone where l.foreground { said = runner.foregroundHandback(l) }
    return said
  }
  /// A stop on the main thread, begun now and not waited for. What it answers is read once it is done.
  func onTheMainThread<T>(_ stop: @escaping () -> T) -> Outcome<T> {
    let o = Outcome<T>()
    mainThread.async { o.reply = stop(); o.done.signal() }
    return o
  }

  // MARK: a stop that comes while a step waits for the main thread

  func testTheStopKeyAsAStepFirstLooksAtTheFrontDoesNotWaitForTheStep() {
    var stopped: Outcome<Void>?
    // The step asks which app is in front, and the stop key is handled before the main thread gets to answer.
    atTheMainThread { [unowned self] in stopped = onTheMainThread { [unowned self] in stopKey() } }
    let pressed = onAWorker { [unowned self] in try step(10, 10, left: true) }
    guard pressed.isDone(within: limit), stopped?.isDone(within: limit) == true else { return XCTFail(Self.waitsForEver) }
    XCTAssertEqual(pressed.refusal?.code, .stopped, "the step is refused as the stop it met")
    XCTAssertTrue(mac.posted.isEmpty, "nothing was pressed, and the pointer was not moved")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") }, "nothing was brought forward after the stop")
    XCTAssertEqual(mac.front, 100)
    XCTAssertNil(runner.releasePointer(forLease: "F"), "the stop let the pointer go, and the step opened none again")
  }

  func testTheStopKeyAsAStepLooksAgainBeforeAPressHoldsThePress() throws {
    _ = try step(10, 10)   // the window is in front, and the pointer is open
    var stopped: Outcome<Void>?
    // A press looks at the front again first: the stop key is handled while it waits to be told.
    atTheMainThread { [unowned self] in stopped = onTheMainThread { [unowned self] in stopKey() } }
    let pressed = onAWorker { [unowned self] in try step(20, 20, left: true) }
    guard pressed.isDone(within: limit), stopped?.isDone(within: limit) == true else { return XCTFail(Self.waitsForEver) }
    XCTAssertEqual(pressed.refusal?.code, .stopped, "the step is refused as the stop it met")
    XCTAssertEqual(kinds, ["move-left"], "the first step's move, and no press after the stop")
    XCTAssertNil(runner.releasePointer(forLease: "F"), "the stop let the pointer go, and the step opened none again")
  }

  func testAStopOnTheAgentAsAStepRaisesItsWindowDoesNotWaitForTheStep() {
    var stopped: Outcome<ForegroundHandback>?
    // The step has asked its app forward and waits to be told that it came: the person presses Stop on the pill.
    atTheMainThread(after: "activate 200") { [unowned self] in
      stopped = onTheMainThread { [unowned self] in stopOnThePill() }
    }
    let pressed = onAWorker { [unowned self] in try step(10, 10, left: true) }
    guard pressed.isDone(within: limit), stopped?.isDone(within: limit) == true else { return XCTFail(Self.waitsForEver) }
    XCTAssertEqual(stopped?.reply, ForegroundHandback(), "the lease's end hands nothing back under a window that is on its way, and says nothing of the front")
    let e = pressed.refusal
    XCTAssertEqual(e?.code, .notLeased)
    XCTAssertTrue(mac.posted.isEmpty, "nothing was sent to the app that came forward")
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, true, "the step says that its window came forward")
    XCTAssertEqual(e?.extra["focus_restored"] as? Bool, true, "and that it handed the front back")
    XCTAssertNil(e?.extra["focus_note"])
    XCTAssertEqual(mac.front, 100, "the app the person was in is in front again")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }, ["activate 200", "activate 100"])
    XCTAssertNil(runner.releasePointer(forLease: "F"), "no pointer is left")
  }

  // MARK: a button that is down

  func testAStopThatComesAsAStepPressesLetsTheButtonGoOnceTheStepIsDone() throws {
    for byKey in [true, false] {
      setUp()
      let what = byKey ? "the stop key" : "Stop on the agent"
      _ = try step(10, 10)   // the window is in front, and the pointer is open
      var stopped: Outcome<Void>?
      mac.onPost = { [unowned self] e in
        guard case .mouse(.down, _, _, _, _, _) = e else { return }
        mac.onPost = nil
        let stop = onTheMainThread { [unowned self] () -> Void in
          if byKey { stopKey() } else { _ = stopOnThePill() }
        }
        // The stop waits for the step to be done with its events. Were it through before the step has noted the
        // button, it would find none to let go, and the button would stay down after the stop.
        _ = stop.isDone(within: .milliseconds(300))
        stopped = stop
      }
      let pressed = onAWorker { [unowned self] in try step(20, 20, left: true) }
      guard pressed.isDone(within: limit), stopped?.isDone(within: limit) == true else { return XCTFail("\(what): \(Self.waitsForEver)") }
      XCTAssertNil(pressed.refusal, "\(what): the step had its lease as it pressed")
      XCTAssertEqual(Array(kinds.suffix(2)), ["down-left", "up-left"], "\(what) lets go of the button that the step pressed")
      XCTAssertEqual(points.last, CGPoint(x: 120, y: 120), "\(what): where it went down")
      XCTAssertNil(runner.releasePointer(forLease: "F"), "\(what): no pointer is left, and no button with it")
    }
  }

  func testAStepPostsUnderThePointersLockAndLooksAtTheFrontWithoutIt() throws {
    // A stop waits for the lock that a step's events go out under, so that it finds the buttons as the step left
    // them. The step's look at the front waits for the main thread, and holds no lock that a stop takes.
    var posts: [Bool] = [], looks: [Bool] = []
    mac.onPost = { _ in posts.append(StopLock.heldHere) }
    atTheMainThread { looks.append(StopLock.heldHere) }
    _ = try step(10, 10, left: true)
    XCTAssertEqual(posts, [true, true], "the move and the press")
    XCTAssertEqual(looks, [false], "the first look at the front")
  }

  // MARK: a pointer let go while its step looks at the front

  func testAReleaseAsAStepLooksAtTheFrontLeavesThePointerReleased() throws {
    _ = try step(10, 10)   // the window is in front, and the pointer is open
    var release: Outcome<Bool>?
    // The caller's pointer_release, which the helper answers on a thread of its own, while a press of the same
    // caller waits to be told which app is in front.
    atTheMainThread { [unowned self] in
      let r = onAWorker { [unowned self] in runner.releasePointer(forLease: "F") != nil }
      _ = r.isDone(within: .seconds(2))
      release = r
    }
    let pressed = onAWorker { [unowned self] in try step(20, 20, left: true) }
    guard pressed.isDone(within: limit), release?.isDone(within: limit) == true else { return XCTFail("the step or the release did not return") }
    XCTAssertEqual(release?.reply, true, "the release found the pointer")
    let e = pressed.refusal
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.detail, "the pointer was released while this step was under way; nothing was sent")
    XCTAssertEqual(e?.retryable, true, "the same step can be sent again, and opens a pointer of its own")
    XCTAssertEqual(kinds, ["move-left"], "the first step's move, and no press after the release")
    XCTAssertNil(runner.releasePointer(forLease: "F"), "the step opened no pointer again")
    XCTAssertEqual(try step(20, 20, left: true)["left"] as? Bool, true, "sent again, it presses")
  }

  func testALeaseThatEndedAndBeganAgainAsAStepRaisedItsWindowHasTheFront() throws {
    var ended: Outcome<ForegroundHandback>?
    // The step has asked its app forward. Its lease ends and the same caller takes it again before the app has come.
    atTheMainThread(after: "activate 200") { [unowned self] in
      let e = onAWorker { [unowned self] () throws -> ForegroundHandback in
        guard let l = leases.clear("F") else { throw ScreenError(.notLeased) }
        let said = runner.foregroundHandback(l)
        _ = try runner.setForegroundLease(fg())
        return said
      }
      _ = e.isDone(within: .seconds(2))
      ended = e
    }
    let pressed = onAWorker { [unowned self] in try step(10, 10, left: true) }
    guard pressed.isDone(within: limit), ended?.isDone(within: limit) == true else { return XCTFail("the step or the end of its lease did not return") }
    XCTAssertEqual(ended?.reply, ForegroundHandback(), "the lease's end hands nothing back under a window that is on its way")
    let e = pressed.refusal
    XCTAssertEqual(e?.code, .failed, "the pointer went with the lease that ended, and the step sends nothing without it")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertNil(e?.extra["took_focus"], "the lease that began meanwhile has the front, and says so as it ends")
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(leases.clear("F").map { runner.foregroundHandback($0) }, ForegroundHandback(restored: true))
    XCTAssertEqual(mac.front, 100, "the app the person was in before the step")
  }

  // MARK: steps in turn

  func testAStepWaitsForTheStepBeforeItToBeDone() {
    var second: Outcome<JSON>?
    // The first step has asked its app forward, which takes a moment. A press comes meanwhile.
    atTheMainThread(after: "activate 200") { [unowned self] in
      let came = DispatchSemaphore(value: 0)
      let press = onAWorker { [unowned self] () throws -> JSON in came.signal(); return try step(30, 30, left: true) }
      _ = came.wait(timeout: .now() + limit)
      // Were the press not held, it would be sent now, before the first step has moved the pointer.
      _ = press.isDone(within: .milliseconds(500))
      second = press
    }
    let first = onAWorker { [unowned self] in try step(10, 10) }
    guard first.isDone(within: limit), let second, second.isDone(within: limit) else { return XCTFail("the steps did not return") }
    XCTAssertNil(first.refusal); XCTAssertNil(second.refusal)
    XCTAssertEqual(kinds, ["move-left", "move-left", "down-left"], "the first step's move, then the press")
    XCTAssertEqual(points, [CGPoint(x: 110, y: 110), CGPoint(x: 130, y: 130), CGPoint(x: 130, y: 130)])
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }, ["activate 200"], "the window came forward once")
  }

  // MARK: the rule

  func testAThreadKnowsWhetherItHoldsALockThatAStopTakes() {
    let lock = StopLock(), again = StopLock(recursive: true)
    XCTAssertFalse(StopLock.heldHere)
    lock.withLock {
      XCTAssertTrue(StopLock.heldHere)
      again.withLock { again.withLock { XCTAssertTrue(StopLock.heldHere) } }
      XCTAssertTrue(StopLock.heldHere, "still under the first")
      let other = onAWorker { StopLock.heldHere }
      XCTAssertTrue(other.isDone(within: limit))
      XCTAssertEqual(other.reply, false, "another thread holds none")
    }
    XCTAssertFalse(StopLock.heldHere)
    XCTAssertThrowsError(try lock.withLock { () throws -> Void in throw ScreenError(.failed) })
    XCTAssertFalse(StopLock.heldHere, "a lock that a throw left is let go")
  }

  func testTheLocksThatAStopTakesKnowTheirHolder() {
    // The stop key and a Stop on an agent take these three: the lease table's, the foreground holds' and the live
    // pointer's. Each is of the kind that the fake platform refuses a call on the main thread under.
    func lock(_ name: String, of object: Any) -> Any? { Mirror(reflecting: object).children.first { $0.label == name }?.value }
    XCTAssertTrue(lock("lock", of: leases!) is StopLock, "the lease table's")
    XCTAssertTrue(lock("foregroundLock", of: runner!) is StopLock, "the foreground holds'")
    XCTAssertTrue(lock("pointerLock", of: runner!) is StopLock, "the live pointer's")
  }

  func testTheFakeRefusesWhatWaitsForTheMainThreadUnderALockThatAStopTakes() {
    var refused: [String] = []
    mac.refuses = { refused.append($0) }
    let w = mac.windows[7]!
    func calls() {
      _ = mac.focusedPid()
      _ = mac.keyboardFocusPid()
      _ = mac.activate(pid: 200)
      mac.glide(agent: clara, window: w, to: nil, label: "")
      _ = mac.requestForegroundApproval(agent: clara, reason: nil, timeout: 1)
    }
    calls()
    XCTAssertTrue(refused.isEmpty, "with no such lock held, every one is made")
    StopLock().withLock { calls() }
    XCTAssertEqual(refused.count, 5, "under one, every one is refused")
    XCTAssertTrue(refused.allSatisfy { $0.contains("a lock that a stop takes") })
    XCTAssertEqual(refused.first?.hasPrefix("focusedPid waits for the main thread"), true)
  }
}
