import CoreGraphics
import XCTest
@testable import ScreenCore

/// A `set_value` whose accessibility write the field ignored, where the keys that repair the write sent input of
/// their own and were then refused: a Select All that was pressed, a click for the keyboard, the field's own
/// selection written. What the refusal says of that input, with `confirm` and without it. The reason
/// `write_ignored` and the words "nothing else was sent" are for a write that was all the act sent.
/// All strings are synthetic.
final class RefusedSubmitTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    // The field can be submitted by its own action, so a submit that went would show in the log.
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", actions: ["AXPress", "AXConfirm"], frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Name", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func set(_ text: String, _ method: InputMethod = .auto, confirm: Bool = false) throws -> JSON {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    var a = ActRequest(op: .setValue, window: 7)
    a.lease = "L"; a.target = .ref(runner.refs.ref(for: "field", window: 7)); a.text = text; a.method = method; a.confirm = confirm
    return try sentChecked(runner, mac, a)
  }
  private func refusal(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private func foregroundLease() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }
  private func selectAllInTheMenu() { mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")] }
  /// Whether anything went that submits: the field's confirm action, or a Return.
  private var submitted: Bool {
    mac.log.contains("perform field AXConfirm") || mac.posted.contains { event in
      if case .key(let key) = event { return key.keyCode == 36 || key.keyCode == 76 }
      return false
    }
  }
  /// The counts and marks a refusal names its input by.
  private let marks = ["combos_sent", "typed_chars", "focus_click", "selection_written"]

  /// One way the keys that repair an ignored write send input of their own and are then refused: how the fake is
  /// set up for it, and what the refusal carries.
  private struct Face {
    let name: String
    var method = InputMethod.auto
    let code: ErrorCode
    let reason: String
    let again: Bool
    /// The count or the mark that names the repair's input.
    let mark: String
    let prepare: (RefusedSubmitTests) throws -> Void
  }
  private let faces: [Face] = [
    Face(name: "a Select All pressed in the menu, which the field does not show", code: .failed, reason: "selection_unconfirmed", again: false, mark: "combos_sent") { t in
      t.selectAllInTheMenu()
      t.mac.focused = nil
      t.mac.selectionCovered = { _ in false }
    },
    Face(name: "a Select All pressed in the menu, after which another field has the keyboard", code: .failed, reason: "selection_unconfirmed", again: false, mark: "combos_sent") { t in
      t.selectAllInTheMenu()
      t.mac.focused = "field"
      t.mac.onMenuPress = { [unowned t] _ in t.mac.focused = "other" }
    },
    Face(name: "a Select All sent as a key with the window in front", method: .foreground, code: .failed, reason: "selection_unconfirmed", again: false, mark: "combos_sent") { t in
      try t.foregroundLease()
      t.mac.focused = nil
      t.mac.selectionCovered = { _ in false }
    },
    Face(name: "a click for the keyboard, which another field keeps", code: .needsForeground, reason: "focus_elsewhere", again: false, mark: "focus_click") { t in
      t.mac.focused = "other"
      t.mac.candidates = [("field", t.mac.nodes["field"]!, false, true, 7)]
    },
    Face(name: "the field's own selection written, after which another field has the keyboard", code: .failed, reason: "selection_unconfirmed", again: false, mark: "selection_written") { t in
      t.mac.focused = "field"
      t.mac.onSelectWhole = { [unowned t] _ in t.mac.focused = "other"; return true }
    },
    Face(name: "the field's own selection written and never shown", code: .needsForeground, reason: "no_select_all", again: true, mark: "selection_written") { t in
      t.mac.focused = "field"
      t.mac.onSelectWhole = { _ in true }
      t.mac.selectionCovered = { _ in false }
    },
  ]

  /// With `confirm` the act's own check of the field has the last word, and it knows of the writes alone. Where the
  /// keys that repair them were refused after their own input, that refusal is the answer, as it is without
  /// `confirm`, and it says first that nothing was submitted. It was answered as `write_ignored`, "reads as it did
  /// before the write, and nothing else was sent", beside the count or the mark of what else was sent, or beside
  /// no mark at all after a written selection.
  func testWithConfirmARepairRefusedAfterItsOwnInputIsTheAnswer() throws {
    for face in faces {
      setUp()
      mac.ignoreSetValue = true
      try face.prepare(self)
      let plain = try XCTUnwrap(refusal { try self.set("Pier 9", face.method) }, face.name)
      XCTAssertEqual(plain.code, face.code, face.name)
      XCTAssertEqual(plain.extra["reason"] as? String, face.reason, "\(face.name): \(plain.detail)")
      XCTAssertEqual(plain.retryable, face.again, face.name)
      XCTAssertNotNil(plain.extra[face.mark], "\(face.name): the refusal names what the keys sent: \(plain.extra)")
      XCTAssertTrue(plain.detail.hasPrefix("textField \"Cabin note\" did not take the accessibility write, and it could not be typed instead: "), plain.detail)

      setUp()
      mac.ignoreSetValue = true
      try face.prepare(self)
      let e = try XCTUnwrap(refusal { try self.set("Pier 9", face.method, confirm: true) }, face.name)
      XCTAssertEqual(e.detail, "nothing was submitted: \(plain.detail)", face.name)
      XCTAssertEqual(e.code, face.code, face.name)
      XCTAssertEqual(e.extra["reason"] as? String, face.reason, face.name)
      XCTAssertEqual(e.retryable, face.again, face.name)
      for mark in marks {
        XCTAssertEqual(e.extra[mark] as? Int, plain.extra[mark] as? Int, "\(face.name): \(mark)")
        XCTAssertEqual(e.extra[mark] as? Bool, plain.extra[mark] as? Bool, "\(face.name): \(mark)")
      }
      XCTAssertEqual(e.extra["input_sent"] as? Bool, true, face.name)
      XCTAssertFalse(e.detail.contains("nothing else was sent"), e.detail)
      XCTAssertFalse(submitted, "\(face.name): \(mac.log)")
      XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"], "\(face.name): no text went anywhere")
    }
  }

  /// A write can show late: the field reads as it did at the looks of the way that made the write, and holds the
  /// text by the time the keys that were to repair it are refused. That field took the write. It is looked at once
  /// before the keys' refusal is given, and where it holds the text the act's own check finds the value and
  /// submits, as it did before that refusal was the answer. A field that holds anything else by then did not take
  /// the write, and the refusal stands.
  func testWithConfirmAWriteThatShowsWhileItsRepairIsAtWorkIsSubmitted() throws {
    // The fake puts a text into the field as the repair's own input goes, and the app then names another field.
    let late: [(name: String, mark: String, prepare: (RefusedSubmitTests, String) -> Void)] = [
      ("at the press of Select All in the menu", "combos_sent", { t, shows in
        t.selectAllInTheMenu()
        t.mac.focused = "field"
        t.mac.onMenuPress = { [unowned t] _ in t.mac.focused = "other"; t.mac.values["field"] = shows }
      }),
      ("as the field's own selection is written", "selection_written", { t, shows in
        t.mac.focused = "field"
        t.mac.onSelectWhole = { [unowned t] _ in t.mac.focused = "other"; t.mac.values["field"] = shows; return true }
      }),
    ]
    for c in late {
      setUp()
      mac.ignoreSetValue = true
      c.prepare(self, "Pier 9")
      let r = try set("Pier 9", confirm: true)
      XCTAssertEqual(r["confirmed"] as? String, "ax_confirm", c.name)
      XCTAssertTrue(submitted, "\(c.name): \(mac.log)")
      XCTAssertEqual(mac.values, ["field": "Pier 9", "other": "Ada"], "\(c.name): the field holds the text, and none went anywhere else")
      XCTAssertTrue(mac.posted.isEmpty, "\(c.name): no key was typed")

      // The same field with another text in it by then: the keys' refusal, and nothing is submitted.
      setUp()
      mac.ignoreSetValue = true
      c.prepare(self, "Pier")
      let e = try XCTUnwrap(refusal { try self.set("Pier 9", confirm: true) }, c.name)
      XCTAssertTrue(e.detail.hasPrefix("nothing was submitted: "), "\(c.name): \(e.detail)")
      XCTAssertEqual(e.extra["reason"] as? String, "selection_unconfirmed", "\(c.name): \(e.detail)")
      XCTAssertNotNil(e.extra[c.mark], "\(c.name): the refusal names what the keys sent: \(e.extra)")
      XCTAssertFalse(submitted, "\(c.name): \(mac.log)")
    }
  }

  /// What each of them leaves behind, which is why the window is read first: everything selected where the
  /// keyboard is, or the whole of the field's own text.
  func testWhatTheRepairSentIsStillThereAfterTheRefusal() throws {
    let elsewhere = faces[1]
    mac.ignoreSetValue = true
    try elsewhere.prepare(self)
    let moved = try XCTUnwrap(refusal { try self.set("Pier 9", confirm: true) })
    XCTAssertEqual(moved.extra["combos_sent"] as? Int, 1)
    XCTAssertTrue(moved.detail.hasSuffix("after Select All Target has its keyboard focus on textField \"Name\", not on textField \"Cabin note\", so nothing was typed; read the window before sending anything more"), moved.detail)
    XCTAssertEqual(mac.focused, "other")
    XCTAssertTrue(mac.allSelected, "what the other field holds is selected, and the next key would replace it")

    setUp()
    let own = faces[4]
    mac.ignoreSetValue = true
    try own.prepare(self)
    let written = try XCTUnwrap(refusal { try self.set("Pier 9", confirm: true) })
    XCTAssertEqual(written.extra["selection_written"] as? Bool, true)
    XCTAssertNil(written.extra["combos_sent"], "no key and no menu command went")
    XCTAssertTrue(mac.wholeSelected.contains("field"), "the whole of the field's text is still selected")
    XCTAssertEqual(Wire.failure(3, written)["selection_written"] as? Bool, true, "the mark is on the wire, beside the reason")

    // A Select All that went and that the field does not show selected something, perhaps somewhere else: the
    // window is read before the field is clicked for another try.
    setUp()
    mac.ignoreSetValue = true
    try faces[0].prepare(self)
    let unshown = try XCTUnwrap(refusal { try self.set("Pier 9", confirm: true) })
    XCTAssertEqual(unshown.extra["combos_sent"] as? Int, 1)
    XCTAssertTrue(unshown.detail.hasSuffix("Target does not say that textField \"Cabin note\" has the keyboard, and textField \"Cabin note\" did not show its text selected after Select All, "
      + "so nothing was typed over it; read the window, then click textField \"Cabin note\" and send the value again"), unshown.detail)
    XCTAssertTrue(mac.allSelected)
  }

  /// Where the keys could not start and sent nothing of their own, the write is all that went, and with `confirm`
  /// the answer stays the one for that: `write_ignored`, which lets another way go on.
  func testWithConfirmARepairThatSentNothingLeavesTheIgnoredWriteAsTheAnswer() throws {
    let cases: [(name: String, method: InputMethod, prepare: (RefusedSubmitTests) -> Void)] = [
      ("an app with no Select All to press and a field it does not name", .auto, { t in t.mac.focused = nil; t.mac.selectionCovered = { _ in false } }),
      ("a field that reports no selection", .auto, { t in t.selectAllInTheMenu(); t.mac.focused = nil; t.mac.selectionCovered = { _ in nil } }),
      ("a field that kept the selection it had", .auto, { t in t.selectAllInTheMenu(); t.mac.focused = nil; t.mac.selectionCovered = { _ in true } }),
      ("a window that is not the app's key window", .auto, { t in t.selectAllInTheMenu(); t.mac.keyWindow = 8 }),
      ("method ax, which sends no key", .ax, { t in t.selectAllInTheMenu(); t.mac.focused = "field" }),
    ]
    for c in cases {
      setUp()
      mac.ignoreSetValue = true
      c.prepare(self)
      let e = try XCTUnwrap(refusal { try self.set("Pier 9", c.method, confirm: true) }, c.name)
      XCTAssertEqual(e.extra["reason"] as? String, "write_ignored", "\(c.name): \(e.detail)")
      XCTAssertEqual(e.detail, "the field did not accept the text; nothing was submitted: textField \"Cabin note\" reads as it did before the write, and nothing else was sent", c.name)
      XCTAssertEqual(e.code, .failed, c.name)
      XCTAssertEqual(e.retryable, false, c.name)
      for mark in marks { XCTAssertNil(e.extra[mark], "\(c.name): \(mark)") }
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("menu ") || $0.hasPrefix("select-whole ") }, "\(c.name): \(mac.log)")
      XCTAssertTrue(mac.posted.isEmpty, c.name)
      XCTAssertFalse(submitted, c.name)
    }
  }

  /// A selection written to the field has no count, as a Select All has, so a refusal after it carries a mark of its
  /// own (`selection_written`), with keys first as well as in a repair. Where none was written there is none.
  func testARefusalAfterAWrittenSelectionNamesIt() throws {
    mac.focused = "field"
    mac.onSelectWhole = { [unowned self] _ in self.mac.focused = "other"; return true }
    let moved = try XCTUnwrap(refusal { try self.set("Pier 9", .event) })
    XCTAssertEqual(moved.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertEqual(moved.extra["selection_written"] as? Bool, true)
    XCTAssertNil(moved.extra["combos_sent"])
    XCTAssertEqual(moved.extra["input_sent"] as? Bool, true)

    // A write the field answered no to is named too: a no does not show that nothing happened.
    setUp()
    mac.focused = "field"
    mac.selectionCovered = { _ in false }
    let answeredNo = try XCTUnwrap(refusal { try self.set("Pier 9", .event) })
    XCTAssertEqual(answeredNo.extra["reason"] as? String, "no_select_all")
    XCTAssertEqual(answeredNo.extra["selection_written"] as? Bool, true)
    XCTAssertEqual(answeredNo.extra["input_sent"] as? Bool, true)
    XCTAssertTrue(mac.log.contains("select-whole field"), "\(mac.log)")

    // None was written: the field reports no selection, so none was tried, or there was a Select All to press.
    setUp()
    mac.focused = "field"
    mac.selectionCovered = { _ in nil }
    let none = try XCTUnwrap(refusal { try self.set("Pier 9", .event) })
    XCTAssertEqual(none.extra["reason"] as? String, "no_select_all")
    XCTAssertNil(none.extra["selection_written"])
    XCTAssertEqual(none.extra["input_sent"] as? Bool, false)
    XCTAssertFalse(mac.log.contains("select-whole field"), "\(mac.log)")

    setUp()
    selectAllInTheMenu()
    mac.focused = nil
    mac.selectionCovered = { _ in false }
    let pressed = try XCTUnwrap(refusal { try self.set("Pier 9", .event) })
    XCTAssertEqual(pressed.extra["combos_sent"] as? Int, 1)
    XCTAssertNil(pressed.extra["selection_written"])

    // Keys that followed the selection and do not show carry it beside their count, and say it in words.
    setUp()
    mac.focused = "field"
    mac.onSelectWhole = { _ in true }
    let unseen = try XCTUnwrap(refusal { try self.set("Pier 9", .event) })   // the app takes no key
    XCTAssertEqual(unseen.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(unseen.extra["typed_chars"] as? Int, 6)
    XCTAssertEqual(unseen.extra["selection_written"] as? Bool, true)
    XCTAssertTrue(unseen.detail.hasSuffix("; what the field holds was selected first through the field itself, and may still be selected"), unseen.detail)

    // An act that worked carries no mark, as it carries no count.
    setUp()
    mac.focused = "field"
    mac.onSelectWhole = { _ in true }
    mac.onPost = { [unowned self] event in
      guard case .key(let key) = event, key.down, !key.flags.contains(.maskCommand), let s = key.unicode else { return }
      self.mac.values["field"] = (self.mac.wholeSelected.contains("field") ? "" : self.mac.values["field", default: ""]) + s
    }
    let r = try set("Pier 9", .event)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["selection_written"])
    XCTAssertEqual(mac.values["field"], "Pier 9")
  }

  /// Between the selection of what a field holds and the text that replaces it the act looks at the field and at
  /// the app's focus, which takes a moment. A stop, the person's own key, the lock or the end of the lease in that
  /// moment holds the text. The refusal is the one of what came, and it says what the act leaves behind: the
  /// selection, which the next key would replace. It was that refusal as it stands before anything is sent, beside
  /// a count of 1 or no count at all, with no word that anything is selected.
  func testWhatComesBetweenTheSelectionAndTheTextSaysThatItIsStillSelected() throws {
    let interruptions: [(what: String, code: ErrorCode, come: (RefusedSubmitTests) -> Void)] = [
      ("a stop", .stopped, { t in _ = t.leases.stop(now: t.t0.addingTimeInterval(1)) }),
      ("the person's own key", .userActive, { t in _ = t.leases.noteUserInput(window: 7, now: t.t0.addingTimeInterval(1), kind: "key") }),
      ("the lock", .locked, { t in t.mac.locked = true }),
      ("the end of the lease", .notLeased, { t in t.runner.now = { [unowned t] in t.t0.addingTimeInterval(61) } }),
    ]
    for (what, code, come) in interruptions {
      for confirm in [false, true] {
        let which = "\(what), confirm \(confirm)"
        // A Select All that was pressed: whatever has the keyboard is selected.
        setUp()
        selectAllInTheMenu()
        mac.ignoreSetValue = true
        mac.focused = "field"
        mac.onMenuPress = { [unowned self] _ in come(self) }
        let pressed = try XCTUnwrap(refusal { try self.set("Pier 9", confirm: confirm) }, which)
        XCTAssertEqual(pressed.code, code, which)
        XCTAssertTrue(pressed.detail.hasSuffix(". Select All was pressed before that and no text followed, so what it selected is still selected: read the window before sending anything more"),
                      "\(which): \(pressed.detail)")
        XCTAssertEqual(pressed.extra["combos_sent"] as? Int, 1, which)
        XCTAssertEqual(pressed.extra["input_sent"] as? Bool, true, which)
        XCTAssertEqual(pressed.retryable, false, which)
        XCTAssertTrue(mac.allSelected, "\(which): what the field holds is still selected")
        XCTAssertTrue(mac.posted.isEmpty, "\(which): no key followed")
        XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") }, "\(which): no paste followed: \(mac.log)")
        XCTAssertFalse(submitted, which)
        XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"], which)

        // The field's own selection that was written: the whole of its text is selected.
        setUp()
        mac.ignoreSetValue = true
        mac.focused = "field"
        mac.onSelectWhole = { [unowned self] _ in come(self); return true }
        let written = try XCTUnwrap(refusal { try self.set("Pier 9", confirm: confirm) }, which)
        XCTAssertEqual(written.code, code, which)
        XCTAssertTrue(written.detail.hasSuffix(". What the field holds was selected through the field itself before that and no text followed, so it may still be selected: read the field before typing into it"),
                      "\(which): \(written.detail)")
        XCTAssertEqual(written.extra["selection_written"] as? Bool, true, which)
        XCTAssertNil(written.extra["combos_sent"], which)
        XCTAssertEqual(written.extra["input_sent"] as? Bool, true, which)
        XCTAssertEqual(written.retryable, false, which)
        XCTAssertTrue(mac.wholeSelected.contains("field"), "\(which): the field's text is still selected")
        XCTAssertTrue(mac.posted.isEmpty, "\(which): no key followed")
        XCTAssertFalse(submitted, which)
        XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"], which)
      }
    }

    // A field that read empty had nothing to select, and nothing is said of a selection.
    setUp()
    mac.values["field"] = ""
    mac.ignoreSetValue = true
    mac.focused = "field"
    mac.onPost = { [unowned self] _ in _ = self.leases.stop(now: self.t0.addingTimeInterval(1)) }
    let empty = try XCTUnwrap(refusal { try self.set("Pier 9", .event) })
    XCTAssertEqual(empty.code, .stopped)
    XCTAssertFalse(empty.detail.contains("selected"), empty.detail)
  }

  /// A refusal of the keys that names no reason is given `write_ignored`, which is right while the write is all
  /// that went. After a click for the keyboard it is not: the click gave the field the keyboard, the app's key
  /// window was another one after it, and the keys stopped there. What the click did is not known.
  func testAClickAndThenALostKeyWindowIsNotAnIgnoredWrite() throws {
    for confirm in [false, true] {
      setUp()
      selectAllInTheMenu()
      mac.ignoreSetValue = true
      mac.focused = "other"
      mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
      mac.onPost = { [unowned self] event in
        if case .mouse(.up, _, _, _, _, _) = event { self.mac.focused = "field"; self.mac.keyWindow = 8 }
      }
      let e = try XCTUnwrap(refusal { try self.set("Pier 9", confirm: confirm) }, "confirm \(confirm)")
      XCTAssertEqual(e.code, .needsForeground)
      XCTAssertEqual(e.extra["reason"] as? String, "delivery_unknown", e.detail)
      XCTAssertEqual(e.retryable, false)
      XCTAssertEqual(e.extra["focus_click"] as? Bool, true)
      XCTAssertEqual(e.detail, (confirm ? "nothing was submitted: " : "")
        + "textField \"Cabin note\" did not take the accessibility write, and it could not be typed instead: Target's key window is another window, so keys would go there; "
        + "retry with method foreground; input went for the keyboard before that, so read the window before sending anything more")
      XCTAssertFalse(mac.log.contains("menu Edit > Select All"), "\(mac.log)")
      XCTAssertFalse(submitted)
    }

    // The same on the refusal itself. A reason the keys gave is kept, with what they said of sending the call again.
    let info = mac.nodes["field"]!
    let why = ScreenError(.needsForeground, "Target's key window is another window")
    let alone = Runner<FakeMac>.notTyped(info, verdict: .ignored, expected: "Pier 9", actual: "Ferry ticket", why: why)
    XCTAssertEqual(alone.extra["reason"] as? String, "write_ignored")
    XCTAssertEqual(alone.retryable, true)
    let after = Runner<FakeMac>.notTyped(info, verdict: .ignored, expected: "Pier 9", actual: "Ferry ticket", why: why, sent: true)
    XCTAssertEqual(after.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(after.retryable, false)
    let named = ScreenError(.needsForeground, "Target has no Select All to press", retryable: true, extra: ["reason": "no_select_all"])
    let kept = Runner<FakeMac>.notTyped(info, verdict: .ignored, expected: "Pier 9", actual: "Ferry ticket", why: named, sent: true)
    XCTAssertEqual(kept.extra["reason"] as? String, "no_select_all")
    XCTAssertEqual(kept.retryable, true)
    XCTAssertFalse(kept.detail.contains("read the window"), kept.detail)
  }

  /// The refusal of the act's own check before a submit says `write_ignored` and "nothing else was sent" for the
  /// write alone. Key combinations are keys, as typed characters and a paste are: what they did is not known.
  /// A click or a written selection that no key followed gets neither reason: each is named, and the window is
  /// read first.
  func testTheCheckBeforeASubmitNamesWhatWentBesidesTheWrite() {
    let info = mac.nodes["field"]!
    func refused(keys: Bool = false, clicked: Bool = false, combos: Int = 0, selected: Bool = false) -> ScreenError {
      Runner<FakeMac>.notSubmitted(info, before: "Ferry ticket", now: "Ferry ticket", wanted: "Pier 9", keysWent: keys, pressed: false, clicked: clicked,
                                   combos: combos, selected: selected)
    }
    let first = "the field did not accept the text; nothing was submitted: "
    let alone = refused()
    XCTAssertEqual(alone.extra["reason"] as? String, "write_ignored")
    XCTAssertEqual(alone.retryable, false)
    XCTAssertEqual(alone.detail, first + "textField \"Cabin note\" reads as it did before the write, and nothing else was sent")

    // Keys of any kind: typed characters or a paste, a Select All, a Delete, whatever went before them.
    for e in [refused(keys: true), refused(combos: 1), refused(combos: 2), refused(clicked: true, combos: 1, selected: true), refused(keys: true, clicked: true, combos: 1, selected: true)] {
      XCTAssertEqual(e.extra["reason"] as? String, "delivery_unknown", e.detail)
      XCTAssertEqual(e.retryable, false)
      XCTAssertEqual(e.detail, first + "keys or a paste were sent for it and do not show, so read the window before sending anything more")
    }
    let besides: [(ScreenError, String)] = [
      (refused(clicked: true), "the field was clicked for the keyboard"),
      (refused(selected: true), "the field's text was selected through the field itself"),
      (refused(clicked: true, selected: true), "the field was clicked for the keyboard, the field's text was selected through the field itself"),
    ]
    for (e, went) in besides {
      XCTAssertNil(e.extra["reason"], e.detail)
      XCTAssertNil(e.retryable, "left to the act, which says no once input has left: \(e.detail)")
      XCTAssertEqual(e.detail, first + "\(went), and no key followed, so read the window before sending anything more")
    }
    XCTAssertEqual(refused(clicked: true).extra["focus_click"] as? Bool, true)
    XCTAssertEqual(refused(clicked: true, combos: 2).extra["focus_click"] as? Bool, true)
  }

  /// That check is told of everything the act sent, by the act. Each row reaches it through an act whose keys went
  /// and showed, and whose field holds what it held before by the time of the check: a field that the app fills
  /// again. The Select All and the Delete that carry an empty text are keys, and so is the text that was typed.
  /// It was `write_ignored`, "reads as it did before the write, and nothing else was sent", beside
  /// `combos_sent: 2`, under method event too, where no write went at all.
  func testAFieldThatReadsAsBeforeAfterItsKeysWentIsNotAnIgnoredWrite() throws {
    struct Row {
      let name: String
      var op = ActOp.setValue
      let text: String
      let method: InputMethod
      /// What the field holds before the act, and again by the time of the check.
      var holds = "Ferry ticket"
      var ignoresWrite = false
      var clicks = false
      let combos: Int?
      let typed: Int?
      /// Whether an accessibility write of the value went; nil where the row does not say.
      let wrote: Bool?
    }
    let rows = [
      Row(name: "an empty text under auto, after a write the field ignored", text: "", method: .auto, ignoresWrite: true, combos: 2, typed: nil, wrote: true),
      Row(name: "an empty text under event, where no write goes", text: "", method: .event, combos: 2, typed: nil, wrote: false),
      Row(name: "a text typed into an empty field under event, with no key combination", text: "Pier 9", method: .event, holds: "", combos: nil, typed: 6, wrote: false),
      Row(name: "an empty text under auto, after a click for the keyboard", text: "", method: .auto, ignoresWrite: true, clicks: true, combos: 2, typed: nil, wrote: true),
      Row(name: "a type over the same text, which the field keeps", op: .type, text: "Pier 9", method: .auto, holds: "Pier 9", combos: nil, typed: 6, wrote: nil),
    ]
    for row in rows {
      setUp()
      selectAllInTheMenu()
      mac.values["field"] = row.holds
      mac.ignoreSetValue = row.ignoresWrite
      mac.focused = row.clicks ? "other" : "field"
      if row.clicks { mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)] }
      // The keys arrive: a Delete empties the field, and a character goes in. Two settles of the act later the
      // field holds what it held before, which is the time of the act's check and not of the keys' own look.
      var keysShowed = false, settles = 0
      mac.onPost = { [unowned self] event in
        if case .mouse(.up, _, _, _, _, _) = event { self.mac.focused = "field" }
        guard row.op == .setValue, case .key(let key) = event, key.down, !key.flags.contains(.maskCommand) else { return }
        if key.keyCode == 51 { self.mac.values["field"] = "" } else if let s = key.unicode { self.mac.values["field", default: ""] += s } else { return }
        keysShowed = true
      }
      mac.onPause = { [unowned self] in
        guard keysShowed, self.mac.paused.last == 0.321 else { return }
        settles += 1
        if settles == 2 { self.mac.values["field"] = row.holds }
      }
      runner.refs.observe(7, size: mac.windows[7]!.frame.size)
      var a = ActRequest(op: row.op, window: 7)
      a.lease = "L"; a.target = .ref(runner.refs.ref(for: "field", window: 7)); a.text = row.text; a.method = row.method; a.confirm = true; a.settle = 0.321
      let e = try XCTUnwrap(refusal { try sentChecked(self.runner, self.mac, a) }, row.name)
      XCTAssertEqual(e.code, .failed, row.name)
      XCTAssertEqual(e.extra["reason"] as? String, "delivery_unknown", "\(row.name): \(e.detail)")
      XCTAssertEqual(e.retryable, false, row.name)
      XCTAssertEqual(e.detail, "the field did not accept the text; nothing was submitted: keys or a paste were sent for it and do not show, so read the window before sending anything more", row.name)
      XCTAssertEqual(e.extra["combos_sent"] as? Int, row.combos, row.name)
      XCTAssertEqual(e.extra["typed_chars"] as? Int, row.typed, row.name)
      XCTAssertEqual(e.extra["focus_click"] as? Bool, row.clicks ? true : nil, row.name)
      XCTAssertEqual(e.extra["input_sent"] as? Bool, true, row.name)
      if let wrote = row.wrote { XCTAssertEqual(mac.inputs.contains(.write), wrote, "\(row.name): \(mac.log)") }
      if row.op == .setValue { XCTAssertEqual(settles, 2, "\(row.name): the keys showed, and the field held its text again at the check") }
      XCTAssertEqual(mac.values["field"], row.holds, row.name)
      XCTAssertFalse(submitted, "\(row.name): \(mac.log)")
    }
  }
}
