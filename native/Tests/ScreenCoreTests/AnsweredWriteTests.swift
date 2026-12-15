import CoreGraphics
import XCTest
@testable import ScreenCore

/// A write the app answered with ok and did not show: a selection that does not cover the text it was written for,
/// a container that does not list the element it was told to select. It is carried as a refusal, so that the next
/// way follows it, and it is input all the same: the reply and the refusal say `input_sent`.
final class AnsweredWriteTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", title: "Timetable", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Notes", value: "Draft", frame: CGRect(x: 150, y: 150, width: 300, height: 80))
    mac.values["area"] = "Draft"
    mac.nodes["table"] = NodeInfo(role: "AXTable", label: "Sailings", frame: CGRect(x: 150, y: 260, width: 300, height: 120))
    mac.nodes["row"] = NodeInfo(role: "AXRow", label: "Harbour Island", frame: CGRect(x: 150, y: 260, width: 300, height: 20))
    mac.parents["row"] = "table"
    mac.states["row"] = AXState(selected: false)
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func act(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func refusal(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private func sent(_ e: ScreenError?) -> Bool? { e?.extra["input_sent"] as? Bool }
  private let notCovered = AXOutcome.answeredNotShown("the selection did not cover the text")
  private let notListed = AXOutcome.answeredNotShown("AXSelectedRows did not take it")

  /// It is a certain refusal to whoever asks for the case, and it is not one that sent nothing.
  func testAnOutcomeThatWasAnsweredIsARefusalThatSentSomething() {
    guard case .unsupported = notCovered else { return XCTFail("carried as a certain refusal, so that the next way follows") }
    XCTAssertTrue(notCovered.wasAnswered)
    XCTAssertFalse(notCovered.sentNothing)
    for certain in [AXOutcome.unsupported("AXError -25205"), .notSettable("AXValue"), .settableUnknown("AXValue", AXCode.cannotComplete)] {
      XCTAssertFalse(certain.wasAnswered, "\(certain)")
      XCTAssertTrue(certain.sentNothing, "\(certain)")
    }
    for other in [AXOutcome.ok, .stillRunning, .failed("AXError -25204")] {
      XCTAssertFalse(other.wasAnswered, "\(other)")
      XCTAssertFalse(other.sentNothing, "\(other)")
    }
    // What an act counts as sent goes by it.
    let d = Delivery()
    XCTAssertEqual(d.went(.unsupported("AXError -25205")), .unsupported("AXError -25205"))
    XCTAssertFalse(d.sent)
    XCTAssertEqual(d.went(notCovered), notCovered)
    XCTAssertTrue(d.sent)
    let denied = Delivery()
    denied.went(.denied)
    XCTAssertFalse(denied.sent, "a grant that is gone sent nothing")
  }

  /// A text view whose selection was written and does not cover its text. The text is not written through it, the
  /// value write follows, and where that one is refused the refusal says that input went.
  func testASelectionThatWasWrittenAndDidNotCoverTheTextCountsAsSent() throws {
    mac.selectionResult = notCovered
    mac.setResult = .notSettable("AXValue")
    let e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } })
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") || $0.hasPrefix("set ") },
                   ["replace-selection area Boarding at nine", "set area Boarding at nine"], "the value write follows")
    XCTAssertEqual(e.extra["reason"] as? String, "not_settable")
    XCTAssertEqual(sent(e), true, "the selection write went")
    XCTAssertEqual(mac.values["area"], "Draft")

    // A value write that lands after it is answered as any write is.
    setUp()
    mac.selectionResult = notCovered
    let reply = try act(.setValue, ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax }
    XCTAssertEqual(reply["input_sent"] as? Bool, true)
    XCTAssertEqual(mac.values["area"], "Boarding at nine")

    // The same refusal from a view that refuses the selection write outright: nothing was sent.
    setUp()
    mac.selectionResult = .unsupported("the selection is not settable")
    mac.setResult = .notSettable("AXValue")
    let nothing = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } })
    XCTAssertEqual(nothing.extra["reason"] as? String, "not_settable")
    XCTAssertEqual(sent(nothing), false)
  }

  /// What holds the next way after it says that a write of the selection went, and is not one to send again.
  func testWhatHoldsTheNextWriteAfterASelectionThatWasAnsweredSaysThatItWent() throws {
    mac.selectionResult = notCovered
    // The lease runs out between the two ways.
    runner.now = { [unowned self] in
      self.mac.log.contains("replace-selection area Boarding at nine") ? self.t0.addingTimeInterval(61) : self.t0
    }
    let e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } })
    XCTAssertEqual(e.code, .notLeased)
    XCTAssertTrue(e.detail.hasSuffix(". A write of the field's selection went before that and the field did not show it, so read the field before sending the value again"), e.detail)
    XCTAssertEqual(e.retryable, false)
    XCTAssertEqual(sent(e), true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") }, "the value was not written: \(mac.log)")
    XCTAssertEqual(mac.values["area"], "Draft")

    // The same hold after a selection write that was refused outright says nothing of a write, and nothing was sent.
    setUp()
    mac.selectionResult = .unsupported("the selection is not settable")
    runner.now = { [unowned self] in
      self.mac.log.contains("replace-selection area Boarding at nine") ? self.t0.addingTimeInterval(61) : self.t0
    }
    let nothing = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } })
    XCTAssertEqual(nothing.code, .notLeased)
    XCTAssertFalse(nothing.detail.contains("went before that"), nothing.detail)
    XCTAssertEqual(sent(nothing), false)
  }

  /// A row whose table answered the selection write and does not list the row. The write went, so the refusal is
  /// not the one that says nothing was done, and a selection that shows a moment later is the row selected.
  func testAContainerThatAnsweredTheSelectionAndDoesNotShowItCountsAsSent() throws {
    mac.attrResults["AXSelected"] = .unsupported("AXError -25205")
    mac.selectChildResult = notListed
    let e = try XCTUnwrap(refusal { try self.act(.action, self.ref("row")) { $0.action = "select" } })
    XCTAssertTrue(mac.log.contains("select-child row in table"), "\(mac.log)")
    XCTAssertEqual(e.detail, "row cannot be selected")
    XCTAssertNil(e.extra["reason"])
    XCTAssertEqual(e.retryable, false)
    XCTAssertEqual(sent(e), true)

    // The table shows it a moment after it answered.
    setUp()
    mac.attrResults["AXSelected"] = .unsupported("AXError -25205")
    mac.selectChildResult = notListed
    mac.onPause = { [unowned self] in
      if self.mac.log.contains("select-child row in table") { self.mac.states["row"]?.selected = true }
    }
    let late = try act(.action, ref("row")) { $0.action = "select" }
    XCTAssertEqual(late["selected"] as? Bool, true)
    XCTAssertEqual(late["input_sent"] as? Bool, true)

    // A table that refuses the write outright: nothing was done, and nothing was sent.
    setUp()
    mac.attrResults["AXSelected"] = .unsupported("AXError -25205")
    mac.selectChildResult = .unsupported("no container takes its selection")
    let nothing = try XCTUnwrap(refusal { try self.act(.action, self.ref("row")) { $0.action = "select" } })
    XCTAssertEqual(nothing.detail, "row cannot be selected through accessibility; nothing was done. Click it instead")
    XCTAssertEqual(nothing.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(sent(nothing), false)
  }
}
