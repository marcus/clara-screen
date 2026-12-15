import CoreGraphics
import XCTest
@testable import ScreenCore

/// A `type` pastes a text that keys do not carry safely: one with an @ or a letter outside ASCII. Where the
/// pasteboard itself holds that paste back, nothing is staged and nothing is pressed, the platform says that the
/// pasteboard is as it was (`restoration: "unchanged"`), and the keys carry the text. The platform says so of a
/// pasteboard that holds an item marked transient or concealed and of one that another clipboard call is using.
/// Such a text is read back as a pasted one is: the field must hold what it held with the text in it, in a text
/// area that already held text and where the text was sent with no target too. The fake platform answers a paste
/// with nothing pressed and with the status a test gives it. All strings are synthetic.
final class PasteHeldBackTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  /// Text a `type` pastes on its own: it holds a letter outside ASCII, straight quotes and an @.
  let text = "Zo\u{00EB} sent \"hi\" to ada@harbour.example"
  /// What a refusal adds to its sentence when the keys changed the field and it does not hold the text.
  let typedNotPasted = "; the text was typed and not pasted, because the clipboard could not be used for the paste and was left as it was: a paste puts the text in whole, which helps where keys were lost or altered on the way and not where the field rewrites what it is given"
  /// What an app can make of a key: it loses a letter outside ASCII, or it turns a straight quote into a curled one.
  let rewrites: [(name: String, takes: (String) -> String)] = [
    ("drops a letter outside ASCII", { $0.allSatisfy(\.isASCII) ? $0 : "" }),
    ("curls a quote", { $0 == "\"" ? "\u{201C}" : $0 }),
  ]

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Log", value: "", frame: CGRect(x: 150, y: 260, width: 300, height: 120))
    mac.nodes["area"]!.actions = ["AXConfirm"]
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Search", value: "", frame: CGRect(x: 150, y: 120, width: 200, height: 24))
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

  /// The ways a `type` comes to its paste: into a field named by ref or into whatever has the keyboard, with the
  /// window where it is or in front.
  private enum Way: String, CaseIterable {
    case byRef = "by ref", untargeted = "with no target", inFrontByRef = "in front by ref", inFront = "in front with no target"
    var foreground: Bool { self == .inFrontByRef || self == .inFront }
    var targeted: Bool { self == .byRef || self == .inFrontByRef }
  }
  /// A fresh window whose `field` holds `held` and is what the app names as its keyboard focus. The pasteboard
  /// holds every paste back: nothing is pressed, and the platform says `status` of the pasteboard. `takes` is what
  /// the app makes of each key.
  private func heldBack(in field: String = "area", holding held: String = "Log: ", status: String? = "unchanged",
                        takes: @escaping (String) -> String = { $0 }) {
    setUp()
    mac.values[field] = held
    mac.focused = field
    mac.onPaste = nil
    mac.pasteRestoration = status
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, let s = k.unicode { self.mac.values[field, default: ""] += takes(s) }
    }
  }
  private func send(_ way: Way, into field: String = "area", confirm: Bool = false) throws -> JSON {
    if way.foreground {
      try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    }
    return try act(.type, way.targeted ? ref(field) : nil) {
      $0.text = self.text; $0.confirm = confirm
      if way.foreground { $0.method = .foreground }
    }
  }
  /// The refusal for keys that changed the field to something that is not what it held with the text in it, as
  /// an act whose paste the pasteboard held back gives it.
  private func assertRefusedAsTyped(_ e: ScreenError?, _ what: String, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(e?.code, .failed, what, file: file, line: line)
    XCTAssertEqual(e?.retryable, false, what, file: file, line: line)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch", what, file: file, line: line)
    XCTAssertEqual(e?.extra["restoration"] as? String, "unchanged", what, file: file, line: line)
    XCTAssertEqual(e?.extra["typed_length"] as? Int, text.count, what, file: file, line: line)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what, file: file, line: line)
    XCTAssertNil(e?.extra["paste_withheld"], "no policy kept this paste out: \(what)", file: file, line: line)
    XCTAssertNil(e?.extra["fallback"], "no paste was pressed: \(what)", file: file, line: line)
    XCTAssertTrue(e?.detail.hasPrefix("the field changed and does not hold the typed text") == true, "\(what): \(e?.detail ?? "ok")", file: file, line: line)
    XCTAssertTrue(e?.detail.hasSuffix(typedNotPasted) == true, "\(what): \(e?.detail ?? "ok")", file: file, line: line)
    XCTAssertFalse(e?.detail.contains("harbour") ?? true, "the text is never in the sentence: \(what)", file: file, line: line)
    XCTAssertEqual(pastes, ["paste \(text)"], "the paste was tried once: \(what)", file: file, line: line)
    XCTAssertEqual(keysPosted, text, "and the keys carried the text: \(what)", file: file, line: line)
  }

  // MARK: a text the keys changed on the way

  /// A text area that already holds text is read back for how much it grew and no more, since it need not repeat
  /// what is typed into it. A text the keys carry because the pasteboard held its paste back is held to more: what
  /// the area holds now must be what it held with the text in it, as after the paste the same act makes while the
  /// pasteboard can be used.
  func testATextAreaThatHeldTextMustHoldATextWhosePasteThePasteboardHeldBack() {
    for rewrite in rewrites {
      for way in Way.allCases {
        let what = "\(rewrite.name), \(way.rawValue)"
        heldBack(takes: rewrite.takes)
        let e = error { try self.send(way) }
        assertRefusedAsTyped(e, what)
        XCTAssertNotEqual(mac.values["area"], "Log: " + text, what)
      }
    }
  }

  /// Text sent with no target goes to whatever has the keyboard, and is read back there with no role to go by: a
  /// one-line field is held to how much it grew too. Not where the pasteboard held the paste back.
  func testTextWithNoTargetIsHeldToTheWholeTextInAOneLineFieldToo() {
    for rewrite in rewrites {
      for way in [Way.untargeted, .inFront] {
        let what = "\(rewrite.name), \(way.rawValue)"
        heldBack(in: "field", holding: "Pier 9, ", takes: rewrite.takes)
        let e = error { try self.send(way, into: "field") }
        assertRefusedAsTyped(e, what)
        XCTAssertNotEqual(mac.values["field"], "Pier 9, " + text, what)
      }
    }
  }

  /// With `confirm` nothing is submitted on such a text: not by the area's own confirm action, and not by a Return
  /// where it has none.
  func testNothingIsSubmittedOnATextTheKeysChangedWhereThePasteWasHeldBack() {
    for rewrite in rewrites {
      for (confirms, ways) in [(["AXConfirm"], [Way.byRef, .inFrontByRef]), ([String](), [Way.byRef])] {
        for way in ways {
          let what = "\(rewrite.name), \(way.rawValue), \(confirms.first ?? "Return")"
          heldBack(takes: rewrite.takes)
          mac.nodes["area"]!.actions = confirms
          if confirms.isEmpty { mac.states["area"] = AXState(focused: true) }   // the Return goes to a field that reads as focused
          let e = error { try self.send(way, confirm: true) }
          assertRefusedAsTyped(e, what)
          XCTAssertFalse(submitted, what)
        }
      }
    }
  }

  // MARK: where the app names another element by the time the keys have gone

  /// The app moves its keyboard focus to `other` once `after` keys have gone to `field`: the keys that follow go
  /// to `other`.
  private func keyboardMovesOn(after: Int, from field: String = "area") {
    mac.values["other"] = ""
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      if downs == after { self.mac.focused = "other" }
      self.mac.values[downs < after ? field : "other", default: ""] += s
      downs += 1
    }
  }
  private var searchField: String { Runner<FakeMac>.called(mac.nodes["other"]!) }

  /// Text with no target is read back where the app still names the element it named before the keys. A paste is
  /// read back on that element whatever the app names afterwards, so a text whose paste the pasteboard held back
  /// is too. The keyboard went on to another field after the fourth key, and the area holds the start of the text.
  func testTextWithNoTargetIsReadWhereTheKeyboardWasBeforeTheKeys() {
    for way in [Way.untargeted, .inFront] {
      let what = way.rawValue
      heldBack()
      keyboardMovesOn(after: 4)
      let e = error { try self.send(way) }
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch", what)
      XCTAssertEqual(e?.extra["restoration"] as? String, "unchanged", what)
      XCTAssertEqual(e?.extra["typed_length"] as? Int, text.count, what)
      XCTAssertEqual(e?.extra["actual_length"] as? Int, 9, what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
      XCTAssertNil(e?.extra["paste_withheld"], what)
      XCTAssertEqual(e?.detail, "the field changed and does not hold the typed text (9 chars now, \(text.count) typed); Target now has its keyboard focus on \(searchField), so part of the text may have gone there; read the window before typing again" + typedNotPasted, what)
      XCTAssertFalse(e?.detail.contains("harbour") ?? true, "the text is never in the sentence: \(what)")
      XCTAssertEqual(mac.values["area"], "Log: Zo\u{00EB} ", what)
      XCTAssertEqual(keysPosted, text, what)
      XCTAssertFalse(submitted, what)
    }
  }

  /// The keyboard had left the one-line field before the first key came: the field reads as it did, and all of
  /// the text went to the other element. A paste that does not show in a one-line field is refused, and so are
  /// these keys, with where the keyboard is now.
  func testAOneLineFieldThatReadsAsBeforeIsAMissWhenTheAppNamesAnotherElementByNow() {
    for way in [Way.untargeted, .inFront] {
      let what = way.rawValue
      heldBack(in: "field", holding: "Pier 9, ")
      keyboardMovesOn(after: 0, from: "field")
      let e = error { try self.send(way, into: "field") }
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", what)
      XCTAssertEqual(e?.extra["restoration"] as? String, "unchanged", what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
      XCTAssertNil(e?.extra["paste_withheld"], what)
      XCTAssertNil(e?.extra["fallback"], what)
      XCTAssertEqual(e?.detail, "the keys were sent and the field that had the keyboard before them reads as it did: Target now has its keyboard focus on \(searchField), so the text may have gone there; read the window before typing again", what)
      XCTAssertEqual(mac.values["field"], "Pier 9, ", what)
      XCTAssertEqual(mac.values["other"], text, what)
    }
  }

  /// Where the element that had the keyboard holds the text whole, the answer is ok, whatever the app names by
  /// now. And a text area that reads as it did says nothing about the keys, as after a paste: the effect is unknown.
  func testATextThatIsWhereTheKeyboardWasIsOkWhateverTheAppNamesByNow() throws {
    for way in [Way.untargeted, .inFront] {
      let what = way.rawValue
      heldBack()
      keyboardMovesOn(after: text.count)
      mac.onPost = { [unowned self, typed = mac.onPost] e in
        typed?(e)
        if self.mac.values["area"] == "Log: " + self.text { self.mac.focused = "other" }
      }
      let r = try send(way)
      XCTAssertEqual(mac.focused, "other", what)
      XCTAssertEqual(r["effect"] as? String, "changed", what)
      XCTAssertEqual(r["restoration"] as? String, "unchanged", what)
      XCTAssertEqual(mac.values["area"], "Log: " + text, what)

      heldBack()
      keyboardMovesOn(after: 0)
      let unseen = try send(way)
      XCTAssertEqual(unseen["effect"] as? String, "unknown", what)
      XCTAssertEqual(mac.values["area"], "Log: ", what)
      XCTAssertEqual(mac.values["other"], text, what)
    }
  }

  // MARK: a field that cannot be read

  /// A field whose value cannot be read says nothing about the keys. A paste into such a field is not submitted,
  /// so a text whose paste the pasteboard held back is not either: not by the confirm action and not by a Return.
  /// `unreadable` makes the area so: from the start, or once the first key has gone.
  func testNothingIsSubmittedWhereTheFieldCannotBeReadAndThePasteWasHeldBack() {
    let fromTheStart: (PasteHeldBackTests) -> Void = { $0.mac.values = [:]; $0.mac.onPost = nil }
    let onceTyped: (PasteHeldBackTests) -> Void = { test in test.mac.onPost = { [unowned test] _ in test.mac.values = [:] } }
    for (name, unreadable) in [("from the start", fromTheStart), ("once the keys went", onceTyped)] {
      for (confirms, ways) in [(["AXConfirm"], [Way.byRef, .inFrontByRef]), ([String](), [Way.byRef])] {
        for way in ways {
          let what = "\(name), \(way.rawValue), \(confirms.first ?? "Return")"
          heldBack()
          mac.nodes["area"]!.actions = confirms
          if confirms.isEmpty { mac.states["area"] = AXState(focused: true) }   // the Return goes to a field that reads as focused
          unreadable(self)
          let e = error { try self.send(way, confirm: true) }
          XCTAssertEqual(e?.code, .failed, what)
          XCTAssertEqual(e?.retryable, false, what)
          XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", what)
          XCTAssertEqual(e?.extra["restoration"] as? String, "unchanged", what)
          XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
          XCTAssertNil(e?.extra["paste_withheld"], what)
          XCTAssertNil(e?.extra["fallback"], what)
          XCTAssertEqual(e?.detail, "nothing was submitted: the text was typed and not pasted, because the clipboard could not be used for the paste, and the value of \(Runner<FakeMac>.called(mac.nodes["area"]!)) could not be read, so whether the text arrived as it was sent is not known. Look at the field, and if the text is there as it was sent, send keys with Return", what)
          XCTAssertEqual(keysPosted, text, what)
          XCTAssertFalse(submitted, what)
        }
      }
    }
  }

  /// Without `confirm` such an act answers as it did, and as a paste does there: ok, with nothing said of a field
  /// that cannot be read.
  func testATextIntoAFieldThatCannotBeReadIsOkWithoutConfirm() throws {
    for way in Way.allCases {
      heldBack()
      mac.values = [:]
      mac.onPost = nil
      let r = try send(way)
      XCTAssertEqual(r["restoration"] as? String, "unchanged", way.rawValue)
      XCTAssertEqual(r["input_sent"] as? Bool, true, way.rawValue)
      XCTAssertEqual(keysPosted, text, way.rawValue)
    }
  }

  // MARK: a paste that a policy kept out

  /// Both places are for a paste the pasteboard held back and for no other. An act whose request keeps the
  /// pasteboard out (`paste: false`, which is what a caller whose policy does not allow the clipboard class is
  /// sent with) answers in both as it did: text with no target is not read back once the app names another
  /// element, and a text into a field that cannot be read is submitted.
  func testAPasteThatAPolicyKeptOutAnswersInBothPlacesAsItDid() throws {
    for way in [Way.untargeted, .inFront] {
      heldBack(status: nil)
      keyboardMovesOn(after: 4)
      if way.foreground {
        try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
      }
      var a = try ActRequest.parse(Request(["act": "type", "window": 7, "text": text, "paste": false, "method": way.foreground ? "foreground" : "auto"]))
      a.lease = "L"
      let r = try sentChecked(runner, mac, a)
      XCTAssertEqual(r["paste_withheld"] as? Bool, true, way.rawValue)
      XCTAssertNil(r["restoration"], way.rawValue)
      XCTAssertEqual(pastes, [], way.rawValue)
      XCTAssertEqual(keysPosted, text, way.rawValue)
      XCTAssertEqual(mac.values["area"], "Log: Zo\u{00EB} ", way.rawValue)
    }
    for way in [Way.byRef, .inFrontByRef] {
      heldBack(status: nil)
      mac.values = [:]
      mac.onPost = nil
      if way.foreground {
        try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
      }
      let r = try act(.type, ref("area")) {
        $0.text = self.text; $0.confirm = true; $0.paste = false
        if way.foreground { $0.method = .foreground }
      }
      XCTAssertEqual(r["confirmed"] as? String, "ax_confirm", way.rawValue)
      XCTAssertEqual(r["paste_withheld"] as? Bool, true, way.rawValue)
      XCTAssertNil(r["restoration"], way.rawValue)
      XCTAssertEqual(pastes, [], way.rawValue)
      XCTAssertTrue(submitted, way.rawValue)
    }
  }

  // MARK: a text that arrived as it was sent

  /// The keys arrive as they were sent: ok as before, with the status of the pasteboard and no mark of a policy.
  func testATextThatArrivesWholeIsOkAsBefore() throws {
    for way in Way.allCases {
      let what = way.rawValue
      heldBack()
      let r = try send(way)
      XCTAssertEqual(r["effect"] as? String, "changed", what)
      XCTAssertEqual(r["method_used"] as? String, way.foreground ? "foreground" : "event", what)
      XCTAssertEqual(r["restoration"] as? String, "unchanged", what)
      XCTAssertEqual(r["input_sent"] as? Bool, true, what)
      XCTAssertNil(r["paste_withheld"], what)
      XCTAssertNil(r["fallback"], what)
      XCTAssertEqual(mac.values["area"], "Log: " + text, what)
      XCTAssertEqual(pastes, ["paste \(text)"], what)
      XCTAssertEqual(keysPosted, text, what)
    }
    // And it is submitted: by the area's confirm action, and by a Return where it has none.
    heldBack()
    let confirmed = try send(.byRef, confirm: true)
    XCTAssertEqual(confirmed["confirmed"] as? String, "ax_confirm")
    XCTAssertTrue(mac.log.contains("perform area AXConfirm"))
    heldBack()
    mac.nodes["area"]!.actions = []
    mac.states["area"] = AXState(focused: true)
    let byReturn = try send(.byRef, confirm: true)
    XCTAssertEqual(byReturn["confirmed"] as? String, "return")
    XCTAssertTrue(submitted)
  }

  // MARK: where the rule ends

  /// The rule is for a paste the pasteboard held back, and the status says which that is. A paste that pressed
  /// nothing for another reason is read as before: an app with no Paste to press (no status), a text that was
  /// staged with nothing to press and put back, a copy of somebody's that came between. The area is held to how
  /// much it grew, and the answer says nothing of the pasteboard beyond that status.
  func testAPasteThatPressedNothingForAnotherReasonIsReadAsBefore() throws {
    let statuses: [String?] = [nil, "restored", "skippedChanged"]
    for status in statuses {
      let what = status ?? "no status"
      heldBack(status: status, takes: rewrites[0].takes)
      let r = try send(.byRef)
      XCTAssertEqual(r["effect"] as? String, "changed", what)
      XCTAssertEqual(r["restoration"] as? String, status, what)
      XCTAssertNil(r["paste_withheld"], what)
      XCTAssertNotEqual(mac.values["area"], "Log: " + text, what)
    }
    typealias R = Runner<FakeMac>
    let d = Delivery()
    XCTAssertFalse(R.pasteHeldBack(d), "an act that came to no paste")
    for status in ["restored", "skippedChanged", "failed", "notRequested"] {
      d.restoration = status
      XCTAssertFalse(R.pasteHeldBack(d), status)
    }
    d.restoration = "unchanged"
    XCTAssertTrue(R.pasteHeldBack(d))
  }

  /// Keys that do not show keep the sentence they had, as after a paste that a policy kept out: a paste that does
  /// not show is refused in the same way, so the pasteboard is no way on from there.
  func testKeysThatDoNotShowKeepTheirSentence() {
    heldBack(in: "field", holding: "")
    mac.onPost = nil
    let typed = error { try self.send(.byRef, into: "field") }
    XCTAssertEqual(typed?.retryable, false)
    XCTAssertEqual(typed?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(typed?.extra["restoration"] as? String, "unchanged")
    XCTAssertNil(typed?.extra["paste_withheld"])
    XCTAssertEqual(typed?.detail, "the keys were sent and the field reads as it did before: the text went somewhere else or was dropped; read the window before typing again")
  }

  // MARK: the words

  /// The sentence is added to a field that changed and does not hold the text, and to nothing else. It is not the
  /// sentence of a paste a policy kept out, and the failure carries no mark of one.
  func testTheWordsOfAPasteThePasteboardHeldBack() {
    typealias R = Runner<FakeMac>
    let mismatch = R.valueMismatch(expected: "ada@harbour.example", actual: "ada@harbour.exampleharbour.example")
    let held = R.heldFromPasting(mismatch)
    XCTAssertEqual(held.detail, mismatch.detail + typedNotPasted)
    XCTAssertEqual(held.code, mismatch.code)
    XCTAssertEqual(held.retryable, false)
    XCTAssertEqual(held.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(held.extra["expected_length"] as? Int, mismatch.extra["expected_length"] as? Int)
    XCTAssertNil(held.extra["paste_withheld"])
    XCTAssertNotEqual(held.detail, R.keptFromPasting(mismatch).detail)
    XCTAssertFalse(held.detail.contains("policy"))
    XCTAssertFalse(held.detail.contains("class"))
    // Any other failure stays as it was.
    let nowhere = R.typedNowhere(pasted: false)
    XCTAssertEqual(R.heldFromPasting(nowhere).detail, nowhere.detail)
    XCTAssertNil(R.heldFromPasting(nowhere).extra["paste_withheld"])
    let again = R.heldFromPasting(ScreenError(.needsForeground, "retry with method foreground", retryable: true, extra: ["reason": "focus_elsewhere"]))
    XCTAssertEqual(again.code, .needsForeground)
    XCTAssertEqual(again.retryable, true)
    XCTAssertEqual(again.detail, "retry with method foreground")
  }

  /// The keyboard way of a `set_value` reads the whole value already, so its answer was a refusal before. It says
  /// the same words now: the value was typed because the pasteboard held the paste back.
  func testAValueTypedWhereThePasteWasHeldBackSaysSoToo() {
    heldBack(in: "field", holding: "", takes: rewrites[0].takes)
    mac.ignoreSetValue = true
    let e = error { try self.act(.setValue, self.ref("field")) { $0.text = self.text } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.extra["restoration"] as? String, "unchanged")
    XCTAssertNil(e?.extra["paste_withheld"])
    XCTAssertTrue(e?.detail.hasPrefix("the field value did not match expected text") == true, e?.detail ?? "ok")
    XCTAssertTrue(e?.detail.hasSuffix(typedNotPasted) == true, e?.detail ?? "ok")
    XCTAssertEqual(pastes, ["paste \(text)"])
    XCTAssertEqual(keysPosted, text)
  }
}
