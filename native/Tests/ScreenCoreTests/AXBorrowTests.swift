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

  func testCheckPressesWhenTheValueWriteIsRefusedOrIgnored() throws {
    mac.onPress = { [unowned self] e in mac.values[e] = mac.values[e] == "1" ? "0" : "1" }
    mac.attrResults["AXValue"] = .unsupported("AXError -25205")
    XCTAssertEqual(try verb("box", "check")["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0 == "perform box AXPress" }.count, 1)
    mac.attrResults = [:]; mac.ignoredAttrs = ["AXValue"]; mac.log = []
    XCTAssertEqual(try verb("box", "uncheck")["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0 == "perform box AXPress" }.count, 1)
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
