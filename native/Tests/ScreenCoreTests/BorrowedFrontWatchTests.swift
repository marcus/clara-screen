import XCTest
@testable import ScreenCore

/// The watch after an act that borrowed the front (`borrowFocus`) under its caller's own foreground lease, and the
/// rule by which a borrowed front goes back under that lease (`LeaseTable.canReturnFocus`).
final class BorrowedFrontWatchTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  var clock = Date(timeIntervalSince1970: 2_000_000)
  let clara = Agent(name: "clara", colour: "#0a0")
  let doc = Agent(name: "doc", colour: "#00a")
  var held: [() -> Void] = []
  var late: [JSON] = []

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress", "AXShowMenu"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    clock = t0
    runner.now = { [unowned self] in clock }
    held = []
    late = []
    runner.spawn = { [unowned self] in held.append($0) }
    runner.onLateFocus = { [unowned self] in late.append($0) }
    try! leases.set(window, client: "one", now: t0)
  }

  /// The caller's window lease, through the connection "one".
  var window: Lease { Lease(id: "L", agent: clara, window: 7, expires: t0.addingTimeInterval(60)) }

  /// A foreground lease: the caller's own by default, its agent's through its connection.
  @discardableResult
  func hold(_ id: String = "F", agent: Agent? = nil, client: String = "one", for seconds: TimeInterval = 60) throws -> Lease {
    let l = Lease(id: id, agent: agent ?? clara, window: nil, expires: clock.addingTimeInterval(seconds))
    try runner.setForegroundLease(l, prompt: false, client: client)
    return l
  }

  /// The end of a foreground lease, as its caller gives it back: what the helper says of the front.
  func end(_ l: Lease) -> ForegroundHandback {
    _ = leases.clear(l.id)
    return runner.foregroundHandback(l)
  }

  /// A click by ref on the window behind the others, which may borrow the front or may not.
  @discardableResult
  func click(borrow: Bool = true) throws -> JSON {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    var a = ActRequest(op: .click, window: 7)
    a.lease = "L"; a.target = .ref(runner.refs.ref(for: "ok", window: 7)); a.borrowFocus = borrow
    return try sentChecked(runner, mac, a)
  }

  /// Runs the act's watch, which the test holds. The act's app comes forward right before the look `look`, and
  /// `each` hears of every pause. Answers how many pauses the watch made.
  @discardableResult
  func watch(comesForwardAt look: Int? = nil, _ each: ((Int) -> Void)? = nil) -> Int {
    var pauses = 0
    mac.onPause = { [unowned self] in
      pauses += 1
      if pauses == look { mac.front = 200 }
      each?(pauses)
    }
    held.removeFirst()()
    mac.onPause = nil
    return pauses
  }

  var activations: [String] { mac.log.filter { $0.hasPrefix("activate") } }

  /// The app came forward and the watch did nothing about it: it ended at its first look, nothing was brought
  /// forward and nothing was told.
  func assertLeftInFront(_ pauses: Int, _ why: String, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(pauses, 1, "\(why): the watch ends at its first look", file: file, line: line)
    XCTAssertEqual(mac.front, 200, "\(why): the app stays in front", file: file, line: line)
    XCTAssertEqual(activations, [], "\(why): nothing is brought forward", file: file, line: line)
    XCTAssertTrue(late.isEmpty, "\(why): nothing is told", file: file, line: line)
  }

  // MARK: the watch under its caller's own lease

  func testAnAppThatComesForwardAfterAnActBorrowedTheFrontUnderItsCallersOwnLeaseIsPutBackAndTold() throws {
    try hold()
    let r = try click()
    XCTAssertEqual(r["took_focus"] as? Bool, false, "nothing had come forward by the reply")
    XCTAssertEqual(held.count, 1)
    watch(comesForwardAt: 8)   // the app activates itself 0.8 s after the act
    XCTAssertEqual(mac.front, 100, "the app the person was in is in front again")
    XCTAssertEqual(activations, ["activate 100"])
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["event"] as? String, "took_focus")
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertEqual(late.first?["window"] as? Int, 7)
    XCTAssertEqual(late.first?["lease"] as? String, "L")
    XCTAssertNil(late.first?["note"])
    XCTAssertEqual(leases.foregroundLease?.id, "F", "the lease it went back under stands")
  }

  func testRecentReturnDoesNotPreventHandbackAfterABorrowedClickReplies() throws {
    try hold()
    leases.noteOpenInput(now: t0.addingTimeInterval(-0.4))
    let reply = try click()
    XCTAssertEqual(reply["took_focus"] as? Bool, false)
    clock = t0.addingTimeInterval(0.8)
    watch(comesForwardAt: 8)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertNil(late.first?["note"])
    XCTAssertEqual(leases.foregroundLease?.id, "F")
  }

  func testAForegroundLeaseThatIsToldOfAgainDoesNotEndTheWatchUnderIt() throws {
    let f = try hold()
    try click()
    XCTAssertEqual(try runner.setForegroundLease(f, prompt: false, client: "one").grant, .renewed)
    watch(comesForwardAt: 3)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
  }

  func testTheWatchGoesOnWhenItsLeaseEndsWithNoneAfterIt() throws {
    let f = try hold()
    try click()
    watch(comesForwardAt: 6) { [unowned self] pause in if pause == 3 { _ = end(f) } }
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(activations, ["activate 100"])
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
  }

  func testTheWatchGoesOnWhenItsCallerHasGivenTheWindowBack() throws {
    try hold()
    try click()
    _ = leases.clear("L")   // the window is given back, and the foreground lease stands
    watch(comesForwardAt: 4)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
  }

  func testAnAppThatDoesNotGoBackUnderTheLeaseIsToldAsLeftInFront() throws {
    try hold()
    try click()
    mac.activateWorks = false
    watch(comesForwardAt: 2)
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(late.count, 1, "told, with what became of the front")
    XCTAssertEqual(late.first?["restored"] as? Bool, false)
  }

  func testThePersonsSwitchLeavesTheAppInFrontUnderTheLeaseAsWithoutOne() throws {
    try hold()
    try click()
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.5))   // a shortcut or a swipe of the person's may explain it
    watch(comesForwardAt: 2)
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(activations, [])
    XCTAssertEqual(late.first?["restored"] as? Bool, false)
    XCTAssertEqual(late.first?["user_input"] as? Bool, true)
  }

  // MARK: where nothing is brought forward, as before

  func testOnlyAnActThatBorrowedTheFrontIsWatchedUnderItsCallersOwnLease() throws {
    try hold()
    try click(borrow: false)
    assertLeftInFront(watch(comesForwardAt: 1), "an act that did not borrow")
  }

  func testNothingIsBroughtForwardAfterAStop() throws {
    try hold()
    try click()
    _ = leases.stop()
    assertLeftInFront(watch(comesForwardAt: 1), "after a stop")
  }

  func testNothingIsBroughtForwardUnderALockedScreen() throws {
    try hold()
    try click()
    mac.locked = true
    assertLeftInFront(watch(comesForwardAt: 1), "under a locked screen")
  }

  func testNothingIsBroughtForwardOnceTheLeaseHasRunOut() throws {
    try hold(for: 1)
    try click()
    clock = t0.addingTimeInterval(1)   // its last moment has come, and nobody has ended it yet
    XCTAssertEqual(leases.foregroundLease?.id, "F")
    assertLeftInFront(watch(comesForwardAt: 1), "under a lease that ran out")
  }

  func testNothingIsBroughtForwardUnderALeaseThatIsAnotherAgentsByNow() throws {
    try hold()
    try click()
    // The same lease id, set again for another agent: a lease id is its holder's proof, whoever holds it now.
    try leases.set(Lease(id: "F", agent: doc, window: nil, expires: t0.addingTimeInterval(60)), client: "one", now: t0)
    assertLeftInFront(watch(comesForwardAt: 1), "under a lease that another agent holds by now")
  }

  func testNothingIsBroughtForwardUnderAnotherLeaseThanTheOneTheActBorrowedUnder() throws {
    let f = try hold()
    try click()
    _ = end(f)
    // Set in the table and not through the runner, which ends every watch as a lease begins: the look itself is asked.
    try leases.set(Lease(id: "G", agent: clara, window: nil, expires: t0.addingTimeInterval(60)), client: "one", now: t0)
    assertLeftInFront(watch(comesForwardAt: 1), "under another lease of the same caller")
  }

  func testAnActIsNotWatchedUnderALeaseThatBeganWhileItRan() throws {
    let f = try hold()
    mac.onPerform = { [unowned self] _ in
      // The lease the act began under ends and its caller takes another. Nothing has come forward by the reply.
      _ = end(f)
      _ = try! hold("G")
    }
    try click()
    mac.onPerform = nil
    assertLeftInFront(watch(comesForwardAt: 1), "under a lease that began while the act ran")
  }

  func testAnActUnderAnotherCallersLeaseIsNotWatchedUnderIt() throws {
    for other in ["another agent", "the same agent's name through another connection"] {
      setUp()
      try hold(agent: other == "another agent" ? doc : clara, client: "two")
      // Each case holds in one of two ways, by how an act that may borrow the front is asked for its lease. Asked
      // as input behind, it goes, and it is not watched under a lease that is not its caller's own. Asked as input
      // in front, which needs the foreground lease of its own agent, and of its own connection where the table
      // asks for that, it is refused before anything is pressed or posted: nothing comes forward, and there is no
      // watch. Nothing else passes.
      do {
        try click()
      } catch let refused as ScreenError where refused.code == .notLeased {
        XCTAssertTrue(refused.detail.hasPrefix("foreground input needs the foreground lease"), "\(other): \(refused.detail)")
        XCTAssertEqual(refused.extra["input_sent"] as? Bool, false, other)
        XCTAssertFalse(mac.log.contains { $0.hasSuffix(" AXPress") }, "\(other): nothing was pressed")
        XCTAssertTrue(mac.posted.isEmpty, "\(other): nothing was posted")
        XCTAssertEqual(mac.front, 100, "\(other): the front is as it was")
        XCTAssertTrue(held.isEmpty, "\(other): no watch")
        continue
      }
      XCTAssertTrue(mac.log.contains("perform ok AXPress"), "\(other): the act went")
      assertLeftInFront(watch(comesForwardAt: 1), other)
    }
  }

  // MARK: what ends the watch, and who answers for the front then

  func testALeaseThatBeginsAnewTakesTheWatchOverAndHandsBackAsItEnds() throws {
    let f = try hold()
    try click()
    _ = end(f)
    let again = try hold()   // the same id, and a lease that begins: every watch ends, and it takes over what they owed
    XCTAssertEqual(watch(comesForwardAt: 1), 1, "the watch has ended")
    XCTAssertTrue(late.isEmpty, "the lease answers for the front, not the watch")
    XCTAssertEqual(activations, [])
    let back = end(again)
    XCTAssertEqual(back.restored, true)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(activations, ["activate 100"])
  }

  func testALeaseToldOfAgainThatTheRunnerKeptNothingOfTakesTheWatchOverAsOneThatBegins() throws {
    // Set in the table and not through the runner, which keeps nothing of it then: no hold of its own that stood.
    let f = Lease(id: "F", agent: clara, window: nil, expires: t0.addingTimeInterval(60))
    try leases.set(f, client: "one", now: t0)
    try click()
    XCTAssertEqual(try runner.setForegroundLease(f, prompt: false, client: "one").grant, .renewed)
    XCTAssertEqual(watch(comesForwardAt: 1), 1, "the watch has ended: what it owed went to the hold that begins")
    XCTAssertTrue(late.isEmpty, "the hold answers for the front, and the watch does not as well")
    XCTAssertEqual(activations, [])
    XCTAssertEqual(end(f).restored, true)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(activations, ["activate 100"])
  }

  /// A second window of the caller's, in the app that is in front.
  private func secondWindowInFront() throws {
    mac.windows[8] = WindowInfo(id: 8, pid: 300, bundle: "com.example.other", app: "Other", frame: CGRect(x: 800, y: 100, width: 300, height: 300))
    try leases.set(Lease(id: "M", agent: clara, window: 8, expires: t0.addingTimeInterval(60)), client: "one", now: t0)
    mac.front = 300
  }

  /// An act in front on the second window, which is in front as it stands: the act brings nothing forward.
  private func clickInFront() throws {
    mac.keyWindow = 8
    var a = ActRequest(op: .click, window: 8)
    a.lease = "M"; a.target = .point(CGPoint(x: 50, y: 50)); a.method = .foreground
    _ = try sentChecked(runner, mac, a)
  }

  func testAnActInFrontEndsTheWatchAndItsLeaseHandsBackWhatTheWatchStillOwed() throws {
    try secondWindowInFront()
    let f = try hold()
    try click()
    try clickInFront()
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(watch(comesForwardAt: 1), 1, "an act in front ends every watch")
    XCTAssertTrue(late.isEmpty)
    XCTAssertEqual(activations, [], "nothing is brought forward while the lease stands")
    let back = end(f)
    XCTAssertEqual(back.restored, true, "the lease took over what the watch owed, and hands back as it ends")
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(activations, ["activate 300"])
  }

  func testAnActInFrontLeavesNothingToTheLeaseForAnActThatDidNotBorrow() throws {
    try secondWindowInFront()
    let f = try hold()
    try click(borrow: false)
    try clickInFront()
    XCTAssertEqual(watch(comesForwardAt: 1), 1)
    let back = end(f)
    XCTAssertNil(back.restored, "nothing was owed under the lease, as before")
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(activations, [])
  }

  /// A step of the live pointer in front, which moves and presses nothing.
  private func pointerMoves(in window: UInt32) throws {
    _ = try runner.pointerStep(lease: "F", window: window, x: 50, y: 50, left: false, right: false)
  }

  func testAStepOfTheLivePointerEndsTheWatchAndItsLeaseHandsBackWhatTheWatchStillOwed() throws {
    try secondWindowInFront()
    let f = try hold()
    try click()
    mac.keyWindow = 8
    try pointerMoves(in: 8)   // its window is in front as it stands, so nothing is brought forward
    XCTAssertEqual(watch(comesForwardAt: 1), 1, "a step that asks its window forward ends the watch under the lease")
    XCTAssertTrue(late.isEmpty)
    XCTAssertEqual(activations, [], "nothing is brought forward while the lease stands")
    XCTAssertEqual(end(f).restored, true, "the lease took over what the watch owed, and hands back as it ends")
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(activations, ["activate 300"])
  }

  func testAStepOfTheLivePointerThatBringsTheWatchedAppForwardIsNotPutBehind() throws {
    let f = try hold()
    try click()
    try pointerMoves(in: 7)   // the window the act went to is asked forward, on purpose
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(watch(), 1, "the watch has ended: its app is in front on purpose now")
    XCTAssertEqual(mac.front, 200, "and it stays there")
    XCTAssertTrue(late.isEmpty)
    XCTAssertEqual(activations, ["activate 200"])
    XCTAssertEqual(end(f).restored, true, "the lease hands back as it ends, as after any window it brought forward")
    XCTAssertEqual(mac.front, 100)
  }

  func testAStepOfTheLivePointerLeavesToItsLeaseOnlyTheWatchesThatWentOnUnderIt() throws {
    try secondWindowInFront()
    let f = try hold()
    try click(borrow: false)   // its watch is under no lease, and ends at its first look
    mac.keyWindow = 8
    try pointerMoves(in: 8)
    XCTAssertEqual(watch(comesForwardAt: 1), 1)
    XCTAssertNil(end(f).restored, "nothing was owed under the lease")
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(activations, [])
  }

  // MARK: the act's own hand-back under a foreground lease

  func testOnlyAnActThatMayBorrowTheFrontHandsItBackUnderItsCallersOwnLease() throws {
    for borrow in [true, false] {
      setUp()
      try hold()
      mac.onPerform = { [unowned self] _ in mac.front = 200 }   // the press brings its app forward while the act runs
      let r = try click(borrow: borrow)
      XCTAssertEqual(r["took_focus"] as? Bool, true, "borrow \(borrow)")
      XCTAssertEqual(r["focus_restored"] as? Bool, borrow, "borrow \(borrow)")
      XCTAssertEqual(mac.front, borrow ? 100 : 200, "borrow \(borrow)")
      XCTAssertEqual(activations, borrow ? ["activate 100"] : [], "borrow \(borrow)")
    }
  }

  func testABorrowedFrontIsNotHandedBackUnderALeaseThatBeganWhileItsActRan() throws {
    let f = try hold()
    mac.onPerform = { [unowned self] _ in
      mac.front = 200
      // The lease the act began under ends, and its caller takes another: not the one the front was borrowed under.
      _ = end(f)
      _ = try! hold("G")
    }
    let r = try click()
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, false)
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(activations, [])
  }

  // MARK: the rule (LeaseTable.canReturnFocus)

  func testABorrowedFrontGoesBackOnlyUnderTheLeaseThatStoodAsItsActBegan() throws {
    XCTAssertTrue(leases.canReturnFocus(for: window, borrowingUnder: nil, now: t0), "no foreground lease stands")
    XCTAssertTrue(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0), "the one it began under has ended, and none stands")
    try hold()
    XCTAssertTrue(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0))
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: nil, now: t0), "an act that began under none, or may not borrow")
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: "G", now: t0), "another one than it began under")
  }

  func testABorrowedFrontDoesNotGoBackUnderALeaseThatRanOut() throws {
    try hold(for: 1)
    XCTAssertTrue(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0.addingTimeInterval(0.9)))
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0.addingTimeInterval(1)), "at its last moment")
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0.addingTimeInterval(2)))
  }

  func testABorrowedFrontDoesNotGoBackUnderAnotherAgentsLease() throws {
    // Through the same connection, so that the agent alone differs.
    try hold(agent: doc)
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0))
  }

  func testABorrowedFrontDoesNotGoBackForAWindowLeaseThatIsNotItsAgentsAnyMore() throws {
    try hold()
    XCTAssertTrue(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0))
    // The window's lease id is another agent's by now, through the same connection.
    try leases.set(Lease(id: "L", agent: doc, window: 7, expires: t0.addingTimeInterval(60)), client: "one", now: t0)
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0))
    _ = leases.clear("L")
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0), "and for one that has ended")
  }

  func testABorrowedFrontDoesNotGoBackAfterAStop() throws {
    try hold()
    _ = leases.stop()
    XCTAssertNil(leases.foregroundLease, "a stop ends the leases")
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: "F", now: t0))
    XCTAssertFalse(leases.canReturnFocus(for: window, borrowingUnder: nil, now: t0), "also with no foreground lease left")
  }
}
