import XCTest
@testable import ScreenCore

final class Round9CursorFinderTests: XCTestCase {
  let mac = FakeMac()
  let leases = LeaseTable()
  lazy var runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())

  private func prepareFinder() throws {
    let agent = Agent(name: "agent", colour: "")
    try leases.set(Lease(id: "foreground", agent: agent, window: nil, expires: .distantFuture))
    try leases.set(Lease(id: "window", agent: agent, window: 7, expires: .distantFuture))
    mac.front = 200
    mac.keyWindow = nil
    mac.raiseTakesKey = false
    for id: UInt32 in [7, 8, 9] {
      mac.windows[id] = WindowInfo(id: id, pid: mac.front, bundle: "com.apple.finder", app: "Finder",
                                   frame: CGRect(x: Int(id) * 500, y: 100, width: 400, height: 300))
    }
    mac.windows[9]?.minimized = true
    mac.frontToBack = [9, 7, 8]
  }

  private func sendReturn() throws {
    var keys = ActRequest(op: .keys, window: 7)
    keys.lease = "window"; keys.method = .foreground; keys.keys = try Keys.parseSequence("return")
    _ = try runner.act(keys)
  }

  func testFinderKeepsInlineRenameAcrossForegroundActionsWithoutAXKeyWindow() throws {
    try prepareFinder()
    try sendReturn()
    let afterReturn = mac.posted.count
    XCTAssertGreaterThan(afterReturn, 0)
    var type = ActRequest(op: .type, window: 7)
    type.lease = "window"; type.method = .foreground; type.text = "renamed"
    _ = try runner.act(type)
    XCTAssertGreaterThan(mac.posted.count, afterReturn)
    XCTAssertEqual(mac.cursorInterruptions, [false, false])
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate ") || $0.hasPrefix("raise ") })
  }

  func testFinderRaisesTargetBehindNonOverlappingSiblingWithoutAXKeyWindow() throws {
    try prepareFinder()
    mac.frontToBack = [8, 7]
    try sendReturn()
    XCTAssertTrue(mac.log.contains("raise 7"))
  }

  func testKnownKeySiblingOverridesWindowOrder() throws {
    try prepareFinder()
    mac.keyWindow = 8
    mac.raiseTakesKey = true
    try sendReturn()
    XCTAssertTrue(mac.log.contains("raise 7"))
  }

  func testHeaderWithNoSortEvidenceHasUnknownEffect() {
    for header in [ColumnHeaderState<String>(), ColumnHeaderState(rowText: [])] {
      XCTAssertEqual(header.effect(after: header), .unknown)
    }
  }

  func testLingerDefaultsAndLimits() {
    XCTAssertEqual(CursorPath.lingerSeconds(nil), 15)
    XCTAssertEqual(CursorPath.lingerSeconds(.nan), 15)
    XCTAssertEqual(CursorPath.lingerSeconds(-1), 0)
    XCTAssertEqual(CursorPath.lingerSeconds(0), 0)
    XCTAssertEqual(CursorPath.lingerSeconds(2.75), 2.75)
    XCTAssertEqual(CursorPath.lingerSeconds(200), 120)
  }

  func testReadsKeepOnlyAnExistingCursorAliveWithoutExtendingTheVerb() {
    var cursor = CursorActivity()
    cursor.touch(at: 0)
    XCTAssertEqual(cursor.phase, .hidden)
    cursor.begin()
    cursor.park(at: 1)
    cursor.touch(at: 2)
    XCTAssertEqual(cursor.advance(at: 2, linger: 15), 0.5)
    XCTAssertEqual(cursor.phase, .working)
    XCTAssertEqual(cursor.advance(at: 2.5, linger: 15), 14.5)
    XCTAssertEqual(cursor.phase, .idle)
    cursor.park(at: 3)  // lease cleared after the action finished
    cursor.touch(at: 13)
    XCTAssertEqual(cursor.advance(at: 18, linger: 15), 10)
    XCTAssertEqual(cursor.phase, .idle)
    XCTAssertNil(cursor.advance(at: 28, linger: 15))
    XCTAssertEqual(cursor.phase, .hidden)
    cursor.touch(at: 29)
    XCTAssertEqual(cursor.phase, .hidden)
  }

  func testNewActionSupersedesPendingIdleAndHideAndZeroLingerHidesOnCompletion() {
    var cursor = CursorActivity()
    cursor.begin()
    cursor.park(at: 0)
    XCTAssertEqual(cursor.advance(at: 0, linger: 1), 1)
    cursor.begin()
    cursor.touch(at: 1)
    XCTAssertNil(cursor.advance(at: 2, linger: 1))
    XCTAssertEqual(cursor.phase, .working)
    cursor.park(at: 3)
    XCTAssertNil(cursor.advance(at: 3, linger: 0))
    XCTAssertEqual(cursor.phase, .hidden)
  }

  func testStopHidesImmediatelyEvenIfReadsAndLeaseCleanupFollow() {
    var cursor = CursorActivity()
    cursor.begin()
    cursor.park(at: 0)
    XCTAssertEqual(cursor.advance(at: 0, linger: 120), 1.5)
    cursor.stop()
    XCTAssertEqual(cursor.phase, .hidden)
    cursor.touch(at: 1)
    cursor.park(at: 1)
    XCTAssertNil(cursor.advance(at: 1.5, linger: 120))
    XCTAssertEqual(cursor.phase, .hidden)
  }

  func testStopDuringAnActionBypassesLinger() throws {
    try prepareFinder()
    mac.onPost = { [leases] _ in _ = leases.stop() }
    assertTypingInterrupted(.stopped)
  }

  func testTakeoverDuringAnActionBypassesLinger() throws {
    try prepareFinder()
    mac.onPost = { [leases] _ in _ = leases.noteUserInput(window: 7, now: Date().addingTimeInterval(1)) }
    assertTypingInterrupted(.userActive)
  }

  private func assertTypingInterrupted(_ reason: ErrorCode) {
    var type = ActRequest(op: .type, window: 7)
    type.lease = "window"; type.method = .foreground; type.text = "ab"
    XCTAssertThrowsError(try runner.act(type)) { error in
      XCTAssertEqual((error as? ScreenError)?.code, reason)
    }
    XCTAssertEqual(mac.cursorInterruptions, [true])
  }
}
