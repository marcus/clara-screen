import XCTest
@testable import ScreenCore

final class Round7WindowTests: XCTestCase {
  let mac = FakeMac()
  let leases = LeaseTable()
  lazy var runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
  let before = CGRect(x: 10, y: 120, width: 600, height: 400)
  let displays = DisplayMap([
    Display(id: 1, frame: CGRect(x: 0, y: 0, width: 1500, height: 900), scale: 2, main: true),
    Display(id: 42, frame: CGRect(x: -3008, y: -200, width: 3008, height: 1600), scale: 1, main: false)
  ])
  override func setUpWithError() throws {
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "test", app: "Target", frame: before)
    try leases.set(Lease(id: "L", agent: Agent(name: "agent", colour: ""), window: 7, expires: Date().addingTimeInterval(60)))
  }

  func request(_ v: JSON) -> Request { Request(v.merging(["window": 7, "lease": "L"]) { value, _ in value }) }

  func testGlobalPlacementAndClampingUsePoints() throws {
    for (args, origin) in [(["x": -3004] as JSON, CGPoint(x: -3004, y: 120)),
                           (["display": "main"], CGPoint(x: 450, y: 250)),
                           (["display": "secondary"], CGPoint(x: -1804, y: 400)),
                           (["display": 42, "x": 100, "y": -400], CGPoint(x: -600, y: -200))] {
      mac.windows[7]?.frame = before
      let reply = try runner.windowFrame(request(args), displays: displays) { _, change in
        XCTAssertEqual(change, .position(origin))
        self.mac.windows[7]?.frame.origin = origin
      }
      XCTAssertEqual(parseRect(reply["before"]), before)
      XCTAssertEqual(parseRect(reply["after"]), CGRect(origin: origin, size: before.size))
      XCTAssertEqual(reply["moved"] as? Bool, true)
      XCTAssertEqual(reply["resized"] as? Bool, false)
      XCTAssertEqual(reply["matched"] as? Bool, true)
      XCTAssertEqual(reply["effect"] as? String, "changed")
    }
    XCTAssertEqual(mac.front, 100)
    XCTAssertTrue(mac.log.isEmpty)
  }

  func testCombinedResizeAndMoveReadBackAfterSettling() throws {
    var changes: [FrameWrite] = []
    let target = CGRect(x: -2004, y: 400, width: 1000, height: 400)
    mac.onPause = { self.mac.windows[7]?.frame = target }
    defer { mac.onPause = nil }
    let result = try runner.windowFrame(request(["display": 42, "width": 1000]), displays: displays) { _, c in changes.append(c) }
    XCTAssertEqual(changes, [.size(target.size), .position(target.origin)])
    XCTAssertEqual(parseRect(result["after"]), target)
    XCTAssertEqual(result["resized"] as? Bool, true)
    XCTAssertEqual(runner.refs.generation(7), 2)
    let ignored = try runner.windowFrame(request(["height": 10]), displays: displays) { _, _ in }
    XCTAssertEqual(ignored["matched"] as? Bool, false)
    XCTAssertEqual(ignored["effect"] as? String, "no_effect")
    XCTAssertEqual(parseRect(ignored["after"]), target)
  }

  func testFrameRefusesBadArgumentsOrLeaseLossBeforeWriting() throws {
    for args: JSON in [[:], ["width": 0], ["x": true], ["height": -1], ["display": 9], ["display": "other"],
                       ["x": 1, "pid": 400], ["x": 1, "lease": "other"]] {
      XCTAssertThrowsError(try runner.windowFrame(request(args), displays: displays) { _, _ in XCTFail() })
    }
    var changes: [FrameWrite] = []
    XCTAssertThrowsError(try runner.windowFrame(request(["x": -1234, "height": 320]), displays: displays) { _, change in
      changes.append(change)
      _ = self.leases.clear("L")
    }) { XCTAssertEqual(($0 as? ScreenError)?.code, .notLeased) }
    XCTAssertEqual(changes, [.size(CGSize(width: 600, height: 320))])
  }
}
