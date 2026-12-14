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

  // An approval says when its target is out of view

  /// The window (y 100 to 500) with a list that shows y 150 to 300: `near` in view, `row` inside the window below
  /// what the list shows, `far` below the window.
  private func berths() {
    mac.nodes["win"] = NodeInfo(role: "AXWindow", frame: mac.windows[7]!.frame)
    mac.nodes["app"] = NodeInfo(role: "AXApplication")
    mac.nodes["list"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 150, y: 150, width: 300, height: 150))
    mac.nodes["near"] = NodeInfo(role: "AXButton", label: "Berth 1", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 60, height: 30))
    mac.nodes["row"] = NodeInfo(role: "AXButton", label: "Berth 40", actions: ["AXPress"], frame: CGRect(x: 150, y: 420, width: 60, height: 30))
    mac.nodes["far"] = NodeInfo(role: "AXButton", label: "Send order", actions: ["AXPress"], frame: CGRect(x: 150, y: 2000, width: 60, height: 30))
    mac.parents = ["win": "app", "list": "win", "near": "list", "row": "list", "far": "win", "ok": "win", "field": "win"]
  }
  private func press(_ e: String) -> ActRequest {
    var request = ActRequest(op: .press, window: 7)
    request.target = ref(e)
    request.lease = "L"
    return request
  }

  func testDescribeSaysWhetherTheTargetIsOutOfView() throws {
    berths()
    XCTAssertEqual(try runner.describe(press("near"))["offscreen"] as? Bool, false)
    XCTAssertEqual(try runner.describe(press("ok"))["offscreen"] as? Bool, false)
    // By the test a read marks a line `offscreen` by: below the window, and inside it where its list hides it.
    XCTAssertEqual(try runner.describe(press("far"))["offscreen"] as? Bool, true)
    XCTAssertEqual(try runner.describe(press("row"))["offscreen"] as? Bool, true)
    // Where the frames cannot say, it is not called out of view: a read lists such an element too.
    mac.parents["near"] = nil
    XCTAssertEqual(try runner.describe(press("near"))["offscreen"] as? Bool, false)
    mac.nodes["row"]!.frame = nil
    XCTAssertEqual(try runner.describe(press("row"))["offscreen"] as? Bool, false)
  }

  func testDescribeSaysItOfATargetAPageGivesNoExtent() throws {
    berths()
    // A browser that cuts frames to what shows gives a button below the fold of its page no height: nothing of it
    // shows, and a read counts it as out of view.
    mac.nodes["list"] = NodeInfo(role: "AXWebArea", frame: CGRect(x: 100, y: 150, width: 600, height: 350))
    mac.nodes["row"]!.frame = CGRect(x: 150, y: 500, width: 60, height: 0)
    XCTAssertEqual(try runner.describe(press("row"))["offscreen"] as? Bool, true)
    // Outside a page such an element is one its app does not show at all, and is not called out of view.
    mac.nodes["list"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 150, y: 150, width: 300, height: 150))
    XCTAssertEqual(try runner.describe(press("row"))["offscreen"] as? Bool, false)
  }

  func testDescribeSaysItOfWhereADragEndsAndOfTheElementThatIsTypedInto() throws {
    berths()
    var drag = ActRequest(op: .drag, window: 7)
    drag.target = ref("near")
    drag.to = ref("far")
    let facts = try runner.describe(drag)
    XCTAssertEqual(facts["offscreen"] as? Bool, false)
    XCTAssertEqual((facts["destination"] as? JSON)?["offscreen"] as? Bool, true)
    // Text with no target goes to the element that has the keyboard, wherever the window has scrolled it.
    mac.nodes["field"]!.frame = CGRect(x: 150, y: 2000, width: 200, height: 24)
    mac.focused = "field"
    var type = ActRequest(op: .type, window: 7)
    type.text = "sample"
    XCTAssertEqual(try runner.describe(type)["offscreen"] as? Bool, true)
    mac.nodes["field"]!.frame = CGRect(x: 150, y: 200, width: 200, height: 24)
    XCTAssertEqual(try runner.describe(type)["offscreen"] as? Bool, false)
  }

  func testDescribeDoesNotSayItOfAMenuOrOfAPoint() throws {
    berths()
    // A menu bar and its menus are along the top of the screen, outside every window, and on screen all the same.
    mac.nodes["file"] = NodeInfo(role: "AXMenuBarItem", label: "File", frame: CGRect(x: 40, y: 0, width: 40, height: 24))
    mac.nodes["send"] = NodeInfo(role: "AXMenuItem", label: "Send", actions: ["AXPress"], frame: CGRect(x: 40, y: 30, width: 120, height: 22))
    mac.parents["send"] = "file"
    XCTAssertNil(try runner.describe(press("send"))["offscreen"])
    XCTAssertNil(try runner.describe(press("file"))["offscreen"])
    // A point is in the window, and what is under it is what shows there.
    var click = ActRequest(op: .click, window: 7)
    click.target = .point(CGPoint(x: 60, y: 60))
    mac.candidates = [("ok", mac.nodes["ok"]!, false, false, 7)]
    XCTAssertNil(try runner.describe(click)["offscreen"])
  }

  func testTheWalkUpAnElementsParentsStopsReadingAtTheDeadline() {
    berths()
    // `row` is in the list, in the window, in the app.
    XCTAssertEqual(runner.parents(of: "row").map(\.role), ["AXScrollArea", "AXWindow", "AXApplication"])
    // Describe gives the walk its own two seconds: once they are over no further parent is read, so an app that
    // answers slowly costs describe its time and no more. Describe then fails as timed out, and says nothing.
    let until = Date(timeIntervalSince1970: 100)
    var asked = 0
    let clock = { () -> Date in asked += 1; return Date(timeIntervalSince1970: asked > 1 ? 100 : 99) }
    XCTAssertEqual(runner.parents(of: "row", until: until, now: clock).map(\.role), ["AXScrollArea"])
    XCTAssertEqual(runner.parents(of: "row", until: until) { until }.map(\.role), [])
  }

  func testAnActApprovedInViewIsNotSentToATargetThatHasLeftTheView() throws {
    berths()
    var request = press("near")
    request.expectedFacts = try runner.describe(request)
    XCTAssertEqual(request.expectedFacts?["offscreen"] as? Bool, false)
    // The page scrolls while the person reads the approval: the row is where its list no longer shows it.
    mac.nodes["near"]!.frame = CGRect(x: 150, y: 420, width: 60, height: 30)
    XCTAssertThrowsError(try runner.act(request)) { error in
      XCTAssertEqual((error as? ScreenError)?.code, .staleRef)
      XCTAssertEqual((error as? ScreenError)?.detail, "target changed after classification")
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform ") })
    // Back in view, the same approval is good again.
    mac.nodes["near"]!.frame = CGRect(x: 150, y: 200, width: 60, height: 30)
    _ = try runner.act(request)
    XCTAssertTrue(mac.log.contains("perform near AXPress"))
  }

  func testAnActApprovedOutOfViewGoesWhereverTheTargetIsNow() throws {
    berths()
    var request = press("row")
    request.expectedFacts = try runner.describe(request)
    XCTAssertEqual(request.expectedFacts?["offscreen"] as? Bool, true)
    _ = try runner.act(request)
    XCTAssertEqual(mac.log.filter { $0 == "perform row AXPress" }.count, 1)
    // The person scrolled to look at it before answering: that does not undo the answer.
    mac.nodes["row"]!.frame = CGRect(x: 150, y: 200, width: 60, height: 30)
    _ = try runner.act(request)
    XCTAssertEqual(mac.log.filter { $0 == "perform row AXPress" }.count, 2)
    // What else the approval said still holds it.
    mac.nodes["row"]!.label = "Delete berth"
    XCTAssertThrowsError(try runner.act(request))
    XCTAssertEqual(mac.log.filter { $0 == "perform row AXPress" }.count, 2)
  }

  func testAHostThatWasNotToldIsHeldToTheFactsItKnows() throws {
    // A host from before the fact rebuilds what it is told from the names it knows, and sends those back.
    berths()
    var request = press("near")
    var facts = try runner.describe(request)
    facts["offscreen"] = nil
    request.expectedFacts = facts
    mac.nodes["near"]!.frame = CGRect(x: 150, y: 420, width: 60, height: 30)
    _ = try runner.act(request)
    XCTAssertTrue(mac.log.contains("perform near AXPress"))
    mac.nodes["near"]!.label = "Delete berth"
    XCTAssertThrowsError(try runner.act(request))
  }

  func testTheFactsOfAnApprovalAreEqualButForOutOfViewHeldOneWay() {
    typealias R = Runner<FakeMac>
    let seen: JSON = ["role": "AXButton", "label": "Send order", "offscreen": false]
    let unseen: JSON = ["role": "AXButton", "label": "Send order", "offscreen": true]
    let untold: JSON = ["role": "AXButton", "label": "Send order"]
    XCTAssertTrue(R.unchanged(seen, since: seen))
    XCTAssertTrue(R.unchanged(unseen, since: unseen))
    XCTAssertFalse(R.unchanged(unseen, since: seen), "approved in view, out of view now")
    XCTAssertTrue(R.unchanged(seen, since: unseen), "approved out of view, in view now")
    XCTAssertTrue(R.unchanged(unseen, since: untold))
    XCTAssertTrue(R.unchanged(seen, since: untold))
    // A helper that says nothing of it (a menu, a point) against an approval that did is the same target.
    XCTAssertTrue(R.unchanged(untold, since: seen))
    XCTAssertFalse(R.unchanged(["role": "AXButton", "label": "Delete", "offscreen": true], since: unseen))
    // Where a drag ends is held the same way, and a destination that came or went is a change.
    func drag(_ end: JSON?) -> JSON { var d = seen; d["destination"] = end; return d }
    XCTAssertFalse(R.unchanged(drag(unseen), since: drag(seen)))
    XCTAssertTrue(R.unchanged(drag(seen), since: drag(unseen)))
    XCTAssertTrue(R.unchanged(drag(unseen), since: drag(untold)))
    XCTAssertFalse(R.unchanged(drag(["role": "AXRow", "label": "Pier 2", "offscreen": false]), since: drag(seen)))
    XCTAssertFalse(R.unchanged(drag(seen), since: seen))
    XCTAssertFalse(R.unchanged(seen, since: drag(seen)))
  }
}
