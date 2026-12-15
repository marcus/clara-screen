// The techniques taken from vercel-labs/agent-desktop (Apache-2.0): secure-field redaction, wrapper depth skipping,
// graded AX errors, typed values with readback, semantic verbs, escape closing an open menu, and open menus in the tree.
import CoreGraphics
import XCTest
@testable import ScreenCore

final class AXBorrowTreeTests: XCTestCase {
  let window = CGRect(x: 0, y: 0, width: 800, height: 600)
  func frame(_ y: CGFloat = 10) -> CGRect { CGRect(x: 10, y: y, width: 100, height: 20) }

  // MARK: 1. secure fields

  func testSecureFieldNeverShowsItsValueOrChildText() {
    for (role, subrole) in [("AXSecureTextField", ""), ("AXTextField", "AXSecureTextField")] {
      let src = FakeAX(nodes: [
        "w": (NodeInfo(role: "AXWindow", frame: window), ["pw"]),
        "pw": (NodeInfo(role: role, subrole: subrole, label: "Password", value: "hunter2", frame: frame()), ["dots"]),
        "dots": (NodeInfo(role: "AXStaticText", value: "hunter2", frame: frame()), []),
      ])
      let res = AXTree.render(root: "w", source: src, clip: window, maxBytes: 4096, maxDepth: 10) { $0 }
      XCTAssertTrue(res.text.contains("pw \(role) \"Password\""), res.text)
      XCTAssertFalse(res.text.contains("hunter2"), "\(role)/\(subrole) leaked: \(res.text)")
      XCTAssertFalse(res.text.contains("dots"), "nothing inside a secure field is read")
    }
  }

  func testSecureFieldValueNeverBecomesItsLabel() {
    let (label, value) = AXTree.labelAndValue(role: "AXTextField", subrole: "AXSecureTextField", labels: [nil, nil, nil, nil], value: "hunter2") { nil }
    XCTAssertEqual(label, ""); XCTAssertNil(value)
    let (l2, v2) = AXTree.labelAndValue(role: "AXSecureTextField", labels: [nil, nil, nil, nil], value: "hunter2") { nil }
    XCTAssertEqual(l2, ""); XCTAssertNil(v2)
    XCTAssertNil(NodeInfo(role: "AXSecureTextField", value: "hunter2").value)
    XCTAssertNil(AXState(value: "hunter2", secure: true).value)
  }

  // MARK: 3. wrappers and the depth limit

  /// A web page: 60 anonymous groups around one link.
  func chain(_ n: Int, leaf: NodeInfo = NodeInfo(role: "AXLink", label: "Deep link", actions: ["AXPress"])) -> FakeAX {
    var nodes: [String: (NodeInfo, [String])] = ["w": (NodeInfo(role: "AXWindow", frame: window), ["g0"])]
    for i in 0..<n {
      nodes["g\(i)"] = (NodeInfo(role: i == 0 ? "AXWebArea" : "AXGroup", actions: ["AXScrollToVisible", "AXShowMenu"], frame: frame()), [i == n - 1 ? "leaf" : "g\(i + 1)"])
    }
    var l = leaf; l.frame = frame()
    nodes["leaf"] = (l, [])
    return FakeAX(nodes: nodes)
  }

  func testAnonymousWrappersDoNotCountTowardDepth() {
    let res = AXTree.render(root: "w", source: chain(60), clip: window, maxBytes: 4096, maxDepth: 10) { $0 }
    XCTAssertTrue(res.text.contains("leaf AXLink \"Deep link\""), res.text)
  }

  func testRawDepthStillBoundsAWrapperChain() {
    let res = AXTree.render(root: "w", source: chain(300), clip: window, maxBytes: 4096, maxDepth: 10) { $0 }
    XCTAssertFalse(res.text.contains("Deep link"))
    XCTAssertLessThanOrEqual(res.visited, AXTree.maxRawDepth + 1)
  }

  func testALabelledOrActionableGroupStillCounts() {
    XCTAssertTrue(AXTree.isTransparentWrapper(NodeInfo(role: "AXGroup", actions: ["AXScrollToVisible"])))
    XCTAssertFalse(AXTree.isTransparentWrapper(NodeInfo(role: "AXGroup", label: "Sidebar")))
    XCTAssertFalse(AXTree.isTransparentWrapper(NodeInfo(role: "AXGroup", actions: ["AXPress"])))
    XCTAssertFalse(AXTree.isTransparentWrapper(NodeInfo(role: "AXGroup", value: "3")))
    XCTAssertFalse(AXTree.isTransparentWrapper(NodeInfo(role: "AXButton")))
  }

  func testRedundantStaticTextChildMatchingParentLabelIsOmitted() {
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", frame: window), ["link", "compound"]),
      "link": (NodeInfo(role: "AXLink", label: "Holiday Deals", actions: ["AXPress", "AXShowMenu"], frame: frame()), ["dupHeading"]),
      "dupHeading": (NodeInfo(role: "AXHeading", label: "Holiday Deals", actions: ["AXShowMenu"], frame: frame()), ["dup"]),
      "dup": (NodeInfo(role: "AXStaticText", label: "Holiday Deals", actions: ["AXShowMenu"], frame: frame()), []),
      "compound": (NodeInfo(role: "AXLink", label: "Hello, Sam Account", actions: ["AXPress"], frame: frame(40)), ["part1", "part2"]),
      "part1": (NodeInfo(role: "AXStaticText", label: "Hello, Sam", frame: frame(40)), []),
      "part2": (NodeInfo(role: "AXStaticText", label: "Account", frame: frame(60)), []),
    ])
    let res = AXTree.render(root: "w", source: src, clip: window, maxBytes: 4096, maxDepth: 10) { $0 }
    XCTAssertTrue(res.text.contains("link AXLink \"Holiday Deals\""), res.text)
    XCTAssertFalse(res.text.contains("dupHeading AXHeading"), "duplicate child heading should be omitted: \(res.text)")
    XCTAssertFalse(res.text.contains("dup AXStaticText"), "duplicate child label should be omitted: \(res.text)")
    XCTAssertTrue(res.text.contains("part1 AXStaticText \"Hello, Sam\""), "distinct child labels stay: \(res.text)")
    XCTAssertTrue(res.text.contains("part2 AXStaticText \"Account\""), res.text)
  }

  func testASearchListsTheLinkAndNotTheTextThatRepeatsIt() {
    // A browser puts a heading and a text inside a link, each with the link's name. A full read lists the link
    // alone. A search that matches all three lists the one that takes a press, and an exact name is that one.
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", frame: window), ["link", "compound", "note", "panel"]),
      "link": (NodeInfo(role: "AXLink", label: "Skip to fares", actions: ["AXPress", "AXShowMenu"], frame: frame()), ["dupHeading"]),
      "dupHeading": (NodeInfo(role: "AXHeading", label: "Skip to fares", actions: ["AXShowMenu"], frame: frame()), ["dup"]),
      "dup": (NodeInfo(role: "AXStaticText", label: "Skip to fares", actions: ["AXShowMenu"], frame: frame()), []),
      "compound": (NodeInfo(role: "AXLink", label: "Fares and berths", actions: ["AXPress"], frame: frame(40)), ["part1", "part2"]),
      "part1": (NodeInfo(role: "AXStaticText", label: "Fares", frame: frame(40)), []),
      "part2": (NodeInfo(role: "AXStaticText", label: "and berths", frame: frame(60)), []),
      "note": (NodeInfo(role: "AXStaticText", label: "Skip to fares", frame: frame(80)), []),
      "panel": (NodeInfo(role: "AXGroup", label: "Timetable", actions: ["AXShowMenu", "AXScrollToVisible"], frame: frame(100)), ["title"]),
      "title": (NodeInfo(role: "AXHeading", label: "Timetable", frame: frame(100)), []),
    ])
    func read(_ o: AXTree.Options) -> AXTree.Result { AXTree.render(root: "w", source: src, clip: window, maxBytes: 4096, maxDepth: 10, options: o) { $0 } }
    func refs(_ o: AXTree.Options) -> [String] { read(o).text.split(separator: "\n").map { String($0.prefix { $0 != " " }) } }
    XCTAssertEqual(refs(AXTree.Options(query: "skip to fares")), ["link", "note"])
    // A text of that name elsewhere in the window is another element, and is listed.
    XCTAssertEqual(read(AXTree.Options(query: "skip to fares")).refs, 2)
    // A text inside a link that says something of its own is listed, as in a full read.
    XCTAssertEqual(refs(AXTree.Options(query: "fares")), ["link", "compound", "part1", "note"])
    // Under a match that takes no press (a page titled as its heading is), the heading is a match of its own.
    XCTAssertEqual(refs(AXTree.Options(query: "timetable")), ["panel", "title"])
    // Asked for by a role the link does not have, the link is not listed, so the text repeats nothing that is.
    XCTAssertEqual(refs(AXTree.Options(query: "skip to fares", role: "heading")), ["dupHeading"])
    XCTAssertEqual(refs(AXTree.Options(role: "staticText")), ["dup", "part1", "part2", "note"])
    XCTAssertTrue(AXTree.takesInput(NodeInfo(role: "AXTextField")) && AXTree.takesInput(NodeInfo(role: "AXLink", actions: ["AXPress"])))
    XCTAssertFalse(AXTree.takesInput(NodeInfo(role: "AXWebArea", actions: ["AXShowMenu", "AXScrollToVisible"])))
    // An exact name: the link, once the text elsewhere is gone, and never the text inside it.
    XCTAssertNil(read(AXTree.Options(exactName: "Skip to fares")).uniqueRef, "the link and the note")
    XCTAssertEqual(read(AXTree.Options(role: "link", exactName: "Skip to fares")).uniqueRef, "link")
    var alone = src
    alone.nodes["w"]!.1 = ["link", "compound"]
    let one = AXTree.render(root: "w", source: alone, clip: window, maxBytes: 4096, maxDepth: 10, options: AXTree.Options(exactName: "Skip to fares")) { $0 }
    XCTAssertEqual(one.uniqueRef, "link")
    XCTAssertEqual(one.refs, 1)
  }

  func testContainerAtTheDepthLimitSaysHowManyChildrenAreBelow() {
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", frame: window), ["list"]),
      "list": (NodeInfo(role: "AXList", label: "Files", frame: frame()), ["a", "b", "c"]),
      "a": (NodeInfo(role: "AXButton", label: "A", actions: ["AXPress"], frame: frame()), []),
      "b": (NodeInfo(role: "AXButton", label: "B", actions: ["AXPress"], frame: frame()), []),
      "c": (NodeInfo(role: "AXButton", label: "C", actions: ["AXPress"], frame: frame()), []),
    ])
    let res = AXTree.render(root: "w", source: src, clip: window, maxBytes: 4096, maxDepth: 1) { $0 }
    XCTAssertTrue(res.text.contains("list AXList \"Files\""))
    XCTAssertTrue(res.text.contains("… 3 children at depth limit; read with ref list"), res.text)
    XCTAssertFalse(res.text.contains("\"A\""))
  }

  // MARK: 6. open menus

  func testAnOpenContextMenuIsListedAfterTheWindow() {
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", frame: window), ["ok"]),
      "ok": (NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: frame()), []),
      // A context menu sits outside the window's frame and tree.
      "menu": (NodeInfo(role: "AXMenu", actions: ["AXCancel"], frame: CGRect(x: 900, y: 100, width: 200, height: 80)), ["cut", "sep", "paste"]),
      "cut": (NodeInfo(role: "AXMenuItem", label: "Cut", actions: ["AXPress", "AXCancel"], frame: CGRect(x: 900, y: 100, width: 200, height: 20)), []),
      "sep": (NodeInfo(role: "AXMenuItem", enabled: false), []),
      "paste": (NodeInfo(role: "AXMenuItem", label: "Paste", actions: ["AXPress", "AXCancel"], frame: CGRect(x: 900, y: 140, width: 200, height: 20)), []),
    ])
    let res = AXTree.render(root: "w", source: src, clip: window, maxBytes: 4096, maxDepth: 10, surface: "menu") { $0 }
    let lines = res.text.split(separator: "\n").map(String.init)
    XCTAssertEqual(lines.first, "ok AXButton \"OK\" press", res.text)
    XCTAssertTrue(lines.contains("open menu:"), res.text)
    XCTAssertTrue(lines.contains("menu AXMenu \"\" cancel"), res.text)
    XCTAssertTrue(lines.contains { $0.contains("cut AXMenuItem \"Cut\" press,cancel") })
    XCTAssertTrue(lines.contains { $0.contains("paste AXMenuItem \"Paste\"") })
    XCTAssertLessThan(lines.firstIndex(of: "ok AXButton \"OK\" press")!, lines.firstIndex(of: "open menu:")!)
  }

  func testAnOpenMenuIsNotCrowdedOutByALongWindow() {
    var nodes: [String: (NodeInfo, [String])] = ["w": (NodeInfo(role: "AXWindow", frame: window), (0..<200).map { "b\($0)" })]
    for i in 0..<200 { nodes["b\(i)"] = (NodeInfo(role: "AXButton", label: "Button \(i)", actions: ["AXPress"], frame: frame()), []) }
    nodes["menu"] = (NodeInfo(role: "AXMenu", actions: ["AXCancel"], frame: CGRect(x: 900, y: 0, width: 10, height: 10)), ["item"])
    nodes["item"] = (NodeInfo(role: "AXMenuItem", label: "Copy", actions: ["AXPress"], frame: CGRect(x: 900, y: 0, width: 10, height: 10)), [])
    let res = AXTree.render(root: "w", source: FakeAX(nodes: nodes), clip: window, maxBytes: 1024, maxDepth: 10, surface: "menu") { $0 }
    XCTAssertTrue(res.truncated)
    XCTAssertTrue(res.text.contains("item AXMenuItem \"Copy\""), res.text)
    XCTAssertLessThanOrEqual(res.text.utf8.count, 1024 + 120)
  }

  func testATruncatedOpenMenuReportsTruncatedEvenWhenTheWindowFits() {
    var nodes: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", frame: window), ["ok"]),
      "ok": (NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: frame()), []),
      "menu": (NodeInfo(role: "AXMenu", actions: ["AXCancel"], frame: CGRect(x: 900, y: 0, width: 100, height: 400)), (0..<40).map { "m\($0)" }),
    ]
    for i in 0..<40 { nodes["m\(i)"] = (NodeInfo(role: "AXMenuItem", label: "Menu Item \(i)", actions: ["AXPress"], frame: CGRect(x: 900, y: CGFloat(i * 20), width: 100, height: 20)), []) }
    let res = AXTree.render(root: "w", source: FakeAX(nodes: nodes), clip: window, maxBytes: 512, maxDepth: 10, surface: "menu") { $0 }
    XCTAssertTrue(res.truncated, res.text)
    XCTAssertTrue(res.text.contains("… menu truncated; raise maxBytes"), res.text)
    XCTAssertTrue(res.text.contains("ok AXButton \"OK\""), res.text)
  }

  // MARK: 4. grading and typed values

  func testGrading() {
    XCTAssertEqual(AXCode.grade(AXCode.success, write: false), .ok)
    for c in [AXCode.actionUnsupported, AXCode.notImplemented, AXCode.illegalArgument] {
      guard case .unsupported = AXCode.grade(c, write: false) else { return XCTFail("\(c) proves the action did not happen") }
    }
    for c in [AXCode.failure, AXCode.cannotComplete, AXCode.invalidUIElement, -1] {
      guard case .failed = AXCode.grade(c, write: false) else { return XCTFail("\(c) may have happened") }
    }
    guard case .unsupported = AXCode.grade(AXCode.invalidUIElement, write: true) else { return XCTFail() }
    // A perform's attributeUnsupported proves nothing; a write's means there is no such attribute.
    guard case .failed = AXCode.grade(AXCode.attributeUnsupported, write: false) else { return XCTFail() }
    guard case .unsupported = AXCode.grade(AXCode.attributeUnsupported, write: true) else { return XCTFail() }
  }

  /// Only macOS saying no makes an attribute read-only. A question that failed is a refusal of another kind.
  func testOnlyANoMakesAnAttributeReadOnly() {
    XCTAssertNil(AXOutcome.unwritable(AXCode.success, settable: true, "AXValue"), "settable: the write may be sent")
    XCTAssertEqual(AXOutcome.unwritable(AXCode.success, settable: false, "AXValue"), .notSettable("AXValue"))
    XCTAssertEqual(AXOutcome.unwritable(AXCode.apiDisabled, settable: false, "AXValue"), .denied)
    XCTAssertEqual(AXOutcome.unwritable(AXCode.invalidUIElement, settable: false, "AXValue"), .unsupported("the element is gone"))
    XCTAssertEqual(AXOutcome.unwritable(AXCode.attributeUnsupported, settable: false, "AXValue"), .unsupported("the element has no AXValue"))
    XCTAssertEqual(AXOutcome.unwritable(AXCode.cannotComplete, settable: false, "AXValue"),
                   .unsupported("macOS did not say whether AXValue is settable: AXError -25204"))
    for c in [AXCode.failure, AXCode.illegalArgument, AXCode.invalidUIElement, AXCode.cannotComplete, AXCode.attributeUnsupported,
              AXCode.actionUnsupported, AXCode.notImplemented, AXCode.noValue, -1] {
      // What came back beside a failed question is not an answer, so it is not read as one.
      for answer in [false, true] {
        guard let r = AXOutcome.unwritable(c, settable: answer, "AXValue"), case .unsupported = r else {
          return XCTFail("\(c): the write is not sent, and that is certain")
        }
        XCTAssertFalse(r.isNotSettable("AXValue"), "\(c) says nothing about the attribute")
        // An app that was busy or failed the call may answer the next time. Any other error is its standing answer.
        XCTAssertEqual(r.isSettableUnknown("AXValue"), c == AXCode.failure || c == AXCode.cannotComplete, "\(c)")
        XCTAssertFalse(r.isSettableUnknown("AXSelected"), "\(c): asked about another attribute")
      }
    }
    XCTAssertFalse(AXOutcome.notSettable("AXValue").isSettableUnknown("AXValue"), "a no is an answer")
  }

  func testValueCoercion() {
    XCTAssertEqual(ValueCoercion.coerce("true", role: "AXCheckBox", current: .number), .int(1))
    XCTAssertEqual(ValueCoercion.coerce("0", role: "AXCheckBox", current: .number), .int(0))
    XCTAssertEqual(ValueCoercion.coerce("on", role: "AXCheckBox", subrole: "AXSwitch", current: .bool), .bool(true))
    XCTAssertEqual(ValueCoercion.coerce("false", role: "AXRadioButton", current: .none), .int(0))
    XCTAssertNil(ValueCoercion.coerce("maybe", role: "AXCheckBox", current: .number))
    XCTAssertEqual(ValueCoercion.coerce("0.5", role: "AXSlider", current: .number), .double(0.5))
    XCTAssertEqual(ValueCoercion.coerce("3", role: "AXIncrementor", current: .none), .double(3))
    XCTAssertNil(ValueCoercion.coerce("loud", role: "AXSlider", current: .number))
    XCTAssertEqual(ValueCoercion.coerce("42", role: "AXTextField", current: .string), .string("42"))
    XCTAssertEqual(ValueCoercion.coerce("42", role: "AXTextField", current: .number), .string("42"), "a text field keeps text")
  }

  func testToggleDisabledPendingPermission() {
    let off = AXState(value: "0", enabled: true)
    let pending = AXState(value: "0", enabled: false)
    XCTAssertEqual(Effect.ax(before: off, after: pending, targeted: true), .changed)
    XCTAssertEqual(Effect.ax(before: off, after: off, targeted: true), .noEffect)
    XCTAssertEqual(Effect.ax(before: off, after: AXState(value: "0"), targeted: true), .noEffect)
    let button = AXState(enabled: true)
    XCTAssertEqual(Effect.ax(before: button, after: button, targeted: false), .unknown)
    XCTAssertEqual(Effect.ax(before: button, after: AXState(enabled: false), targeted: false), .changed)
  }

  func testEffectFromState() {
    let off = AXState(value: "0"), on = AXState(value: "1")
    XCTAssertEqual(Effect.ax(before: off, after: on, targeted: true), .changed)
    XCTAssertEqual(Effect.ax(before: off, after: off, targeted: true), .noEffect)
    XCTAssertEqual(Effect.ax(before: off, after: off, targeted: false), .unknown, "a plain press acts elsewhere")
    XCTAssertEqual(Effect.ax(before: off, after: nil, targeted: true), .unknown, "gone after the action")
    XCTAssertEqual(Effect.ax(before: AXState(), after: AXState(), targeted: true), .unknown, "nothing to compare")
    XCTAssertEqual(Effect.ax(before: AXState(secure: true), after: AXState(secure: true), targeted: true), .unknown)
    XCTAssertEqual(Effect.ax(before: AXState(focused: false), after: AXState(focused: true), targeted: true), .unknown, "focus counts only for a focus")
    XCTAssertEqual(Effect.ax(before: AXState(focused: false), after: AXState(focused: true), targeted: true, focus: true), .changed)
  }
}

