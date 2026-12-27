import CoreGraphics
import XCTest
@testable import ScreenCore

/// Typing that arrives: where keys land when an app names no focused window, getting the keyboard onto the field a
/// `type` names before any key goes, and what the field says afterwards. All strings are synthetic.
final class TypeArrivesTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Search", value: "", frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Log", value: "", frame: CGRect(x: 150, y: 260, width: 300, height: 120))
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 160, width: 200, height: 24))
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
  private func foregroundLease() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }

  /// An app that takes key events: each key lands in whatever element the fake says has the keyboard.
  private func keysLand(in element: @escaping () -> String?) {
    let earlier = mac.onPost
    mac.onPost = { [unowned self] e in
      earlier?(e)
      if case .key(let k) = e, k.down, let s = k.unicode, let field = element() { self.mac.values[field, default: ""] += s }
    }
  }
  private var keysPosted: String {
    mac.posted.compactMap { e -> String? in if case .key(let k) = e, k.down { return k.unicode }; return nil }.joined()
  }
  private var clicks: Int {
    mac.posted.filter { if case .mouse(.down, _, _, _, _, _) = $0 { return true }; return false }.count
  }

  // MARK: 1. the window keys land in (pure)

  private func keys(_ element: WindowReading, _ focused: WindowReading, _ main: WindowReading, onScreen: [UInt32] = [900, 130]) -> KeyTarget {
    KeyTarget.resolve(target: 900, KeyFocus(element: element, focused: focused, main: main, onScreen: onScreen))
  }

  func testKeysLandWhereTheFocusedElementsWindowIs() {
    XCTAssertEqual(keys(.id(900), .id(900), .id(900)), .here)
    XCTAssertEqual(keys(.id(130), .id(900), .id(900)), .elsewhere(130))
    XCTAssertEqual(keys(.id(900), .id(130), .none), .here, "the element decides before the app's focused window does")
  }

  func testWithoutAnElementsWindowTheAppsFocusedWindowDecides() {
    XCTAssertEqual(keys(.none, .id(130), .id(130)), .elsewhere(130))
    XCTAssertEqual(keys(.none, .id(900), .none), .here)
    XCTAssertEqual(keys(.none, .id(900), .id(130)), .here, "the focused window before the main one")
    XCTAssertEqual(keys(.none, .id(130), .id(900)), .elsewhere(130))
    // An element whose window is not known, in an app whose focused window is.
    XCTAssertEqual(keys(.unknown, .id(900), .none), .here)
    XCTAssertEqual(keys(.unknown, .id(130), .none), .elsewhere(130))
    // A focused window that gives no number is not passed over for the main window: the focus may be in a panel
    // in front of it.
    XCTAssertEqual(keys(.none, .unknown, .id(900)), .unknown)
    XCTAssertEqual(keys(.none, .unknown, .id(130)), .unknown)
    // Nor is a focused element whose window is not known, when the app names no focused window.
    XCTAssertEqual(keys(.unknown, .none, .id(900)), .unknown)
    // No focused element and no focused window: the main window is what is left.
    XCTAssertEqual(keys(.none, .none, .id(900)), .here)
    XCTAssertEqual(keys(.none, .none, .id(130)), .elsewhere(130))
    XCTAssertEqual(keys(.none, .none, .unknown, onScreen: [900]), .unknown)
    XCTAssertEqual(keys(.unknown, .unknown, .id(900)), .unknown)
    XCTAssertEqual(keys(.unknown, .unknown, .unknown, onScreen: [900]), .unknown)
  }

  func testWhenTheAppDoesNotSayNothingIsAssumed() {
    // Other windows on screen and no number from anything: the keys could reach any of them.
    XCTAssertEqual(keys(.none, .none, .none), .unknown)
    XCTAssertEqual(keys(.unknown, .none, .none), .unknown)
    XCTAssertEqual(keys(.none, .unknown, .unknown), .unknown)
    // The app names nothing at all and this is its only window on screen: nowhere else to land.
    XCTAssertEqual(keys(.none, .none, .none, onScreen: [900]), .here)
    // One window on screen, but something is focused in a window that will not say which: not assumed.
    XCTAssertEqual(keys(.unknown, .none, .none, onScreen: [900]), .unknown)
    XCTAssertEqual(keys(.none, .unknown, .none, onScreen: [900]), .unknown)
    // The only window on screen is another one, or none is.
    XCTAssertEqual(keys(.none, .none, .none, onScreen: [130]), .unknown)
    XCTAssertEqual(keys(.none, .none, .none, onScreen: []), .unknown)
    XCTAssertEqual(KeyTarget.resolve(target: 900, .unreadable), .unknown, "an app that cannot be read")
  }

  func testOnlyAnAppThatAnswersItHasNoneCountsAsNamingNoWindow() {
    XCTAssertEqual(WindowReading.read(code: AXCode.success, window: 900), .id(900))
    XCTAssertEqual(WindowReading.read(code: AXCode.success, window: nil), .unknown, "a window with no number")
    XCTAssertEqual(WindowReading.read(code: AXCode.noValue, window: nil), WindowReading.none)
    XCTAssertEqual(WindowReading.read(code: AXCode.attributeUnsupported, window: nil), WindowReading.none)
    // A hung app times out on every read: that is not an app with nothing focused.
    for code in [AXCode.cannotComplete, AXCode.failure, AXCode.apiDisabled, AXCode.invalidUIElement, AXCode.notImplemented] {
      XCTAssertEqual(WindowReading.read(code: code, window: nil), .unknown, "\(code)")
    }
  }

  // MARK: 2. the ladder in the runner

  func testAnAppThatNamesNoFocusedWindowTakesKeysInItsOnlyWindow() throws {
    mac.keyWindow = nil
    mac.keyFocusReply = KeyFocus(element: .none, focused: .none, main: .none, onScreen: [7])
    _ = try act(.type, nil) { $0.text = "hi" }
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") }
    XCTAssertEqual(keysPosted, "hi")
    XCTAssertEqual(mac.posted.count, 6, "two characters and Return, down and up")
    // Its focused element's window, or its main window, says the same when it has more windows than this one.
    mac.posted = []
    mac.keyFocusReply = KeyFocus(element: .id(7), focused: .none, main: .id(8), onScreen: [7, 8])
    _ = try act(.type, nil) { $0.text = "a" }
    mac.keyFocusReply = KeyFocus(element: .none, focused: .none, main: .id(7), onScreen: [7, 8])
    _ = try act(.type, nil) { $0.text = "b" }
    XCTAssertEqual(keysPosted, "ab")
  }

  func testTheLadderStillRefusesWhatItCannotPlaceAndNamesAnotherWindow() throws {
    mac.keyWindow = nil
    // Two windows on screen and nothing named: the keys could reach either.
    mac.keyFocusReply = KeyFocus(element: .none, focused: .none, main: .none, onScreen: [7, 8])
    let silent = error { try self.act(.type, nil) { $0.text = "x" } }
    XCTAssertEqual(silent?.code, .needsForeground)
    XCTAssertEqual(silent?.retryable, true, "nothing left the helper")
    XCTAssertTrue(silent?.detail.contains("does not say which window has keyboard focus") ?? false)
    // A focused window with no number, even as the only window on screen.
    mac.keyFocusReply = KeyFocus(element: .none, focused: .unknown, main: .id(7), onScreen: [7])
    XCTAssertEqual(error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }?.code, .needsForeground)
    // An app that cannot be read at all.
    mac.keyFocusReply = nil
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "x" } }?.code, .needsForeground)
    // Its main window is another window: the same refusal as for a key window that is another window.
    mac.keyFocusReply = KeyFocus(element: .none, focused: .none, main: .id(8), onScreen: [7, 8])
    let other = error { try self.act(.type, nil) { $0.text = "x" } }
    XCTAssertEqual(other?.code, .needsForeground)
    XCTAssertTrue(other?.detail.contains("key window is another window") ?? false)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAnAppThatNamesItsFocusedWindowIsNotAskedForTheRest() throws {
    // The ladder is only for an app that names no focused window: one that names another window is refused as before.
    mac.keyWindow = 8
    mac.keyFocusReply = KeyFocus(element: .id(7), focused: .none, main: .id(7), onScreen: [7])
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "x" } }?.code, .needsForeground)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testALongTypeLooksAgainAtTheKeyboardEveryFewCharacters() {
    XCTAssertFalse(TypingWatch.looks(before: 0, afterFocusMove: false), "the first key is checked before anything goes")
    XCTAssertEqual((0..<40).filter { TypingWatch.looks(before: $0, afterFocusMove: false) }, [8, 16, 24, 32])
    XCTAssertTrue(TypingWatch.looks(before: 3, afterFocusMove: true), "always after a Tab or Return")
  }

  func testAnotherWindowTakingTheKeyboardMidwayHoldsBackTheRestOfTheText() throws {
    var downs = 0
    // A dialog of the same app opens on the third key and takes the keyboard.
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { downs += 1; if downs == 3 { self.mac.keyWindow = 8 } } }
    let e = error { try self.act(.type, nil) { $0.text = String(repeating: "x", count: 40) } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 8, "held back at the next look")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(downs, 8)
    XCTAssertEqual(mac.posted.count, 16, "every key that went down came up")
    // In the foreground the same look sees another app come forward.
    try foregroundLease()
    downs = 0
    mac.posted = []
    mac.keyWindow = 7
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { downs += 1; if downs == 3 { self.mac.front = 100 } } }
    let front = error { try self.act(.type, nil) { $0.text = String(repeating: "x", count: 40); $0.method = .foreground } }
    XCTAssertEqual(front?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(front?.extra["typed_chars"] as? Int, 8)
  }

  /// A page can move the keyboard into a password field as a key arrives, with no Tab or Return in the text. The
  /// looks between the characters ask, and the rest of the text does not follow it there. The refusal says how
  /// many of the characters may be in that field, and never the text.
  func testAPasswordFieldThatTakesTheKeyboardWhileTheTextGoesGetsNoMoreOfIt() throws {
    let text = "Pier 9, Gate 2, 7 pm"
    // `hop`: the key at which the page has its keyboard in the password field. `strays`: the characters typed
    // since the keyboard was last seen outside one, at a look or after a Tab.
    let cases: [(what: String, byRef: Bool, text: String, hop: Int, typed: Int, strays: Int)] = [
      ("a field by ref, at the first key", true, text, 1, 8, 8),
      ("no target, at the first key", false, text, 1, 8, 8),
      ("a field by ref, at the twelfth key", true, text, 12, 16, 8),
      ("after a Tab that left the keyboard outside one", true, "ab\tPier 9, Gate 2", 6, 8, 5),
      ("one key after such a Tab", true, "abcdef\tPier 9, Gate 2", 8, 8, 1),
    ]
    for c in cases {
      setUp()
      mac.values["field"] = ""
      mac.focused = "field"
      var downs = 0
      mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { downs += 1; if downs == c.hop { self.mac.focused = "pw" } } }
      mac.focusedSecure = { downs >= c.hop }
      keysLand { [unowned self] in self.mac.focused }
      let e = error { try self.act(.type, c.byRef ? self.ref("field") : nil) { $0.text = c.text; $0.method = .event } }
      XCTAssertEqual(e?.code, .failed, c.what)
      XCTAssertEqual(e?.extra["reason"] as? String, "secure_field", c.what)
      XCTAssertEqual(e?.retryable, false, "\(c.what): the same call would go the same way")
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, c.typed, "\(c.what): held back at the next look")
      XCTAssertEqual(downs, c.typed, c.what)
      XCTAssertEqual(mac.posted.count, 2 * c.typed, "\(c.what): every key that went down came up")
      let there = c.strays == 1 ? "the last one may be in that field" : "the last \(c.strays) or fewer may be in that field"
      XCTAssertEqual(e?.detail, "keyboard focus went into a password field while the text was typed, so typing stopped after \(c.typed) characters; "
                       + "\(there), and nothing more was typed. Read the window before sending anything more", c.what)
      XCTAssertFalse(e?.detail.contains("Pier") == true || e?.detail.contains("Gate") == true, "\(c.what): the text is never repeated")
      XCTAssertFalse(e?.detail.contains("Passphrase") == true, "\(c.what): a password field is never named by its label")
      XCTAssertEqual(mac.values["pw"]?.count, c.typed - c.hop + 1, "\(c.what): what went on after the keyboard moved, and no more")
    }
  }

  func testAPasswordFieldNamedByItsRefTakesTheWholeOfItsText() throws {
    // Typing goes into a password field only when the field is named. Then the keyboard is in one all along, and
    // no look between the characters stops the text, however long it is.
    mac.candidates = [("pw", mac.nodes["pw"]!, false, true, 7)]
    mac.focusedSecure = { true }
    // The app names the field once its focus is written, as an app does that took the write.
    mac.onFocus = { [unowned self] e in self.mac.focused = e }
    let phrase = "a synthetic phrase of some length"
    XCTAssertGreaterThan(phrase.count, 4 * TypingWatch.every, "several looks fall inside it")
    let r = try act(.type, ref("pw")) { $0.text = phrase; $0.method = .event }
    XCTAssertEqual(keysPosted, phrase)
    XCTAssertEqual(r["effect"] as? String, "unknown", "and nothing is read back from it")
  }

  /// Keys that leave a one-line field as it was went somewhere else or nowhere. Where a look found the keyboard on
  /// another element, the refusal names it: the one the app names now, or one it named while the keys went.
  func testKeysThatDoNotShowInTheFieldNameWhereALookFoundTheKeyboard() throws {
    // The keyboard moves at the first key and stays. The text is shorter than the gap between two looks, so it is
    // typed whole, and the look after the last key and the read-back find the other field.
    mac.values["field"] = ""; mac.values["other"] = ""
    mac.focused = "field"
    var downs = 0
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { downs += 1; if downs == 1 { self.mac.focused = "other" } } }
    keysLand { [unowned self] in self.mac.focused }
    let moved = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4"; $0.method = .event } }
    XCTAssertEqual(moved?.code, .failed)
    XCTAssertEqual(moved?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(moved?.retryable, false)
    XCTAssertEqual(moved?.extra["typed_chars"] as? Int, 6)
    XCTAssertEqual(moved?.detail, "the keys were sent and the field reads as it did before: Target now has its keyboard focus on textField \"Search\", so the text may have gone there; read the window before typing again")
    XCTAssertEqual(mac.values["other"], "Deck 4")
    XCTAssertEqual(mac.values["field"], "")

    // The keyboard is back on the field when it is read. A look in between named the other field.
    setUp()
    mac.values["field"] = ""; mac.values["other"] = ""
    mac.focused = "field"
    downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      if downs == 1 { self.mac.focused = "other" }
      if downs < 12 { self.mac.values["other", default: ""] += s }   // the keys after that arrive nowhere
      if downs == 12 { self.mac.focused = "field" }
    }
    let strayed = error { try self.act(.type, self.ref("field")) { $0.text = "Pier 9, Gate 2, 7 pm"; $0.method = .event } }
    XCTAssertEqual(strayed?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(strayed?.extra["typed_chars"] as? Int, 20)
    XCTAssertEqual(strayed?.detail, "the keys were sent and the field reads as it did before: Target had its keyboard focus on textField \"Search\" while the text was typed, so the text may have gone there; read the window before typing again")

    // A password field is called that and nothing else.
    setUp()
    mac.values["field"] = ""
    mac.focused = "field"
    downs = 0
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { downs += 1; if downs == 1 { self.mac.focused = "pw" } } }
    let secure = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4"; $0.method = .event } }
    XCTAssertEqual(secure?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(secure?.detail, "the keys were sent and the field reads as it did before: Target now has its keyboard focus on a password field, so the text may have gone there; read the window before typing again")
    XCTAssertFalse(secure?.detail.contains("Passphrase") ?? true, "a password field is never named by its label")
    XCTAssertFalse(secure?.extra.values.contains { "\($0)".contains("Passphrase") } ?? true)

    // No look named another element: the keys were dropped, or went where the app does not say. The words are as
    // they were.
    setUp()
    mac.values["field"] = ""
    mac.focused = "field"
    let dropped = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4"; $0.method = .event } }
    XCTAssertEqual(dropped?.detail, "the keys were sent and the field reads as it did before: the text went somewhere else or was dropped; read the window before typing again")

    // A text area need not show what is typed into it, so the keys may be in it. With a submit asked for, nothing
    // is submitted on keys it does not show, and where a look named another element that refusal names it too.
    setUp()
    mac.values["area"] = "$ "
    mac.focused = "area"
    downs = 0
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { downs += 1; if downs == 1 { self.mac.focused = "other" } } }
    let held = error { try self.act(.type, self.ref("area")) { $0.text = "xyz"; $0.confirm = true } }
    XCTAssertEqual(held?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(held?.extra["typed_chars"] as? Int, 3)
    XCTAssertEqual(held?.detail, "nothing was submitted: the keys were sent and textArea \"Log\" reads as it did before; not every control shows what is typed into it, "
                     + "but Target had its keyboard focus on textField \"Search\" while the text was typed and the text may have gone there, so read the window before sending anything more")
    XCTAssertEqual(keysPosted, "xyz", "no Return followed")
  }

  /// A look the app does not answer is not a keyboard that moved: the reply says it could not look, and how far
  /// the text got.
  func testALookThatIsNotAnsweredMidwayIsNotReportedAsTheKeyboardLeaving() throws {
    mac.values["field"] = ""
    mac.focused = "field"
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      self.mac.values["field", default: ""] += s
      // From the tenth key on the app is busy: it names no focused window, and the reads behind that fail too.
      if downs == 10 { self.mac.keyWindow = nil; self.mac.keyFocusReply = .unreadable }
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = String(repeating: "x", count: 40) } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 16)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "Target did not say which window has its keyboard after 16 characters, so the remaining keys were not sent; the keyboard may not have moved, so read the window before sending the rest")
    XCTAssertEqual(downs, 16)
    XCTAssertEqual(mac.values["field"]?.count, 16, "the keyboard was where it had been all along")
    // Between two key combinations.
    setUp()
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { self.mac.keyWindow = nil } }
    let keys = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("a b c") } }
    XCTAssertEqual(keys?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(keys?.extra["combos_sent"] as? Int, 1)
    XCTAssertTrue(keys?.detail.contains("after 1 key combination,") ?? false, keys?.detail ?? "")
    // In the foreground, when the app in front cannot be read.
    setUp()
    try foregroundLease()
    downs = 0
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { downs += 1; if downs == 3 { self.mac.frontUnread = true } } }
    let front = error { try self.act(.type, nil) { $0.text = String(repeating: "x", count: 40); $0.method = .foreground } }
    XCTAssertEqual(front?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(front?.extra["typed_chars"] as? Int, 8)
  }

  // MARK: 3. focus on the field (pure)

  func testFocusIsOnTheFieldWhenTheAppNamesItOrSomethingInsideIt() {
    let under = ["form", "web", "window"]   // what the field is inside, nearest first
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("field"), above: [], under: under), .onField)
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("editor"), above: ["group", "field", "form"], under: under), .onField, "a combo box's own text")
    // Another element, off the field's branch of the tree (an address bar, another input): keys would go there.
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("other"), above: ["toolbar", "window"], under: under), .elsewhere)
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("other"), above: ["form", "web", "window"], under: under), .elsewhere, "a neighbour in the same form")
    // The page or the window the field is in: the app has not said where in it the keyboard is.
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("web"), above: ["window"], under: under), .around)
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("window"), above: [], under: under), .around)
    // What the field owns although it is not inside it: a combo box's active option, or the list that holds it.
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("option"), above: ["list", "popup"], under: under, owned: ["list"]), .onField, "inside the list the box owns")
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("list"), above: ["popup"], under: under, owned: ["list"]), .onField)
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("option"), above: ["list", "popup"], under: under, owned: ["option"]), .onField, "the active option itself")
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("option"), above: ["list", "popup"], under: under, owned: ["menu"]), .elsewhere, "another list is another element")
    // A walk that stopped at its bound has not shown that the focus is off the field's branch.
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("other"), above: ["toolbar"], under: under, cut: true), .around)
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: .named("field"), above: [], under: under, cut: true), .onField)
    // An app that says it has no focused element, and one that did not answer, are two different things.
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: FocusReading<String>.nothing, above: [], under: under), .nothing)
    XCTAssertEqual(FieldFocus.judge(field: "field", focused: FocusReading<String>.unread, above: [], under: under), .unread)
  }

  func testOnlyAnAppThatAnswersItHasNoneCountsAsNamingNoFocusedElement() {
    XCTAssertEqual(FocusReading.read(code: AXCode.success, element: "field"), .named("field"))
    XCTAssertEqual(FocusReading<String>.read(code: AXCode.noValue, element: nil), .nothing)
    XCTAssertEqual(FocusReading<String>.read(code: AXCode.attributeUnsupported, element: nil), .nothing)
    // A timeout, a hung app, a lost grant, an element that is gone: nothing is known, and that is not "nothing".
    for code in [AXCode.cannotComplete, AXCode.failure, AXCode.invalidUIElement, AXCode.apiDisabled, AXCode.notImplemented, AXCode.illegalArgument] {
      XCTAssertEqual(FocusReading<String>.read(code: code, element: nil), .unread, "\(code)")
    }
    XCTAssertEqual(FocusReading<String>.read(code: AXCode.success, element: nil), .unread, "a success with nothing usable in it")
  }

  func testTheNextStepTowardTyping() {
    // On the field: type, whatever was tried.
    for wrote in [nil, true, false] as [Bool?] {
      for clicked in [false, true] { XCTAssertEqual(FocusStep.next(.onField, wrote: wrote, clicked: clicked), .type) }
    }
    // Not on it and nothing tried: the accessibility focus write goes first.
    XCTAssertEqual(FocusStep.next(.elsewhere, wrote: nil, clicked: false), .axFocus)
    XCTAssertEqual(FocusStep.next(.nothing, wrote: nil, clicked: false), .axFocus)
    XCTAssertEqual(FocusStep.next(.around, wrote: nil, clicked: false), .axFocus)
    XCTAssertEqual(FocusStep.next(.nothing, wrote: nil, clicked: true), .axFocus, "a click that made the window key says nothing of the field")
    // The field refused the write: click it, once.
    XCTAssertEqual(FocusStep.next(.nothing, wrote: false, clicked: false), .click)
    XCTAssertEqual(FocusStep.next(.elsewhere, wrote: false, clicked: false), .click)
    XCTAssertEqual(FocusStep.next(.around, wrote: false, clicked: false), .click)
    // It took the write and the app goes on naming another element: click it, once.
    XCTAssertEqual(FocusStep.next(.elsewhere, wrote: true, clicked: false), .click)
    // After the click, an app that still names another element gets no keys.
    XCTAssertEqual(FocusStep.next(.elsewhere, wrote: true, clicked: true), .refuse)
    XCTAssertEqual(FocusStep.next(.elsewhere, wrote: false, clicked: true), .refuse)
    // An app that says it has no focused element, or names only something the field is inside, confirms nothing
    // and denies nothing: the write it took, or the click, stands.
    for vague in [FieldFocus.nothing, .around] {
      XCTAssertEqual(FocusStep.next(vague, wrote: true, clicked: false), .type)
      XCTAssertEqual(FocusStep.next(vague, wrote: true, clicked: true), .type)
      XCTAssertEqual(FocusStep.next(vague, wrote: false, clicked: true), .type)
    }
    // Unless it named another element earlier in the act. Then the keyboard was known to be somewhere else, and
    // an app that names nothing now has not said that it moved: one click, and after it no key.
    XCTAssertEqual(FocusStep.next(.nothing, wrote: true, clicked: false, namedOther: true), .click)
    XCTAssertEqual(FocusStep.next(.nothing, wrote: true, clicked: true, namedOther: true), .refuse)
    XCTAssertEqual(FocusStep.next(.nothing, wrote: false, clicked: true, namedOther: true), .refuse)
    // The page the field is in, named after another element was: the keyboard left that element for the field's page.
    XCTAssertEqual(FocusStep.next(.around, wrote: true, clicked: true, namedOther: true), .type)
    XCTAssertEqual(FocusStep.next(.onField, wrote: true, clicked: true, namedOther: true), .type)
    // An app that did not answer: nothing is typed, written or clicked on it, at any point.
    for wrote in [nil, true, false] as [Bool?] {
      for clicked in [false, true] {
        for namedOther in [false, true] {
          XCTAssertEqual(FocusStep.next(.unread, wrote: wrote, clicked: clicked, namedOther: namedOther), .refuse)
        }
      }
    }
  }

  // MARK: 4. focus on the field in the runner

  func testAFieldThatRefusesFocusIsClickedAndThenTypedInto() throws {
    mac.values["field"] = ""
    mac.refusesFocus = ["field"]
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.focused = "other"
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.focused = "field" } }
    keysLand { [unowned self] in self.mac.focused }
    let r = try act(.type, ref("field")) { $0.text = "port side" }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertNil(r["focus_confirmed"], "the app named the field after the click")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "port side")
    XCTAssertEqual(mac.values["other"] ?? "", "", "nothing went to the element that had the keyboard")
    XCTAssertEqual(clicks, 1)
    guard case let .mouse(_, _, global, _, _, _)? = mac.posted.first else { return XCTFail("the click comes before any key") }
    XCTAssertEqual(global, CGPoint(x: 250, y: 212), "the middle of the field")
  }

  func testAFieldThatRefusesFocusUnderAButtonIsNeitherClickedNorTyped() throws {
    mac.refusesFocus = ["field"]
    mac.candidates = [("send", NodeInfo(role: "AXButton", label: "Send", actions: ["AXPress"]), false, false, 7), ("field", mac.nodes["field"]!, false, true, 7)]
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(e?.code, .failed)
    // Nothing was sent and the same call would get the same answer: not retryable, with a reason and a way that works.
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "textField \"Cabin note\" refused keyboard focus and could not be clicked for it, so nothing was typed; method ax (inserts through accessibility) and set_value (replaces the value) need no keyboard focus")
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertNil(e?.extra["focus_click"])
    XCTAssertTrue(mac.posted.isEmpty, "a button over the field is never clicked, and nothing is typed")
    // A password field under the point stops the click too.
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7), ("pw", mac.nodes["pw"]!, false, true, 7)]
    let beside = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(beside?.code, .failed)
    XCTAssertEqual(beside?.extra["reason"] as? String, "focus_refused")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAFieldThatTakesFocusWhileTheAppNamesAnotherElementIsClicked() throws {
    mac.values["field"] = ""; mac.values["other"] = ""
    mac.focused = "other"   // AXFocused is accepted and the keyboard stays where it was
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.focused = "field" } }
    keysLand { [unowned self] in self.mac.focused }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertEqual(mac.values["field"], "hi")
    XCTAssertEqual(mac.values["other"], "")
  }

  func testNoKeyGoesWhileTheAppNamesAnotherElement() throws {
    mac.values["field"] = ""; mac.values["other"] = "harbour"
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    keysLand { [unowned self] in self.mac.focused }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertEqual(e?.retryable, false, "a click is input: after one the window is read before anything is sent again")
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertEqual(e?.detail, "Target kept its keyboard focus on textField \"Search\", not on textField \"Cabin note\", which was clicked once, so nothing was typed; read the window, then send this again if textField \"Cabin note\" has the keyboard by then, or retry with method foreground")
    XCTAssertEqual(e?.extra["focus_click"] as? Bool, true, "the refusal says a click went out")
    XCTAssertFalse(e?.detail.contains("harbour") ?? true, "the element that kept the focus is named, never what is in it")
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(clicks, 1, "the field was clicked once before giving up")
    XCTAssertEqual(mac.values["other"], "harbour")
    // With nothing safe to click (a button is over the field), the same refusal and no pointer event at all.
    mac.posted = []
    mac.candidates = [("send", NodeInfo(role: "AXButton", label: "Send", actions: ["AXPress"]), false, false, 7), ("field", mac.nodes["field"]!, false, true, 7)]
    let untouched = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(untouched?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertNil(untouched?.extra["focus_click"])
    XCTAssertEqual(untouched?.retryable, true, "nothing was sent, so the same call is safe to send again")
    XCTAssertEqual(untouched?.detail, "Target kept its keyboard focus on textField \"Search\", not on textField \"Cabin note\", so nothing was typed; retry with method foreground")
    XCTAssertTrue(mac.posted.isEmpty)
    // A password field that has the keyboard is named as one, and nothing of it is read.
    mac.focused = "pw"
    let secure = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertTrue(secure?.detail.contains("kept its keyboard focus on a password field, not on") ?? false)
    XCTAssertFalse(secure?.detail.contains("Passphrase") ?? true)
  }

  func testAnAppThatDoesNotAnswerWhereItsFocusIsGetsNoKeyAndNothingElse() throws {
    mac.values["field"] = ""; mac.values["other"] = "harbour"
    mac.focused = "other"     // where the keyboard is, for all the app says about it
    mac.focusUnread = true    // and it does not answer: a busy app, a timeout
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    keysLand { "other" }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(e?.retryable, true, "nothing was sent, so the same call is safe to send again")
    XCTAssertEqual(e?.detail, "Target did not answer which element has its keyboard focus, so nothing was typed into textField \"Cabin note\"; it may be busy, so send the call again")
    XCTAssertNil(e?.extra["focus_click"])
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(clicks, 0, "a read that failed is not a reason to click")
    XCTAssertFalse(mac.log.contains("focus field"), "nor to write the focus")
    XCTAssertEqual(mac.values["other"], "harbour")
    // The same in the foreground, where the window is in front and the element is still not known.
    try foregroundLease()
    let front = error { try self.act(.type, self.ref("field")) { $0.text = "hi"; $0.method = .foreground } }
    XCTAssertEqual(front?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(keysPosted, "")
  }

  func testAReadThatFailsOnceIsAskedAgain() throws {
    mac.values["field"] = ""
    mac.focused = "field"
    mac.focusUnread = true
    mac.onPause = { [unowned self] in self.mac.focusUnread = false }   // the app answers a moment later
    keysLand { [unowned self] in self.mac.focused }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(mac.values["field"], "hi")
    XCTAssertNil(r["focus_confirmed"], "it named the field once it answered")
    XCTAssertFalse(mac.log.contains("focus field"))
  }

  /// The case that sent keys to the element the app had just named: the app names another element, the field is
  /// clicked, and the next read of its focus fails. A failed read is not an app that names nothing.
  func testAReadThatFailsAfterTheClickIsNotTakenForAnAppThatNamesNothing() throws {
    for target in ["field", "area"] {
      setUp()
      mac.values[target] = ""; mac.values["other"] = "harbour"
      mac.focused = "other"
      mac.candidates = [(target, mac.nodes[target]!, false, true, 7)]
      mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.focusUnread = true } }
      keysLand { "other" }   // the keyboard never left the other element
      let e = error { try self.act(.type, self.ref(target)) { $0.text = "hi" } }
      XCTAssertEqual(e?.code, .failed, target)
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", "input went, and what it did is not known: \(target)")
      XCTAssertEqual(e?.extra["focus_click"] as? Bool, true, "the refusal says a click went out")
      XCTAssertEqual(e?.retryable, false, "a click went, so the window is read before anything is sent again")
      XCTAssertTrue(e?.detail.hasSuffix("the field was clicked once, so read the window before typing again") ?? false, e?.detail ?? "")
      XCTAssertEqual(keysPosted, "", target)
      XCTAssertEqual(clicks, 1, target)
      XCTAssertEqual(mac.values["other"], "harbour", "nothing reached the element the app had named")
    }
  }

  func testAnAppThatNamedAnotherElementAndThenNamesNothingGetsNoKey() throws {
    mac.values["field"] = ""; mac.values["other"] = "harbour"
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onFocus = { [unowned self] _ in self.mac.focused = nil }   // after the write it says it has no focused element
    keysLand { "other" }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertEqual(e?.extra["focus_click"] as? Bool, true, "the field was clicked once before giving up")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "Target had its keyboard focus on textField \"Search\" and does not say that it moved to textField \"Cabin note\", which was clicked once, so nothing was typed; read the window, then send this again if textField \"Cabin note\" has the keyboard by then, or retry with method foreground")
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(clicks, 1)
    XCTAssertEqual(mac.values["other"], "harbour")
    // The same app naming the field after the click is typed into.
    setUp()
    mac.values["field"] = ""
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onFocus = { [unowned self] _ in self.mac.focused = nil }
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.focused = "field" } }
    keysLand { [unowned self] in self.mac.focused }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertNil(r["focus_confirmed"])
    XCTAssertEqual(mac.values["field"], "hi")
  }

  /// A browser names the highlighted option of an open list as the focused element while the keyboard stays in the
  /// combo box. The box says which option, or which list, is its own, and focus there is focus on the box.
  func testFocusOnWhatAComboBoxOwnsIsFocusOnTheBox() throws {
    func berth(owning: [String]) {
      setUp()
      mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Port", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
      mac.nodes["list"] = NodeInfo(role: "AXList", label: "Ports")
      mac.nodes["option"] = NodeInfo(role: "AXStaticText", label: "Fennick Harbour")
      mac.parents["option"] = "list"   // the list is not inside the box: it hangs off the page
      mac.values["combo"] = "fen"
      mac.focused = "option"
      mac.owned["combo"] = owning
      mac.candidates = [("combo", mac.nodes["combo"]!, false, true, 7)]
      keysLand { "combo" }   // the box does have the keyboard
    }
    for owning in [["list"], ["option"]] {   // the list that holds the option, or the option itself
      berth(owning: owning)
      let r = try act(.type, ref("combo")) { $0.text = "n" }
      XCTAssertEqual(r["effect"] as? String, "changed", "\(owning)")
      XCTAssertNil(r["focus_confirmed"], "the app named what the box owns")
      XCTAssertNil(r["focus_click"])
      XCTAssertEqual(mac.values["combo"], "fenn")
      XCTAssertEqual(clicks, 0)
      XCTAssertFalse(mac.log.contains("focus combo"), "nothing is written to a box that has the keyboard")
    }
    // An option the box does not own is another element, as before: one click, and no key.
    berth(owning: [])
    let e = error { try self.act(.type, self.ref("combo")) { $0.text = "n" } }
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(mac.values["combo"], "fen")
  }

  /// What a field owns can be a place to type of its own: a popup the box opened, whose filter field has the
  /// keyboard. Keys go into that filter, so focus there is focus on another element, and nothing is typed into it
  /// in the box's name.
  func testAFieldOfItsOwnInsideWhatTheFieldOwnsIsAnotherElement() {
    for target in ["combo", "area"] {
      setUp()
      mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Port", value: "", frame: CGRect(x: 380, y: 200, width: 200, height: 24))
      mac.nodes["popup"] = NodeInfo(role: "AXGroup", label: "Port finder")
      mac.nodes["search"] = NodeInfo(role: "AXTextField", label: "Filter ports", value: "")
      mac.parents["search"] = "popup"   // the popup is not inside the box: it hangs off the page
      mac.values[target] = ""; mac.values["search"] = ""
      mac.owned[target] = ["popup"]
      mac.focused = "search"
      mac.candidates = [(target, mac.nodes[target]!, false, true, 7)]
      keysLand { "search" }   // the keyboard is in the filter field, and stays there
      let e = error { try self.act(.type, self.ref(target)) { $0.text = "fen" } }
      XCTAssertEqual(e?.code, .needsForeground, target)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere", target)
      XCTAssertTrue(e?.detail.contains("kept its keyboard focus on textField \"Filter ports\"") == true, e?.detail ?? "nothing was refused")
      XCTAssertEqual(keysPosted, "", "no key went to the filter field: \(target)")
      XCTAssertEqual(mac.values["search"], "", target)
    }
  }

  /// No depth refuses typing. A field far down a page whose app names only the page is typed into as any field of
  /// that page is, and a walk that stops at its bound is "cannot tell", not "another element".
  func testAFieldFarDownThePageIsNotRefusedForItsDepth() throws {
    for levels in [70, 200, 600] {   // 600 is past the bound of the walk
      setUp()
      mac.nodes["web"] = NodeInfo(role: "AXWebArea", label: "Bookings")
      var child = "field"
      for i in 0..<levels { let group = "g\(i)"; mac.nodes[group] = NodeInfo(role: "AXGroup"); mac.parents[child] = group; child = group }
      mac.parents[child] = "web"
      mac.values["field"] = ""
      mac.focused = "web"
      mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
      keysLand { "field" }
      let r = try act(.type, ref("field")) { $0.text = "hi" }
      XCTAssertEqual(r["focus_confirmed"] as? Bool, false, "\(levels) levels: the app named the page, not the field")
      XCTAssertEqual(mac.values["field"], "hi")
      XCTAssertEqual(clicks, 0, "\(levels) levels")
    }
    // The other way round: the app names something far inside the field.
    setUp()
    var child = "inner"
    mac.nodes["inner"] = NodeInfo(role: "AXStaticText")
    for i in 0..<40 { let group = "g\(i)"; mac.nodes[group] = NodeInfo(role: "AXGroup"); mac.parents[child] = group; child = group }
    mac.parents[child] = "field"
    mac.values["field"] = ""
    mac.focused = "inner"
    keysLand { "field" }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertNil(r["focus_confirmed"], "focus 41 levels inside the field is focus on the field")
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.values["field"], "hi")
  }

  /// A field that takes its keys at a caret: a click puts the caret in the middle of what it holds, and the
  /// accessibility write (when the field takes it) puts it at the end.
  private func caretField(_ field: String, takesCaret: Bool) {
    var caret = (mac.values[field] ?? "").count
    let earlier = mac.onPost
    mac.onPost = { [unowned self] e in
      earlier?(e)
      if case .mouse(.up, _, _, _, _, _) = e { caret = (self.mac.values[field] ?? "").count / 2 }
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      var text = Array(self.mac.values[field] ?? "")
      text.insert(contentsOf: s, at: min(caret, text.count))
      caret += s.count
      self.mac.values[field] = String(text)
    }
    mac.onCaretToEnd = { [unowned self] e in
      guard takesCaret, e == field else { return false }
      caret = (self.mac.values[field] ?? "").count
      return true
    }
  }

  /// The caret is put at the end after the click for focus and the looks that follow the click. What comes in that
  /// time holds it: the caret is not moved in a field the person may be typing in by then, and no key goes. The
  /// refusal is the one of what came, and it says that the click went.
  func testWhatComesAfterTheClickForFocusHoldsTheCaret() {
    let causes: [(what: String, code: ErrorCode)] = [
      ("a stop", .stopped), ("the person's own key", .userActive), ("the lock", .locked), ("the end of the lease", .notLeased),
    ]
    for (what, code) in causes {
      setUp()
      mac.values["field"] = "harbour"
      mac.focused = "other"
      mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
      mac.onPost = { [unowned self] e in
        guard case .mouse(.up, _, _, _, _, _) = e else { return }
        self.mac.focused = "field"
        switch what {
        case "a stop": _ = self.leases.stop(now: self.t0.addingTimeInterval(1))
        case "the person's own key": _ = self.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(1), kind: "key")
        case "the lock": self.mac.locked = true
        default: self.runner.now = { [unowned self] in self.t0.addingTimeInterval(61) }
        }
      }
      caretField("field", takesCaret: true)
      let e = error { try self.act(.type, self.ref("field")) { $0.text = " master" } }
      XCTAssertEqual(e?.code, code, what)
      XCTAssertEqual(e?.extra["focus_click"] as? Bool, true, what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(what): the click went")
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertFalse(mac.log.contains("caret-to-end field"), "\(what): the caret was moved")
      XCTAssertEqual(keysPosted, "", what)
      XCTAssertEqual(mac.values["field"], "harbour", what)
    }
  }

  func testAfterTheClickForFocusTheCaretGoesToTheEndOfWhatTheFieldHolds() throws {
    func clickedField(holding text: String, takesCaret: Bool) {
      setUp()
      mac.values["field"] = text
      mac.focused = "other"
      mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
      mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.focused = "field" } }
      caretField("field", takesCaret: takesCaret)
    }
    // The click lands in the middle of the text, and the caret is put after it before the first key.
    clickedField(holding: "harbour", takesCaret: true)
    let r = try act(.type, ref("field")) { $0.text = " master" }
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertEqual(r["caret_at_end"] as? Bool, true)
    XCTAssertEqual(mac.values["field"], "harbour master")
    XCTAssertEqual(r["effect"] as? String, "changed")
    // A field that does not take the caret gets the text where the click left it, and the reply says so.
    clickedField(holding: "harbour", takesCaret: false)
    let mid = try act(.type, ref("field")) { $0.text = " master" }
    XCTAssertEqual(mid["caret_at_end"] as? Bool, false)
    XCTAssertEqual(mac.values["field"], "har masterbour")
    XCTAssertEqual(mid["effect"] as? String, "changed", "the text is there, in one piece")
    // An empty field has no middle: nothing is asked of it, and nothing is said.
    clickedField(holding: "", takesCaret: true)
    let empty = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(empty["focus_click"] as? Bool, true)
    XCTAssertNil(empty["caret_at_end"])
    XCTAssertFalse(mac.log.contains("caret-to-end field"))
    // No click, no move: a field the app already names keeps the caret the app has.
    setUp()
    mac.values["field"] = "harbour"
    mac.focused = "field"
    caretField("field", takesCaret: true)
    let named = try act(.type, ref("field")) { $0.text = "!" }
    XCTAssertNil(named["caret_at_end"])
    XCTAssertFalse(mac.log.contains("caret-to-end field"))
    // Nor after a focus write the field took without a click.
    setUp()
    mac.values["field"] = "harbour"
    caretField("field", takesCaret: true)
    let written = try act(.type, ref("field")) { $0.text = "!" }
    XCTAssertNil(written["caret_at_end"])
    XCTAssertNil(written["focus_click"])
  }

  func testTheOtherTwoClicksForFocusPutTheCaretAtTheEndToo() throws {
    // The click for a window that is not the app's key window.
    mac.values["field"] = "harbour"
    mac.focused = "field"
    mac.keyWindow = 8
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.keyWindow = 7 } }
    caretField("field", takesCaret: true)
    let r = try act(.type, ref("field")) { $0.text = " master" }
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertEqual(r["caret_at_end"] as? Bool, true)
    XCTAssertEqual(mac.values["field"], "harbour master")
    // The real pointer's click in the foreground.
    setUp()
    try foregroundLease()
    mac.values["field"] = "harbour"
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.focused = "field" } }
    caretField("field", takesCaret: true)
    let front = try act(.type, ref("field")) { $0.text = " master"; $0.method = .foreground }
    XCTAssertEqual(front["focus_click"] as? Bool, true)
    XCTAssertEqual(front["caret_at_end"] as? Bool, true)
    XCTAssertEqual(mac.values["field"], "harbour master")
  }

  /// A value that cannot be read is not an empty one: its end cannot be named, so nothing is written to the caret,
  /// and the reply does not say that the caret is at the end.
  func testAFieldWhoseValueCannotBeReadGetsNoCaretWriteAfterTheClick() throws {
    XCTAssertNil(mac.value("field"), "the field's value is not readable here")
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.focused = "field" } }
    mac.onCaretToEnd = { _ in true }   // the app would take a caret write and report it done
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertEqual(r["caret_at_end"] as? Bool, false, "an end that cannot be named was not reached")
    XCTAssertFalse(mac.log.contains("caret-to-end field"), "no caret write goes to a field that cannot be read")
    XCTAssertEqual(keysPosted, "hi")
  }

  func testAFieldTheAppAlreadyNamesIsTypedIntoWithNothingWritten() throws {
    mac.values["field"] = ""
    mac.focused = "field"
    keysLand { [unowned self] in self.mac.focused }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertFalse(mac.log.contains("focus field"), "no AXFocused write: a browser comes forward for each one")
    XCTAssertNil(r["focus_confirmed"])
    XCTAssertNil(r["focus_click"])
    XCTAssertEqual(mac.values["field"], "hi")
    // The same when the app names something inside the field, as a combo box's own text.
    mac.nodes["inner"] = NodeInfo(role: "AXStaticText")
    mac.parents["inner"] = "field"
    mac.focused = "inner"
    mac.log = []
    keysLand { "field" }
    _ = try act(.type, ref("field")) { $0.text = "!" }
    XCTAssertFalse(mac.log.contains("focus field"))
    // In the foreground too: the window comes forward, and the field the app names is left as it is.
    setUp()
    try foregroundLease()
    mac.values["field"] = ""
    mac.focused = "field"
    keysLand { "field" }
    let front = try act(.type, ref("field")) { $0.text = "hi"; $0.method = .foreground }
    XCTAssertEqual(front["method_used"] as? String, "foreground")
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.values["field"], "hi")
    // Keys aimed at a ref in the foreground keep the write they had.
    mac.log = []
    _ = try act(.keys, ref("field")) { $0.keys = try! Keys.parseSequence("a"); $0.method = .foreground }
    XCTAssertTrue(mac.log.contains("focus field"))
  }

  func testFocusThatShowsAMomentAfterTheWriteIsWaitedFor() throws {
    mac.values["field"] = ""
    mac.focused = "other"
    var pauses = 0
    mac.onFocus = { [unowned self] _ in self.mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { self.mac.focused = "field" } } }
    keysLand { [unowned self] in self.mac.focused }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertNil(r["focus_click"], "no click: the write took, a little late")
    XCTAssertEqual(clicks, 0)
    XCTAssertEqual(mac.values["field"], "hi")
  }

  func testAnAppThatNamesNoFocusedElementIsTypedIntoAsBeforeAndTheReplySaysSo() throws {
    mac.values["field"] = ""
    keysLand { "field" }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1)
    XCTAssertEqual(r["focus_confirmed"] as? Bool, false)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "hi")
    XCTAssertEqual(clicks, 0)
  }

  func testAnAppThatNamesOnlyThePageTheFieldIsInIsTypedIntoAsBeforeAndTheReplySaysSo() throws {
    mac.nodes["web"] = NodeInfo(role: "AXWebArea", label: "Bookings")
    mac.parents["field"] = "form"; mac.parents["form"] = "web"
    mac.values["field"] = ""
    mac.focused = "web"   // the page has the keyboard and the app names nothing finer
    keysLand { "field" }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1)
    XCTAssertEqual(r["focus_confirmed"] as? Bool, false, "the app never named the field")
    XCTAssertNil(r["focus_click"], "the write was taken, and a page that holds the field is no sign the keys go elsewhere")
    XCTAssertEqual(clicks, 0)
    XCTAssertEqual(mac.values["field"], "hi")
    // The same app naming the field a moment after the write: that is waited for, and then it is confirmed.
    mac.values["field"] = ""
    var pauses = 0
    mac.onFocus = { [unowned self] _ in self.mac.onPause = { [unowned self] in pauses += 1; if pauses == 3 { self.mac.focused = "field" } } }
    let late = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertNil(late["focus_confirmed"])
    XCTAssertEqual(mac.values["field"], "hi")
    // A field that refuses the write there is clicked, as under an app that names nothing.
    mac.focused = "web"; mac.onFocus = nil; mac.onPause = nil
    mac.refusesFocus = ["field"]
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    let clicked = try act(.type, ref("field")) { $0.text = "!" }
    XCTAssertEqual(clicked["focus_click"] as? Bool, true)
    XCTAssertEqual(clicked["focus_confirmed"] as? Bool, false)
    XCTAssertEqual(mac.values["field"], "hi!")
  }

  func testOnlyATypeIntoATextFieldGetsItsFocusConfirmed() {
    func confirms(_ op: ActOp, _ info: NodeInfo?) -> Bool { Runner<FakeMac>.confirmsFocus(ActRequest(op: op, window: 7), info) }
    for role in ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"] { XCTAssertTrue(confirms(.type, NodeInfo(role: role)), role) }
    XCTAssertFalse(confirms(.keys, NodeInfo(role: "AXTextField")), "keys aimed at a ref")
    XCTAssertFalse(confirms(.type, NodeInfo(role: "AXSecureTextField")), "a password field, by role")
    XCTAssertFalse(confirms(.type, NodeInfo(role: "AXTextField", subrole: "AXSecureTextField")), "and by subrole")
    // Text for a row, a web area or a canvas has no ladder of its own: it goes on the app's word for where its
    // keyboard is after the write, as keys aimed at a ref do (Runner.keyboardTo).
    for role in ["AXRow", "AXCell", "AXWebArea", "AXGroup", "AXOutline"] { XCTAssertFalse(confirms(.type, NodeInfo(role: role)), role) }
    XCTAssertFalse(confirms(.type, nil))
  }

  // MARK: keys aimed at a ref, and text for what is not a plain text field

  private var keyEvents: Int { mac.posted.filter { if case .key = $0 { return true }; return false }.count }

  /// A row with the list it belongs to around it. The list has the keyboard, as it does for type to select.
  private func berths() {
    mac.nodes["row"] = NodeInfo(role: "AXRow", label: "Berth 12", frame: CGRect(x: 150, y: 300, width: 200, height: 20))
    mac.nodes["list"] = NodeInfo(role: "AXOutline", label: "Berths")
    mac.parents["row"] = "list"
    mac.focused = "list"
  }

  /// A row never takes the keyboard itself: its list has it, and the row has the selection. Text and keys for a row
  /// go when the app names the list the row belongs to and the row is selected in it, with nothing written: that
  /// list is where the app sends keys for the row. In front as behind, and whether the row says that it is selected
  /// or the list names it among what is selected.
  func testATypeAtARowThatIsSelectedInTheListTheAppNamesIsSent() throws {
    berths()
    mac.states["row"] = AXState(selected: true)
    let r = try act(.type, ref("row")) { $0.text = "pi" }
    XCTAssertEqual(keysPosted, "pi")
    XCTAssertFalse(mac.log.contains("focus row"), "nothing is written: the list has the keyboard for the row")
    XCTAssertNil(r["focus_confirmed"])

    setUp(); berths()
    mac.listsSelected["list"] = ["row"]   // the row says nothing of itself
    _ = try act(.keys, ref("row")) { $0.keys = try! Keys.parseSequence("down") }
    XCTAssertEqual(keyEvents, 2, "the list names the row among its selected rows")
    XCTAssertFalse(mac.log.contains("focus row"))

    setUp(); berths()
    try foregroundLease()
    mac.states["row"] = AXState(selected: true)
    let front = try act(.keys, ref("row")) { $0.keys = try! Keys.parseSequence("down"); $0.method = .foreground }
    XCTAssertEqual(front["method_used"] as? String, "foreground")
    XCTAssertEqual(keyEvents, 2, "in front")
    XCTAssertFalse(mac.log.contains("focus row"), "in front")

    // A row that answers the write by giving its list the keyboard: the app names the list afterwards.
    setUp(); berths()
    mac.focused = "other"
    mac.states["row"] = AXState(selected: true)
    mac.onFocus = { [unowned self] _ in self.mac.focused = "list" }
    _ = try act(.keys, ref("row")) { $0.keys = try! Keys.parseSequence("down") }
    XCTAssertEqual(keyEvents, 2, "the list took the keyboard for its row")

    // A row that does take the keyboard, as one in a page can: the app names it after the write, and it gets its keys.
    setUp(); berths()
    mac.takesFocus = ["row"]
    _ = try act(.keys, ref("row")) { $0.keys = try! Keys.parseSequence("down") }
    XCTAssertEqual(keyEvents, 2, "the row took the keyboard")
    XCTAssertEqual(mac.log.filter { $0 == "focus row" }.count, 1)
  }

  /// A row that is not selected in the list the app names gets no key: the keys would act on what is selected there,
  /// which is another row. The refusal names the way, whether the row answered the focus write with ok or refused
  /// it. A selection that could not be read is not a row that is not selected. And only the row's own list counts:
  /// a group around it, or a table that the row's list is only a part of, says nothing about the row.
  func testATypeAtARowThatIsNotSelectedInTheListTheAppNamesIsRefusedWithTheWay() throws {
    let way = "Target has its keyboard on outline \"Berths\", and row \"Berth 12\" is not selected in it: keys act on what is selected there, so none was sent. "
      + "Select it first (the select action, or a click), then send this again by ref or with no target"
    for (refuses, front) in [(false, false), (true, false), (false, true), (true, true)] {
      let which = "the row \(refuses ? "refuses" : "answers") the write, \(front ? "in front" : "behind")"
      setUp(); berths()
      if front { try foregroundLease() }
      mac.states["row"] = AXState(selected: false)
      if refuses { mac.refusesFocus = ["row"] }
      let e = error { try self.act(.type, self.ref("row")) { $0.text = "pi"; if front { $0.method = .foreground } } }
      XCTAssertEqual(e?.detail, way, which)
      XCTAssertEqual(e?.code, .failed, which)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused", which)
      XCTAssertEqual(e?.retryable, false, which)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, which)
      XCTAssertEqual(keyEvents, 0, which)
    }

    setUp(); berths()
    mac.selectionUnread = ["row"]
    let unread = error { try self.act(.type, self.ref("row")) { $0.text = "pi" } }
    XCTAssertEqual(unread?.detail, "Target did not answer whether row \"Berth 12\" is selected in outline \"Berths\", which has its keyboard, so no key was sent; it may be busy, so send the call again")
    XCTAssertEqual(unread?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(unread?.retryable, true)
    XCTAssertEqual(keyEvents, 0)
    XCTAssertFalse(mac.log.contains("focus row"), "nothing was written on a selection that was not read")

    let click = "so no key was sent. Click it first: keys sent with no target then go to it"
    setUp(); berths()
    mac.states["row"] = AXState(selected: true)
    mac.nodes["pane"] = NodeInfo(role: "AXGroup", label: "Deck plan")
    mac.parents["row"] = "pane"   // the row sits in a group, and that has the keyboard
    mac.focused = "pane"
    let group = error { try self.act(.type, self.ref("row")) { $0.text = "pi" } }
    XCTAssertEqual(group?.detail, "row \"Berth 12\" did not take the keyboard: after the focus was written Target names only group \"Deck plan\", which it is inside, as its keyboard focus, " + click)
    XCTAssertEqual(keyEvents, 0, "a group has no selection: the keys would go to whatever is in it")

    setUp(); berths()
    mac.states["row"] = AXState(selected: true)
    mac.nodes["cell"] = NodeInfo(role: "AXCell")
    mac.nodes["table"] = NodeInfo(role: "AXTable", label: "Decks")
    mac.parents["list"] = "cell"; mac.parents["cell"] = "table"
    mac.focused = "table"
    let outer = error { try self.act(.type, self.ref("row")) { $0.text = "pi" } }
    XCTAssertEqual(outer?.detail, "row \"Berth 12\" did not take the keyboard: after the focus was written Target names only table \"Decks\", which it is inside, as its keyboard focus, " + click)
    XCTAssertEqual(keyEvents, 0, "the row is selected in its own list, and the keyboard is on the table around that")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("selected?") }, "the table's selection is not the row's, so it is not asked")
  }

  /// What the reads of a selection say when none of them held the element: an attribute that is not there is an
  /// answer, and a read that failed is not.
  func testASelectionReadThatFailedIsNotAnElementThatIsNotSelected() {
    XCTAssertEqual(SelectionReading.unheld(codes: [AXCode.success, AXCode.success]), .notSelected, "every read answered")
    XCTAssertEqual(SelectionReading.unheld(codes: [AXCode.attributeUnsupported, AXCode.noValue, AXCode.success]), .notSelected, "no such attribute, or no value")
    for code in [AXCode.cannotComplete, AXCode.failure, AXCode.invalidUIElement, AXCode.apiDisabled] {
      XCTAssertEqual(SelectionReading.unheld(codes: [AXCode.success, code]), .unread, "AXError \(code)")
    }
  }

  /// A selection container is looked for as far up as a selection is written, and no further.
  func testARowsListIsLookedForAsFarUpAsASelectionIsWritten() throws {
    func nested(_ groups: Int) {
      setUp(); berths()
      mac.states["row"] = AXState(selected: true)
      var below = "row"
      for i in 0..<groups {
        mac.nodes["g\(i)"] = NodeInfo(role: "AXGroup")
        mac.parents[below] = "g\(i)"
        below = "g\(i)"
      }
      mac.parents[below] = "list"
    }
    nested(Runner<FakeMac>.selectionReach - 1)
    XCTAssertNil(error { try self.act(.keys, self.ref("row")) { $0.keys = try! Keys.parseSequence("down") } }, "the list is the sixth element above the row")
    XCTAssertEqual(keyEvents, 2)
    nested(Runner<FakeMac>.selectionReach)
    XCTAssertEqual(error { try self.act(.keys, self.ref("row")) { $0.keys = try! Keys.parseSequence("down") } }?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(keyEvents, 0, "the seventh is out of reach")
  }

  /// Keys aimed at a ref go only when the app names the element as its keyboard focus after the focus was written,
  /// in front as behind. The answer of the write alone is not taken: an app can answer it with ok and leave its
  /// keyboard where it was, and the keys would then go there with the element's name on them.
  func testKeysAimedAtARefGoOnlyWhenTheAppNamesTheElementAfterTheFocusWrite() throws {
    let click = "Click it first: keys sent with no target then go to it"
    let notTaken = "textField \"Cabin note\" did not take the keyboard: after the focus was written Target "
    for front in [false, true] {
      let side = front ? "in front" : "behind"
      func fresh() throws { setUp(); if front { try foregroundLease() } }
      func keys() -> ScreenError? {
        error { try self.act(.keys, self.ref("field")) { $0.keys = try! Keys.parseSequence("return"); if front { $0.method = .foreground } } }
      }
      func nothingSent(_ e: ScreenError?, _ reason: String, _ what: String) {
        XCTAssertEqual(e?.code, .failed, "\(what), \(side)")
        XCTAssertEqual(e?.extra["reason"] as? String, reason, "\(what), \(side)")
        XCTAssertEqual(e?.retryable, reason == "focus_unknown", "\(what), \(side)")
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(what), \(side)")
        XCTAssertEqual(keyEvents, 0, "\(what), \(side)")
      }

      // The write lands: the app names the field, and the key goes.
      try fresh()
      mac.focused = "other"; mac.takesFocus = ["field"]
      XCTAssertNil(keys(), side)
      XCTAssertEqual(keyEvents, 2, side)
      XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1, side)

      // The write is answered with ok and changes nothing: the app goes on naming another field.
      try fresh()
      mac.focused = "other"
      var e = keys()
      XCTAssertEqual(e?.detail, notTaken + "kept its keyboard focus on textField \"Search\", so no key was sent. " + click, side)
      nothingSent(e, "focus_refused", "another field kept the keyboard")
      XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1, "the focus was written, once: \(side)")

      // The app names nothing.
      try fresh()
      e = keys()
      XCTAssertEqual(e?.detail, notTaken + "names no element as its keyboard focus, so no key was sent. " + click, side)
      nothingSent(e, "focus_refused", "the app names nothing")

      // It names only something the field is inside, as an app does whose window kept the keyboard.
      try fresh()
      mac.nodes["pane"] = NodeInfo(role: "AXGroup", label: "Deck plan")
      mac.parents["field"] = "pane"
      mac.focused = "pane"
      e = keys()
      XCTAssertEqual(e?.detail, notTaken + "names only group \"Deck plan\", which it is inside, as its keyboard focus, so no key was sent. " + click, side)
      nothingSent(e, "focus_refused", "the app names the group around the field")

      // The write fails: refused in front as it always was behind.
      try fresh()
      mac.focused = "other"; mac.refusesFocus = ["field"]
      e = keys()
      XCTAssertEqual(e?.detail, "the element refused focus; no key was sent. " + click, side)
      nothingSent(e, "focus_refused", "the field refused the write")

      // The app does not answer: a look that failed is no refusal of the field's, and the same call reads again.
      try fresh()
      mac.focusUnread = true
      e = keys()
      XCTAssertEqual(e?.detail, "Target did not answer which element has its keyboard focus after the focus was written to textField \"Cabin note\", "
                       + "so no key was sent; it may be busy, so send the call again", side)
      nothingSent(e, "focus_unknown", "the app did not answer")

      // The app names the field a moment after the write: that is waited for.
      try fresh()
      mac.focused = "other"
      var pauses = 0
      mac.onFocus = { [unowned self] _ in self.mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { self.mac.focused = "field" } } }
      XCTAssertNil(keys(), "the focus showed after two looks, \(side)")
      XCTAssertEqual(keyEvents, 2, side)
    }
  }

  /// Text for a password field named by ref is typed when the app names that field after the write, as before:
  /// nothing new in the reply, no value read and no click. One the app does not name gets no key, and the way named
  /// is the one that needs no keyboard.
  func testATypeIntoAPasswordFieldByRefGoesOnlyWhenTheAppNamesIt() throws {
    mac.candidates = [("pw", mac.nodes["pw"]!, false, true, 7)]
    mac.focused = "other"; mac.takesFocus = ["pw"]
    mac.focusedSecure = { [unowned self] in self.mac.focused == "pw" }   // it was named, so that does not stop the text
    let r = try act(.type, ref("pw")) { $0.text = "abc" }
    XCTAssertEqual(mac.log.filter { $0 == "focus pw" }.count, 1)
    XCTAssertEqual(keysPosted, "abc")
    XCTAssertEqual(clicks, 0, "a password field is never clicked for focus")
    XCTAssertNil(r["focus_confirmed"])
    XCTAssertNil(r["focus_click"])
    XCTAssertEqual(r["effect"] as? String, "unknown")

    setUp()
    mac.candidates = [("pw", mac.nodes["pw"]!, false, true, 7)]
    mac.focused = "other"
    let e = error { try self.act(.type, self.ref("pw")) { $0.text = "abc" } }
    XCTAssertEqual(e?.detail, "a password field did not take the keyboard: after the focus was written Target kept its keyboard focus on textField \"Search\", "
                     + "so no key was sent. Use set_value, which needs no keyboard focus")
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused")
    XCTAssertEqual(keyEvents, 0)
    XCTAssertEqual(clicks, 0)
  }

  /// The app may name something inside the element that was named, and the keys then go to that. Text does not
  /// where that is a password field which was not named: the rule for text with no target holds inside a group.
  func testTextForAGroupNeverGoesIntoAPasswordFieldInsideIt() throws {
    func form(keyboardOn inner: String) {
      setUp()
      mac.nodes["form"] = NodeInfo(role: "AXGroup", label: "Sign in", frame: CGRect(x: 140, y: 150, width: 300, height: 120))
      mac.parents["pw"] = "form"; mac.parents["field"] = "form"
      mac.focused = "other"
      mac.onFocus = { [unowned self] _ in self.mac.focused = inner }   // the form gives the keyboard to a field of its own
      mac.focusedSecure = { [unowned self] in self.mac.focused == "pw" }
    }
    form(keyboardOn: "pw")
    let text = error { try self.act(.type, self.ref("form")) { $0.text = "abc" } }
    XCTAssertEqual(text?.detail, "keyboard focus is in a password field, so typing stopped; nothing more was typed. Name the field you mean by its ref to type into it")
    XCTAssertEqual(text?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(keyEvents, 0)

    form(keyboardOn: "pw")
    let letters = error { try self.act(.keys, self.ref("form")) { $0.keys = try! Keys.parseSequence("a b") } }
    XCTAssertEqual(letters?.extra["reason"] as? String, "secure_field", "keys that make text")
    XCTAssertEqual(keyEvents, 0)

    // Keys that make no text go, as they do with no target.
    form(keyboardOn: "pw")
    XCTAssertNil(error { try self.act(.keys, self.ref("form")) { $0.keys = try! Keys.parseSequence("return") } })
    XCTAssertEqual(keyEvents, 2)

    // And a plain field inside the group takes the text.
    form(keyboardOn: "field")
    keysLand { [unowned self] in self.mac.focused }
    _ = try act(.type, ref("form")) { $0.text = "abc" }
    XCTAssertEqual(mac.values["field"], "abc")
  }

  /// A page in a window of a browser on WebKit that is not in front: its fields are in web content and list no
  /// ChromeAXNodeId, another field has the keyboard, and a focus written to an element brings the browser forward.
  /// Keys land in whatever the app names.
  private func webKitPage() {
    setUp()
    mac.webArea = ["field", "other", "pw"]
    mac.values["field"] = ""
    mac.focused = "other"
    mac.stealFocusOnFocus = true
    mac.onFocus = { [unowned self] e in self.mac.focused = e }
    keysLand { [unowned self] in self.mac.focused }
  }

  /// A browser on WebKit comes to the front when the keyboard focus is written to an element of its page. So for a
  /// window that is not in front that focus is not written: no click and no key goes either, and the refusal says
  /// that the same call works with the window in front.
  func testAFieldOfAWebKitPageThatIsNotInFrontGetsNoFocusWriteAndNoKey() {
    let sentence = "textField \"Cabin note\" does not have the keyboard, and a keyboard focus written to an element of this page from the background brings Target to the front, "
      + "so it was not written and no key was sent; retry with method foreground"
    for method in [InputMethod.auto, .event] {
      webKitPage()
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4"; $0.method = method } }
      XCTAssertEqual(e?.code, .needsForeground, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "takes_front", "\(method)")
      XCTAssertEqual(e?.retryable, true, "\(method): nothing went, so the same call is safe in front")
      XCTAssertEqual(e?.detail, sentence, "\(method)")
      XCTAssertFalse(mac.log.contains("focus field"), "\(method): the focus was not written")
      XCTAssertTrue(mac.posted.isEmpty, "\(method): no click and no key")
      XCTAssertEqual(mac.front, 100, "\(method): the browser stayed where it was")
      XCTAssertFalse(mac.log.contains("activate 100"), "\(method): so nothing had to be handed back")
      XCTAssertEqual(mac.values["field"], "", "\(method)")
    }
    // A field the app already names has the keyboard: it is typed into where it is, with nothing written.
    webKitPage()
    mac.focused = "field"
    let named = try? act(.type, ref("field")) { $0.text = "Deck 4" }
    XCTAssertNotNil(named, "the app names the field: the text goes")
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.values["field"], "Deck 4")
    XCTAssertEqual(mac.front, 100)
    XCTAssertNotEqual(named?["took_focus"] as? Bool, true)
  }

  /// What takes a focus write where it is keeps it: a Chromium page, whose elements list ChromeAXNodeId, an app's
  /// own field, a window that is in front already, and a call that asked for the window to come forward.
  func testAChromiumPageAnAppsOwnFieldAWindowInFrontAndTheForegroundKeepTheFocusWrite() throws {
    webKitPage()
    mac.stealFocusOnFocus = false
    mac.listed["field"] = ["ChromeAXNodeId"]
    XCTAssertNil(error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4" } }, "a Chromium page")
    XCTAssertTrue(mac.log.contains("focus field"), "a Chromium page: the write goes")
    XCTAssertEqual(mac.values["field"], "Deck 4", "a Chromium page")

    webKitPage()
    mac.stealFocusOnFocus = false
    mac.webArea = []
    XCTAssertNil(error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4" } }, "an app's own field")
    XCTAssertTrue(mac.log.contains("focus field"), "an app's own field: the write goes")
    XCTAssertEqual(mac.values["field"], "Deck 4", "an app's own field")

    // A window that is in front already has no front left to take.
    webKitPage()
    mac.front = 200
    XCTAssertNil(error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4" } }, "in front")
    XCTAssertTrue(mac.log.contains("focus field"), "in front: the write goes")
    XCTAssertEqual(mac.values["field"], "Deck 4", "in front")

    webKitPage()
    try foregroundLease()
    let front = try? act(.type, ref("field")) { $0.text = "Deck 4"; $0.method = .foreground }
    XCTAssertEqual(front?["method_used"] as? String, "foreground")
    XCTAssertTrue(mac.log.contains("focus field"), "method foreground: the write goes")
    XCTAssertEqual(mac.values["field"], "Deck 4", "method foreground")
  }

  /// Keys aimed at an element of such a page, and text for what is not a plain text field, keep the old rule of a
  /// focus write and nothing more, so they get the same refusal. No click is named for an element that is not a
  /// text field, since a click would press it, nor for a password field, which gets no pointer event and is only
  /// ever called that. An element the app already names gets its keys with nothing written.
  func testKeysAtAnElementOfAWebKitPageThatIsNotInFrontAreNotSentUnlessTheAppNamesIt() {
    let way = "does not have the keyboard, and a keyboard focus written to an element of this page from the background brings Target to the front, "
      + "so it was not written and no key was sent; retry with method foreground"
    func row() {
      webKitPage()
      mac.nodes["row"] = NodeInfo(role: "AXRow", label: "Berth 12", frame: CGRect(x: 150, y: 300, width: 200, height: 24))
      mac.webArea.insert("row")
    }
    row()
    let keys = error { try self.act(.keys, self.ref("row")) { $0.keys = try! Keys.parseSequence("down") } }
    XCTAssertEqual(keys?.code, .needsForeground)
    XCTAssertEqual(keys?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(keys?.retryable, true)
    XCTAssertEqual(keys?.detail, "row \"Berth 12\" " + way)
    XCTAssertFalse(mac.log.contains("focus row"))
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 100)

    // Keys at a text field by ref: a click on it is a way, as for a type.
    webKitPage()
    let atField = error { try self.act(.keys, self.ref("field")) { $0.keys = try! Keys.parseSequence("return") } }
    XCTAssertEqual(atField?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(atField?.detail, "textField \"Cabin note\" " + way)
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertTrue(mac.posted.isEmpty)

    webKitPage()
    let secret = error { try self.act(.type, self.ref("pw")) { $0.text = "abc" } }
    XCTAssertEqual(secret?.code, .needsForeground)
    XCTAssertEqual(secret?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(secret?.detail, "a password field " + way)
    XCTAssertFalse(mac.log.contains("focus pw"))
    XCTAssertTrue(mac.posted.isEmpty)

    row()
    mac.focused = "row"
    XCTAssertNil(error { try self.act(.keys, self.ref("row")) { $0.keys = try! Keys.parseSequence("down") } }, "the app names the row")
    XCTAssertFalse(mac.log.contains("focus row"), "the app names it: nothing is written")
    XCTAssertFalse(mac.posted.isEmpty, "and the key goes")
    XCTAssertEqual(mac.front, 100)
  }

  /// A window that is not the app's key window can get the keyboard by a click in the field, which goes with a
  /// focus write. In a page of a WebKit browser that is not in front neither is sent, and the refusal is the one
  /// for a window that is not key.
  func testAFieldOfAWebKitPageInAWindowThatIsNotKeyIsNotClickedForTheKeyboardFromTheBackground() throws {
    mac.values["field"] = ""
    mac.keyWindow = 8   // another window of the app has the keyboard
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.webArea = ["field", "other"]
    mac.stealFocusOnFocus = true
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4" } }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.detail, "Target's key window is another window, so keys would go there; retry with method foreground")
    XCTAssertNotEqual(e?.retryable, false, "nothing went, and the refusal does not say otherwise")
    XCTAssertNil(e?.extra["focus_click"])
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(clicks, 0, "no click for the keyboard")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 100)
    // A Chromium page in the same place is clicked as before.
    setUp()
    mac.values["field"] = ""
    mac.keyWindow = 8
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.webArea = ["field", "other"]
    mac.listed["field"] = ["ChromeAXNodeId"]
    let chromium = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4" } }
    XCTAssertEqual(chromium?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(clicks, 1)
  }

  func testAFieldThatBecomesAPasswordFieldWhenItTakesTheKeyboardIsNotTypedInto() throws {
    // A page can turn a text field into a password field as it takes the focus. It was read as a text field and
    // named as one. Text for a password field is never pasted, and this text is one a `type` would paste.
    let sentence = "the field became a password field when it took the keyboard, so nothing was typed into it. Read the window again, and send this again only if it is meant for a password field"
    for method in [InputMethod.auto, .event, .foreground] {
      setUp()
      try foregroundLease()
      mac.values["field"] = ""; mac.values["other"] = "Ada"
      mac.focused = "other"
      mac.onFocus = { [unowned self] e in
        guard e == "field" else { return }
        self.mac.nodes["field"]!.subrole = "AXSecureTextField"
        self.mac.focused = "field"
      }
      mac.onPaste = { _ in "Edit > Paste" }
      keysLand { "field" }
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "ada@ferry.example"; $0.method = method } }
      XCTAssertEqual(e?.code, .failed, "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "secure_field", "\(method)")
      XCTAssertEqual(e?.detail, sentence, "\(method)")
      XCTAssertNil(e?.extra["typed_chars"], "\(method)")
      XCTAssertEqual(keysPosted, "", "\(method): no key went")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") }, "\(method): nothing was put on the pasteboard")
      XCTAssertEqual(mac.values["field"], "", "\(method)")
    }
    // By the click that follows a focus write the field refused: the refusal says that a click went.
    setUp()
    mac.values["field"] = ""
    mac.refusesFocus = ["field"]
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.focused = "other"
    mac.onPost = { [unowned self] e in
      guard case .mouse(.up, _, _, _, _, _) = e else { return }
      self.mac.nodes["field"]!.subrole = "AXSecureTextField"
      self.mac.focused = "field"
    }
    keysLand { "field" }
    let clicked = error { try self.act(.type, self.ref("field")) { $0.text = "port side" } }
    XCTAssertEqual(clicked?.code, .failed)
    XCTAssertEqual(clicked?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(clicked?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(clicked?.retryable, false)
    XCTAssertEqual(clicked?.detail, sentence)
    XCTAssertEqual(clicks, 1)
    XCTAssertEqual(keysPosted, "")
    XCTAssertNil(clicked?.extra["caret_at_end"], "its caret is not moved, and what it holds is not read for that")
    // A field the app names from the start is typed into with nothing written: nothing was done that could have
    // changed what it is.
    setUp()
    mac.values["field"] = ""
    mac.focused = "field"
    keysLand { "field" }
    let named = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(named["effect"] as? String, "changed")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("focus ") })
  }

  func testForegroundTypingClicksTheFieldWithTheRealPointerWhenTheAppNamesAnotherElement() throws {
    try foregroundLease()
    mac.values["field"] = ""; mac.values["other"] = ""
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.focused = "field" } }
    keysLand { [unowned self] in self.mac.focused }
    let r = try act(.type, ref("field")) { $0.text = "hi"; $0.method = .foreground }
    XCTAssertEqual(r["method_used"] as? String, "foreground")
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertEqual(mac.values["field"], "hi")
    XCTAssertEqual(mac.values["other"], "")
    XCTAssertFalse(mac.log.contains("event"), "every event went to the front app, none to the window in the background")
    XCTAssertEqual(mac.pointerAt, CGPoint(x: 1, y: 1), "the pointer is put back")
    // Still on another element after the real click: nothing is typed, and the pointer is put back all the same.
    mac.posted = []; mac.log = []
    mac.values["field"] = ""
    mac.focused = "other"
    mac.onPost = nil
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "hi"; $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertEqual(e?.retryable, false, "the real pointer clicked, and the same call would get the same answer")
    XCTAssertEqual(e?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(e?.detail, "Target kept its keyboard focus on textField \"Search\", not on textField \"Cabin note\", which was clicked once, so nothing was typed; the same call would get the same answer: method ax (inserts through accessibility) and set_value (replaces the value) need no keyboard focus")
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(mac.pointerAt, CGPoint(x: 1, y: 1))
    // The two ways it names do reach the field, with no key and no click.
    mac.posted = []
    let inserted = try act(.type, ref("field")) { $0.text = "hi"; $0.method = .ax }
    XCTAssertEqual(inserted["method_used"] as? String, "ax")
    XCTAssertEqual(mac.values["field"], "hi")
    let set = try act(.setValue, ref("field")) { $0.text = "aft" }
    XCTAssertEqual(set["method_used"] as? String, "ax")
    XCTAssertEqual(mac.values["field"], "aft")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAWindowThatIsStillNotKeyAfterTheClickSaysThatAClickWent() throws {
    mac.values["field"] = ""
    mac.keyWindow = 8   // another window of the app has the keyboard, and the click does not change that
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere", "the click was seen to change nothing: another window has the keyboard")
    XCTAssertTrue(e?.detail.hasSuffix("; the field was clicked once, so read the window first") ?? false, e?.detail ?? "")
    XCTAssertEqual(clicks, 1)
    XCTAssertEqual(keysPosted, "")
    // An app that named another window and, after the click, does not say which window has its keyboard: what the
    // click did is not known.
    mac.posted = []
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { self.mac.keyWindow = nil } }
    let unsaid = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(unsaid?.code, .needsForeground)
    XCTAssertEqual(unsaid?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(unsaid?.retryable, false)
    XCTAssertEqual(unsaid?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(clicks, 1)
    XCTAssertEqual(keysPosted, "")
    // With nothing safe to click the refusal is the one it was, and says nothing of a click.
    mac.keyWindow = 8
    mac.posted = []
    mac.onPost = nil
    mac.candidates = []
    let untouched = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(untouched?.code, .needsForeground)
    XCTAssertNil(untouched?.extra["focus_click"])
    XCTAssertEqual(untouched?.retryable, true)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// The click is for a window the app says is not its key one. An app that does not say which window has its
  /// keyboard gets no focus write and no click: nothing read after them would tell where the keys go.
  func testAnAppThatDoesNotSayWhichWindowHasItsKeyboardGetsNoFocusWriteAndNoClick() {
    for answersNone in [false, true] {   // the read fails, or the app answers "none" all round and has two windows
      setUp()
      mac.values["field"] = ""
      mac.keyWindow = nil
      if answersNone { mac.keyFocusReply = KeyFocus(element: .none, focused: .none, main: .none, onScreen: [7, 8]) }
      mac.focused = "field"
      mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]   // the field could be clicked
      keysLand { "field" }
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
      XCTAssertEqual(e?.code, .needsForeground, "\(answersNone)")
      XCTAssertEqual(e?.retryable, true, "nothing was sent: \(answersNone)")
      XCTAssertNil(e?.extra["focus_click"], "\(answersNone)")
      XCTAssertEqual(e?.detail, "Target does not say which window has keyboard focus, so keys could go elsewhere; retry with method foreground")
      XCTAssertFalse(mac.log.contains("focus field"), "no focus write: \(answersNone)")
      XCTAssertEqual(clicks, 0, "\(answersNone)")
      XCTAssertEqual(keysPosted, "", "\(answersNone)")
    }
  }

  // MARK: 5. what the field says afterwards (pure)

  func testTheTypedTextHasToAccountForWhatChangedInTheField() {
    func accounts(_ before: String, _ typed: String, _ after: String) -> Bool { TypedReadback.accounts(before: before, typed: typed, after: after) }
    // Typed at the caret: at the end, at the start, in the middle.
    XCTAssertTrue(accounts("To: ", "abc", "To: abc"))
    XCTAssertTrue(accounts("pier", "to ", "to pier"))
    XCTAssertTrue(accounts("pier two", "twenty-", "pier twenty-two"))
    // Typed over a selection: part of the text, all of it, or a selection that already was the text.
    XCTAssertTrue(accounts("harbour master", "pier", "pier master"))
    XCTAssertTrue(accounts("draft", " more", " more"))
    XCTAssertTrue(accounts("pier two", "pier", "pier two"))
    // However the field stores spaces, line ends and case.
    XCTAssertTrue(accounts("pier", " two ", "pier two\u{00A0}"), "a web editor keeps a trailing space as a no-break space")
    XCTAssertTrue(accounts("one", "\ntwo", "one\r\ntwo"))
    XCTAssertTrue(accounts("AB-", "cd", "AB-CD"), "a field that upper-cases")
    XCTAssertTrue(accounts("fen", "n", "Fenn"), "a combo box completes to its own spelling")
    // Text that was in the field already does not stand in for keys that were dropped.
    XCTAssertFalse(accounts("harbour", "ar", "harboura"), "the second key was lost; \"ar\" is in the field all the same")
    XCTAssertFalse(accounts("2031-04-17", "17", "2031-04-171"))
    XCTAssertFalse(accounts("To: ", "abc", "To: bc"))
    XCTAssertFalse(accounts("To: ", "abc", "To: ab"))
    XCTAssertFalse(accounts("To: ", "abc", "To: xabc"), "something else came with it")
    XCTAssertFalse(accounts("To: ", "abc", "ab"))
    // Repeats: any place the text can sit counts once.
    XCTAssertTrue(accounts("aaaa", "aa", "aaaaaa"))
    XCTAssertTrue(accounts("abab", "ab", "ababab"))
    XCTAssertTrue(accounts("abab", "ba", "ababab"), "typed before the last character")
    XCTAssertFalse(accounts("abab", "bb", "ababab"))
    // What it cannot see: a key lost from the start of the text when the field happened to end with that very
    // character reads the same as typing over it.
    XCTAssertTrue(accounts("harbour", "ra", "harboura"))
  }

  func testKeysThatLeftAFieldAsItWasArrivedOnlyOverAnIdenticalSelection() {
    func over(_ before: String, _ typed: String, _ selected: String?) -> Bool { TypedReadback.typedOver(before: before, typed: typed, selected: selected) }
    XCTAssertTrue(over("pier two", "pier", "pier"), "the selection was the text")
    XCTAssertTrue(over("pier two", "PIER", "pier"))
    XCTAssertFalse(over("pier two", "pier", ""), "a caret alone: the text is in the field, and the keys were dropped")
    XCTAssertFalse(over("pier two", "pier", "two"))
    XCTAssertFalse(over("harbour", "a", ""))
    // A selection that cannot be read: only a field that holds exactly the text counts.
    XCTAssertTrue(over("pier", "pier", nil))
    XCTAssertFalse(over("pier two", "pier", nil))
  }

  func testWhatIsWrongWithAFieldThatChanged() {
    func wrong(_ before: String, _ typed: String, _ after: String, _ role: String = "AXTextField") -> TypedReadback.Mismatch? {
      TypedReadback.mismatch(before: before, typed: typed, after: after, role: role)
    }
    // An empty field must hold exactly the text, whatever its role.
    XCTAssertNil(wrong("", "tide low", "tide low"))
    XCTAssertNil(wrong("", "one\ntwo", "one\r\ntwo", "AXTextArea"))
    XCTAssertEqual(wrong("", "tide low", "ide low"), .differs)
    XCTAssertEqual(wrong("", "abc@", "abc@example.test", "AXTextArea"), .differs)
    // An editor that makes a paragraph of each line reads every line break twice, also beside what it held.
    XCTAssertNil(wrong("", "one\ntwo", "one\n\ntwo", "AXTextArea"))
    XCTAssertNil(wrong("\n", "one\ntwo", "one\n\ntwo", "AXTextArea"))
    XCTAssertNil(wrong("To: ", "one\ntwo", "To: one\n\ntwo", "AXTextArea"))
    XCTAssertEqual(wrong("", "one\ntwo\nsix", "one\n\ntwo\nsix", "AXTextArea"), .differs)
    XCTAssertEqual(wrong("", "one\ntwo", "one\n\nto", "AXTextArea"), .differs)
    XCTAssertEqual(wrong("", "One\nTwo", "one\n\ntwo", "AXTextArea"), .differs, "lost capitals")
    // A field that had text may not grow by more than was typed: a replacement expanded on the way.
    XCTAssertEqual(wrong("To: ", "abc@", "To: abc@example.test"), .grew(atMost: 8))
    XCTAssertEqual(wrong("To: ", "abc@", "To: abc@example.test", "AXTextArea"), .grew(atMost: 8))
    XCTAssertNil(wrong("To: ", "abc@", "To: abc@"))
    XCTAssertNil(wrong("draft", " more", " more"), "typed over a selection: shorter, and the text accounts for it")
    // In a one-line field the text must account for the change: here the first key was dropped.
    XCTAssertEqual(wrong("To: ", "abc", "To: bc"), .lost(atMost: 7))
    XCTAssertEqual(wrong("harbour", "ar", "harboura"), .lost(atMost: 9), "the text was in the field already, and a key was dropped")
    XCTAssertEqual(wrong("To: ", "abc", "To: bc", "AXSearchField"), .lost(atMost: 7))
    XCTAssertEqual(wrong("To: ", "abc", "To: bc", "AXComboBox"), .lost(atMost: 7))
    // A field that held only whitespace (as a composer can expose when empty) must still account for the change.
    XCTAssertNil(wrong(" ", "alpha to beta", "alpha to beta", "AXTextArea"))
    XCTAssertNil(wrong(" ", "alpha to beta", " alpha to beta", "AXTextArea"))
    XCTAssertNil(wrong(" ", "alpha to beta", "alpha to beta ", "AXTextArea"))
    XCTAssertEqual(wrong(" ", "alpha to beta", "alpha. tobeta", "AXTextArea"), .lost(atMost: 14))
    XCTAssertEqual(wrong(" ", "hello  world", "hello. world", "AXTextArea"), .lost(atMost: 13))
    XCTAssertEqual(wrong("  \n", "abc", "bc", "AXTextArea"), .lost(atMost: 6))
    XCTAssertEqual(wrong("\u{00A0}", "alpha to beta", "alpha. tobeta", "AXTextArea"), .lost(atMost: 14))
    // A text area can be a terminal, where the value never repeats the keys: only the growth bound holds there.
    XCTAssertNil(wrong("(END)", "q", "$ ", "AXTextArea"))
    XCTAssertNil(wrong("To: ", "abc", "To: bc", "AXTextArea"))
    XCTAssertNil(wrong("To: ", "abc", "To: bc", ""), "typing with no target names no role")
  }

  // MARK: 6. the readback in the runner

  func testAFieldThatShowsTheKeysLateIsNotAMiss() throws {
    mac.values["field"] = "draft"
    // The field shows the keys only after the settle delay and two more looks at it.
    var events = 0, pauses = 0
    mac.onPost = { [unowned self] _ in
      events += 1
      guard events == 10 else { return }   // the last of five characters has come up
      self.mac.onPause = { [unowned self] in pauses += 1; if pauses == 4 { self.mac.values["field"] = "draft more" } }
    }
    let r = try act(.type, ref("field")) { $0.text = " more" }
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertNil(r["fallback"])
  }

  func testTypingOverAnIdenticalSelectionIsNoEffectNotAMiss() throws {
    mac.values["field"] = "pier two"
    mac.selections["field"] = "pier"   // read before the keys go
    mac.focused = "field"
    let r = try act(.type, ref("field")) { $0.text = "pier" }
    XCTAssertEqual(r["effect"] as? String, "no_effect", "the selection was the text, so typing over it changes nothing")
  }

  /// The case that answered ok with every key dropped: the text occurs in what the field held.
  func testDroppedKeysAreAMissEvenWhenTheFieldAlreadyHeldTheText() throws {
    mac.focused = "field"
    for (held, typed) in [("harbour", "a"), ("pier two", " "), ("harbour", "HAR"), ("2031-04-17", "1")] {
      mac.posted = []
      mac.values["field"] = held
      mac.selections["field"] = ""   // a caret, nothing selected
      let e = error { try self.act(.type, self.ref("field")) { $0.text = typed } }
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", "\(held) / \(typed)")
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, typed.count)
      XCTAssertEqual(mac.values["field"], held)
    }
    // A selection that cannot be read: a field that holds exactly the text may have had all of it typed over.
    mac.selections["field"] = nil
    mac.values["field"] = "harbour"
    XCTAssertEqual(try act(.type, ref("field")) { $0.text = "harbour" }["effect"] as? String, "no_effect")
    XCTAssertEqual(error { try self.act(.type, self.ref("field")) { $0.text = "arb" } }?.extra["reason"] as? String, "delivery_unknown")
    // A key that was lost on the way into a field that had the text in it is a mismatch, not ok.
    mac.values["field"] = "harbour"
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      if downs != 2 { self.mac.values["field", default: ""] += s }   // the second key never arrived
    }
    let lost = error { try self.act(.type, self.ref("field")) { $0.text = "ar" } }
    XCTAssertEqual(lost?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(lost?.extra["expected_length"] as? Int, 9, "what the field held plus what was typed: an upper bound")
    XCTAssertEqual(lost?.extra["actual_length"] as? Int, 8)
    XCTAssertEqual(lost?.extra["typed_length"] as? Int, 2)
    XCTAssertEqual(mac.values["field"], "harboura")
  }

  func testUntargetedAndForegroundTypingThatChangesNothingIsAMissToo() throws {
    mac.values["field"] = "draft"
    mac.focused = "field"
    let background = error { try self.act(.type, nil) { $0.text = "xyz" } }
    XCTAssertEqual(background?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(background?.extra["typed_chars"] as? Int, 3)
    XCTAssertEqual(background?.retryable, false)
    try foregroundLease()
    let foreground = error { try self.act(.type, nil) { $0.text = "xyz"; $0.method = .foreground } }
    XCTAssertEqual(foreground?.extra["reason"] as? String, "delivery_unknown")
    // What is focused has no value to read (a canvas, an editor outside the tree): nothing is claimed either way.
    mac.nodes["canvas"] = NodeInfo(role: "AXGroup")
    mac.focused = "canvas"
    XCTAssertEqual(try act(.type, nil) { $0.text = "xyz" }["effect"] as? String, "unknown")
  }

  func testATextAreaThatReadsAsBeforeIsUnknownAndNothingFollowsTheKeys() throws {
    // A terminal or a code editor need not repeat the keys in its value, so its silence is not a miss. It is not
    // a sign that the keys changed nothing either: the effect is unknown, never no_effect.
    XCTAssertTrue(TypedReadback.mirrors(role: "AXTextField"))
    XCTAssertTrue(TypedReadback.mirrors(role: "AXSearchField"))
    XCTAssertTrue(TypedReadback.mirrors(role: "AXComboBox"))
    XCTAssertFalse(TypedReadback.mirrors(role: "AXTextArea"))
    XCTAssertFalse(TypedReadback.mirrors(role: ""))
    mac.values["area"] = "$ "
    mac.focused = "area"
    mac.onPaste = { _ in XCTFail("nothing is pasted after keys"); return "Edit > Paste" }
    let r = try act(.type, ref("area")) { $0.text = "xyz" }
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertNil(r["basis"], "nothing that was read says what the keys did")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(keysPosted, "xyz")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("insert ") || $0.hasPrefix("paste ") || $0.hasPrefix("replace-selection ") },
                   "the text is never sent a second time by another path")
    // Keys that went over a selection which already was the text are seen to change nothing: that is no_effect.
    mac.values["area"] = "xyz"
    mac.selections["area"] = "xyz"
    XCTAssertEqual(try act(.type, ref("area")) { $0.text = "xyz" }["effect"] as? String, "no_effect")
    mac.values["area"] = "$ "
    mac.selections["area"] = nil
    // With a submit asked for, nothing is submitted on keys that do not show, and the refusal says that they went.
    mac.posted = []
    let held = error { try self.act(.type, self.ref("area")) { $0.text = "xyz"; $0.confirm = true } }
    XCTAssertEqual(held?.code, .failed)
    XCTAssertEqual(held?.retryable, false)
    XCTAssertEqual(held?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(held?.extra["typed_chars"] as? Int, 3)
    XCTAssertEqual(held?.detail, "nothing was submitted: the keys were sent and textArea \"Log\" reads as it did before; not every control shows what is typed into it, so read the window before sending anything more")
    XCTAssertEqual(keysPosted, "xyz", "no Return followed")
    // The same with no target, in the background and in the foreground.
    XCTAssertEqual(try act(.type, nil) { $0.text = "xyz" }["effect"] as? String, "unknown")
    try foregroundLease()
    XCTAssertEqual(try act(.type, nil) { $0.text = "xyz"; $0.method = .foreground }["effect"] as? String, "unknown")
  }

  func testAOneLineFieldThatLostAKeyIsAMismatchByLengthsOnly() throws {
    mac.values["field"] = "To: "
    mac.focused = "field"
    var first = true
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      if first { first = false; return }   // the first key only woke the field
      self.mac.values["field", default: ""] += s
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "abc" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["expected_length"] as? Int, 7)
    XCTAssertEqual(e?.extra["actual_length"] as? Int, 6)
    XCTAssertEqual(e?.extra["typed_length"] as? Int, 3)
    XCTAssertEqual(e?.detail, "the field changed and does not hold the typed text (6 chars now, 3 typed); keys were dropped, or input formatting or macOS Text Replacement altered them")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, "a field that had text is never rewritten whole")
    // The same change in a text area is not judged: its value need not repeat what was typed.
    mac.values["area"] = "To: "
    mac.focused = "area"
    first = true
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      if first { first = false; return }
      self.mac.values["area", default: ""] += s
    }
    XCTAssertEqual(try act(.type, ref("area")) { $0.text = "abc" }["effect"] as? String, "changed")
  }

  /// A field that takes the keys in more slowly than they are sent: `behind` characters are still to come when the
  /// last key has gone, and one comes at every `every`th pause after it.
  private func lateField(_ id: String, _ text: String, behind: Int, every: Int = 1, stopAt: Int? = nil) {
    var sent = 0, shown = 0, pauses = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, k.unicode != nil else { return }
      sent += 1
      if sent <= text.count - behind { shown = sent; self.mac.values[id] = String(text.prefix(shown)) }
    }
    mac.onPause = { [unowned self] in
      guard sent == text.count, shown < stopAt ?? text.count else { return }
      pauses += 1
      if pauses % every == 0 { shown += 1; self.mac.values[id] = String(text.prefix(shown)) }
    }
  }

  func testAFieldStillTakingInTheKeysIsWaitedForAndNeverRepaired() throws {
    let text = "the cat walks across the studio floor"
    mac.selectionResult = .ok
    for (id, before) in [("area", " "), ("area", ""), ("field", "")] {
      mac.values[id] = before
      mac.focused = id
      lateField(id, text, behind: 25, every: 3)
      let r = try act(.type, ref(id)) { $0.text = text }
      XCTAssertEqual(r["effect"] as? String, "changed", id)
      XCTAssertNil(r["repaired"], id)
      XCTAssertEqual(mac.values[id], text, id)
    }
    // A set_value that goes by keys is read the same way.
    mac.values["field"] = ""
    lateField("field", text, behind: 25, every: 3)
    let set = try act(.setValue, ref("field")) { $0.text = text; $0.method = .event }
    XCTAssertEqual(set["method_used"] as? String, "event")
    XCTAssertEqual(mac.values["field"], text)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, "a repair would land under the keys still to come")
  }

  func testAFieldThatShowsNothingAtTheFirstReadIsWaitedForToo() throws {
    let text = "the cat walks across the studio floor"
    mac.selectionResult = .ok
    for (op, method) in [(ActOp.type, InputMethod.auto), (.setValue, .event)] {
      mac.values["field"] = ""
      mac.focused = "field"
      lateField("field", text, behind: text.count, every: 4)
      let r = try act(op, ref("field")) { $0.text = text; $0.method = method }
      XCTAssertEqual(r["effect"] as? String, "changed", "\(op)")
      XCTAssertNil(r["repaired"], "\(op)")
      XCTAssertEqual(mac.values["field"], text, "\(op)")
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") })
  }

  func testThePersonsKeyDuringTheWaitEndsTheActWithNothingRepairedOrSubmitted() throws {
    let text = "the cat walks across the studio floor"
    mac.values["field"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok
    lateField("field", text, behind: 25)
    let grow = mac.onPause
    mac.onPause = { [unowned self] in
      grow?()
      if self.mac.values["field"]?.count == text.count - 10 {
        _ = self.runner.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(1), kind: "key")
      }
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = text; $0.confirm = true } }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") })
    XCTAssertFalse(mac.posted.contains { if case .key(let k) = $0 { return k.keyCode == 36 }; return false })
  }

  func testAFieldThatStopsShortIsAMismatchAndOneStillGrowingIsNotJudged() throws {
    let text = String(repeating: "harbour light ", count: 30)
    mac.values["area"] = " "
    mac.focused = "area"
    lateField("area", text, behind: 60, stopAt: text.count - 40)
    let short = error { try self.act(.type, self.ref("area")) { $0.text = text } }
    XCTAssertEqual(short?.extra["reason"] as? String, "value_mismatch", "nothing came for two seconds: the rest is lost")
    XCTAssertEqual(short?.extra["actual_length"] as? Int, text.count - 40)

    mac.values["area"] = ""
    mac.selectionResult = .ok
    lateField("area", text, behind: 300)
    let growing = error { try self.act(.type, self.ref("area")) { $0.text = text; $0.confirm = true } }
    XCTAssertEqual(growing?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(growing?.retryable, false)
    XCTAssertFalse(growing?.detail.contains("harbour") ?? true, "never the text")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") })
    XCTAssertFalse(mac.posted.contains { if case .key(let k) = $0 { return k.keyCode == 36 }; return false }, "nothing is submitted")
  }

  func testArrivingIsTheStartOfTheTextWhereItWasTyped() {
    func arriving(_ before: String, _ typed: String, _ now: String, _ selected: String? = nil) -> Bool {
      TypedReadback.arriving(before: before, typed: typed, now: now, selected: selected)
    }
    XCTAssertTrue(arriving("", "harbour", "harb"))
    XCTAssertTrue(arriving(" ", "harbour", "harb"))
    XCTAssertTrue(arriving("To: ", "harbour", "To: harb"))
    XCTAssertTrue(arriving("a [x] b", "harbour", "a harb b", "[x]"))
    XCTAssertFalse(arriving("", "harbour", "harbour"), "all of it is there")
    XCTAssertFalse(arriving("", "harbour", ""), "none of it is")
    XCTAssertFalse(arriving("", "harbour", "hrb"), "a key was lost on the way")
  }

  /// A composer text area can expose a space as its empty value. Same-length character mutation during background
  /// event typing (such as space/period substitution) must fail with value_mismatch instead of returning changed.
  func testBlankWhitespaceTextAreaDetectsSameLengthMutationWithoutRepairOrSubmit() throws {
    let synthetic = "alpha to beta"
    let mutated = "alpha. tobeta"
    mac.values["area"] = " "
    mac.focused = "area"
    mac.selectionResult = .ok
    var built = ""
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      built += s
      if built == synthetic { self.mac.values["area"] = mutated }
      else { self.mac.values["area"] = built }
    }
    let e = error { try self.act(.type, self.ref("area")) { $0.text = synthetic; $0.confirm = true } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.extra["expected_length"] as? Int, synthetic.count + 1)
    XCTAssertEqual(e?.extra["actual_length"] as? Int, mutated.count)
    XCTAssertEqual(e?.extra["typed_length"] as? Int, synthetic.count)
    XCTAssertFalse(e?.detail.contains("alpha") ?? true, "refusal must never leak typed text")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, "whitespace-only prior value is not rewritten whole")
    XCTAssertFalse(mac.posted.contains { if case .key(let k) = $0 { return k.keyCode == 36 }; return false }, "corrupted text must never be submitted")

    // Clean typing into the same blank whitespace composer succeeds whether the space is replaced or kept.
    for kept in [false, true] {
      mac.posted = []
      mac.values["area"] = " "
      var buf = kept ? " " : ""
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down, let s = k.unicode else { return }
        buf += s
        self.mac.values["area"] = buf
      }
      let ok = try act(.type, ref("area")) { $0.text = synthetic }
      XCTAssertEqual(ok["effect"] as? String, "changed")
      XCTAssertEqual(ok["method_used"] as? String, "event")
      XCTAssertEqual(mac.values["area"], kept ? " " + synthetic : synthetic)
    }
  }

  /// The case that landed the text twice: the page moves the keyboard to another field after the third key. The
  /// named field holds the start of the text, and a whole-text write into it would add to what the other one got.
  func testKeysThatWentOnToAnotherElementAreNotRepairedOnTopOfIt() throws {
    mac.values["field"] = ""; mac.values["other"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok   // the field would take a whole-text write through its selection
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      self.mac.values[downs <= 3 ? "field" : "other", default: ""] += s
      if downs == 3 { self.mac.focused = "other" }
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "Aft cabin, deck two" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["expected_length"] as? Int, 19)
    XCTAssertEqual(e?.extra["actual_length"] as? Int, 3)
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 19)
    XCTAssertEqual(e?.detail, "the field value did not match expected text (3 chars vs 19 expected); Target now has its keyboard focus on textField \"Search\", so part of the text may have gone there; read the window before typing again")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, "the text is not written a second time")
    XCTAssertEqual(mac.values["field"], "Aft")
    XCTAssertEqual(mac.values["other"], " cabin, deck two")
    // Keys that moved on to a password field: the reply calls it only that. Its label is not in the message or in
    // any field of the refusal.
    setUp()
    mac.values["field"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok
    downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      if downs <= 3 { self.mac.values["field", default: ""] += s }
      if downs == 3 { self.mac.focused = "pw" }
    }
    let secure = error { try self.act(.type, self.ref("field")) { $0.text = "Aft cabin" } }
    XCTAssertEqual(secure?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(secure?.detail, "the field value did not match expected text (3 chars vs 9 expected); Target now has its keyboard focus on a password field, so part of the text may have gone there; read the window before typing again")
    XCTAssertFalse(secure?.detail.contains("Passphrase") ?? true, "a password field is never named by its label")
    XCTAssertFalse(secure?.extra.values.contains { "\($0)".contains("Passphrase") } ?? true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") })
  }

  /// The case the look at the read-back alone let through: the keyboard goes to another field while the keys go
  /// and is back on the named one by the time it is read. A look in between named the other field, so the whole
  /// text is not written on top of the part that is there.
  func testKeysThatWentToAnotherElementAndCameBackAreNotRepairedEither() throws {
    mac.values["field"] = ""; mac.values["other"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok   // the field would take a whole-text write through its selection
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      self.mac.values[downs <= 3 ? "field" : "other", default: ""] += s
      if downs == 3 { self.mac.focused = "other" }
      if downs == 9 { self.mac.focused = "field" }   // back with the last key
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "Aft cabin" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "the field value did not match expected text (3 chars vs 9 expected); Target had its keyboard focus on textField \"Search\" while the text was typed, so part of the text may have gone there; read the window before typing again")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, "the text is not written a second time")
    XCTAssertEqual(mac.values["field"], "Aft")
    XCTAssertEqual(mac.values["other"], " cabin")
    // A text shorter than the gap between two looks is looked at once after its last key: here the keyboard is
    // back on the field only after that, while the app is given time to show the keys.
    setUp()
    mac.values["field"] = ""; mac.values["other"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok
    downs = 0
    var ups = 0, pausesSinceLastKey = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e else { return }
      guard k.down, let s = k.unicode else { ups += 1; return }
      downs += 1
      self.mac.values[downs == 1 ? "field" : "other", default: ""] += s
      if downs == 1 { self.mac.focused = "other" }
    }
    mac.onPause = { [unowned self] in
      guard ups == 3 else { return }
      pausesSinceLastKey += 1
      if pausesSinceLastKey == 2 { self.mac.focused = "field" }   // the first is the last key's own, the second the settle time
    }
    let short = error { try self.act(.type, self.ref("field")) { $0.text = "ada" } }
    XCTAssertEqual(short?.extra["reason"] as? String, "value_mismatch")
    XCTAssertTrue(short?.detail.contains("had its keyboard focus on textField \"Search\" while the text was typed") == true, short?.detail ?? "nothing was refused")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") })
    XCTAssertEqual(mac.values["field"], "a")
    XCTAssertEqual(mac.values["other"], "da")
    XCTAssertEqual(mac.focused, "field", "the keyboard was back on the field when it was read")
    // The app naming something the field owns while the keys go is the field: its text is still repaired.
    setUp()
    mac.nodes["list"] = NodeInfo(role: "AXList", label: "Suggestions")
    mac.owned["field"] = ["list"]
    mac.values["field"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok
    downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      if downs != 2 { self.mac.values["field", default: ""] += s }   // one key is dropped
      self.mac.focused = downs < 9 ? "list" : "field"                // a list of suggestions is named while the keys go
    }
    let r = try act(.type, ref("field")) { $0.text = "Aft cabin" }
    XCTAssertEqual(r["repaired"] as? Bool, true)
    XCTAssertEqual(mac.values["field"], "Aft cabin")
  }

  func testOnlyAFieldTheAppStillNamesIsRepairedThroughItsSelection() throws {
    /// A text replacement that expands what is typed, as macOS does with a shortcut of the user's.
    func expanding() {
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down, let s = k.unicode else { return }
        var now = self.mac.values["field", default: ""] + s
        if now.hasSuffix("omw") { now.removeLast(3); now += "on my way" }
        self.mac.values["field"] = now
      }
    }
    // The keyboard never left the field: the whole text is written through its selection, once.
    mac.values["field"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok
    expanding()
    let r = try act(.type, ref("field")) { $0.text = "omw" }
    XCTAssertEqual(r["repaired"] as? Bool, true)
    XCTAssertEqual(r["fallback"] as? String, "selected_text")
    XCTAssertEqual(mac.values["field"], "omw")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") }.count, 1)
    // An app that does not name the field (it names nothing, or only the page) has not said that the keyboard is
    // still there, so nothing is written on top of the keys: the mismatch is reported as it is.
    for named in [nil, "web"] as [String?] {
      setUp()
      mac.nodes["web"] = NodeInfo(role: "AXWebArea", label: "Bookings")
      mac.parents["field"] = "web"
      mac.values["field"] = ""
      mac.focused = named
      mac.selectionResult = .ok
      expanding()
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "omw" } }
      XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch", named ?? "nothing")
      XCTAssertEqual(e?.detail, "the field value did not match expected text (9 chars vs 3 expected); macOS Text Replacement or input formatting may have altered it")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, named ?? "nothing")
      XCTAssertEqual(mac.values["field"], "on my way")
    }
  }

  /// The write that repairs typed keys follows the time they are given to show and the looks at the field. A stop,
  /// the person's own key in the window, the lock or the end of the lease in that time holds it: the refusal is the
  /// one of what came, it counts the keys that went and says that the field holds other text, and the field stays
  /// as it reads.
  func testWhatComesAfterTheKeysOfATypeHoldsTheWriteThatRepairsThem() {
    let notRepaired = ". Keys of this act went before that and the field holds other text than the one sent; it was left as it is, so read the field before sending anything again"
    let interruptions: [(what: String, code: ErrorCode)] = [
      ("a stop", .stopped), ("the person's own key", .userActive), ("the lock", .locked), ("the end of the lease", .notLeased),
    ]
    for (what, code) in interruptions {
      setUp()
      mac.values["field"] = ""
      mac.focused = "field"
      mac.selectionResult = .ok
      var downs = 0
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down, let s = k.unicode else { return }
        downs += 1
        if downs != 2 { self.mac.values["field", default: ""] += s }   // one key is dropped
      }
      mac.onPause = { [unowned self] in
        guard downs == 9 else { return }
        switch what {
        case "a stop": _ = self.leases.stop(now: self.t0.addingTimeInterval(1))
        case "the person's own key": _ = self.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(1), kind: "key")
        case "the lock": self.mac.locked = true
        default: self.runner.now = { [unowned self] in self.t0.addingTimeInterval(61) }
        }
      }
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "Aft cabin" } }
      XCTAssertEqual(e?.code, code, what)
      XCTAssertEqual(e?.detail.hasSuffix(notRepaired), true, "\(what): \(e?.detail ?? "no refusal")")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, 9, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, "\(what): the whole text was written over what the field holds")
      XCTAssertEqual(mac.values["field"], "At cabin", what)
    }
    // No key of the act is lost here. The person's own key in the field is what makes it read otherwise, the tap
    // sees a key that is not the act's, and the field stays as the person left it.
    setUp()
    mac.values["field"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok
    keysLand { "field" }
    var typed = false
    mac.onPause = { [unowned self] in
      guard !typed, self.keysPosted == "Aft cabin" else { return }
      typed = true
      self.mac.values["field", default: ""] += "!"
      _ = self.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(1), kind: "key")
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "Aft cabin" } }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertEqual(e?.detail.hasSuffix(notRepaired), true, e?.detail ?? "no refusal")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") })
    XCTAssertEqual(mac.values["field"], "Aft cabin!", "what the person typed is still there")
  }

  /// The repair goes only on the app's word that the keyboard is on the field, at a look taken just before it. A
  /// look that the app does not answer is no such word: nothing is written on top of the keys, and the mismatch
  /// is reported as it is.
  func testALookThatFailsJustBeforeTheRepairIsNotTheFieldHavingTheKeyboard() {
    mac.values["field"] = ""
    mac.focused = "field"
    mac.selectionResult = .ok
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      if downs != 2 { self.mac.values["field", default: ""] += s }   // one key is dropped
    }
    mac.onPause = { [unowned self] in if downs == 9 { self.mac.focusUnread = true } }   // the app stops answering after the last key
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "Aft cabin" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, "the text is not written a second time")
    XCTAssertEqual(mac.values["field"], "At cabin")
  }

  func testUnseenPasteNeverConfirmsATextArea() throws {
    mac.values["area"] = "$ "
    mac.focused = "area"
    mac.onPaste = { _ in "Edit > Paste" }
    for actions in [[], ["AXConfirm"]] {
      mac.nodes["area"]!.actions = actions
      let failure = error { try self.act(.type, self.ref("area")) { $0.text = "abc@example.test"; $0.confirm = true } }
      XCTAssertEqual(failure?.extra["reason"] as? String, "delivery_unknown")
      XCTAssertEqual(failure?.extra["fallback"] as? String, "paste")
      XCTAssertEqual(failure?.retryable, false)
      XCTAssertFalse(mac.log.contains("perform area AXConfirm"))
      XCTAssertTrue(mac.posted.isEmpty)
    }
  }

  func testAPasteThatWasPressedAndDoesNotShowIsNeverFollowedByKeys() throws {
    mac.values["field"] = "old"
    mac.focused = "field"
    mac.onPaste = { _ in "Edit > Paste" }   // pressed, and the field keeps what it had
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "abc@example.test" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.extra["fallback"] as? String, "paste")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "Edit > Paste was pressed and the field reads as it did before: the text went somewhere else or was not taken; read the window, and send it again with method event only if the text is nowhere in it")
    XCTAssertFalse(e?.detail.contains("example") ?? true)
    XCTAssertTrue(mac.posted.isEmpty, "the keys would go where the paste went")
    // Text that occurs in the field does not make a paste that changed nothing a success.
    mac.values["field"] = "to abc@example.test, cc"
    mac.selections["field"] = ""
    let held = error { try self.act(.type, self.ref("field")) { $0.text = "abc@example.test" } }
    XCTAssertEqual(held?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(held?.extra["fallback"] as? String, "paste")
    // Pasted over a selection that was the text already: the field reads as before, and that is no effect.
    mac.selections["field"] = "abc@example.test"
    let over = try act(.type, ref("field")) { $0.text = "abc@example.test" }
    XCTAssertEqual(over["effect"] as? String, "no_effect")
    XCTAssertEqual(over["fallback"] as? String, "paste")
    XCTAssertTrue(mac.posted.isEmpty)
    mac.values["field"] = "old"
    mac.selections["field"] = nil
    // A paste that could not be pressed sent nothing, so the keys carry the text.
    mac.onPaste = nil
    keysLand { "field" }
    let r = try act(.type, ref("field")) { $0.text = "abc@example.test" }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(mac.values["field"], "oldabc@example.test")
    // A text area need not show a paste either. That is not a miss there, and still no key follows it.
    mac.posted = []
    mac.values["area"] = "$ "
    mac.focused = "area"
    mac.onPaste = { _ in "Edit > Paste" }
    let quiet = try act(.type, ref("area")) { $0.text = "abc@example.test" }
    XCTAssertEqual(quiet["effect"] as? String, "unknown", "what the paste did is not known, and the reply does not say it changed nothing")
    XCTAssertEqual(quiet["fallback"] as? String, "paste")
    XCTAssertEqual(quiet["method_used"] as? String, "ax_menu")
    XCTAssertTrue(mac.posted.isEmpty, "the paste was pressed, so no key carries the text again")
  }
  // MARK: 7. text and keys with no target

  /// A browser window as it is right after a page load. The app names the frame it draws around the page as its
  /// keyboard focus, while the page has fields of its own. What the keys then do is what was seen there:
  /// characters reach no field, and a Tab enters the page at its first field, where the rest is typed.
  private func browser(focus: String?) {
    let window = mac.windows[7]!.frame, below = CGRect(x: window.minX, y: window.minY + 48, width: window.width, height: window.height - 48)
    mac.nodes["frame"] = NodeInfo(role: "AXGroup", label: "Ferry notes - Browser", frame: window)
    mac.nodes["bar"] = NodeInfo(role: "AXToolbar", label: "", frame: CGRect(x: window.minX, y: window.minY + 24, width: window.width, height: 24))
    mac.nodes["tabs"] = NodeInfo(role: "AXTabGroup", label: "", frame: CGRect(x: window.minX, y: window.minY, width: window.width, height: 24))
    mac.nodes["holder"] = NodeInfo(role: "AXGroup", label: "", frame: below)
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", label: "Ferry notes", frame: below)
    mac.parents = ["bar": "frame", "tabs": "frame", "holder": "frame", "page": "holder", "other": "page", "field": "page", "pw": "page"]
    mac.webArea = ["other", "field", "pw"]
    mac.focused = focus
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down else { return }
      if self.mac.focused == "frame" {
        if k.keyCode == 48 { self.mac.focused = "other" }   // the Tab enters the page at its first field
        return                                               // and a character is dropped
      }
      if let field = self.mac.focused, let s = k.unicode { self.mac.values[field, default: ""] += s }
    }
  }

  /// How many times a key went down, by its key code.
  private func downs(_ code: UInt16) -> Int {
    mac.posted.filter { if case .key(let k) = $0 { return k.down && k.keyCode == code }; return false }.count
  }

  func testTextWithNoTargetIsNotSentWhileTheKeyboardIsOnTheFrameAroundAPage() throws {
    browser(focus: "frame")
    // A name, a Tab and words meant for the field after it. Sent as they are, the name is lost and the words are
    // typed in clear into the page's first field.
    let e = error { try self.act(.type, nil) { $0.text = "ada\tquiet words\n" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "the same call would be refused again")
    XCTAssertEqual(e?.extra["reason"] as? String, "no_text_focus")
    XCTAssertEqual(e?.detail, "Target has its keyboard focus on \(AXTree.shortRole("AXGroup")) \"Ferry notes - Browser\", which holds the page and takes no text, so nothing was typed. Name the field by its ref, or click it first")
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertTrue(mac.posted.isEmpty, "no key went")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("focus ") }, "and nothing was focused")
    XCTAssertNil(mac.values["other"])
    XCTAssertEqual(mac.focused, "frame")
    // One character is text too, and so is text that begins with a Tab: where that Tab lands is not known here.
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "a" } }?.extra["reason"] as? String, "no_text_focus")
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "\tquiet words" } }?.extra["reason"] as? String, "no_text_focus")
    XCTAssertTrue(mac.posted.isEmpty)
    // The window in front changes nothing about where the keyboard is.
    try foregroundLease()
    let front = error { try self.act(.type, nil) { $0.text = "ada"; $0.method = .foreground } }
    XCTAssertEqual(front?.extra["reason"] as? String, "no_text_focus")
    XCTAssertEqual(front?.retryable, false)
    XCTAssertEqual(keysPosted, "")
  }

  func testKeysThatMakeTextAreNotSentWhileTheKeyboardIsOnTheFrameAroundAPage() throws {
    browser(focus: "frame")
    // Two signs a page listens for. From the frame the page hears neither.
    let e = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("shift+,,shift+.") } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "no_text_focus")
    XCTAssertEqual(e?.detail, "Target has its keyboard focus on \(AXTree.shortRole("AXGroup")) \"Ferry notes - Browser\", which holds the page, so keys that make text would reach nothing in it; no key was sent. Click in the page first, or name the element by its ref")
    XCTAssertNil(e?.extra["combos_sent"])
    XCTAssertTrue(mac.posted.isEmpty, "no key went")
    // A letter, a digit and a space are text, alone or after a key that moves.
    for sequence in ["x", "7", "space", "shift+a", "tab,x"] {
      XCTAssertEqual(error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence(sequence) } }?.extra["reason"] as? String, "no_text_focus", sequence)
    }
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.focused, "frame")
    // What an app takes anywhere still goes from the frame: a shortcut, an Escape, an arrow, a Return, a Tab.
    for sequence in ["cmd+l", "ctrl+a", "opt+x", "escape", "down", "return", "delete", "f5", "shift+tab", "tab"] {
      mac.posted = []; mac.focused = "frame"
      do {
        _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence(sequence) }
        XCTAssertFalse(mac.posted.isEmpty, sequence)
      } catch { XCTFail("\(sequence): \(error)") }
    }
    // Once the keyboard is in the page, on the page itself or in a field of it, the same signs go.
    for inPage in ["page", "other"] {
      mac.posted = []; mac.focused = inPage
      let sent = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("shift+,,shift+.") }
      XCTAssertEqual(sent["method_used"] as? String, "event", inPage)
      XCTAssertEqual(downs(43), 1, inPage)
      XCTAssertEqual(downs(47), 1, inPage)
    }
  }

  func testKeysThatMoveThroughAWindowStillGoFromTheFrameAndTheTextAfterThemIsNamed() throws {
    browser(focus: "frame")
    // A Tab alone is how one gets into the page, as a `type` and as a key.
    let tab = try act(.type, nil) { $0.text = "\t" }
    XCTAssertEqual(tab["method_used"] as? String, "event")
    XCTAssertEqual((tab["acted"] as? JSON)?["label"] as? String, "Ferry notes - Browser", "the reply says what the Tab was sent to")
    XCTAssertEqual(mac.focused, "other")
    mac.focused = "frame"
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("tab") }
    XCTAssertEqual(mac.focused, "other")
    // The keyboard is in a field of the page now. The text goes there, and the reply says where it went.
    mac.values["other"] = ""
    let typed = try act(.type, nil) { $0.text = "north" }
    XCTAssertEqual(typed["effect"] as? String, "changed")
    XCTAssertEqual((typed["acted"] as? JSON)?["role"] as? String, AXTree.shortRole("AXTextField"))
    XCTAssertEqual((typed["acted"] as? JSON)?["label"] as? String, "Search")
    XCTAssertEqual(mac.values["other"], "north")
  }

  /// Keys of which one makes text go to whatever has the keyboard, and the look at that is what keeps them out of a
  /// password field and off the frame around a page. A look that failed is not a look that found neither: no key
  /// goes, and the same call can be sent again. Keys that make no text go whatever the look says, as before.
  func testKeysThatMakeTextAreNotSentWithNoTargetWhileTheLookAtTheKeyboardFails() throws {
    let shapes: [(what: String, fail: (FakeMac) -> Void)] = [
      ("the app does not answer", { $0.focusUnread = true }),
      ("what it names does not say what it is", { $0.nodes["pw"] = nil }),
    ]
    for shape in shapes {
      for method in [InputMethod.auto, .event, .foreground] {
        setUp()
        try foregroundLease()
        browser(focus: "pw")   // a password field of the page has the keyboard, and the keys would land in it
        shape.fail(mac)
        let what = "\(shape.what), \(method)"
        let e = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("a,d,a"); $0.method = method } }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, true, "\(what): the same call looks again")
        XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown", what)
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what)
        XCTAssertEqual(e?.detail, "Target did not say what has its keyboard focus, so whether a password field has it is not known and no key was sent; it may be busy, so send the call again, or name the element by its ref", what)
        XCTAssertNil(e?.extra["combos_sent"], what)
        XCTAssertTrue(mac.posted.isEmpty, "\(what): no key went")
        XCTAssertNil(mac.values["pw"], "\(what): nothing reached the password field")
        // A key that makes no text goes as before, and the reply has nothing to name.
        let moved = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("escape"); $0.method = method }
        XCTAssertEqual(downs(53), 1, what)
        XCTAssertNil(moved["acted"], what)
      }
    }
    // The frame around a page is not found on a look that failed either, so the signs that would be lost there are
    // held as well.
    setUp()
    browser(focus: "frame")
    mac.focusUnread = true
    let lost = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("shift+,,shift+.") } }
    XCTAssertEqual(lost?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(lost?.retryable, true)
    XCTAssertTrue(mac.posted.isEmpty)
    // An app that answers that nothing has its keyboard is sent the keys as before, with nothing to name.
    setUp()
    browser(focus: nil)
    mac.onPost = nil
    let silent = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") }
    XCTAssertEqual(downs(7), 1)
    XCTAssertNil(silent["acted"])
    // A password field that the look does find stops the keys as before, and is not named.
    setUp()
    browser(focus: "pw")
    let secure = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") } }
    XCTAssertEqual(secure?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(secure?.retryable, false)
    XCTAssertFalse(secure?.detail.contains("Passphrase") ?? true)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// The reply to keys with no target names what the app had as its keyboard focus, as the reply to a `type` with
  /// no target does. A caller then sees that its arrow or its Return went to the frame around a page, and which
  /// field its letters went to. A password field is told by its mark and never by its label.
  func testKeysWithNoTargetNameWhatHadTheKeyboard() throws {
    browser(focus: "frame")
    for sequence in ["down", "return", "escape", "tab", "cmd+l"] {
      mac.posted = []; mac.focused = "frame"
      let r = try act(.keys, nil) { $0.keys = try! Keys.parseSequence(sequence) }
      XCTAssertFalse(mac.posted.isEmpty, sequence)
      XCTAssertEqual((r["acted"] as? JSON)?["role"] as? String, AXTree.shortRole("AXGroup"), sequence)
      XCTAssertEqual((r["acted"] as? JSON)?["label"] as? String, "Ferry notes - Browser", sequence)
    }
    // Letters that go to a field of the page say which.
    mac.posted = []; mac.focused = "other"; mac.values["other"] = ""
    let typed = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") }
    XCTAssertEqual((typed["acted"] as? JSON)?["role"] as? String, AXTree.shortRole("AXTextField"))
    XCTAssertEqual((typed["acted"] as? JSON)?["label"] as? String, "Search")
    XCTAssertEqual(mac.values["other"], "x")
    // A key that makes no text goes into a password field as before. The reply marks it and leaves its label out.
    mac.posted = []; mac.focused = "pw"
    let inSecret = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("escape") }
    XCTAssertEqual(downs(53), 1)
    XCTAssertEqual(inSecret["acted"] as? NSDictionary, ["role": AXTree.shortRole("AXTextField"), "label": "", "secure": true] as NSDictionary)
  }

  /// A Tab or a Return in a text moves the keyboard on, perhaps into a password field, so the app is asked again
  /// before the rest follows. A look that is not answered has not said that there is none: the rest is not typed,
  /// the refusal counts what went, and it is not one to send again as it stands. The look is taken twice, a moment
  /// apart, before it counts. After the last character there is no rest to hold.
  func testTheRestOfATextIsNotTypedAfterATabWhileTheLookAtTheKeyboardFails() throws {
    /// A Tab or a Return moves the keyboard into the password field, and from then on the app does not answer
    /// `looks` times (nil: it never does). When it answers, it names `then`.
    func page(busyFor looks: Int?, then: String = "other") {
      setUp()
      mac.values = ["field": ""]
      mac.focused = "field"
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down else { return }
        if k.keyCode == 48 || k.keyCode == 36 { self.mac.focused = "pw"; self.mac.focusUnread = true; return }
        if let field = self.mac.focused, let s = k.unicode { self.mac.values[field, default: ""] += s }
      }
      // The look after the Tab comes after a pause of 0.03 s, and the second one after 0.05 s more.
      if let looks {
        var waited = 0
        mac.onPause = { [unowned self] in
          guard self.mac.focusUnread, self.mac.paused.last == 0.05 else { return }
          waited += 1
          if waited >= looks { self.mac.focusUnread = false; self.mac.focused = then }
        }
      }
    }
    for method in [InputMethod.auto, .event] {
      page(busyFor: nil)
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "ada\tquiet words"; $0.method = method } }
      XCTAssertEqual(e?.code, .failed, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown", "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, 4, "\(method): the name and the Tab")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(method)")
      XCTAssertEqual(e?.detail, "Target did not say what has its keyboard focus after 4 characters, so whether a password field has it is not known and the remaining keys were not sent; read the window before sending the rest", "\(method)")
      XCTAssertEqual(keysPosted, "ada", "\(method)")
      XCTAssertNil(mac.values["pw"], "\(method): nothing reached the password field")
    }
    // With no target the same holds.
    page(busyFor: nil)
    let untargeted = error { try self.act(.type, nil) { $0.text = "ada\tquiet words"; $0.method = .event } }
    XCTAssertEqual(untargeted?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(untargeted?.extra["typed_chars"] as? Int, 4)
    XCTAssertEqual(keysPosted, "ada")
    // An app that answers at the second look, and names a field that is no password field, gets the rest.
    page(busyFor: 1)
    mac.values["other"] = ""
    _ = try act(.type, ref("field")) { $0.text = "ada\tquiet words"; $0.method = .event }
    XCTAssertEqual(keysPosted, "adaquiet words")
    XCTAssertEqual(mac.values["other"], "quiet words")
    // One that answers at the second look and names a password field gets none of it. The read just before, which
    // asks only whether a password field has the keyboard, was the one that failed, and a failed read says no.
    page(busyFor: 1, then: "pw")
    let secret = error { try self.act(.type, self.ref("field")) { $0.text = "ada\tquiet words"; $0.method = .event } }
    XCTAssertEqual(secret?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(secret?.retryable, false)
    XCTAssertEqual(secret?.extra["typed_chars"] as? Int, 4)
    XCTAssertFalse(secret?.detail.contains("Passphrase") ?? true)
    XCTAssertEqual(keysPosted, "ada")
    XCTAssertNil(mac.values["pw"], "nothing reached the password field")
    // A Tab or a Return at the end of a text has no rest to hold: the text is sent whole, as before.
    page(busyFor: nil)
    _ = try act(.type, ref("field")) { $0.text = "ada\n"; $0.method = .event }
    XCTAssertEqual(keysPosted, "ada")
    XCTAssertEqual(mac.posted.filter { if case .key(let k) = $0 { return k.down && k.keyCode == 36 }; return false }.count, 1, "the Return went")
  }

  /// The same look before a key that makes text and follows other keys of one sequence.
  func testAKeyThatMakesTextDoesNotFollowOtherKeysWhileTheLookAtTheKeyboardFails() throws {
    mac.values = ["field": ""]
    mac.focused = "field"
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down else { return }
      if k.keyCode == 48 { self.mac.focused = "pw"; self.mac.focusUnread = true; return }
      if let field = self.mac.focused, let s = k.unicode { self.mac.values[field, default: ""] += s }
    }
    let e = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("tab,x"); $0.method = .event } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(e?.detail, "Target did not say what has its keyboard focus after 1 key combination, so whether a password field has it is not known and the remaining keys were not sent; read the window before sending the rest")
    XCTAssertEqual(mac.posted.filter { if case .key(let k) = $0 { return k.down }; return false }.count, 1, "the Tab went, and nothing after it")
    XCTAssertNil(mac.values["pw"])
    // An app that answers at the second look and names the password field: the key does not follow there either.
    setUp()
    mac.focused = "field"
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down else { return }
      if k.keyCode == 48 { self.mac.focused = "pw"; self.mac.focusUnread = true; return }
      if let field = self.mac.focused, let s = k.unicode { self.mac.values[field, default: ""] += s }
    }
    mac.onPause = { [unowned self] in if self.mac.focusUnread, self.mac.paused.last == 0.05 { self.mac.focusUnread = false } }
    let secret = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("tab,x"); $0.method = .event } }
    XCTAssertEqual(secret?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(secret?.retryable, false)
    XCTAssertEqual(secret?.extra["combos_sent"] as? Int, 1)
    XCTAssertEqual(mac.posted.filter { if case .key(let k) = $0 { return k.down }; return false }.count, 1)
    XCTAssertNil(mac.values["pw"])
    // A key that makes no text follows whatever the look says, as before.
    setUp()
    mac.focused = "field"
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down, k.keyCode == 48 { self.mac.focusUnread = true } }
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("tab,down"); $0.method = .event }
    XCTAssertEqual(mac.posted.filter { if case .key(let k) = $0 { return k.down }; return false }.count, 2)
  }

  func testTextWithNoTargetStillGoesToAFocusThatIsNotATextControlAndTheReplyNamesIt() throws {
    // Keys act on a row, a page and a canvas too, so those are typed at as before. What the app named is in the
    // reply. Only the one shape that was seen is refused: the others here are near it, and are not it.
    let whole = CGRect(x: 100, y: 100, width: 600, height: 400), part = CGRect(x: 300, y: 100, width: 400, height: 400)
    let cases: [(what: String, node: String, role: String, label: String, frame: CGRect?, inPage: Bool, holds: CGRect?)] = [
      ("a row of a list", "row", "AXRow", "Harbour log", nil, false, nil),
      ("the page itself", "page", "AXWebArea", "Ferry notes", whole, false, nil),
      ("a canvas that fills the page", "canvas", "AXGroup", "Chart", whole, true, nil),
      ("a frame inside a page, which holds a page of its own", "inner", "AXGroup", "Embedded", whole, true, whole),
      ("a group that fills the window with no page in it", "board", "AXGroup", "Board", whole, false, nil),
      ("a pane that holds a page and is not the whole window", "pane", "AXGroup", "Reading pane", part, false, part),
      ("a group that fills the window with a page at its side only", "shell", "AXGroup", "Shell", whole, false, CGRect(x: 100, y: 100, width: 150, height: 400)),
      ("a group that says no size", "bare", "AXGroup", "Unsized", nil, false, whole),
      ("something that fills the window around a page and is not a group", "split", "AXSplitGroup", "Panes", whole, false, whole),
    ]
    for c in cases {
      setUp()
      browser(focus: nil)
      mac.nodes[c.node] = NodeInfo(role: c.role, label: c.label, frame: c.frame)
      if let holds = c.holds { mac.nodes["nested"] = NodeInfo(role: "AXWebArea", label: "Inner page", frame: holds); mac.parents["nested"] = c.node }
      if c.inPage { mac.webArea.insert(c.node); mac.parents[c.node] = "page" }
      mac.focused = c.node
      mac.onPost = nil
      do {
        let r = try act(.type, nil) { $0.text = "ab" }
        XCTAssertEqual(keysPosted, "ab", c.what)
        XCTAssertEqual(r["effect"] as? String, "unknown", c.what)
        XCTAssertEqual((r["acted"] as? JSON)?["role"] as? String, AXTree.shortRole(c.role), c.what)
        XCTAssertEqual((r["acted"] as? JSON)?["label"] as? String, c.label, c.what)
        // Keys that make text go there too.
        mac.posted = []
        _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") }
        XCTAssertEqual(downs(7), 1, c.what)
      } catch { XCTFail("\(c.what): \(error)") }
    }
    // An app that names nothing is typed at as before, and there is nothing to name.
    setUp()
    browser(focus: nil)
    mac.onPost = nil
    let silent = try act(.type, nil) { $0.text = "ab" }
    XCTAssertEqual(keysPosted, "ab")
    XCTAssertNil(silent["acted"])
    // A password field is still the first thing looked for, and is never named.
    mac.posted = []
    mac.focused = "pw"
    let secure = error { try self.act(.type, nil) { $0.text = "ab" } }
    XCTAssertEqual(secure?.extra["reason"] as? String, "secure_field")
    XCTAssertFalse(secure?.detail.contains("Passphrase") ?? true)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// The look at what has the keyboard is what keeps a text with no target out of a password field and off the
  /// frame around a page. A look that failed says neither: the app did not answer, or what it named does not say
  /// what it is. Nothing is typed then, and the refusal names the ways on. An app that answers that nothing has
  /// its keyboard has answered, and is typed at as before.
  func testTextWithNoTargetIsNotSentWhileTheLookAtTheKeyboardFails() throws {
    let shapes: [(what: String, fail: (FakeMac) -> Void)] = [
      ("the app does not answer", { $0.focusUnread = true }),
      ("what it names does not say what it is", { $0.nodes["pw"] = nil }),
    ]
    for shape in shapes {
      for method in [InputMethod.auto, .event, .foreground] {
        setUp()
        try foregroundLease()
        browser(focus: "pw")   // a password field of the page has the keyboard, and the keys would land in it
        mac.onPaste = { _ in "Edit > Paste" }
        shape.fail(mac)
        let what = "\(shape.what), \(method)"
        let e = error { try self.act(.type, nil) { $0.text = "quiet words"; $0.method = method } }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, true, "\(what): the same call looks again")
        XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown", what)
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what)
        XCTAssertEqual(e?.detail, "Target did not say what has its keyboard focus, so whether a password field has it is not known and nothing was typed; it may be busy, so send the call again, or name the field by its ref", what)
        XCTAssertNil(e?.extra["typed_chars"], what)
        XCTAssertTrue(mac.posted.isEmpty, "\(what): no key went")
        XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") || $0.hasPrefix("menu ") }, "\(what): nothing was pasted")
        XCTAssertNil(mac.values["pw"], "\(what): nothing reached the password field")
      }
    }
    // The frame around a page is not found on a look that failed either, so the text that would be lost there, and
    // typed into the page's first field after its Tab, is held as well.
    setUp()
    browser(focus: "frame")
    mac.focusUnread = true
    let lost = error { try self.act(.type, nil) { $0.text = "ada\tquiet words" } }
    XCTAssertEqual(lost?.extra["reason"] as? String, "focus_unknown")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertNil(mac.values["other"])
    // An app that answers that nothing has its keyboard is typed at as before, with nothing to name.
    setUp()
    browser(focus: nil)
    mac.onPost = nil
    let silent = try act(.type, nil) { $0.text = "ab" }
    XCTAssertEqual(keysPosted, "ab")
    XCTAssertNil(silent["acted"])
    // And so is one that names what has it: the reply says where the text went.
    setUp()
    browser(focus: "other")
    let named = try act(.type, nil) { $0.text = "north" }
    XCTAssertEqual((named["acted"] as? JSON)?["label"] as? String, "Search")
    XCTAssertEqual(mac.values["other"], "north")
  }

  func testTheLookForAPageUnderTheWindowsMiddleIsBounded() {
    let middle = CGPoint(x: 400, y: 300), over = CGRect(x: 100, y: 100, width: 600, height: 400)
    // Five levels down is found. Past twelve levels the walk gives up, and the type is sent as it was before.
    func chain(_ depth: Int) {
      mac.nodes["top"] = NodeInfo(role: "AXGroup", label: "Top", frame: over)
      var above = "top"
      for i in 0..<depth {
        mac.nodes["g\(i)"] = NodeInfo(role: "AXGroup", label: "", frame: over)
        mac.parents["g\(i)"] = above
        above = "g\(i)"
      }
      mac.nodes["deep"] = NodeInfo(role: "AXWebArea", label: "Deep page", frame: over)
      mac.parents["deep"] = above
    }
    chain(4)
    XCTAssertTrue(runner.holdsWebArea("top", at: middle))
    XCTAssertFalse(runner.holdsWebArea("deep", at: middle), "a page does not hold itself")
    XCTAssertFalse(runner.holdsWebArea("top", at: CGPoint(x: 50, y: 50)), "nor is a page found where it does not reach")
    setUp()
    chain(14)
    XCTAssertFalse(runner.holdsWebArea("top", at: middle))
    // A row of three hundred tabs beside the page is not read through: only the row itself is looked at.
    setUp()
    chain(4)
    mac.nodes["strip"] = NodeInfo(role: "AXTabGroup", label: "", frame: CGRect(x: 100, y: 100, width: 600, height: 24))
    mac.parents["strip"] = "top"
    for i in 0..<300 {
      mac.nodes["tab\(i)"] = NodeInfo(role: "AXRadioButton", label: "Tab \(i)", frame: CGRect(x: 100 + i, y: 100, width: 1, height: 24))
      mac.parents["tab\(i)"] = "strip"
    }
    XCTAssertTrue(runner.holdsWebArea("top", at: middle))
    // Three hundred elements over the middle are too many to look through, and the look ends without an answer.
    setUp()
    mac.nodes["top"] = NodeInfo(role: "AXGroup", label: "Top", frame: over)
    for i in 0..<300 {
      mac.nodes["layer\(i)"] = NodeInfo(role: "AXGroup", label: "", frame: over)
      mac.parents["layer\(i)"] = "top"
    }
    mac.nodes["zz"] = NodeInfo(role: "AXWebArea", label: "Last", frame: over)
    mac.parents["zz"] = "top"
    XCTAssertFalse(runner.holdsWebArea("top", at: middle))
  }
}
