import CoreGraphics
import XCTest
@testable import ScreenCore

/// An act whose request keeps the pasteboard out of it (`paste: false`, a caller whose policy does not allow the
/// clipboard) stages nothing there, in each place where a `type` or a `set_value` pastes on its own. The fake
/// platform logs every time text would be staged, so the tests count those. All strings are synthetic.
final class PasteWithheldTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  /// Text a `type` pastes on its own: it holds an @.
  let address = "ada@harbour.example"
  /// What a refusal adds to its sentence when the keys changed the field and it does not hold the text.
  let typedNotPasted = "; the text was typed and not pasted, because this caller's policy does not allow the clipboard: with the clipboard class allowed it is pasted whole, which helps where keys were lost or altered on the way and not where the field rewrites what it is given"

  /// A window whose one-line field the app names as its keyboard focus. The app takes a paste whole and takes keys
  /// one at a time.
  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 160, width: 200, height: 24))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
    mac.focused = "field"
    mac.values["field"] = ""
    mac.onPaste = { [unowned self] text in self.mac.values["field"] = text; return "Edit > Paste" }
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }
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
  private func foregroundLease() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }
  /// Every time text was handed to the platform to be staged on the pasteboard and pasted.
  private var stagings: [String] { mac.log.filter { $0.hasPrefix("paste ") } }
  private var keysPosted: String {
    mac.posted.compactMap { e -> String? in if case .key(let k) = e, k.down { return k.unicode }; return nil }.joined()
  }
  /// A text replacement of the system's that rewrites keys as they arrive, as in TextReplacementTests.
  private func keysAreRewritten(trigger: String, into expansion: String) {
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      var now = self.mac.values["field", default: ""] + s
      if now.hasSuffix(trigger) { now.removeLast(trigger.count); now += expansion }
      self.mac.values["field"] = now
    }
  }

  /// One act on a fresh fake, first as a caller that may use the pasteboard and then as one that may not. The first
  /// stages the text once and sends no key. The second stages nothing: the keys carry the same text into the same
  /// field, and the reply says that a paste was held back, which the first does not.
  private func bothWays(_ place: String, text: String? = nil, pasted: String, typed: String, repair: String? = nil,
                        prepare: () throws -> Void = {}, _ run: (_ mayPaste: Bool, _ text: String) throws -> JSON) throws {
    let text = text ?? address
    for mayPaste in [true, false] {
      let what = "\(place), \(mayPaste ? "may paste" : "may not paste")"
      setUp()
      try prepare()
      let r = try run(mayPaste, text)
      XCTAssertEqual(stagings, mayPaste ? ["paste \(text)"] : [], what)
      XCTAssertEqual(keysPosted, mayPaste ? "" : text, what)
      XCTAssertEqual(mac.values["field"], text, what)
      XCTAssertEqual(r["effect"] as? String, "changed", what)
      XCTAssertEqual(r["method_used"] as? String, mayPaste ? pasted : typed, what)
      XCTAssertEqual(r["fallback"] as? String, mayPaste ? "paste" : repair, what)
      XCTAssertEqual(r["menu_item"] as? String, mayPaste ? "Edit > Paste" : nil, what)
      XCTAssertEqual(r["paste_withheld"] as? Bool, mayPaste ? nil : true, what)
    }
  }

  // MARK: the places where an act pastes

  func testATypeWithNoTargetInTheBackgroundTypesWhatItWouldHavePasted() throws {
    try bothWays("type, no target", pasted: "ax_menu", typed: "event") { mayPaste, text in
      try self.act(.type, nil) { $0.text = text; $0.paste = mayPaste }
    }
  }

  func testATypeIntoANamedFieldInTheBackgroundTypesWhatItWouldHavePasted() throws {
    try bothWays("type by ref", pasted: "ax_menu", typed: "event") { mayPaste, text in
      try self.act(.type, self.ref("field")) { $0.text = text; $0.paste = mayPaste }
    }
    // A letter outside ASCII is the other thing a type pastes for.
    try bothWays("type by ref, a letter outside ASCII", text: "Zoë", pasted: "ax_menu", typed: "event") { mayPaste, text in
      try self.act(.type, self.ref("field")) { $0.text = text; $0.paste = mayPaste }
    }
  }

  func testATypeInFrontTypesWhatItWouldHavePasted() throws {
    try bothWays("type in front, no target", pasted: "foreground", typed: "foreground", prepare: foregroundLease) { mayPaste, text in
      try self.act(.type, nil) { $0.method = .foreground; $0.text = text; $0.paste = mayPaste }
    }
    try bothWays("type in front by ref", pasted: "foreground", typed: "foreground", prepare: foregroundLease) { mayPaste, text in
      try self.act(.type, self.ref("field")) { $0.method = .foreground; $0.text = text; $0.paste = mayPaste }
    }
  }

  func testASetValueTheFieldIgnoredIsRepairedByKeysWhereItWouldHaveBeenPasted() throws {
    // Under auto the repair of a write the field ignored pastes whatever the text is.
    for text in [address, "Pier 9"] {
      try bothWays("set_value auto, \(text)", text: text, pasted: "ax_menu", typed: "event", repair: "events",
                   prepare: { self.mac.ignoreSetValue = true }) { mayPaste, text in
        try self.act(.setValue, self.ref("field")) { $0.text = text; $0.paste = mayPaste }
      }
    }
  }

  func testASetValueInFrontTypesTheTextItWouldHavePastedThere() throws {
    try bothWays("set_value in front", pasted: "foreground", typed: "foreground", repair: "events",
                 prepare: { try self.foregroundLease(); self.mac.ignoreSetValue = true }) { mayPaste, text in
      try self.act(.setValue, self.ref("field")) { $0.method = .foreground; $0.text = text; $0.paste = mayPaste }
    }
  }

  // MARK: an act with no need of the pasteboard

  func testAnActThatWouldNotHavePastedSaysNothingOfAPasteHeldBack() throws {
    /// The reply of an act that had no paste to hold back: nothing was staged, and the reply says nothing of one.
    func plainly(_ what: String, holds text: String, _ run: () throws -> JSON) throws -> JSON {
      let r = try run()
      XCTAssertEqual(stagings, [], what)
      XCTAssertNil(r["paste_withheld"], what)
      XCTAssertEqual(mac.values["field"], text, what)
      return r
    }
    // Plain text is typed for every caller.
    let plain = try plainly("plain text", holds: "Pier 9") { try self.act(.type, self.ref("field")) { $0.text = "Pier 9"; $0.paste = false } }
    XCTAssertEqual(plain["method_used"] as? String, "event")
    // Method event never pastes.
    setUp()
    _ = try plainly("type by event", holds: address) { try self.act(.type, self.ref("field")) { $0.method = .event; $0.text = self.address; $0.paste = false } }
    setUp()
    _ = try plainly("set_value by event", holds: address) { try self.act(.setValue, self.ref("field")) { $0.method = .event; $0.text = self.address; $0.paste = false } }
    // A value the field takes through accessibility never comes to the keyboard.
    setUp()
    let written = try plainly("a write that holds", holds: address) { try self.act(.setValue, self.ref("field")) { $0.text = self.address; $0.paste = false } }
    XCTAssertEqual(written["method_used"] as? String, "ax")
    XCTAssertTrue(mac.posted.isEmpty)
    // In front, plain text goes by keys as it always did.
    setUp()
    try foregroundLease()
    mac.ignoreSetValue = true
    _ = try plainly("plain text in front", holds: "Pier 9") { try self.act(.setValue, self.ref("field")) { $0.method = .foreground; $0.text = "Pier 9"; $0.paste = false } }
  }

  func testARefusalFromBeforeThePasteSaysNothingOfIt() {
    // The keyboard is in a password field: nothing is sent, and the act never came to its paste.
    mac.focused = "pw"
    let e = error { try self.act(.type, nil) { $0.text = self.address; $0.paste = false } }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertNil(e?.extra["paste_withheld"])
    XCTAssertEqual(stagings, [])
    XCTAssertTrue(mac.posted.isEmpty)
  }

  // MARK: an act that was kept from pasting and then failed

  func testATypeKeptFromPastingThatTheFieldDoesNotHoldSaysSoAndKeepsItsReason() {
    // The same failure as that of a caller that may paste in an app with no Paste to press: the keys went, and a
    // text replacement rewrote them on the way.
    mac.onPaste = nil
    keysAreRewritten(trigger: "ada@", into: address)
    let allowed = error { try self.act(.type, self.ref("field")) { $0.text = self.address } }
    XCTAssertEqual(allowed?.extra["reason"] as? String, "value_mismatch")
    XCTAssertNil(allowed?.extra["paste_withheld"])
    XCTAssertEqual(stagings, ["paste \(address)"])

    setUp()
    keysAreRewritten(trigger: "ada@", into: address)
    let kept = error { try self.act(.type, self.ref("field")) { $0.text = self.address; $0.paste = false } }
    XCTAssertEqual(stagings, [])
    XCTAssertEqual(kept?.code, allowed?.code)
    XCTAssertEqual(kept?.code, .failed)
    XCTAssertEqual(kept?.retryable, false)
    XCTAssertEqual(kept?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(kept?.extra["expected_length"] as? Int, allowed?.extra["expected_length"] as? Int)
    XCTAssertEqual(kept?.extra["actual_length"] as? Int, (address + "harbour.example").count)
    XCTAssertEqual(kept?.extra["paste_withheld"] as? Bool, true)
    XCTAssertEqual(kept?.detail, (allowed?.detail ?? "") + typedNotPasted)
    XCTAssertFalse(kept?.detail.contains("harbour") ?? true, "the text is never in the sentence")
  }

  // A text area that already holds text is read back for how much it grew and no more, since it need not repeat
  // what is typed into it. A text the keys carry only because its paste was held back is held to more: a paste
  // puts it in whole, so what the area holds now must be what it held with the text in it. With confirm nothing is
  // submitted on a text that is not.
  func testATextAreaThatHeldTextMustHoldATextThatWasKeptFromPasting() throws {
    let text = "Zo\u{00EB} sent \"hi\" to \(address)"
    /// A log that holds a line already. `takes` is what the app makes of each key.
    func area(_ takes: @escaping (String) -> String) {
      setUp()
      mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Log", value: "", frame: CGRect(x: 150, y: 260, width: 300, height: 120))
      mac.nodes["area"]!.actions = ["AXConfirm"]
      mac.values["area"] = "Log: "
      mac.focused = "area"
      mac.onPaste = { [unowned self] pasted in self.mac.values["area", default: ""] += pasted; return "Edit > Paste" }
      mac.onPost = { [unowned self] e in
        if case .key(let k) = e, k.down, let s = k.unicode { self.mac.values["area", default: ""] += takes(s) }
      }
    }
    let dropsLettersOutsideASCII: (String) -> String = { $0.allSatisfy(\.isASCII) ? $0 : "" }
    let curlsQuotes: (String) -> String = { $0 == "\"" ? "\u{201C}" : $0 }

    // The keys arrive as they were sent: ok, and marked.
    area { $0 }
    let arrived = try act(.type, ref("area")) { $0.text = text; $0.paste = false }
    XCTAssertEqual(arrived["effect"] as? String, "changed")
    XCTAssertEqual(arrived["paste_withheld"] as? Bool, true)
    XCTAssertEqual(mac.values["area"], "Log: " + text)

    for (name, takes) in [("drops", dropsLettersOutsideASCII), ("curls", curlsQuotes)] {
      // Pasted, the text is in the area whole, no key goes, and it is submitted.
      area(takes)
      _ = try act(.type, ref("area")) { $0.text = text; $0.confirm = true }
      XCTAssertEqual(mac.values["area"], "Log: " + text, name)
      XCTAssertEqual(keysPosted, "", name)
      XCTAssertTrue(mac.log.contains("perform area AXConfirm"), name)

      // Typed, it is not in the area as it was sent. The answer says so, and with confirm nothing is submitted.
      for confirm in [false, true] {
        let what = "\(name), confirm \(confirm)"
        area(takes)
        let kept = error { try self.act(.type, self.ref("area")) { $0.text = text; $0.confirm = confirm; $0.paste = false } }
        XCTAssertEqual(stagings, [], what)
        XCTAssertEqual(keysPosted, text, what)
        XCTAssertNotEqual(mac.values["area"], "Log: " + text, what)
        XCTAssertEqual(kept?.code, .failed, what)
        XCTAssertEqual(kept?.retryable, false, what)
        XCTAssertEqual(kept?.extra["reason"] as? String, "value_mismatch", what)
        XCTAssertEqual(kept?.extra["paste_withheld"] as? Bool, true, what)
        XCTAssertEqual(kept?.extra["typed_length"] as? Int, text.count, what)
        XCTAssertTrue(kept?.detail.hasPrefix("the field changed and does not hold the typed text") == true, what)
        XCTAssertTrue(kept?.detail.hasSuffix(typedNotPasted) == true, what)
        XCTAssertFalse(kept?.detail.contains("harbour") ?? true, what)
        XCTAssertFalse(mac.log.contains("perform area AXConfirm"), what)
      }
    }

    // A text that no act pastes is read as it was before, also from a caller that may not paste: the area is held
    // to how much it grew, and the answer carries no mark. So is a text sent by method event, which never pastes.
    area { $0 == "h" ? "" : $0 }
    let plain = try act(.type, ref("area")) { $0.text = "sent hi"; $0.paste = false }
    XCTAssertEqual(plain["effect"] as? String, "changed")
    XCTAssertNil(plain["paste_withheld"])
    XCTAssertEqual(mac.values["area"], "Log: sent i")
    area(dropsLettersOutsideASCII)
    let byEvent = try act(.type, ref("area")) { $0.text = text; $0.method = .event; $0.paste = false }
    XCTAssertEqual(byEvent["effect"] as? String, "changed")
    XCTAssertNil(byEvent["paste_withheld"])

    // The rule by itself: with `whole` the change of a text area must be the text. The bound on growth is as it was.
    XCTAssertNil(TypedReadback.mismatch(before: "Log: ", typed: "n\u{00E9}e", after: "Log: ne", role: "AXTextArea"))
    XCTAssertEqual(TypedReadback.mismatch(before: "Log: ", typed: "n\u{00E9}e", after: "Log: ne", role: "AXTextArea", whole: true), .lost(atMost: 8))
    XCTAssertNil(TypedReadback.mismatch(before: "Log: ", typed: "n\u{00E9}e", after: "Log: n\u{00E9}e", role: "AXTextArea", whole: true))
    XCTAssertEqual(TypedReadback.mismatch(before: "Log: ", typed: "n\u{00E9}e", after: "Log: n\u{00E9}e and more", role: "", whole: true), .grew(atMost: 8))
  }

  func testKeysThatDoNotShowAfterAPasteWasHeldBackAreNotKnownToHaveArrived() {
    // The app takes no key, and a one-line field shows what is typed into it.
    mac.onPost = nil
    let typed = error { try self.act(.type, self.ref("field")) { $0.text = self.address; $0.paste = false } }
    XCTAssertEqual(typed?.code, .failed)
    XCTAssertEqual(typed?.retryable, false)
    XCTAssertEqual(typed?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(typed?.extra["paste_withheld"] as? Bool, true)
    XCTAssertNil(typed?.extra["fallback"], "no paste was pressed, and the refusal does not read as if one was")
    // The sentence is the one for typed keys, and no more: a paste that did not show would be refused the same way,
    // so the clipboard is not named as a way on.
    XCTAssertEqual(typed?.detail, "the keys were sent and the field reads as it did before: the text went somewhere else or was dropped; read the window before typing again")
    XCTAssertEqual(stagings, [])
    // The keyboard way of a set_value answers the same.
    setUp()
    mac.onPost = nil
    mac.ignoreSetValue = true
    let set = error { try self.act(.setValue, self.ref("field")) { $0.text = self.address; $0.paste = false } }
    XCTAssertEqual(set?.retryable, false)
    XCTAssertEqual(set?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(set?.extra["paste_withheld"] as? Bool, true)
    XCTAssertNil(set?.extra["fallback"])
    XCTAssertEqual(set?.detail, typed?.detail)
    XCTAssertEqual(stagings, [])
  }

  func testTextThatDoesNotShowIsNotSubmittedAndTheRefusalNamesWhatWentPasteOrKeys() {
    // A text area need not show what goes into it. With confirm nothing is submitted on text that does not show,
    // pasted or typed, and each refusal names what was sent. The caller that was kept from pasting is not told that
    // the clipboard is a way on: with it the paste would be refused in the same way.
    func unshown(mayPaste: Bool) -> ScreenError? {
      setUp()
      mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Log", value: "", frame: CGRect(x: 150, y: 260, width: 300, height: 120))
      mac.nodes["area"]!.actions = ["AXConfirm"]
      mac.values["area"] = "$ "
      mac.focused = "area"
      mac.onPaste = { _ in "Edit > Paste" }   // pressed, and the area reads as it did before
      mac.onPost = nil                        // and so it does after the keys
      return error { try self.act(.type, self.ref("area")) { $0.text = self.address; $0.confirm = true; $0.paste = mayPaste } }
    }
    let pasted = unshown(mayPaste: true)
    XCTAssertEqual(stagings, ["paste \(address)"])
    XCTAssertTrue(mac.posted.isEmpty, "no key follows a paste that was pressed")
    XCTAssertFalse(mac.log.contains("perform area AXConfirm"))
    let typed = unshown(mayPaste: false)
    XCTAssertEqual(stagings, [])
    XCTAssertEqual(keysPosted, address)
    XCTAssertFalse(mac.log.contains("perform area AXConfirm"))
    for (e, what) in [(pasted, "pasted"), (typed, "typed")] {
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", what)
      XCTAssertTrue(e?.detail.hasPrefix("nothing was submitted: ") == true, what)
      XCTAssertFalse(e?.detail.contains("clipboard") ?? true, what)
    }
    XCTAssertEqual(pasted?.extra["fallback"] as? String, "paste")
    XCTAssertNil(pasted?.extra["paste_withheld"])
    XCTAssertNil(typed?.extra["fallback"])
    XCTAssertEqual(typed?.extra["paste_withheld"] as? Bool, true)
    // One sentence for both, but for what was sent.
    XCTAssertEqual(typed?.detail, pasted?.detail.replacingOccurrences(of: "Edit > Paste was pressed", with: "the keys were sent")
      .replacingOccurrences(of: "pasted into it", with: "typed into it"))
  }

  func testTheMarkOfAPasteHeldBackChangesNothingElseAboutARefusal() {
    // Where the keys were not what failed, the sentence stays as it was: a paste would not have changed it.
    let other = ScreenError(.failed, "the field did not accept the text; nothing was submitted", retryable: false, extra: ["typed_chars": 4])
    let marked = Runner<FakeMac>.keptFromPasting(other)
    XCTAssertEqual(marked.code, .failed)
    XCTAssertEqual(marked.retryable, false)
    XCTAssertEqual(marked.detail, other.detail)
    XCTAssertEqual(marked.extra["typed_chars"] as? Int, 4)
    XCTAssertEqual(marked.extra["paste_withheld"] as? Bool, true)
    XCTAssertNil(marked.extra["reason"])
    // A refusal that may be sent again stays one.
    let again = Runner<FakeMac>.keptFromPasting(ScreenError(.needsForeground, "retry with method foreground", retryable: true, extra: ["reason": "focus_elsewhere"]))
    XCTAssertEqual(again.code, .needsForeground)
    XCTAssertEqual(again.retryable, true)
    XCTAssertEqual(again.detail, "retry with method foreground")
    XCTAssertEqual(again.extra["reason"] as? String, "focus_elsewhere")
    // Keys that do not show keep their sentence too: only a field that changed and holds other text names the paste.
    let nowhere = Runner<FakeMac>.typedNowhere(pasted: false)
    let unseen = Runner<FakeMac>.keptFromPasting(nowhere)
    XCTAssertEqual(unseen.detail, nowhere.detail)
    XCTAssertEqual(unseen.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(unseen.extra["paste_withheld"] as? Bool, true)
    let mismatch = Runner<FakeMac>.valueMismatch(expected: "ada@harbour.example", actual: "ada@harbour.exampleharbour.example")
    XCTAssertEqual(Runner<FakeMac>.keptFromPasting(mismatch).detail, mismatch.detail + typedNotPasted)
  }

  // MARK: the request

  func testPasteIsReadFromTheRequestAndOnlyAsABoolean() throws {
    func parsed(_ more: JSON, act: String = "type") throws -> ActRequest {
      var fields: JSON = ["act": act, "window": 7, "target": ["ref": "e1"], "text": "hi"]
      for (key, value) in more { fields[key] = value }
      return try ActRequest.parse(Request(fields))
    }
    XCTAssertTrue(try parsed([:]).paste, "a request that does not say may paste, as every request did before the field")
    XCTAssertTrue(try parsed(["paste": true]).paste)
    XCTAssertFalse(try parsed(["paste": false]).paste)
    XCTAssertFalse(try parsed(["paste": false], act: "set_value").paste)
    // A value that is not a boolean is never read as "may paste".
    let unread: [Any] = ["no", "false", 0, NSNull()]
    for value in unread {
      XCTAssertThrowsError(try parsed(["paste": value]), "\(value)") { XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest) }
    }
    XCTAssertTrue(ActRequest(op: .type, window: 7).paste, "an act built in the helper may paste unless told otherwise")
  }
}
