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
      }
    }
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
    return try runner.act(a)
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

  /// A read-only field: macOS says its value is not settable, so the write is never sent.
  func testAValueThatIsNotSettableSaysSoAndIsSafeToSendAgain() {
    mac.setResult = .notSettable("AXValue")
    mac.attrResults["AXValue"] = .notSettable("AXValue")
    mac.insertResult = .unsupported("AXError -25205")
    func refused(_ what: String, _ e: ScreenError?) {
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "not_settable", what)
      XCTAssertEqual(e?.retryable, true, "\(what): nothing was written, so the same call is safe to send again")
      XCTAssertTrue(e?.detail.hasSuffix("(AXValue is not settable); nothing was written") == true, e?.detail ?? what)
      XCTAssertFalse(e?.detail.contains("private") == true, "\(what): what was to be typed never goes in an error")
    }
    refused("set_value", error { try self.act(.setValue, "field") { $0.text = "private words" } })
    refused("type", error { try self.act(.type, "field") { $0.text = "private words"; $0.method = .ax } })
    refused("clear", error { try self.verb("field", "clear") })
    refused("clear a password field", error { try self.verb("pw", "clear") })
    XCTAssertEqual(mac.values["field"], "abc", "the field keeps its text")
    XCTAssertTrue(mac.posted.isEmpty, "no keys went in its place")
    // Any other refused write keeps its own words, with no reason, and is not called safe to repeat.
    mac.setResult = .unsupported("AXError -25205")
    let other = error { try self.act(.setValue, "field") { $0.text = "x" } }
    XCTAssertEqual(other?.detail, "the element refused the value (AXError -25205)")
    XCTAssertNil(other?.extra["reason"])
    XCTAssertEqual(other?.retryable, false)
    // So does one whose words only end the same way: the outcome is compared whole, for the attribute that was written.
    mac.setResult = .unsupported("the selection is not settable")
    let alike = error { try self.act(.setValue, "field") { $0.text = "x" } }
    XCTAssertEqual(alike?.detail, "the element refused the value (the selection is not settable)")
    XCTAssertNil(alike?.extra["reason"])
    XCTAssertEqual(alike?.retryable, false)
    XCTAssertTrue(AXOutcome.notSettable("AXValue").isNotSettable("AXValue"))
    XCTAssertFalse(AXOutcome.notSettable("AXSelected").isNotSettable("AXValue"))
  }

  /// macOS did not answer whether the value can be written: nothing is said about the field and nothing is promised.
  func testAValueThatCouldNotBeAskedAboutIsNotCalledReadOnly() {
    for (code, why) in [(AXCode.cannotComplete, "macOS did not say whether AXValue is settable: AXError -25204"),
                        (AXCode.invalidUIElement, "the element is gone"), (AXCode.attributeUnsupported, "the element has no AXValue")] {
      let unasked = AXOutcome.unwritable(code, settable: false, "AXValue")!
      mac.setResult = unasked
      mac.attrResults["AXValue"] = unasked
      let e = error { try self.act(.setValue, "field") { $0.text = "private words" } }
      XCTAssertEqual(e?.code, .failed, why)
      XCTAssertEqual(e?.detail, "the element refused the value (\(why))")
      XCTAssertNil(e?.extra["reason"], why)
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
    mac.states["field"] = AXState(focused: true)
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

  func testPasteFallbackRunsWhenEventsAndInsertAreIgnoredNeverForSecureFields() throws {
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
    // Also works for focusThenEvents type when both events and insertText leave the value unchanged.
    mac.values["field"] = ""
    mac.insertResult = .unsupported("AXError -25205")
    let t = try act(.type, "field") { $0.text = "chobani" }
    XCTAssertEqual(t["method_used"] as? String, "ax_menu")
    XCTAssertEqual(t["fallback"] as? String, "paste")
    XCTAssertEqual(t["effect"] as? String, "changed")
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
      XCTAssertEqual(e?.detail, "the checkBox refused the value (AXValue is not settable) and has no press; nothing was done")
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
    XCTAssertEqual(error { try self.verb("lamp", "check") }?.detail, "the checkBox refused the value and has no press")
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

  func testClear() throws {
    XCTAssertEqual(try verb("field", "clear")["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "")
    XCTAssertEqual(try verb("field", "clear")["effect"] as? String, "no_effect")
    XCTAssertEqual(try verb("pw", "clear")["effect"] as? String, "unknown", "a secure field is cleared without reading it")
  }

  func testScrollTo() throws {
    mac.nodes["far"] = NodeInfo(role: "AXButton", label: "Far", actions: ["AXPress", "AXScrollToVisible"], frame: CGRect(x: 150, y: 2000, width: 60, height: 30))
    mac.onPerform = { [unowned self] e in if e == "far" { mac.nodes["far"]!.frame = CGRect(x: 150, y: 300, width: 60, height: 30) } }
    let r = try verb("far", "scroll_to")
    XCTAssertTrue(mac.log.contains("perform far AXScrollToVisible"))
    XCTAssertEqual(r["visible"] as? Bool, true)
    XCTAssertEqual(r["effect"] as? String, "changed")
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
