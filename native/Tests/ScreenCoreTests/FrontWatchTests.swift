import CoreGraphics
import XCTest
@testable import ScreenCore

/// The front watch: for an act that reaches an app past the helper, as a page act over DevTools reaches a browser.
/// Its client arms it before the act and reads it before the act's reply.
extension RunnerTests {
  private var pilot: Agent { Agent(name: "pilot", colour: "") }

  /// A browser (pid 300) with the window an act goes to (9), behind the person's app (pid 100).
  private func browser() {
    mac.apps[300] = ("Browser", "com.example.browser")
    mac.windows[9] = WindowInfo(id: 9, pid: 300, bundle: "com.example.browser", app: "Browser", frame: CGRect(x: 0, y: 0, width: 800, height: 600))
  }
  /// The browser, and a watch armed for the process that owns the act's window.
  private func watchBrowser(_ token: String = "act-1") {
    holdWatches()
    browser()
    runner.watchFront(window: 9, token: token, agent: pilot)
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

  func testWhatThePersonMayHaveBroughtForwardIsLeftInFrontAndSaidWithTheReason() {
    watchBrowser()
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.2))   // a shortcut or a swipe of the person's
    mac.front = 300
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true, "a front that was taken and not given back is said")
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(reply["focus_note"] as? String, Left.switched.note)
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0)
    XCTAssertEqual(late.first?["user_input"] as? Bool, true)

    mac.front = 100; late = []
    runner.watchFront(window: 9, token: "act-2", agent: pilot)
    let click = t0.addingTimeInterval(0.3)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 300)   // the person clicked the browser
    mac.front = 300
    XCTAssertTrue(read("act-2").isEmpty, "theirs for certain: nothing was taken")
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
    browser()
    mac.hidden.insert("com.example.browser")
    runner.watchFront(window: 9, token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "an app hidden from agents is not watched")
    mac.hidden.remove("com.example.browser")
    try leases.set(Lease(id: "F", agent: pilot, window: nil, expires: t0.addingTimeInterval(60)))
    runner.watchFront(window: 9, token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "what comes forward under a foreground lease is on purpose")
    mac.front = 300
    XCTAssertTrue(read().isEmpty)
    XCTAssertEqual(mac.front, 300)
  }

  func testNoFrontWatchIsArmedWhileTheScreenIsLockedOrEverythingIsStopped() {
    holdWatches()
    browser()
    mac.locked = true
    runner.watchFront(window: 9, token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "nothing is watched behind a locked screen")
    mac.locked = false
    _ = leases.stop()
    runner.watchFront(window: 9, token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "nor while the person has everything stopped")
  }

  func testOutcomesNobodyCameBackToReadAreNotKeptForEver() {
    runner.frontWatchLimit = 0.3
    holdWatches()
    browser()
    // Sixty-four page acts whose clients went away before they read their watch.
    for i in 0..<64 { runner.watchFront(window: 9, token: "gone-\(i)", agent: pilot) }
    mac.front = 300
    held.removeFirst()()   // the first watch looks: one hand-back answers them all, and each outcome is kept for its read
    XCTAssertEqual(mac.front, 100)
    runner.watchFront(window: 9, token: "act-65", agent: pilot)
    mac.front = 300
    XCTAssertEqual(read("act-65")["focus_restored"] as? Bool, true)
    XCTAssertTrue(read("gone-0").isEmpty, "what was kept for reads that never came has been let go")
  }

  func testTwoFrontWatchesForOneAppAreBothAnsweredByOneHandBack() {
    watchBrowser("act-1")
    runner.watchFront(window: 9, token: "act-2", agent: Agent(name: "second", colour: ""))
    mac.front = 300
    XCTAssertEqual(read("act-1")["focus_restored"] as? Bool, true)
    XCTAssertEqual(read("act-2")["focus_restored"] as? Bool, true)
    XCTAssertEqual(handBacks, 1)
    XCTAssertEqual(Set(late.first?["watches"] as? [String] ?? []), ["act-1", "act-2"])
  }

  // MARK: whose doing it was (follows up the front watch)

  func testAnotherProcessWithTheBrowsersBundleIdIsNotTheActs() {
    watchBrowser()
    mac.apps[301] = ("Browser", "com.example.browser")   // the person's own browser beside the scratch one
    mac.front = 301
    XCTAssertTrue(read().isEmpty, "not the process that owns the act's window: nothing was taken")
    XCTAssertEqual(mac.front, 301)
    XCTAssertEqual(handBacks, 0)
    XCTAssertTrue(late.isEmpty)
    held.removeFirst()()   // nor at any later look
    XCTAssertEqual(mac.front, 301)
    XCTAssertEqual(handBacks, 0)
  }

  func testNoFrontWatchIsArmedForAWindowThatIsNotThere() {
    holdWatches()
    browser()
    runner.watchFront(window: 77, token: "act-1", agent: pilot)
    XCTAssertTrue(held.isEmpty, "no window, no process to watch for")
    mac.front = 300
    XCTAssertTrue(read().isEmpty)
    XCTAssertEqual(mac.front, 300)
  }

  /// The person opens something from where they are, a moment before the browser comes forward.
  private func leftForThePersonsInput(_ way: () -> Void) {
    watchBrowser()
    way()
    mac.front = 300
    let reply = read()
    XCTAssertEqual(mac.front, 300, "the browser stays where the person may have brought it")
    XCTAssertEqual(handBacks, 0)
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false, "never said as handed back")
    XCTAssertEqual(reply["focus_note"] as? String, Left.opened.note)
    XCTAssertEqual(late.first?["user_input"] as? Bool, true)
    XCTAssertEqual(late.first?["restored"] as? Bool, false)
  }
  func testAClickInTheAppThePersonIsInJustBeforeLeavesTheBrowserInFrontAndSaysWhy() {
    leftForThePersonsInput { clickOwnApp(at: 0.3) }   // as on a link, or on a button that opens a page
  }
  func testThatClickJustBeforeTheActBeganLeavesTheBrowserInFrontToo() {
    leftForThePersonsInput { clickOwnApp(at: -1.5) }
  }
  func testReturnOrEnterJustBeforeLeavesTheBrowserInFrontAndSaysWhy() {
    leftForThePersonsInput { leases.noteOpenInput(now: t0.addingTimeInterval(0.3)) }   // as in a launcher or a terminal
  }
  private func clickOwnApp(at offset: TimeInterval) {
    let at = t0.addingTimeInterval(offset)
    leases.noteSwitchInput(now: at, click: true)
    leases.placeSwitchInput(at: at, pid: 100)
  }

  func testBesideAnActOfTheHelpersOwnInTheSameAppThePersonsKeyJustBeforeDoesNotHoldTheHandBack() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))                               // an act of the helper's own in window 7: its watch
    runner.watchFront(window: 7, token: "act-1", agent: pilot)   // and a page act in the same app
    leases.noteOpenInput(now: t0.addingTimeInterval(0.3))
    mac.front = 200
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true, "what the helper's own act sent is what brings its app forward")
    XCTAssertNil(reply["focus_note"])
    XCTAssertEqual(mac.front, 100)
  }

  func testAnOlderClickOrKeyOfThePersonsDoesNotHoldTheHandBack() {
    watchBrowser()
    clickOwnApp(at: -2.5)                                       // longer ago than an act's own input is given
    leases.noteOpenInput(now: t0.addingTimeInterval(-2.5))
    mac.front = 300
    XCTAssertEqual(read()["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100)
  }

  func testTheActsOwnWordHandsBackOverThePersonsKeyJustBefore() {
    watchBrowser()
    leases.noteOpenInput(now: t0.addingTimeInterval(0.3))
    mac.front = 300   // and the act raised a dialog in the page, which is what brought the browser forward
    let reply = runner.readFront(token: "act-1", byAct: true)
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
    XCTAssertNil(reply["focus_note"])
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["restored"] as? Bool, true, "and the event says what the reply says")
    XCTAssertNil(late.first?["user_input"])
  }

  func testWhatAnEarlierLookLeftForThePersonsKeyIsHandedBackWhenTheActSaysItWasItsOwnDoing() {
    watchBrowser()
    leases.noteOpenInput(now: t0.addingTimeInterval(0.3))
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.front = 300 } }
    held.removeFirst()()   // a look while the act runs: left in front, since nothing says yet whose doing it was
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0)
    mac.onPause = nil
    let reply = runner.readFront(token: "act-1", byAct: true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(handBacks, 1)
  }

  /// A look leaves the browser in front for the person's Return just before. `later` seconds on, and after what
  /// the person did meanwhile, the act is read with its own word that it brought the browser forward.
  private func readOwed(after later: TimeInterval, meanwhile: (Date) -> Void = { _ in }) -> JSON {
    var clock = t0
    runner.now = { clock }
    watchBrowser()
    leases.noteOpenInput(now: t0.addingTimeInterval(-0.3))
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.front = 300 } }
    held.removeFirst()()
    mac.onPause = nil
    XCTAssertEqual(mac.front, 300, "left in front at the look")
    XCTAssertEqual(handBacks, 0)
    meanwhile(t0.addingTimeInterval(later / 2))
    clock = t0.addingTimeInterval(later)
    return runner.readFront(token: "act-1", byAct: true)
  }
  private func stillLeft(_ reply: JSON, _ why: String) {
    XCTAssertEqual(reply["took_focus"] as? Bool, true, why)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false, why)
    XCTAssertEqual(reply["focus_note"] as? String, Left.opened.note, why)
    XCTAssertEqual(mac.front, 300, why)
    XCTAssertEqual(handBacks, 0, why)
  }

  func testWhatALookLeftForThePersonsKeyGoesBackOnTheActsWordASecondLater() {
    let reply = readOwed(after: 1)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(handBacks, 1)
  }

  func testWhatALookLeftIsOwedNoLongerThanAnActsOwnInputIsGiven() {
    // A pointer model on a page or a long call holds one watch for minutes, and what a look left is kept until
    // the read. The person may have been working in the browser for all that time.
    stillLeft(readOwed(after: runner.lateFocusWatch + 0.5), "longer ago than an act's own input is given")
  }

  func testWhatALookLeftIsNotOwedAfterThePersonClickedInThatApp() {
    stillLeft(readOwed(after: 1) { [unowned self] at in
      leases.noteSwitchInput(now: at, click: true)
      leases.placeSwitchInput(at: at, pid: 300)
    }, "they are in the browser by their own click")
  }

  func testWhatALookLeftIsNotOwedAfterASwitchOfThePersonsOwn() {
    stillLeft(readOwed(after: 1) { [unowned self] at in leases.noteSwitchInput(now: at) }, "they may have switched to it themselves since")
  }

  func testWhatALookLeftIsNotHandedBackAtTheReadAfterAStop() {
    stillLeft(readOwed(after: 1) { [unowned self] _ in _ = leases.stop() }, "everything is stopped: nothing is brought forward")
  }

  func testWhatALookLeftIsNotHandedBackAtTheReadUnderALockedScreen() {
    stillLeft(readOwed(after: 1) { [unowned self] _ in mac.locked = true }, "the screen is locked: nothing is brought forward")
  }

  func testWhatALookLeftIsNotHandedBackOnceTheBrowserIsNoLongerInFront() {
    mac.apps[400] = ("Notes", "com.example.notes")
    let reply = readOwed(after: 1) { [unowned self] _ in mac.front = 400 }   // the person went on to another app
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(mac.front, 400, "no app is brought forward over the one they are in now")
    XCTAssertEqual(handBacks, 0)
  }

  func testWhatALookLeftForASwitchOfThePersonsDoesNotGoBackOnTheActsWord() {
    watchBrowser()
    leases.noteSwitchInput(now: t0.addingTimeInterval(-0.3))   // a shortcut of the person's just before
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.front = 300 } }
    held.removeFirst()()
    mac.onPause = nil
    XCTAssertEqual(mac.front, 300, "left in front at the look")
    let reply = runner.readFront(token: "act-1", byAct: true)
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false, "the act's word is no answer to a switch of the person's own")
    XCTAssertEqual(reply["focus_note"] as? String, Left.switched.note)
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0)
  }

  func testWhatALookLeftGoesBackToTheAppThatWasInFrontJustBeforeIt() {
    watchBrowser()
    mac.apps[400] = ("Notes", "com.example.notes")
    leases.noteOpenInput(now: t0.addingTimeInterval(0.3))
    var pauses = 0
    // Another app had come to the front by nothing the helper saw, then the browser over it with the person's
    // Return just before: left in front. The act says at its read that it brought the browser forward.
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.front = 400 }; if pauses == 5 { mac.front = 300 } }
    held.removeFirst()()
    mac.onPause = nil
    XCTAssertEqual(mac.front, 300)
    XCTAssertTrue(mac.log.filter { $0.hasPrefix("activate") }.isEmpty)
    let reply = runner.readFront(token: "act-1", byAct: true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 400, "to the app that was in front at the look just before, never to one the person had left")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }, ["activate 400"])
  }

  // MARK: the person's switch just before the watch was armed (follows up #130)

  func testASwitchOfThePersonsJustBeforeTheWatchWasArmedLeavesTheBrowserInFront() {
    leases.noteSwitchInput(now: t0.addingTimeInterval(-0.1))   // Command-Tab or a Dock click: the browser is on its way
    watchBrowser()                                             // and a page act begins before it arrives
    mac.front = 300
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false, "the person may have brought it forward themselves")
    XCTAssertEqual(reply["focus_note"] as? String, Left.switched.note)
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0)
  }

  func testAClickInTheBrowserJustBeforeTheWatchWasArmedIsThePersons() {
    let click = t0.addingTimeInterval(-0.2)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 300)
    watchBrowser()
    mac.front = 300
    XCTAssertTrue(read().isEmpty, "theirs for certain: nothing was taken")
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0)
    XCTAssertTrue(late.isEmpty)
  }

  func testAClickInTheBrowserIsNotThePersonsForCertainOnceTheyMayHaveLeftItAgain() {
    let click = t0.addingTimeInterval(-1.5)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 300)               // they clicked in the browser
    leases.noteSwitchInput(now: t0.addingTimeInterval(-1))     // and went on by a shortcut
    watchBrowser()
    mac.front = 300                                            // then the browser comes forward during an act
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true, "not theirs for certain any more, so it is said")
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(reply["focus_note"] as? String, Left.switched.note)
    XCTAssertEqual(handBacks, 0)
  }

  func testASwitchOfThePersonsLongerAgoThanAnActsInputIsGivenDoesNotHoldTheHandBack() {
    leases.noteSwitchInput(now: t0.addingTimeInterval(-2.5))
    watchBrowser()
    mac.front = 300
    XCTAssertEqual(read()["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(handBacks, 1)
  }

  func testAFrontThatMovedOnByNothingTheHelperSawGoesBackToTheAppThatWasInFrontJustBefore() {
    watchBrowser()
    mac.apps[400] = ("Notes", "com.example.notes")
    var pauses = 0
    // Another app comes to the front by nothing the helper reads as a switch: the person went there by a key it
    // does not count, or the app came forward by itself, as a password prompt does. Their keys go there now. Then
    // the browser comes forward over it.
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.front = 400 }; if pauses == 5 { mac.front = 300 } }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 400, "back to the app that was in front at the look just before")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }, ["activate 400"], "and to no other: never the app from the act's start")
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertNil(late.first?["note"])
    XCTAssertNil(late.first?["user_input"])
    mac.onPause = nil
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, true)
    XCTAssertNil(reply["focus_note"])
  }

  func testAnAppThatWasInFrontJustBeforeAndDoesNotComeBackIsSaidAsNotRestored() {
    watchBrowser()
    mac.apps[400] = ("Passing", "com.example.passing")
    var pauses = 0
    // The app that was in front at the look just before has gone by the time the browser is seen in front. It is
    // asked forward and does not come. The app from the act's start is not asked in its place.
    mac.onPause = { [unowned self] in
      pauses += 1
      if pauses == 2 { mac.front = 400 }
      if pauses == 5 { mac.front = 300; mac.activateWorks = false }
    }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }, ["activate 400"])
    XCTAssertEqual(late.first?["restored"] as? Bool, false)
    mac.onPause = nil
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
  }

  func testAnotherActsAppThatItsOwnWatchIsJudgingIsNotWhereAHandBackGoes() {
    watchBrowser()
    // A second agent's browser (pid 400), with an act of its own and a watch for it.
    mac.apps[400] = ("Second", "com.example.second")
    mac.windows[10] = WindowInfo(id: 10, pid: 400, bundle: "com.example.second", app: "Second", frame: CGRect(x: 0, y: 0, width: 800, height: 600))
    runner.watchFront(window: 10, token: "act-2", agent: Agent(name: "second", colour: ""))
    XCTAssertEqual(held.count, 2)
    var pauses = 0
    // The second act's app comes forward, and before its own watch has looked the first act's app comes forward
    // over it. An app that an act brought forward is not where the person is: the first watch does not follow it,
    // and hands back to the app the person is in.
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.front = 400 }; if pauses == 5 { mac.front = 300 } }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }, ["activate 100"], "never to an app that another act brought forward")
    mac.onPause = nil
    XCTAssertEqual(read()["focus_restored"] as? Bool, true)
  }

  func testAnAppThatComesForwardAfterItsActsTimeIsReportedAndLeftInFront() {
    var clock = t0
    runner.now = { clock }
    watchBrowser()
    clock = t0.addingTimeInterval(60)   // a watch nobody read, a minute on
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.front = 300 } }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0, "nothing ties it to the act any more")
    XCTAssertEqual(late.first?["restored"] as? Bool, false)
    XCTAssertEqual(late.first?["note"] as? String, Left.late.note)
    mac.onPause = nil
    let reply = read()
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(reply["focus_note"] as? String, Left.late.note)
  }

  func testAFrontWatchHandsBackForAsLongAsItsClientSaysTheActIsRunning() {
    var clock = t0
    runner.now = { clock }
    runner.frontWatchLimit = 1           // ten looks
    watchBrowser()
    clock = t0.addingTimeInterval(8)
    runner.renewFront(token: "act-1")    // the client: the act is still running
    clock = t0.addingTimeInterval(16)   // past the first ten seconds, within ten of the last word
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.front = 300 } }
    held.removeFirst()()                 // the browser comes forward at a look of the watch
    mac.onPause = nil
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(handBacks, 1)
    XCTAssertEqual(read()["focus_restored"] as? Bool, true)
    // The read is its client's word as well: an act that is read now was running until now, whatever was last
    // heard of it.
    runner.watchFront(window: 9, token: "act-2", agent: pilot)
    clock = t0.addingTimeInterval(40)
    mac.front = 300
    XCTAssertEqual(read("act-2")["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAFrontTakenWhileEverythingIsStoppedOrTheScreenIsLockedIsSaidAndNothingIsBroughtForward() {
    watchBrowser()
    mac.front = 300
    _ = leases.stop()
    let reply = read()
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(reply["focus_note"] as? String, Left.held.note)
    XCTAssertEqual(mac.front, 300)
    leases.arm()
    XCTAssertTrue(read().isEmpty, "said once, and the watch is over")

    mac.front = 100
    runner.watchFront(window: 9, token: "act-2", agent: pilot)
    mac.locked = true
    mac.front = 300
    XCTAssertEqual(read("act-2")["focus_note"] as? String, Left.held.note)
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0)

    // An app that stayed behind has nothing to say, stopped or not.
    mac.locked = false; mac.front = 100
    runner.watchFront(window: 9, token: "act-3", agent: pilot)
    _ = leases.stop()
    XCTAssertTrue(read("act-3").isEmpty)
  }

  func testAShortcutLongBeforeTheBrowserCameForwardDoesNotHoldTheHandBack() {
    var clock = t0
    runner.now = { clock }
    watchBrowser()
    leases.noteSwitchInput(now: t0.addingTimeInterval(1))   // a Command key in their own app, a second into a long act
    clock = t0.addingTimeInterval(8)
    runner.renewFront(token: "act-1")
    clock = t0.addingTimeInterval(12)
    mac.front = 300                                         // the page raises a dialog
    XCTAssertEqual(read()["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAFrontWatchEndsWithTheClientThatArmedIt() {
    holdWatches()
    browser()
    runner.watchFront(window: 9, token: "act-1", agent: pilot, client: "c1")
    runner.watchFront(window: 9, token: "act-2", agent: pilot, client: "c2")
    runner.endWatches(client: "c1")   // its connection closed in the middle of the act
    mac.front = 300
    held.removeFirst()()              // its loop finds nothing left to look at
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(handBacks, 0, "nothing is brought forward for a client that is gone")
    XCTAssertTrue(late.isEmpty)
    XCTAssertEqual(read("act-2")["focus_restored"] as? Bool, true, "another client's watch goes on")
    XCTAssertEqual(late.first?["watches"] as? [String], ["act-2"])
    XCTAssertTrue(read("act-1").isEmpty)
    held.removeFirst()()              // the second watch runs out its two seconds
    // A watch that has been read keeps its two seconds when its client goes, as the watch after an act of the
    // helper's own does: a command that closes its connection with its reply is still handed back what comes
    // forward right after it.
    late = []
    runner.watchFront(window: 9, token: "act-3", agent: pilot, client: "c3")
    XCTAssertTrue(read("act-3").isEmpty)
    runner.endWatches(client: "c3")
    mac.front = 300
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["watches"] as? [String], ["act-3"])
  }
}
