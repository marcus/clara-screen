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
    XCTAssertEqual(reply["took_focus"] as? Bool, true, "the owner is in front where another app was: said, with the reason")
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(reply["focus_note"] as? String, Left.clicked.note)
    XCTAssertTrue(held.isEmpty, "the reply said it: no watch is left to say it again")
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

  func testMenuStealDuringPanelAnimationAppearsInTheActionReceipt() throws {
    setupMenuBar()
    mac.onPause = { [unowned self] in
      if mac.chromeReads == 2 && mac.chrome.isEmpty {
        mac.chrome.insert(31)
        mac.front = 200
      }
    }
    let reply = try act(.press, ref("item"))
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100)
  }

  func testActionOnAnotherAppDoesNotCancelPendingMenuActivation() throws {
    setupMenuBar()
    _ = try act(.press, ref("item"))
    mac.windows[8] = WindowInfo(id: 8, pid: 300, bundle: "com.example.other", app: "Other",
                                frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    try leases.set(Lease(id: "other", agent: Agent(name: "test", colour: ""), window: 8, expires: t0.addingTimeInterval(60)))
    var click = ActRequest(op: .click, window: 8)
    click.lease = "other"
    click.target = .point(CGPoint(x: 20, y: 20))
    _ = try runner.act(click)
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["pid"] as? Int, 200)
  }

  func testMenuOwnerThatCannotBeRestoredReportsTheFailure() throws {
    setupMenuBar()
    mac.activateWorks = false
    mac.onPerform = { [unowned self] _ in mac.front = 200 }
    let reply = try act(.press, ref("item"))
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(mac.log.filter { $0 == "activate 100" }.count, 1)
    XCTAssertTrue(held.isEmpty)
  }

  // MARK: background launches

  private func watchTimerLaunch() {
    holdWatches()
    mac.apps[200] = ("Timer", "com.example.timer")
    runner.watchLaunch(bundle: "com.example.timer", token: "request", agent: Agent(name: "test", colour: ""))
  }

  func testBackgroundLaunchWithoutWindowRestoresBeforeTheFirstPoll() {
    watchTimerLaunch()
    mac.front = 200
    runner.checkLaunch(token: "request", cancel: false)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["launch"] as? String, "request")
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    held.removeFirst()()
    XCTAssertEqual(late.count, 1)
  }

  func testBackgroundLaunchIgnoresOtherAppsAndHandsADelayedActivationBackToTheOneInFront() {
    watchTimerLaunch()
    mac.front = 300
    runner.checkLaunch(token: "request", cancel: false)
    XCTAssertEqual(mac.front, 300)
    mac.front = 200
    held.removeFirst()()
    // Another app had come forward since the launch by nothing the helper saw. It was in front at the look just
    // before the launched app came forward, so the front goes back to it, and not to the app from the launch's
    // start, which the person may have left.
    XCTAssertEqual(mac.front, 300)
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertEqual(late.first?["pid"] as? Int, 200)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
  }

  func testBackgroundLaunchCatchesDelayedActivationAndHandsTheFrontBack() {
    watchTimerLaunch()
    runner.checkLaunch(token: "request", cancel: false)   // nothing in front yet but the person's app
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["pid"] as? Int, 200)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
  }

  func testBackgroundLaunchHandsTheFrontBackWhateverThePersonPressedJustBefore() {
    watchTimerLaunch()
    // A person who is writing presses Return and clicks in their own app every few seconds. Neither is read as
    // what opened the app that the launch brought forward.
    leases.noteOpenInput(now: t0.addingTimeInterval(0.1))
    let click = t0.addingTimeInterval(0.2)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 100)
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["launch"] as? String, "request")
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertNil(late.first?["user_input"])
  }

  func testLaunchWatchThatHasRunOutIsArmedAnewRightBeforeTheAppIsAskedForAWindow() {
    // A browser that had to be started, a slow one, or one whose turn came late is asked for a window after the
    // watch its call began with has run out.
    watchTimerLaunch()
    held.removeFirst()()
    mac.front = 200
    runner.checkLaunch(token: "request", cancel: false)
    XCTAssertEqual(mac.front, 200, "nobody is watching by then")
    XCTAssertTrue(late.isEmpty)
    // Armed anew under the same token, the app that comes forward goes behind the one that had the front.
    mac.front = 100
    runner.rewatchLaunch(bundle: "com.example.timer", token: "request", agent: Agent(name: "test", colour: ""))
    mac.front = 200
    runner.checkLaunch(token: "request", cancel: false)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["launch"] as? String, "request")
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
  }

  func testAppThatCameForwardBeforeTheWatchIsArmedAnewGoesBehindFirst() {
    // The app came forward while the call waited, and the watch has not looked since. What it would see is settled
    // before it is armed anew, so the app that had the front has it again and the new watch runs from there.
    watchTimerLaunch()
    mac.front = 200
    runner.rewatchLaunch(bundle: "com.example.timer", token: "request", agent: Agent(name: "test", colour: ""))
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    // The watch that was there is gone: its polls find nothing to do.
    held.removeFirst()()
    XCTAssertEqual(late.count, 1)
    // The new one sees the app when the window it is asked for brings it forward.
    mac.front = 200
    guard !held.isEmpty else { return XCTFail("no watch was armed anew") }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.count, 2)
    XCTAssertEqual(late.last?["launch"] as? String, "request")
    XCTAssertEqual(late.last?["restored"] as? Bool, true)
  }

  func testBackgroundLaunchYieldsToTheUserAndCancellation() {
    watchTimerLaunch()
    runner.checkLaunch(token: "request", cancel: true)
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 200)
    mac.front = 100
    watchTimerLaunch()
    let click = t0.addingTimeInterval(0.1)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 200)
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 200)
    XCTAssertTrue(late.isEmpty)
  }
}
