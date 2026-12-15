import CoreGraphics
import XCTest
@testable import ScreenCore

/// One thing the fake Mac took in during an act, by kind and in the order it came (FakeMac.inputs).
enum FakeInput: Equatable {
  /// A value or a text written through accessibility: a value of either kind, a text put in through the selection,
  /// an insert.
  case write
  /// An accessibility action the app did not refuse outright, by its name.
  case action(String)
  /// A selection that was written: the whole of a field's text, a row, a child of a list.
  case selection
  /// Any other attribute that was written.
  case attribute
  /// An event that was posted, but for a pointer that only moved.
  case event(InputEvent)
  /// A menu command that was pressed, by its path.
  case menu(String)
  /// A paste that was pressed.
  case paste
}

/// The list a thread keeps of what a fake Mac took in (FakeMac.inputs). It is an object, so that the thread keeps the
/// one list and an input is added to it where it is. Kept in the thread's dictionary as a value, the list was read
/// out whole, added to and stored again for every input, and a test that posts many events copied it each time.
final class FakeInputs {
  var list: [FakeInput] = []
  /// The Mac whose inputs these are. A test makes its own Mac, and what another Mac took in is not its to answer
  /// for: the list is emptied when another Mac comes to it (FakeMac.inputsOnThisThread).
  weak var mac: FakeMac?
}

extension FakeMac {
  /// What this Mac took in since a test last cleared it, by kind. Kept by thread, as `inputSeen` is and for the same
  /// reason. `sentChecked` holds what a refusal says was not sent to it (SentWords). The list is this Mac's alone,
  /// so it starts empty in every test that makes its own Mac, whether or not the test goes through `sentChecked`.
  var inputs: [FakeInput] {
    get { inputsOnThisThread.list }
    set { inputsOnThisThread.list = newValue }
  }
  private static let inputsKey = "FakeMac.inputs"
  /// The thread's list, made this Mac's: one that another Mac left there is emptied first.
  private var inputsOnThisThread: FakeInputs {
    let thread = Thread.current.threadDictionary
    let kept = thread[FakeMac.inputsKey] as? FakeInputs ?? FakeInputs()
    if kept.mac !== self {
      kept.list = []
      kept.mac = self
      thread[FakeMac.inputsKey] = kept
    }
    return kept
  }
  /// One input, added to the list where it is kept.
  func noted(_ kind: FakeInput) { inputsOnThisThread.list.append(kind) }
  /// Input reached this Mac: the flag, and what kind it was.
  func saw(_ kind: FakeInput) { noted(kind); inputSeen = true }
}

