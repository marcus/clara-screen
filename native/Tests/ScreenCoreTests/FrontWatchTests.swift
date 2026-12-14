import CoreGraphics
import XCTest
@testable import ScreenCore

/// The front watch: for an act that reaches an app past the helper, as a page act over DevTools reaches a browser.
/// Its client arms it before the act and reads it before the act's reply.
extension RunnerTests {
  private var pilot: Agent { Agent(name: "pilot", colour: "") }

  /// A browser (pid 300) behind the person's app (pid 100), and a watch armed for it.
  private func watchBrowser(_ token: String = "act-1") {
    holdWatches()
    mac.apps[300] = ("Browser", "com.example.browser")
    runner.watchFront(bundle: "com.example.browser", token: token, agent: pilot)
  }
  private func read(_ token: String = "act-1") -> JSON { runner.readFront(token: token) }
  private var handBacks: Int { mac.log.filter { $0 == "activate 100" }.count }

  func testAPageActThatBroughtNothingForwardReadsAsNothing() {
    watchBrowser()
    XCTAssertEqual(held.count, 1, "the watch looks while the act runs")
    var pauses = 0
    mac.onPause = { pauses += 1 }
    XCTAssertTrue(read().isEmpty, "nothing came forward: the reply gains no field")
    XCTAssertEqual(pauses, 0, "and the read waited for nothing")
    XCTAssertEqual(handBacks, 0)
    XCTAssertTrue(late.isEmpty)
  }

