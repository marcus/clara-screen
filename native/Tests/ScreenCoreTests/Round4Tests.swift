import CoreGraphics
import XCTest
@testable import ScreenCore

/// Round 4: the live foreground pointer (pointer_step, pointer_release), the `windows` app filter, the drag effect
/// probe, and the lanes hello and pointer_release run on. hello, the JPEG path and the tap live in the helper
/// executable, which tests cannot import; their pure parts are covered here.
final class Round4Tests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  var t = Date(timeIntervalSince1970: 3_000_000)
  let clara = Agent(id: "a1", name: "Clara", colour: "#0a0")

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t }
    runner.spawn = { _ in }
    runner.promptsForForeground = false
    try! runner.setForegroundLease(fg())
  }

  func fg(_ id: String = "F") -> Lease { Lease(id: id, agent: clara, window: nil, expires: t.addingTimeInterval(600)) }
  func step(_ x: Double, _ y: Double, left: Bool = false, right: Bool = false, scroll: Int = 0, lease: String? = "F", window: UInt32 = 7) throws -> JSON {
    try runner.pointerStep(lease: lease, window: window, x: x, y: y, left: left, right: right, scrollDY: scroll)
  }
  func code(_ f: () throws -> Any) -> ErrorCode? { do { _ = try f(); return nil } catch { return (error as? ScreenError)?.code } }

  /// The mouse events posted so far, as (kind, button, global point).
  var mice: [(MouseKind, Button, CGPoint)] {
    mac.posted.compactMap { if case let .mouse(k, b, g, _, _, _) = $0 { return (k, b, g) }; return nil }
  }
  var kinds: [String] { mice.map { "\($0.0)-\($0.1)" } }

  // MARK: pointer_step transitions

  func testStepMovesPressesDragsAndReleasesAsForegroundEvents() throws {
    var r = try step(10, 20)
    XCTAssertEqual(r["left"] as? Bool, false)
    XCTAssertEqual(kinds, ["move-left"])
    XCTAssertEqual(mice[0].2, CGPoint(x: 110, y: 120), "window-local points become global")
    r = try step(30, 40, left: true)
    XCTAssertEqual(kinds, ["move-left", "move-left", "down-left"], "a press moves, then goes down")
    r = try step(50, 60, left: true)
    XCTAssertEqual(kinds.last, "drag-left")
    XCTAssertEqual(mice.last?.2, CGPoint(x: 150, y: 160))
    XCTAssertTrue(runner.heldButtons(forLease: "F").left)
    r = try step(70, 80, left: false)
    XCTAssertEqual(kinds.last, "up-left")
    XCTAssertEqual(r["left"] as? Bool, false)
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
    XCTAssertEqual(Set(mac.log.filter { $0.hasSuffix("event") }), ["fg-event"], "every event goes out as a foreground one")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("glide") }, "no glide per step")
    XCTAssertTrue(mac.probes.isEmpty)
  }

  func testStepBringsTheWindowForwardOnceAndReportsIt() throws {
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(try step(5, 5)["took_focus"] as? Bool, true)
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(try step(6, 6)["took_focus"] as? Bool, false)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }.count, 1)
  }

  func testRetryOfFailedRaiseChecksLockEvenWithCachedGeometry() {
    mac.activateWorks = false
    XCTAssertEqual(code { try step(5, 5) }, .failed)
    mac.activateWorks = true
    mac.onPause = { [unowned self] in mac.locked = true }
    XCTAssertEqual(code { try step(6, 6) }, .locked)
    XCTAssertTrue(mice.isEmpty)
  }

  func testStepRefreshesGeometryOnPressAndIntervalNotEveryMotionFrame() throws {
    _ = try step(10, 10)
    // Remove the window within the refresh interval: a pure motion step reuses the cached geometry without hitting WindowServer.
    let saved = mac.windows.removeValue(forKey: 7)!
    t = t.addingTimeInterval(0.03)
    XCTAssertNoThrow(try step(20, 20))
    // A button-down always refreshes immediately and catches the missing window.
    XCTAssertEqual(code { try step(25, 25, left: true) }, .noWindow)
    // Restore and start a fresh session; advancing past pointerRefreshInterval also refreshes on pure motion.
    mac.windows[7] = saved
    _ = try step(10, 10)
    mac.windows.removeValue(forKey: 7)
    t = t.addingTimeInterval(runner.pointerRefreshInterval + 0.01)
    XCTAssertEqual(code { try step(15, 15) }, .noWindow)
  }

  func testRightButtonPressesDragsAndReleases() throws {
    _ = try step(10, 10, right: true)
    XCTAssertEqual(kinds, ["move-left", "down-right"])
    _ = try step(20, 20, right: true)
    XCTAssertEqual(kinds.last, "drag-right")
    let r = try step(20, 20, right: false)
    XCTAssertEqual(kinds.last, "up-right")
    XCTAssertEqual(r["right"] as? Bool, false)
  }

  func testScrollPostsOneLineWheelEventAtThePointSignedLikeActScroll() throws {
    // Core sends lines, positive down like act scroll (-3: up three lines); the wheel's sign is the opposite.
    _ = try step(10, 10, scroll: -3)
    guard case let .scroll(_, dy, unit, global, _)? = mac.posted.last else { return XCTFail("no scroll posted") }
    XCTAssertEqual(dy, 3); XCTAssertEqual(unit, .line); XCTAssertEqual(global, CGPoint(x: 110, y: 110))
    _ = try runner.pointerStep(lease: "F", window: 7, x: 10, y: 10, left: false, right: false, scrollDY: 40, scrollUnit: .pixel)
    guard case let .scroll(_, dy2, unit2, _, _)? = mac.posted.last else { return XCTFail("no scroll posted") }
    XCTAssertEqual(dy2, -40); XCTAssertEqual(unit2, .pixel)
  }

  // MARK: pointer_step refusals

  func testStepRefusals() throws {
    XCTAssertEqual(code { try step(1000, 10) }, .badRequest, "outside the window")
    XCTAssertEqual(code { try step(-1, 10) }, .badRequest)
    XCTAssertEqual(code { try step(10, 10, lease: nil) }, .notLeased)
    XCTAssertEqual(code { try step(10, 10, lease: "nope") }, .notLeased)
    XCTAssertEqual(code { try step(10, 10, window: 99) }, .noWindow)
    try leases.set(Lease(id: "W", agent: clara, window: 7, expires: t.addingTimeInterval(60)))
    XCTAssertEqual(code { try step(10, 10, lease: "W") }, .needsForeground, "a window lease is not the foreground")
    mac.windows[7]!.minimized = true
    XCTAssertEqual(code { try step(10, 10) }, .minimized)
    mac.windows[7]!.minimized = false
    mac.hidden.insert("com.example.target")
    XCTAssertEqual(code { try step(10, 10) }, .hiddenApp)
    mac.hidden.remove("com.example.target")
    mac.locked = true
    XCTAssertEqual(code { try step(10, 10) }, .locked)
    mac.locked = false
    XCTAssertTrue(mac.posted.isEmpty, "nothing was sent by any refusal")
    _ = leases.stop()
    XCTAssertEqual(code { try step(10, 10) }, .stopped)
  }

  func testPressRefusedWhenAnotherAppCoversThePoint() throws {
    mac.windows[8] = WindowInfo(id: 8, pid: 300, bundle: "com.example.other", app: "Other", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.windows[7]!.frame = CGRect(x: 100, y: 100, width: 600, height: 400)
    // topWindow prefers non-target windows in the fake, so the other app is "on top".
    XCTAssertEqual(code { try step(10, 10, left: true) }, .failed)
    XCTAssertTrue(mice.isEmpty, "no button went down")
  }

  // MARK: user takeover and release

  func testAStepWhoseHoldEndedSinceItBeganBringsNothingForward() throws {
    var asked = 0
    // A step reads the clock twice before it brings its window forward: for its first look at the lease, and to
    // stamp the step. The hold ends at the second read, with the first look passed.
    runner.now = { [unowned self] in
      asked += 1
      if asked == 2, let l = leases.clear("F") { _ = runner.foregroundHandback(l) }
      return t
    }
    XCTAssertEqual(code { try step(10, 10) }, .notLeased)
    XCTAssertTrue(asked >= 2, "the hold ended under the step")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") }, "nothing comes forward with no hold left to hand it back")
    XCTAssertEqual(mac.front, 100)
    XCTAssertTrue(mice.isEmpty)
  }

  func testFirstPressRechecksTheLeaseAfterTheWindowCameForward() throws {
    mac.onPause = { [unowned self] in _ = leases.clear("F") }
    XCTAssertEqual(code { try step(10, 10, left: true) }, .notLeased)
    XCTAssertTrue(mice.isEmpty)
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
  }

  func testUserInputReleasesHeldButtonsAndThrowsUserActive() throws {
    _ = try step(10, 10, left: true)
    _ = try step(20, 20, left: true)
    _ = leases.noteUserInput(window: nil, now: t.addingTimeInterval(1))
    XCTAssertEqual(code { try step(30, 30, left: true) }, .userActive)
    XCTAssertEqual(kinds.last, "up-left", "the button is let go")
    XCTAssertEqual(mice.last?.2, CGPoint(x: 120, y: 120), "at the last point, not the new one")
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
    XCTAssertFalse(mac.log.contains("warp"), "the pointer stays where the user moved it")
  }

  func testReleaseLetsGoWarpsBackAndForgetsTheSession() throws {
    mac.pointerAt = CGPoint(x: 5, y: 5)
    _ = try step(10, 10, left: true, right: true)
    mac.pointerAt = CGPoint(x: 150, y: 150)
    let held = runner.releasePointer(forLease: "F")
    XCTAssertEqual(held?.left, true); XCTAssertEqual(held?.right, true)
    XCTAssertEqual(kinds.suffix(2).sorted(), ["up-left", "up-right"])
    XCTAssertEqual(mac.pointerAt, CGPoint(x: 5, y: 5), "the pointer goes back where the user had it")
    XCTAssertNil(runner.releasePointer(forLease: "F"), "a second release does nothing")
    let n = mac.posted.count
    _ = runner.releasePointer(forLease: "F")
    XCTAssertEqual(mac.posted.count, n)
  }

  func testReleaseDoesNotWarpWhenUserMovedTheMouse() throws {
    _ = try step(10, 10)
    _ = leases.noteUserInput(window: nil, now: t.addingTimeInterval(1))
    runner.releasePointer(forLease: "F")
    XCTAssertFalse(mac.log.contains("warp"))
  }

  func testALeaseThatLapsesMidDragReleasesTheButton() throws {
    _ = try step(10, 10, left: true)
    t = t.addingTimeInterval(700)   // the lease has run out
    XCTAssertEqual(code { try step(20, 20, left: true) }, .notLeased)
    XCTAssertEqual(kinds.last, "up-left")
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
  }

  func testSteppingAnotherWindowReleasesTheFirst() throws {
    mac.windows[9] = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 800, y: 100, width: 300, height: 300))
    _ = try step(10, 10, left: true)
    _ = try step(10, 10, left: false, window: 9)
    XCTAssertTrue(kinds.contains("up-left"), "the first window's button went up before the second window's session began")
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
  }

  // MARK: lease ending never leaves a button down

  func testEndedForegroundLeaseReleasesHeldButtons() throws {
    _ = try step(10, 10, left: true)
    _ = try step(40, 40, left: true)
    let l = try XCTUnwrap(leases.clear("F"))
    runner.foregroundEnded(l)
    XCTAssertEqual(kinds.last, "up-left")
    XCTAssertEqual(mice.last?.2, CGPoint(x: 140, y: 140))
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
  }

  func testEndedLeaseReleasesEvenWhenItNeverHeldTheForegroundHold() throws {
    // A foreground lease that was never approved or took focus has no hold to hand back, yet its button still goes up.
    _ = try step(10, 10, right: true)
    runner.foregroundEnded(fg())
    XCTAssertEqual(kinds.last, "up-right")
  }

  func testStopReleasesEveryHeldButton() throws {
    _ = try step(10, 10, left: true)
    runner.foregroundStopped()
    XCTAssertEqual(kinds.last, "up-left")
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
  }

  func testEndingAWindowLeaseTouchesNoPointer() throws {
    _ = try step(10, 10, left: true)
    runner.foregroundEnded(Lease(id: "W", agent: clara, window: 7, expires: t))
    XCTAssertTrue(runner.heldButtons(forLease: "F").left)
  }

  // MARK: lanes

  func testPointerReleaseAndHelloRunOnThePriorityLane() {
    XCTAssertEqual(RequestGate.lane("pointer_release"), .priority)
    XCTAssertEqual(RequestGate.lane("hello"), .priority)
    XCTAssertEqual(RequestGate.lane("pointer_step"), .worker)
  }

  // MARK: windows app filter

  func testWindowCandidatesSkipUnrelatedAppsButKeepPanelsAndOtherSpacesForOpen() {
    let owner = "com.apple.Mail"
    XCTAssertTrue(WindowFilter.candidate(bundle: "com.apple.mail", owner: owner, onscreen: false, onScreenOnly: false))
    XCTAssertTrue(WindowFilter.candidate(bundle: Stacking.openSavePanelBundle, owner: owner, onscreen: true, onScreenOnly: false))
    XCTAssertFalse(WindowFilter.candidate(bundle: "com.apple.Mail.helper", owner: owner, onscreen: true, onScreenOnly: false))
    XCTAssertFalse(WindowFilter.candidate(bundle: owner, owner: nil, onscreen: false, onScreenOnly: true))
    XCTAssertTrue(WindowFilter.candidate(bundle: "com.apple.UserNotificationCenter", owner: nil, onscreen: true, onScreenOnly: true))
  }

  func testAppFilterMatchesAppBundleAndPanelHostCaseInsensitively() {
    XCTAssertTrue(WindowFilter.matches("safari", app: "Safari", bundle: "com.apple.Safari", panelFor: nil))
    XCTAssertTrue(WindowFilter.matches("COM.APPLE.SAF", app: "Safari", bundle: "com.apple.Safari", panelFor: nil))
    XCTAssertTrue(WindowFilter.matches("excal", app: "Open and Save Panel Service", bundle: Stacking.openSavePanelBundle, panelFor: "Excalidraw"))
    XCTAssertFalse(WindowFilter.matches("excal", app: "Safari", bundle: "com.apple.Safari", panelFor: nil))
    XCTAssertTrue(WindowFilter.matches("free", app: "Freeform", bundle: "com.apple.freeform", panelFor: nil))
  }

  func testAppFilterIsTrimmedAndEmptyMeansNoFilter() {
    XCTAssertEqual(WindowFilter.normalize("  Safari \n"), "Safari")
    XCTAssertNil(WindowFilter.normalize("   "))
    XCTAssertNil(WindowFilter.normalize(""))
    XCTAssertNil(WindowFilter.normalize(nil))
  }

  // MARK: drag effect

  func drag(_ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: .drag, window: 7); a.lease = "F"; a.method = .foreground
    a.target = .point(CGPoint(x: 10, y: 10)); a.to = .point(CGPoint(x: 200, y: 200)); edit(&a)
    return try sentChecked(runner, mac, a)
  }

  func testDragThatChangesTheCanvasReportsChanged() throws {
    let still = [UInt8](repeating: 50, count: 400)
    var changed = still; for i in 0..<200 { changed[i] = 250 }
    mac.probes = [still, changed]
    XCTAssertEqual(try drag()["effect"] as? String, "changed")
  }

  func testDragThatChangesNothingReportsNoEffect() throws {
    let still = [UInt8](repeating: 50, count: 400)
    mac.probes = [still, still]
    XCTAssertEqual(try drag()["effect"] as? String, "no_effect")
  }

  func testDragThatMovesItsWindowReportsChanged() throws {
    // A title-bar drag moves the window and leaves its pixels as they were: the frame says it changed.
    let still = [UInt8](repeating: 50, count: 400)
    mac.probes = [still, still]
    mac.onPost = { [unowned self] e in
      if case .mouse(.up, _, _, _, _, _) = e { self.mac.windows[7]!.frame = self.mac.windows[7]!.frame.offsetBy(dx: 190, dy: 190) }
    }
    XCTAssertEqual(try drag()["effect"] as? String, "changed")
  }

  func testDragWithAFailedProbeStaysUnknown() throws {
    mac.probes = []
    XCTAssertEqual(try drag()["effect"] as? String, "unknown")
  }
}
