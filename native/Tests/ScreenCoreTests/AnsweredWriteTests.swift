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
  /// What a refusal says went before it: a selection the app answered and did not show, and a write of the value.
  private let selectionWent = "A write of the field's selection went before that and the field did not show it, so read the field before sending the value again"
  private let valueWent = "A write of the value went before that and the field did not show it, so read the field before sending the value again"
  /// The way on that a read-only value names for a control that takes typing.
  private let byKeys = "Where it takes typing, send the value with method event, which selects what the field holds and types over it; a type would add to it"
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
  /// value write follows, and where that one is refused the refusal says that input went: by its flag, and in its
  /// sentence, which says what went and no longer that nothing was written.
  func testASelectionThatWasWrittenAndDidNotCoverTheTextCountsAsSent() throws {
    mac.selectionResult = notCovered
    mac.setResult = .notSettable("AXValue")
    let e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } })
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") || $0.hasPrefix("set ") },
                   ["replace-selection area Boarding at nine", "set area Boarding at nine"], "the value write follows")
    XCTAssertEqual(e.extra["reason"] as? String, "not_settable")
    XCTAssertEqual(sent(e), true, "the selection write went")
    XCTAssertEqual(e.retryable, false)
    XCTAssertEqual(e.detail, "the element refused the value (AXValue is not settable). \(selectionWent). \(byKeys)")
    XCTAssertFalse(e.detail.contains("nothing was written"), e.detail)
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
    XCTAssertEqual(nothing.detail, "the element refused the value (AXValue is not settable); nothing was written. \(byKeys)", "nothing went, and the sentence says so as before")
  }

  /// A value that the control refuses after an earlier way of the same act says what went, where it said that
  /// nothing was written: a value that is read-only, and one the element does not take. The reason and the flag
  /// stay. A selection that the app answered with ok and that left the text as it was is a write of the value that
  /// went, and is said as one. A value that the app did not answer for is not refused by the control, and its
  /// sentence is not this rule's.
  func testAValueRefusedAfterAnEarlierWayWentSaysWhatWent() throws {
    let rows: [(name: String, value: AXOutcome, reason: String, begins: String, ends: String)] = [
      ("read-only", .notSettable("AXValue"), "not_settable", "the element refused the value (AXValue is not settable)", ". \(byKeys)"),
      ("not taken", .unsupported("AXError -25205"), "unsupported_action", "the element refused the value (AXError -25205)", ". Use another target or value, or key events"),
    ]
    for row in rows {
      // The selection was answered and does not cover the text.
      setUp()
      mac.selectionResult = notCovered
      mac.setResult = row.value
      var e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } }, row.name)
      XCTAssertEqual(e.detail, "\(row.begins). \(selectionWent)\(row.ends)", row.name)
      XCTAssertEqual(e.extra["reason"] as? String, row.reason, row.name)
      XCTAssertEqual(e.retryable, false, row.name)
      XCTAssertEqual(sent(e), true, row.name)
      // The text went through the selection, the app answered ok, and the view holds what it held.
      setUp()
      mac.selectionResult = .ok
      mac.ignoresSelectionWrite = true
      mac.setResult = row.value
      e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } }, row.name)
      XCTAssertEqual(e.detail, "\(row.begins). \(valueWent)\(row.ends)", row.name)
      XCTAssertEqual(e.extra["reason"] as? String, row.reason, row.name)
      XCTAssertEqual(e.retryable, false, row.name)
      XCTAssertEqual(sent(e), true, row.name)
      XCTAssertEqual(mac.values["area"], "Draft", row.name)
      // Nothing went before it: the sentence is the one it was.
      setUp()
      mac.selectionResult = .unsupported("the selection is not settable")
      mac.setResult = row.value
      e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } }, row.name)
      XCTAssertFalse(e.detail.contains("went before that"), "\(row.name): \(e.detail)")
      XCTAssertTrue(e.detail.hasPrefix(row.begins + "; nothing was written"), "\(row.name): \(e.detail)")
      XCTAssertEqual(sent(e), false, row.name)
    }
    // A value that the app did not answer for, after either write that went before it: the sentence that says what
    // was sent is left as it is, and may be sent again.
    for answeredOk in [false, true] {
      setUp()
      mac.selectionResult = answeredOk ? .ok : notCovered
      mac.ignoresSelectionWrite = answeredOk
      mac.setResult = .settableUnknown("AXValue", AXCode.cannotComplete)
      let e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine"; $0.method = .ax } })
      XCTAssertTrue(e.detail.hasPrefix("the value was not written (macOS did not say whether AXValue is settable: AXError -25204); "), e.detail)
      XCTAssertFalse(e.detail.contains("went before that"), e.detail)
      XCTAssertEqual(e.extra["reason"] as? String, "settable_unknown")
      XCTAssertEqual(e.retryable, true)
      XCTAssertEqual(sent(e), true)
    }
    // The clause that gives way, by itself. A refusal with no such clause keeps its words, and what went follows.
    let reworded = Runner<FakeMac>.refusedAfter(selectionWent, ScreenError(.failed, "the element refused the value (read-only); nothing was written. Send keys", retryable: false, extra: ["reason": "not_settable"]))
    XCTAssertEqual(reworded, ScreenError(.failed, "the element refused the value (read-only). \(selectionWent). Send keys", retryable: false, extra: ["reason": "not_settable"]))
    XCTAssertEqual(Runner<FakeMac>.refusedAfter(valueWent, ScreenError(.timeout, "the value did not return", extra: ["reason": "delivery_unknown"])).detail,
                   "the value did not return. \(valueWent)")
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