/// What a refusal says was not sent, held against what the fake Mac took in during the act. Each such phrase is a
/// promise that a caller acts on. After "nothing was sent" it sends the same call again. After "nothing else was
/// sent", and after the reason `write_ignored`, which the skill and the notes read the same way, it sends the value
/// another way. After "nothing was typed" it types. So a phrase is listed here with the input that breaks it, and a
/// refusal that says less than its act sent fails in the first test that reaches it, whichever sentence it is.
/// A phrase that is not listed promises nothing here: "nothing more was typed" and "the remaining keys were not
/// sent" say what stopped, after input that the refusal names.
enum SentWords {
  /// The broken promises of one refusal, as sentences for a failure; none where it keeps its word. `seen` is the
  /// fake's own flag that input reached it, of whatever kind.
  static func broken(by e: ScreenError, after inputs: [FakeInput], seen: Bool = false) -> [String] {
    let said = e.detail.lowercased()
    var broken: [String] = []
    func promise(_ phrases: [String], kept: Bool, _ what: String) {
      for phrase in phrases where !kept && said.contains(phrase) { broken.append("the refusal says \"\(phrase)\" and \(what)") }
    }
    let keys = inputs.compactMap { input -> KeyEventSpec? in
      if case .event(.key(let key)) = input, key.down { return key }
      return nil
    }
    let pointer = inputs.contains { input in
      if case .event(.mouse) = input { return true }
      if case .event(.scroll) = input { return true }
      return false
    }
    let actions = inputs.compactMap { input -> String? in
      if case .action(let name) = input { return name }
      return nil
    }
    let menus = inputs.compactMap { input -> String? in
      if case .menu(let path) = input { return path }
      return nil
    }
    func mark(_ key: String) -> Bool { e.extra[key] as? Bool == true || (e.extra[key] as? Int ?? 0) > 0 }

    // Nothing at all: no input of any kind reached the app, and the refusal's own flag says the same.
    promise(["nothing was sent", "nothing was done", "sent nothing"], kept: !seen && inputs.isEmpty && e.extra["input_sent"] as? Bool != true,
            "input of the act went")

    // Nothing but the write. The words and the reason say the same, so both are held: no count and no mark of
    // other input stands beside them, and the fake took in nothing but writes of the value, and the press for a
    // page's focus where the refusal marks one (`focus_press`).
    let besides = inputs.filter { input in
      if input == .write { return false }
      if input == .action("AXPress"), e.extra["focus_press"] as? Bool == true { return false }
      return true
    }
    let marked = ["combos_sent", "typed_chars", "focus_click", "selection_written"].filter(mark)
    let alone = besides.isEmpty && marked.isEmpty
    promise(["nothing else was sent"], kept: alone, "more than the write went: \(besides) \(marked)")
    if e.extra["reason"] as? String == "write_ignored", !alone {
      broken.append("the refusal names write_ignored, which says that nothing else was sent, and more than the write went: \(besides) \(marked)")
    }

    // By kind. A key that goes down with Command held is a shortcut and types nothing.
    let typed = keys.contains { !$0.flags.contains(.maskCommand) } || inputs.contains(.paste)
    promise(["nothing was typed"], kept: !typed, "a key that types went, or a paste")
    promise(["no key was sent"], kept: keys.isEmpty && menus.isEmpty, "a key went, or a menu command in its place")
    promise(["nothing was written"], kept: !inputs.contains(.write), "a value or a text was written")
    promise(["nothing was clicked", "none was sent"], kept: !pointer, "a pointer event went")
    promise(["nothing was pressed"], kept: actions.isEmpty && !pointer && keys.isEmpty, "an action, a pointer event or a key went")
    promise(["nothing was submitted"], kept: !actions.contains("AXConfirm") && !keys.contains { $0.keyCode == 36 || $0.keyCode == 76 },
            "the confirm action or a Return went")
    let selectAll = menus.contains { $0.hasSuffix("Select All") } || keys.contains { $0.keyCode == 0 && $0.flags.contains(.maskCommand) }
    promise(["none was pressed"], kept: !selectAll, "a Select All went")
    return broken
  }
}

/// Runs one act on the fake Mac and holds the answer to what the fake took in. Every reply and every refusal says
/// `input_sent`, and input that reached the fake is never answered as not sent. The act helpers of the runner's
/// tests go through here, so a new way of sending that forgets the mark (Delivery.went) fails in the first test
/// that uses it.
func sentChecked(_ runner: Runner<FakeMac>, _ mac: FakeMac, _ a: ActRequest, file: StaticString = #filePath, line: UInt = #line) throws -> JSON {
  mac.inputSeen = false
  mac.inputs = []
  do {
    let reply = try runner.act(a)
    XCTAssertNotNil(reply["input_sent"] as? Bool, "\(a.op.rawValue): a reply says input_sent", file: file, line: line)
    if mac.inputSeen {
      XCTAssertEqual(reply["input_sent"] as? Bool, true, "\(a.op.rawValue): input reached the app and the reply says none was sent", file: file, line: line)
    }
    return reply
  } catch let e as ScreenError {
    XCTAssertNotNil(e.extra["input_sent"] as? Bool, "\(a.op.rawValue): a refusal says input_sent: \(e.detail)", file: file, line: line)
    if mac.inputSeen {
      XCTAssertEqual(e.extra["input_sent"] as? Bool, true, "\(a.op.rawValue): input reached the app and the refusal says none was sent: \(e.detail)", file: file, line: line)
    }
    // The sentence and the reason are held to the same. What a refusal says was not sent is a promise, and what the
    // fake took in shows whether it is kept: nothing at all, nothing but the write, or nothing of one kind.
    for promise in SentWords.broken(by: e, after: mac.inputs, seen: mac.inputSeen) {
      XCTFail("\(a.op.rawValue): \(promise): \(e.detail)", file: file, line: line)
    }
    throw e
  }
}

