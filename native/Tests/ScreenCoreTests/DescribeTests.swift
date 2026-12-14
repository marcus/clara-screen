import XCTest
@testable import ScreenCore

extension RunnerTests {
  func testApprovedFactsSurviveWireRoundTrip() throws {
    var request = ActRequest(op: .press, window: 7)
    request.target = ref("ok")
    request.lease = "L"
    let facts = try runner.describe(request)
    request.expectedFacts = try XCTUnwrap(JSONSerialization.jsonObject(with: Wire.encode(facts)) as? JSON)
    request.generation = facts["generation"] as? Int
    _ = try runner.act(request)
    XCTAssertTrue(mac.log.contains("perform ok AXPress"))
  }

  func testDescribeLiveMenuAndStaleApproval() throws {
    mac.nodes["ok"] = NodeInfo(role: "AXMenuItem", label: "Send", value: "omitted", actions: ["AXPress"])
    mac.parents["ok"] = "file"
    mac.nodes["file"] = NodeInfo(role: "AXMenuBarItem", label: "File")
    var request = ActRequest(op: .press, window: 7)
    request.target = ref("ok")
    request.lease = "L"
    let facts = try runner.describe(request)
    XCTAssertEqual(facts["menuPath"] as? [String], ["File", "Send"])
    XCTAssertNil(facts["value"])
    request.expectedFacts = facts
    mac.nodes["ok"]!.label = "Delete"
    XCTAssertThrowsError(try runner.act(request)) { error in
      XCTAssertEqual((error as? ScreenError)?.code, .staleRef)
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform ") })
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testDescribePointAndHiddenWindow() throws {
    var request = ActRequest(op: .click, window: 7)
    request.target = .point(CGPoint(x: 60, y: 60))
    mac.candidates = [("ok", mac.nodes["ok"]!, false, false, 7)]
    XCTAssertEqual(try runner.describe(request)["label"] as? String, "OK")
    XCTAssertEqual(try runner.describe(request)["pointLabels"] as? [String], ["OK"])
    mac.hidden.insert("com.example.target")
    XCTAssertThrowsError(try runner.describe(request))
  }

  func testDescribeShortcutDoesNotPressMenu() throws {
    mac.menu = [(MenuShortcut(char: "S"), "File > Send")]
    var request = ActRequest(op: .keys, window: 7)
    request.keys = [try Keys.parseCombo("cmd+s")]
    let facts = try runner.describe(request)
    XCTAssertEqual(facts["keys"] as? [String], ["cmd+s"])
    XCTAssertEqual(facts["menuPath"] as? [String], ["File", "Send"])
    XCTAssertEqual(mac.menuPresses, 0)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testGuardedShortcutCannotPressAReplacementCommand() throws {
    mac.menu = [(MenuShortcut(char: "S"), "File > Save")]
    var request = ActRequest(op: .keys, window: 7)
    request.lease = "L"
    request.keys = [try Keys.parseCombo("cmd+s")]
    request.expectedFacts = try runner.describe(request)
    mac.replacementMenuPath = "File > Send"
    XCTAssertThrowsError(try runner.act(request))
    XCTAssertEqual(mac.menuPresses, 0)
    XCTAssertTrue(mac.posted.isEmpty)
    mac.replacementMenuPath = nil
    _ = try runner.act(request)
    XCTAssertEqual(mac.menuPresses, 1)
  }

  func testDescribeSecureAndGeneration() throws {
    mac.nodes["field"] = NodeInfo(role: "AXSecureTextField", label: "omitted", value: "omitted")
    var request = ActRequest(op: .type, window: 7)
    request.target = ref("field")
    request.text = "sample"
    let facts = try runner.describe(request)
    XCTAssertEqual(facts["secure"] as? Bool, true)
    XCTAssertEqual(facts["label"] as? String, "")
    XCTAssertNil(facts["text"])
    XCTAssertNil(facts["value"])
    request.generation = facts["generation"] as? Int
    mac.windows[7]!.frame.size.width += 20
    XCTAssertThrowsError(try runner.describe(request))
  }
}
