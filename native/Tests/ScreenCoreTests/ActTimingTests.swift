import CoreGraphics
import Foundation
import XCTest
@testable import ScreenCore

/// Where an act's time went (`timing` on its reply), on a clock the test steps: only what the test names moves it
/// (the cursor's travel, a read, the app answering a press) and the pauses the runner asks for, so every number can
/// be said beforehand.
final class ActTimingTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  /// What has passed on the stepped clock beside the pauses, in seconds.
  var at = 0.0

  override func setUp() {
    at = 0
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    mac.elapse = { [unowned self] seconds in self.at += seconds }
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    // The clock: what the test let pass, and every pause the runner took.
    runner.clock = { [unowned self] in self.at + self.mac.elapsedPause }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  func act(_ op: ActOp, _ target: Target?, window: UInt32 = 7, lease: String = "L", _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: window); a.lease = lease; a.target = target; edit(&a)
    return try runner.act(a)
  }
  func ref(_ e: String, window: UInt32 = 7) -> Target {
    runner.refs.observe(window, size: mac.windows[window]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: window))
  }
  let stages = ActTiming.Stage.allCases.map(\.rawValue)
  /// The six stages of a reply in order, then `total`.
  func times(_ reply: JSON) throws -> [Int] {
    let timing = try XCTUnwrap(reply["timing"] as? JSON, "the reply has no timing")
    XCTAssertEqual(Set(timing.keys), Set(stages + ["total"]), "the six stages and their sum, and nothing else")
    return try (stages + ["total"]).map { try XCTUnwrap(timing[$0] as? Int, "\($0) is no whole number") }
  }
  func ms(_ seconds: Double) -> Int { Int((seconds * 1000).rounded()) }

  // The stages

  func testAPressSaysWhereItsTimeWent() throws {
    mac.onWebContent = { [unowned self] _ in self.mac.elapse?(0.004) }   // one of the checks takes 4 ms
    mac.glideTakes = 0.087      // the cursor's travel
    mac.blockersTake = 0.003    // one of the reads before the press
    mac.onPerform = { [unowned self] _ in self.mac.elapse?(0.012) }   // the app takes 12 ms to answer the press
    let t = try times(try act(.click, ref("ok")))
    XCTAssertEqual(stages, ["checks", "glide", "baselines", "input", "settle", "evidence"])
    XCTAssertEqual(t, [4, 87, 3, 12, 200, 0, 306], "each stage holds what happened in it, and total is all of it")
    XCTAssertEqual(t.dropLast().reduce(0, +), t.last, "the stages add up to the total")
    XCTAssertEqual(t[4], ms(ActRequest(op: .click, window: 7).settle), "settle is the pause the act asked for")
  }

  func testSettleIsThePauseAskedFor() throws {
    for asked in [0.0, 0.05, 0.2, 1.5] {
      let before = mac.elapsedPause
      let t = try times(try act(.click, ref("ok")) { $0.settle = asked })
      XCTAssertEqual(t[4], ms(asked), "settle \(asked)")
      XCTAssertEqual(t.last, ms(mac.elapsedPause - before), "nothing but the pauses moved the clock, so they are the total")
      XCTAssertEqual(t.dropLast().reduce(0, +), t.last)
    }
  }

  func testAStageWithNothingToDoReadsZeroAndIsStillThere() throws {
    // A clock that does not move: every stage is there and reads 0.
    runner.clock = { 7 }
    XCTAssertEqual(try times(try act(.click, ref("ok"))), [0, 0, 0, 0, 0, 0, 0])
    XCTAssertEqual(try times(try act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+s") }), [0, 0, 0, 0, 0, 0, 0], "an act with no point has a glide stage too")
  }

  func testAPointerClickCountsItsOwnPausesAndTheLateLooks() throws {
    // A click by point that goes as events, on a view whose picture stays the same: the events' own pauses are
    // input, and the two later looks at the picture are evidence.
    let still = [UInt8](repeating: 50, count: 400)
    mac.picture = (still, still)
    let reply = try act(.click, .point(CGPoint(x: 10, y: 10))) { $0.method = .event }
    XCTAssertEqual(reply["method_used"] as? String, "event")
    XCTAssertEqual(reply["effect"] as? String, "no_effect")
    let t = try times(reply)
    XCTAssertEqual(t[4], 200)
    XCTAssertEqual(t[5], ms(Double(Effect.lateLooks) * Effect.lateLookGap), "the later looks")
    XCTAssertGreaterThan(t[3], 0, "the click's own pauses")
    XCTAssertEqual(t[3], ms(mac.elapsedPause) - t[4] - t[5], "and every other pause of the act was its input")
    XCTAssertEqual(t.dropLast().reduce(0, +), t.last)
    XCTAssertEqual(t.last, ms(mac.elapsedPause))
  }

  func testTypedTextCountsItsKeysAsInput() throws {
    let reply = try act(.type, nil) { $0.text = "hi"; $0.settle = 0.05 }
    let t = try times(reply)
    XCTAssertEqual(t[4], 50)
    XCTAssertGreaterThan(t[3], 0, "the pauses between the keys")
    XCTAssertEqual(t[3], ms(mac.elapsedPause) - t[4], "every pause but the settle")
    XCTAssertEqual(t.dropLast().reduce(0, +), t.last)
    XCTAssertEqual(t.last, ms(mac.elapsedPause))
  }

  func testEveryStageIsMarkedOnceAndInOrder() throws {
    // A clock that moves a millisecond each time it is read. An act reads it nine times: at its start, on either
    // side of the wait for its turn in the app, and at the end of each stage. The millisecond that passes inside
    // the wait is in no stage, so checks holds two (start to wait, wait to mark) and every other stage one.
    var reads = 0
    runner.clock = { [unowned self] in reads += 1; self.at += 0.001; return self.at + self.mac.elapsedPause }
    let t = try times(try act(.click, ref("ok")))
    XCTAssertEqual(reads, 9, "a mark reads a clock and does nothing else")
    XCTAssertEqual(t, [2, 1, 1, 1, 201, 1, 207])
  }

  func testTheStagesAddUpWhenEveryMarkFallsBetweenMilliseconds() throws {
    // A clock that moves 0.4 ms each time it is read. Rounded each for itself, the five stages beside the settle
    // would read 1, 0, 0, 0 and 0 and lose two of the three milliseconds they took together.
    runner.clock = { [unowned self] in self.at += 0.0004; return self.at + self.mac.elapsedPause }
    let t = try times(try act(.click, ref("ok")))
    XCTAssertEqual(t, [1, 0, 1, 0, 200, 1, 203], "the settle to the millisecond, and 202.8 ms in all")
    XCTAssertEqual(t.dropLast().reduce(0, +), t.last)
  }

  // What has no timing

  func testAnActThatIsRefusedOrFailsSaysNoTiming() {
    func refusal(_ f: () throws -> JSON) -> JSON? {
      do { _ = try f(); return nil } catch { return (error as? ScreenError).map { Wire.failure(1, $0) } }
    }
    // Refused before anything was sent.
    let stale = refusal { try self.act(.click, .ref("e99")) }
    XCTAssertEqual(stale?["error"] as? String, "stale_ref")
    XCTAssertNil(stale?["timing"])
    // Failed after the press went.
    mac.axResult = .failed("the app did not answer")
    let failed = refusal { try self.act(.click, self.ref("ok")) }
    XCTAssertEqual(failed?["ok"] as? Bool, false)
    XCTAssertEqual(failed?["retryable"] as? Bool, false)
    XCTAssertNil(failed?["timing"])
  }

  // The wait for the act's turn

  func testTheWaitBehindAnotherActInTheAppIsInNoStage() throws {
    // Window 8 is the same app's. Its act waits while a press in window 7 is held inside its input.
    mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 600, width: 300, height: 300))
    try leases.set(Lease(id: "M", agent: Agent(name: "doc", colour: "#00a"), window: 8, expires: t0.addingTimeInterval(600)))
    mac.nodes["b"] = NodeInfo(role: "AXButton", label: "B", actions: ["AXPress"], frame: CGRect(x: 150, y: 650, width: 60, height: 30))
    let first = ref("ok"), second = ref("b", window: 8)
    let entered = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0)
    let done1 = DispatchSemaphore(value: 0), done2 = DispatchSemaphore(value: 0)
    // Every reading of the clock is heard, so the test knows where the second act is.
    let read = DispatchSemaphore(value: 0)
    runner.clock = { [unowned self] in read.signal(); return self.at + self.mac.elapsedPause }
    mac.onPerform = { e in if e == "ok" { entered.signal(); release.wait() } }
    DispatchQueue.global().async { _ = try? self.act(.click, first); done1.signal() }
    entered.wait()
    while read.wait(timeout: .now()) == .success {}   // the first act's readings so far; it reads no more while held
    var reply: JSON?
    DispatchQueue.global().async { reply = try? self.act(.click, second, window: 8, lease: "M"); done2.signal() }
    // The second act reads the clock at its start and again as its wait begins.
    XCTAssertEqual(read.wait(timeout: .now() + 5), .success, "the second act did not start")
    XCTAssertEqual(read.wait(timeout: .now() + 5), .success, "the second act did not say that its wait began")
    XCTAssertEqual(done2.wait(timeout: .now() + 0.05), .timedOut, "the second act waits for the first")
    at += 5   // the first act goes on for five seconds while the second waits its turn
    release.signal()
    XCTAssertEqual(done1.wait(timeout: .now() + 5), .success)
    XCTAssertEqual(done2.wait(timeout: .now() + 5), .success)
    let t = try times(try XCTUnwrap(reply, "the second act failed"))
    XCTAssertEqual(t, [0, 0, 0, 0, 200, 0, 200], "its own settle, and none of the five seconds it waited")
  }

  // An earlier act's hand-back

  /// The six stages, `handback` and `total` of a reply whose act handed a front back for an earlier one.
  func timesWithAHandBack(_ reply: JSON) throws -> [Int] {
    let timing = try XCTUnwrap(reply["timing"] as? JSON, "the reply has no timing")
    XCTAssertEqual(Set(timing.keys), Set(stages + ["handback", "total"]), "the six stages, the hand-back and the sum of all seven")
    return try (stages + ["handback", "total"]).map { try XCTUnwrap(timing[$0] as? Int, "\($0) is no whole number") }
  }

  func testTheFrontHandedBackForTheSameAgentsEarlierActHasANumberOfItsOwn() throws {
    mac.blockersTake = 0.003   // one of the reads before each press
    XCTAssertEqual(try times(try act(.click, ref("ok"))), [0, 0, 3, 0, 200, 0, 203])
    // The app comes forward by itself right after that reply, before the watch the press left has looked.
    mac.front = 200
    let before = mac.elapsedPause
    let t = try timesWithAHandBack(try act(.click, ref("ok")))
    XCTAssertEqual(mac.front, 100, "the next press put the person's app in front again")
    XCTAssertEqual(Array(t[0..<6]), [0, 0, 3, 0, 200, 0], "the stages hold what they hold in any press: baselines its reads")
    XCTAssertEqual(t[6], 150, "the look after the hand-back, which no stage holds")
    XCTAssertEqual(t[7], 353, "it is this act's time, so it is in the total")
    XCTAssertEqual(t[7], ms(mac.elapsedPause - before) + 3, "every pause of the act and its read")
    XCTAssertEqual(t[0..<7].reduce(0, +), t[7], "the six stages and the hand-back add up to the total")
    // Nothing is left to hand back: the press after that says no hand-back, and reads as the first one did.
    XCTAssertEqual(try times(try act(.click, ref("ok"))), [0, 0, 3, 0, 200, 0, 203])
  }

  func testTheFrontHandedBackForAnotherAgentsActIsInNoStageOfThisOne() throws {
    mac.windows[8] = WindowInfo(id: 8, pid: 300, bundle: "com.example.other", app: "Other", frame: CGRect(x: 800, y: 100, width: 300, height: 300))
    try leases.set(Lease(id: "M", agent: Agent(name: "doc", colour: "#00a"), window: 8, expires: t0.addingTimeInterval(60)))
    mac.nodes["b"] = NodeInfo(role: "AXButton", label: "B", actions: ["AXPress"], frame: CGRect(x: 850, y: 150, width: 60, height: 30))
    // Another agent presses in another app, and that app comes forward by itself.
    XCTAssertEqual(try times(try act(.click, ref("b", window: 8), window: 8, lease: "M")), [0, 0, 0, 0, 200, 0, 200])
    mac.front = 300
    // This agent's press in its own window is the next act to look, so the hand-back falls to it.
    let t = try timesWithAHandBack(try act(.click, ref("ok")))
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(t, [0, 0, 0, 0, 200, 0, 150, 350])
  }

  func testAFrontThatWillNotGoBackIsWaitedForInTheHandBackAndInNoStage() throws {
    // Another agent's page act has its browser in front, and no app comes forward when asked.
    mac.windows[8] = WindowInfo(id: 8, pid: 300, bundle: "com.example.browser", app: "Browser", frame: CGRect(x: 800, y: 100, width: 300, height: 300))
    runner.watchFront(window: 8, token: "t1", agent: Agent(name: "doc", colour: "#00a"))
    mac.front = 300
    mac.activateWorks = false
    let t = try timesWithAHandBack(try act(.click, ref("ok")))
    XCTAssertEqual(mac.front, 300, "the front could not be handed back")
    // The look 0.15 s after the ask, and one at each poll until `handbackWait` has passed.
    let looks = Int(((runner.handbackWait - 0.15) / runner.lateFocusPoll).rounded(.down))
    XCTAssertEqual(t[6], ms(0.15 + Double(looks) * runner.lateFocusPoll))
    XCTAssertEqual(t[6], 950)
    XCTAssertEqual(Array(t[0..<6]), [0, 0, 0, 0, 200, 0], "a press of 200 ms says 200 ms of stages")
    XCTAssertEqual(t[7], 1150)
  }

  func testALookThatHandsNothingBackSaysNoHandBackAndAnActWithNoWatchReadsNoClockForIt() throws {
    // A clock that moves a millisecond each time it is read, as in the test of the nine readings above. The first
    // act has no earlier act to look after: nine readings. The second looks at the watch the first one left, and
    // reads the clock on either side of that look: eleven. The millisecond between those two readings is the
    // hand-back's and no stage's. The one before the first of them falls to baselines, like the one before its mark.
    var reads = 0
    runner.clock = { [unowned self] in reads += 1; self.at += 0.001; return self.at + self.mac.elapsedPause }
    XCTAssertEqual(try times(try act(.click, ref("ok"))), [2, 1, 1, 1, 201, 1, 207])
    XCTAssertEqual(reads, 9)
    reads = 0
    XCTAssertEqual(try timesWithAHandBack(try act(.click, ref("ok"))), [2, 1, 2, 1, 201, 1, 1, 209])
    XCTAssertEqual(reads, 11)
    // On a clock that only the pauses move, the same look takes no time and is not said.
    runner.clock = { [unowned self] in self.at + self.mac.elapsedPause }
    XCTAssertEqual(try times(try act(.click, ref("ok"))), [0, 0, 0, 0, 200, 0, 200])
  }

  // What a stage holds beside its main work

  func testAForegroundActCountsBringingItsWindowForwardAsInput() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    let reply = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }
    XCTAssertEqual(reply["method_used"] as? String, "foreground")
    XCTAssertEqual(mac.front, 200, "the window's app was brought forward")
    XCTAssertTrue(mac.log.contains("raise 7"))
    // The window is asked forward and looked at a tenth of a second later. That wait is input, like the click's
    // own two pauses after it. The last pause is the settle.
    XCTAssertEqual(mac.paused, [0.1, 0.012, 0.028, 0.2])
    XCTAssertEqual(try times(reply), [0, 0, 0, 140, 200, 0, 340])
  }

  func testAMenuBarActCountsTheFrontItHandsBackAsSettle() throws {
    mac.windows[7] = WindowInfo(id: 7, pid: 42, bundle: "", app: "Window Server", title: "Menubar",
                                frame: CGRect(x: 0, y: 0, width: 1200, height: 26), systemChrome: true)
    mac.apps[200] = ("Timer", "com.example.timer")
    // An app comes forward at the click.
    mac.onPost = { [unowned self] _ in self.mac.front = 200 }
    let reply = try act(.click, .point(CGPoint(x: 860, y: 10))) { $0.method = .event }
    XCTAssertEqual([reply["took_focus"] as? Bool, reply["focus_restored"] as? Bool], [true, true])
    XCTAssertEqual(mac.front, 100)
    let t = try times(reply)
    XCTAssertEqual(t[4], 350, "the 200 ms asked for and the 150 ms of the hand-back during them")
    XCTAssertEqual(t.dropLast().reduce(0, +), t.last)
  }

  func testTheSubmitOfAConfirmIsEvidence() throws {
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", actions: ["AXConfirm"], frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    // The field takes 30 ms to answer its confirm, which goes after the pause.
    mac.onPerform = { [unowned self] e in if e == "field" { self.mac.elapse?(0.03) } }
    let reply = try act(.setValue, ref("field")) { $0.text = "5"; $0.confirm = true }
    XCTAssertEqual(reply["confirmed"] as? String, "ax_confirm")
    XCTAssertEqual(try times(reply), [0, 0, 0, 0, 200, 30, 230])
  }

  func testTheFrontABackgroundActHandsBackIsEvidence() throws {
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    // The app comes forward as the keyboard is brought to its field.
    mac.stealFocusOnFocus = true
    let reply = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual([reply["took_focus"] as? Bool, reply["focus_restored"] as? Bool], [true, true])
    XCTAssertEqual(mac.front, 100)
    let t = try times(reply)
    XCTAssertEqual(t[5], 150, "the look after the hand-back, which goes after the pause")
    XCTAssertEqual(t[4], 200)
    XCTAssertEqual(t[3], ms(mac.elapsedPause) - t[4] - t[5], "every other pause of the act was its input")
    XCTAssertEqual(t.dropLast().reduce(0, +), t.last)
  }

  // ActTiming by itself

  func testMarksAreKeptAsWholeMillisecondsSinceTheStart() {
    var now = 10.0
    var timing = ActTiming(clock: { now })
    // Six marks 0.4 ms apart: 0.4, 0.8, 1.2, 1.6, 2.0 and 2.4 ms after the start.
    for stage in ActTiming.Stage.allCases { now += 0.0004; timing.mark(stage) }
    let json = timing.json
    XCTAssertEqual(ActTiming.Stage.allCases.map { json[$0.rawValue] as? Int }, [0, 1, 0, 1, 0, 0])
    XCTAssertEqual(json["total"] as? Int, 2, "2.4 ms: what each stage lost to rounding is not lost to the total")
  }

  func testAWaitIsOffTheClockAndAStageNeverMarkedReadsZero() {
    var now = 0.0
    var timing = ActTiming(clock: { now })
    now += 0.003
    timing.waiting { now += 5 }
    now += 0.002
    timing.mark(.checks)
    now += 0.2
    timing.mark(.settle)
    let json = timing.json
    XCTAssertEqual(json["checks"] as? Int, 5, "three milliseconds before the wait and two after it")
    XCTAssertEqual([json["glide"] as? Int, json["baselines"] as? Int, json["input"] as? Int], [0, 0, 0])
    XCTAssertEqual(json["settle"] as? Int, 200)
    XCTAssertEqual(json["evidence"] as? Int, 0)
    XCTAssertEqual(json["total"] as? Int, 205)
  }

  func testAHandBackIsOnTheClockInNoStageAndInTheTotal() {
    var now = 0.0
    var timing = ActTiming(clock: { now })
    now += 0.004
    timing.mark(.checks)
    now += 0.087
    timing.mark(.glide)
    timing.handingBack { now += 0.15 }
    now += 0.003
    timing.mark(.baselines)
    now += 0.2
    timing.mark(.settle)
    let json = timing.json
    XCTAssertEqual(ActTiming.Stage.allCases.map { json[$0.rawValue] as? Int }, [4, 87, 3, 0, 200, 0], "no stage holds the hand-back")
    XCTAssertEqual(json["handback"] as? Int, 150)
    XCTAssertEqual(json["total"] as? Int, 444)
    // One that took less than half a millisecond is not said, and neither is one that never was.
    var quick = ActTiming(clock: { now })
    quick.handingBack { now += 0.0004 }
    now += 0.002
    quick.mark(.checks)
    XCTAssertEqual(Set(quick.json.keys), Set(ActTiming.Stage.allCases.map(\.rawValue) + ["total"]))
    XCTAssertEqual([quick.json["checks"] as? Int, quick.json["total"] as? Int], [2, 2])
  }

  // On the wire

  func testAnOrdinaryReplyIsByteForByteWhatItWas() throws {
    mac.glideTakes = 0.087
    mac.onPerform = { [unowned self] _ in self.mac.elapse?(0.012) }
    // The first act of a helper has no earlier act to look after. The second looks at the watch the first one left
    // and finds nothing to hand back. Neither says a hand-back, in a key or in a byte.
    for n in 1...2 {
      let reply = try act(.click, ref("ok"))
      var without = reply; without["timing"] = nil
      let line = Wire.encode(Wire.reply(7, reply)), before = Wire.encode(Wire.reply(7, without))
      let text = try XCTUnwrap(String(data: line, encoding: .utf8))
      XCTAssertTrue(text.contains("\"timing\":{\"baselines\":0,\"checks\":0,\"evidence\":0,\"glide\":87,\"input\":12,\"settle\":200,\"total\":299}"), "act \(n): \(text)")
      XCTAssertEqual(line.count - before.count, 96, "act \(n)")
      XCTAssertFalse(text.contains("handback"), "act \(n)")
    }
  }

  func testAHandBackIsOneMoreWholeNumberOnTheReplyLine() throws {
    _ = try act(.click, ref("ok"))
    mac.front = 200
    let reply = try act(.click, ref("ok"))
    var without = reply; without["timing"] = nil
    let line = Wire.encode(Wire.reply(7, reply)), before = Wire.encode(Wire.reply(7, without))
    let text = try XCTUnwrap(String(data: line, encoding: .utf8))
    XCTAssertTrue(text.contains("\"timing\":{\"baselines\":0,\"checks\":0,\"evidence\":0,\"glide\":0,\"handback\":150,\"input\":0,\"settle\":200,\"total\":350}"), text)
    XCTAssertEqual(line.count - before.count, 109, "the bytes this reply grew by")
  }

  func testTimingIsSevenWholeNumbersOnTheReplyLine() throws {
    mac.glideTakes = 0.087
    mac.onPerform = { [unowned self] _ in self.mac.elapse?(0.012) }
    let reply = try act(.click, ref("ok"))
    var without = reply; without["timing"] = nil
    let line = Wire.encode(Wire.reply(7, reply)), before = Wire.encode(Wire.reply(7, without))
    let text = try XCTUnwrap(String(data: line, encoding: .utf8))
    XCTAssertTrue(text.contains("\"timing\":{\"baselines\":0,\"checks\":0,\"evidence\":0,\"glide\":87,\"input\":12,\"settle\":200,\"total\":299}"), text)
    XCTAssertEqual(line.count - before.count, 96, "the bytes this reply grew by")
    // Every key the reply had is as it was: the line without timing is the line of before.
    let parsed = try XCTUnwrap(try JSONSerialization.jsonObject(with: line) as? JSON)
    XCTAssertEqual(Set(parsed.keys).subtracting(["timing"]), Set(without.keys).union(["id", "ok"]))
  }
}