  func testAnAppThatCameForwardDuringAPageActIsPutBackAndTheReadSaysSo() {
    watchBrowser()
    mac.front = 300   // the page raised a dialog and the browser came forward with it
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100, "the person's app is in front again")
    XCTAssertEqual(handBacks, 1)
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["watches"] as? [String], ["act-1"])
    XCTAssertEqual(late.first?["agent"] as? String, "pilot")
    XCTAssertEqual(late.first?["bundle"] as? String, "com.example.browser")
    XCTAssertTrue(read().isEmpty, "told once")
  }

  func testAFrontWatchHandsBackAtItsOwnLooksAndGoesOnWhileTheActRuns() {
    runner.lateFocusWatch = 0.3    // three looks: what a watch after an act of the helper's own would have here
    runner.frontWatchLimit = 1.2   // twelve looks: a page act can run for longer than that
    watchBrowser()
    var pauses = 0
    // The browser comes forward at the third look, is put back, and comes forward again a few looks later.
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 3 || pauses == 8 { mac.front = 300 } }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(handBacks, 2, "each time it came forward")
    XCTAssertEqual(late.count, 2)
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true, "what the watch found before it was read")
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
  }

  func testAfterTheReadAFrontWatchGoesOnForTheTailAndTellsItByTheEvent() {
    watchBrowser()
    XCTAssertTrue(read().isEmpty)
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 5 { mac.front = 300 } }   // half a second after the reply
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["watches"] as? [String], ["act-1"])
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertTrue(read().isEmpty, "the reply has gone: the event is all that tells it")
    XCTAssertLessThan(pauses, 30, "two seconds of looks after the read, not the two minutes an unread watch has")
    XCTAssertGreaterThanOrEqual(pauses, 20)
  }

  func testAHandBackThatTakesLongerThanOneLookIsStillRestored() {
    watchBrowser()
    mac.front = 300
    mac.activateWorks = false   // the person's app is asked to come forward and takes its time
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 4 { mac.front = 100 } }
    XCTAssertEqual(read()["focus_restored"] as? Bool, true)
    XCTAssertEqual(pauses, 4)
    XCTAssertEqual(handBacks, 1, "asked once")
  }

  func testAHandBackThatNeverArrivesIsNotRestoredAfterAboutASecond() {
    watchBrowser()
    mac.front = 300
    mac.activateWorks = false
    var pauses = 0
    mac.onPause = { pauses += 1 }
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(pauses, 9, "one look at 0.15 s and one every 0.1 s until a second has passed")
    XCTAssertEqual(late.first?["restored"] as? Bool, false)
    XCTAssertFalse(held.isEmpty)
    held.removeFirst()()
    XCTAssertEqual(handBacks, 1, "a hand-back that did not work ends the watch: it is not asked for again")
  }

  func testWhatThePersonBroughtForwardIsLeftInFrontAndNothingIsClaimed() {
    watchBrowser()
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.2))   // a shortcut or a swipe of the person's
    mac.front = 300
    XCTAssertTrue(read().isEmpty, "no took_focus for what the person may have done")
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0)
    XCTAssertEqual(late.first?["user_input"] as? Bool, true)

    mac.front = 100; late = []
    runner.watchFront(bundle: "com.example.browser", token: "act-2", agent: pilot)
    let click = t0.addingTimeInterval(0.3)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 300)   // the person clicked the browser
    mac.front = 300
    XCTAssertTrue(read("act-2").isEmpty)
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0)
    XCTAssertTrue(late.isEmpty)
  }

  func testAnotherAppComingForwardIsNotTheWatchedOne() {
    watchBrowser()
    mac.apps[400] = ("Other", "com.example.other")
    mac.front = 400
    XCTAssertTrue(read().isEmpty)
    XCTAssertEqual(mac.front, 400)
    XCTAssertEqual(handBacks, 0)
  }

  func testNoFrontWatchIsArmedUnderAForegroundLeaseOrForAHiddenApp() throws {
    holdWatches()
    mac.apps[300] = ("Browser", "com.example.browser")
    mac.hidden.insert("com.example.browser")
    runner.watchFront(bundle: "com.example.browser", token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "an app hidden from agents is not watched")
    mac.hidden.remove("com.example.browser")
    try leases.set(Lease(id: "F", agent: pilot, window: nil, expires: t0.addingTimeInterval(60)))
    runner.watchFront(bundle: "com.example.browser", token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "what comes forward under a foreground lease is on purpose")
    mac.front = 300
    XCTAssertTrue(read().isEmpty)
    XCTAssertEqual(mac.front, 300)
  }

  func testNoFrontWatchIsArmedWhileTheScreenIsLockedOrEverythingIsStopped() {
    holdWatches()
    mac.apps[300] = ("Browser", "com.example.browser")
    mac.locked = true
    runner.watchFront(bundle: "com.example.browser", token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "nothing is watched behind a locked screen")
    mac.locked = false
    _ = leases.stop()
    runner.watchFront(bundle: "com.example.browser", token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "nor while the person has everything stopped")
  }

  func testOutcomesNobodyCameBackToReadAreNotKeptForEver() {
    runner.frontWatchLimit = 0.3
    holdWatches()
    mac.apps[300] = ("Browser", "com.example.browser")
    // Sixty-four page acts whose clients went away before they read their watch.
    for i in 0..<64 { runner.watchFront(bundle: "com.example.browser", token: "gone-\(i)", agent: pilot) }
    mac.front = 300
    held.removeFirst()()   // the first watch looks: one hand-back answers them all, and each outcome is kept for its read
    XCTAssertEqual(mac.front, 100)
    runner.watchFront(bundle: "com.example.browser", token: "act-65", agent: pilot)
    mac.front = 300
    XCTAssertEqual(read("act-65")["focus_restored"] as? Bool, true)
    XCTAssertTrue(read("gone-0").isEmpty, "what was kept for reads that never came has been let go")
  }

  func testTwoFrontWatchesForOneAppAreBothAnsweredByOneHandBack() {
    watchBrowser("act-1")
    runner.watchFront(bundle: "com.example.browser", token: "act-2", agent: Agent(name: "second", colour: ""))
    mac.front = 300
    XCTAssertEqual(read("act-1")["focus_restored"] as? Bool, true)
    XCTAssertEqual(read("act-2")["focus_restored"] as? Bool, true)
    XCTAssertEqual(handBacks, 1)
    XCTAssertEqual(Set(late.first?["watches"] as? [String] ?? []), ["act-1", "act-2"])
  }
}
