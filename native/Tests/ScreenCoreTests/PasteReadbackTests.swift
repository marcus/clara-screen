import CoreGraphics
import XCTest
@testable import ScreenCore

/// A text that goes into a field by Edit > Paste is read back as a typed one is: the act is ok only where the field
/// holds what it held with the text in it. What an app pastes is what the pasteboard holds when the app reads it,
/// so a field that merely changed says nothing about the text. The fake platform keeps the text staged while the
/// act looks at its field (`stagedText`), as the helper does, and says whether the app has answered the press
/// (`pasteAnswered`). All strings are synthetic.
final class PasteReadbackTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  /// Text a `type` pastes on its own: it holds an @.
  let address = "ada@harbour.example"
  /// What was on the pasteboard in place of the text when the app read it.
  let copied = "a line somebody copied"
  let mismatch = "Edit > Paste was pressed and the field changed, but not to what it held with the text in it"

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Log", value: "", frame: CGRect(x: 150, y: 260, width: 300, height: 120))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    // The clock moves with the pauses the runner takes and with nothing else, so a wait is as long on a busy Mac.
    runner.clock = { [unowned self] in self.mac.elapsedPause }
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
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  /// Every time text was handed to the platform to be staged on the pasteboard and pasted.
  private var pastes: [String] { mac.log.filter { $0.hasPrefix("paste ") } }
  private var keysPosted: String {
    mac.posted.compactMap { e -> String? in if case .key(let k) = e, k.down { return k.unicode }; return nil }.joined()
  }
  /// Whether anything went that submits: the field's confirm action, or a Return.
  private var submitted: Bool {
    mac.log.contains { $0.hasSuffix(" AXConfirm") } || mac.posted.contains { e in
      if case .key(let k) = e { return k.keyCode == 36 || k.keyCode == 76 }
      return false
    }
  }
  /// Whether anything was written through the field's selection after the paste, to put the field right.
  private var repaired: Bool {
    guard let pasted = mac.log.lastIndex(where: { $0.hasPrefix("paste ") }) else { return false }
    return mac.log[pasted...].contains { $0.hasPrefix("replace-selection ") }
  }

  /// The ways a `type` comes to its paste: into a field named by ref or into whatever has the keyboard, with the
  /// window where it is or in front.
  private enum Way: String, CaseIterable {
    case byRef = "by ref", untargeted = "with no target", inFrontByRef = "in front by ref", inFront = "in front with no target"
    var foreground: Bool { self == .inFrontByRef || self == .inFront }
    var targeted: Bool { self == .byRef || self == .inFrontByRef }
    /// A confirm is asked of a field named by ref and of nothing else.
    static let byRefs: [Way] = [.byRef, .inFrontByRef]
  }
  /// A fresh window whose one-line field holds `held` and is what the app names as its keyboard focus.
  private func window(holding held: String, in field: String = "field") {
    setUp()
    mac.values = [field: held]
    mac.focused = field
  }
  private func send(_ way: Way, _ text: String, into field: String = "field", confirm: Bool = false) throws -> JSON {
    if way.foreground {
      try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    }
    return try act(.type, way.targeted ? ref(field) : nil) {
      $0.text = text; $0.confirm = confirm
      if way.foreground { $0.method = .foreground }
    }
  }
  func testNonblankPasteIntoAnAreaThatStillReadsBlankStopsWithoutReplay() throws {
    for way in Way.allCases {
      for before in ["", " ", "  \n"] {
        window(holding: before, in: "area")
        mac.onPaste = { _ in "Edit > Paste" }
        let failure = try XCTUnwrap(error { try self.send(way, self.address, into: "area") })
        XCTAssertEqual(failure.code, .failed)
        XCTAssertEqual(failure.retryable, false)
        XCTAssertEqual(failure.extra["reason"] as? String, "delivery_unknown")
        XCTAssertEqual(failure.extra["fallback"] as? String, "paste")
        XCTAssertTrue(failure.detail.contains("still reads as blank"))
        XCTAssertFalse(failure.detail.contains(address))
        XCTAssertEqual(pastes.count, 1)
        XCTAssertTrue(mac.posted.isEmpty)
        XCTAssertFalse(repaired)
        XCTAssertFalse(submitted)
      }
    }
    window(holding: " ", in: "area")
    mac.onPaste = { _ in "Edit > Paste" }
    let failed = try XCTUnwrap(error { try self.send(.byRef, self.address, into: "area", confirm: true) })
    XCTAssertTrue(failed.detail.contains("nothing was submitted"))
    XCTAssertFalse(submitted)
    window(holding: " ", in: "area")
    lateApp(takes: 3, in: "area")
    XCTAssertEqual(try send(.byRef, address, into: "area")["effect"] as? String, "changed")
    XCTAssertEqual(pastes.count, 1)
  }

  /// An app that is pressed and takes the pasteboard only later: at the `takes`th pause of the act's wait after the
  /// press it takes what the pasteboard holds then, the text while that is still staged and what was on the
  /// pasteboard before once it is put back. Its field shows what it took at the `shows`th pause.
  private func lateApp(takes: Int, shows: Int? = nil, in field: String = "field") {
    var pressed = false, pauses = 0, taken: String?
    mac.onPaste = { _ in pressed = true; return "Edit > Paste" }
    mac.onPause = { [unowned self] in
      guard pressed else { return }
      pauses += 1
      if pauses == takes { taken = self.mac.stagedText ?? self.copied }
      if pauses == shows ?? takes, let taken { self.mac.values[field, default: ""] += taken }
    }
  }
  /// The pauses of the wait for a paste to show, from the press on.
  private func looksSince(_ atPress: Int) -> Int { mac.paused.dropFirst(atPress).filter { $0 == 0.05 }.count }

  // MARK: the rule

  func testOneLookSetsTheFieldAgainstWhatItHeldAndTheText() {
    typealias R = Runner<FakeMac>
    XCTAssertEqual(R.pasteRead(before: "", text: address, now: nil), .unread)
    XCTAssertEqual(R.pasteRead(before: "", text: address, now: ""), .asBefore)
    XCTAssertEqual(R.pasteRead(before: "", text: address, now: address), .holds)
    XCTAssertEqual(R.pasteRead(before: "", text: address, now: copied), .other(now: copied, .differs))
    XCTAssertEqual(R.pasteRead(before: "", text: address, now: address + " "), .other(now: address + " ", .differs))
    // A field that held text: the text went in at the caret, wherever that was, or over what was selected.
    XCTAssertEqual(R.pasteRead(before: "Dock: ", text: address, now: "Dock: "), .asBefore)
    XCTAssertEqual(R.pasteRead(before: "Dock: ", text: address, now: "Dock: " + address), .holds)
    XCTAssertEqual(R.pasteRead(before: "Dock: ", text: address, now: address + "Dock: "), .holds)
    XCTAssertEqual(R.pasteRead(before: "Dock: ", text: address, now: address), .holds)
    // It changed, and the text does not account for the change.
    XCTAssertEqual(R.pasteRead(before: "Dock: ", text: address, now: "Dock: x1"), .other(now: "Dock: x1", .lost(atMost: 6 + address.count)))
    XCTAssertEqual(R.pasteRead(before: "Dock: ", text: address, now: "Dock: " + copied),
                   .other(now: "Dock: " + copied, .grew(atMost: 6 + address.count)))
    XCTAssertEqual(R.pasteRead(before: "Dock: ", text: address, now: ""), .other(now: "", .lost(atMost: 6 + address.count)))
  }

  func testAnActionIsAnsweredOnceItsCallCameBackWithAnAnswer() {
    XCTAssertFalse(AXCode.answered(nil), "the call is still out")
    XCTAssertFalse(AXCode.answered(AXCode.cannotComplete), "the app did not answer in the time a call is given")
    XCTAssertTrue(AXCode.answered(AXCode.success))
    // Any other error is an answer: the app is not holding the action.
    for code in [AXCode.failure, AXCode.actionUnsupported, AXCode.invalidUIElement, AXCode.apiDisabled] {
      XCTAssertTrue(AXCode.answered(code), "AXError \(code)")
    }
  }

  // MARK: a `type` that is pasted

  func testAPastedTextIsOkWhereTheFieldHoldsWhatItHeldWithTheTextIn() throws {
    for way in Way.allCases {
      for (held, lands) in [("", address), ("Dock: ", "Dock: " + address), ("Old", address)] {
        let what = "\(way.rawValue), a field that held \"\(held)\""
        window(holding: held)
        mac.onPaste = { [unowned self] _ in self.mac.values["field"] = lands; return "Edit > Paste" }
        let r = try send(way, address)
        XCTAssertEqual(r["effect"] as? String, "changed", what)
        XCTAssertEqual(r["fallback"] as? String, "paste", what)
        XCTAssertEqual(r["menu_item"] as? String, "Edit > Paste", what)
        XCTAssertEqual(r["input_sent"] as? Bool, true, what)
        XCTAssertEqual(pastes, ["paste \(address)"], what)
        XCTAssertEqual(keysPosted, "", what)
      }
    }
  }

  /// What the app pasted is not the text: somebody copied between the staging and the app's read, or the app read
  /// the pasteboard after it was put back. The field changed, and that is all it says.
  func testAPastedTextThatLeftSomethingElseIsAMismatchAndNeverOk() {
    for way in Way.allCases {
      let what = way.rawValue
      window(holding: "")
      mac.pasteRestoration = "skippedChanged"   // their copy is on the pasteboard, and stays there
      mac.onPaste = { [unowned self] _ in self.mac.values["field"] = self.copied; return "Edit > Paste" }
      let e = error { try self.send(way, self.address) }
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch", what)
      XCTAssertEqual(e?.extra["fallback"] as? String, "paste", what)
      XCTAssertEqual(e?.extra["expected_length"] as? Int, address.count, what)
      XCTAssertEqual(e?.extra["actual_length"] as? Int, copied.count, what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
      XCTAssertEqual(e?.extra["restoration"] as? String, "skippedChanged", what)
      XCTAssertEqual(e?.detail, "\(mismatch) (\(copied.count) chars now, \(address.count) in the text); the clipboard did not hold the text when the app read it, or the field rewrote what was pasted, so read the field before sending anything more", what)
      XCTAssertEqual(pastes, ["paste \(address)"], what)
      XCTAssertEqual(keysPosted, "", "no key follows a paste that was pressed: \(what)")
      XCTAssertEqual(mac.values["field"], copied, "and nothing puts the field right: \(what)")
      XCTAssertFalse(repaired, what)
    }
  }

  func testNothingIsSubmittedOnAPasteThatLeftSomethingElse() throws {
    // By the field's own confirm action, and by Return where it has none.
    for confirms in [["AXConfirm"], [String]()] {
      for way in Way.byRefs {
        let what = "\(way.rawValue), \(confirms.first ?? "Return")"
        window(holding: "")
        mac.nodes["field"]!.actions = confirms
        mac.onPaste = { [unowned self] _ in self.mac.values["field"] = self.copied; return "Edit > Paste" }
        let e = error { try self.send(way, self.address, confirm: true) }
        XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch", what)
        XCTAssertEqual(e?.retryable, false, what)
        XCTAssertTrue(e?.detail.hasPrefix("nothing was submitted: \(mismatch) (") == true, "\(what): \(e?.detail ?? "ok")")
        XCTAssertFalse(e?.detail.contains(copied) ?? true, "what the field holds is never in the sentence: \(what)")
        XCTAssertFalse(submitted, what)
      }
    }
    // The same act is submitted where the paste left the text.
    for way in Way.byRefs {
      window(holding: "")
      mac.nodes["field"]!.actions = ["AXConfirm"]
      mac.onPaste = { [unowned self] text in self.mac.values["field"] = text; return "Edit > Paste" }
      let r = try send(way, address, confirm: true)
      XCTAssertEqual(r["confirmed"] as? String, "ax_confirm", way.rawValue)
      XCTAssertTrue(mac.log.contains("perform field AXConfirm"), way.rawValue)
    }
  }

  /// A field that held text must hold it with the text in it. That is asked of a text area too, which need not
  /// repeat what is typed into it: a paste puts its text in whole or not at all.
  func testAFieldThatHeldTextMustHoldItWithTheTextIn() throws {
    for field in ["field", "area"] {
      for left in ["x1", copied] {
        let what = "\(field), the app pasted \"\(left)\""
        window(holding: "Dock: ", in: field)
        mac.onPaste = { [unowned self] _ in self.mac.values[field, default: ""] += left; return "Edit > Paste" }
        let e = error { try self.send(.byRef, self.address, into: field) }
        XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch", what)
        XCTAssertEqual(e?.extra["fallback"] as? String, "paste", what)
        XCTAssertEqual(e?.retryable, false, what)
        XCTAssertEqual(e?.extra["expected_length"] as? Int, 6 + address.count, "the most it can hold: what it held and the text: \(what)")
        XCTAssertEqual(e?.extra["actual_length"] as? Int, 6 + left.count, what)
        XCTAssertEqual(e?.extra["typed_length"] as? Int, address.count, what)
        XCTAssertTrue(e?.detail.hasPrefix("\(mismatch) (\(6 + left.count) chars now, \(address.count) in the text)") == true, "\(what): \(e?.detail ?? "ok")")
        XCTAssertFalse(e?.detail.contains("Dock") ?? true, "what the field holds is never in the sentence: \(what)")
        XCTAssertEqual(keysPosted, "", what)
      }
      window(holding: "Dock: ", in: field)
      mac.onPaste = { [unowned self] text in self.mac.values[field, default: ""] += text; return "Edit > Paste" }
      XCTAssertEqual(try send(.byRef, address, into: field)["effect"] as? String, "changed", field)
    }
  }

  // MARK: the pasteboard while the act looks at its field

  /// An app reads the pasteboard when it gets to the paste, which can be a moment after its press was answered.
  /// The text is still there: the pasteboard is put back once the act has looked at its field, not before.
  func testAnAppThatReadsThePasteboardAMomentLateFindsTheTextThere() throws {
    for way in Way.allCases {
      window(holding: "")
      lateApp(takes: 3)
      let r = try send(way, address)
      XCTAssertEqual(r["effect"] as? String, "changed", way.rawValue)
      XCTAssertEqual(mac.values["field"], address, way.rawValue)
      XCTAssertEqual(keysPosted, "", way.rawValue)
    }
  }

  /// The text is staged for the first half second of the wait and no longer. With looks that take a fifth of a
  /// second each, that part ends after two pauses, and the looks that are left come once the pasteboard is put back.
  func testTheTextIsStagedForHalfASecondOfTheWaitAndTheRestComesAfter() throws {
    func slowLooks() {
      var at = 0.0
      runner.clock = { at += 0.2; return at }
    }
    // What the wait looks like: two pauses staged, ten in all, and the miss a field that reads as before is.
    window(holding: "")
    slowLooks()
    var atPress = 0, staged = -1
    mac.onPaste = { [unowned self] _ in atPress = self.mac.paused.count; return "Edit > Paste" }
    mac.pasteAnswered = { [unowned self] in staged = self.looksSince(atPress); return true }
    let unshown = error { try self.send(.byRef, self.address) }
    XCTAssertEqual(unshown?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertTrue(unshown?.detail.hasPrefix("Edit > Paste was pressed and the field reads as it did before") == true, unshown?.detail ?? "ok")
    XCTAssertEqual(staged, 2, "no look begins with the text staged once half a second has passed")
    XCTAssertEqual(looksSince(atPress), 10, "the looks that are left come once the pasteboard is put back")
    // On a clock that does not move the count ends the staged part: ten pauses, and none after.
    window(holding: "")
    runner.clock = { 7 }
    mac.onPaste = { [unowned self] _ in atPress = self.mac.paused.count; return "Edit > Paste" }
    mac.pasteAnswered = { [unowned self] in staged = self.looksSince(atPress); return true }
    _ = error { try self.send(.byRef, self.address) }
    XCTAssertEqual(staged, 10)
    XCTAssertEqual(looksSince(atPress), 10)

    // An app that takes the pasteboard in the staged part gets the text.
    window(holding: "")
    slowLooks()
    lateApp(takes: 2)
    XCTAssertEqual(try send(.byRef, address)["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], address)
    // One whose field shows only later what it took in time is seen by the looks that are left.
    window(holding: "")
    slowLooks()
    lateApp(takes: 1, shows: 6)
    XCTAssertEqual(try send(.byRef, address)["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], address)
    // One that takes the pasteboard after it was put back pastes what was on it before. That is never ok.
    for confirm in [false, true] {
      window(holding: "")
      mac.nodes["field"]!.actions = ["AXConfirm"]
      slowLooks()
      lateApp(takes: 5)
      let late = error { try self.send(.byRef, self.address, confirm: confirm) }
      XCTAssertEqual(late?.extra["reason"] as? String, "value_mismatch", "confirm \(confirm)")
      XCTAssertEqual(late?.extra["fallback"] as? String, "paste", "confirm \(confirm)")
      XCTAssertEqual(mac.values["field"], copied, "confirm \(confirm)")
      XCTAssertFalse(submitted, "confirm \(confirm)")
    }
  }

  // MARK: a press the app has not answered

  /// The app had not answered the press when the look at the field was over, and the text is not in the field. It
  /// may take the press yet, and would paste what the pasteboard holds by then. Nothing more is sent, nothing is
  /// submitted, and the refusal says what is so.
  func testAPressTheAppHasNotAnsweredEndsTheActWhereTheTextDoesNotShow() throws {
    let rest = ", nor did the field show the text; a paste that comes late pastes what the clipboard holds then, so read the field before anything else"
    for way in Way.allCases {
      for restored in [true, false] {
        for confirm in way.targeted ? [true, false] : [false] {
          let what = "\(way.rawValue), \(restored ? "put back" : "not put back"), confirm \(confirm)"
          window(holding: "")
          mac.nodes["field"]!.actions = ["AXConfirm"]
          mac.pasteRestoration = restored ? "restored" : "skippedChanged"
          mac.pasteAnswered = { false }
          mac.onPaste = { _ in "Edit > Paste" }
          let e = error { try self.send(way, self.address, confirm: confirm) }
          XCTAssertEqual(e?.code, .failed, what)
          XCTAssertEqual(e?.retryable, false, what)
          XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", what)
          XCTAssertEqual(e?.extra["fallback"] as? String, "paste", what)
          XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
          let when = restored ? "when the clipboard was put back" : "when the wait for it was over"
          let sentence = "Edit > Paste was pressed, and Target had not answered it \(when)\(rest)"
          XCTAssertEqual(e?.detail, confirm ? "nothing was submitted: \(sentence)" : sentence, what)
          XCTAssertFalse(submitted, what)
          XCTAssertEqual(keysPosted, "", what)
          XCTAssertEqual(pastes, ["paste \(address)"], what)
        }
      }
    }
    // So it is where the field changed to something else: the press that is still out is what the caller must know.
    window(holding: "")
    mac.pasteAnswered = { false }
    mac.onPaste = { [unowned self] _ in self.mac.values["field"] = self.copied; return "Edit > Paste" }
    let other = error { try self.send(.byRef, self.address) }
    XCTAssertEqual(other?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertTrue(other?.detail.hasSuffix(rest) == true, other?.detail ?? "ok")
    // The text is in the field: the paste has landed, whatever became of the call that pressed it.
    window(holding: "")
    mac.pasteAnswered = { false }
    mac.onPaste = { [unowned self] text in self.mac.values["field"] = text; return "Edit > Paste" }
    XCTAssertEqual(try send(.byRef, address)["effect"] as? String, "changed")
  }

  /// A press that has come back by the end of the look counts as answered: the app is asked after the look, not
  /// before it. What is left is a paste that did not show, which is the miss it was before.
  func testAPressThatCameBackWhileTheActLookedCountsAsAnswered() {
    window(holding: "")
    var pressed = false, back = false
    mac.onPaste = { _ in pressed = true; return "Edit > Paste" }
    mac.onPause = { if pressed { back = true } }
    mac.pasteAnswered = { back }
    let e = error { try self.send(.byRef, self.address) }
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.detail, "Edit > Paste was pressed and the field reads as it did before: the text went somewhere else or was not taken; read the window, and send it again with method event only if the text is nowhere in it")
  }

  /// A field that could not be read before the paste says nothing after it, and is not waited for. A press that
  /// its app has not answered is still not taken for a paste.
  func testAFieldThatCouldNotBeReadIsNotWaitedFor() throws {
    window(holding: "")
    mac.values = [:]
    var looks = -1
    mac.onPaste = { _ in "Edit > Paste" }
    mac.pasteAnswered = { [unowned self] in looks = self.mac.paused.filter { $0 == 0.05 }.count; return true }
    let before = mac.paused.filter { $0 == 0.05 }.count
    let r = try send(.byRef, address)
    XCTAssertEqual(r["fallback"] as? String, "paste")
    XCTAssertEqual(r["menu_item"] as? String, "Edit > Paste")
    XCTAssertEqual(keysPosted, "")
    XCTAssertGreaterThanOrEqual(looks, before, "the act asked whether the press was answered")
    XCTAssertLessThanOrEqual(looks - before, 1, "and did not wait for the field first")
    window(holding: "")
    mac.values = [:]
    mac.pasteAnswered = { false }
    mac.onPaste = { _ in "Edit > Paste" }
    let e = error { try self.send(.byRef, self.address) }
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertTrue(e?.detail.hasPrefix("Edit > Paste was pressed, and Target had not answered it") == true, e?.detail ?? "ok")
  }

  // MARK: a value that is pasted

  /// A field that answers ok to a value write and keeps what it held, so that the value goes in by the keyboard
  /// way, which pastes under method auto. The app names the field as its keyboard focus and has a Select All.
  private func valueField(holding held: String) {
    window(holding: held)
    mac.ignoreSetValue = true
    mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")]
  }
  private func set(_ text: String, confirm: Bool = false) throws -> JSON {
    try act(.setValue, ref("field")) { $0.text = text; $0.confirm = confirm }
  }

  func testAPastedValueIsReadWithTheTextStillOnThePasteboard() throws {
    // The app takes the pasteboard a moment after the press: the text is there.
    valueField(holding: "")
    lateApp(takes: 3)
    let r = try set("Window seat")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["fallback"] as? String, "paste")
    XCTAssertEqual(r["menu_item"] as? String, "Edit > Paste")
    XCTAssertEqual(mac.values["field"], "Window seat")
    XCTAssertEqual(keysPosted, "")
    XCTAssertFalse(repaired)
    // The staged part of the wait ends after half a second here too, and the wait is ten pauses in all, as before.
    valueField(holding: "")
    var at = 0.0
    runner.clock = { at += 0.2; return at }
    var atPress = 0, staged = -1
    mac.onPaste = { [unowned self] _ in atPress = self.mac.paused.count; return "Edit > Paste" }
    mac.pasteAnswered = { [unowned self] in staged = self.looksSince(atPress); return true }
    let unshown = error { try self.set("Window seat") }
    XCTAssertEqual(unshown?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(staged, 2)
    XCTAssertEqual(looksSince(atPress), 10)
  }

  /// A value whose paste the app had not answered is not put right by another write, and nothing is submitted: the
  /// paste may come yet, on top of whatever is written. The refusal names the Select All that went before it.
  func testAValueWhosePasteTheAppHasNotAnsweredIsNotPutRight() throws {
    let unanswered = "Edit > Paste was pressed, and Target had not answered it when the clipboard was put back, nor did the field show the text; a paste that comes late pastes what the clipboard holds then, so read the field before anything else"
    // The paste left part of the value, which a write through the field's selection would put right.
    func partPasted(answered: Bool, holding held: String) {
      valueField(holding: held)
      mac.nodes["field"]!.actions = ["AXPress", "AXConfirm"]
      mac.pasteRestoration = "restored"
      mac.pasteAnswered = { answered }
      mac.onPaste = { [unowned self] _ in
        self.mac.values["field"] = "Window"
        self.mac.selectionResult = .ok   // from here on, so that the value comes to the paste first
        return "Edit > Paste"
      }
    }
    for confirm in [false, true] {
      partPasted(answered: false, holding: "")
      let e = error { try self.set("Window seat", confirm: confirm) }
      XCTAssertEqual(e?.code, .failed, "confirm \(confirm)")
      XCTAssertEqual(e?.retryable, false, "confirm \(confirm)")
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", "confirm \(confirm)")
      XCTAssertEqual(e?.extra["fallback"] as? String, "paste", "confirm \(confirm)")
      XCTAssertEqual(e?.extra["restoration"] as? String, "restored", "confirm \(confirm)")
      XCTAssertEqual(e?.detail, confirm ? "nothing was submitted: \(unanswered)" : unanswered, "confirm \(confirm)")
      XCTAssertFalse(repaired, "confirm \(confirm)")
      XCTAssertFalse(submitted, "confirm \(confirm)")
      XCTAssertEqual(keysPosted, "", "confirm \(confirm)")
      XCTAssertEqual(mac.values["field"], "Window", "confirm \(confirm)")
    }
    // What the field held was selected first, and the refusal says so.
    partPasted(answered: false, holding: "Ferry ticket")
    let selected = error { try self.set("Window seat") }
    XCTAssertEqual(selected?.detail, unanswered + "; Select All was pressed first, so what it selected was replaced by what followed or is still selected")
    XCTAssertFalse(repaired)
    // An app that answered the press is not holding it: the field is put right as before.
    partPasted(answered: true, holding: "")
    let r = try set("Window seat")
    XCTAssertEqual(r["repaired"] as? Bool, true)
    XCTAssertTrue(repaired)
    XCTAssertEqual(mac.values["field"], "Window seat")
  }
}