final class AXBorrowRunnerTests: XCTestCase {
  var mac: FakeMac!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    let f = CGRect(x: 150, y: 150, width: 60, height: 30)
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: f)
    mac.nodes["box"] = NodeInfo(role: "AXCheckBox", label: "Wrap", value: "0", actions: ["AXPress"], frame: f)
    mac.nodes["radio"] = NodeInfo(role: "AXRadioButton", label: "Left", value: "1", actions: ["AXPress"], frame: f)
    mac.nodes["field"] = NodeInfo(role: "AXTextField", value: "", frame: f)
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: f)
    mac.nodes["row"] = NodeInfo(role: "AXRow", actions: [], frame: f)
    mac.nodes["table"] = NodeInfo(role: "AXOutline", frame: f)
    mac.nodes["tri"] = NodeInfo(role: "AXDisclosureTriangle", actions: ["AXPress"], frame: f)
    mac.nodes["menu"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"], frame: f)
    mac.values = ["box": "0", "radio": "1", "field": "abc"]
    let leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  func act(_ op: ActOp, _ e: String?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"
    if let e { runner.refs.observe(7, size: mac.windows[7]!.frame.size); a.target = .ref(runner.refs.ref(for: e, window: 7)) }
    edit(&a)
    return try sentChecked(runner, mac, a)
  }
  func verb(_ e: String, _ name: String) throws -> JSON { try act(.action, e) { $0.action = name } }
  func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }

  // MARK: 4. graded errors, typed values, readback

  func testUnsupportedPressAtAPointFallsThroughToEvents() throws {
    mac.candidates = [("ok", mac.nodes["ok"]!, false, false, 7)]
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let r = try act(.click, nil) { $0.target = .point(CGPoint(x: 60, y: 60)) }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(mac.log.filter { $0 == "perform ok AXPress" }.count, 1)
    XCTAssertFalse(mac.posted.isEmpty, "the click went as events")
  }

  func testUncertainPressStopsWithoutSendingEvents() {
    mac.candidates = [("ok", mac.nodes["ok"]!, false, false, 7)]
    mac.performResults["AXPress"] = .failed("AXError -25200")
    let e = error { try self.act(.click, nil) { $0.target = .point(CGPoint(x: 60, y: 60)) } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertTrue(e?.detail.contains("may have happened") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty, "never sent twice")
    XCTAssertEqual(mac.log.filter { $0 == "perform ok AXPress" }.count, 1)
  }

  func testUncertainInsertDoesNotFallBackToReplacingTheValue() {
    mac.insertResult = .failed("AXError -25204")
    XCTAssertEqual(error { try self.act(.type, "field") { $0.text = "x"; $0.method = .ax } }?.code, .failed)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set field") })
  }

  func testAWriteThatMayHaveHappenedSaysSoAsAReason() throws {
    // The app answered a value write with an error after it was sent, so the value may be in the field. The refusal
    // names that as a reason, as an unconfirmed press does: a caller that took it for a plain refusal would send the
    // text another way, as keys, and it would be there twice.
    mac.setResult = .failed("AXError -25204")
    let uncertain = try XCTUnwrap(error { try self.act(.setValue, "field") { $0.text = "new" } })
    XCTAssertEqual(uncertain.code, .failed)
    XCTAssertTrue(uncertain.detail.contains("it may have happened"), uncertain.detail)
    XCTAssertEqual(uncertain.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(uncertain.retryable, false)
    XCTAssertEqual(Wire.failure(1, uncertain)["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set field") }.count, 1, "written once")
    XCTAssertTrue(mac.posted.isEmpty, "and not typed after it")
    // An insert that failed the same way says the same.
    mac.insertResult = .failed("AXError -25204")
    let insert = try XCTUnwrap(error { try self.act(.type, "field") { $0.text = "x"; $0.method = .ax } })
    XCTAssertEqual(insert.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(insert.retryable, false)
    // A value the element will not take was never written, which is no such thing.
    mac.setResult = .unsupported("AXError -25205")
    let refused = try XCTUnwrap(error { try self.act(.setValue, "field") { $0.text = "new" } })
    XCTAssertEqual(refused.code, .failed)
    XCTAssertNotEqual(refused.extra["reason"] as? String, "delivery_unknown")
    XCTAssertFalse(refused.detail.contains("may have happened"), refused.detail)
  }

  func testUnsupportedInsertFallsBackToSettingTheValue() throws {
    mac.insertResult = .unsupported("AXError -25205")
    let r = try act(.type, "field") { $0.text = "d"; $0.method = .ax }
    XCTAssertTrue(mac.log.contains("set field abcd"))
    XCTAssertEqual(r["effect"] as? String, "changed")
  }

  func testSecureFieldIsNeverRebuiltFromItsValue() {
    mac.insertResult = .unsupported("AXError -25205")
    XCTAssertNotNil(error { try self.act(.type, "pw") { $0.text = "x"; $0.method = .ax } })
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set pw") })
  }

  /// A read-only field: macOS says its value is not settable, so the write is never sent. The same call would be
  /// refused again, so it is not retryable, and the sentence names the way that can work. For text that was to be
  /// added or cleared that is key events. A set_value replaces what the field holds, which a type does not: it
  /// names the same call by the keyboard.
  func testAValueThatIsNotSettableSaysSoAndNamesKeys() {
    mac.setResult = .notSettable("AXValue")
    mac.attrResults["AXValue"] = .notSettable("AXValue")
    mac.insertResult = .unsupported("AXError -25205")
    func refused(_ what: String, _ e: ScreenError?, names way: String = "Send key events instead: type or keys") {
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "not_settable", what)
      XCTAssertEqual(e?.retryable, false, "\(what): the same call would be refused again")
      XCTAssertTrue(e?.detail.hasSuffix("(AXValue is not settable); nothing was written. \(way)") == true, e?.detail ?? what)
      XCTAssertFalse(e?.detail.contains("private") == true, "\(what): what was to be typed never goes in an error")
    }
    refused("set_value", error { try self.act(.setValue, "field") { $0.text = "private words" } },
            names: "Where it takes typing, send the value with method event, which selects what the field holds and types over it; a type would add to it")
    refused("type", error { try self.act(.type, "field") { $0.text = "private words"; $0.method = .ax } })
    refused("clear", error { try self.verb("field", "clear") })
    refused("clear a password field", error { try self.verb("pw", "clear") })
    XCTAssertEqual(mac.values["field"], "abc", "the field keeps its text")
    XCTAssertTrue(mac.posted.isEmpty, "no keys went in its place")
    // Any other refused write is certain too, and is not the read-only one: the element does not take this write.
    mac.setResult = .unsupported("AXError -25205")
    let other = error { try self.act(.setValue, "field") { $0.text = "x" } }
    XCTAssertEqual(other?.detail, "the element refused the value (AXError -25205); nothing was written. Use another target or value, or key events")
    XCTAssertEqual(other?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(other?.retryable, false)
    // So is one whose words only end the same way: the outcome is compared whole, for the attribute that was written.
    mac.setResult = .unsupported("the selection is not settable")
    let alike = error { try self.act(.setValue, "field") { $0.text = "x" } }
    XCTAssertEqual(alike?.detail, "the element refused the value (the selection is not settable); nothing was written. Use another target or value, or key events")
    XCTAssertEqual(alike?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(alike?.retryable, false)
    XCTAssertTrue(AXOutcome.notSettable("AXValue").isNotSettable("AXValue"))
    XCTAssertFalse(AXOutcome.notSettable("AXSelected").isNotSettable("AXValue"))
  }

  /// The app did not answer whether the value can be written: nothing is known about the field and nothing was sent,
  /// so the same call may be sent again.
  func testAValueThatWasNotAskedAboutMayBeSentAgain() {
    mac.insertResult = .unsupported("AXError -25205")
    for code in [AXCode.cannotComplete, AXCode.failure] {
      let why = "macOS did not say whether AXValue is settable: AXError \(code)"
      let unasked = AXOutcome.unwritable(code, settable: false, "AXValue")!
      mac.setResult = unasked
      mac.attrResults["AXValue"] = unasked
      for (what, written, e) in [("set_value", "the value", error { try self.act(.setValue, "field") { $0.text = "private words" } }),
                                 ("type", "the text", error { try self.act(.type, "field") { $0.text = "private words"; $0.method = .ax } }),
                                 ("clear", "the value", error { try self.verb("field", "clear") })] {
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.extra["reason"] as? String, "settable_unknown", what)
        XCTAssertEqual(e?.retryable, true, "\(what): nothing was sent, and the app may answer the next time")
        XCTAssertEqual(e?.detail, "\(written) was not written (\(why)); nothing was sent", what)
      }
    }
    XCTAssertEqual(mac.values["field"], "abc", "the field keeps its text")
    XCTAssertTrue(mac.posted.isEmpty, "no keys went in its place")
    // A box with no press that could not be asked about is not called one that does not take the verb.
    mac.nodes["lamp"] = NodeInfo(role: "AXCheckBox", label: "Lit", value: "0", actions: [], frame: mac.nodes["box"]!.frame)
    mac.values["lamp"] = "0"
    let lamp = error { try self.verb("lamp", "check") }
    XCTAssertEqual(lamp?.extra["reason"] as? String, "settable_unknown")
    XCTAssertEqual(lamp?.retryable, true)
    XCTAssertEqual(lamp?.detail, "the checkBox was not written (macOS did not say whether AXValue is settable: AXError -25200) and has no press; nothing was done")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") }, "nothing was pressed")
  }

  /// Any other failed question says nothing about the field either, and is not one to send again.
  func testAValueThatCouldNotBeAskedAboutIsNotCalledReadOnly() {
    for (code, why) in [(AXCode.notImplemented, "macOS did not say whether AXValue is settable: AXError -25208"),
                        (AXCode.invalidUIElement, "the element is gone"), (AXCode.attributeUnsupported, "the element has no AXValue")] {
      let unasked = AXOutcome.unwritable(code, settable: false, "AXValue")!
      mac.setResult = unasked
      mac.attrResults["AXValue"] = unasked
      let e = error { try self.act(.setValue, "field") { $0.text = "private words" } }
      XCTAssertEqual(e?.code, .failed, why)
      XCTAssertEqual(e?.detail, "the element refused the value (\(why)); nothing was written. Use another target or value, or key events")
      XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action", why)
      XCTAssertEqual(e?.retryable, false, why)
      // Nor is a clear of that field. What else a refused clear says is the verb's own business.
      let cleared = error { try self.verb("field", "clear") }
      XCTAssertEqual(cleared?.code, .failed, why)
      XCTAssertNotEqual(cleared?.extra["reason"] as? String, "not_settable", why)
      XCTAssertNotEqual(cleared?.retryable, true, why)
      XCTAssertFalse(cleared?.detail.contains("is not settable") == true, cleared?.detail ?? why)
    }
    // Accessibility switched off is said as that, not as a field that cannot be written.
    mac.setResult = AXOutcome.unwritable(AXCode.apiDisabled, settable: false, "AXValue")!
    XCTAssertEqual(error { try self.act(.setValue, "field") { $0.text = "x" } }?.code, .noGrant)
    XCTAssertEqual(mac.values["field"], "abc", "the field keeps its text")
  }

  func testSetValueReadsBackItsEffect() throws {
    XCTAssertEqual(try act(.setValue, "field") { $0.text = "new" }["effect"] as? String, "changed")
    XCTAssertEqual(try act(.setValue, "field") { $0.text = "new" }["effect"] as? String, "no_effect")
    XCTAssertEqual(try act(.setValue, "pw") { $0.text = "secret" }["effect"] as? String, "unknown", "a secure field is never read back")
  }

  func testSetAndConfirmSubmitsTheAddressInANonKeyWindow() throws {
    mac.keyWindow = 8
    mac.nodes["field"]!.actions = ["AXConfirm"]
    let url = "https://example.test/route"
    mac.onPerform = { [unowned self] e in XCTAssertEqual(mac.values[e], url) }
    let r = try act(.setValue, "field") { $0.text = url; $0.confirm = true }
    XCTAssertEqual(r["confirmed"] as? String, "ax_confirm")
    XCTAssertEqual(r["took_focus"] as? Bool, false)
    let edit = mac.log.filter { $0 == "focus field" || $0 == "set field \(url)" || $0 == "perform field AXConfirm" }
    XCTAssertEqual(edit, ["focus field", "set field \(url)", "perform field AXConfirm"])
    XCTAssertTrue(mac.posted.isEmpty)
    mac.ignoreSetValue = true
    mac.log = []
    XCTAssertEqual(error { try self.act(.setValue, "field") { $0.text = "different"; $0.confirm = true } }?.code, .failed)
    XCTAssertFalse(mac.log.contains("perform field AXConfirm"))
  }

  func testConfirmFallsBackToReturnOnlyForTheFocusedFieldAndCertainRefusal() throws {
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.performResults["AXConfirm"] = .failed("may have run")
    XCTAssertEqual(error { try self.act(.setValue, "field") { $0.text = "address"; $0.confirm = true } }?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty)
    mac.performResults["AXConfirm"] = .unsupported("refused")
    mac.keyWindow = 8
    XCTAssertEqual(error { try self.act(.setValue, "field") { $0.text = "address"; $0.confirm = true } }?.code, .needsForeground)
    XCTAssertTrue(mac.posted.isEmpty)
    mac.keyWindow = 7
    XCTAssertEqual(error { try self.act(.setValue, "field") { $0.text = "address"; $0.confirm = true } }?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty, "the focus write succeeded, but readback still showed another field")
    // The field's own word for its focus does not send the Return: the app has to name the field.
    mac.states["field"] = AXState(focused: true)
    XCTAssertEqual(error { try self.act(.setValue, "field") { $0.text = "address"; $0.confirm = true } }?.extra["reason"] as? String, "focus_refused")
    XCTAssertTrue(mac.posted.isEmpty)
    mac.focused = "field"
    let r = try act(.setValue, "field") { $0.text = "address"; $0.confirm = true }
    XCTAssertEqual(r["confirmed"] as? String, "return")
    let codes: [UInt16] = mac.posted.compactMap { if case .key(let k) = $0 { k.keyCode } else { nil } }
    XCTAssertEqual(codes, [36, 36])
  }

  func testIgnoredSetValueOnEmptyTextFieldFallsBackToEventsAndReadsBack() throws {
    mac.values["field"] = ""
    mac.ignoreSetValue = true
    mac.onPost = { [unowned self] ev in
      if case .key(let k) = ev, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }
    let r = try act(.setValue, "field") { $0.text = "chobani" }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["fallback"] as? String, "events")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "chobani")
  }

  func testFocusThenEventsTypeReadsBackChanged() throws {
    mac.values["field"] = ""
    mac.onPost = { [unowned self] ev in
      if case .key(let k) = ev, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }
    mac.nodes["field"]!.actions = ["AXConfirm"]
    let r = try act(.type, "field") { $0.text = "iams" }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertFalse(mac.log.contains("perform field AXConfirm"), "submission is opt-in")
    let submitted = try act(.type, "field") { $0.text = " again"; $0.confirm = true }
    XCTAssertEqual(submitted["confirmed"] as? String, "ax_confirm")
    XCTAssertEqual(mac.values["field"], "iams again")
  }

  func testPasteFallbackRunsForAnIgnoredWriteNeverAfterTypedKeysOrForSecureFields() throws {
    mac.values["field"] = "old"
    mac.ignoreSetValue = true
    mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")]
    mac.onPaste = { [unowned self] text in self.mac.values["field"] = text; return "Edit > Paste" }
    let r = try act(.setValue, "field") { $0.text = "iams" }
    XCTAssertEqual(r["method_used"] as? String, "ax_menu")
    XCTAssertEqual(r["fallback"] as? String, "paste")
    XCTAssertEqual(r["menu_item"] as? String, "Edit > Paste")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "iams")
    // A type whose keys left the field as it was is not pasted on top: the keys may have landed somewhere else.
    mac.values["field"] = ""
    mac.log = []
    XCTAssertThrowsError(try act(.type, "field") { $0.text = "chobani" }) {
      XCTAssertEqual(($0 as? ScreenError)?.extra["reason"] as? String, "delivery_unknown")
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") || $0.hasPrefix("insert ") })
    XCTAssertEqual(mac.values["field"], "")
    // Secure fields never touch the pasteboard.
    mac.log = []
    _ = try act(.setValue, "pw") { $0.text = "secret" }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") })
  }

  func testPressReadback() throws {
    mac.onPress = { [unowned self] e in if e == "box" { mac.values["box"] = mac.values["box"] == "1" ? "0" : "1" } }
    XCTAssertEqual(try act(.click, "box")["effect"] as? String, "changed")
    XCTAssertEqual(try act(.click, "ok")["effect"] as? String, "unknown", "a button's own state says nothing of its effect")
    mac.onPress = nil
    XCTAssertEqual(try act(.click, "box")["effect"] as? String, "no_effect", "a checkbox press that did not toggle it")
  }

  // MARK: 5. semantic verbs

  func testCheckAndUncheckAreIdempotent() throws {
    var r = try verb("box", "check")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("attr box AXValue=int(1)"))
    XCTAssertFalse(mac.log.contains("perform box AXPress"))
    mac.log = []
    r = try verb("box", "check")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") || $0.hasPrefix("perform") }, "already checked: nothing sent")
    r = try verb("box", "uncheck")
    XCTAssertEqual(mac.values["box"], "0")
    XCTAssertEqual(r["effect"] as? String, "changed")
  }

  func testCheckSaysAlreadyOnlyWhenThereWasNothingToDo() throws {
    // The box starts unchecked, so unchecking it has nothing to do.
    var r = try verb("box", "uncheck")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["already"] as? Bool, true)
    XCTAssertEqual(r["checked"] as? Bool, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") || $0.hasPrefix("perform") }, "nothing was sent")
    r = try verb("box", "check")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["already"], "it was checked now, not before")
    XCTAssertEqual(r["checked"] as? Bool, true)
    r = try verb("box", "check")
    XCTAssertEqual(r["effect"] as? String, "no_effect", "the verdict stays what it was")
    XCTAssertEqual(r["already"] as? Bool, true)
    XCTAssertEqual(r["checked"] as? Bool, true)
  }

  func testACheckThatDidNotTakeIsNoEffectWithoutAlready() throws {
    // The app takes the write and the press, and the box stays as it was.
    mac.ignoredAttrs = ["AXValue"]
    let r = try verb("box", "check")
    XCTAssertTrue(mac.log.contains("perform box AXPress"))
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertNil(r["already"], "sent and not taken is not a box that was checked already")
    XCTAssertEqual(r["checked"] as? Bool, false)
  }

  func testACheckThatShowsAMomentAfterThePressIsReadOnceItShows() throws {
    // A page in a browser takes a press in another process: the box still reads unchecked when the press returns.
    mac.attrResults["AXValue"] = .unsupported("AXError -25205")
    var pauses = 0
    mac.onPress = { [unowned self] e in mac.onPause = { pauses += 1; if pauses == 3 { self.mac.values[e] = "1" } } }
    let r = try verb("box", "check")
    XCTAssertEqual(mac.log.filter { $0 == "perform box AXPress" }.count, 1, "pressed once")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["checked"] as? Bool, true)
    XCTAssertNil(r["already"])
  }

  func testCheckAndUncheckAnswerFromTheBoxAsItReadsOnceTheSettleTimeHasPassed() throws {
    // A page that asks a server before it ticks a box: a press shows the box in its new state for a moment, and the
    // page puts it back. What the verb saw while it waited is not the state the box is in when the answer goes out.
    mac.ignoredAttrs = ["AXValue"]   // a browser takes the write and does nothing with it
    for (name, was, shown) in [("check", "0", "1"), ("uncheck", "1", "0")] {
      mac.values["box"] = was; mac.log = []; mac.onPause = nil
      mac.onPress = { [unowned self] e in mac.values[e] = shown; mac.onPause = { self.mac.values[e] = was } }
      let r = try verb("box", name)
      XCTAssertEqual(mac.log.filter { $0 == "perform box AXPress" }.count, 1, "\(name): pressed once")
      XCTAssertEqual(r["effect"] as? String, "no_effect", "\(name): the box is as it was")
      XCTAssertEqual(r["checked"] as? Bool, was == "1", "\(name): the state named is the one the box is in")
      XCTAssertNil(r["already"], "\(name): it was sent, and the box was not so before")
    }
  }

  func testACheckThatShowsOnlyOnceTheSettleTimeHasPassedIsReadAsDone() throws {
    // The half second of looking ran out with the box unchecked, and it reads checked when the answer goes out.
    mac.attrResults["AXValue"] = .unsupported("AXError -25205")
    var pauses = 0
    mac.onPress = { [unowned self] e in mac.onPause = { pauses += 1; if pauses == 11 { self.mac.values[e] = "1" } } }
    let r = try verb("box", "check")
    XCTAssertEqual(mac.log.filter { $0 == "perform box AXPress" }.count, 1, "pressed once")
    XCTAssertGreaterThanOrEqual(pauses, 11, "the verb's ten looks ran out before the box turned")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["checked"] as? Bool, true)
    XCTAssertNil(r["already"])
  }

  func testExpandSelectAndClearAnswerFromTheElementAsItReadsOnceTheSettleTimeHasPassed() throws {
    // The same for the other verbs: what a press or a write showed for a moment, and the app put back, is not the
    // state the element is in.
    let f = mac.nodes["ok"]!.frame
    mac.nodes["more"] = NodeInfo(role: "AXButton", label: "More sailings", actions: ["AXPress"], frame: f)
    mac.states["more"] = AXState(expanded: false)
    mac.nodes["tab"] = NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Fares", actions: ["AXPress"], frame: f)
    mac.states["tab"] = AXState(selected: false)
    mac.attrResults = ["AXDisclosing": .notSettable("AXDisclosing"), "AXExpanded": .notSettable("AXExpanded"),
                       "AXSelected": .notSettable("AXSelected")]
    mac.onPress = { [unowned self] e in
      if e == "more" { mac.states[e]?.expanded = true; mac.onPause = { self.mac.states[e]?.expanded = false } }
      if e == "tab" { mac.states[e]?.selected = true; mac.onPause = { self.mac.states[e]?.selected = false } }
    }
    var r = try verb("more", "expand")
    XCTAssertEqual(mac.log.filter { $0 == "perform more AXPress" }.count, 1, "pressed once")
    XCTAssertEqual(r["effect"] as? String, "no_effect", "expand")
    XCTAssertEqual(r["expanded"] as? Bool, false, "expand")
    XCTAssertNil(r["already"], "expand")
    mac.onPause = nil
    r = try verb("tab", "select")
    XCTAssertEqual(mac.log.filter { $0 == "perform tab AXPress" }.count, 1, "pressed once")
    XCTAssertEqual(r["effect"] as? String, "no_effect", "select")
    XCTAssertEqual(r["selected"] as? Bool, false, "select")
    XCTAssertNil(r["already"], "select")
    // A field that the app fills again once it was emptied.
    mac.attrResults = [:]
    mac.onPause = { [unowned self] in mac.values["field"] = "abc" }
    r = try verb("field", "clear")
    XCTAssertTrue(mac.log.contains("attr field AXValue=string(\"\")"), "the write went")
    XCTAssertEqual(r["effect"] as? String, "no_effect", "clear")
    XCTAssertNil(r["already"], "clear")
  }

  func testCheckPressesWhenTheValueWriteIsRefusedOrIgnored() throws {
    mac.onPress = { [unowned self] e in mac.values[e] = mac.values[e] == "1" ? "0" : "1" }
    mac.attrResults["AXValue"] = .unsupported("AXError -25205")
    XCTAssertEqual(try verb("box", "check")["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0 == "perform box AXPress" }.count, 1)
    mac.attrResults = [:]; mac.ignoredAttrs = ["AXValue"]; mac.log = []
    XCTAssertEqual(try verb("box", "uncheck")["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0 == "perform box AXPress" }.count, 1)
  }

  /// A box whose value macOS says is read-only and that has no press takes nothing by accessibility.
  func testCheckOnAReadOnlyBoxWithNoPressSaysSoAndSendsNothing() throws {
    mac.nodes["lamp"] = NodeInfo(role: "AXCheckBox", label: "Lit", value: "0", actions: [], frame: mac.nodes["box"]!.frame)
    mac.values["lamp"] = "0"
    mac.attrResults["AXValue"] = .notSettable("AXValue")
    for name in ["check", "uncheck"] {
      mac.values["lamp"] = name == "check" ? "0" : "1"
      let e = error { try self.verb("lamp", name) }
      XCTAssertEqual(e?.code, .failed, name)
      XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action", "\(name): the reason scroll_to gives for an element that does not take it")
      XCTAssertEqual(e?.retryable, false, "\(name): the same call would be refused again")
      XCTAssertEqual(e?.detail, "the checkBox refused the value (AXValue is not settable) and has no press; nothing was done. Click it instead")
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") }, "nothing was pressed")
    // A read-only box that has a press is pressed, as before.
    mac.onPress = { [unowned self] e in mac.values[e] = mac.values[e] == "1" ? "0" : "1" }
    XCTAssertEqual(try verb("box", "check")["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0 == "perform box AXPress" }.count, 1)
    // A write that was refused for another cause, or taken and ignored, keeps its own words: neither is a read-only
    // value. What reason each carries is not this test's business.
    mac.attrResults["AXValue"] = .unsupported("AXError -25205")
    mac.values["lamp"] = "0"
    XCTAssertEqual(error { try self.verb("lamp", "check") }?.detail, "the checkBox refused the value and has no press; nothing was done. Click it instead")
    mac.attrResults = [:]; mac.ignoredAttrs = ["AXValue"]
    XCTAssertEqual(error { try self.verb("lamp", "check") }?.detail, "the checkBox ignored the value and has no press")
  }

  func testUncertainCheckIsReadBackNeverPressed() throws {
    mac.attrResults["AXValue"] = .failed("AXError -25200")
    XCTAssertEqual(error { try self.verb("box", "check") }?.code, .failed)
    XCTAssertFalse(mac.log.contains("perform box AXPress"), "an uncertain write is never followed by a press")
    mac.landsWhenUncertain = true; mac.values["box"] = "0"
    XCTAssertEqual(try verb("box", "check")["effect"] as? String, "changed", "it landed: read back as done")
  }

  func testRadioButtonsAndOtherRolesRefuseUncheck() {
    XCTAssertEqual(error { try self.verb("radio", "uncheck") }?.code, .failed)
    XCTAssertEqual(error { try self.verb("ok", "check") }?.code, .failed)
  }

  func testAVerbTheElementDoesNotTakeIsRefusedForGoodWithOneReason() {
    // Nothing was done, and the same call would be refused again: never retryable, with one reason for every verb.
    mac.states["row"] = AXState(expanded: false)
    mac.attrResults = ["AXDisclosing": .unsupported("x"), "AXExpanded": .unsupported("x")]
    mac.elementAttrResults["ok"] = .unsupported("AXError -25205")
    // Each sentence names the way that works: the same call never will.
    mac.nodes["text"] = NodeInfo(role: "AXStaticText", label: "Berth", frame: mac.nodes["ok"]!.frame)
    let said: [(e: String, name: String, detail: String)] = [
      ("ok", "check", "check needs a checkbox, switch or radio button, not button; press it instead"),
      ("field", "check", "check needs a checkbox, switch or radio button, not textField"),
      ("radio", "uncheck", "a radio button is unchecked by checking another"),
      ("box", "expand", "checkBox has no expanded state; press it instead"),
      ("text", "collapse", "staticText has no expanded state and no press; aim at the control that opens it instead"),
      ("row", "expand", "row cannot be expanded through accessibility; nothing was done. Click the control that opens it instead"),
      ("row", "collapse", "row cannot be collapsed through accessibility; nothing was done. Click the control that closes it instead"),
      ("ok", "clear", "the element refused the value; nothing was written. Where it takes typing, select its text and type over it instead"),
      ("ok", "scroll_to", "button cannot scroll itself into view (no AXScrollToVisible); scroll its container instead"),
    ]
    for (e, name, detail) in said {
      mac.states["row"] = AXState(expanded: name == "collapse")
      let refused = error { try self.verb(e, name) }
      XCTAssertEqual(refused?.code, .failed, "\(name) \(e)")
      XCTAssertEqual(refused?.retryable, false, "\(name) \(e)")
      XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action", "\(name) \(e): \(refused?.detail ?? "not refused")")
      XCTAssertEqual(refused?.detail, detail, "\(name) \(e)")
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") }, "nothing was pressed")

    // A write the app took and then ignored was sent. With nothing left to press it fails as it did, with no such reason.
    mac.attrResults = [:]; mac.ignoredAttrs = ["AXValue"]; mac.nodes["box"]!.actions = []
    let ignored = error { try self.verb("box", "check") }
    XCTAssertEqual(ignored?.detail, "the checkBox ignored the value and has no press")
    XCTAssertNil(ignored?.extra["reason"])
    // The same box refusing the write outright: nothing was done.
    mac.ignoredAttrs = []; mac.attrResults["AXValue"] = .unsupported("AXError -25205")
    let refused = error { try self.verb("box", "check") }
    XCTAssertEqual(refused?.detail, "the checkBox refused the value and has no press; nothing was done. Click it instead")
    XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action")
    // A row whose write was taken and changed nothing is not one that cannot be expanded at all.
    mac.attrResults = [:]; mac.ignoredAttrs = ["AXDisclosing", "AXExpanded"]; mac.states["row"] = AXState(expanded: false)
    let taken = error { try self.verb("row", "expand") }
    XCTAssertEqual(taken?.detail, "row cannot be expanded")
    XCTAssertNil(taken?.extra["reason"])
  }

  func testAStateThatCouldNotBeReadIsNotAnElementWithoutIt() {
    // The app did not answer the read, so nothing is known about the element: nothing is sent, and the refusal is
    // not the certain one. It may be sent again, and it says why.
    mac.states["row"] = AXState(expanded: false)
    mac.unreadableStates = ["row", "ok"]
    // A cell is selected through its row: a row whose state does not read is not a cell that cannot be selected.
    mac.nodes["cell"] = NodeInfo(role: "AXCell", frame: mac.nodes["ok"]!.frame)
    mac.parents["cell"] = "row"
    for (e, name) in [("row", "expand"), ("row", "collapse"), ("ok", "select"), ("cell", "select")] {
      let failed = error { try self.verb(e, name) }
      XCTAssertEqual(failed?.code, .failed, "\(name) \(e)")
      XCTAssertEqual(failed?.detail, "the element's state could not be read, so \(name) sent nothing; read the element before retrying", "\(name) \(e)")
      XCTAssertEqual(failed?.retryable, true, "\(name) \(e)")
      XCTAssertEqual(failed?.extra["reason"] as? String, "state_unknown", "\(name) \(e)")
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("attr") || $0.hasPrefix("select-child") }, "nothing was sent")
  }

  func testAVerbThatCannotReadTheStateSendsOneThing() throws {
    // What reaches the box: a write the app takes, and a press. A press flips the box, as a real one does, so a
    // press after a write that landed would put it back where it was.
    var presses = 0, pauses = 0
    mac.onPress = { [unowned self] e in presses += 1; mac.values[e] = mac.values[e] == "1" ? "0" : "1" }
    mac.onPause = { pauses += 1 }
    mac.unreadableStates = ["box", "field"]
    func asked() -> [String] { mac.log.filter { $0.hasPrefix("attr") || $0.hasPrefix("perform") || $0.hasPrefix("select-child") } }
    var r = try verb("box", "check")
    XCTAssertEqual(asked(), ["attr box AXValue=int(1)"], "the write, and nothing after it")
    XCTAssertEqual(presses, 0)
    XCTAssertEqual(mac.values["box"], "1", "the box is where the write put it")
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertEqual(r["reason"] as? String, "state_unknown", "the answer says why nothing was read back")
    XCTAssertNil(r["checked"])
    XCTAssertNil(r["already"])
    XCTAssertLessThan(pauses, 10, "nothing reads back, so there is nothing to wait for")
    mac.log = []
    r = try verb("box", "uncheck")
    XCTAssertEqual(asked(), ["attr box AXValue=int(0)"])
    XCTAssertEqual([presses, mac.values["box"] == "0" ? 1 : 0], [0, 1])
    XCTAssertEqual([r["effect"] as? String, r["reason"] as? String], ["unknown", "state_unknown"])
    // A write refused as not settable sent nothing, so the press is the one thing that reaches the box.
    mac.log = []
    mac.attrResults["AXValue"] = .unsupported("AXValue is not settable")
    r = try verb("box", "check")
    XCTAssertEqual(asked(), ["attr box AXValue=int(1)", "perform box AXPress"])
    XCTAssertEqual([presses, mac.values["box"] == "1" ? 1 : 0], [1, 1], "one press, and the box is where it put it")
    XCTAssertEqual([r["effect"] as? String, r["reason"] as? String], ["unknown", "state_unknown"])
    XCTAssertLessThan(pauses, 10)
    // No press to send either: nothing was done, and the same call would be refused again.
    mac.nodes["box"]!.actions = []
    mac.log = []
    let refused = error { try self.verb("box", "check") }
    XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(refused?.retryable, false)
    XCTAssertEqual([presses, mac.values["box"] == "1" ? 1 : 0], [1, 1], "nothing reached the box")
    // clear writes once and has no press: it answers the same way, without waiting for a value that does not read.
    mac.attrResults = [:]; mac.log = []; pauses = 0
    r = try verb("field", "clear")
    XCTAssertEqual(asked(), ["attr field AXValue=string(\"\")"])
    XCTAssertEqual([r["effect"] as? String, r["reason"] as? String], ["unknown", "state_unknown"])
    XCTAssertNil(r["already"])
    XCTAssertLessThan(pauses, 10)
    // A state that reads says what the write did, and the answer names no reason.
    mac.unreadableStates = []; mac.nodes["box"]!.actions = ["AXPress"]; mac.values["box"] = "0"; mac.log = []; presses = 0
    r = try verb("box", "check")
    XCTAssertEqual([r["effect"] as? String, r["checked"] as? Bool == true ? "checked" : "not"], ["changed", "checked"])
    XCTAssertNil(r["reason"])
    XCTAssertEqual(presses, 0)
  }

  func testExpandAndCollapse() throws {
    mac.states["row"] = AXState(expanded: false)
    XCTAssertEqual(try verb("row", "expand")["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("attr row AXDisclosing=bool(true)"))
    mac.log = []
    XCTAssertEqual(try verb("row", "expand")["effect"] as? String, "no_effect")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") })
    XCTAssertEqual(try verb("row", "collapse")["effect"] as? String, "changed")
    XCTAssertEqual(mac.states["row"]?.expanded, false)
  }

  func testExpandAndCollapseSayAlreadyAndTheStateTheyRead() throws {
    mac.states["row"] = AXState(expanded: true)
    var r = try verb("row", "expand")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["already"] as? Bool, true)
    XCTAssertEqual(r["expanded"] as? Bool, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") || $0.hasPrefix("perform") }, "nothing was sent")
    r = try verb("row", "collapse")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["already"])
    XCTAssertEqual(r["expanded"] as? Bool, false)
    r = try verb("row", "collapse")
    XCTAssertEqual(r["already"] as? Bool, true)
    XCTAssertEqual(r["expanded"] as? Bool, false)
  }

  func testExpandPressesARowsTriangleWhenTheAttributesAreRefused() throws {
    mac.states["row"] = AXState(expanded: false)
    mac.parents["tri"] = "row"
    mac.attrResults = ["AXDisclosing": .unsupported("x"), "AXExpanded": .unsupported("x")]
    mac.onPress = { [unowned self] e in if e == "tri" { mac.states["row"]?.expanded = true } }
    XCTAssertEqual(try verb("row", "expand")["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("perform tri AXPress"))
  }

  func testExpandWithoutAnExpandedStateIsRefused() {
    XCTAssertEqual(error { try self.verb("ok", "expand") }?.code, .failed)
    XCTAssertFalse(mac.log.contains("perform ok AXPress"), "a plain button is never toggled blind")
  }

  func testSelectFallsBackToItsTable() throws {
    mac.states["row"] = AXState(selected: false)
    mac.parents["row"] = "table"
    mac.attrResults["AXSelected"] = .unsupported("x")
    XCTAssertEqual(try verb("row", "select")["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("select-child row in table"))
    mac.log = []
    XCTAssertEqual(try verb("row", "select")["effect"] as? String, "no_effect")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("select-child") })
  }

  func testSelectSaysAlreadyAndWhatItRead() throws {
    mac.states["row"] = AXState(selected: false)
    var r = try verb("row", "select")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["already"], "it was selected now, not before")
    XCTAssertEqual(r["selected"] as? Bool, true)
    mac.log = []
    r = try verb("row", "select")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["already"] as? Bool, true)
    XCTAssertEqual(r["selected"] as? Bool, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") || $0.hasPrefix("select-child") || $0.hasPrefix("perform") }, "nothing was sent")
    // A cell in an outline is selected through its row, and says so though its own state stays false.
    mac.nodes["cell"] = NodeInfo(role: "AXCell", label: "Timetable", frame: mac.nodes["row"]!.frame)
    mac.parents["cell"] = "row"
    mac.states["row"] = AXState(selected: false)
    mac.states["cell"] = AXState(selected: false)
    r = try verb("cell", "select")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["already"])
    XCTAssertEqual(r["selected"] as? Bool, true)
    r = try verb("cell", "select")
    XCTAssertEqual(r["already"] as? Bool, true)
    XCTAssertEqual(r["selected"] as? Bool, true)
  }

  func testASelectThatShowsAMomentAfterThePressIsReadOnceItShows() throws {
    // Nothing but a press selects this one, and it reads unselected until the app has caught up.
    mac.nodes["tab"] = NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Timetable", actions: ["AXPress"], frame: mac.nodes["row"]!.frame)
    mac.states["tab"] = AXState(selected: false)
    mac.attrResults["AXSelected"] = .unsupported("x")
    var pauses = 0
    mac.onPress = { [unowned self] e in mac.onPause = { pauses += 1; if pauses == 2 { self.mac.states[e]?.selected = true } } }
    let r = try verb("tab", "select")
    XCTAssertEqual(mac.log.filter { $0 == "perform tab AXPress" }.count, 1, "pressed once")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["selected"] as? Bool, true)
    XCTAssertNil(r["already"])
  }

  func testSelectRefusesWhatHasNoSelectedStateAndNeverPressesIt() {
    // A plain button has nothing to read a selection from: a press would be a click, not a selection.
    let refused = error { try self.verb("ok", "select") }
    XCTAssertEqual(refused?.code, .failed)
    XCTAssertEqual(refused?.detail, "button has no selected state; press it instead")
    XCTAssertEqual(refused?.retryable, false)
    XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("attr") || $0.hasPrefix("select-child") }, "nothing was sent")
    // A row that refuses every way of selecting it and has no press: nothing was done either.
    mac.states["row"] = AXState(selected: false)
    mac.attrResults["AXSelected"] = .unsupported("x")
    let none = error { try self.verb("row", "select") }
    XCTAssertEqual(none?.detail, "row cannot be selected through accessibility; nothing was done. Click it instead")
    XCTAssertEqual(none?.extra["reason"] as? String, "unsupported_action")
    // One whose write was taken and changed nothing was sent: it fails as it did.
    mac.attrResults = [:]; mac.ignoredAttrs = ["AXSelected"]
    let taken = error { try self.verb("row", "select") }
    XCTAssertEqual(taken?.detail, "row cannot be selected")
    XCTAssertNil(taken?.extra["reason"])
  }

  func testSelectOnWhatSitsInARowNamesTheRow() {
    // A label or a link in a cell has no selected state of its own. A label has no press, and a press on the link
    // would follow it: the row is what takes the selection, and the refusal says so.
    mac.nodes["cell"] = NodeInfo(role: "AXCell", frame: mac.nodes["ok"]!.frame)
    mac.nodes["label"] = NodeInfo(role: "AXStaticText", label: "Vessel", value: "Harbour Island", frame: mac.nodes["ok"]!.frame)
    mac.nodes["link"] = NodeInfo(role: "AXLink", label: "Timetable", actions: ["AXPress"], frame: mac.nodes["ok"]!.frame)
    mac.parents = ["row": "table", "cell": "row", "label": "cell", "link": "cell"]
    mac.states["row"] = AXState(selected: false)
    for e in ["label", "link"] {
      let refused = error { try self.verb(e, "select") }
      XCTAssertEqual(refused?.detail, "\(e == "label" ? "staticText" : "link") has no selected state; select the row it is in instead", e)
      XCTAssertEqual(refused?.retryable, false, e)
      XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action", e)
    }
    // A row that has no selected state either is not named: the link has its press, the label has nothing.
    mac.states["row"] = AXState()
    XCTAssertEqual(error { try self.verb("link", "select") }?.detail, "link has no selected state; press it instead")
    XCTAssertEqual(error { try self.verb("label", "select") }?.detail, "staticText has no selected state and no press; aim at the row or the control it belongs to instead")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("attr") || $0.hasPrefix("select-child") }, "nothing was sent")
  }

  func testSelectReadsATabThatCarriesItsSelectionAsItsValue() throws {
    // A tab or a radio button with no AXSelected says which one is chosen by its value, as a checked box does.
    mac.nodes["tab"] = NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Fares", value: "0", actions: ["AXPress"], frame: mac.nodes["ok"]!.frame)
    mac.values["tab"] = "0"
    mac.attrResults["AXSelected"] = .unsupported("AXError -25205")
    mac.onPress = { [unowned self] e in mac.values[e] = "1" }
    var pauses = 0
    mac.onPause = { pauses += 1 }
    var r = try verb("tab", "select")
    XCTAssertEqual(mac.log.filter { $0 == "perform tab AXPress" }.count, 1, "pressed once")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["selected"] as? Bool, true)
    XCTAssertNil(r["already"])
    XCTAssertLessThan(pauses, 10, "its value shows the press at once: no half second spent on a selected state it does not have")
    mac.log = []
    r = try verb("tab", "select")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["already"] as? Bool, true)
    XCTAssertEqual(r["selected"] as? Bool, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("attr") }, "nothing was sent")
  }

  func testInAPageAVerbIsRefusedOnWhatHasNoSuchStateAndNothingIsSent() throws {
    // A browser answers "not expanded" and "not selected" for whatever element of a page is asked: a checkbox reads
    // as closed, a plain button and a link as unselected. Neither is a state of theirs, and a press there is a click.
    mac.nodes["link"] = NodeInfo(role: "AXLink", label: "Timetable", actions: ["AXPress"], frame: mac.nodes["ok"]!.frame)
    mac.webArea = ["box", "ok", "link"]
    for e in ["box", "ok", "link"] { mac.states[e] = AXState(selected: false, expanded: false) }
    // Listing AXSelected does not make a button one that can be selected: for a selection the role decides.
    mac.listed = ["box": ["AXSelected"], "ok": ["AXSelected"], "link": ["AXSelected"]]
    mac.attrResults = ["AXDisclosing": .notSettable("AXDisclosing"), "AXExpanded": .notSettable("AXExpanded"),
                       "AXSelected": .notSettable("AXSelected")]
    var presses = 0
    mac.onPress = { [unowned self] e in presses += 1; if e == "box" { mac.values[e] = mac.values[e] == "1" ? "0" : "1" } }
    let said: [(e: String, name: String, detail: String)] = [
      ("box", "expand", "checkBox has no expanded state; press it instead"),
      ("box", "collapse", "checkBox has no expanded state; press it instead"),
      ("ok", "expand", "button has no expanded state; press it instead"),
      ("ok", "select", "button has no selected state; press it instead"),
      ("box", "select", "checkBox has no selected state; press it instead"),
      ("link", "select", "link has no selected state; press it instead"),
    ]
    for (e, name, detail) in said {
      let refused = error { try self.verb(e, name) }
      XCTAssertEqual(refused?.detail, detail, "\(name) \(e)")
      XCTAssertEqual(refused?.code, .failed, "\(name) \(e)")
      XCTAssertEqual(refused?.retryable, false, "\(name) \(e): the same call would be refused again")
      XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action", "\(name) \(e)")
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("attr") || $0.hasPrefix("select-child") }, "nothing was sent")
    XCTAssertEqual(presses, 0)
    XCTAssertEqual(mac.values["box"], "0", "the box is as it was")
  }

  func testInAPageAVerbStillActsOnWhatHasTheState() throws {
    // A disclosure of a page lists AXExpanded, and a tab, an option and a row are what a page lets be selected.
    let f = mac.nodes["ok"]!.frame
    mac.nodes["more"] = NodeInfo(role: "AXButton", label: "More sailings", actions: ["AXPress"], frame: f)
    mac.nodes["tab"] = NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Fares", actions: ["AXPress"], frame: f)
    mac.nodes["option"] = NodeInfo(role: "AXStaticText", label: "Harbour Island", actions: ["AXPress"], frame: f)
    mac.webArea = ["more", "tab", "option", "row", "ok"]
    for e in ["more", "tab", "option", "row"] { mac.states[e] = AXState(selected: false, expanded: false) }
    mac.listed["more"] = ["AXExpanded"]
    mac.attrResults = ["AXDisclosing": .notSettable("AXDisclosing"), "AXExpanded": .notSettable("AXExpanded"),
                       "AXSelected": .notSettable("AXSelected")]
    mac.onPress = { [unowned self] e in
      let open = mac.states[e]?.expanded == true
      if e == "more" { mac.states[e]?.expanded = !open } else { mac.states[e]?.selected = true }
    }
    var r = try verb("more", "expand")
    XCTAssertEqual([r["effect"] as? String, r["expanded"] as? Bool == true ? "open" : "closed"], ["changed", "open"])
    XCTAssertEqual(try verb("more", "expand")["already"] as? Bool, true)
    r = try verb("more", "collapse")
    XCTAssertEqual([r["effect"] as? String, r["expanded"] as? Bool == false ? "closed" : "open"], ["changed", "closed"])
    XCTAssertEqual(mac.log.filter { $0 == "perform more AXPress" }.count, 2, "one press to open it and one to close it")
    for e in ["tab", "option"] {
      r = try verb(e, "select")
      XCTAssertEqual([r["effect"] as? String, r["selected"] as? Bool == true ? "selected" : "not"], ["changed", "selected"], e)
      XCTAssertEqual(try verb(e, "select")["already"] as? Bool, true, e)
    }
    // A row of a page takes the write, as a row of an app does.
    mac.attrResults["AXSelected"] = nil
    r = try verb("row", "select")
    XCTAssertEqual([r["effect"] as? String, r["selected"] as? Bool == true ? "selected" : "not"], ["changed", "selected"])
    // Whatever says that it is open or selected has that state, whatever its role and whatever it lists.
    mac.states["ok"] = AXState(selected: true, expanded: true)
    XCTAssertEqual(try verb("ok", "expand")["already"] as? Bool, true)
    XCTAssertEqual(try verb("ok", "select")["already"] as? Bool, true)
  }

  func testClear() throws {
    XCTAssertEqual(try verb("field", "clear")["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "")
    XCTAssertEqual(try verb("field", "clear")["effect"] as? String, "no_effect")
    XCTAssertEqual(try verb("pw", "clear")["effect"] as? String, "unknown", "a secure field is cleared without reading it")
  }

  func testClearSaysAlreadyForAnEmptyFieldAndNeverForASecureOne() throws {
    var r = try verb("field", "clear")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["already"], "it held text")
    mac.log = []
    r = try verb("field", "clear")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["already"] as? Bool, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") }, "nothing was written")
    XCTAssertNil(try verb("pw", "clear")["already"], "a secure field is never read, so it cannot say it was empty")
  }

  func testAClearThatShowsAMomentAfterTheWriteIsReadOnceItShows() throws {
    // The app takes the write at once and the field empties a moment later, as a field in a page does.
    mac.ignoredAttrs = ["AXValue"]
    var pauses = 0
    mac.onPause = { [unowned self] in
      guard mac.log.contains(where: { $0.hasPrefix("attr field AXValue") }) else { return }
      pauses += 1; if pauses == 2 { mac.values["field"] = "" }
    }
    var r = try verb("field", "clear")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["already"])
    // A write the app takes and never applies is still no effect, and not a field that was empty already.
    mac.onPause = nil; mac.values["field"] = "abc"
    r = try verb("field", "clear")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertNil(r["already"])
  }

  /// A window for the elements `scroll_to` is sent to: `visible` is said only where the walk up the parents reaches one.
  func underWindow(_ elements: String...) {
    mac.nodes["win"] = NodeInfo(role: "AXWindow", frame: mac.windows[7]!.frame)
    mac.nodes["app"] = NodeInfo(role: "AXApplication")
    mac.parents["win"] = "app"
    for e in elements { mac.parents[e] = "win" }
  }

  func testScrollTo() throws {
    mac.nodes["far"] = NodeInfo(role: "AXButton", label: "Far", actions: ["AXPress", "AXScrollToVisible"], frame: CGRect(x: 150, y: 2000, width: 60, height: 30))
    underWindow("far")
    mac.onPerform = { [unowned self] e in if e == "far" { mac.nodes["far"]!.frame = CGRect(x: 150, y: 300, width: 60, height: 30) } }
    let r = try verb("far", "scroll_to")
    XCTAssertTrue(mac.log.contains("perform far AXScrollToVisible"))
    XCTAssertEqual(r["visible"] as? Bool, true)
    XCTAssertEqual(r["effect"] as? String, "changed")
  }

  func testAScrollToThatShowsAMomentAfterTheActionIsReadOnceItShows() throws {
    // A page in a browser answers the action at once and moves a moment later.
    mac.nodes["far"] = NodeInfo(role: "AXButton", label: "Far", actions: ["AXPress", "AXScrollToVisible"], frame: CGRect(x: 150, y: 2000, width: 60, height: 30))
    underWindow("far")
    var pauses = 0
    mac.onPerform = { [unowned self] e in
      guard e == "far" else { return }
      mac.onPause = { pauses += 1; if pauses == 2 { self.mac.nodes["far"]!.frame = CGRect(x: 150, y: 300, width: 60, height: 30) } }
    }
    let r = try verb("far", "scroll_to")
    XCTAssertEqual(mac.log.filter { $0 == "perform far AXScrollToVisible" }.count, 1, "asked once")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["visible"] as? Bool, true)
    XCTAssertNil(r["already"])
    XCTAssertLessThan(pauses, 10, "read once it showed, not after the whole wait")
  }

  func testScrollToWaitsOnlyWhileTheElementIsOutOfView() throws {
    var pauses = 0
    mac.onPerform = { [unowned self] _ in mac.onPause = { pauses += 1 } }
    // One the action never brings into view is given the half second, then read where it is.
    mac.nodes["far"] = NodeInfo(role: "AXButton", label: "Far", actions: ["AXPress", "AXScrollToVisible"], frame: CGRect(x: 150, y: 2000, width: 60, height: 30))
    underWindow("far")
    var r = try verb("far", "scroll_to")
    XCTAssertGreaterThanOrEqual(pauses, 10, "waited for it to come into view")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["visible"] as? Bool, false)
    XCTAssertNil(r["already"])
    // One in view is still asked, since a frame read before the action may be an old one, and is not waited for.
    // It is no effect and visible, never already: something was sent.
    mac.nodes["near"] = NodeInfo(role: "AXButton", label: "Near", actions: ["AXPress", "AXScrollToVisible"], frame: CGRect(x: 150, y: 300, width: 60, height: 30))
    underWindow("far", "near")
    mac.onPause = nil; pauses = 0
    r = try verb("near", "scroll_to")
    XCTAssertTrue(mac.log.contains("perform near AXScrollToVisible"))
    XCTAssertLessThan(pauses, 10, "in view: nothing to wait for")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["visible"] as? Bool, true)
    XCTAssertNil(r["already"])
  }

  /// A row of a list that shows y 150 to 300, in a window that shows y 100 to 500.
  func listed(_ row: CGRect, list: NodeInfo? = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 150, y: 150, width: 300, height: 150))) {
    mac.nodes["item"] = NodeInfo(role: "AXButton", label: "Rack 40", actions: ["AXPress", "AXScrollToVisible"], frame: row)
    mac.nodes["list"] = list
    underWindow("list")
    mac.parents["item"] = "list"
  }
  let hidden = CGRect(x: 150, y: 420, width: 60, height: 30)   // inside the window, below what the list shows
  let shown = CGRect(x: 150, y: 200, width: 60, height: 30)

  func testScrollToDoesNotCallARowItsListHidesVisible() throws {
    var pauses = 0
    mac.onPerform = { [unowned self] _ in mac.onPause = { pauses += 1 } }
    listed(hidden)
    let r = try verb("item", "scroll_to")
    XCTAssertEqual(mac.log.filter { $0 == "perform item AXScrollToVisible" }.count, 1)
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["visible"] as? Bool, false, "inside the window, and its list hides it")
    XCTAssertGreaterThanOrEqual(pauses, 10, "waited for it to come into view")
    // A list with no size shows nothing of it.
    listed(hidden, list: NodeInfo(role: "AXScrollArea", frame: CGRect(x: 150, y: 420, width: 300, height: 0)))
    XCTAssertEqual(try verb("item", "scroll_to")["visible"] as? Bool, false)
    // A list further up hides it just as well, whatever sits between.
    listed(hidden, list: NodeInfo(role: "AXGroup", frame: CGRect(x: 150, y: 400, width: 300, height: 80)))
    mac.nodes["outer"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 150, y: 150, width: 300, height: 150))
    mac.parents["list"] = "outer"; mac.parents["outer"] = "win"
    XCTAssertEqual(try verb("item", "scroll_to")["visible"] as? Bool, false)
  }

  func testScrollToReadsARowOnceItComesIntoItsListsView() throws {
    var pauses = 0
    listed(hidden)
    mac.onPerform = { [unowned self] e in
      guard e == "item" else { return }
      mac.onPause = { pauses += 1; if pauses == 2 { self.mac.nodes["item"]!.frame = self.shown } }
    }
    let r = try verb("item", "scroll_to")
    XCTAssertEqual(mac.log.filter { $0 == "perform item AXScrollToVisible" }.count, 1, "asked once")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["visible"] as? Bool, true)
    XCTAssertGreaterThanOrEqual(pauses, 2, "waited while its list hid it")
    XCTAssertLessThan(pauses, 10, "read once it showed, not after the whole wait")
  }

  func testScrollToLeavesVisibleOutWhereAParentDoesNotSayItsFrame() throws {
    // The row reads in view, and nothing says what its list shows: not guessed, in either direction.
    for list in [NodeInfo(role: "AXScrollArea"), NodeInfo(role: "AXGroup"), nil] {
      listed(shown, list: list)
      let r = try verb("item", "scroll_to")
      XCTAssertTrue(mac.log.contains("perform item AXScrollToVisible"))
      XCTAssertNil(r["visible"], "\(list?.role ?? "a parent that cannot be read")")
      XCTAssertEqual(r["effect"] as? String, "no_effect")
    }
    // Nor where the parents end before a window: what is above was not looked at.
    listed(shown)
    mac.parents["list"] = nil
    XCTAssertNil(try verb("item", "scroll_to")["visible"])
    // A list that does say it, under a window: said. The application above the window has no frame and is not asked.
    listed(shown)
    XCTAssertEqual(try verb("item", "scroll_to")["visible"] as? Bool, true)
  }

  func testScrollToLeavesVisibleOutWhereFramesCannotSay() throws {
    // Outside a parent that is not a scroll area: a box on a page that clips its rows and one that lets them show
    // past its edge read the same.
    listed(hidden, list: NodeInfo(role: "AXGroup", frame: CGRect(x: 150, y: 150, width: 300, height: 150)))
    var r = try verb("item", "scroll_to")
    XCTAssertNil(r["visible"])
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    // A parent with no size has no box to be outside of, and says nothing.
    listed(shown, list: NodeInfo(role: "AXGroup", frame: CGRect(x: 150, y: 150, width: 300, height: 0)))
    XCTAssertEqual(try verb("item", "scroll_to")["visible"] as? Bool, true)
    // A frame one point thick, at the edge of its list: what a browser that clips its own frames reports for a row
    // the list hides, and what a rule across a page reports too. Not said until the row reads whole.
    var pauses = 0
    listed(CGRect(x: 150, y: 299, width: 60, height: 1))
    mac.onPerform = { [unowned self] _ in mac.onPause = { pauses += 1 } }
    r = try verb("item", "scroll_to")
    XCTAssertNil(r["visible"])
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertGreaterThanOrEqual(pauses, 10, "waited for it to read whole")
    pauses = 0
    mac.onPerform = { [unowned self] _ in mac.onPause = { pauses += 1; if pauses == 2 { self.mac.nodes["item"]!.frame = self.shown } } }
    r = try verb("item", "scroll_to")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["visible"] as? Bool, true)
    XCTAssertLessThan(pauses, 10)
  }

  func testScrollToCallsWhatAPageGivesNoExtentOutOfViewUntilItShows() throws {
    // A browser that cuts an element's frame to what shows of it gives a paragraph below the fold of a page no
    // height, at the page's lower edge. Nothing of it shows: out of view, as a read counts it.
    let page = NodeInfo(role: "AXWebArea", frame: CGRect(x: 100, y: 150, width: 600, height: 350))
    let cut = CGRect(x: 150, y: 500, width: 60, height: 0)
    var pauses = 0
    mac.onPerform = { [unowned self] _ in mac.onPause = { pauses += 1 } }
    listed(cut, list: page)
    var r = try verb("item", "scroll_to")
    XCTAssertEqual(mac.log.filter { $0 == "perform item AXScrollToVisible" }.count, 1)
    XCTAssertEqual(r["visible"] as? Bool, false, "nothing of it shows")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertGreaterThanOrEqual(pauses, 10, "waited for it to come into view")
    // The page moves a moment after it answers, and the paragraph then has its frame.
    pauses = 0
    mac.onPerform = { [unowned self] _ in mac.onPause = { pauses += 1; if pauses == 2 { self.mac.nodes["item"]!.frame = self.shown } } }
    r = try verb("item", "scroll_to")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["visible"] as? Bool, true)
    XCTAssertLessThan(pauses, 10, "read once it showed")
    // A wheel on its ref has nowhere to land, as on any element of which nothing shows: refused, and nothing is
    // posted. scroll_to is the act that brings it up.
    mac.onPerform = nil; mac.onPause = nil
    listed(cut, list: page)
    let wheel = error { try self.act(.scroll, "item") { $0.dy = 1 } }
    XCTAssertEqual(wheel?.code, .badRequest)
    XCTAssertEqual(wheel?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty)
    // Outside a page an element with no extent is one its app does not show at all: not said, as before.
    listed(cut)
    XCTAssertNil(try verb("item", "scroll_to")["visible"])
  }

  func testScrollToTakesAPopoverAsTheViewOfWhatIsInIt() throws {
    // A popover hangs over the edge of its window (x 100 to 700): a row in it past that edge is on screen, and a
    // read lists it as in view. One test for both.
    let over = CGRect(x: 720, y: 200, width: 60, height: 30)
    listed(over, list: NodeInfo(role: "AXPopover", frame: CGRect(x: 600, y: 150, width: 300, height: 200)))
    var r = try verb("item", "scroll_to")
    XCTAssertEqual(r["visible"] as? Bool, true)
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    // A list inside the popover hides what it hides.
    mac.nodes["inner"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 600, y: 150, width: 100, height: 200))
    mac.parents["item"] = "inner"; mac.parents["inner"] = "list"
    XCTAssertEqual(try verb("item", "scroll_to")["visible"] as? Bool, false)
    // A popover that does not meet the window is not one of its own, and outside the window is out of view.
    listed(over, list: NodeInfo(role: "AXPopover", frame: CGRect(x: 710, y: 150, width: 300, height: 200)))
    r = try verb("item", "scroll_to")
    XCTAssertEqual(r["visible"] as? Bool, false)
  }

  func testScrollToTakesASheetAsTheViewOfWhatIsInItToo() throws {
    // A sheet wider than its window (x 100 to 700): a row in it past that edge is where the sheet shows it.
    let over = CGRect(x: 720, y: 200, width: 60, height: 30)
    listed(over, list: NodeInfo(role: "AXSheet", frame: CGRect(x: 50, y: 150, width: 800, height: 200)))
    XCTAssertEqual(try verb("item", "scroll_to")["visible"] as? Bool, true)
    // A menu is held to the window, as it was.
    listed(over, list: NodeInfo(role: "AXMenu", frame: CGRect(x: 50, y: 150, width: 800, height: 200)))
    XCTAssertEqual(try verb("item", "scroll_to")["visible"] as? Bool, false)
  }

  // MARK: 5. choose: a dropdown brought to an option by its text

  private let slot = CGRect(x: 150, y: 150, width: 120, height: 24)
  private func choose(_ e: String, _ text: String, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    try act(.action, e) { $0.action = "choose"; $0.text = text; edit(&$0) }
  }
  private func performed(_ e: String, _ action: String = "AXPress") -> Int { mac.log.filter { $0 == "perform \(e) \(action)" }.count }
  private func typed() -> String {
    mac.posted.compactMap { if case .key(let k) = $0, k.down { return k.unicode ?? "<\(k.keyCode)>" } else { return nil } }.joined()
  }
  /// Marks a control as one of a Chromium page, where every element lists ChromeAXNodeId among its attributes. A
  /// page's field without the mark is a WebKit one: its browser comes to the front when the field is given the
  /// keyboard focus from the background.
  private func chromium(_ e: String) { mac.webArea = [e]; mac.listed[e] = ["ChromeAXNodeId"] }
  /// A pop-up button "pop" that shows `value`. Its menu "pop.m" and items "pop.m.0"... are under it from the start
  /// when it lists them closed, else once a press opens it. A press on an item sets the value and closes the menu.
  private func popUp(_ items: [String], value: String, listsClosed: Bool = true, web: Bool = false, itemsPress: Bool = true) {
    mac.nodes["pop"] = NodeInfo(role: "AXPopUpButton", label: "Deck", value: value, actions: ["AXPress"], frame: slot)
    mac.values["pop"] = value
    if web { mac.webArea = ["pop"] }
    let list = { [unowned self] in
      mac.nodes["pop.m"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"])
      mac.parents["pop.m"] = "pop"
      for (i, name) in items.enumerated() {
        mac.nodes["pop.m.\(i)"] = NodeInfo(role: "AXMenuItem", label: name, actions: itemsPress ? ["AXPress"] : [])
        mac.parents["pop.m.\(i)"] = "pop.m"
      }
    }
    if listsClosed { list() }
    mac.onPress = { [unowned self] e in
      if e == "pop" { list(); mac.openMenuElement = "pop.m" }
      if e.hasPrefix("pop.m."), let i = Int(e.dropFirst(6)) { mac.values["pop"] = items[i]; mac.openMenuElement = nil }
    }
    mac.onFocus = { [unowned self] e in mac.focused = e }
  }
  /// A button "btn" a page uses as a dropdown: a press draws the list "list" with rows "list.0"..., which the button
  /// names as its own. A press on a row writes its name on the button and takes the list away again. As it opens,
  /// the page gives the button the keyboard focus; with `takesFocus` false the focus stays wherever it was.
  private func pageDropdown(_ items: [String], shows: String, takesFocus: Bool = true) {
    mac.nodes["btn"] = NodeInfo(role: "AXPopUpButton", label: shows, actions: ["AXPress", "AXShowMenu"], frame: slot)
    mac.nodes["list"] = NodeInfo(role: "AXList")
    mac.webArea = ["btn"]
    mac.states["btn"] = AXState(expanded: false)
    mac.onFocus = { [unowned self] e in mac.focused = e }
    let close = { [unowned self] in
      for i in items.indices { mac.nodes["list.\(i)"] = nil; mac.parents["list.\(i)"] = nil }
      mac.linked["btn"] = nil; mac.states["btn"] = AXState(expanded: false)
    }
    mac.onPress = { [unowned self] e in
      if e == "btn" {
        for (i, name) in items.enumerated() {
          mac.nodes["list.\(i)"] = NodeInfo(role: "AXStaticText", label: name, actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: CGFloat(30 * (i + 1))))
          mac.parents["list.\(i)"] = "list"
        }
        mac.linked["btn"] = ["list"]; mac.states["btn"] = AXState(expanded: true)
        if takesFocus { mac.focused = "btn" }
      }
      if e.hasPrefix("list."), let i = Int(e.dropFirst(5)) { mac.nodes["btn"]!.label = items[i]; close() }
    }
    mac.onPost = { ev in if case .key(let k) = ev, k.down, k.keyCode == Keys.escape { close() } }
  }

  /// A page "page" with a button "btn" that names no list of its own. A press draws "menu" elsewhere in the page,
  /// as a list or (`asList` false) as a plain group, with rows "menu.0"... A press on a row writes its name on the
  /// button and takes the rows away. The page also has a line of text with an option's words in it and a list of
  /// its own, both there all along. As it opens, the page gives the button the keyboard focus. With `toggles`, a
  /// press on the button while its rows are up takes them away, as a click on it does. With `answersWhenGone`, what
  /// the page took away is out of the page and still answers when it is asked, rows and frames and all, as it does
  /// in a browser on WebKit.
  private func unlinkedDropdown(_ items: [String], shows: String, asList: Bool = true, toggles: Bool = false, answersWhenGone: Bool = false) {
    let below = { [slot] (n: Int) in slot.offsetBy(dx: 0, dy: CGFloat(30 * n)) }
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["btn"] = NodeInfo(role: "AXPopUpButton", label: shows, actions: ["AXPress", "AXShowMenu"], frame: slot)
    mac.nodes["note"] = NodeInfo(role: "AXStaticText", label: "Full board is served on deck 2", actions: ["AXPress"], frame: below(8))
    mac.nodes["nav"] = NodeInfo(role: "AXList", frame: below(9))
    mac.nodes["nav.0"] = NodeInfo(role: "AXStaticText", label: "Timetable", actions: ["AXPress"], frame: below(9))
    for e in ["btn", "note", "nav"] { mac.parents[e] = "page" }
    mac.parents["nav.0"] = "nav"
    mac.webArea = ["btn"]
    mac.states["btn"] = AXState(expanded: false)
    mac.onFocus = { [unowned self] e in mac.focused = e }
    let close = { [unowned self] in
      if answersWhenGone { mac.parents["menu"] = nil }
      else { for e in ["menu"] + items.indices.map({ "menu.\($0)" }) { mac.nodes[e] = nil; mac.parents[e] = nil } }
      mac.states["btn"] = AXState(expanded: false)
    }
    mac.onPress = { [unowned self] e in
      if e == "btn", toggles, mac.parents["menu"] == "page" { close(); return }
      if e == "btn" {
        mac.nodes["menu"] = NodeInfo(role: asList ? "AXList" : "AXGroup", frame: below(1))
        mac.parents["menu"] = "page"
        for (i, name) in items.enumerated() {
          mac.nodes["menu.\(i)"] = NodeInfo(role: "AXStaticText", label: name, actions: ["AXPress"], frame: below(i + 1))
          mac.parents["menu.\(i)"] = "menu"
        }
        mac.states["btn"] = AXState(expanded: true)
        mac.focused = "btn"
      }
      if e.hasPrefix("menu."), let i = Int(e.dropFirst(5)) { mac.nodes["btn"]!.label = items[i]; close() }
    }
    mac.onPost = { ev in if case .key(let k) = ev, k.down, k.keyCode == Keys.escape { close() } }
  }

  func testChooseReadsAListThePageDrawsElsewhereAndAMissSaysWhatItOffers() throws {
    unlinkedDropdown(["None", "Breakfast", "Full board"], shows: "None")
    let r = try choose("btn", "full")
    XCTAssertEqual(r["chosen"] as? String, "Full board")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(r["opened"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.2"), 1)
    XCTAssertEqual(performed("note"), 0, "words that were in the page all along are not an option")
    XCTAssertEqual(performed("btn", "AXShowMenu"), 0)

    // The list that appeared is the control's: every option of it, and none of a list that was there before.
    unlinkedDropdown(["None", "Breakfast", "Full board"], shows: "None")
    mac.attrResults["AXExpanded"] = .unsupported("not settable")
    let e = error { try self.choose("btn", "Lunch") }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(e?.extra["options"] as? [String], ["None", "Breakfast", "Full board"])
    XCTAssertEqual(mac.states["btn"]?.expanded, false, "closed again")
    XCTAssertTrue(e?.detail.contains("The list was closed again. Nothing was chosen.") == true, e?.detail ?? "")

    // "Break" could be Breakfast or Breakfast and dinner: seen, because the whole list was read. The refusal names
    // the two, and says that a list was opened for this and closed again.
    unlinkedDropdown(["Breakfast", "Breakfast and dinner"], shows: "None")
    mac.attrResults["AXExpanded"] = .unsupported("not settable")
    let two = error { try self.choose("btn", "break") }
    XCTAssertEqual(two?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(two?.extra["candidates"] as? [String], ["Breakfast", "Breakfast and dinner"])
    XCTAssertEqual(two?.extra["matches"] as? Int, 2)
    XCTAssertEqual(two?.extra["opened"] as? String, "ax_press")
    XCTAssertNil(two?.extra["closed"])
    XCTAssertEqual(two?.detail, "\"break\" matches 2 options: Breakfast, Breakfast and dinner. Name one in full. The list was closed again. Nothing was chosen.")
    XCTAssertEqual(mac.states["btn"]?.expanded, false)
  }

  func testWhatAPageDrawsWithoutAListIsNotReadAsOptions() {
    // The button put up a group of texts and no list. An option is what the control offers in a list or a menu:
    // text that appeared in the page and holds the wanted words is not one, so nothing of it is pressed. What the
    // control offers was not read: that is the answer, with the way that is left.
    unlinkedDropdown(["None", "Breakfast", "Full board"], shows: "None", asList: false)
    let e = error { try self.choose("btn", "full") }
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["read"] as? Int, 0)
    XCTAssertEqual(e?.extra["options"] as? [String], [])
    XCTAssertEqual(e?.extra["opened"] as? String, "ax_press")
    XCTAssertEqual(e?.retryable, false, "the button was pressed: not a call to send again as it is")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform menu") || $0.hasPrefix("perform note") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty, "and nothing is clicked")
    XCTAssertEqual(e?.detail, "no option matches \"full\": the control listed no options, so what it offers could not be read. "
                     + "Open the control with a press or a click, read the window, and press the option by its ref. The list was closed again. Nothing was chosen.")
    XCTAssertEqual(mac.states["btn"]?.expanded, false)
  }

  func testAListThePageDrawsAgainWhereOneWasIsNotTheControls() {
    // The page keeps a list of its own and draws it again every moment: a new element each time, in the same place
    // and under the same name. One of its rows holds the wanted words. It did not come up for this call, so it is
    // not the control's list, and what the button put up is no list.
    unlinkedDropdown(["None", "Breakfast"], shows: "None", asList: false)
    var drawn = 0
    mac.onPause = { [unowned self] in
      let old = drawn == 0 ? "nav" : "nav#\(drawn)"
      drawn += 1
      let new = "nav#\(drawn)"
      for e in [old, old + ".0"] { mac.nodes[e] = nil; mac.parents[e] = nil }
      mac.nodes[new] = NodeInfo(role: "AXList", frame: slot.offsetBy(dx: 0, dy: 270))
      mac.nodes[new + ".0"] = NodeInfo(role: "AXStaticText", label: "Full board timetable", actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: 270))
      mac.parents[new] = "page"; mac.parents[new + ".0"] = new
    }
    let e = error { try self.choose("btn", "full") }
    XCTAssertGreaterThan(drawn, 0)
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform nav") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// A page "page" with a combo box "combo" that names no list of its own. Keys typed while the field has the
  /// keyboard go into it, and `listAfter` pauses after the page last heard text go into the field it draws the list
  /// "menu" with the cabins that hold the text (never, when nil). A press on a row writes its words into the field
  /// and takes the list away. The field says that it is expanded while its list is up, as a combo box does that
  /// keeps aria-expanded. The page also writes a line that holds the field's text, and draws that line again
  /// as a new element at every pause. The page is a WebKit one unless `chromium`: its field lists
  /// AXBlockQuoteLevel, as every element of such a page does, a focus written to its field
  /// brings the app to the front, a selection written to the field is answered and changes nothing, a press on
  /// the field gives it the page's focus and brings nothing forward (unless `pressFocuses` is false), and a value
  /// written to a field is typed by the page into the field that has its focus, or nowhere, which the page hears
  /// as it hears keys.
  private func comboPage(_ cabins: [String], holds text: String = "", listAfter: Int? = 1, chromium: Bool = false, presses: Bool = true,
                         pressFocuses: Bool = true) {
    let below = { [slot] (n: Int) in slot.offsetBy(dx: 0, dy: CGFloat(30 * n)) }
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin class", value: text, actions: presses ? ["AXPress"] : [], frame: slot)
    mac.parents["combo"] = "page"
    mac.values["combo"] = text
    mac.states["combo"] = AXState(expanded: false)
    mac.webArea = ["combo"]
    mac.listed["combo"] = chromium ? ["ChromeAXNodeId"] : ["AXBlockQuoteLevel"]
    mac.stealFocusOnFocus = !chromium
    mac.selectionResult = chromium ? .unsupported("no selection write") : .ok
    mac.ignoresSelectionWrite = !chromium
    mac.focused = nil
    // A new page: a list that the page before it left up is gone with that page.
    for old in Array(mac.nodes.keys) where old == "menu" || old.hasPrefix("menu.") { mac.nodes[old] = nil; mac.parents[old] = nil }
    var pageFocus: String?   // the field that has the page's focus, whichever app is in front
    let takesPageFocus = { [unowned self] (e: String) in
      guard !chromium else { return }
      pageFocus = e
      mac.states[e, default: AXState()].focused = true
    }
    mac.onFocus = { [unowned self] e in mac.focused = e; takesPageFocus(e) }
    var ticks = 0, heardAt: Int?, line = "status"
    mac.writesLandIn = chromium ? nil : { _ in
      if pageFocus != nil { heardAt = ticks }
      return pageFocus
    }
    let status = { [unowned self] in
      mac.nodes[line] = nil; mac.parents[line] = nil
      line = "status.\(ticks)"
      mac.nodes[line] = NodeInfo(role: "AXStaticText", label: "status cabin=\(mac.values["combo"] ?? "") committed=", actions: ["AXPress"], frame: below(8))
      mac.parents[line] = "page"
    }
    status()
    mac.onPost = { [unowned self] ev in
      guard case .key(let k) = ev, k.down, let u = k.unicode, mac.focused == "combo" else { return }
      mac.values["combo", default: ""] += u
      heardAt = ticks
    }
    mac.onPause = { [unowned self] in
      ticks += 1
      status()
      guard let listAfter, let at = heardAt, ticks - at >= listAfter, mac.parents["menu"] == nil, let typed = mac.values["combo"] else { return }
      mac.nodes["menu"] = NodeInfo(role: "AXList", frame: below(1))
      mac.parents["menu"] = "page"
      mac.states["combo", default: AXState()].expanded = true
      for (i, name) in cabins.enumerated() where name.lowercased().contains(typed.lowercased()) {
        mac.nodes["menu.\(i)"] = NodeInfo(role: "AXStaticText", label: name, actions: ["AXPress"], frame: below(i + 1))
        mac.parents["menu.\(i)"] = "menu"
      }
    }
    mac.onPress = { [unowned self] e in
      if e == "combo", pressFocuses { takesPageFocus(e) }
      guard e.hasPrefix("menu."), let i = Int(e.dropFirst(5)) else { return }
      mac.values["combo"] = cabins[i]
      for gone in ["menu"] + cabins.indices.map({ "menu.\($0)" }) { mac.nodes[gone] = nil; mac.parents[gone] = nil }
      mac.states["combo", default: AXState()].expanded = false
      heardAt = nil
    }
  }
  private func inFront() throws {
    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
  }

  func testTextThePageWritesIsNeverTakenForAnOption() throws {
    // The field holds "Suite", typed and never chosen, and its page writes a line with the field's text in it,
    // which it draws again every moment: text that is new each time the page is looked over, and that holds the
    // wanted words. It is no option. The control listed nothing, so nothing but the control is pressed, nothing is
    // clicked, and the refusal says what stands in the way: the text is in the field already.
    comboPage(["Standard", "Suite"], holds: "Suite", listAfter: nil)
    try inFront()
    let e = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform status") }, "\(mac.log)")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") }, ["perform combo AXPress"])
    XCTAssertTrue(mac.posted.isEmpty, "no click, and no key after text the field already holds")
    XCTAssertEqual(e?.detail, "the field already held \"Suite\" and listed no options for it, and none came up when the same text was written again. "
                     + "Empty the field first (set_field with no text), then choose again. Nothing was chosen.")

    // The same line once this call has typed the text into an empty field: an echo of it, and no option either.
    comboPage(["Standard", "Suite"], listAfter: nil)
    mac.log = []; mac.posted = []
    let echo = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertEqual(typed(), "Suite")
    XCTAssertEqual(echo?.extra["reason"] as? String, "nothing_listed", "the keys are in the field, and it listed nothing for them")
    XCTAssertEqual(echo?.extra["value_after"] as? String, "Suite", "the text could not be taken out again, and the refusal says so")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform status") }, "\(mac.log)")

    // Where the field takes no selection write at all, the same refusal comes before anything is typed.
    comboPage(["Standard", "Suite"], holds: "Suite", listAfter: nil, chromium: true)
    mac.log = []; mac.posted = []
    let plain = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(plain?.extra["reason"] as? String, "unsupported_action")
    XCTAssertTrue(plain?.detail.hasPrefix("the field already holds this text and lists no options for it, so nothing was typed into it.") == true, plain?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAListThatComesUpAMomentAfterTheTypedTextIsRead() throws {
    // The page draws the field's list a moment after the text is typed, and the field names no list of its own. So
    // the page is looked over again after the typing, and not only after the ways of opening that came before it.
    comboPage(["Inside cabin", "Outside cabin", "Suite"], listAfter: 4, chromium: true)
    let r = try choose("combo", "Inside")
    XCTAssertEqual(r["chosen"] as? String, "Inside cabin")
    XCTAssertEqual(r["filtered"] as? Bool, true)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, true, "the page wrote the option into the field")
    XCTAssertEqual(typed(), "Inside")
    XCTAssertEqual(performed("menu.0"), 1)
    XCTAssertEqual(mac.values["combo"], "Inside cabin")
    XCTAssertNil(r["opened"], "the press and the focus opened nothing")
    XCTAssertNil(r["closed"])
    XCTAssertTrue(mac.log.contains("focus combo"), "a field of a Chromium page takes the focus where it is")

    // The same with the window in front, where a field of a WebKit page is given the focus too.
    comboPage(["Inside cabin", "Outside cabin", "Suite"], listAfter: 4)
    mac.log = []; mac.posted = []
    try inFront()
    let f = try choose("combo", "Suite") { $0.method = .foreground }
    XCTAssertEqual(f["chosen"] as? String, "Suite")
    XCTAssertEqual(f["method_used"] as? String, "foreground")
    XCTAssertEqual(typed(), "Suite")
    XCTAssertEqual(performed("menu.2"), 1)
    XCTAssertEqual(f["verified"] as? Bool, false, "the field holds what this call typed")
    XCTAssertEqual(f["effect"] as? String, "changed", "the list went away on the press")
    XCTAssertTrue(mac.log.contains("focus combo"))
  }

  func testAPageIsLookedOverAFewTimesAfterEachThingThatCanBringAListUp() {
    // A long page takes a while to look over, so it is not looked over at every wait: once after each way of
    // opening and after the typed text, and then at widening gaps, six times at most after each.
    comboPage(["Inside cabin"], listAfter: nil, chromium: true)
    var atKeys: Int?
    let heard = mac.onPost
    mac.onPost = { [unowned self] ev in
      if atKeys == nil { atKeys = mac.glanced["page"] ?? 0 }
      heard?(ev)
    }
    let e = error { try self.choose("combo", "Inside") }
    XCTAssertEqual(e?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual((mac.glanced["page"] ?? 0) - (atKeys ?? 0), 6, "after the typed text")
    // Before it: one glance to find the page and one look before anything is sent, one look after the press, and
    // four after the focus, while the flow waits 600 ms for a list.
    XCTAssertEqual(atKeys, 7)
  }

  func testChooseStopsAfterAnUncertainFilterWrite() {
    for selection in [false, true] {
      setUp()
      comboPage(["Inside cabin", "Suite"], chromium: selection)
      let unknown = AXOutcome.failed("AXError -25204")
      if selection { mac.selectionResult = unknown } else { mac.setResult = unknown }
      let e = error { try self.choose("combo", "Suite") }
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
      XCTAssertEqual(e?.retryable, false)
      // Chromium can focus the field to expose its list before filtering. No focus or write follows the failure.
      let actions = mac.log.filter { $0 == "focus combo" || $0.hasPrefix("set ") || $0.hasPrefix("replace-selection ") }
      XCTAssertEqual(actions, selection ? ["focus combo", "replace-selection combo Suite"] : ["set combo Suite"])
      XCTAssertEqual(typed(), "")
    }
  }

  func testAChoiceThatTakesTheControlAwayIsNotWaitedOn() throws {
    // A select that leaves its page with the choice, as one does that jumps to another page: the control goes with
    // its menu, and a menu item has no chosen state of its own. Nothing is left that could come to read as chosen,
    // so nothing is waited for, neither after the press nor for a read-back, and the reply says that the choice
    // was not read back.
    /// Lets a press on an item of "pop" do `after` to the control, and returns the waits that followed that press:
    /// the read-back's steps of a tenth of a second, and the shorter looks after the step that chose.
    func waits(_ after: @escaping () -> Void) -> () -> (readBack: Int, looks: Int) {
      var at: Int?
      let menu = mac.onPress
      mac.onPress = { [unowned self] e in
        menu?(e)
        guard e.hasPrefix("pop.m.") else { return }
        after()
        at = mac.paused.count
      }
      return { [unowned self] in
        let later = mac.paused[(at ?? mac.paused.count)...]
        return (later.filter { $0 == 0.1 }.count, later.filter { $0 == 0.05 }.count)
      }
    }
    let leaves = { [unowned self] in
      for e in ["pop", "pop.m", "pop.m.0", "pop.m.1"] { mac.nodes[e] = nil; mac.parents[e] = nil }
      mac.values["pop"] = nil; mac.openMenuElement = nil
    }
    let crossings = ["Day crossing", "Night crossing"]

    // Its items are listed while it is closed, and the press on one is taken behind.
    popUp(crossings, value: crossings[0])
    var waited = waits(leaves)
    var r = try choose("pop", "Night crossing")
    XCTAssertEqual(performed("pop.m.1"), 1)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(r["value_after"] as? String, "")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(waited().readBack, 0)
    XCTAssertEqual(waited().looks, 0)

    // What answers in its place is no longer the control: an element of another role, with nothing to show.
    setUp()
    popUp(crossings, value: crossings[0])
    waited = waits { [unowned self] in
      leaves()
      mac.nodes["pop"] = NodeInfo(role: "AXUnknown")
    }
    r = try choose("pop", "Night crossing")
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(waited().readBack, 0)
    XCTAssertEqual(waited().looks, 0)

    // With the window in front a page's select puts up its menu, the option is pressed in it, and the page is
    // gone with the control.
    setUp()
    popUp(crossings, value: crossings[0], listsClosed: false, web: true)
    try inFront()
    waited = waits(leaves)
    r = try choose("pop", "Night crossing") { $0.method = .foreground }
    XCTAssertEqual(r["opened"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(r["value_after"] as? String, "")
    XCTAssertEqual(waited().readBack, 0)

    // An app that does not answer in time still has the control, and a control that shows nothing new yet may be
    // slow to say: both have their time.
    setUp()
    popUp(crossings, value: crossings[0])
    waited = waits { [unowned self] in
      mac.values["pop"] = crossings[0]
      mac.liveReadOverride["pop"] = .unresponsive
    }
    r = try choose("pop", "Night crossing")
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(waited().readBack, 8)
    XCTAssertEqual(waited().looks, 10)
  }

  func testATypedNameIsNotWaitedOnOnceItsListIsGone() throws {
    // The option's whole name was typed into the field as its filter, the option was pressed, and the page took the
    // list away. The field shows that name, which this call put there, so it says nothing of the choice, and the
    // row that was pressed went with its list: nothing is left that could come to read as chosen. The reply says
    // at once that the choice was not read back, and that the list went away on the press.
    /// The read-back's steps of a tenth of a second after a press on a row of the list, once `after` has done to
    /// the page what it does on that press.
    func readBack(_ after: @escaping () -> Void = {}) -> () -> Int {
      var at: Int?
      let page = mac.onPress
      mac.onPress = { [unowned self] e in
        page?(e)
        guard e.hasPrefix("menu.") else { return }
        after()
        at = mac.paused.count
      }
      return { [unowned self] in mac.paused[(at ?? mac.paused.count)...].filter { $0 == 0.1 }.count }
    }
    let cabins = ["Inside cabin", "Outside cabin", "Suite"]
    let list = slot.offsetBy(dx: 0, dy: 30), suite = slot.offsetBy(dx: 0, dy: 90)
    comboPage(cabins, listAfter: 4)
    try inFront()
    var steps = readBack()
    var f = try choose("combo", "Suite") { $0.method = .foreground }
    XCTAssertEqual(f["chosen"] as? String, "Suite")
    XCTAssertEqual(typed(), "Suite")
    XCTAssertEqual(f["verified"] as? Bool, false, "the field holds what this call typed")
    XCTAssertEqual(f["effect"] as? String, "changed", "the list went away on the press")
    XCTAssertEqual(steps(), 0)

    // What the page took away can go on answering when it is asked, as it does in a browser on WebKit. It is out
    // of the page all the same, and its row says nothing more.
    comboPage(cabins, listAfter: 4)
    mac.posted = []
    steps = readBack { [unowned self] in
      mac.nodes["menu"] = NodeInfo(role: "AXList", frame: list)
      mac.nodes["menu.2"] = NodeInfo(role: "AXStaticText", label: "Suite", actions: ["AXPress"], frame: suite)
      mac.parents["menu.2"] = "menu"
    }
    f = try choose("combo", "Suite") { $0.method = .foreground }
    XCTAssertEqual(f["verified"] as? Bool, false)
    XCTAssertEqual(f["effect"] as? String, "changed")
    XCTAssertEqual(steps(), 0)

    // A list that is still up after the press may yet mark its row: the read-back has its time.
    comboPage(cabins, listAfter: 4)
    mac.posted = []
    steps = readBack { [unowned self] in
      mac.nodes["menu"] = NodeInfo(role: "AXList", frame: list)
      mac.parents["menu"] = "page"
      mac.nodes["menu.2"] = NodeInfo(role: "AXStaticText", label: "Suite", actions: ["AXPress"], frame: suite)
      mac.parents["menu.2"] = "menu"
    }
    f = try choose("combo", "Suite") { $0.method = .foreground }
    XCTAssertEqual(f["verified"] as? Bool, false)
    XCTAssertEqual(steps(), 8)
  }

  func testAListDrawnAgainAsANewElementKeepsTheReadBackWaiting() throws {
    // The option's whole name was typed into the field, the option was pressed, and the page took its list away and
    // drew it again at once as a new element, as a page does that renders its list anew on every change. The list
    // that was read is gone and its row with it, and the field shows the name this call typed. A list that offers
    // the option stands all the same, so that one look is not the answer: the options are read again before the
    // wait ends, and it goes on while they hold the option.
    let cabins = ["Inside cabin", "Outside cabin", "Suite"]
    let list = slot.offsetBy(dx: 0, dy: 30), suite = slot.offsetBy(dx: 0, dy: 90)
    /// One choice of "Suite" by its whole name in such a page, where the list drawn again goes `goneAfter` pauses
    /// after the press (never, when nil): the reply, and the read-back's steps of a tenth of a second.
    func chooseSuite(goneAfter: Int?) throws -> (reply: JSON, steps: Int) {
      let drawnAgain = ["relist", "relist.2"]
      for old in drawnAgain { mac.nodes[old] = nil; mac.parents[old] = nil }
      comboPage(cabins, listAfter: 4)
      mac.posted = []
      mac.log = []
      var at: Int?
      let page = mac.onPress, tick = mac.onPause
      mac.onPress = { [unowned self] e in
        page?(e)
        guard e.hasPrefix("menu."), at == nil else { return }
        mac.nodes["relist"] = NodeInfo(role: "AXList", frame: list)
        mac.parents["relist"] = "page"
        mac.nodes["relist.2"] = NodeInfo(role: "AXStaticText", label: "Suite", actions: ["AXPress"], frame: suite)
        mac.parents["relist.2"] = "relist"
        at = mac.paused.count
      }
      mac.onPause = { [unowned self] in
        tick?()
        guard let at, let goneAfter, mac.paused.count - at == goneAfter else { return }
        for gone in drawnAgain { mac.nodes[gone] = nil; mac.parents[gone] = nil }
      }
      let reply = try choose("combo", "Suite") { $0.method = .foreground }
      return (reply, mac.paused[(at ?? mac.paused.count)...].filter { $0 == 0.1 }.count)
    }
    try inFront()
    // The new list goes three pauses later: it was slow to close. The wait ends there, and the reply says that the
    // choice was not read back and that something changed.
    var (f, steps) = try chooseSuite(goneAfter: 3)
    XCTAssertEqual(performed("menu.2"), 1)
    XCTAssertEqual(performed("relist.2"), 0, "the option is sent once")
    XCTAssertEqual(f["chosen"] as? String, "Suite")
    XCTAssertEqual(f["verified"] as? Bool, false)
    XCTAssertEqual(f["effect"] as? String, "changed", "the list went away")
    XCTAssertEqual(f["value_after"] as? String, "Suite")
    XCTAssertEqual(steps, 3)

    // The new list stands for the whole wait: only then does the reply say that nothing was seen to change.
    (f, steps) = try chooseSuite(goneAfter: nil)
    XCTAssertEqual(performed("relist.2"), 0)
    XCTAssertEqual(f["verified"] as? Bool, false)
    XCTAssertEqual(f["effect"] as? String, "no_effect")
    XCTAssertEqual(steps, 8)
  }

  func testAFieldOfAWebKitPageGetsNoWriteThroughItsSelection() throws {
    // A browser on WebKit answers a write through the selection of a field of its page and leaves the field as it
    // was. So the text is not sent that way there. Behind, a field that takes no press then had nothing at all
    // sent to it, and the refusal that names the call with the window in front invites that call.
    comboPage(["Inside cabin", "Suite"], presses: false)
    let e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(e?.retryable, true, "nothing was sent, and the same act works with the window in front")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection") }, "\(mac.log)")
    XCTAssertTrue(e?.detail.hasSuffix("Send choose again with method foreground. Nothing was sent.") == true, e?.detail ?? "")

    // With the window in front the text is typed at once: the keys follow the wait for a list, and nothing waits
    // for a write that changes nothing.
    comboPage(["Inside cabin", "Outside cabin", "Suite"])
    mac.log = []; mac.posted = []
    try inFront()
    var atKeys: Int?
    let heard = mac.onPost
    mac.onPost = { [unowned self] ev in
      if atKeys == nil, case .key = ev { atKeys = mac.paused.count }
      heard?(ev)
    }
    let f = try choose("combo", "Suite") { $0.method = .foreground }
    XCTAssertEqual(f["chosen"] as? String, "Suite")
    XCTAssertEqual(typed(), "Suite")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection") }, "\(mac.log)")
    XCTAssertEqual(mac.paused[..<(atKeys ?? 0)].last, 0.1, "the last wait before the keys was for a list")

    // A field that holds the text already keeps the write, and the refusal that says so.
    comboPage(["Standard", "Suite"], holds: "Suite", listAfter: nil)
    mac.log = []; mac.posted = []
    let held = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertEqual(held?.extra["reason"] as? String, "unsupported_action")
    XCTAssertTrue(held?.detail.hasPrefix("the field already held \"Suite\" and listed no options for it") == true, held?.detail ?? "")
    XCTAssertTrue(mac.log.contains("replace-selection combo Suite"), "\(mac.log)")

    // A page that is no Chromium one and is not known as one of a browser on WebKit either keeps the write: its
    // browser may take it, as one on Gecko does. Here the field takes the text that way and no key follows it.
    // This page draws its list for keys and for a written value only, so nothing is listed.
    setUp()
    comboPage(["Inside cabin", "Outside cabin", "Suite"])
    mac.listed["combo"] = nil
    mac.ignoresSelectionWrite = false
    try inFront()
    let other = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertTrue(mac.log.contains("replace-selection combo Suite"), "\(mac.log)")
    XCTAssertEqual(typed(), "", "the text went in through the selection")
    XCTAssertEqual(other?.extra["reason"] as? String, "nothing_listed")
  }

  func testARefusalAfterKeysWereTypedDoesNotSayThatNothingWasSent() throws {
    // The field has the keyboard focus and takes no press, so the text is typed into it and nothing else went out
    // before the keys. The page takes the text out again and lists nothing. The keys were sent all the same: the
    // refusal does not say that nothing was, and does not invite the same call again.
    /// The page empties the field once the whole text was typed into it.
    func emptiesTheField() {
      let tick = mac.onPause
      mac.onPause = { [unowned self] in
        tick?()
        if typed() == "Suite" { mac.values["combo"] = "" }
      }
    }
    // A field of a Chromium page that takes no write through its selection, behind.
    comboPage(["Inside cabin", "Suite"], listAfter: nil, chromium: true, presses: false)
    mac.focused = "combo"
    emptiesTheField()
    var e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(typed(), "Suite")
    XCTAssertEqual(mac.values["combo"], "")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.retryable, false, "keys were typed")
    XCTAssertTrue(e?.detail.hasSuffix("press the option by its ref. Nothing was chosen.") == true, e?.detail ?? "")

    // The person takes the window while the text is typed: two keys went down and the rest was not sent. The
    // refusal says what the field holds now, and does not invite the same call again.
    setUp()
    comboPage(["Inside cabin", "Suite"], listAfter: nil, chromium: true, presses: false)
    mac.focused = "combo"
    let hears = mac.onPost
    mac.onPost = { [unowned self] ev in
      hears?(ev)
      if mac.values["combo"] == "Su" { _ = runner.leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "key") }
    }
    e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertEqual(typed(), "Su")
    XCTAssertEqual(e?.retryable, false, "two keys went down")
    XCTAssertEqual(e?.extra["value_after"] as? String, "Su")

    // A refusal before the first key still says that nothing was sent, and invites the same call again: here the
    // person took the window just as the text was about to be typed.
    setUp()
    comboPage(["Inside cabin", "Suite"], listAfter: nil, chromium: true, presses: false)
    mac.focused = "combo"
    mac.focusedSecure = { [unowned self] in
      _ = runner.leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "key")
      return false
    }
    e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertTrue(mac.posted.isEmpty, "\(mac.posted)")
    XCTAssertEqual(e?.retryable, true, "no key went down")
    XCTAssertTrue(e?.detail.hasSuffix("Nothing was sent.") == true, e?.detail ?? "")

    // A field of a WebKit page with the window in front, where no write goes through the selection first.
    setUp()
    comboPage(["Inside cabin", "Suite"], listAfter: nil, presses: false)
    mac.focused = "combo"
    emptiesTheField()
    try inFront()
    e = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertEqual(typed(), "Suite")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.retryable, false, "keys were typed")
    XCTAssertTrue(e?.detail.hasSuffix("press the option by its ref. Nothing was chosen.") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection") }, "\(mac.log)")
  }

  func testAFieldOfAWebKitPageIsNotGivenTheKeyboardFocusFromTheBackground() throws {
    // A browser on WebKit comes to the front when a field of its page is given the keyboard focus through
    // accessibility. A background route does not take the front: the focus is not written, nothing is typed, and
    // the refusal names the call that does both. The press, which moves nothing to the front, is still tried. Here
    // it leaves the page's focus where it was, so no value is written to the field either: the page would type it
    // somewhere else.
    comboPage(["Inside cabin", "Suite"], pressFocuses: false)
    var e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "takes_front")
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") }, "\(mac.log)")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") }, "nothing came to the front, so nothing is handed back")
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(performed("combo"), 1)
    XCTAssertEqual(typed(), "")
    XCTAssertEqual(mac.values["combo"], "")
    XCTAssertEqual(e?.retryable, false, "the field was pressed on the way")
    XCTAssertEqual(e?.detail, "the options of this comboBox could not be read in the background: no list came up for it, and what is left is to give its field the keyboard focus. "
                     + "Written to a field of this page from the background, that brings Target to the front, so it was not written. Send choose again with method foreground. Nothing was chosen.")

    // Nothing at all went out to a field that takes no press and no selection write: the same act works in front.
    comboPage(["Inside cabin", "Suite"], presses: false)
    mac.selectionResult = .unsupported("not settable")
    mac.log = []
    e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(e?.retryable, true, "nothing was sent, and the same act works with the window in front")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("focus") || $0.hasPrefix("attr") || $0.hasPrefix("activate") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertTrue(e?.detail.hasSuffix("Send choose again with method foreground. Nothing was sent.") == true, e?.detail ?? "")

    // Keys would not reach the window either: that comes first, and it sent nothing as well.
    mac.keyWindow = 9
    e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "key_window")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("focus") || $0.hasPrefix("attr") || $0.hasPrefix("activate") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertTrue(e?.detail.hasSuffix("So nothing was typed into the control. Send choose again with method foreground. Nothing was sent.") == true, e?.detail ?? "")

    // Method ax sends no keys, and says so as before. The browser stays behind for it as well.
    comboPage(["Inside cabin", "Suite"], pressFocuses: false)
    mac.keyWindow = 7; mac.log = []
    e = error { try self.choose("combo", "Suite") { $0.method = .ax } }
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertTrue(e?.detail.contains("Send choose again without method ax.") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") })

    // A field that has the keyboard focus already needs none written, in any browser: the text is typed where it is.
    comboPage(["Inside cabin", "Suite"], chromium: true)
    mac.focused = "combo"; mac.log = []; mac.posted = []
    let r = try choose("combo", "Suite")
    XCTAssertEqual(r["chosen"] as? String, "Suite")
    XCTAssertEqual(typed(), "Suite")
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") })
  }

  /// A field whose browser may take a write through the selection is sent it on the way to a filter. One that
  /// answers the write and does not show the selection was sent something: the refusal that follows is not the
  /// one of a choose that sent nothing.
  func testASelectionWriteAFieldAnsweredCountsAsSentOnTheWayToAFilter() {
    // A page of neither kind: its field is sent the selection write, and takes no press and no focus from behind.
    func page(_ selection: AXOutcome) {
      comboPage(["Inside cabin", "Suite"], presses: false)
      mac.listed["combo"] = []
      mac.selectionResult = selection
      mac.log = []
    }
    page(.unsupported("the selection is not settable"))
    var e = error { try self.choose("combo", "Suite") }
    XCTAssertTrue(mac.log.contains("replace-selection combo Suite"), "\(mac.log)")
    XCTAssertEqual(e?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(e?.retryable, true, "nothing was sent, and the same act works with the window in front")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertTrue(e?.detail.hasSuffix("Nothing was sent.") == true, e?.detail ?? "")

    page(.answeredNotShown("the selection did not cover the text"))
    e = error { try self.choose("combo", "Suite") }
    XCTAssertTrue(mac.log.contains("replace-selection combo Suite"), "\(mac.log)")
    XCTAssertEqual(e?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(e?.retryable, false, "a write went")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertTrue(e?.detail.hasSuffix("Nothing was chosen.") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["combo"], "")
  }

  func testAFieldOfAWindowThatIsInFrontAlreadyIsGivenTheFocusAsBefore() throws {
    // The same field of a WebKit page, in a window that is the key window of the app in front: there is no front
    // left to take, so the route that asks for none gives the field the focus. The field then says that it has
    // the focus, and takes the text as its value.
    comboPage(["Inside cabin", "Suite"], pressFocuses: false)
    mac.front = 200
    let r = try choose("combo", "Inside")
    XCTAssertEqual(r["chosen"] as? String, "Inside cabin")
    XCTAssertTrue(mac.log.contains("focus combo"))
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set ") }, ["set combo Inside"])
    XCTAssertEqual(typed(), "")
    XCTAssertEqual(r["method_used"] as? String, "ax")

    // Another window of that app has the keyboard: the focus would bring this one over it, and is not written.
    comboPage(["Inside cabin", "Suite"], pressFocuses: false)
    mac.values["combo"] = ""; mac.keyWindow = 9; mac.log = []; mac.posted = []
    let e = error { try self.choose("combo", "Inside") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertEqual(typed(), "")
  }

  func testAFieldOfAWebKitPageThatHasThePagesFocusTakesTheTextAsItsValue() throws {
    // A browser on WebKit hands a value written to a field of its page to the page's editor, which types it into
    // the field that has the page's focus. The press that choose sends first gives the field that focus and brings
    // nothing forward. So behind, the text goes in as the field's value: the page hears it and draws its list, the
    // option is pressed, and no key is sent, no keyboard focus is written and the browser stays where it is.
    comboPage(["Inside cabin", "Outside cabin", "Suite"], listAfter: 4)
    let r = try choose("combo", "Inside")
    XCTAssertEqual(r["chosen"] as? String, "Inside cabin")
    XCTAssertEqual(r["filtered"] as? Bool, true)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, true, "the page wrote the option into the field")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["took_focus"] as? Bool, false)
    XCTAssertEqual(mac.values["combo"], "Inside cabin")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set ") }, ["set combo Inside"])
    XCTAssertEqual(performed("menu.0"), 1)
    XCTAssertTrue(mac.posted.isEmpty, "no key and no click")
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") })
    XCTAssertEqual(mac.front, 100)

    // Method ax sends no key, and needs none here.
    comboPage(["Inside cabin", "Outside cabin", "Suite"])
    mac.log = []; mac.posted = []
    let quiet = try choose("combo", "Outside") { $0.method = .ax }
    XCTAssertEqual(quiet["chosen"] as? String, "Outside cabin")
    XCTAssertEqual(quiet["verified"] as? Bool, true)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")

    // What the field held is replaced, as the page's editor does it: keys go into an empty field only.
    comboPage(["Inside cabin", "Outside cabin", "Suite"], holds: "Out")
    mac.log = []; mac.posted = []
    let over = try choose("combo", "Inside")
    XCTAssertEqual(over["chosen"] as? String, "Inside cabin")
    XCTAssertEqual(mac.values["combo"], "Inside cabin")
    XCTAssertTrue(mac.posted.isEmpty)

    // The field holds the wanted text, typed before and never chosen. Written as a value it is typed again, which
    // the page hears: the list comes up for it and the option is pressed.
    comboPage(["Inside cabin", "Outside cabin", "Suite"], holds: "Suite")
    mac.log = []; mac.posted = []
    let again = try choose("combo", "Suite")
    XCTAssertEqual(again["chosen"] as? String, "Suite")
    XCTAssertEqual(again["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.2"), 1)
    XCTAssertEqual(again["verified"] as? Bool, false, "the field held these words before")
    XCTAssertEqual(again["effect"] as? String, "changed", "the list went away on the press")
    XCTAssertTrue(mac.posted.isEmpty)

    // A text that fits two options is refused with both. The text stays in the field, as text typed by keys does
    // in such a page, and so does the list it brought up: no second value is written to take the text out, since a
    // page hears that as typing too and may list for it again. The refusal says both.
    comboPage(["Inside cabin", "Inside suite", "Suite"])
    mac.log = []; mac.posted = []
    let two = error { try self.choose("combo", "Inside") }
    XCTAssertEqual(two?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(two?.extra["candidates"] as? [String], ["Inside cabin", "Inside suite"])
    XCTAssertEqual(mac.values["combo"], "Inside")
    XCTAssertEqual(two?.extra["value_after"] as? String, "Inside")
    XCTAssertEqual(two?.extra["closed"] as? Bool, false)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set ") }, ["set combo Inside"])
    XCTAssertTrue(mac.posted.isEmpty, "no key and no click")
    XCTAssertTrue(two?.detail.hasSuffix("Name one in full. A list this call opened may still be open: close it before going on. The control now shows \"Inside\".") == true,
                  two?.detail ?? "")

    // A page that types the value nowhere: the field reads as it did. What is left is the keyboard focus, which
    // stays unwritten behind, and the refusal names the call that has the window in front.
    comboPage(["Inside cabin", "Suite"])
    mac.writesLandIn = { _ in nil }
    mac.log = []; mac.posted = []
    let nowhere = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(nowhere?.code, .needsForeground)
    XCTAssertEqual(nowhere?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(nowhere?.retryable, false, "a press and a write went out")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set ") }, ["set combo Suite"])
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 100)
    XCTAssertTrue(nowhere?.detail.hasSuffix("Send choose again with method foreground. Nothing was chosen.") == true, nowhere?.detail ?? "")

    // The app names a password field as its keyboard focus. A value could go there unseen, so none is written,
    // whatever this field says of itself.
    comboPage(["Inside cabin", "Suite"])
    mac.focusedSecure = { true }
    mac.log = []; mac.posted = []
    let secret = error { try self.choose("combo", "Suite") }
    mac.focusedSecure = { false }
    XCTAssertEqual(secret?.extra["reason"] as? String, "takes_front")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)

    // A field of a Chromium page is typed into by keys, also where it says it has the focus: a value written there
    // is reported to the page as a finished change, which a page may act on.
    comboPage(["Inside cabin", "Suite"], chromium: true)
    mac.states["combo"]?.focused = true; mac.focused = "combo"
    mac.log = []; mac.posted = []
    let keys = try choose("combo", "Suite")
    XCTAssertEqual(keys["chosen"] as? String, "Suite")
    XCTAssertEqual(typed(), "Suite")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") }, "\(mac.log)")

    // With the window in front the text is typed by keys, as before, and no value is written.
    comboPage(["Inside cabin", "Suite"])
    mac.log = []; mac.posted = []
    try inFront()
    let front = try choose("combo", "Inside") { $0.method = .foreground }
    XCTAssertEqual(front["chosen"] as? String, "Inside cabin")
    XCTAssertEqual(typed(), "Inside")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") }, "\(mac.log)")
  }

  func testTextThatWentIntoTheFieldAndListedNothingEndsTheChoice() throws {
    // The text went into the field of a WebKit page as its value, behind, and the page listed nothing for it. That
    // is the answer, and it ends the choice. The keyboard focus that was held back would put the same text into
    // the same field with the window in front, so the refusal is not the one that sends the call there. It still
    // names that call, for a list that comes up only with the window in front.
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    let e = error { try self.choose("combo", "Hammock") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual(e?.extra["read"] as? Int, 0)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["value_after"] as? String, "Hammock")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set ") }, ["set combo Hammock"])
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(e?.detail, "no option matches \"Hammock\": the text went into the field, and the comboBox listed nothing for it. "
                     + "Most likely it offers nothing for this text: read the window, or send another text. If its list comes up only with the window in front, send choose again with method foreground. "
                     + "The control now shows \"Hammock\".")

    // A list that came up with no row in it is the same answer.
    comboPage(["Inside cabin", "Suite"])
    mac.log = []; mac.posted = []
    let empty = error { try self.choose("combo", "Hammock") }
    XCTAssertEqual(empty?.extra["reason"] as? String, "nothing_listed")
    XCTAssertNil(empty?.extra["closed"])

    // The field holds that text from a call before. Written as a value it is typed again, which the page hears as
    // well: the answer is the same, and not that the field has to be emptied first.
    comboPage(["Inside cabin", "Suite"], holds: "Hammock", listAfter: nil)
    mac.log = []; mac.posted = []
    let again = error { try self.choose("combo", "Hammock") }
    XCTAssertEqual(again?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set ") }, ["set combo Hammock"])
    XCTAssertTrue(again?.detail.hasSuffix("send choose again with method foreground. Nothing was chosen.") == true, again?.detail ?? "")

    // A field of a Chromium page takes the keys behind. They are in the field and nothing is listed for them.
    comboPage(["Inside cabin", "Suite"], listAfter: nil, chromium: true)
    mac.focused = "combo"; mac.log = []; mac.posted = []
    let keys = error { try self.choose("combo", "Hammock") }
    XCTAssertEqual(keys?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual(typed(), "Hammock")
    XCTAssertEqual(keys?.extra["value_after"] as? String, "Hammock")

    // With the window in front there is no other call to name: the refusal says how to go on from the window.
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    mac.log = []; mac.posted = []
    try inFront()
    let front = error { try self.choose("combo", "Hammock") { $0.method = .foreground } }
    XCTAssertEqual(front?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual(typed(), "Hammock")
    XCTAssertEqual(front?.detail, "no option matches \"Hammock\": the text was typed into the field with the window in front, and the comboBox listed nothing for it. "
                     + "Open the control with a press or a click, read the window, and press the option by its ref. The control now shows \"Hammock\".")
  }

  func testAListThePageTookAwayIsNotCalledOpenBecauseItStillAnswers() throws {
    // A browser on WebKit goes on answering for a list its page has taken out: the rows are there to ask, with
    // frames. The list is closed all the same, for it is no longer among its parent's children.
    unlinkedDropdown(["None", "Breakfast", "Full board"], shows: "None", answersWhenGone: true)
    let r = try choose("btn", "Full board")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(performed("menu.2"), 1)
    XCTAssertEqual(mac.nodes["menu.2"]?.frame?.width, 120, "the row still answers")
    XCTAssertNil(r["closed"], "the page closed its list on the press")

    // A browser can also be a moment late: the page took the choice and closed its list on the press, and the tree
    // still has the list when the call looks right after. It gets that moment before the reply calls it open.
    unlinkedDropdown(["None", "Breakfast", "Full board"], shows: "None")
    mac.log = []
    let press = mac.onPress
    mac.onPress = { [unowned self] e in
      guard e.hasPrefix("menu.") else { press?(e); return }
      mac.nodes["btn"]!.label = "Full board"
      var pauses = 0
      mac.onPause = { pauses += 1; if pauses == 2 { press?(e) } }
    }
    let late = try choose("btn", "Full board")
    XCTAssertEqual(late["verified"] as? Bool, true)
    XCTAssertEqual(performed("menu.2"), 1)
    XCTAssertNil(mac.nodes["menu"], "the list left the tree two pauses after the press")
    XCTAssertNil(late["closed"], "and the reply does not call it open")
  }

  func testAListAPressPutUpIsTakenAwayByTheSamePressWhereNothingElseClosesIt() throws {
    // The button's list takes no collapse, and keys would go to another window of the app. The press that put the
    // list up, sent once more, takes it away again: it needs no keyboard.
    unlinkedDropdown(["None", "Breakfast", "Full board"], shows: "None", toggles: true)
    mac.attrResults["AXExpanded"] = .unsupported("not settable")
    mac.keyWindow = 9
    let e = error { try self.choose("btn", "Lunch") }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(e?.extra["options"] as? [String], ["None", "Breakfast", "Full board"])
    XCTAssertEqual(performed("btn"), 2, "once to open, and once more to close")
    XCTAssertNil(e?.extra["closed"])
    XCTAssertEqual(mac.states["btn"]?.expanded, false)
    XCTAssertTrue(mac.posted.isEmpty, "no key and no click")
    XCTAssertTrue(e?.detail.hasSuffix("The list was closed again. Nothing was chosen.") == true, e?.detail ?? "")

    // An option that reads as chosen once the list is up is not pressed, and the list is closed the same way.
    unlinkedDropdown(["None", "Breakfast", "Full board"], shows: "Breakfast", toggles: true)
    let draw = mac.onPress
    mac.onPress = { [unowned self] e in
      draw?(e)
      if e == "btn", mac.nodes["menu.1"] != nil { mac.states["menu.1"] = AXState(selected: true) }
    }
    mac.log = []
    let r = try choose("btn", "Breakfast")
    XCTAssertEqual(r["delivery"] as? String, "none")
    XCTAssertEqual(r["opened"] as? String, "ax_press")
    XCTAssertNil(r["already"], "the list had to be opened to see")
    XCTAssertNil(r["closed"])
    XCTAssertEqual(performed("btn"), 2)
    XCTAssertEqual(performed("menu.1"), 0)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testChoosePressesTheItemAPopUpListsWhileClosed() throws {
    popUp(["Main deck", "Upper deck", "Car deck"], value: "Main deck")
    let r = try choose("pop", "upper")
    XCTAssertEqual(r["chosen"] as? String, "Upper deck", "the option's full text")
    XCTAssertEqual(r["value_after"] as? String, "Upper deck")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["took_focus"] as? Bool, false)
    XCTAssertEqual(r["input_sent"] as? Bool, true, "the item was pressed")
    XCTAssertNil(r["opened"])
    XCTAssertEqual(performed("pop.m.1"), 1)
    XCTAssertEqual(performed("pop"), 0, "the menu never opened")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual((r["acted"] as? JSON)?["label"] as? String, "Deck")

    mac.log = []
    let again = try choose("pop", "Upper deck")
    XCTAssertEqual(again["already"] as? Bool, true)
    XCTAssertEqual(again["effect"] as? String, "no_effect")
    XCTAssertEqual(again["delivery"] as? String, "none")
    XCTAssertEqual(again["input_sent"] as? Bool, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("focus") }, "already chosen: nothing is touched")
  }

  func testChooseLeavesAnAppsMenuClosedInTheBackgroundAndOpensItInTheForeground() throws {
    // A pop-up button that lists nothing while closed: its menu would take the whole desktop's keyboard.
    popUp(["Main deck", "Upper deck"], value: "Main deck", listsClosed: false)
    let e = error { try self.choose("pop", "Upper deck") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "opens_menu")
    XCTAssertEqual(e?.retryable, true, "nothing was sent, and the same act works with the window in front")
    XCTAssertTrue(e?.detail.hasSuffix("Send choose again with method foreground. Nothing was sent.") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") })
    XCTAssertTrue(mac.posted.isEmpty)

    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
    let r = try choose("pop", "Upper deck") { $0.method = .foreground }
    XCTAssertEqual(r["method_used"] as? String, "foreground")
    XCTAssertEqual(r["opened"] as? String, "ax_press")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertNil(r["focus_restored"], "the foreground is handed back when its lease ends")
    XCTAssertNil(r["closed"])
    XCTAssertTrue(mac.log.contains("activate 200"), "the window came forward before the menu opened")
    XCTAssertEqual(mac.values["pop"], "Upper deck")
  }

  /// A page's select used as a list of commands: an option acts the moment the select comes to it, by a press or by
  /// a key typed into the closed control (a browser moves to the first option that starts with what was typed), and
  /// the select then shows its first option again. Returns what the page ran so far.
  private func commandSelect(_ items: [String]) -> () -> [String] {
    popUp(items, value: items[0], web: true)
    var ran: [String] = [], typedSoFar = ""
    let whenOpen = mac.onPress
    mac.onPost = { ev in
      guard case .key(let k) = ev, k.down, let u = k.unicode else { return }
      typedSoFar += u.lowercased()
      if let hit = items.first(where: { $0.lowercased().hasPrefix(typedSoFar) }) { ran.append("typed \(typedSoFar): \(hit)") }
    }
    mac.onPress = { [unowned self] e in
      if e == "pop" { whenOpen?(e); return }
      if e.hasPrefix("pop.m."), let i = Int(e.dropFirst(6)) { ran.append("press: \(items[i])"); mac.openMenuElement = nil }
    }
    return { ran }
  }

  func testASelectThatActsOnEveryChangeIsGivenTheOneOptionOnce() throws {
    let ran = commandSelect(["Actions", "Archive ticket", "Refund ticket", "Rename ticket"])
    // The option the closed select lists is pressed, once. The page runs it and shows "Actions" again, so the
    // choice cannot be read back: that is the answer, and not a reason to send the option another way.
    let r = try choose("pop", "Rename ticket")
    XCTAssertEqual(ran(), ["press: Rename ticket"], "one option, the one asked for, once")
    XCTAssertEqual(typed(), "", "no key goes into a closed select: every key lands on an option, and the page runs it")
    XCTAssertFalse(mac.log.contains("focus pop"), "and it is not given the keyboard")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["value_after"] as? String, "Actions")
    XCTAssertEqual(r["method_used"] as? String, "ax")

    // With the window in front it is the same one press: the menu is not opened to press the option a second time.
    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
    mac.log = []
    let front = try choose("pop", "Refund ticket") { $0.method = .foreground }
    XCTAssertEqual(ran(), ["press: Rename ticket", "press: Refund ticket"])
    XCTAssertEqual(typed(), "")
    XCTAssertEqual(performed("pop"), 0, "the select was not opened")
    XCTAssertEqual(performed("pop.m.2"), 1)
    XCTAssertEqual(front["verified"] as? Bool, false)
    XCTAssertNil(front["opened"])
  }

  /// A page's select "pop" with a group of options (an optgroup), a separator, a disabled option and an option
  /// without a name. `nested` is the shape with the group as an element around its options; otherwise every entry
  /// is side by side, the group's title a disabled item among them, as an open menu lists them.
  private func groupedSelect(nested: Bool) {
    mac.nodes["pop"] = NodeInfo(role: "AXPopUpButton", label: "Route", value: "Harbor Loop", actions: ["AXPress"], frame: slot)
    mac.values["pop"] = "Harbor Loop"
    mac.webArea = ["pop"]
    mac.nodes["pop.m"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"]); mac.parents["pop.m"] = "pop"
    func item(_ id: String, _ name: String, under parent: String = "pop.m", enabled: Bool = true) {
      mac.nodes[id] = NodeInfo(role: "AXMenuItem", label: name, actions: ["AXPress"], enabled: enabled)
      mac.parents[id] = parent
    }
    item("pop.m.0", "Harbor Loop")
    if nested {
      mac.nodes["pop.m.g"] = NodeInfo(role: "AXGroup", label: "Islands"); mac.parents["pop.m.g"] = "pop.m"
      mac.nodes["pop.m.g.t"] = NodeInfo(role: "AXStaticText", label: "Islands"); mac.parents["pop.m.g.t"] = "pop.m.g"
    } else {
      item("pop.m.g", "Islands", enabled: false)
    }
    item("pop.m.g.0", "Island Express", under: nested ? "pop.m.g" : "pop.m")
    item("pop.m.g.1", "Island Local", under: nested ? "pop.m.g" : "pop.m")
    mac.nodes["pop.m.s"] = NodeInfo(role: nested ? "AXSplitter" : "AXMenuItem", enabled: false); mac.parents["pop.m.s"] = "pop.m"
    item("pop.m.5", "Night Crossing", enabled: false)
    item("pop.m.6", "")
    mac.onPress = { [unowned self] e in if let name = mac.nodes[e]?.label, e.hasPrefix("pop.m.") { mac.values["pop"] = name } }
    mac.onFocus = { [unowned self] e in mac.focused = e }
  }

  func testOptionsInsideAGroupAreReadInBothShapesAndItsTitleIsNotAnOption() throws {
    for nested in [true, false] {
      groupedSelect(nested: nested)
      mac.log = []; mac.posted = []
      let r = try choose("pop", "Island Local")
      XCTAssertEqual(r["chosen"] as? String, "Island Local", "nested \(nested)")
      XCTAssertEqual(r["delivery"] as? String, "ax_press")
      XCTAssertEqual(r["verified"] as? Bool, true)
      XCTAssertEqual(performed("pop.m.g.1"), 1, "the option inside the group is pressed, once")
      XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") }.count, 1)

      // What a miss offers: the options, in the menu's order. Not the group's title, the separator, the option
      // without a name or the disabled one.
      mac.values["pop"] = "Harbor Loop"; mac.log = []
      let miss = error { try self.choose("pop", "Hammock") }
      XCTAssertEqual(miss?.extra["reason"] as? String, "option_not_found")
      XCTAssertEqual(miss?.extra["options"] as? [String], ["Harbor Loop", "Island Express", "Island Local"], "nested \(nested)")
      // Words that the title shares with two options mean those two.
      let two = error { try self.choose("pop", "Island") }
      XCTAssertEqual(two?.extra["reason"] as? String, "option_ambiguous")
      XCTAssertEqual(two?.extra["candidates"] as? [String], ["Island Express", "Island Local"], "nested \(nested)")

      // The title is not an option. Where it is an element around the options it is not read at all; where it is
      // a disabled item among them it is refused as one. Either way nothing is pressed.
      let title = error { try self.choose("pop", "Islands") }
      XCTAssertEqual(title?.extra["reason"] as? String, nested ? "option_not_found" : "disabled", "nested \(nested)")
      let off = error { try self.choose("pop", "Night Crossing") }
      XCTAssertEqual(off?.extra["reason"] as? String, "disabled")
      XCTAssertEqual(off?.retryable, false)
      XCTAssertEqual(off?.detail, "option \"Night Crossing\" is disabled: it cannot be chosen until the control enables it. Nothing was sent.")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") }, mac.log.joined(separator: "; "))
      XCTAssertTrue(mac.posted.isEmpty)
      XCTAssertEqual(mac.values["pop"], "Harbor Loop")
    }
  }

  func testAListBoxIsReadThroughItsGroupsAndAGroupsTitleIsNeverSelected() throws {
    // role=listbox with a labelled role=group around two of its options, a heading, and a row that is itself a
    // group with a name: the words inside that one are its own.
    mac.nodes["lb"] = NodeInfo(role: "AXList", label: "Extras", frame: slot)
    func row(_ id: String, _ role: String, _ name: String, under parent: String, enabled: Bool = true, actions: [String] = []) {
      mac.nodes[id] = NodeInfo(role: role, label: name, actions: actions, frame: slot, enabled: enabled)
      mac.parents[id] = parent
      if role == "AXStaticText", parent != "lb.3" { mac.states[id] = AXState(selected: false) }
    }
    row("lb.0", "AXStaticText", "Bicycle", under: "lb")
    row("lb.1", "AXGroup", "Animals", under: "lb", actions: ["AXPress"])
    row("lb.1.0", "AXStaticText", "Pet", under: "lb.1")
    row("lb.1.1", "AXStaticText", "Horse", under: "lb.1")
    row("lb.2", "AXHeading", "Sleeping", under: "lb")
    row("lb.2.0", "AXStaticText", "Sleeping", under: "lb.2")
    row("lb.3", "AXGroup", "Suite, 2 berths", under: "lb")
    row("lb.3.0", "AXStaticText", "Suite", under: "lb.3")
    row("lb.3.1", "AXStaticText", "2 berths", under: "lb.3")
    row("lb.4", "AXStaticText", "Cabin", under: "lb", enabled: false)
    mac.states["lb.3"] = AXState(selected: false)

    let r = try choose("lb", "Horse")
    XCTAssertEqual(r["delivery"] as? String, "ax_select")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(r["value_after"] as? String, "Horse")
    XCTAssertTrue(mac.log.contains("attr lb.1.1 AXSelected=bool(true)"), mac.log.joined(separator: "; "))

    // The group's own name is not an option: nothing is selected or pressed for it, and a miss names the options
    // in the list's order, without the title, the heading or the disabled row.
    mac.log = []
    let title = error { try self.choose("lb", "Animals") }
    XCTAssertEqual(title?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(title?.extra["options"] as? [String], ["Bicycle", "Pet", "Horse", "Suite, 2 berths"])
    XCTAssertEqual(error { try self.choose("lb", "Sleeping") }?.extra["reason"] as? String, "option_not_found", "a heading is a title")
    XCTAssertEqual(error { try self.choose("lb", "Cabin") }?.extra["reason"] as? String, "disabled")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") || $0.hasPrefix("perform") }, mac.log.joined(separator: "; "))

    // A group that is one row is the option, and the words inside it are not options of their own.
    XCTAssertEqual(try choose("lb", "suite")["chosen"] as? String, "Suite, 2 berths")
    XCTAssertTrue(mac.log.contains("attr lb.3 AXSelected=bool(true)"), mac.log.joined(separator: "; "))
    XCTAssertEqual(performed("lb.1"), 0, "the group around the options is never pressed for one of them")
  }

  func testAnOptionsRowIsPressedButNeverTheSectionAroundSeveralOptions() throws {
    // A list the page draws: the options are texts that take no press. One sits in a row of its own that does;
    // two sit in a section that takes a press too, which would be a command of the page's.
    pageDropdown(["None"], shows: "Meal plan")
    let draw = mac.onPress
    var pressed: [String] = []
    mac.onPress = { [unowned self] e in
      pressed.append(e)
      draw?(e)
      guard e == "btn" else { return }
      let below = { (n: Int) in self.slot.offsetBy(dx: 0, dy: CGFloat(30 * n)) }
      mac.nodes["list.0"] = nil; mac.parents["list.0"] = nil
      mac.nodes["row"] = NodeInfo(role: "AXGroup", actions: ["AXPress"], frame: below(1)); mac.parents["row"] = "list"
      mac.nodes["row.t"] = NodeInfo(role: "AXStaticText", label: "None", frame: below(1)); mac.parents["row.t"] = "row"
      mac.nodes["sec"] = NodeInfo(role: "AXGroup", label: "Boards", actions: ["AXPress"], frame: below(2).union(below(3))); mac.parents["sec"] = "list"
      mac.nodes["sec.0"] = NodeInfo(role: "AXStaticText", label: "Half board", frame: below(2)); mac.parents["sec.0"] = "sec"
      mac.nodes["sec.1"] = NodeInfo(role: "AXStaticText", label: "Full board", frame: below(3)); mac.parents["sec.1"] = "sec"
    }
    mac.attrResults["AXSelected"] = .unsupported("not settable")
    _ = try? choose("btn", "Full board") { $0.method = .ax }
    XCTAssertFalse(pressed.contains("sec"), "\(pressed)")
    XCTAssertEqual(pressed.filter { $0 != "btn" }, [], "the option takes no press, and nothing else is pressed in its place")

    mac.states["btn"] = AXState(expanded: false); mac.linked["btn"] = nil
    for e in ["row", "row.t", "sec", "sec.0", "sec.1"] { mac.nodes[e] = nil; mac.parents[e] = nil }
    pressed = []
    _ = try? choose("btn", "None") { $0.method = .ax }
    XCTAssertEqual(pressed.filter { $0 != "btn" }, ["row"], "the row around one option's text is that option")
  }

  func testChoosePressesTheOptionAClosedSelectOfAPageLists() throws {
    popUp(["Harbor Loop", "Island", "Island Express"], value: "Harbor Loop", web: true)
    let r = try choose("pop", "Island")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["chosen"] as? String, "Island")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(r["method_used"] as? String, "ax", "only accessibility calls went out")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(performed("pop.m.1"), 1)
    XCTAssertEqual(performed("pop"), 0, "the select stays closed")
    XCTAssertEqual(r["took_focus"] as? Bool, false)

    // Whether keys would reach the window makes no difference: none is sent.
    mac.values["pop"] = "Harbor Loop"; mac.keyWindow = 9
    XCTAssertEqual(try choose("pop", "Island Express")["delivery"] as? String, "ax_press")
    mac.values["pop"] = "Harbor Loop"; mac.keyWindow = 7
    XCTAssertEqual(try choose("pop", "Island Express") { $0.method = .ax }["delivery"] as? String, "ax_press")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus pop"))
  }

  func testAMenuThatAPressPutUpIsClosedAgainAndReportedAsFocusTaken() throws {
    // Some browsers choose the option and then show the select's menu: it holds the keyboard until it is closed.
    popUp(["Harbor Loop", "Island", "Island Express"], value: "Harbor Loop", web: true)
    let press = mac.onPress
    mac.onPress = { [unowned self] e in press?(e); if e.hasPrefix("pop.m.") { mac.openMenuElement = "pop.m" } }
    var r = try choose("pop", "Island")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(performed("pop.m", "AXCancel"), 1)
    XCTAssertEqual(r["took_focus"] as? Bool, true, "the menu had the desktop's keyboard")
    XCTAssertEqual(r["focus_restored"] as? Bool, true)
    XCTAssertNil(r["closed"])

    mac.values["pop"] = "Harbor Loop"; mac.menuCancelCloses = false
    r = try choose("pop", "Island")
    XCTAssertEqual(r["closed"] as? Bool, false)
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, false, "still open: the keyboard is not back")
  }

  func testASelectWhoseOptionsTakeNoPressIsLeftAsItIsInTheBackground() {
    // Nothing chooses one of its options in a single step from here, and its menu would take the keyboard: it is
    // refused with nothing sent and with its reason, by which the route with the window in front goes on.
    popUp(["Main deck", "Upper deck"], value: "Main deck", web: true, itemsPress: false)
    var e = error { try self.choose("pop", "Upper deck") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "opens_menu")
    XCTAssertEqual(typed(), "", "no key is typed into the closed select")
    XCTAssertEqual(e?.retryable, true, "nothing was sent, and the same act works with the window in front")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("focus") || $0.hasPrefix("attr") }, "\(mac.log)")
    XCTAssertEqual(mac.values["pop"], "Main deck")
    XCTAssertTrue(e?.detail.hasSuffix("Send choose again with method foreground. Nothing was sent.") == true, e?.detail ?? "")

    // The same where its options say they take a press and the app answers that they do not: that answer is
    // certain, so still nothing has left the helper.
    popUp(["Main deck", "Upper deck"], value: "Main deck", web: true)
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.log = []
    e = error { try self.choose("pop", "Upper deck") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "opens_menu")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertTrue(e?.detail.hasSuffix("Nothing was sent.") == true, e?.detail ?? "")
    XCTAssertNil(e?.extra["took_focus"])
    XCTAssertEqual(typed(), "")
  }

  func testAnUncertainPressIsNotFollowedByAnother() throws {
    popUp(["Main deck", "Upper deck"], value: "Main deck")
    mac.performResults["AXPress"] = .failed("AXError -25200")
    let r = try choose("pop", "Upper deck")
    XCTAssertEqual(performed("pop.m.1"), 1)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") }.count, 1, "it may have happened: nothing more is sent")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(r["effect"] as? String, "no_effect", "the control still shows the old option")
    XCTAssertEqual(r["value_after"] as? String, "Main deck")
  }

  func testACommandOfAMenuButtonIsPressedOnce() throws {
    // A pull-down's items are commands, and its title is not a choice: nothing on it can show that one ran.
    popUp(["Print ticket", "Refund ticket"], value: "Ticket")
    mac.nodes["pop"]!.role = "AXMenuButton"
    var ran: [String] = []
    mac.onPress = { e in ran.append(e) }   // the command runs; the button shows what it showed
    let r = try choose("pop", "Refund ticket")
    XCTAssertEqual(ran, ["pop.m.1"], "accepted once: a command is never sent a second way")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") }.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["chosen"] as? String, "Refund ticket")
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(r["effect"] as? String, "unknown", "the button shows no choice to judge by")

    // Its title is never "already chosen": asked for by name, the command with that name runs.
    popUp(["Ticket", "Print ticket"], value: "Ticket")
    mac.nodes["pop"]!.role = "AXMenuButton"
    ran = []
    mac.onPress = { e in ran.append(e) }
    let named = try choose("pop", "Ticket")
    XCTAssertNil(named["already"])
    XCTAssertEqual(ran, ["pop.m.0"])
  }

  func testAnAppsPopUpItemThatTookAPressIsNotPressedAgain() throws {
    // Outside a page an item may be a command, and a pop-up that still shows what it showed does not prove that
    // nothing ran. The press is not sent a second time, in the background or in front, and no menu is opened for it.
    popUp(["Main deck", "Upper deck"], value: "Main deck")
    var ran: [String] = []
    mac.onPress = { e in ran.append(e) }
    let r = try choose("pop", "Upper deck")
    XCTAssertEqual(ran, ["pop.m.1"])
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["value_after"] as? String, "Main deck")

    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
    ran = []
    let front = try choose("pop", "Upper deck") { $0.method = .foreground }
    XCTAssertEqual(ran, ["pop.m.1"], "once in this call too, and the pop-up is not opened to press it there")
    XCTAssertEqual(front["verified"] as? Bool, false)

    // Items that take no press while the pop-up is closed were not pressed: in front the menu is opened for them.
    popUp(["Main deck", "Upper deck"], value: "Main deck", itemsPress: false)
    let whenOpen = mac.onPress
    mac.onPress = { [unowned self] e in
      whenOpen?(e)
      if e == "pop" { for i in 0..<2 { mac.nodes["pop.m.\(i)"]!.actions = ["AXPress"] } }
    }
    XCTAssertEqual(error { try self.choose("pop", "Upper deck") }?.code, .needsForeground)
    let opened = try choose("pop", "Upper deck") { $0.method = .foreground }
    XCTAssertEqual(opened["verified"] as? Bool, true)
    XCTAssertEqual(mac.values["pop"], "Upper deck")
  }

  func testAPressAPagesSelectTookIsNotFollowedByAnotherInFrontEither() throws {
    // The option took its press and the select still shows its old choice. Its options may be commands, so the
    // menu is not opened to press the option there as well, with the window in front or not.
    popUp(["Main deck", "Upper deck"], value: "Main deck", web: true)
    let whenOpen = mac.onPress
    var presses: [String] = []
    mac.onPress = { e in
      if e == "pop" { whenOpen?(e); return }
      presses.append(e)
    }
    let quiet = try choose("pop", "Upper deck")
    XCTAssertEqual(presses, ["pop.m.1"])
    XCTAssertEqual(quiet["verified"] as? Bool, false)
    XCTAssertEqual(quiet["effect"] as? String, "no_effect")

    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
    let front = try choose("pop", "Upper deck") { $0.method = .foreground }
    XCTAssertEqual(presses, ["pop.m.1", "pop.m.1"], "one press for each call, none in an opened menu")
    XCTAssertEqual(performed("pop"), 0)
    XCTAssertEqual(front["verified"] as? Bool, false)
    XCTAssertNil(front["opened"])
  }

  func testAnAcceptedPressOnAPagesOptionIsNotFollowedByAPressOrAClick() throws {
    // The row took the press and nothing shows it. It may be a command: no press on its row, no click. (A row that
    // takes a selection may still be selected: that is not a press, and twice is the same as once.)
    pageDropdown(["None", "Breakfast", "Full board"], shows: "None")
    let press = mac.onPress
    mac.onPress = { e in if e == "btn" { press?(e) } }
    mac.attrResults["AXSelected"] = .unsupported("not settable")
    mac.candidates = [(element: "list.2", info: NodeInfo(role: "AXStaticText", label: "Full board"), selectable: false, focusable: false, window: nil)]
    let r = try choose("btn", "Full board")
    XCTAssertEqual(performed("list.2"), 1)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform list") }.count, 1)
    XCTAssertFalse(mac.posted.contains { if case .mouse = $0 { return true } else { return false } }, "no click after a press that was accepted")
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
  }

  func testChooseOpensAPagesOwnDropdownInTheBackgroundAndNeverWithShowMenu() throws {
    pageDropdown(["None", "Breakfast", "Full board"], shows: "None")
    let r = try choose("btn", "full")
    XCTAssertEqual(r["chosen"] as? String, "Full board")
    XCTAssertEqual(r["opened"] as? String, "ax_press")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, true, "the button now shows the option as its text")
    XCTAssertEqual(r["value_after"] as? String, "Full board")
    XCTAssertEqual(r["took_focus"] as? Bool, false)
    XCTAssertEqual(performed("btn", "AXShowMenu"), 0, "in a page that is the browser's context menu")
    XCTAssertEqual(performed("btn"), 1)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAListThatComesUpLateStillCountsAsOpenedByThePress() throws {
    // The button does not say whether it is open, and its list comes up a moment after the press was watched for.
    // The press is not sent again while the list is on its way, and the reply still names it as what opened the list.
    pageDropdown(["None", "Breakfast", "Full board"], shows: "None")
    mac.states["btn"] = nil
    let draw = mac.onPress
    var pauses = 0
    var pressedAt: Int?
    mac.onPress = { e in if e == "btn" { pressedAt = pauses } else { draw?(e) } }
    mac.onPause = {
      pauses += 1
      if let at = pressedAt, pauses == at + 9 { draw?("btn") }
    }
    let r = try choose("btn", "Breakfast")
    XCTAssertEqual(performed("btn"), 1)
    XCTAssertEqual(r["opened"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertTrue(mac.posted.isEmpty, "no key and no click after a press that was taken")
  }

  func testAMissClosesWhatChooseOpenedAndListsWhatIsOffered() {
    pageDropdown(["None", "Breakfast", "Full board"], shows: "None")
    mac.attrResults["AXExpanded"] = .unsupported("not settable")
    var e = error { try self.choose("btn", "Lunch") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(e?.extra["options"] as? [String], ["None", "Breakfast", "Full board"])
    XCTAssertEqual(e?.extra["opened"] as? String, "ax_press")
    XCTAssertNil(e?.extra["closed"])
    XCTAssertEqual(typed(), "<53>", "closed again with Escape")
    XCTAssertEqual(mac.states["btn"]?.expanded, false)
    XCTAssertTrue(e?.detail.contains("The list was closed again. Nothing was chosen.") == true, e?.detail ?? "")

    // Keys would go to another window and the list takes no collapse: it is still open, and the refusal says so.
    mac.keyWindow = 9; mac.posted = []
    e = error { try self.choose("btn", "Lunch") }
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertTrue(e?.detail.hasSuffix("A list this call opened may still be open: close it before going on. Nothing was chosen.") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testEscapeGoesOutOnlyToAListThatHoldsTheKeyboardFocus() throws {
    let items = ["None", "Breakfast", "Full board"]
    func shut() {
      for i in items.indices { mac.nodes["list.\(i)"] = nil; mac.parents["list.\(i)"] = nil }
      mac.linked["btn"] = nil; mac.states["btn"] = AXState(expanded: false); mac.posted = []; mac.log = []
    }
    // The page leaves the keyboard focus where it was, in another field, when its list opens. An Escape would be
    // that field's (it may empty it, or close the dialog it is in): nothing is sent, and the refusal says what is
    // left behind.
    pageDropdown(items, shows: "None", takesFocus: false)
    mac.attrResults["AXExpanded"] = .unsupported("not settable")
    mac.focused = "field"
    var e = error { try self.choose("btn", "Lunch") }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertTrue(mac.posted.isEmpty, "no Escape: the list does not hold the keyboard")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertEqual(mac.states["btn"]?.expanded, true)
    XCTAssertTrue(e?.detail.hasSuffix("A list this call opened may still be open: close it before going on. Nothing was chosen.") == true, e?.detail ?? "")

    // The page put the focus on a row of the list it drew, or on the list: the Escape is the list's own.
    let draw = mac.onPress
    for holder in ["list.0", "list"] {
      shut()
      mac.focused = "field"
      mac.onPress = { [unowned self] e in draw?(e); if e == "btn" { mac.focused = holder } }
      e = error { try self.choose("btn", "Lunch") }
      XCTAssertEqual(typed(), "<53>", holder)
      XCTAssertNil(e?.extra["closed"], holder)
      XCTAssertEqual(mac.states["btn"]?.expanded, false, holder)
    }

    // A password field has the keyboard: no key is sent while it does.
    shut()
    mac.focusedSecure = { true }
    e = error { try self.choose("btn", "Lunch") }
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    mac.focusedSecure = { false }

    // With the window in front, the keyboard went to another app while the list was open: no Escape follows it there.
    shut()
    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
    mac.onPress = { [unowned self] e in draw?(e); if e == "btn" { mac.focused = "list.0"; mac.front = 300 } }
    e = error { try self.choose("btn", "Lunch") { $0.method = .foreground } }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertTrue(mac.posted.isEmpty, "\(mac.log)")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
  }

  func testNothingMoreIsSentOnceThePersonTakesTheWindow() {
    // The person starts typing in the window while its list is open for this call. The option is not pressed, and
    // no collapse and no key is sent to close the list: whatever goes out now could land in what the person does.
    pageDropdown(["None", "Breakfast", "Full board"], shows: "None")
    let draw = mac.onPress
    mac.onPress = { [unowned self] e in
      draw?(e)
      if e == "btn" { _ = runner.leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "key") }
    }
    mac.log = []
    let e = error { try self.choose("btn", "Full board") }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertEqual(e?.extra["reason"] as? String, "user_active")
    XCTAssertEqual(e?.retryable, false, "the list was opened: not a call to send again unread")
    XCTAssertEqual(sends().filter { !$0.hasPrefix("glide") }, ["perform btn AXPress"], "the press that opened the list, and nothing after it")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertTrue(e?.detail.hasSuffix("A list this call opened may still be open: close it before going on. Nothing was chosen.") == true, e?.detail ?? "")
  }

  func testTwoMatchingOptionsAreRefusedWithTheCandidates() {
    popUp(["Harbor Loop", "Island Express", "Island Local"], value: "Harbor Loop")
    let e = error { try self.choose("pop", "island") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["Island Express", "Island Local"])
    XCTAssertEqual(e?.extra["matches"] as? Int, 2)
    XCTAssertNil(e?.extra["opened"], "nothing was opened to see them")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "\"island\" matches 2 options: Island Express, Island Local. Name one in full. Nothing was sent.")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") })
  }

  func testOptionsThatReadTheSameAreToldApartByNothingChooseTakes() {
    popUp(["Harbor Loop", "Island Local", "Night boat", "Island Local"], value: "Harbor Loop")
    let e = error { try self.choose("pop", "Island Local") }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(e?.extra["positions"] as? [Int], [2, 4])
    XCTAssertEqual(e?.detail, "2 options read \"Island Local\" and cannot be told apart by their text: they are number 2 and 4 of the 4 that were read. "
      + "choose takes no position. Read the control and press the one that is meant by its ref. Nothing was sent.")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") })
  }

  func testChooseFiltersAComboBoxWithoutTheKeyWindow() throws {
    // A searchable combo box lists nothing until text is in it. The text goes in through its selection, so the
    // window need not have the keyboard.
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "", frame: slot)
    mac.nodes["list"] = NodeInfo(role: "AXList")
    mac.values["combo"] = ""
    chromium("combo")
    mac.keyWindow = 9
    mac.selectionResult = .ok
    let cabins = ["Inside cabin", "Outside cabin", "Outside cabin with balcony"]
    mac.onPause = { [unowned self] in
      guard let text = mac.values["combo"], !text.isEmpty, mac.linked["combo"] == nil else { return }
      for (i, name) in cabins.enumerated() where name.lowercased().contains(text.lowercased()) {
        mac.nodes["list.\(i)"] = NodeInfo(role: "AXStaticText", label: name, actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: CGFloat(30 * (i + 1))))
        mac.parents["list.\(i)"] = "list"
      }
      mac.linked["combo"] = ["list"]
    }
    // A press on a row writes the option into the field and takes the list away.
    mac.onPress = { [unowned self] e in
      guard e.hasPrefix("list."), let i = Int(e.dropFirst(5)) else { return }
      mac.values["combo"] = cabins[i]
      for j in cabins.indices { mac.nodes["list.\(j)"] = nil; mac.parents["list.\(j)"] = nil }
      mac.linked["combo"] = []
    }
    let r = try choose("combo", "Outside cabin")
    XCTAssertEqual(r["chosen"] as? String, "Outside cabin", "the one that is the text, not the longer one that holds it")
    XCTAssertEqual(r["filtered"] as? Bool, true)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertTrue(mac.log.contains("replace-selection combo Outside cabin"))
    XCTAssertTrue(mac.posted.isEmpty)
    // The field holds the very text this call typed into it. That reads nothing back: it would be there whatever
    // the press did. What was seen is that the list went away.
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["already"])

    // Typed in small letters, and the field then reads the option as the list writes it: the control wrote that.
    mac.values["combo"] = ""; mac.linked["combo"] = nil
    let own = try choose("combo", "outside cabin")
    XCTAssertEqual(own["chosen"] as? String, "Outside cabin")
    XCTAssertEqual(own["value_after"] as? String, "Outside cabin")
    XCTAssertEqual(own["verified"] as? Bool, true)
  }

  func testTheTextAComboBoxHoldsIsNotTakenForItsChoice() throws {
    // "Suite" is in the field: typed by someone, perhaps, and never chosen. A combo box does not say which option it
    // is on, so the reply is not "already": the option is pressed, once, and nothing reads it back.
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "Suite", actions: ["AXPress"], frame: slot)
    mac.nodes["list"] = NodeInfo(role: "AXList")
    mac.values["combo"] = "Suite"
    mac.states["combo"] = AXState(expanded: false)
    chromium("combo")
    let cabins = ["Standard", "Suite"]
    let close = { [unowned self] in
      for i in cabins.indices { mac.nodes["list.\(i)"] = nil; mac.parents["list.\(i)"] = nil }
      mac.linked["combo"] = nil; mac.states["combo"] = AXState(expanded: false)
    }
    mac.onPress = { [unowned self] e in
      if e == "combo" {
        for (i, name) in cabins.enumerated() {
          mac.nodes["list.\(i)"] = NodeInfo(role: "AXStaticText", label: name, actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: CGFloat(30 * (i + 1))))
          mac.parents["list.\(i)"] = "list"
        }
        mac.linked["combo"] = ["list"]; mac.states["combo"] = AXState(expanded: true)
      }
      if e.hasPrefix("list."), let i = Int(e.dropFirst(5)) { mac.values["combo"] = cabins[i]; close() }
    }
    let r = try choose("combo", "Suite")
    XCTAssertNil(r["already"])
    XCTAssertEqual(performed("list.1"), 1)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["opened"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, false, "the field held these words before")
    XCTAssertEqual(r["effect"] as? String, "changed", "the list closed on the press")

    // The same combo box on another option: now the field changes to the option, and that is the control's word.
    mac.values["combo"] = "Standard"
    let other = try choose("combo", "Suite")
    XCTAssertEqual(other["verified"] as? Bool, true)
    XCTAssertEqual(other["value_after"] as? String, "Suite")
  }

  func testAWayOfOpeningThatOpenedNothingIsNotReportedAsOpened() throws {
    // A searchable combo box lists nothing until text is in it. The press that was tried first opened nothing: the
    // reply does not name it, and a miss does not say that a list was closed.
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "", actions: ["AXPress"], frame: slot)
    mac.nodes["list"] = NodeInfo(role: "AXList")
    mac.states["combo"] = AXState(expanded: false)
    mac.values["combo"] = ""
    chromium("combo")
    // Its page is above it, as it is above every control that is taken for a page's: that page is what is looked
    // over for a list, before the press and after the text, and "nothing was listed" is said only after both looks.
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.parents["combo"] = "page"
    mac.keyWindow = 9
    mac.selectionResult = .ok
    mac.onPause = { [unowned self] in
      guard mac.values["combo"] == "Suite", mac.nodes["list.0"] == nil else { return }
      mac.nodes["list.0"] = NodeInfo(role: "AXStaticText", label: "Suite", actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: 30))
      mac.parents["list.0"] = "list"
      mac.linked["combo"] = ["list"]
    }
    // No list came up for the text either, and the text was in the field. What the combo box offers was never
    // read, so the answer is not "no such option": it is that nothing was listed for this text, with the call that
    // has the window in front for a list that comes up only there.
    let e = error { try self.choose("combo", "Hammock") }
    XCTAssertEqual(e?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual(e?.extra["read"] as? Int, 0)
    XCTAssertEqual(e?.retryable, false, "the combo box was pressed and typed into")
    XCTAssertEqual(performed("combo"), 1)
    XCTAssertNil(e?.extra["opened"])
    XCTAssertEqual(e?.detail, "no option matches \"Hammock\": the text went into the field, and the comboBox listed nothing for it. "
                     + "Most likely it offers nothing for this text: read the window, or send another text. If its list comes up only with the window in front, send choose again with method foreground. Nothing was chosen.")
    XCTAssertEqual(mac.values["combo"], "", "the text that found nothing is taken out again")

    var picked = false
    mac.onPause = { [unowned self] in
      guard mac.values["combo"] == "Suite", mac.nodes["list.0"] == nil, !picked else { return }
      mac.nodes["list.0"] = NodeInfo(role: "AXStaticText", label: "Suite", actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: 30))
      mac.parents["list.0"] = "list"
      mac.linked["combo"] = ["list"]
    }
    mac.onPress = { [unowned self] e in
      guard e == "list.0" else { return }
      picked = true
      mac.values["combo"] = "Suite"
      mac.nodes["list.0"] = nil; mac.parents["list.0"] = nil; mac.linked["combo"] = []
    }
    let r = try choose("combo", "Suite")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, false, "the field holds what this call typed")
    XCTAssertEqual(r["effect"] as? String, "changed", "the list went away on the press")
    XCTAssertEqual(r["filtered"] as? Bool, true)
    XCTAssertNil(r["opened"])
  }

  func testAListThatTheTypedTextBroughtUpIsClosedAgainOrReported() {
    // Nothing opened the combo box; the text typed into it brought its list up. Two rows fit, so nothing is chosen:
    // the text is taken out, and the list is closed too, or the refusal says that it is still open.
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "", frame: slot)
    mac.nodes["list"] = NodeInfo(role: "AXList")
    mac.states["combo"] = AXState(expanded: false)
    mac.values["combo"] = ""
    chromium("combo")
    mac.keyWindow = 9
    mac.selectionResult = .ok
    let cabins = ["Outside cabin", "Outside cabin with balcony"]
    mac.onPause = { [unowned self] in
      // The page keeps the list up whatever the field holds then: only a collapse takes it away.
      if mac.values["combo"] == "Outside", mac.nodes["list.0"] == nil {
        for (i, name) in cabins.enumerated() {
          mac.nodes["list.\(i)"] = NodeInfo(role: "AXStaticText", label: name, actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: CGFloat(30 * (i + 1))))
          mac.parents["list.\(i)"] = "list"
        }
        mac.linked["combo"] = ["list"]; mac.states["combo"] = AXState(expanded: true)
      }
      if mac.states["combo"]?.expanded == false, mac.nodes["list.0"] != nil {
        for i in cabins.indices { mac.nodes["list.\(i)"] = nil; mac.parents["list.\(i)"] = nil }
        mac.linked["combo"] = nil
      }
    }
    var e = error { try self.choose("combo", "Outside") }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(mac.values["combo"], "", "the text is taken out")
    XCTAssertTrue(mac.log.contains("attr combo AXExpanded=bool(false)"), mac.log.joined(separator: "; "))
    XCTAssertNil(e?.extra["closed"])
    XCTAssertTrue(e?.detail.hasSuffix("Name one in full. Nothing was chosen.") == true, e?.detail ?? "")

    // The list takes no collapse and keys would go to another window: it is still open, and the refusal says so.
    mac.attrResults["AXExpanded"] = .unsupported("not settable")
    e = error { try self.choose("combo", "Outside") }
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertTrue(e?.detail.hasSuffix("Name one in full. A list this call opened may still be open: close it before going on. Nothing was chosen.") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testARowThatTypedTextOrAKeyHighlightedIsPressedAndNotTakenForChosen() throws {
    // Many lists mark the row that typed text or an arrow key highlights as selected. That is the highlight, not
    // the control's choice: the option is still pressed, and the answer is not "already".
    func cabin(shows: String, selected: Bool) {
      mac.nodes["list.0"] = NodeInfo(role: "AXStaticText", label: shows, actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: 30))
      mac.parents["list.0"] = "list"
      mac.states["list.0"] = AXState(selected: selected)
      mac.linked["combo"] = ["list"]
    }
    var up = false, picked = 0
    func closed(shows: String) {
      up = false; picked = 0
      mac.nodes["list.0"] = nil; mac.parents["list.0"] = nil; mac.linked["combo"] = nil
      mac.values["combo"] = shows
    }
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "", frame: slot)
    mac.nodes["list"] = NodeInfo(role: "AXList")
    closed(shows: "")
    chromium("combo")
    mac.keyWindow = 9
    mac.selectionResult = .ok
    mac.onPause = { [unowned self] in
      guard mac.values["combo"] == "Suite", !up, picked == 0 else { return }
      up = true
      cabin(shows: "Suite", selected: true)
    }
    mac.onPress = { [unowned self] e in
      guard e == "list.0" else { return }
      picked += 1
      mac.nodes["list.0"] = nil; mac.parents["list.0"] = nil; mac.linked["combo"] = []
    }
    let r = try choose("combo", "Suite")
    XCTAssertNil(r["already"])
    XCTAssertEqual(picked, 1)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, false, "the field holds what was typed, and the row is gone: nothing reads the choice back")
    XCTAssertEqual(r["effect"] as? String, "changed", "the list went away on the press")
    XCTAssertEqual(mac.values["combo"], "Suite", "what was typed is not taken out again")

    // No key is sent to open a combo box, though keys would reach it here: an arrow key that opens a list also
    // moves through its rows, and a control may act on each one it passes. The typed text brings the list up.
    closed(shows: "Standard")
    mac.keyWindow = 7
    mac.onFocus = { [unowned self] e in mac.focused = e }
    var keys = 0
    mac.onPost = { ev in if case .key = ev { keys += 1 } }
    let k = try choose("combo", "Suite")
    XCTAssertEqual(keys, 0)
    XCTAssertNil(k["already"])
    XCTAssertEqual(picked, 1)
    XCTAssertEqual(k["delivery"] as? String, "ax_press")
    XCTAssertEqual(mac.values["combo"], "Suite")

    // A row that read selected when the list was opened by a press, with nothing typed, under a field that shows
    // nothing of it: that may be only where the list starts. It is pressed like any option, once. This page does
    // nothing with the press: the field still shows nothing, and the row reads selected as it did before the
    // press, which says nothing. So the choice is not read back, and the answer does not say that anything changed.
    closed(shows: "")
    mac.nodes["combo"]!.actions = ["AXPress"]
    mac.focused = nil
    mac.onPost = nil
    mac.onPause = nil
    mac.onPress = { e in
      if e == "combo", !up { up = true; cabin(shows: "Suite", selected: true) }
      if e == "list.0" { picked += 1 }
    }
    let a = try choose("combo", "Suite")
    XCTAssertNil(a["already"])
    XCTAssertEqual(picked, 1)
    XCTAssertEqual(a["delivery"] as? String, "ax_press")
    XCTAssertEqual(a["verified"] as? Bool, false, "the row read selected before the press as well")
    XCTAssertNotEqual(a["effect"] as? String, "changed")
    XCTAssertEqual(a["opened"] as? String, "ax_press")

    // Unless the control shows another of its options as its choice: then the row is only where the list starts.
    closed(shows: "Standard")
    mac.onPress = { [unowned self] e in
      if e == "combo", !up {
        up = true
        cabin(shows: "Suite", selected: true)
        mac.nodes["list.1"] = NodeInfo(role: "AXStaticText", label: "Standard", actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: 60))
        mac.parents["list.1"] = "list"
      }
      if e == "list.0" {
        picked += 1
        mac.values["combo"] = "Suite"
        for row in ["list.0", "list.1"] { mac.nodes[row] = nil; mac.parents[row] = nil }
        mac.linked["combo"] = []
      }
    }
    let other = try choose("combo", "Suite")
    XCTAssertNil(other["already"])
    XCTAssertEqual(picked, 1)
    XCTAssertEqual(other["value_after"] as? String, "Suite")
    XCTAssertEqual(other["verified"] as? Bool, true)
  }

  func testARowThePressTurnedOnIsChosenThoughTextWasTyped() throws {
    // A list that stays open and ticks its rows: this one was off before the press and on after it.
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Extras", value: "", frame: slot)
    mac.nodes["list"] = NodeInfo(role: "AXList")
    mac.values["combo"] = ""
    chromium("combo")
    mac.keyWindow = 9
    mac.selectionResult = .ok
    mac.onPause = { [unowned self] in
      guard mac.values["combo"] == "Pet", mac.nodes["list.0"] == nil else { return }
      mac.nodes["list.0"] = NodeInfo(role: "AXStaticText", label: "Pet", actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: 30))
      mac.parents["list.0"] = "list"
      mac.states["list.0"] = AXState(selected: false)
      mac.linked["combo"] = ["list"]
    }
    mac.onPress = { [unowned self] e in
      guard e == "list.0" else { return }
      mac.states["list.0"] = AXState(selected: true)
      mac.values["combo"] = ""   // the field is emptied for the next one, and the list stays
    }
    let r = try choose("combo", "Pet")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("list.0"), 1)
  }

  func testChooseOnAListBoxSelectsTheRow() throws {
    mac.nodes["extras"] = NodeInfo(role: "AXList", label: "Extras", frame: slot)
    for (i, name) in ["Bicycle", "Pet", "Cabin"].enumerated() {
      mac.nodes["extras.\(i)"] = NodeInfo(role: "AXStaticText", label: name, frame: slot)
      mac.parents["extras.\(i)"] = "extras"
      mac.states["extras.\(i)"] = AXState(selected: false)
    }
    let r = try choose("extras", "Pet")
    XCTAssertEqual(r["delivery"] as? String, "ax_select")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(r["value_after"] as? String, "Pet")
    XCTAssertTrue(mac.log.contains("attr extras.1 AXSelected=bool(true)"), mac.log.joined(separator: "; "))
    mac.log = []
    XCTAssertEqual(try choose("extras", "pet")["already"] as? Bool, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") })
  }

  func testChooseSelectsTheRowOfATable() throws {
    // An app's table keeps the selection on its rows, and a row has no name of its own: the first text in it
    // names it. The row is the option: it is what reads as selected and what takes the selection.
    mac.nodes["extras"] = NodeInfo(role: "AXTable", label: "Extras", frame: slot)
    for (i, name) in ["Bicycle", "Pet", "Cabin"].enumerated() {
      let row = "extras.\(i)"
      let frame = slot.offsetBy(dx: 0, dy: CGFloat(20 * (i + 1)))
      mac.nodes[row] = NodeInfo(role: "AXRow", frame: frame)
      mac.nodes[row + ".c"] = NodeInfo(role: "AXCell", frame: frame)
      mac.nodes[row + ".c.t"] = NodeInfo(role: "AXStaticText", value: name, frame: frame)
      mac.parents[row] = "extras"; mac.parents[row + ".c"] = row; mac.parents[row + ".c.t"] = row + ".c"
      mac.states[row] = AXState(selected: false)
    }
    let r = try choose("extras", "Pet")
    XCTAssertEqual(r["delivery"] as? String, "ax_select")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(r["value_after"] as? String, "Pet")
    XCTAssertTrue(mac.log.contains("attr extras.1 AXSelected=bool(true)"), mac.log.joined(separator: "; "))
    XCTAssertTrue(mac.posted.isEmpty)
    mac.log = []
    XCTAssertEqual(try choose("extras", "pet")["already"] as? Bool, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") })
    let e = error { try self.choose("extras", "Hammock") }
    XCTAssertEqual(e?.extra["options"] as? [String], ["Bicycle", "Pet", "Cabin"])
  }

  func testChooseUnderTargetPolicyTakesOnlyTheOptionNamedInFull() throws {
    popUp(["Delete account", "Keep account"], value: "Keep account")
    func guarded(_ text: String) throws -> JSON {
      var a = ActRequest(op: .action, window: 7); a.lease = "L"; a.action = "choose"; a.text = text
      runner.refs.observe(7, size: mac.windows[7]!.frame.size)
      a.target = .ref(runner.refs.ref(for: "pop", window: 7))
      let facts = try runner.describe(a)
      XCTAssertEqual(facts["label"] as? String, "Deck", "the facts name the control")
      XCTAssertNil(facts["value"])
      a.expectedFacts = facts
      return try sentChecked(runner, mac, a)
    }
    let e = error { try guarded("Del") }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_inexact", "the host approved the words \"Del\", not \"Delete account\"")
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["Delete account"])
    XCTAssertTrue(e?.detail.contains("named in full") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") })
    XCTAssertEqual(try guarded("delete account")["chosen"] as? String, "Delete account")

    // What was approved must still be there when the press goes out.
    var stale = ActRequest(op: .action, window: 7); stale.lease = "L"; stale.action = "choose"; stale.text = "Keep account"
    stale.target = .ref(runner.refs.ref(for: "pop", window: 7))
    stale.expectedFacts = try runner.describe(stale)
    mac.nodes["pop"]!.label = "Plan"
    mac.log = []
    XCTAssertEqual(error { try self.runner.act(stale) }?.code, .staleRef)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") })
  }

  private var clicked: Bool { mac.posted.contains { if case .mouse = $0 { return true } else { return false } } }

  func testAnOptionThatTurnsOutDisabledIsNotPressedSelectedOrClicked() {
    // The list the page drew has the option, and the option reads disabled: it takes no press, no selection and no
    // click, though a click would land on it.
    unlinkedDropdown(["None", "Breakfast", "Full board"], shows: "None")
    let draw = mac.onPress
    mac.onPress = { [unowned self] e in draw?(e); if e == "btn" { mac.nodes["menu.2"]!.enabled = false } }
    mac.candidates = [(element: "menu.2", info: NodeInfo(role: "AXStaticText", label: "Full board"), selectable: false, focusable: false, window: nil)]
    mac.log = []
    let e = error { try self.choose("btn", "full") }
    XCTAssertEqual(e?.extra["reason"] as? String, "disabled")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(performed("menu.2"), 0)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr menu.2") }, mac.log.joined(separator: "; "))
    XCTAssertFalse(clicked)
    XCTAssertTrue(e?.detail.hasPrefix("option \"Full board\" is disabled: it cannot be chosen until the control enables it.") == true, e?.detail ?? "")
    XCTAssertEqual(mac.nodes["btn"]!.label, "None")
  }

  func testTextIsTypedOnlyIntoTheFieldThatTookTheFocusAndNeverWhileAPasswordFieldHoldsIt() {
    // A combo box whose field takes text by keys only. Keys go to whatever holds the keyboard, so they are sent
    // once that is this field, and not before.
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "", frame: slot)
    mac.values["combo"] = ""
    chromium("combo")
    // The focus never comes to the field: nothing is typed.
    var e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(typed(), "")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    // It comes, and the text is typed.
    mac.onFocus = { [unowned self] e in mac.focused = e }
    e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(typed(), "Suite")
    XCTAssertEqual(mac.values["combo"], "", "this field does not show the keys")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread", "no list came up, and the text is not seen in the field: the options were not read")
    // A password field holds the keyboard: nothing is typed, and the refusal says why.
    mac.posted = []
    mac.focusedSecure = { true }
    e = error { try self.choose("combo", "Suite") }
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.retryable, false)
  }

  func testKeysThatWouldNotReachTheWindowAreRefusedWithTheWayThatWorks() {
    // The same combo box in a window that does not have the keyboard: keys would go to the app's other window.
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "", frame: slot)
    mac.values["combo"] = ""
    chromium("combo")
    mac.onFocus = { [unowned self] e in mac.focused = e }
    mac.keyWindow = 9
    var e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "key_window", "the word by which the route with the window in front goes on")
    XCTAssertEqual(e?.retryable, false, "the field was given the focus on the way: not a call that sent nothing")
    XCTAssertTrue(e?.detail.contains("So nothing was typed into the control. Send choose again with method foreground.") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)

    // A modal window of the app has the keyboard: the keys would not reach this window in front either. The refusal
    // is the modal window's, with its own reason, so no route brings the window forward to choose there.
    let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
    mac.blockerList = [Blocker(window: dialog, modal: true)]
    e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual((e?.extra["blocked_by"] as? JSON)?["window"] as? Int, 9)
    XCTAssertTrue(e?.detail.contains("is a dialog and has the keyboard, so keys would not reach window 7 in front either; act in window 9 instead") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
    mac.blockerList = []

    // Method ax sends no keys at all, wherever the keyboard is: refused as it stands, with the way that works.
    mac.keyWindow = 7
    e = error { try self.choose("combo", "Suite") { $0.method = .ax } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertTrue(e?.detail.contains("Send choose again without method ax.") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testNoKeyIsTypedBehindADialogOfAnAppThatNamesNoFocusedWindow() {
    // The same combo box, in an app that does not say which window has its keyboard, with a dialog of the app in
    // front of the window. The dialog has the keys, behind and in front, so none is typed: the refusal is the
    // dialog's, and the window is not brought forward for it.
    let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
    let stands = "window 9 \"Save changes?\" (Target) is a dialog in front of window 7, so keys would not reach window 7"
    func combo(dialogUp: Bool) {
      setUp()
      mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "", frame: slot)
      mac.values["combo"] = ""
      chromium("combo")
      mac.onFocus = { [unowned self] e in mac.focused = e }
      mac.keyWindow = nil; mac.raiseTakesKey = false
      mac.frontToBack = [7]
      if dialogUp { mac.windows[9] = dialog; mac.frontToBack = [9, 7]; mac.blockerList = [Blocker(window: dialog, modal: true)] }
      try! runner.leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    }
    func blockedBy(_ e: ScreenError?) -> Int? { (e?.extra["blocked_by"] as? JSON)?["window"] as? Int }

    combo(dialogUp: true)
    var e = error { try self.choose("combo", "Suite") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(blockedBy(e), 9)
    XCTAssertTrue(e?.detail.contains("\(stands) in front either; act in window 9 instead") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)

    // With method foreground it is refused before the window is raised and before the field is given the focus.
    combo(dialogUp: true)
    e = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(blockedBy(e), 9)
    XCTAssertTrue(e?.detail.contains("\(stands); act in window 9 instead") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") || $0.hasPrefix("focus") }, "\(mac.log)")

    // In front with no dialog, until the field takes the focus and the dialog comes up with it: the look before
    // the keys finds it, and the text is not typed into the dialog.
    combo(dialogUp: false)
    mac.front = 200
    mac.onFocus = { [unowned self] e in
      mac.focused = e
      mac.windows[9] = dialog; mac.frontToBack = [9, 7]; mac.blockerList = [Blocker(window: dialog, modal: true)]
    }
    e = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(blockedBy(e), 9)
    XCTAssertTrue(e?.detail.contains("keyboard focus left window 7 during input, so no more keys were sent") == true, e?.detail ?? "")
    XCTAssertEqual(typed(), "")

    // The same call with no dialog types the text.
    combo(dialogUp: false)
    mac.front = 200
    _ = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertEqual(typed(), "Suite")
  }

  func testADialogThatTakesTheKeyboardBeforeAChooseTypesIsNamedInFront() {
    // An app that says which window has its keyboard. As the combo box takes the focus, a dialog comes up and takes
    // the keyboard: the look before the keys finds another key window, and the refusal names the dialog in front
    // of the window, as the look behind does.
    let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin", value: "", frame: slot)
    mac.values["combo"] = ""
    chromium("combo")
    try! runner.leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    mac.front = 200
    mac.onFocus = { [unowned self] e in
      mac.focused = e
      mac.windows[9] = dialog; mac.keyWindow = 9; mac.blockerList = [Blocker(window: dialog, modal: true)]
    }
    let e = error { try self.choose("combo", "Suite") { $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual((e?.extra["blocked_by"] as? JSON)?["window"] as? Int, 9)
    XCTAssertTrue(e?.detail.contains("keyboard focus left window 7 during input, so no more keys were sent") == true, e?.detail ?? "")
    XCTAssertEqual(typed(), "")
  }

  func testAnOptionIsNeverClickedWhereAPasswordFieldIsUnderThePoint() throws {
    // The rows of this list take no press and no selection: a click is what is left. It goes out only where the
    // option is what it lands on, and never with a password field under the point.
    pageDropdown(["None", "Full board"], shows: "None")
    let draw = mac.onPress
    mac.onPress = { [unowned self] e in draw?(e); if e == "btn" { for i in 0..<2 { mac.nodes["list.\(i)"]!.actions = [] } } }
    mac.attrResults["AXSelected"] = .unsupported("not settable")
    let option = (element: "list.1", info: NodeInfo(role: "AXStaticText", label: "Full board"), selectable: false, focusable: false, window: UInt32?.none)
    mac.candidates = [(element: "pw", info: mac.nodes["pw"]!, selectable: false, focusable: false, window: nil), option]
    let e = error { try self.choose("btn", "Full board") }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertFalse(clicked)
    XCTAssertEqual(mac.states["btn"]?.expanded, false, "the list was closed again")

    // Method ax sends no pointer event: the option is refused as it stands, with the way that is left.
    mac.candidates = [option]
    mac.posted = []
    let ax = error { try self.choose("btn", "Full board") { $0.method = .ax } }
    XCTAssertEqual(ax?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(ax?.retryable, false)
    XCTAssertTrue(ax?.detail.contains("takes no press, no selection and no click here. Read the control and act on the option by its ref.") == true, ax?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)

    // With the option alone under the point, the click goes out.
    mac.posted = []
    let r = try choose("btn", "Full board")
    XCTAssertEqual(r["delivery"] as? String, "click")
    XCTAssertTrue(clicked)
  }

  func testAnOptionItsListHasScrolledAwayIsNotClicked() throws {
    // The rows of this list take no press and no selection, so a click is what is left, and the page answers for a
    // row wherever its frame lies. The pane the list is in shows the first row and hides the second: a click at
    // that row's middle would land on whatever is drawn below the pane, so none goes out.
    pageDropdown(["None", "Full board"], shows: "None")
    let draw = mac.onPress
    mac.onPress = { [unowned self] e in draw?(e); if e == "btn" { for i in 0..<2 { mac.nodes["list.\(i)"]!.actions = [] } } }
    mac.attrResults["AXSelected"] = .unsupported("not settable")
    mac.candidates = [(element: "list.1", info: NodeInfo(role: "AXStaticText", label: "Full board"), selectable: false, focusable: false, window: UInt32?.none)]
    mac.nodes["pane"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 150, y: 150, width: 120, height: 55))
    mac.parents["list"] = "pane"
    let e = error { try self.choose("btn", "Full board") }
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertTrue(e?.detail.contains("takes no press, no selection and no click here") == true, e?.detail ?? "")
    XCTAssertFalse(clicked)

    // With the row in what the pane shows, the click goes out.
    mac.nodes["pane"]!.frame = CGRect(x: 150, y: 150, width: 120, height: 100)
    mac.posted = []
    let r = try choose("btn", "Full board")
    XCTAssertEqual(r["delivery"] as? String, "click")
    XCTAssertTrue(clicked)
  }

  func testARefusalSaysThatAMenuThisCallPutUpTookTheKeyboard() throws {
    func forgetMenu() {
      for e in ["pop.m", "pop.m.0", "pop.m.1"] { mac.nodes[e] = nil; mac.parents[e] = nil }
      mac.openMenuElement = nil
    }
    // A button in a page that puts up a menu when it is pressed, and nothing here closes that menu. The option is
    // not in it: the refusal says that the menu took the desktop's keyboard, and that it is not back.
    popUp(["Main deck", "Upper deck"], value: "", listsClosed: false, web: true)
    mac.menuCancelCloses = false
    let stuck = error { try self.choose("pop", "Lunch") }
    XCTAssertEqual(stuck?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(stuck?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(stuck?.extra["focus_restored"] as? Bool, false)
    XCTAssertEqual(stuck?.extra["closed"] as? Bool, false)

    // In front, an app's pop-up is opened to read it and closed again: the refusal still says that its menu held
    // the keyboard for a moment.
    forgetMenu()
    mac.menuCancelCloses = true
    mac.log = []
    popUp(["Main deck", "Upper deck"], value: "Main deck", listsClosed: false)
    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
    let e = error { try self.choose("pop", "Lunch") { $0.method = .foreground } }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(e?.extra["options"] as? [String], ["Main deck", "Upper deck"])
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(e?.extra["opened"] as? String, "ax_press")
    XCTAssertNil(e?.extra["closed"])
    XCTAssertEqual(performed("pop.m", "AXCancel"), 1)
  }

  func testARefusalNeverSaysTheFrontIsBackWhileAMenuItPutUpHoldsTheKeyboard() {
    // The press that puts up the menu brings its app forward as well. The act fails with the menu still up: the
    // front goes back to the person's app, and the refusal still says that the keyboard is not back.
    popUp(["Main deck", "Upper deck"], value: "", listsClosed: false, web: true)
    mac.menuCancelCloses = false
    let draw = mac.onPress
    mac.onPress = { [unowned self] e in draw?(e); if e == "pop" { mac.front = 200 } }
    let stuck = error { try self.choose("pop", "Lunch") }
    XCTAssertEqual(stuck?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(stuck?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(stuck?.extra["focus_restored"] as? Bool, false, "the menu still holds the keyboard")
    XCTAssertEqual(stuck?.extra["closed"] as? Bool, false)
  }

  func testARowIsNotPressedOnceItsOptionTookAPress() throws {
    // The option takes a press, and so does the row around it. The option's press was accepted and nothing shows
    // it: the row is not pressed as well, for that would be the same choice a second time.
    pageDropdown(["None", "Full board"], shows: "None")
    let draw = mac.onPress
    var pressed: [String] = []
    mac.onPress = { [unowned self] e in
      pressed.append(e)
      guard e == "btn" else { return }
      draw?(e)
      mac.nodes["row"] = NodeInfo(role: "AXGroup", actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: 60)); mac.parents["row"] = "list"
      mac.parents["list.1"] = "row"
    }
    mac.attrResults["AXSelected"] = .unsupported("not settable")
    let r = try choose("btn", "Full board")
    XCTAssertEqual(pressed, ["btn", "list.1"])
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, false)
    XCTAssertFalse(clicked)
  }

  func testAnUncertainPressOnARowIsNotFollowedByASelectionOrAClick() throws {
    // A list box whose rows take a press. The app answers the press with an error that does not say whether the
    // press happened: the row is not then selected or clicked as well.
    mac.nodes["extras"] = NodeInfo(role: "AXList", label: "Extras", frame: slot)
    for (i, name) in ["Bicycle", "Pet"].enumerated() {
      mac.nodes["extras.\(i)"] = NodeInfo(role: "AXStaticText", label: name, actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: CGFloat(30 * i)))
      mac.parents["extras.\(i)"] = "extras"
      mac.states["extras.\(i)"] = AXState(selected: false)
    }
    mac.candidates = [(element: "extras.1", info: mac.nodes["extras.1"]!, selectable: false, focusable: false, window: nil)]
    mac.performResults["AXPress"] = .failed("AXError -25200")
    mac.log = []
    let r = try choose("extras", "Pet")
    XCTAssertEqual(performed("extras.1"), 1)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") }, mac.log.joined(separator: "; "))
    XCTAssertFalse(clicked)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, false)

    // An answer that the row takes no press is certain: then, and only then, the selection is written.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.log = []
    let s = try choose("extras", "Pet")
    XCTAssertEqual(s["delivery"] as? String, "ax_select")
    XCTAssertEqual(s["verified"] as? Bool, true)
    XCTAssertFalse(clicked)
  }

  func testAListLongerThanIsReadIsNotSaidToLackAnOption() throws {
    // A menu of 1,001 items: the read stops after 1,000 (the fake lists them in the order of their names, so the
    // one left out is "Berth 1000"). The option may be in the rest, so the answer is not "no such option".
    popUp((1...1001).map { "Berth \($0)" }, value: "Berth 1")
    mac.log = []
    for text in ["Hammock", "Berth 1000"] {
      let e = error { try self.choose("pop", text) }
      XCTAssertEqual(e?.extra["reason"] as? String, "options_unread", text)
      XCTAssertEqual(e?.extra["read"] as? Int, 1000, text)
      XCTAssertEqual((e?.extra["options"] as? [String])?.count, 20)
      XCTAssertEqual(e?.retryable, false, "the same call would read the same part")
      XCTAssertTrue(e?.detail.contains("the list was not read in full, so the option may be in the rest") == true, e?.detail ?? "")
    }
    // Part of a name fits one of the entries that were read, and may fit one that was not: it is not taken.
    let part = error { try self.choose("pop", "erth 999") }
    XCTAssertEqual(part?.extra["reason"] as? String, "option_inexact")
    XCTAssertEqual(part?.extra["candidates"] as? [String], ["Berth 999"])
    XCTAssertEqual(part?.extra["read"] as? Int, 1000)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") }, "nothing was pressed for any of them")
    // Named in full, an option that was read is chosen as ever.
    XCTAssertEqual(try choose("pop", "Berth 999")["chosen"] as? String, "Berth 999")

    // A list box of 801 rows: 800 are read.
    mac.nodes["extras"] = NodeInfo(role: "AXList", label: "Extras", frame: slot)
    for i in 0...800 {
      mac.nodes["extras.\(i)"] = NodeInfo(role: "AXStaticText", label: "Row \(i)", frame: slot)
      mac.parents["extras.\(i)"] = "extras"
    }
    let rows = error { try self.choose("extras", "Hammock") }
    XCTAssertEqual(rows?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(rows?.extra["read"] as? Int, 800)
  }

  func testChooseNeverActsOnAPasswordField() {
    let e = error { try self.choose("pw", "hunter") }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("focus") || $0.hasPrefix("replace") })
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// What went out to the app or the desktop: an action, a write, a focus, an event, a window brought forward, the
  /// cursor moved. Reads are not in it.
  private func sends() -> [String] {
    let out = ["perform ", "attr ", "focus ", "set ", "insert ", "replace-selection ", "select", "menu ", "paste ", "event", "fg-event", "activate ", "raise ", "warp", "glide "]
    return mac.log.filter { line in out.contains { line.hasPrefix($0) } }
  }

  func testChooseIsRefusedOnWhatHoldsNoOptionsBeforeAnythingIsSent() throws {
    // What a name leads to when no dropdown carries it. Each of these takes a press, a focus or a click as its own
    // command: a button acts, a checkbox is ticked, a link is followed, a radio button in the middle of a group is
    // what a click on the group lands on, and text typed into a field replaces what it held.
    mac.nodes["text"] = NodeInfo(role: "AXStaticText", label: "Deck", frame: slot)
    mac.nodes["link"] = NodeInfo(role: "AXLink", label: "Deck plan", actions: ["AXPress"], frame: slot)
    mac.nodes["group"] = NodeInfo(role: "AXRadioGroup", label: "Deck", frame: CGRect(x: 150, y: 150, width: 300, height: 24))
    for (i, name) in ["Main deck", "Upper deck", "Car deck"].enumerated() {
      mac.nodes["group.\(i)"] = NodeInfo(role: "AXRadioButton", label: name, value: i == 0 ? "1" : "0", actions: ["AXPress"],
                                         frame: CGRect(x: 150 + 100 * i, y: 150, width: 100, height: 24))
      mac.parents["group.\(i)"] = "group"
    }
    mac.nodes["field"]!.label = "Notes"
    mac.candidates = ["group.1", "group", "text", "field"].map { (element: $0, info: mac.nodes[$0]!, selectable: false, focusable: false, window: 7) }
    mac.selectionResult = .ok
    mac.onFocus = { [unowned self] e in mac.focused = e }
    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
    let cases = [("ok", "button \"OK\""), ("box", "checkBox \"Wrap\""), ("radio", "radioButton \"Left\""), ("link", "link \"Deck plan\""),
                 ("text", "staticText \"Deck\""), ("group", "radioGroup \"Deck\""), ("field", "textField \"Notes\""), ("row", "row"), ("tri", "disclosureTriangle")]
    for (e, what) in cases {
      for inFront in [false, true] {
        mac.log = []; mac.posted = []
        let refused = error { try self.choose(e, "Car deck") { if inFront { $0.method = .foreground } } }
        XCTAssertEqual(refused?.code, .badRequest, e)
        XCTAssertEqual(refused?.extra["reason"] as? String, "not_a_dropdown", e)
        XCTAssertEqual(refused?.extra["role"] as? String, mac.nodes[e]!.role, "the refusal carries the role that was found")
        XCTAssertEqual(refused?.retryable, false, e)
        XCTAssertTrue(refused?.detail.contains(" is a \(what); nothing was sent") == true, refused?.detail ?? "")
        XCTAssertTrue(refused?.detail.contains("a pop-up button, a menu button, a combo box or a list") == true, refused?.detail ?? "")
        XCTAssertEqual(sends(), [], "\(e): nothing is pressed, focused, typed or clicked, and the window stays where it is")
        XCTAssertTrue(mac.posted.isEmpty, e)
      }
    }
    XCTAssertEqual(mac.values["field"], "abc", "the field keeps its text")
    XCTAssertEqual(mac.values["box"], "0")
  }

  func testATextFieldHoldsOptionsOnlyWhereItNamesAListOrSaysWhetherItIsExpanded() throws {
    // The text field inside an ARIA 1.0 combo box names the list as its own.
    mac.nodes["port"] = NodeInfo(role: "AXTextField", label: "Port", value: "", frame: slot)
    mac.values["port"] = ""
    mac.nodes["ports"] = NodeInfo(role: "AXList")
    mac.webArea = ["port"]
    for (i, name) in ["Harbor", "Island"].enumerated() {
      mac.nodes["ports.\(i)"] = NodeInfo(role: "AXStaticText", label: name, actions: ["AXPress"], frame: slot.offsetBy(dx: 0, dy: CGFloat(30 * (i + 1))))
      mac.parents["ports.\(i)"] = "ports"
    }
    mac.linked["port"] = ["ports"]
    mac.onPress = { [unowned self] e in if e == "ports.1" { mac.values["port"] = "Island" } }
    let r = try choose("port", "Island")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("ports.1"), 1)

    // One that says whether it is expanded is taken for a dropdown too, whatever comes of looking in it.
    mac.nodes["cabin"] = NodeInfo(role: "AXSearchField", label: "Cabin", value: "", frame: slot)
    mac.values["cabin"] = ""
    mac.states["cabin"] = AXState(expanded: false)
    XCTAssertNotEqual(error { try self.choose("cabin", "Suite") }?.extra["reason"] as? String, "not_a_dropdown")

    // A plain field is not one. Nothing is typed into it and it is not given the keyboard.
    mac.log = []; mac.posted = []
    let plain = error { try self.choose("field", "Island") }
    XCTAssertEqual(plain?.extra["reason"] as? String, "not_a_dropdown")
    XCTAssertEqual(plain?.extra["role"] as? String, "AXTextField")
    XCTAssertEqual(sends(), [])
    XCTAssertEqual(mac.values["field"], "abc")
  }

  func testAListIsTheControlItselfAndIsNeverOpened() {
    // A list that shows no rows has nothing to open, and a press or a click on it would be the page's own command.
    mac.nodes["extras"] = NodeInfo(role: "AXList", label: "Extras", actions: ["AXPress"], frame: slot)
    mac.candidates = [(element: "extras", info: mac.nodes["extras"]!, selectable: false, focusable: false, window: 7)]
    mac.onFocus = { [unowned self] e in mac.focused = e }
    mac.log = []
    let e = error { try self.choose("extras", "Pet") }
    XCTAssertNotNil(e)
    XCTAssertEqual(sends().filter { !$0.hasPrefix("glide") }, [], "no press, no focus and no click on the list")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAppActionsStillResolve() throws {
    mac.nodes["tab"] = NodeInfo(role: "AXRadioButton", label: "Tab", actions: ["Name:Close Tab\nTarget:0x0\nSelector:(null)"], frame: mac.nodes["ok"]!.frame)
    _ = try verb("tab", "Close Tab")
    XCTAssertTrue(mac.log.contains { $0.hasPrefix("perform tab Name:Close Tab") })
    XCTAssertTrue(error { try self.verb("tab", "frobnicate") }?.detail.contains("scroll_to") == true)
  }

  // MARK: 5. escape closes an open menu

  func testEscapeCancelsAnOpenMenuInTheBackground() throws {
    mac.keyWindow = nil            // a context menu holds focus, so the key window is unknown
    mac.openMenuElement = "menu"
    let r = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("escape") }
    XCTAssertEqual(r["method_used"] as? String, "ax_cancel")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("perform menu AXCancel"))
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testEscapeCancelsMenuItemWhenAppKitMenuCancelLeavesMenuOpen() throws {
    mac.keyWindow = nil
    mac.openMenuElement = "menu"
    mac.menuCancelCloses = false
    mac.parents["cut"] = "menu"
    mac.nodes["cut"] = NodeInfo(role: "AXMenuItem", label: "Cut", actions: ["AXCancel", "AXPress"])
    let r = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("escape") }
    XCTAssertEqual(r["method_used"] as? String, "ax_cancel")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("perform menu AXCancel"))
    XCTAssertTrue(mac.log.contains("perform cut AXCancel"))
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testEscapeFallsBackToTheKeyWhenTheMenuRefusesCancel() throws {
    mac.openMenuElement = "menu"
    mac.performResults["AXCancel"] = .unsupported("AXError -25206")
    let r = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("escape") }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(mac.posted.count, 2, "escape down and up")
    mac.performResults["AXCancel"] = .failed("AXError -25200")
    mac.posted = []
    XCTAssertEqual(error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("escape") } }?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty, "an uncertain cancel is not followed by the key")
  }

  func testEscapeWithoutAMenuStillNeedsTheKeyWindow() {
    mac.keyWindow = nil
    XCTAssertEqual(error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("escape") } }?.code, .needsForeground)
    mac.openMenuElement = "menu"
    XCTAssertEqual(error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("shift+escape") } }?.code, .needsForeground, "only a plain escape")
  }
}
