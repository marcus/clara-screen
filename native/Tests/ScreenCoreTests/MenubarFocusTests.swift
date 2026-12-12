import CoreGraphics
import XCTest
@testable import ScreenCore

extension RunnerTests {
  private func setupMenuBar() {
    holdWatches()
    mac.windows[7] = WindowInfo(id: 7, pid: 42, bundle: "", app: "Window Server", title: "Menubar",
                                frame: CGRect(x: 0, y: 0, width: 1200, height: 26), systemChrome: true)
    mac.nodes["icon"] = NodeInfo(role: "AXMenuBarItem", label: "Timer", actions: ["AXPress"],
                                 frame: CGRect(x: 850, y: 0, width: 24, height: 26))
    mac.nodes["item"] = NodeInfo(role: "AXMenuItem", label: "Settings", actions: ["AXPress"],
                                 frame: CGRect(x: 800, y: 90, width: 200, height: 24))
    mac.owners = ["icon": 200, "item": 200]
    mac.apps[200] = ("Timer", "com.example.timer")
  }

  func testStatusItemAndOpenMenuPressRestoreTheUserBeforeSettling() throws {
    setupMenuBar()
    mac.onPerform = { [unowned self] e in
      mac.front = 200
      mac.owners[e] = nil   // The open menu can disappear during the press.
    }
    mac.onPause = { [unowned self] in XCTAssertEqual(mac.front, 100) }
    for (op, element) in [(ActOp.click, "icon"), (.press, "item"), (.action, "item")] {
      mac.owners[element] = 200
      let reply = try act(op, ref(element)) { $0.action = "AXPress" }
      XCTAssertEqual(reply["took_focus"] as? Bool, true)
      XCTAssertEqual(reply["focus_restored"] as? Bool, true)
      XCTAssertEqual(mac.front, 100)
    }
  }

  func testLateMenuActivationIsReportedAgainstTheOwnerEvenWhileTyping() throws {
    setupMenuBar()
    let reply = try act(.press, ref("item"))
    XCTAssertEqual(reply["took_focus"] as? Bool, false)
    var polls = 0
    mac.onPause = { [unowned self] in
      polls += 1
      if polls == 2 {
        leases.noteUserActivity(now: t0.addingTimeInterval(0.2))
        mac.front = 200
      }
    }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["pid"] as? Int, 200)
    XCTAssertEqual(late.first?["app"] as? String, "Timer")
    XCTAssertEqual(late.first?["bundle"] as? String, "com.example.timer")
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertEqual(late.first?["window"] as? Int, 7)
  }

  func testMenuOwnerDoesNotCatchUnrelatedActivationsByRefOrByPick() throws {
    setupMenuBar()
    mac.candidates = [("icon", mac.nodes["icon"]!, false, false, nil)]
    mac.onPerform = { [unowned self] _ in mac.front = 300 }
    for target in [ref("item"), .point(CGPoint(x: 860, y: 10))] {
      mac.front = 100
      let reply = try act(.click, target)
      XCTAssertEqual(reply["took_focus"] as? Bool, false)
      held.removeFirst()()
      XCTAssertEqual(mac.front, 300)
      XCTAssertTrue(late.isEmpty)
    }
  }

  func testMenubarPointWithoutOwnerRestoresImmediateAndLateActivation() throws {
    setupMenuBar()
    mac.onPost = { [unowned self] _ in mac.front = 200 }
    let reply = try act(.click, .point(CGPoint(x: 860, y: 10))) { $0.method = .event }
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["pid"] as? Int, 200)
  }

  func testUserClickIntoOwnerWindowWinsEvenWhenOnlyTheBarIsLeased() throws {
    setupMenuBar()
    let click = t0.addingTimeInterval(0.1)
    mac.onPerform = { [unowned self] _ in
      leases.noteSwitchInput(now: click, click: true)
      leases.placeSwitchInput(at: click, pid: 200)
      mac.front = 200
    }
    let reply = try act(.press, ref("item"))
    XCTAssertEqual(reply["took_focus"] as? Bool, false)
    held.removeFirst()()
    XCTAssertTrue(late.isEmpty)
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testUnplacedUserClickAfterPointPressDoesNotFightTheUser() throws {
    setupMenuBar()
    _ = try act(.click, .point(CGPoint(x: 860, y: 10)))
    let click = t0.addingTimeInterval(0.2)
    leases.noteSwitchInput(now: click, click: true)
    mac.front = 200
    var polls = 0
    mac.onPause = { [unowned self] in
      polls += 1
      if polls == 3 { leases.placeSwitchInput(at: click, pid: 200) }
    }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 200)
    XCTAssertTrue(late.isEmpty)
  }

  func testAlreadyFrontDuringUserActivityReportsTheRiskWithoutGuessingWhereToRestore() throws {
    mac.front = 200
    leases.noteUserActivity(now: t0)
    let reply = try act(.click, ref("ok"))
    XCTAssertEqual(reply["target_already_front"] as? Bool, true)
    XCTAssertEqual(reply["took_focus"] as? Bool, false)
    XCTAssertNil(reply["focus_restored"])
    XCTAssertEqual(mac.front, 200)
  }
}
