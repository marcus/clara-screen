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
}
