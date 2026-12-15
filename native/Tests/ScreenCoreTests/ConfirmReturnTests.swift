import CoreGraphics
import XCTest
@testable import ScreenCore

/// The key code of Return.
private let returnKey: UInt16 = 36

/// The Return of a `confirm`: a field with no confirm action of its own is submitted by a Return key, and that key
/// goes to whatever has the app's keyboard. So it is sent only while the app names the field as its keyboard focus,
/// never on the field's own word for its focus, and not while a sheet of the field's window has the keyboard. The
/// reply says what the app named as the Return went. All strings are synthetic.
final class ConfirmReturnTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  private let field = "textField \"Stop\""
  private let sheet = "window 9 \"Save changes?\" (Target)"
  /// What a refusal says of a sheet that has the keyboard.
  private var over: String { "\(sheet) belongs to window 7 and has the keyboard, so a Return would go to it and not to \(field)" }
  /// How a refusal begins once a value is written by accessibility.
  private let written = "nothing was submitted: the value is written, and the Return that submits it was not sent. "
  private let goes = ", and a Return goes to whatever has the keyboard"
  private var click: String { "Click \(field) and send the Return alone (keys return with no target)" }
  private var afterFocus: String { " after a keyboard focus was written to \(field)" }

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", title: "Timetable", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Stop", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Search", value: "", frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 160, width: 200, height: 24))
    mac.values["field"] = ""
    mac.elementWindows = ["field": 7, "other": 7, "pw": 7]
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
  /// A value written to the field with `confirm`, as `set_field` with submit sends it.
  private func submit(_ text: String = "Harbour", to e: String = "field", _ method: InputMethod = .auto) throws -> JSON {
    try act(.setValue, ref(e)) { $0.text = text; $0.confirm = true; $0.method = method }
  }
  private func foregroundLease() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }
  private var returns: Int {
    mac.posted.filter { if case .key(let k) = $0, k.down, k.keyCode == returnKey { return true }; return false }.count
  }
  private var writes: [String] { mac.log.filter { $0.hasPrefix("set ") || $0.hasPrefix("insert ") } }
  private var focusWrites: Int { mac.log.filter { $0.hasPrefix("focus ") }.count }

  /// The app names the element a focus is written to, and the element says that it is focused.
  private func theAppFollowsAFocusWrite() {
    mac.onFocus = { [unowned self] e in
      self.mac.focused = e
      self.mac.states[e] = AXState(focused: true)
    }
  }
  /// An element says that it is focused once a focus is written to it, and the app goes on naming what it named.
  private func onlyTheFieldSaysItIsFocused() {
    mac.onFocus = { [unowned self] e in self.mac.states[e] = AXState(focused: true) }
  }
  /// Keys land in whatever the app names, as text.
  private func keysLand() {
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, k.keyCode != returnKey, let s = k.unicode, let at = self.mac.focused { self.mac.values[at, default: ""] += s }
    }
  }
  /// A sheet of window 7 takes the app's keyboard: the app's focused window is the sheet's, which window 7 owns,
  /// and the app names the sheet's default button.
  private func openTheSheet() {
    mac.windows[9] = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
    mac.nodes["save"] = NodeInfo(role: "AXButton", label: "Save", actions: ["AXPress"], frame: CGRect(x: 300, y: 260, width: 60, height: 30))
    mac.elementWindowSets["save"] = [9, 7]
    mac.keyWindow = 9
    mac.ownsFocused = true
    mac.focused = "save"
  }
  private func assertBlockedBySheet(_ e: ScreenError?, _ what: String, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(e?.extra["reason"] as? String, "blocked", "\(what): \(e?.detail ?? "nothing was refused")", file: file, line: line)
    XCTAssertEqual((e?.extra["blocked_by"] as? JSON)?["window"] as? Int, 9, what, file: file, line: line)
    XCTAssertEqual((e?.extra["blocked_by"] as? JSON)?["title"] as? String, "Save changes?", what, file: file, line: line)
    XCTAssertEqual(e?.retryable, false, "\(what): the sheet has the keyboard the next time too", file: file, line: line)
    XCTAssertEqual(returns, 0, "\(what): no Return went", file: file, line: line)
  }

  // MARK: 1. a sheet of the window has the keyboard

  /// A sheet over the field has the keyboard before anything is sent. The field says that it is focused once a
  /// focus is written to it, which is the word the Return used to go on, and the Return would press the sheet's
  /// default button. Nothing is sent: no value, no text, no focus and no key, behind and in front.
  func testNothingIsSentForASubmitUnderASheetOfTheWindow() throws {
    openTheSheet(); onlyTheFieldSaysItIsFocused()
    let value = error { try self.submit() }
    XCTAssertEqual(value?.code, .needsForeground)
    assertBlockedBySheet(value, "a value")
    XCTAssertEqual(value?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(value?.detail, over + ": the value was not written, and nothing was sent. Act in window 9 first")
    XCTAssertFalse(value?.detail.contains("nothing was submitted") ?? true, "the words for a value that is written are not said of this one")
    XCTAssertEqual(mac.values["field"], "")
    XCTAssertEqual(writes, [])
    XCTAssertEqual(focusWrites, 0)
    XCTAssertTrue(mac.posted.isEmpty)

    setUp(); openTheSheet(); onlyTheFieldSaysItIsFocused(); keysLand()
    let text = error { try self.act(.type, self.ref("field")) { $0.text = "Harbour"; $0.confirm = true } }
    XCTAssertEqual(text?.code, .needsForeground)
    assertBlockedBySheet(text, "text")
    XCTAssertEqual(text?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(text?.detail, over + ": the text was not typed, and nothing was sent. Act in window 9 first")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertTrue(mac.posted.isEmpty, "no character went either")
    XCTAssertNil(mac.values["save"], "nothing reached the sheet")

    // With the window in front the sheet still has the keyboard: the same answer, as a failure, and nothing is
    // brought forward for it.
    setUp(); openTheSheet(); onlyTheFieldSaysItIsFocused()
    try foregroundLease()
    let front = error { try self.submit("Harbour", .foreground) }
    XCTAssertEqual(front?.code, .failed)
    assertBlockedBySheet(front, "in front")
    XCTAssertEqual(front?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(front?.detail, over + ": the value was not written, and nothing was sent. Act in window 9 first")
    XCTAssertEqual(writes, [])
    XCTAssertFalse(mac.log.contains("activate 200"), "the window was not brought forward for a submit that cannot follow")
  }

  /// The sheet opens as the value lands. By then the value is written, and the refusal says so: the words a caller
  /// reads for a value that is written and not submitted, `input_sent` true, and the sheet to act in.
  func testASheetThatOpensAfterTheWriteHoldsTheReturnAndTheRefusalSaysThatTheValueIsWritten() throws {
    theAppFollowsAFocusWrite()
    mac.writesLandIn = { [unowned self] e in self.openTheSheet(); return e }
    let e = error { try self.submit() }
    XCTAssertEqual(e?.code, .needsForeground)
    assertBlockedBySheet(e, "behind")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "the value went")
    XCTAssertEqual(e?.detail, written + over + ". Act in window 9 first")
    XCTAssertEqual(mac.values["field"], "Harbour", "the value is where the refusal says it is")
    XCTAssertTrue(mac.posted.isEmpty)

    // In front the sheet keeps the keyboard when its window is raised.
    setUp(); theAppFollowsAFocusWrite()
    try foregroundLease()
    mac.raiseTakesKey = false
    mac.writesLandIn = { [unowned self] e in self.openTheSheet(); return e }
    let front = error { try self.submit("Harbour", .foreground) }
    XCTAssertEqual(front?.code, .failed)
    assertBlockedBySheet(front, "in front")
    XCTAssertEqual(front?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(front?.detail, written + over + ". Act in window 9 first")
    XCTAssertEqual(mac.values["field"], "Harbour")

    // An app that goes on naming the field while the sheet's window has its keyboard is not taken at that word:
    // keys posted to the app go to its key window.
    setUp(); theAppFollowsAFocusWrite()
    mac.writesLandIn = { [unowned self] e in self.openTheSheet(); self.mac.focused = "field"; return e }
    let named = error { try self.submit() }
    assertBlockedBySheet(named, "the app names the field")
    XCTAssertEqual(named?.detail, written + over + ". Act in window 9 first")
  }

  /// The same after text that was typed: the sheet opens once the last character is in. The text went and the
  /// same call would type it a second time, so the refusal is a failure that is not one to send again, in the
  /// background too, and it keeps its own sentence and the sheet.
  func testASheetThatOpensAfterTypedTextHoldsTheReturnAndTheRefusalSaysThatTheTextWent() {
    mac.focused = "field"
    keysLand()
    let landing = mac.onPost
    var characters = 0
    mac.onPost = { [unowned self] e in
      landing?(e)
      guard case .key(let k) = e else { return }
      if k.down, k.unicode != nil { characters += 1 } else if !k.down, characters == 7 { self.openTheSheet() }
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "Harbour"; $0.confirm = true } }
    XCTAssertEqual(e?.code, .failed)
    assertBlockedBySheet(e, "typed text")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 7)
    XCTAssertEqual(e?.detail, "the text was sent, and the Return that submits it was not: " + over
                   + ". Read the window before sending anything again, since the same call would send the text a second time. Act in window 9 first")
    XCTAssertEqual(mac.values["field"], "Harbour")
    XCTAssertNil(mac.values["save"])
  }

  /// A sheet that takes the keyboard while the app is asked after the focus write is what the caller is sent to,
  /// and not the button the app names in it.
  func testASheetThatOpensWhileTheAppIsAskedIsNamedInPlaceOfItsButton() {
    var focusWritten = 0
    mac.onFocus = { [unowned self] _ in
      focusWritten += 1
      // The first write is the one before the value. The second is the one for the Return.
      if focusWritten == 2 { self.openTheSheet() }
    }
    mac.focused = "other"
    let e = error { try self.submit() }
    XCTAssertEqual(e?.code, .needsForeground)
    assertBlockedBySheet(e, "after the focus write")
    XCTAssertEqual(e?.detail, written + over + ". Act in window 9 first")
    XCTAssertEqual(focusWritten, 2)
  }

  /// A field of the sheet is the target: the Return is meant for the window that has the keyboard, and goes.
  func testAFieldInsideTheSheetIsSubmittedByItsReturn() throws {
    openTheSheet()
    mac.elementWindowSets["field"] = [9, 7]
    mac.focused = "field"
    let r = try submit()
    XCTAssertEqual(r["confirmed"] as? String, "return")
    XCTAssertEqual(r["focused_at_confirm"] as? Bool, true)
    XCTAssertEqual(returns, 1)
    XCTAssertEqual(mac.values["field"], "Harbour")
  }

  /// A field that cannot say which window it is in, as one inside a popover cannot, gets no verdict from the
  /// window: the element the app names decides, for and against.
  func testAFieldThatCannotSayItsWindowIsJudgedByWhatTheAppNames() throws {
    openTheSheet()
    mac.elementWindows["field"] = nil
    mac.focused = "field"
    XCTAssertEqual(try submit()["confirmed"] as? String, "return")
    XCTAssertEqual(returns, 1)

    setUp(); openTheSheet(); onlyTheFieldSaysItIsFocused()
    mac.elementWindows["field"] = nil
    let e = error { try self.submit() }
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused")
    XCTAssertNil(e?.extra["blocked_by"])
    XCTAssertEqual(e?.detail, written + "Target kept its keyboard focus on button \"Save\"" + afterFocus + goes + ". " + click + ", or retry with method foreground")
    XCTAssertEqual(returns, 0)
  }

  /// The window that is named (pure): only one that belongs to the target, has the keyboard, is listed, and does
  /// not hold the field.
  func testWhichWindowIsSaidToHaveTheKeyboardOverAField() {
    let w = mac.windows[7]!
    XCTAssertNil(runner.windowOver("field", in: w), "the target window has the keyboard itself")
    openTheSheet()
    XCTAssertEqual(runner.windowOver("field", in: w)?.window.id, 9)
    XCTAssertNil(runner.windowOver("save", in: w), "an element of the sheet")
    mac.ownsFocused = false
    XCTAssertNil(runner.windowOver("field", in: w), "another window of the app is the key window check's to refuse")
    mac.ownsFocused = true
    mac.windows[9] = nil
    XCTAssertNil(runner.windowOver("field", in: w), "a window that is not listed is not one a caller can be sent to")
    mac.keyWindow = nil
    XCTAssertNil(runner.windowOver("field", in: w), "the app names no window")
  }

  /// A field with a confirm action of its own is submitted by it under a sheet too: the action is the field's,
  /// and no key is sent. One that refuses the action outright comes down to the Return, which is held.
  func testAConfirmActionUnderASheetIsTheFieldsOwnAndItsReturnIsHeld() throws {
    openTheSheet(); onlyTheFieldSaysItIsFocused()
    mac.nodes["field"]!.actions = ["AXConfirm"]
    let r = try submit()
    XCTAssertEqual(r["confirmed"] as? String, "ax_confirm")
    XCTAssertNil(r["focused_at_confirm"], "no key went, so nothing is said of the keyboard")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["field"], "Harbour")

    setUp(); openTheSheet(); onlyTheFieldSaysItIsFocused()
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.performResults["AXConfirm"] = .unsupported("refused")
    let e = error { try self.submit() }
    XCTAssertEqual(e?.code, .needsForeground)
    assertBlockedBySheet(e, "the action was refused")
    XCTAssertEqual(e?.detail, written + over + ". Act in window 9 first")
    XCTAssertEqual(mac.values["field"], "Harbour")
  }

  // MARK: 2. the app has to name the field

  /// The field's own word for its focus does not send the Return. The app goes on naming another field after the
  /// focus was written, so the Return would go there: it is not sent, and the refusal says that the value is
  /// written, what the app names, and the way on.
  func testTheReturnIsNotSentOnTheFieldsOwnWord() {
    onlyTheFieldSaysItIsFocused()
    mac.focused = "other"
    let e = error { try self.submit() }
    XCTAssertEqual(mac.states["field"]?.focused, true, "the field says that it is focused")
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(e?.retryable, false, "the same call would end the same way")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "the value went")
    XCTAssertEqual(e?.detail, written + "Target kept its keyboard focus on textField \"Search\"" + afterFocus + goes + ". " + click + ", or retry with method foreground")
    XCTAssertEqual(mac.values["field"], "Harbour")
    XCTAssertEqual(returns, 0, "no Return went to the other field")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(focusWrites, 2, "before the value and before the Return")
  }

  /// An app that names no element, or only what the field is inside, has not said that the field has the
  /// keyboard: the Return is not sent on a focus write that the field merely took. So it is for a field that
  /// refuses the write, and with the window in front.
  func testAnAppThatDoesNotNameTheFieldGetsNoReturn() throws {
    // It names nothing.
    onlyTheFieldSaysItIsFocused()
    let nothing = error { try self.submit() }
    XCTAssertEqual(nothing?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(nothing?.detail, written + "Target names no element as its keyboard focus" + afterFocus + goes + ". " + click + ", or retry with method foreground")
    XCTAssertEqual(returns, 0)

    // It names the page the field is in.
    setUp(); onlyTheFieldSaysItIsFocused()
    mac.nodes["web"] = NodeInfo(role: "AXWebArea", label: "Routes", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.parents = ["field": "web", "other": "web"]
    mac.focused = "web"
    let around = error { try self.submit() }
    XCTAssertEqual(around?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(around?.detail, written + "Target names only what \(field) is inside as its keyboard focus" + afterFocus + goes + ". " + click + ", or retry with method foreground")
    XCTAssertEqual(returns, 0)

    // The field refuses the focus that is written for the Return.
    setUp(); theAppFollowsAFocusWrite()
    mac.writesLandIn = { [unowned self] e in self.mac.focused = "other"; self.mac.refusesFocus = ["field"]; return e }
    let refused = error { try self.submit() }
    XCTAssertEqual(refused?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(refused?.detail, written + "\(field) refused the keyboard focus that was written to it" + goes + ". " + click + ", or retry with method foreground")
    XCTAssertEqual(returns, 0)

    // In front the same call is no way on, and is not named as one.
    setUp(); onlyTheFieldSaysItIsFocused()
    try foregroundLease()
    mac.focused = "other"
    let front = error { try self.submit("Harbour", .foreground) }
    XCTAssertEqual(front?.code, .failed)
    XCTAssertEqual(front?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(front?.detail, written + "Target kept its keyboard focus on textField \"Search\"" + afterFocus + goes + ". " + click)
    XCTAssertEqual(returns, 0)
  }

  /// A focus write can take a moment to show, also in an app that named nothing before it. So after the write for
  /// the Return the app is asked again every 0.05 s, six times at most, whatever it answers: an app that names
  /// nothing is waited for as one that names another element is. Read off the pauses the scripted desktop was
  /// asked for.
  func testAnAppThatNamesTheFieldAMomentAfterTheFocusWriteGetsItsReturn() throws {
    var at = 0, sentAt: Int?
    /// The app names nothing, and the field says that it is focused once a focus is written to it. `then` runs at
    /// the write for the Return, which is the second one: the first is the one before the value.
    func atTheWriteForTheReturn(_ then: @escaping (String) -> Void) {
      setUp()
      (at, sentAt) = (0, nil)
      var focusWritten = 0
      mac.onFocus = { [unowned self] e in
        self.mac.states[e] = AXState(focused: true)
        focusWritten += 1
        guard focusWritten == 2 else { return }
        at = self.mac.paused.count
        then(e)
      }
      mac.onPost = { [unowned self] e in
        if case .key(let k) = e, k.down, k.keyCode == returnKey { sentAt = self.mac.paused.count }
      }
    }
    /// The app comes to name the field during the pause that is number `late` after that write. Never, for nil.
    func namedLate(_ late: Int?) {
      atTheWriteForTheReturn { [unowned self] e in
        self.mac.onPause = { if let late, self.mac.paused.count - at == late { self.mac.focused = e } }
      }
    }
    /// The pauses between the write for the Return and the Return.
    func beforeTheReturn() -> [Double] { Array(mac.paused[at..<(sentAt ?? at)]) }
    /// The pauses of 0.05 s that followed the write for the Return, where no Return went.
    func beforeTheRefusal() -> Int { mac.paused[at...].prefix { $0 == 0.05 }.count }

    // Named during the third pause: the fourth look finds the keyboard on the field, and the Return goes.
    namedLate(3)
    var r = try submit()
    XCTAssertEqual([returns, focusWrites], [1, 2])
    XCTAssertEqual(r["confirmed"] as? String, "return")
    XCTAssertEqual(r["focused_at_confirm"] as? Bool, true)
    XCTAssertEqual(beforeTheReturn(), [0.05, 0.05, 0.05], "no longer than it took")
    XCTAssertEqual(mac.values["field"], "Harbour")
    // Named during the last pause there is: the look after it still counts.
    namedLate(6)
    r = try submit()
    XCTAssertEqual([returns, focusWrites], [1, 2])
    XCTAssertEqual(r["focused_at_confirm"] as? Bool, true)
    XCTAssertEqual(beforeTheReturn(), [0.05, 0.05, 0.05, 0.05, 0.05, 0.05])
    // Never named: refused as an app that names nothing is, after 0.3 s and not a look more.
    namedLate(nil)
    let never = error { try self.submit() }
    XCTAssertEqual(never?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(never?.detail, written + "Target names no element as its keyboard focus" + afterFocus + goes + ". " + click + ", or retry with method foreground")
    XCTAssertEqual([returns, focusWrites], [0, 2])
    XCTAssertEqual(beforeTheRefusal(), 6)
    // With the window in front it is the same wait and the same refusal, which names no further retry.
    setUp()
    try foregroundLease()
    mac.onFocus = { [unowned self] e in self.mac.states[e] = AXState(focused: true); at = self.mac.paused.count }
    let front = error { try self.submit("Harbour", .foreground) }
    XCTAssertEqual(front?.code, .failed)
    XCTAssertEqual(front?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(front?.detail, written + "Target names no element as its keyboard focus" + afterFocus + goes + ". " + click)
    XCTAssertEqual(returns, 0)
    XCTAssertEqual(beforeTheRefusal(), 6)
    // The same wait for an app that names the page the field is in, and comes to name the field.
    namedLate(2)
    mac.nodes["web"] = NodeInfo(role: "AXWebArea", label: "Routes", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.parents = ["field": "web", "other": "web"]
    mac.focused = "web"
    r = try submit()
    XCTAssertEqual([returns, focusWrites], [1, 2])
    XCTAssertEqual(beforeTheReturn(), [0.05, 0.05])
    // An app that stops answering once the focus is written is asked once more and no further.
    atTheWriteForTheReturn { [unowned self] _ in self.mac.focusUnread = true }
    let silent = error { try self.submit() }
    XCTAssertEqual(silent?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual([returns, focusWrites], [0, 2])
    XCTAssertEqual(beforeTheRefusal(), 1, "one more look")
  }

  /// After text that was typed the same call would type it a second time: the refusal says that the text went,
  /// and names the click and the Return alone.
  func testAReturnThatIsNotSentAfterTypedTextSaysThatTheTextWent() {
    mac.focused = "field"
    keysLand()
    let landing = mac.onPost
    var characters = 0
    mac.onPost = { [unowned self] e in
      landing?(e)
      guard case .key(let k) = e else { return }
      if k.down, k.unicode != nil { characters += 1 } else if !k.down, characters == 7 { self.mac.focused = "other" }
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "Harbour"; $0.confirm = true } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 7)
    XCTAssertEqual(e?.detail, "the text was sent, and the Return that submits it was not: Target kept its keyboard focus on textField \"Search\"" + afterFocus + goes
                   + ". Read the window before sending anything again, since the same call would send the text a second time. "
                   + "To submit it, click \(field) and send the Return alone (keys return with no target)")
    XCTAssertEqual(mac.values["field"], "Harbour")
    XCTAssertEqual(returns, 0)
  }

  /// A password field is only ever called that, a click is not named as the way to one, and nothing of the value
  /// or of the field's label is in the refusal.
  func testAPasswordFieldIsNotNamedAndNotClicked() {
    onlyTheFieldSaysItIsFocused()
    let e = error { try self.submit("tide-0412", to: "pw") }
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(e?.detail, written + "Target names no element as its keyboard focus after a keyboard focus was written to a password field" + goes + ". Retry with method foreground")
    XCTAssertFalse(e?.detail.contains("Passphrase") ?? true)
    XCTAssertFalse(e?.detail.contains("tide") ?? true)
    XCTAssertEqual(returns, 0)
  }

  /// A press that went for a page's focus before the write is still named on the refusal, as on a refused write.
  func testAPressThatWentForThePagesFocusIsStillNamed() {
    // A page in the window that is in front: the field does not say that it has the page's focus, so it is pressed
    // for it before the value is written.
    mac.webArea = ["field", "other"]
    mac.front = 200
    mac.nodes["field"]!.actions = ["AXPress"]
    mac.focused = "other"
    mac.onPress = { [unowned self] e in self.mac.focused = e }
    // The page takes the value into the field and moves its focus on.
    mac.writesLandIn = { [unowned self] e in self.mac.focused = "other"; return e }
    let e = error { try self.submit("Harbour", .ax) }
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused", e?.detail ?? "nothing was refused")
    XCTAssertEqual(e?.extra["focus_press"] as? Bool, true)
    XCTAssertTrue(mac.log.contains("perform field AXPress"))
    XCTAssertEqual(returns, 0)
  }

  /// The looks before the focus write for a Return can wait on an app that is slow to answer, so what stops an act
  /// is asked again after them: a screen that was locked meanwhile gets no focus write and no Return.
  func testALockThatComesWhileTheAppIsAskedHoldsTheFocusWriteAndTheReturn() {
    theAppFollowsAFocusWrite()
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.performResults["AXConfirm"] = .unsupported("refused")
    // The app names another field as the value lands, and the screen is locked as the field refuses its action.
    mac.writesLandIn = { [unowned self] e in self.mac.focused = "other"; return e }
    mac.onPerform = { [unowned self] _ in self.mac.locked = true }
    let e = error { try self.submit() }
    XCTAssertEqual(e?.code, .locked, e?.detail ?? "nothing was refused")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "the value went")
    XCTAssertEqual(mac.values["field"], "Harbour")
    XCTAssertEqual(focusWrites, 1, "the one before the value, and none for the Return")
    XCTAssertEqual(returns, 0)
  }

  // MARK: 3. an app that does not answer

  /// A look that the app does not answer is not a look that found the keyboard somewhere else. Nothing is written
  /// on it and no key goes. After a value that accessibility wrote the same call may be sent again. After typed
  /// text it may not.
  func testAnAppThatDoesNotAnswerGetsNoFocusWriteAndNoReturn() {
    theAppFollowsAFocusWrite()
    mac.writesLandIn = { [unowned self] e in self.mac.focusUnread = true; return e }
    let e = error { try self.submit() }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(e?.retryable, true, "the same value written again leaves the same value")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(e?.detail, written + "Target did not answer which element has its keyboard focus, so \(field) is not known to have it. Target may be busy, so send the call again")
    XCTAssertEqual(focusWrites, 1, "the one before the value, and none on a read that failed")
    XCTAssertEqual(returns, 0)

    setUp()
    mac.focused = "field"
    keysLand()
    let landing = mac.onPost
    var characters = 0
    mac.onPost = { [unowned self] e in
      landing?(e)
      guard case .key(let k) = e else { return }
      if k.down, k.unicode != nil { characters += 1 } else if !k.down, characters == 7 { self.mac.focusUnread = true }
    }
    let typed = error { try self.act(.type, self.ref("field")) { $0.text = "Harbour"; $0.confirm = true } }
    XCTAssertEqual(typed?.extra["reason"] as? String, "focus_unknown", typed?.detail ?? "nothing was refused")
    XCTAssertEqual(typed?.retryable, false, "the same call would type the text a second time")
    XCTAssertEqual(typed?.detail, "the text was sent, and the Return that submits it was not: Target did not answer which element has its keyboard focus, so \(field) is not known to have it. "
                   + "Read the window before sending anything again, since the same call would send the text a second time")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(returns, 0)
  }

  // MARK: 4. what the reply says of the keyboard

  /// The app names the field itself: the Return goes with nothing written for it, and the reply says so.
  func testTheReplySaysThatTheAppNamedTheFieldItself() throws {
    theAppFollowsAFocusWrite()
    let r = try submit()
    XCTAssertEqual(r["confirmed"] as? String, "return")
    XCTAssertEqual(r["focused_at_confirm"] as? Bool, true)
    XCTAssertNil(r["option_at_confirm"])
    XCTAssertNil(r["confirm_option"])
    XCTAssertEqual(returns, 1)
    XCTAssertEqual(focusWrites, 1, "the one before the value: the app names the field by the Return")

    // The app names another field as the value lands, and the field once the focus is written again.
    setUp(); theAppFollowsAFocusWrite()
    mac.writesLandIn = { [unowned self] e in self.mac.focused = "other"; return e }
    let again = try submit()
    XCTAssertEqual(again["confirmed"] as? String, "return")
    XCTAssertEqual(again["focused_at_confirm"] as? Bool, true)
    XCTAssertEqual(focusWrites, 2)
    XCTAssertEqual(returns, 1)
  }

  /// The app names an option of a list the field owns, as a combo box does while a row of its open list is
  /// active. The keyboard is the field's, so the Return goes, and the reply does not read as a plain confirm: it
  /// says that the keyboard was on an option, and which. It does not say that the app named the field itself.
  func testAReturnOnAnOptionOfTheFieldsListSaysSo() throws {
    mac.nodes["option"] = NodeInfo(role: "AXStaticText", label: "Harbour Street", frame: CGRect(x: 150, y: 230, width: 200, height: 20))
    mac.owned["field"] = ["option"]
    mac.focused = "option"
    onlyTheFieldSaysItIsFocused()
    let r = try submit()
    XCTAssertEqual(r["confirmed"] as? String, "return")
    XCTAssertEqual(r["option_at_confirm"] as? Bool, true)
    XCTAssertEqual((r["confirm_option"] as? JSON)?["role"] as? String, "staticText")
    XCTAssertEqual((r["confirm_option"] as? JSON)?["label"] as? String, "Harbour Street")
    XCTAssertNil(r["focused_at_confirm"])
    XCTAssertEqual(returns, 1)

    // The option of a password field's list is not named: the mark alone.
    setUp()
    mac.nodes["option"] = NodeInfo(role: "AXStaticText", label: "Harbour Street", frame: CGRect(x: 150, y: 230, width: 200, height: 20))
    mac.owned["pw"] = ["option"]
    mac.focused = "option"
    let secret = try submit("tide-0412", to: "pw")
    XCTAssertEqual(secret["confirmed"] as? String, "return")
    XCTAssertEqual(secret["option_at_confirm"] as? Bool, true)
    XCTAssertNil(secret["confirm_option"])

    // A place to type inside what the field owns takes the keys itself: that is another element.
    setUp(); onlyTheFieldSaysItIsFocused()
    mac.nodes["filter"] = NodeInfo(role: "AXTextField", label: "Filter", frame: CGRect(x: 150, y: 230, width: 200, height: 20))
    mac.owned["field"] = ["filter"]
    mac.focused = "filter"
    let editor = error { try self.submit() }
    XCTAssertEqual(editor?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(returns, 0)
  }

  /// The option is what the app named at the last look, and at no earlier one (pure).
  func testTheOptionIsWhatTheLastLookNamed() {
    mac.nodes["option"] = NodeInfo(role: "AXStaticText", label: "Harbour Street", frame: CGRect(x: 150, y: 230, width: 200, height: 20))
    mac.owned["field"] = ["option"]
    var watch = FieldWatch<String>()
    mac.focused = "option"
    XCTAssertEqual(runner.fieldFocus("field", pid: 200, &watch), .onField)
    XCTAssertEqual(watch.option, "option")
    mac.focused = "field"
    XCTAssertEqual(runner.fieldFocus("field", pid: 200, &watch), .onField)
    XCTAssertNil(watch.option, "the app names the field itself")
    mac.focused = "option"
    XCTAssertEqual(runner.fieldFocus("field", pid: 200, &watch), .onField)
    mac.focused = nil
    XCTAssertEqual(runner.fieldFocus("field", pid: 200, &watch), .nothing)
    XCTAssertNil(watch.option, "the app names nothing")
  }

  /// For a text field an element inside it is where its text is edited: the Return goes, and the reply does not
  /// say that the app named the field itself. A stepper with the keyboard on something inside it is not that
  /// element, as for any focus that is written (focusWrite).
  func testAnElementInsideATextFieldCountsAndOneInsideAStepperDoesNot() throws {
    mac.nodes["inner"] = NodeInfo(role: "AXGroup", frame: CGRect(x: 152, y: 202, width: 196, height: 20))
    mac.parents["inner"] = "field"
    mac.focused = "inner"
    let r = try submit()
    XCTAssertEqual(r["confirmed"] as? String, "return")
    XCTAssertNil(r["focused_at_confirm"])
    XCTAssertNil(r["option_at_confirm"])
    XCTAssertEqual(returns, 1)

    setUp()
    mac.nodes["stepper"] = NodeInfo(role: "AXIncrementor", label: "Copies", value: "1", actions: ["AXIncrement"], frame: CGRect(x: 150, y: 240, width: 20, height: 24))
    mac.nodes["part"] = NodeInfo(role: "AXButton", frame: CGRect(x: 150, y: 240, width: 20, height: 12))
    mac.parents["part"] = "stepper"
    mac.focused = "part"
    let e = error { try self.submit("5", to: "stepper") }
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused", e?.detail ?? "nothing was refused")
    XCTAssertEqual(e?.detail, written + "Target names an element inside incrementor \"Copies\" as its keyboard focus after a keyboard focus was written to incrementor \"Copies\"" + goes
                   + ". Click incrementor \"Copies\" and send the Return alone (keys return with no target), or retry with method foreground")
    XCTAssertEqual(returns, 0)
  }

  // MARK: 5. the refusal by what went before the Return (pure)

  func testWhatAReturnThatWasNotSentSaysGoesByWhatWentBeforeIt() {
    typealias R = Runner<FakeMac>
    let w = mac.windows[7]!, info = mac.nodes["field"]!, secret = mac.nodes["pw"]!
    let dialog = Blocker(window: WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: .zero), modal: true)
    let elsewhere = ReturnHeld.notNamed(.elsewhere, other: "textField \"Search\"", wrote: true)
    let kept = "Target kept its keyboard focus on textField \"Search\"" + afterFocus + goes

    // A value that went by keys: the window is read first, and the same call is not said to send it twice.
    let keyed = R.returnNotSent(elsewhere, w, info, value: true, sent: true, byKeys: true, foreground: false)
    XCTAssertEqual(keyed.code, .failed)
    XCTAssertEqual(keyed.retryable, false)
    XCTAssertEqual(keyed.detail, "the value was sent by keys, and the Return that submits it was not: " + kept
                   + ". Read the window before sending anything again. To submit it, click \(field) and send the Return alone (keys return with no target)")
    // A Return with no text before it: nothing went at all.
    let bare = R.returnNotSent(elsewhere, w, info, value: false, sent: false, byKeys: false, foreground: false)
    XCTAssertEqual(bare.detail, "nothing was submitted: no text was sent, and neither was the Return that submits what the field holds. " + kept + ". " + click + ", or retry with method foreground")
    XCTAssertEqual(bare.retryable, false)
    // Text that accessibility inserted went: the same call would insert it again.
    let inserted = R.returnNotSent(elsewhere, w, info, value: false, sent: true, byKeys: false, foreground: false)
    XCTAssertTrue(inserted.detail.hasPrefix("the text was sent, and the Return that submits it was not: "), inserted.detail)
    XCTAssertEqual(inserted.retryable, false)
    // The app named the field at one look and another element at the next: no focus was written between them.
    let unwritten = R.returnNotSent(.notNamed(.elsewhere, other: "textField \"Search\"", wrote: nil), w, info, value: true, sent: true, byKeys: false, foreground: false)
    XCTAssertEqual(unwritten.detail, written + "Target has its keyboard focus on textField \"Search\"" + goes + ". " + click + ", or retry with method foreground")

    // A sheet: needs_foreground behind while nothing went that would go twice, a failure once keys went and in front.
    let sheet = ReturnHeld.window(dialog)
    XCTAssertEqual(R.returnNotSent(sheet, w, info, value: true, sent: true, byKeys: false, foreground: false).code, .needsForeground)
    XCTAssertEqual(R.returnNotSent(sheet, w, info, value: true, sent: true, byKeys: true, foreground: false).code, .failed)
    XCTAssertEqual(R.returnNotSent(sheet, w, info, value: true, sent: true, byKeys: false, foreground: true).code, .failed)
    XCTAssertEqual(R.returnNotSent(sheet, w, info, value: true, sent: false, byKeys: false, foreground: false, first: true).code, .needsForeground)
    for refusal in [R.returnNotSent(sheet, w, info, value: true, sent: true, byKeys: false, foreground: false),
                    R.returnNotSent(sheet, w, info, value: false, sent: true, byKeys: true, foreground: true),
                    R.returnNotSent(sheet, w, info, value: true, sent: false, byKeys: false, foreground: false, first: true)] {
      XCTAssertEqual(refusal.extra["reason"] as? String, "blocked")
      XCTAssertEqual((refusal.extra["blocked_by"] as? JSON)?["window"] as? Int, 9)
      XCTAssertEqual(refusal.retryable, false)
    }

    // An app that did not answer: one to send again only where a value was written by accessibility.
    XCTAssertEqual(R.returnNotSent(.unread, w, info, value: true, sent: true, byKeys: false, foreground: false).retryable, true)
    XCTAssertEqual(R.returnNotSent(.unread, w, info, value: true, sent: true, byKeys: true, foreground: false).retryable, false)
    XCTAssertEqual(R.returnNotSent(.unread, w, info, value: false, sent: true, byKeys: true, foreground: false).retryable, false)

    // A password field: no click is named, in front nothing is, and after keys the window is read.
    let noName = ReturnHeld.notNamed(.nothing, other: nil, wrote: true)
    let nothing = "Target names no element as its keyboard focus after a keyboard focus was written to a password field" + goes
    XCTAssertEqual(R.returnNotSent(noName, w, secret, value: true, sent: true, byKeys: false, foreground: true).detail, written + nothing)
    XCTAssertEqual(R.returnNotSent(noName, w, secret, value: true, sent: true, byKeys: true, foreground: false).detail,
                   "the value was sent by keys, and the Return that submits it was not: " + nothing + ". Read the window before sending anything again")
  }
}
