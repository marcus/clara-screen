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

  func testPlacementUsesVisibleScreenInGlobalPointsWithBoundsFallback() throws {
    let frames: [UInt32: CGRect] = [
      1: CGRect(x: 0, y: 70, width: 1500, height: 800),
      42: CGRect(x: -2950, y: -500, width: 2950, height: 1570)
    ]
    func origin(_ args: JSON, _ visible: [UInt32: CGRect]) throws -> CGPoint {
      try request(args).requestedFrame(from: before, displays: displays, cocoaVisibleFrames: visible).origin
    }
    XCTAssertEqual(try origin(["y": 0], frames), CGPoint(x: 10, y: 30))
    XCTAssertEqual(try origin(["x": 1400], frames), CGPoint(x: 1400, y: 120))
    XCTAssertEqual(try origin(["x": -300, "y": 880], frames), CGPoint(x: -300, y: 880))
    XCTAssertEqual(try origin(["display": "main", "y": 880], frames), CGPoint(x: 450, y: 430))
    XCTAssertEqual(try origin(["display": "secondary", "x": -3008, "y": -200], frames), CGPoint(x: -2950, y: -170))
    XCTAssertEqual(try origin(["display": "main", "y": 0], [:]), CGPoint(x: 450, y: 0))
    XCTAssertEqual(try origin(["display": "main", "y": 0], [1: .zero]), CGPoint(x: 450, y: 0))
  }

  func testFractionalPlacementMatchesIntegerReadbackWithoutPolling() throws {
    mac.onPause = { XCTFail("already at requested frame") }
    let expected = CGRect(x: -1201, y: 51, width: 621, height: 401)
    let reply = try runner.windowFrame(request(["x": -1200.7, "y": 50.5, "width": 621.4, "height": 400.7]), displays: displays) { _, write in
      switch write {
      case .size(let size): self.mac.windows[7]?.frame.size = size
      case .position(let point): self.mac.windows[7]?.frame.origin = point
      }
    }
    XCTAssertEqual(parseRect(reply["requested"]), expected)
    XCTAssertEqual(parseRect(reply["after"]), expected)
    XCTAssertEqual(reply["matched"] as? Bool, true)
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

extension Round7WindowTests {
  func testSheetHintRequiresVisibleSameProcessParentAndResolvesAmbiguityByFrame() throws {
    let phantom = try XCTUnwrap(mac.windows[7])
    func sibling(_ id: UInt32, pid: Int32 = 200, visible: Bool = true) -> WindowInfo {
      WindowInfo(id: id, pid: pid, bundle: "test", app: "Test", frame: before, onscreen: visible)
    }
    let unrelated = [phantom, sibling(8, pid: 201), sibling(9, visible: false)]
    XCTAssertNil(WindowMatch.sheetParent(of: phantom, among: unrelated) { _ in XCTFail(); return [nil] })
    let windows = unrelated + [sibling(10), sibling(11)]
    XCTAssertNil(WindowMatch.sheetParent(of: phantom, among: windows) { _ in [] })
    XCTAssertEqual(WindowMatch.sheetParent(of: phantom, among: windows) { $0.id == 10 ? [nil] : [] }, 10)
    XCTAssertNil(WindowMatch.sheetParent(of: phantom, among: windows) { _ in [nil] })
    XCTAssertEqual(WindowMatch.sheetParent(of: phantom, among: windows) { $0.id == 11 ? [self.before] : [nil] }, 11)
  }

  func testSheetLookupSkipsDistantWindowsAndBoundsAnUnresponsiveSibling() throws {
    let lookup = SheetParentLookup(), target = try XCTUnwrap(mac.windows[7])
    var parent = target, distant = target
    parent.id = 8
    distant.id = 9; distant.frame.origin.x = 2000
    XCTAssertNil(lookup.parent(of: target, among: [target, distant]) { _, _ in XCTFail(); return [] })
    XCTAssertEqual(lookup.parent(of: target, among: [parent, distant]) { _, _ in [target.frame] }, 8)
    let gate = DispatchSemaphore(value: 0)
    defer { gate.signal() }
    XCTAssertNil(lookup.parent(of: target, among: [parent]) { _, _ in
      _ = gate.wait(timeout: .now() + 2)
      return [target.frame]
    })
    XCTAssertNil(lookup.parent(of: target, among: [parent]) { _, _ in XCTFail("second scan while first is blocked"); return [] })
  }

  func testLeaseLossDuringRowSamplingCancelsThePress() throws {
    mac.nodes["header"] = NodeInfo(role: "AXButton", label: "Name", actions: ["AXPress"])
    mac.headers["header"] = ColumnHeaderState(rows: ["row0"], rowText: [["A"]])
    mac.onHeaderRead = { [unowned self] in _ = self.leases.clear("L") }
    var action = ActRequest(op: .press, window: 7)
    action.lease = "L"; action.method = .ax
    action.target = .ref(runner.refs.ref(for: "header", window: 7))
    XCTAssertThrowsError(try runner.act(action)) { XCTAssertEqual(($0 as? ScreenError)?.code, .notLeased) }
    XCTAssertFalse(mac.log.contains("perform header AXPress"))
  }

  func testHeaderRecognizesReorderedCellValuesWhenAXReusesRows() throws {
    mac.nodes["header"] = NodeInfo(role: "AXColumnHeader", label: "Name", actions: ["AXPress"])
    var action = ActRequest(op: .press, window: 7)
    action.lease = "L"; action.method = .ax
    action.target = .ref(runner.refs.ref(for: "header", window: 7))
    let rows = ["row0", "row1"]
    let text = [["B", "2"], ["A", "1"]]
    mac.headers["header"] = ColumnHeaderState(rows: rows, rowText: text)
    XCTAssertEqual(try runner.act(action)["effect"] as? String, "no_effect")
    mac.onPress = { [unowned self] e in self.mac.headers[e] = ColumnHeaderState(rows: rows, rowText: text.reversed()) }
    let sorted = try runner.act(action)
    XCTAssertEqual(sorted["column_header"] as? Bool, true)
    XCTAssertEqual(sorted["effect"] as? String, "changed")
    XCTAssertNil(sorted["sort_direction"])
    mac.onPress = { [unowned self] e in self.mac.headers[e] = ColumnHeaderState(rows: rows) }
    XCTAssertEqual(try runner.act(action)["effect"] as? String, "unknown")
  }

  func testUnknownHeaderDirectionPreservesSortAndRowEvidence() {
    let unknown = "AXUnknownSortDirection"
    let header = ColumnHeaderState<String>(direction: unknown)
    XCTAssertEqual(header.effect(after: header), .unknown)
    let empty = ColumnHeaderState<String>(direction: unknown, rowText: [])
    XCTAssertEqual(empty.effect(after: empty), .unknown)
    XCTAssertEqual(header.effect(after: .init(direction: "AXAscendingSortDirection")), .changed)
    let sampled = ColumnHeaderState(direction: unknown, rows: ["a", "b"])
    XCTAssertEqual(sampled.effect(after: sampled), .noEffect)
    XCTAssertEqual(sampled.effect(after: header), .unknown)
    XCTAssertEqual(sampled.effect(after: .init(direction: unknown, rows: ["b", "a"])), .changed)
  }

  func testHeaderChecksActualSortIndicatorForRefActionAndPoint() throws {
    let button = NodeInfo(role: "AXButton", label: "Size", actions: ["AXPress"], frame: CGRect(x: 20, y: 130, width: 90, height: 24))
    mac.nodes["header"] = button
    mac.candidates = [("header", button, false, false, 7)]
    let ref = runner.refs.ref(for: "header", window: 7)
    var a = ActRequest(op: .press, window: 7)
    a.lease = "L"; a.target = .ref(ref); a.method = .ax
    XCTAssertEqual(try runner.act(a)["effect"] as? String, "unknown", "ordinary button")
    mac.headers["header"] = ColumnHeaderState(direction: "AXUnknownSortDirection")
    let unobservable = try runner.act(a)
    XCTAssertEqual(unobservable["column_header"] as? Bool, true)
    XCTAssertEqual(unobservable["effect"] as? String, "unknown")
    mac.headers["header"] = ColumnHeaderState(direction: "AXAscendingSortDirection")
    XCTAssertEqual(try runner.act(a)["effect"] as? String, "no_effect")
    mac.onPress = { [unowned self] e in self.mac.headers[e] = ColumnHeaderState(direction: "AXDescendingSortDirection") }
    a.op = .action; a.action = "press"
    let sorted = try runner.act(a)
    XCTAssertEqual(sorted["effect"] as? String, "changed")
    XCTAssertEqual(sorted["sort_direction"] as? String, "AXDescendingSortDirection")
    a.op = .click; a.target = .point(CGPoint(x: 15, y: 15))
    XCTAssertEqual(try runner.act(a)["effect"] as? String, "no_effect")
    mac.headers["header"] = ColumnHeaderState(rows: ["a", "b"])
    mac.onPress = { [unowned self] e in self.mac.headers[e] = ColumnHeaderState(rows: ["b", "a"]) }
    XCTAssertEqual(try runner.act(a)["effect"] as? String, "changed")
  }
}