/// `input_sent` on the reply to an act and on its refusal: whether input went out to the app. It has its own mark,
/// set where an event is posted and where the app answers an accessibility action or write, so it is false after a
/// write the app refused and after a step that is only on the way to input (the keyboard moved to a field, the
/// window brought forward). `retryable` is still set from whether the act had begun, so the two can differ.
final class SentTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", title: "Timetable", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress", "AXShowMenu"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Search", value: "", frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    mac.nodes["box"] = NodeInfo(role: "AXCheckBox", label: "Wrap", value: "0", actions: ["AXPress"], frame: CGRect(x: 150, y: 260, width: 60, height: 30))
    mac.values = ["box": "0"]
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
  private func wrote() -> Bool {
    mac.log.contains { l in ["perform ", "insert ", "paste ", "menu ", "replace-selection ", "attr "].contains { l.hasPrefix($0) } }
  }

  /// Refused before anything went. Some of these asked the app for a write and were told no: the act had begun, so
  /// the old mark was up, and still nothing was sent.
  func testARefusalBeforeAnythingWentSaysNothingWasSent() throws {
    let cases: [(name: String, reason: String?, again: Bool, run: () throws -> Any)] = [
      ("a disabled control", "disabled", false,
       { self.mac.nodes["ok"]!.enabled = false; return try self.act(.click, self.ref("ok")) }),
      ("a press the element has no action for", "unsupported_action", true,
       { self.mac.nodes["ok"]!.actions = ["AXShowMenu"]; return try self.act(.click, self.ref("ok")) { $0.method = .ax } }),
      ("a read-only value", "not_settable", false,
       { self.mac.setResult = .notSettable("AXValue"); return try self.act(.setValue, self.ref("field")) { $0.text = "x" } }),
      ("a write the element does not take", "unsupported_action", false,
       { self.mac.setResult = .unsupported("AXError -25205"); return try self.act(.setValue, self.ref("field")) { $0.text = "x" } }),
      ("a value the app would not answer for", "settable_unknown", true,
       { self.mac.setResult = .settableUnknown("AXValue", AXCode.cannotComplete); return try self.act(.setValue, self.ref("field")) { $0.text = "x" } }),
      ("typing with the keyboard in a password field", "secure_field", false,
       { self.mac.focusedSecure = { true }; return try self.act(.type, nil) { $0.text = "x" } }),
      ("keys while another window of the app is key", nil, true,
       { self.mac.keyWindow = 8; return try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }),
      ("typing while the app names no key window", nil, true,
       { self.mac.keyWindow = nil; return try self.act(.type, nil) { $0.text = "x" } }),
    ]
    for c in cases {
      setUp()
      let e = refusal(c.run)
      XCTAssertNotNil(e, "\(c.name): refused")
      XCTAssertEqual(e?.extra["reason"] as? String, c.reason, c.name)
      XCTAssertEqual(e?.retryable, c.again, c.name)
      XCTAssertEqual(sent(e), false, "\(c.name): \(e?.detail ?? "")")
      XCTAssertTrue(mac.posted.isEmpty, "\(c.name): no event went out")
      XCTAssertFalse(wrote(), "\(c.name): \(mac.log)")
    }
  }

  /// The same over the wire: the field is a top-level boolean of the failure, beside `retryable`.
  func testTheFailureReplyCarriesItBesideRetryable() throws {
    mac.setResult = .notSettable("AXValue")
    let e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("field")) { $0.text = "x" } })
    let wire = Wire.failure(3, e)
    XCTAssertEqual(wire["input_sent"] as? Bool, false)
    XCTAssertEqual(wire["retryable"] as? Bool, false)
  }

  /// A focus write is all that went, and it is no input: the element refused it, or another element kept the
  /// keyboard, so nothing was pressed, typed or written.
  func testAFocusOnTheWayToKeysIsNoInput() throws {
    mac.refusesFocus = ["field"]
    let byRef = refusal { try self.act(.focus, self.ref("field")) }
    XCTAssertEqual(byRef?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(sent(byRef), false, "a focus the element refused")

    setUp()
    mac.refusesFocus = ["field"]
    let keys = refusal { try self.act(.keys, self.ref("field")) { $0.keys = try! Keys.parseSequence("return") } }
    XCTAssertEqual(keys?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(sent(keys), false, "keys aimed at a ref that refused the keyboard")
    XCTAssertTrue(mac.posted.isEmpty)

    // The app goes on naming another field, and a button lies over the middle of the one asked for: no click goes.
    setUp()
    mac.values["field"] = ""; mac.values["other"] = "harbour"
    mac.focused = "other"
    mac.candidates = [("send", NodeInfo(role: "AXButton", label: "Send", actions: ["AXPress"]), false, false, 7), ("field", mac.nodes["field"]!, false, true, 7)]
    let elsewhere = refusal { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(elsewhere?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertEqual(elsewhere?.retryable, true)
    XCTAssertEqual(sent(elsewhere), false, "only the focus write went")
    XCTAssertTrue(mac.log.contains("focus field"), "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// Where the two marks part: the person takes the window right after the keyboard was moved to the field. The act
  /// had begun, so the refusal is not retryable by the old rule, and it says that no input went.
  func testAnActStoppedAfterOnlyAFocusWriteSaysNothingWasSent() throws {
    mac.onFocus = { [unowned self] _ in _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1)) }
    let e = refusal { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertEqual(e?.retryable, false, "set from whether the act had begun")
    XCTAssertEqual(sent(e), false, "and nothing was typed")
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertTrue(mac.log.contains("focus field"), "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// The move that leads a click presses nothing. The person takes the window right after it: the act had begun, and
  /// no button went down.
  func testAPointerThatOnlyMovedIsNoInput() throws {
    mac.onPost = { [unowned self] e in
      if case .mouse(.move, _, _, _, _, _) = e { _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1)) }
    }
    let e = refusal { try self.act(.click, .point(CGPoint(x: 10, y: 10))) }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertEqual(e?.retryable, false, "set from whether the act had begun")
    XCTAssertEqual(sent(e), false, "only the move went")
    XCTAssertEqual(mac.posted.count, 1, "\(mac.posted)")
  }

  /// A click for the keyboard is a click: after it the refusal says that input went.
  func testAClickForTheKeyboardIsInput() throws {
    mac.values["field"] = ""; mac.values["other"] = "harbour"
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    let e = refusal { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertEqual(e?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(sent(e), true)
    XCTAssertFalse(mac.posted.isEmpty)
  }

  func testInputThatWentIsSaidOnTheReplyAndOnTheRefusal() throws {
    XCTAssertEqual(try act(.click, ref("ok"))["input_sent"] as? Bool, true, "a press by accessibility")
    XCTAssertEqual(try act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") }["input_sent"] as? Bool, true, "a key")
    XCTAssertEqual(try act(.click, .point(CGPoint(x: 10, y: 10)))["input_sent"] as? Bool, true, "a click by pointer events")
    XCTAssertEqual(try act(.scroll, .point(CGPoint(x: 10, y: 10))) { $0.dy = 3 }["input_sent"] as? Bool, true, "a scroll")
    XCTAssertEqual(try act(.setValue, ref("field")) { $0.text = "address" }["input_sent"] as? Bool, true, "a value write")
    XCTAssertEqual(mac.values["field"], "address")

    // A press the app answered with an error may have happened.
    setUp()
    mac.axResult = .failed("cannot complete")
    let uncertain = refusal { try self.act(.click, self.ref("ok")) }
    XCTAssertEqual(uncertain?.retryable, false)
    XCTAssertEqual(sent(uncertain), true, "an uncertain press counts as sent")

    // Typing cut short: three characters went before the person took the window.
    setUp()
    var downs = 0
    mac.onPost = { [unowned self] e in
      if case let .key(k) = e, k.down { downs += 1; if downs == 3 { _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1)) } }
    }
    let cut = refusal { try self.act(.type, nil) { $0.text = "timetable" } }
    XCTAssertEqual(cut?.code, .userActive)
    XCTAssertEqual(cut?.extra["typed_chars"] as? Int, 3)
    XCTAssertEqual(sent(cut), true)
  }

  /// A selection that was written is input, and the flag beside it can still say that the same call may go again.
  /// The app has no Select All to press, the field took the whole of its text as its selection and never showed it,
  /// and nothing was typed.
  func testASelectionThatWasWrittenIsInput() throws {
    func field() {
      mac.nodes["field"]!.actions = ["AXPress"]
      mac.values["field"] = "Ferry ticket"
      mac.focused = "field"
    }
    field()
    mac.onSelectWhole = { _ in true }
    mac.selectionCovered = { _ in false }
    let e = refusal { try self.act(.setValue, self.ref("field")) { $0.text = "Pier 9"; $0.method = .event } }
    XCTAssertEqual(e?.extra["reason"] as? String, "no_select_all")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(sent(e), true, "the field's selection was written")
    XCTAssertTrue(mac.log.contains("select-whole field"), "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)

    // The same refusal for a field that reports no selection at all: nothing was written to it.
    setUp()
    field()
    mac.selectionCovered = { _ in nil }
    let none = refusal { try self.act(.setValue, self.ref("field")) { $0.text = "Pier 9"; $0.method = .event } }
    XCTAssertEqual(none?.extra["reason"] as? String, "no_select_all")
    XCTAssertEqual(sent(none), false)
    XCTAssertFalse(mac.log.contains("select-whole field"), "\(mac.log)")
  }

  /// A focus counts where it is the act: asked for by ref, and taken.
  func testAFocusByRefIsTheActItself() throws {
    let r = try act(.focus, ref("field"))
    XCTAssertEqual(r["input_sent"] as? Bool, true)
    XCTAssertTrue(mac.log.contains("focus field"))
  }

  /// A named action that finds its state there already sends nothing, and says so.
  func testAnActionThatHadNothingToDoSentNothing() throws {
    let already = try act(.action, ref("box")) { $0.action = "uncheck" }
    XCTAssertEqual(already["already"] as? Bool, true)
    XCTAssertEqual(already["input_sent"] as? Bool, false)
    XCTAssertFalse(wrote(), "\(mac.log)")
    let checked = try act(.action, ref("box")) { $0.action = "check" }
    XCTAssertNil(checked["already"])
    XCTAssertEqual(checked["input_sent"] as? Bool, true)
  }

  /// A menu that came up during the call, and that the call did not open, is closed on the way out. That cancel is
  /// an accessibility action like any other: the option was found chosen, nothing was sent to choose it, and the
  /// reply still says that input went.
  func testAChooseThatOnlyClosedAMenuSaysThatInputWent() throws {
    mac.nodes["pop"] = NodeInfo(role: "AXPopUpButton", label: "Deck", value: "Upper deck", actions: ["AXPress"], frame: CGRect(x: 150, y: 300, width: 120, height: 24))
    mac.values["pop"] = "Upper deck"
    mac.nodes["pop.m"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"]); mac.parents["pop.m"] = "pop"
    for (i, name) in ["Main deck", "Upper deck"].enumerated() {
      mac.nodes["pop.m.\(i)"] = NodeInfo(role: "AXMenuItem", label: name, actions: ["AXPress"]); mac.parents["pop.m.\(i)"] = "pop.m"
    }
    mac.nodes["stray"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"])
    // The first time the open menu is asked for is the call noting what was open before it: none. Then one is.
    var asked = 0
    mac.onMenuAsked = { [unowned self] in asked += 1; if asked == 2 { mac.openMenuElement = "stray" } }
    let r = try act(.action, ref("pop")) { $0.action = "choose"; $0.text = "upper" }
    XCTAssertEqual(r["chosen"] as? String, "Upper deck")
    XCTAssertEqual(r["delivery"] as? String, "none", "nothing was sent to choose")
    XCTAssertEqual(mac.log.filter { $0 == "perform stray AXCancel" }.count, 1, "\(mac.log)")
    XCTAssertEqual(r["input_sent"] as? Bool, true)
  }

  /// Bringing the window forward is no input, whether the act ends there or the app never comes forward.
  func testBringingTheWindowForwardIsNoInput() throws {
    try leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    mac.front = 100; mac.activateWorks = false
    let stayed = refusal { try self.act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground } }
    XCTAssertEqual(stayed?.code, .failed)
    XCTAssertEqual(stayed?.retryable, true)
    XCTAssertEqual(sent(stayed), false, "the app did not come forward, so no click went")
    XCTAssertTrue(mac.posted.isEmpty)

    // In front, the click is input like any other.
    setUp()
    try leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    mac.front = 100; mac.keyWindow = 8
    let clicked = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }
    XCTAssertEqual(clicked["took_focus"] as? Bool, true)
    XCTAssertEqual(clicked["input_sent"] as? Bool, true)
  }

  private func foregroundLease() throws {
    try leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }
  private let stayedBehind = "Target (pid 200) did not come forward"
  private let restNotSent = "the rest of this act was not sent, and what it sent before that stays"

  /// A window can be asked forward after input of the act went. A `set_value` with `confirm` writes its value by
  /// accessibility with the window behind, and needs the window in front only for the Return. Where the app does
  /// not come forward the value is in the field, so the refusal does not say that nothing was sent. The same value
  /// again leaves the same field, so it is still one to send again.
  func testAWindowThatStaysBehindAfterTheValueWentDoesNotSayThatNothingWasSent() throws {
    try foregroundLease()
    mac.front = 100; mac.activateWorks = false
    let e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("field")) { $0.text = "Pier 9"; $0.confirm = true; $0.method = .foreground } })
    XCTAssertEqual(mac.values["field"], "Pier 9", "the value was written before the window was asked forward")
    XCTAssertEqual(e.detail, "\(stayedBehind); \(restNotSent)")
    XCTAssertEqual(e.code, .failed)
    XCTAssertEqual(e.retryable, true, "the same value again leaves the same field")
    XCTAssertEqual(sent(e), true)
    XCTAssertNil(e.extra["reason"])
    XCTAssertTrue(mac.posted.isEmpty, "no Return went")

    // Before any input the sentence is the one it was, and so is the flag: a click in front whose app stays behind.
    setUp()
    try foregroundLease()
    mac.front = 100; mac.activateWorks = false
    let nothing = try XCTUnwrap(refusal { try self.act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground } })
    XCTAssertEqual(nothing.detail, "\(stayedBehind); nothing was sent")
    XCTAssertEqual(nothing.retryable, true)
    XCTAssertEqual(sent(nothing), false)
  }

  /// The same on the way to the keys of a `set_value`: the field answered the accessibility write and kept what it
  /// held, so the value is to be typed, and the app does not come forward for the keys. The write went, and the
  /// refusal that names it says so to its end.
  func testAWindowThatStaysBehindAfterAWriteTheFieldIgnoredDoesNotSayThatNothingWasSent() throws {
    try foregroundLease()
    mac.front = 100; mac.activateWorks = false
    mac.values["field"] = ""
    mac.ignoreSetValue = true
    let e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("field")) { $0.text = "Pier 9"; $0.method = .foreground } })
    XCTAssertTrue(mac.log.contains("set field Pier 9"), "\(mac.log)")
    XCTAssertEqual(e.extra["reason"] as? String, "write_ignored")
    XCTAssertTrue(e.detail.hasSuffix("and it could not be typed instead: \(stayedBehind); \(restNotSent)"), e.detail)
    XCTAssertFalse(e.detail.contains("nothing was sent"), e.detail)
    XCTAssertEqual(e.retryable, true)
    XCTAssertEqual(sent(e), true)
    XCTAssertTrue(mac.posted.isEmpty, "no key went")
  }

  /// A value write that the app did not answer for is not sent, and may be sent again. Where it follows input of
  /// the same act, its refusal does not say that nothing was sent: a text view's selection was written first and
  /// the view kept its text, or a field of a web page was pressed first for the page's focus.
  func testAValueWriteTheAppDidNotAnswerForAfterInputOfTheActSaysThatTheRestWasNotSent() throws {
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Notes", value: "Draft", frame: CGRect(x: 150, y: 300, width: 300, height: 80))
    mac.values["area"] = "Draft"
    mac.selectionResult = .ok; mac.ignoresSelectionWrite = true
    mac.setResult = .settableUnknown("AXValue", AXCode.cannotComplete)
    let e = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("area")) { $0.text = "Boarding at nine" } })
    XCTAssertTrue(mac.log.contains("replace-selection area Boarding at nine"), "\(mac.log)")
    XCTAssertEqual(mac.values["area"], "Draft")
    XCTAssertEqual(e.extra["reason"] as? String, "settable_unknown")
    XCTAssertEqual(e.retryable, true, "the same value again leaves the same text")
    XCTAssertEqual(sent(e), true)
    XCTAssertTrue(e.detail.hasPrefix("the value was not written ("), e.detail)
    XCTAssertTrue(e.detail.hasSuffix("); \(restNotSent)"), e.detail)

    setUp()
    mac.webArea = ["field"]
    mac.nodes["field"]!.actions = ["AXPress"]
    mac.values["field"] = ""
    mac.setResult = .settableUnknown("AXValue", AXCode.cannotComplete)
    let pressed = try XCTUnwrap(refusal { try self.act(.setValue, self.ref("field")) { $0.text = "Pier 9" } })
    XCTAssertTrue(mac.log.contains("perform field AXPress"), "\(mac.log)")
    XCTAssertEqual(pressed.extra["focus_press"] as? Bool, true)
    XCTAssertEqual(pressed.extra["reason"] as? String, "settable_unknown")
    XCTAssertEqual(pressed.retryable, true)
    XCTAssertEqual(sent(pressed), true)
    XCTAssertTrue(pressed.detail.hasSuffix("); \(restNotSent)"), pressed.detail)
    XCTAssertEqual(mac.values["field"], "")
  }

  /// Text that was typed stays typed. Where the front is lost before the Return that confirms it, the same call
  /// would type the text a second time: the refusal is not one to send again, and it names the reason a caller reads
  /// the window for.
  func testATypeWhoseFrontIsLostBeforeItsReturnIsNotOneToSendAgain() throws {
    try foregroundLease()
    mac.focused = "field"; mac.values["field"] = ""
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }
    // The text is in. While the act waits to read it back, the person's app takes the front and keeps it.
    mac.onPause = { [unowned self] in if self.mac.paused.last == 0.125 { self.mac.front = 100; self.mac.activateWorks = false } }
    let e = try XCTUnwrap(refusal {
      try self.act(.type, self.ref("field")) { $0.text = "Pier 9"; $0.confirm = true; $0.method = .foreground; $0.settle = 0.125 }
    })
    XCTAssertEqual(mac.values["field"], "Pier 9", "the text was typed with the window in front")
    XCTAssertEqual(e.detail, "\(stayedBehind); \(restNotSent)")
    XCTAssertEqual(e.code, .failed)
    XCTAssertEqual(e.retryable, false, "the same call would type the text a second time")
    XCTAssertEqual(e.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(e.extra["typed_chars"] as? Int, 6)
    XCTAssertEqual(sent(e), true)
    XCTAssertFalse(mac.posted.contains { if case .key(let k) = $0 { return k.keyCode == 36 }; return false }, "no Return went")
  }

  /// A refusal that has a reason of its own keeps it after input went, and is no more one to send again than any
  /// other: a dialog of the app that kept the keyboard is still the thing to act in.
  func testARefusalWithItsOwnReasonKeepsItAfterInputWent() throws {
    try foregroundLease()
    mac.focused = "field"; mac.values["field"] = ""
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }
    mac.windows[9] = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 160))
    // The text is in. A dialog of the app comes up and takes the keyboard, and raising the window does not take it back.
    mac.onPause = { [unowned self] in
      guard self.mac.paused.last == 0.125 else { return }
      self.mac.keyWindow = 9; self.mac.raiseTakesKey = false
      self.mac.blockerList = [Blocker(window: self.mac.windows[9]!, modal: true)]
    }
    let e = try XCTUnwrap(refusal {
      try self.act(.type, self.ref("field")) { $0.text = "Pier 9"; $0.confirm = true; $0.method = .foreground; $0.settle = 0.125 }
    })
    XCTAssertEqual(e.extra["reason"] as? String, "blocked")
    XCTAssertEqual(e.retryable, false)
    XCTAssertEqual(sent(e), true)
    XCTAssertTrue(e.detail.contains("; \(restNotSent). Act in window 9 instead"), e.detail)
    XCTAssertFalse(e.detail.contains("nothing was sent"), e.detail)
  }
}
