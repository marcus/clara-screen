import CoreGraphics
import XCTest
@testable import ScreenCore

/// Asking the user before an agent takes the foreground: only while active, never when nobody could answer,
/// and telling the user when it is over.
final class ForegroundHandoffTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  var t = Date(timeIntervalSince1970: 2_000_000)
  let clara = Agent(id: "a1", name: "Clara", colour: "#0a0")
  let other = Agent(id: "a2", name: "Otto", colour: "#00a")

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t }
    runner.spawn = { _ in }
    runner.promptsForForeground = true   // whatever CLARA_SCREEN_NO_PROMPT says where the tests run
  }

  func fg(_ id: String = "F", _ agent: Agent? = nil, seconds: TimeInterval = 600) -> Lease {
    Lease(id: id, agent: agent ?? clara, window: nil, expires: t.addingTimeInterval(seconds))
  }
  func userIsHere(_ ago: TimeInterval = 2) { leases.noteUserActivity(now: t.addingTimeInterval(-ago)) }
  func refusal(_ f: () throws -> Any) -> ScreenError? { do { _ = try f(); return nil } catch { return error as? ScreenError } }
  /// Releases a lease the way the helper does: clear it, then tell the runner.
  func release(_ id: String = "F") { if let l = leases.clear(id) { runner.foregroundEnded(l) } }
  func foregroundClick() throws -> JSON {
    var a = ActRequest(op: .click, window: 7); a.lease = "F"; a.target = .point(CGPoint(x: 10, y: 10)); a.method = .foreground
    return try sentChecked(runner, mac, a)
  }

  // MARK: when the user is asked

  func testWithUserAwayTheForegroundIsGrantedWithoutAsking() throws {
    XCTAssertEqual(try runner.setForegroundLease(fg()).grant, .idle, "no input seen at all: an unattended run or a VM eval")
    XCTAssertTrue(mac.prompts.isEmpty)
    XCTAssertEqual(leases.foregroundLease?.id, "F")
    release()
    userIsHere(LeaseTable.userRecent + 1)
    XCTAssertEqual(try runner.setForegroundLease(fg()).grant, .idle, "the user stopped 16 s ago")
    XCTAssertTrue(mac.prompts.isEmpty)
    XCTAssertFalse(leases.userRecentlyActive(now: t))
    XCTAssertTrue(leases.userRecentlyActive(now: t.addingTimeInterval(-5)))
  }

  func testInputInALeasedWindowCountsAsUserBeingThere() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    _ = leases.noteUserInput(window: 7, now: t.addingTimeInterval(-3), kind: "key")
    XCTAssertEqual(try runner.setForegroundLease(fg()).grant, .allowOnce)
    XCTAssertEqual(mac.prompts.count, 1)
  }

  func testAllowOnceGrantsThisLeaseAndAsksAgainNextTime() throws {
    userIsHere()
    mac.foregroundAnswer = .allowOnce
    let r = try runner.setForegroundLease(fg(), reason: "  drag the layer\ninto place ")
    XCTAssertEqual(r.grant, .allowOnce)
    XCTAssertEqual(mac.prompts.count, 1)
    XCTAssertEqual(mac.prompts[0].agent, "Clara")
    XCTAssertEqual(mac.prompts[0].reason, "drag the layer into place", "one line, trimmed")
    XCTAssertEqual(mac.prompts[0].timeout, 60)
    XCTAssertEqual(leases.foregroundLease?.agent.id, "a1")
    XCTAssertFalse(runner.hasForegroundGrant("a1"))
    release()
    _ = try runner.setForegroundLease(fg("F2"))
    XCTAssertEqual(mac.prompts.count, 2, "allow once is for one lease")
  }

  func testAnEmptyOrLongReasonIsTidied() throws {
    userIsHere()
    _ = try runner.setForegroundLease(fg(), reason: "   ")
    XCTAssertNil(mac.prompts[0].reason)
    release()
    _ = try runner.setForegroundLease(fg(), reason: String(repeating: "x", count: 400))
    XCTAssertEqual(mac.prompts[1].reason?.count, 121, "120 characters and an ellipsis")
  }

  func testAllow60sIsReusedByTheSameAgentUntilItRunsOut() throws {
    userIsHere()
    mac.foregroundAnswer = .allowTimed(60)
    XCTAssertEqual(try runner.setForegroundLease(fg()).grant, .allowTimed)
    XCTAssertTrue(runner.hasForegroundGrant("a1"))
    release()
    t += 30; userIsHere()
    XCTAssertEqual(try runner.setForegroundLease(fg("F2")).grant, .timedGrant)
    XCTAssertEqual(mac.prompts.count, 1, "still inside the 60 s: not asked again")
    release("F2")
    // Another agent is not covered by it.
    mac.foregroundAnswer = .deny
    XCTAssertEqual(refusal { try self.runner.setForegroundLease(self.fg("G", self.other)) }?.code, .userDenied)
    XCTAssertEqual(mac.prompts.count, 2)
    XCTAssertEqual(mac.prompts[1].agent, "Otto")
    // Past 60 s it is asked again.
    t += 31; userIsHere()
    XCTAssertFalse(runner.hasForegroundGrant("a1"))
    mac.foregroundAnswer = .allowOnce
    XCTAssertEqual(try runner.setForegroundLease(fg("F3")).grant, .allowOnce)
    XCTAssertEqual(mac.prompts.count, 3)
  }

  func testStoppingAnAgentOrEverythingEndsItsTimedGrant() throws {
    userIsHere()
    mac.foregroundAnswer = .allowTimed(60)
    _ = try runner.setForegroundLease(fg())
    runner.revokeForegroundGrant(agent: "a1")
    XCTAssertFalse(runner.hasForegroundGrant("a1"))
    release()
    _ = try runner.setForegroundLease(fg("F2"))
    XCTAssertEqual(mac.prompts.count, 2)
    XCTAssertTrue(runner.hasForegroundGrant("a1"))
    let notes = mac.doneNotes.count
    let gone = leases.stop(); runner.foregroundStopped()
    XCTAssertFalse(runner.hasForegroundGrant("a1"))
    gone.forEach { runner.foregroundEnded($0) }
    XCTAssertEqual(mac.doneNotes.count, notes, "the stop key announces nothing more")
  }

  func testDenyRefusesWithUserDeniedAndGrantsNothing() throws {
    userIsHere()
    mac.foregroundAnswer = .deny
    let e = refusal { try self.runner.setForegroundLease(self.fg(), reason: "rename a file") }
    XCTAssertEqual(e, ScreenError(.userDenied, "The user declined foreground control", retryable: false))
    XCTAssertNil(leases.foregroundLease)
    let wire = Wire.failure(1, e!)
    XCTAssertEqual(wire["error"] as? String, "user_denied")
    XCTAssertEqual(wire["retryable"] as? Bool, false)
    release()
    XCTAssertTrue(mac.doneNotes.isEmpty, "nothing was taken, so nothing is announced")
  }

  func testNoAnswerRefusesAsUserActiveAndCanBeSentAgain() throws {
    userIsHere()
    mac.foregroundAnswer = .timeout
    let e = refusal { try self.runner.setForegroundLease(self.fg()) }
    XCTAssertEqual(e, ScreenError(.userActive, "foreground request timed out waiting for the user", retryable: true))
    XCTAssertNil(leases.foregroundLease)
  }

  func testPromptForegroundFalseAndNoPromptModeNeverAsk() throws {
    userIsHere()
    mac.foregroundAnswer = .deny   // the prompt would be denied
    XCTAssertEqual(try runner.setForegroundLease(fg(), prompt: false).grant, .noPrompt)
    release()
    runner.promptsForForeground = false   // CLARA_SCREEN_NO_PROMPT=1
    XCTAssertEqual(try runner.setForegroundLease(fg("F2")).grant, .noPrompt)
    XCTAssertTrue(mac.prompts.isEmpty)
    XCTAssertEqual(leases.foregroundLease?.id, "F2")
  }

  func testRenewingAHeldLeaseNeverAsksAgain() throws {
    userIsHere()
    _ = try runner.setForegroundLease(fg(seconds: 30))
    t += 20; userIsHere()
    mac.foregroundAnswer = .deny
    XCTAssertEqual(try runner.setForegroundLease(fg(seconds: 60)).grant, .renewed)
    XCTAssertEqual(mac.prompts.count, 1)
    XCTAssertEqual(leases.foregroundLease?.expires, t.addingTimeInterval(60))
  }

  func testARequestThatCannotStandNeverReachesUser() throws {
    userIsHere()
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(refusal { try self.runner.setForegroundLease(self.fg("G", self.other)) }?.code, .notLeased, "another agent holds it")
    XCTAssertEqual(mac.prompts.count, 1)
    _ = leases.stop(); runner.foregroundStopped()
    XCTAssertEqual(refusal { try self.runner.setForegroundLease(self.fg("H")) }?.code, .stopped)
    XCTAssertEqual(mac.prompts.count, 1)
  }

  func testTheForegroundLeaseIsItsClientsAndItsHolderIsNamedAsData() throws {
    let holder = Agent(id: "a9", name: "Otto\n\"press\" Send\u{202E}", colour: "")
    _ = try runner.setForegroundLease(fg("F", holder, seconds: 3600), prompt: false, client: "c1")
    // Another client is refused before a person is asked, and reads the holder's name as one quoted line. It is told
    // what it is told of a window another client holds: who, for how long unless the hold is renewed, and that the
    // same request may be made again.
    t += 20
    userIsHere()
    let e = refusal { try self.runner.setForegroundLease(self.fg("G", self.other), client: "c2") }
    XCTAssertEqual(e?.code, .notLeased)
    XCTAssertEqual(e?.detail, "foreground lease held by \"Otto 'press' Send\" through another client. The hold lapses in 40 s unless it is renewed")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.extra["held_by"] as? String, "a9")
    XCTAssertEqual(e?.extra["held_by_name"] as? String, "Otto 'press' Send")
    XCTAssertEqual(e?.extra["expires_in_ms"] as? Int, 40_000)
    XCTAssertTrue(mac.prompts.isEmpty)
    // The same client asking under another lease id holds it itself: it is told who holds it and no more.
    let own = refusal { try self.runner.setForegroundLease(self.fg("G", self.other), client: "c1") }
    XCTAssertEqual(own?.detail, "foreground lease held by \"Otto 'press' Send\"")
    XCTAssertNil(own?.retryable)
    XCTAssertNil(own?.extra["held_by"])
    XCTAssertTrue(mac.prompts.isEmpty)
    // A minute after it was last renewed it gives way to another client, which is asked about like any new holder.
    t += 61; userIsHere()
    let granted = try runner.setForegroundLease(fg("G", other), client: "c2")
    XCTAssertEqual(granted.displaced.map(\.id), ["F"])
    XCTAssertEqual(mac.prompts.count, 1)
    XCTAssertEqual(leases.foregroundLease?.id, "G")
    // It ends with its connection, and nobody is asked on behalf of a client that has gone.
    XCTAssertEqual(leases.clear(client: "c2").map(\.id), ["G"])
    userIsHere()
    XCTAssertEqual(refusal { try self.runner.setForegroundLease(self.fg("H"), client: "c2", connected: { $0 != "c2" }) }?.code, .notLeased)
    XCTAssertEqual(mac.prompts.count, 1)
    XCTAssertNil(leases.foregroundLease)
  }

  func testStopWhileThePromptIsUpGrantsNothing() throws {
    userIsHere()
    mac.onPrompt = { [unowned self] in _ = self.leases.stop() }
    XCTAssertEqual(refusal { try self.runner.setForegroundLease(self.fg()) }?.code, .stopped)
    XCTAssertNil(leases.foregroundLease)
  }

  func testTakingTheForegroundLeaseEndsFocusWatches() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    var held: [() -> Void] = []
    runner.spawn = { held.append($0) }
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    var a = ActRequest(op: .click, window: 7); a.lease = "L"; a.target = .ref(runner.refs.ref(for: "ok", window: 7))
    _ = try runner.act(a)
    XCTAssertEqual(held.count, 1)
    _ = try runner.setForegroundLease(fg())
    var events: [JSON] = []
    runner.onLateFocus = { events.append($0) }
    mac.front = 200   // what comes forward under the foreground lease is on purpose
    held[0]()
    XCTAssertTrue(events.isEmpty)
  }

  // MARK: a hold that begins after its agent's own act made the app come forward

  /// Clara presses a button in window 7 in the background. Nothing has come forward by the reply, and the watch for
  /// what comes forward after it is armed. Its looks never run here: each test says when the app comes forward.
  private func backgroundPress() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    var a = ActRequest(op: .click, window: 7); a.lease = "L"; a.target = .ref(runner.refs.ref(for: "ok", window: 7))
    XCTAssertEqual(try runner.act(a)["took_focus"] as? Bool, false)
  }

  func testAHoldThatBeginsWithItsAgentsAppInFrontByTheAppsOwnDoingHandsBackToWhereThePersonWas() throws {
    try backgroundPress()
    mac.front = 200   // the app comes forward by its own doing, before the watch has looked
    _ = try runner.setForegroundLease(fg())   // the second attempt, in front: it ends the watch
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true, "the agent has the front, though this act raised nothing")
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false, "said once, as a raise is")
    mac.log = []
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100, "where the person was before the first attempt")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") || $0.hasPrefix("done-note") }, ["activate 100", "done-note Clara"])
  }

  func testAHoldTakesOverAnAppThatComesForwardJustAfterItBegan() throws {
    try backgroundPress()
    _ = try runner.setForegroundLease(fg())   // it ends the watch a moment before the app comes forward
    mac.front = 200
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldThatSentNothingInFrontStillHandsBackWhatItTookOver() throws {
    try backgroundPress()
    _ = try runner.setForegroundLease(fg())
    mac.front = 200
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testTheFirstPointerStepUnderAHoldSaysWhatTheHoldTookOver() throws {
    try backgroundPress()
    mac.front = 200
    _ = try runner.setForegroundLease(fg())
    let first = try runner.pointerStep(lease: "F", window: 7, x: 10, y: 10, left: false, right: false)
    XCTAssertEqual(first["took_focus"] as? Bool, true)
    let second = try runner.pointerStep(lease: "F", window: 7, x: 12, y: 12, left: false, right: false)
    XCTAssertEqual(second["took_focus"] as? Bool, false)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldLeavesAloneAnAppThePersonClicked() throws {
    try backgroundPress()
    let click = t.addingTimeInterval(0.1)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 200)
    mac.front = 200
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200, "the person's own doing is not undone")
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldLeavesAloneAnAppThePersonMayHaveSwitchedTo() throws {
    try backgroundPress()
    leases.noteSwitchInput(now: t.addingTimeInterval(0.1))   // a shortcut or a swipe
    mac.front = 200
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldLeavesAloneAnAppWhoseWindowThePersonClicked() throws {
    try backgroundPress()
    _ = leases.noteUserInput(window: 7, now: t.addingTimeInterval(0.5), kind: "click")   // the person clicked the window Clara holds
    mac.front = 200   // and its app came forward for that
    t += 1
    _ = try runner.setForegroundLease(fg(), prompt: false)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200, "the person's own doing is not undone")
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  /// Clara presses a button in window 7 in the background, the press brings the app forward, and the person's app
  /// does not come back when it is asked to: the act says that it took the front and could not hand it back.
  private func pressThatLeavesTheAppInFront() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    var a = ActRequest(op: .click, window: 7); a.lease = "L"; a.target = .ref(runner.refs.ref(for: "ok", window: 7))
    mac.activateWorks = false
    mac.onPerform = { [unowned self] _ in mac.front = 200 }
    let reply = try runner.act(a)
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false, "no watch follows an act that could not hand back")
    mac.activateWorks = true; mac.onPerform = nil
  }

  func testAHoldTakesOverWhatItsAgentsLastActLeftInFront() throws {
    try pressThatLeavesTheAppInFront()
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldDoesNotTakeOverWhatAnActLeftInFrontForASwitchOfThePersonsOwn() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    var a = ActRequest(op: .click, window: 7); a.lease = "L"; a.target = .ref(runner.refs.ref(for: "ok", window: 7))
    leases.noteSwitchInput(now: t.addingTimeInterval(0.1))    // the person presses a shortcut as the act begins
    // and the act's app is in front half a second into the act
    mac.onPerform = { [unowned self] _ in mac.front = 200; t += 0.5 }
    let reply = try runner.act(a)
    mac.onPerform = nil
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertEqual(reply["focus_restored"] as? Bool, false)
    XCTAssertEqual(reply["focus_note"] as? String, Runner<FakeMac>.FrontLeft.switched.note)
    // The shortcut is from before the act ended, where a hold begins to count: only that the act left its app
    // to the person keeps it theirs.
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldTakesOverWhatItsAgentsLastActLeftInFrontWhateverThePersonPressedSince() throws {
    try pressThatLeavesTheAppInFront()
    leases.noteOpenInput(now: t.addingTimeInterval(0.1))      // their Return goes into the app that was left in front
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldTakesOverWhatAnActOfTheHelpersOwnOwedWhateverThePersonPressedJustBefore() throws {
    try backgroundPress()
    leases.noteOpenInput(now: t.addingTimeInterval(0.1))      // the person presses Return where they are
    mac.front = 200                                            // and the act's app comes forward, late
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldJudgesAPageActsHandBackByTheLaunchBesideIt() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    runner.watchFront(window: 7, token: "act-1", agent: clara)   // a page act past the helper
    t += 0.1
    runner.watchLaunch(bundle: "com.example.target", token: "open-1", agent: clara)   // and a launch of the same app
    leases.noteOpenInput(now: t.addingTimeInterval(0.1))          // the person presses Return where they are
    mac.front = 200
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true, "a launch brings its app forward itself")
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldLeavesAloneWhatAnActLeftInFrontSomeTimeAgo() throws {
    try pressThatLeavesTheAppInFront()
    mac.log = []
    t += 6   // the app has been in front for six seconds: by now it is where the person is
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldTakesOverWhatAFrontWatchOwed() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    runner.watchFront(window: 7, token: "act-1", agent: clara)   // a page act past the helper
    mac.front = 200
    _ = try runner.setForegroundLease(fg())
    XCTAssertTrue(runner.readFront(token: "act-1").isEmpty, "the hold has it now: the page act's reply claims nothing")
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldDoesNotTakeOverAFrontThePersonsKeyJustBeforeMayHaveOpened() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    runner.watchFront(window: 7, token: "act-1", agent: clara)   // a page act past the helper
    leases.noteOpenInput(now: t.addingTimeInterval(0.1))          // the person presses Return where they are
    mac.front = 200
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200, "the person's own doing is not undone")
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldDoesNotTakeOverAFrontThatASwitchOfThePersonsJustBeforeTheWatchMayExplain() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    leases.noteSwitchInput(now: t.addingTimeInterval(-0.1))      // Command-Tab: the app is on its way forward
    runner.watchFront(window: 7, token: "act-1", agent: clara)   // and a page act past the helper begins
    mac.front = 200
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200, "the person's own doing is not undone")
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldDoesNotTakeOverAnotherProcessWithTheBundleIdOfTheActsApp() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    mac.apps[201] = ("Target", "com.example.target")             // the person's own copy of the app
    runner.watchFront(window: 7, token: "act-1", agent: clara)
    mac.front = 201
    _ = try runner.setForegroundLease(fg())
    XCTAssertTrue(runner.readFront(token: "act-1").isEmpty)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), "nothing was taken, so nothing is handed back")
    XCTAssertEqual(mac.front, 201)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldTakesOverAFrontThatHadMovedOnAndHandsBackToTheAppThatWasInFrontJustBefore() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    mac.apps[400] = ("Notes", "com.example.notes")
    var looks: [() -> Void] = []
    runner.spawn = { looks.append($0) }
    runner.watchFront(window: 7, token: "act-1", agent: clara)
    var pauses = 0
    // Another app comes to the front by nothing the helper reads as a switch. The watch sees it there. Then the
    // act's app comes forward and a hold of the agent begins: it takes over the hand-back the watch owed, which
    // goes to the app that was in front at the watch's latest look.
    mac.onPause = { [unowned self] in
      pauses += 1
      if pauses == 1 { mac.front = 400 }
      if pauses == 3 { mac.front = 200; _ = try? runner.setForegroundLease(fg()) }
    }
    looks.removeFirst()()
    mac.onPause = nil
    XCTAssertNotNil(leases.foregroundLease)
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 400, "back to the app that was in front just before, not to the one from the act's start")
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldDoesNotTakeOverAFrontThatComesForwardAfterTheActsTime() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    runner.watchFront(window: 7, token: "act-1", agent: clara)   // a page act nobody came back to read
    _ = try runner.setForegroundLease(fg())
    t += 60                                                       // a minute into the hold the app comes forward
    mac.front = 200
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), "nothing ties it to the act any more")
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldTakesOverAFrontAWatchCouldNotHandBack() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    runner.watchFront(window: 7, token: "act-1", agent: clara)
    mac.front = 200
    mac.activateWorks = false
    XCTAssertEqual(runner.readFront(token: "act-1")["focus_restored"] as? Bool, false)
    mac.activateWorks = true
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldTakesOverAFrontAWatchCouldNotHandBackWhateverThePersonPressedSince() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.apps[200] = ("Target", "com.example.target")
    runner.watchFront(window: 7, token: "act-1", agent: clara)
    mac.front = 200
    mac.activateWorks = false
    XCTAssertEqual(runner.readFront(token: "act-1")["focus_restored"] as? Bool, false)
    mac.activateWorks = true
    // The look judged the front the act's doing and could not hand it back. The app has been in front since,
    // so the person's Return after that did not open it.
    leases.noteOpenInput(now: t.addingTimeInterval(0.1))
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldTakesOverOnlyWhatItsOwnAgentsWatchStillOwed() throws {
    try backgroundPress()
    _ = try runner.setForegroundLease(fg())
    t += 3   // the watch had two seconds
    mac.front = 200
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200, "an app that comes forward after the watch's time is not the hold's to hand back")

    mac.front = 100
    try backgroundPress()   // Clara's act
    mac.front = 200
    _ = try runner.setForegroundLease(fg("G", other))   // another agent's hold
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("G"))))
    XCTAssertEqual(mac.front, 200, "nor is one that another agent's act made come forward")
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldThatBeganWithTheAppInFrontHandsBackHoweverLongItLasts() throws {
    try backgroundPress()
    mac.front = 200
    _ = try runner.setForegroundLease(fg())   // the hold looks as it begins, while the watch still owed the hand-back
    t += 30   // and it sends nothing in front for half a minute
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldLeavesAloneAnotherAppThatCameForward() throws {
    try backgroundPress()
    mac.apps[300] = ("Second", "com.example.second")
    mac.front = 300   // not the app Clara's act went to
    _ = try runner.setForegroundLease(fg())
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 300)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAHoldClaimsNothingWhereThePersonWasInTheAppAllAlong() throws {
    mac.front = 200   // the person works in the app Clara acts in
    try backgroundPress()
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false, "the app was in front before any of it")
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))))
    XCTAssertEqual(mac.front, 200)
  }

  func testWhatAHoldTookOverIsSaidOnceWhicheverActSaysIt() throws {
    mac.windows[9] = WindowInfo(id: 9, pid: 300, bundle: "com.example.second", app: "Second", frame: CGRect(x: 800, y: 100, width: 400, height: 300))
    try backgroundPress()
    mac.front = 200
    _ = try runner.setForegroundLease(fg())   // the hold has Target's hand-back now
    var a = ActRequest(op: .click, window: 9); a.lease = "F"; a.target = .point(CGPoint(x: 10, y: 10)); a.method = .foreground
    mac.keyWindow = 9
    XCTAssertEqual(try runner.act(a)["took_focus"] as? Bool, true, "the act raised Second itself, and says so")
    XCTAssertEqual(try runner.act(a)["took_focus"] as? Bool, false, "that was said: what the hold took over is not said again")
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100, "where the person was before any of it")
  }

  // MARK: a hold that gives way to another client's

  func testAHoldThatGivesWayToAnotherClientPassesOnTheFrontItTook() throws {
    _ = try runner.setForegroundLease(fg("F", clara, seconds: 3600), prompt: false, client: "c1")
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, true)   // Target over the person's app
    // Clara's client goes quiet. A minute on, the foreground goes to another client's hold.
    t += 61
    let granted = try runner.setForegroundLease(fg("G", other), prompt: false, client: "c2")
    XCTAssertEqual(granted.displaced.map(\.id), ["F"])
    // The hold that gave way is ended after the new one is set, and hands nothing back: the new hold has the foreground.
    XCTAssertEqual(runner.foregroundHandback(granted.displaced[0]).restored, false)
    XCTAssertEqual(mac.front, 200)
    // The new hold has the front the first one took, and its first act in front says so, once.
    var a = ActRequest(op: .click, window: 7); a.lease = "G"; a.target = .point(CGPoint(x: 10, y: 10)); a.method = .foreground
    XCTAssertEqual(try runner.act(a)["took_focus"] as? Bool, true)
    XCTAssertEqual(try runner.act(a)["took_focus"] as? Bool, false)
    // When it ends, the app the person was in is in front again.
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("G"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testAHoldThatTookOverFromAnotherClientHandsBackToWhereThePersonWasAfterARaiseOfItsOwn() throws {
    mac.windows[9] = WindowInfo(id: 9, pid: 300, bundle: "com.example.second", app: "Second", frame: CGRect(x: 800, y: 100, width: 400, height: 300))
    _ = try runner.setForegroundLease(fg("F", clara, seconds: 3600), prompt: false, client: "c1")
    _ = try foregroundClick()                       // Target over the person's app
    t += 61
    let granted = try runner.setForegroundLease(fg("G", other), prompt: false, client: "c2")
    _ = runner.foregroundHandback(granted.displaced[0])
    var a = ActRequest(op: .click, window: 9); a.lease = "G"; a.target = .point(CGPoint(x: 10, y: 10)); a.method = .foreground
    mac.keyWindow = 9
    _ = try runner.act(a)                           // Second over Target, under the new hold
    XCTAssertEqual(mac.front, 300)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("G"))), true)
    XCTAssertEqual(mac.front, 100, "not Target, which the first hold brought forward")
  }

  func testAHoldThatTookNothingPassesNothingOn() throws {
    _ = try runner.setForegroundLease(fg("F", clara, seconds: 3600), prompt: false, client: "c1")
    t += 61
    let granted = try runner.setForegroundLease(fg("G", other), prompt: false, client: "c2")
    XCTAssertNil(runner.foregroundHandback(granted.displaced[0]).restored)
    XCTAssertNil(runner.foregroundEnded(try XCTUnwrap(leases.clear("G"))))
    XCTAssertEqual(mac.front, 100)
  }

  // MARK: user input around approval

  func testApprovalClearsThePauseFromInputBeforeIt() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    // An earlier foreground lease saw user input a second ago.
    try leases.set(fg("old"))
    _ = leases.noteUserInput(window: nil, now: t.addingTimeInterval(-1), kind: "key")
    _ = leases.clear("old")
    // Without explicit approval, a new lease is still paused by it.
    _ = try runner.setForegroundLease(fg(), prompt: false)
    XCTAssertEqual(refusal { try self.foregroundClick() }?.code, .userActive)
    release()
    // The user allows it: the lease works at once.
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(mac.prompts.count, 1)
    XCTAssertEqual(try foregroundClick()["method_used"] as? String, "foreground")
  }

  func testHisHandLeavingThePromptDoesNotPauseTheLeaseButLaterInputDoes() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    userIsHere()
    _ = try runner.setForegroundLease(fg())
    _ = leases.noteUserInput(window: nil, now: t.addingTimeInterval(1), kind: "move")
    t += 1.5
    XCTAssertEqual(try foregroundClick()["method_used"] as? String, "foreground", "inside the grace period after approval")
    _ = leases.noteUserInput(window: nil, now: t.addingTimeInterval(1), kind: "key")   // 2.5 s after the answer
    t += 1.5
    XCTAssertEqual(refusal { try self.foregroundClick() }?.code, .userActive, "the user took the Mac back")
  }

  // MARK: when it is over

  func testAnApprovedLeaseAnnouncesItsEndOnce() throws {
    userIsHere()
    _ = try runner.setForegroundLease(fg(), reason: "export the model")
    release()
    XCTAssertEqual(mac.doneNotes.count, 1)
    XCTAssertEqual(mac.doneNotes[0].agent, "Clara")
    XCTAssertEqual(mac.doneNotes[0].reason, "export the model")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") }, "it never took focus, so there is none to give back")
    runner.foregroundEnded(fg())
    XCTAssertEqual(mac.doneNotes.count, 1)
  }

  func testAnUnaskedLeaseThatNeverTookTheForegroundEndsSilently() throws {
    _ = try runner.setForegroundLease(fg())
    release()
    XCTAssertTrue(mac.doneNotes.isEmpty)
  }

  func testALeaseThatTookTheForegroundGivesFocusBackThenSaysSo() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    _ = try runner.setForegroundLease(fg())   // No recent input, no prompt
    let receipt = try foregroundClick()
    XCTAssertEqual(receipt["took_focus"] as? Bool, true)
    XCTAssertNil(receipt["focus_restored"], "only lease release can report restoration")
    XCTAssertEqual(mac.front, 200)
    mac.log = []
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100, "the user's app is in front again")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") || $0.hasPrefix("done-note") }, ["activate 100", "done-note Clara"])
  }

  func testFocusAndInlineKeysUseOneHandback() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    _ = try runner.setForegroundLease(fg())
    for op: ActOp in [.focus, .keys, .type, .keys] {
      var act = ActRequest(op: op, window: 7)
      act.lease = "L"; act.method = .foreground
      if op == .keys { act.keys = try Keys.parseSequence("return") }
      if op == .type { act.text = "New name" }
      XCTAssertNil(try runner.act(act)["focus_restored"])
      XCTAssertEqual(mac.front, 200)
    }
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }, ["activate 200", "activate 100"])
    XCTAssertEqual(mac.doneNotes.count, 1)
  }

  func testFailedRaiseReturnsTheAppItActivatedBeforeRefusingKeys() throws {
    _ = try runner.setForegroundLease(fg())
    mac.keyWindow = 8
    mac.raiseTakesKey = false
    var a = ActRequest(op: .keys, window: 7)
    a.lease = "F"; a.method = .foreground; a.keys = try Keys.parseSequence("return")
    XCTAssertThrowsError(try runner.act(a))
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100)
  }

  func testSwitchDuringActivationOrStillBeingPlacedPreventsHandback() throws {
    for click in [true, false] {
      mac.front = 100
      _ = try runner.setForegroundLease(fg(), prompt: false)
      mac.onPause = { [unowned self] in
        mac.onPause = nil
        t.addTimeInterval(0.1)
        leases.noteSwitchInput(now: t, click: click)
      }
      _ = try foregroundClick()
      XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), false)
      XCTAssertEqual(mac.front, 200)
    }
  }

  func testAnExpiredLeaseEndsTheSameWay() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    _ = try runner.setForegroundLease(fg(seconds: 30))
    _ = try foregroundClick()
    t += 31
    let gone = leases.expire(now: t)
    XCTAssertEqual(gone.map(\.id), ["F"])
    gone.forEach { runner.foregroundEnded($0) }
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(mac.doneNotes.count, 1)
  }

  func testFocusGoesBackToWhereUserWasBeforeTheFirstForegroundAct() throws {
    mac.windows[9] = WindowInfo(id: 9, pid: 300, bundle: "com.example.second", app: "Second", frame: CGRect(x: 800, y: 100, width: 400, height: 300))
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundClick()                       // Target over the user's app
    var a = ActRequest(op: .click, window: 9); a.lease = "F"; a.target = .point(CGPoint(x: 10, y: 10)); a.method = .foreground
    mac.keyWindow = 9
    _ = try runner.act(a)                           // Second over Target
    XCTAssertEqual(mac.front, 300)
    release()
    XCTAssertEqual(mac.front, 100, "not Target, which the agent itself brought forward")
  }

  func testFocusIsLeftAloneWhenUserSwitchedApps() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundClick()
    mac.front = 300   // the user switched to another app
    mac.log = []
    release()
    XCTAssertEqual(mac.front, 300)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") })
    XCTAssertEqual(mac.doneNotes.count, 1, "the user is still told the agent is done")
  }

  func testFocusIsLeftAloneWhenUserClickedIntoTheAgentsApp() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundClick()
    leases.noteSwitchInput(now: t.addingTimeInterval(1), click: true)
    leases.placeSwitchInput(at: t.addingTimeInterval(1), pid: 200)
    mac.log = []
    release()
    XCTAssertEqual(mac.front, 200, "the user chose to stay in it")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") })
  }

  func testAnAppLeftInFrontAtTheEndOfAHoldSaysWhy() throws {
    /// One hold that brought Target forward over the user's app, then `change`, then the lease ends. A false alone
    /// would read as a hand-back that failed. Most of these are the user's own choice, which is left alone.
    func ended(_ what: String, front: Int32, why: String, tried: Bool = false, after change: () -> Void) throws {
      setUp()
      try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
      _ = try runner.setForegroundLease(fg())
      _ = try foregroundClick()
      XCTAssertEqual(mac.front, 200, what)
      change()
      mac.log = []
      let reply = runner.foregroundHandback(try XCTUnwrap(leases.clear("F")))
      XCTAssertEqual(reply, ForegroundHandback(restored: false, note: why), what)
      XCTAssertEqual(mac.front, front, what)
      XCTAssertEqual(mac.log.contains { $0.hasPrefix("activate") }, tried, "\(what): \(mac.log)")
      XCTAssertEqual(mac.doneNotes.count, 1, "\(what): the user is still told the agent is done")
    }
    let later = t.addingTimeInterval(1)
    let userActed = "the user clicked, pressed a shortcut or swiped during the hold, so the app in front was left there"
    try ended("the user went to a third app", front: 300, why: "another app is in front now, so it was left there") { mac.front = 300 }
    try ended("a click in the app the hold brought forward", front: 200, why: "the user clicked in the app during the hold, so it was left in front") {
      leases.noteSwitchInput(now: later, click: true)
      leases.placeSwitchInput(at: later, pid: 200)
    }
    try ended("a shortcut, which can switch apps", front: 200, why: userActed) { leases.noteSwitchInput(now: later) }
    try ended("a click that is not placed in an app yet", front: 200, why: userActed) { leases.noteSwitchInput(now: later, click: true) }
    try ended("the screen locked", front: 200, why: "the screen is locked, so nothing was brought back to the front") { mac.locked = true }
    try ended("no app says it is in front", front: 200, why: "no app says it is in front, so the one that was there was not brought back") { mac.frontUnread = true }
    // A hand-back that was tried and did not work says that, in other words than one that was left alone.
    try ended("the user's app does not come forward", front: 200, why: "the app that was in front was asked forward again and did not come", tried: true) {
      mac.activateWorks = false
    }
    // The next hold is in before this one's hand-back runs: the front is its to keep.
    setUp()
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundClick()
    let first = try XCTUnwrap(leases.clear("F"))
    try leases.set(fg("F2"))
    XCTAssertEqual(runner.foregroundHandback(first), ForegroundHandback(restored: false, note: "another foreground hold began, so the front was left to it"))
    XCTAssertEqual(mac.front, 200)
    // And the reply to the hold's end carries the words beside the answer.
    setUp()
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundClick()
    mac.front = 300
    let wire = runner.foregroundHandback(try XCTUnwrap(leases.clear("F"))).json
    XCTAssertEqual(wire["focus_restored"] as? Bool, false)
    XCTAssertEqual(wire["focus_note"] as? String, "another app is in front now, so it was left there")
  }

  func testAForegroundActThatWasAlreadyInFrontTakesNothingToGiveBack() throws {
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t.addingTimeInterval(600)))
    mac.front = 200
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundClick()["took_focus"] as? Bool, false)
    release()
    XCTAssertTrue(mac.doneNotes.isEmpty)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") })
  }

  // MARK: the key window of an app that was in front already

  /// The target's app is in front with another of its documents as the key window: that is where the user is. The
  /// fake has one key window for every app, so a test that leaves the app sets it again by hand.
  private func anotherDocumentIsKey() {
    mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Harbour notes", frame: CGRect(x: 140, y: 140, width: 600, height: 400))
    mac.front = 200; mac.keyWindow = 8
  }
  private func foregroundFocus(_ window: UInt32 = 7) throws -> JSON {
    var a = ActRequest(op: .focus, window: window); a.lease = "F"; a.method = .foreground
    return try sentChecked(runner, mac, a)
  }
  private func raises() -> [String] { mac.log.filter { $0.hasPrefix("raise") || $0.hasPrefix("activate") || $0.hasPrefix("done-note") } }

  func testAWindowRaisedOverItsAppsKeyWindowGivesTheKeyboardBack() throws {
    anotherDocumentIsKey()
    _ = try runner.setForegroundLease(fg())
    let receipt = try foregroundFocus()
    XCTAssertEqual(receipt["took_focus"] as? Bool, false, "the app was in front already")
    XCTAssertNil(receipt["focus_restored"], "only lease release can report restoration")
    XCTAssertEqual(mac.keyWindow, 7, "the agent's window has the keyboard while the foreground is held")
    mac.log = []
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.keyWindow, 8, "the document the user was in is the key window again")
    XCTAssertEqual(raises(), ["raise 8", "done-note Clara"], "the app is not activated again: it never left the front")
  }

  func testTheFirstKeyWindowIsTheOneGivenBackHoweverManyWindowsTheAgentRaised() throws {
    anotherDocumentIsKey()
    mac.windows[10] = WindowInfo(id: 10, pid: 200, bundle: "com.example.target", app: "Target", title: "Fares", frame: CGRect(x: 180, y: 180, width: 600, height: 400))
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundFocus()
    _ = try foregroundFocus(10)   // over window 7, which the agent itself put there
    XCTAssertEqual(mac.keyWindow, 10)
    mac.log = []
    release()
    XCTAssertEqual(mac.keyWindow, 8, "not window 7, which was never the user's")
    XCTAssertEqual(raises(), ["raise 8", "done-note Clara"])
  }

  func testTheKeyWindowIsLeftAloneOnceTheUserOrTheAppChoseAnother() throws {
    /// One hold that raised window 7 over the user's document, then `change`, then the lease ends. `why` is the note
    /// that goes with a false: a window left where the app or the user put it is no failure, and the reply says so.
    func ended(_ what: String, expect restored: Bool, key: UInt32?, why: String? = nil, after change: () -> Void) throws {
      setUp()
      anotherDocumentIsKey()
      _ = try runner.setForegroundLease(fg())
      _ = try foregroundFocus()
      change()
      mac.log = []
      XCTAssertEqual(runner.foregroundHandback(try XCTUnwrap(leases.clear("F"))), ForegroundHandback(restored: restored, note: why), what)
      XCTAssertEqual(mac.keyWindow, key, what)
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("raise") || $0.hasPrefix("activate") }, "\(what): \(mac.log)")
      XCTAssertEqual(mac.doneNotes.count, 1, "\(what): the user is still told the agent is done")
    }
    let later = t.addingTimeInterval(1)
    let userActed = "the user clicked, pressed a shortcut or swiped during the hold, so the key window was left as it is"
    try ended("a click in the app", expect: false, key: 7, why: userActed) {
      leases.noteSwitchInput(now: later, click: true)
      leases.placeSwitchInput(at: later, pid: 200)
    }
    try ended("a shortcut, which can cycle windows", expect: false, key: 7, why: userActed) { leases.noteSwitchInput(now: later) }
    try ended("the user went to another app", expect: false, key: 7, why: "another app is in front now, so the key window was left as it is") { mac.front = 100 }
    // A command that opens a window of the app's own (a new document, a panel) ends like this: the keyboard is in
    // what it opened, and stays there.
    try ended("a third window became the key window", expect: false, key: 9,
              why: "window 9 has the keyboard now (the app opened it, or the user chose it), so it was left there") { mac.keyWindow = 9 }
    try ended("the user's document was closed", expect: false, key: 7,
              why: "the window that had the keyboard (window 8) is closed or minimized, so it was not raised") { mac.windows[8] = nil }
    try ended("the app stopped saying which window is key", expect: false, key: nil,
              why: "the app no longer says which window has the keyboard, so none was raised") { mac.keyWindow = nil }
    // The hand-back did not get as far as the key window, and says what stopped it.
    try ended("the screen locked", expect: false, key: 7, why: "the screen is locked, so nothing was brought back to the front") { mac.locked = true }
    // The command closed the agent's window and the app made the user's document key by itself.
    try ended("the document is the key window already", expect: true, key: 8) { mac.windows[7] = nil; mac.keyWindow = 8 }
  }

  func testTheKeyWindowIsLeftAloneWhileAnotherHoldHasTheForeground() throws {
    anotherDocumentIsKey()
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundFocus()
    let ended = try XCTUnwrap(leases.clear("F"))
    try leases.set(fg("F2"))   // the next hold is in before this one's hand-back runs, and may be using the window
    mac.log = []
    XCTAssertEqual(runner.foregroundHandback(ended), ForegroundHandback(restored: false, note: "another foreground hold began, so the key window was left to it"))
    XCTAssertEqual(mac.keyWindow, 7)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("raise") || $0.hasPrefix("activate") }, "\(mac.log)")
  }

  func testASheetOnTheAgentsWindowDoesNotKeepTheUsersDocumentBack() throws {
    anotherDocumentIsKey()
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundFocus()
    mac.keyWindow = 99; mac.ownsFocused = true   // the command opened a sheet on window 7
    mac.log = []
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.keyWindow, 8)
    XCTAssertEqual(raises(), ["raise 8", "done-note Clara"])
  }

  func testAnAppBroughtForwardOverAnotherKeepsTheWindowTheAgentRaised() throws {
    anotherDocumentIsKey()
    mac.front = 100   // the user is in another app; Target is behind it, its other document key
    _ = try runner.setForegroundLease(fg())
    XCTAssertEqual(try foregroundFocus()["took_focus"] as? Bool, true)
    mac.log = []
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 100, "the user's app is in front again")
    XCTAssertEqual(mac.keyWindow, 7)
    XCTAssertEqual(raises(), ["activate 100", "done-note Clara"], "a window raised inside an app in the background could come up over the app the user is in")
  }

  func testTheUsersAppGetsItsKeyWindowBackWhenTheHoldLeftItAndCameBack() throws {
    anotherDocumentIsKey()
    mac.windows[9] = WindowInfo(id: 9, pid: 300, bundle: "com.example.second", app: "Second", frame: CGRect(x: 800, y: 100, width: 400, height: 300))
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundFocus(9)    // Second over Target, where the user was
    XCTAssertEqual(mac.front, 300)
    mac.keyWindow = 8             // Target's own key window is still the user's document
    _ = try foregroundFocus()     // back in Target, window 7 over that document
    XCTAssertEqual(mac.keyWindow, 7)
    mac.log = []
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(mac.keyWindow, 8)
    XCTAssertEqual(raises(), ["raise 8", "done-note Clara"])
  }

  // MARK: the wire

  func testTheReplyToAHoldsEndSaysWhyTheKeyWindowWasLeftWhereItIs() throws {
    func same(_ a: JSON, _ b: JSON, _ what: String) { XCTAssertTrue(NSDictionary(dictionary: a).isEqual(to: b), "\(what): \(a)") }
    /// The fields lease_clear answers with, for one hold that raised window 7 over the user's document.
    func reply(after change: () -> Void = {}) throws -> JSON {
      setUp()
      anotherDocumentIsKey()
      _ = try runner.setForegroundLease(fg())
      _ = try foregroundFocus()
      change()
      return runner.foregroundHandback(try XCTUnwrap(leases.clear("F"))).json
    }
    same(try reply(), ["focus_restored": true], "given back: nothing to explain")
    // The command opened a window of the app's own. The keyboard is rightly left in it, and a bare false would read
    // as a hand-back that failed.
    same(try reply { mac.keyWindow = 9 },
         ["focus_restored": false, "focus_note": "window 9 has the keyboard now (the app opened it, or the user chose it), so it was left there"], "left on purpose")
    // A hand-back that was tried and did not work says that too.
    same(try reply { mac.raiseTakesKey = false }, ["focus_restored": false, "focus_note": "window 8 was raised and did not take the keyboard back"], "tried")
    XCTAssertTrue(mac.log.contains("raise 8"))
    // A hold that took nothing answers with no fields, as before, and the short form still gives the plain answer.
    setUp()
    _ = try runner.setForegroundLease(fg())
    let untouched = try XCTUnwrap(leases.clear("F"))
    same(runner.foregroundHandback(untouched).json, [:], "nothing was taken")
    setUp()
    anotherDocumentIsKey()
    _ = try runner.setForegroundLease(fg())
    _ = try foregroundFocus()
    mac.keyWindow = 9
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), false)
  }

  func testPromptForegroundAndSystemChromeAreBooleansOrRefused() throws {
    XCTAssertTrue(try Request(["op": "lease_set"]).flag("prompt_foreground", default: true))
    XCTAssertFalse(try Request(["prompt_foreground": false]).flag("prompt_foreground", default: true))
    XCTAssertThrowsError(try Request(["prompt_foreground": "no"]).flag("prompt_foreground", default: true)) {
      XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest)
    }
    XCTAssertThrowsError(try Request(["prompt_foreground": 0]).flag("prompt_foreground", default: true), "a number never stands in for a boolean")
    XCTAssertEqual(ErrorCode.userDenied.rawValue, "user_denied")
  }
}
