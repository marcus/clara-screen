import CoreGraphics
import XCTest
@testable import ScreenCore

/// set_value: the ways a value goes into a field, and the read of the field that was aimed at, which decides the
/// answer. All strings are synthetic.
final class ValueWriteTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Name", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Notes", value: "", frame: CGRect(x: 150, y: 260, width: 300, height: 120))
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", actions: ["AXPress"], frame: CGRect(x: 150, y: 160, width: 200, height: 24))
    mac.nodes["seats"] = NodeInfo(role: "AXIncrementor", label: "Seats", value: "", actions: ["AXIncrement", "AXDecrement"], frame: CGRect(x: 380, y: 200, width: 80, height: 24))
    mac.nodes["volume"] = NodeInfo(role: "AXSlider", label: "Volume", value: "", actions: ["AXIncrement", "AXDecrement"], frame: CGRect(x: 380, y: 240, width: 160, height: 20))
    mac.nodes["aisle"] = NodeInfo(role: "AXCheckBox", label: "Aisle", value: "", actions: ["AXPress"], frame: CGRect(x: 380, y: 280, width: 20, height: 20))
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
  private func set(_ e: String, _ text: String, _ method: InputMethod = .auto, confirm: Bool = false) throws -> JSON {
    try act(.setValue, ref(e)) { $0.text = text; $0.method = method; $0.confirm = confirm }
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
  private func selectAllInTheMenu() { mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")] }

  /// An app that takes key events in whatever element `keyboard` names. A character is added to what that element
  /// holds, or replaces all of it right after a Select All (the menu item, or the key itself); Delete empties a
  /// selection. A Select All selects wherever the keyboard is. A selection written to one field (selectWholeText)
  /// is in that field alone: keys that land there replace what it holds, and keys that land anywhere else are
  /// added to what is there.
  private func keysLand(in keyboard: @escaping () -> String?) {
    var seen = 0, selected = false
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let field = keyboard() else { return }
      if self.mac.menuPresses > seen {
        // A press that found no Select All in the menu selected nothing.
        if self.mac.menu.contains(where: { $0.1.hasSuffix("Select All") }) { selected = true }
        seen = self.mac.menuPresses
      }
      if k.flags.contains(.maskCommand) { if k.keyCode == 0 { selected = true }; return }
      let whole = selected || self.mac.wholeSelected.contains(field)
      if k.keyCode == 51 { if whole { self.mac.values[field] = "" }; selected = false; return }
      guard let s = k.unicode else { return }
      self.mac.values[field] = (whole ? "" : self.mac.values[field, default: ""]) + s
      selected = false
    }
  }
  private var keysPosted: String {
    mac.posted.compactMap { e -> String? in if case .key(let k) = e, k.down { return k.unicode }; return nil }.joined()
  }
  private var writes: [String] {
    mac.log.filter { $0.hasPrefix("set ") || $0.hasPrefix("set-other ") || $0.hasPrefix("replace-selection ") || $0.hasPrefix("paste ") || $0.hasSuffix(" AXPress") || $0.hasPrefix("menu ") }
  }

  /// A page in a WebKit window: its fields are in web content, a press moves the page's focus to a field, and a
  /// value written to any field lands in the one that has that focus.
  private func page(focus: String?, pressMoves: Bool = true) {
    mac.webArea = ["field", "other", "pw", "seats", "area"]
    mac.elementWindows = ["field": 7, "other": 7, "pw": 7, "seats": 7, "area": 7]
    mac.focused = focus
    if let focus { mac.states[focus] = AXState(focused: true) }
    if pressMoves {
      mac.onPress = { [unowned self] e in
        if let was = self.mac.focused { self.mac.states[was] = AXState() }
        self.mac.focused = e
        self.mac.states[e] = AXState(focused: true)
      }
    }
    mac.writesLandIn = { [unowned self] _ in self.mac.focused }
  }

  // MARK: 1. what the field says afterwards (pure)

  func testAValueIsTheSameAsTextAsAStateOrAsANumberByRole() {
    XCTAssertTrue(ValueMatch.same("one\r\ntwo", "one\ntwo", role: "AXTextArea"), "line ends are a field's own")
    XCTAssertFalse(ValueMatch.same("Pier 9", "pier 9", role: "AXTextField"))
    XCTAssertFalse(ValueMatch.same("5", "5.0", role: "AXTextField"), "text is compared as text")
    XCTAssertTrue(ValueMatch.same("5", "5.0", role: "AXIncrementor"))
    XCTAssertTrue(ValueMatch.same(" 0.50", "0.5", role: "AXSlider"))
    XCTAssertFalse(ValueMatch.same("", "0", role: "AXSlider"), "an empty control is not at zero")
    XCTAssertFalse(ValueMatch.same("5", "6", role: "AXIncrementor"))
    XCTAssertTrue(ValueMatch.same("true", "1", role: "AXCheckBox"))
    XCTAssertTrue(ValueMatch.same("off", "0", role: "AXButton", subrole: "AXSwitch"))
    XCTAssertFalse(ValueMatch.same("on", "0", role: "AXCheckBox"))
    XCTAssertFalse(ValueMatch.same("maybe", "1", role: "AXCheckBox"), "a text that is no state matches none")
    XCTAssertFalse(ValueMatch.same("true", "1", role: "AXTextField"))
  }

  func testOnlyTextNumbersAndStatesAreReadBackAndNeverAPasswordField() {
    for role in ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSlider", "AXIncrementor", "AXCheckBox", "AXRadioButton"] {
      XCTAssertTrue(ValueMatch.compares(role: role, secure: false), role)
      XCTAssertFalse(ValueMatch.compares(role: role, secure: true), role)
    }
    XCTAssertTrue(ValueMatch.compares(role: "AXButton", subrole: "AXSwitch", secure: false))
    XCTAssertFalse(ValueMatch.compares(role: "AXButton", secure: false))
    XCTAssertFalse(ValueMatch.compares(role: "AXPopUpButton", secure: false))
    XCTAssertFalse(ValueMatch.compares(role: "AXSecureTextField", secure: true))
  }

  func testTheVerdictIsReadFromTheFieldBeforeAndAfter() {
    func verdict(_ before: String?, _ after: String?, _ wanted: String, _ role: String = "AXTextField") -> ValueVerdict {
      ValueVerdict.judge(before: before, after: after, wanted: wanted, role: role)
    }
    XCTAssertEqual(verdict("old", "new", "new"), .holds)
    XCTAssertEqual(verdict("new", "new", "new"), .holds, "it held the value already")
    XCTAssertEqual(verdict("old", "old", "new"), .ignored)
    XCTAssertEqual(verdict("", "", "new"), .ignored)
    XCTAssertEqual(verdict("old", "oldnew", "new"), .other, "added to, not replaced")
    XCTAssertEqual(verdict("3", "", "15", "AXIncrementor"), .other, "emptied")
    XCTAssertEqual(verdict("old", nil, "new"), .unreadable)
    XCTAssertEqual(verdict(nil, nil, "new"), .unreadable)
    XCTAssertEqual(verdict(nil, "new", "new"), .holds)
    XCTAssertEqual(verdict(nil, "old", "new"), .other, "nothing shows that it was left alone")
    // A slider that shows its number another way was still left where it was.
    XCTAssertEqual(verdict("0.5", "0.50", "0.8", "AXSlider"), .ignored)
    XCTAssertEqual(verdict("0.5", "0.8", "0.80", "AXSlider"), .holds)
    XCTAssertEqual(verdict("0", "1", "true", "AXCheckBox"), .holds)
    XCTAssertEqual(verdict("0", "0", "true", "AXCheckBox"), .ignored)
    // An editor that makes a paragraph of each line reads every line break twice.
    XCTAssertEqual(verdict("", "one\n\ntwo\n\n\n\nfour", "one\ntwo\n\nfour", "AXTextArea"), .holds)
    XCTAssertEqual(verdict("", "one\n\ntwo\nfour", "one\ntwo\nfour", "AXTextArea"), .other, "one of two")
    XCTAssertEqual(verdict("one\n\ntwo", "one\n\ntwo", "one\ntwo", "AXTextArea"), .ignored, "it read so before the write")
    XCTAssertEqual(verdict(nil, "one\n\ntwo", "one\ntwo", "AXTextArea"), .other, "it may have read so before the write")
  }

  func testAValueWentElsewhereOnlyWhenTheFocusedFieldGotItAndDidNotHaveIt() {
    func landing(_ verdict: ValueVerdict, _ before: String?, _ after: String?) -> WriteLanding {
      WriteLanding.judge(verdict: verdict, wanted: "Window seat", rivalBefore: before, rivalAfter: after, rivalRole: "AXTextField")
    }
    XCTAssertEqual(landing(.ignored, "Ada", "Window seat"), .elsewhere)
    XCTAssertEqual(landing(.other, "", "Window seat"), .elsewhere)
    XCTAssertEqual(landing(.ignored, "Window seat", "Window seat"), .unknown, "it held the same text before: nothing shows a move")
    XCTAssertEqual(landing(.ignored, "Ada", "Ada"), .unknown, "the write went nowhere")
    XCTAssertEqual(landing(.ignored, "Ada", "AdaWindow seat"), .unknown)
    XCTAssertEqual(landing(.ignored, nil, "Window seat"), .unknown, "one that could not be read before proves nothing")
    XCTAssertEqual(landing(.ignored, "Ada", nil), .unknown)
    XCTAssertEqual(landing(.holds, "Ada", "Window seat"), .unknown, "the field that was aimed at holds it")
    XCTAssertEqual(landing(.unreadable, "Ada", "Window seat"), .unknown)
  }

  // MARK: 2. which way a value goes (pure)

  func testTheWaysAValueGoesByMethodAndRole() {
    func ways(_ method: InputMethod, _ role: String, secure: Bool = false, web: Bool = false) -> [ValueWay] {
      ValueLadder.ways(method: method, role: role, secure: secure, inWeb: web)
    }
    // A text field: the write alone under ax, its repairs under auto and foreground, the keyboard alone under event.
    XCTAssertEqual(ways(.ax, "AXTextField"), [.value])
    XCTAssertEqual(ways(.auto, "AXTextField"), [.value, .selection, .keys])
    XCTAssertEqual(ways(.foreground, "AXTextField"), [.value, .selection, .keys])
    XCTAssertEqual(ways(.event, "AXTextField"), [.keys])
    XCTAssertEqual(ways(.auto, "AXComboBox"), [.value, .selection, .keys])
    XCTAssertEqual(ways(.event, "AXSearchField", web: true), [.keys])
    // A text view outside web content is replaced through its selection first, whatever the method but event.
    XCTAssertEqual(ways(.ax, "AXTextArea"), [.selection, .value])
    XCTAssertEqual(ways(.auto, "AXTextArea"), [.selection, .value, .keys])
    XCTAssertEqual(ways(.event, "AXTextArea"), [.keys])
    XCTAssertEqual(ways(.ax, "AXTextArea", web: true), [.value])
    XCTAssertEqual(ways(.auto, "AXTextArea", web: true), [.value, .selection, .keys])
    // A number control: both kinds of value; only a stepper's field also takes keys.
    XCTAssertEqual(ways(.ax, "AXIncrementor"), [.value, .otherKind])
    XCTAssertEqual(ways(.auto, "AXIncrementor"), [.value, .otherKind, .keys])
    XCTAssertEqual(ways(.event, "AXIncrementor"), [.keys])
    XCTAssertEqual(ways(.auto, "AXSlider"), [.value, .otherKind])
    XCTAssertEqual(ways(.event, "AXSlider"), [.value, .otherKind], "nothing to type into: event is the write, as before")
    // Anything else keeps the one write.
    XCTAssertEqual(ways(.auto, "AXCheckBox"), [.value])
    XCTAssertEqual(ways(.event, "AXPopUpButton"), [.value])
    // A password field keeps the one write it has always had, whatever the method.
    for method in [InputMethod.auto, .ax, .event, .foreground] {
      XCTAssertEqual(ways(method, "AXTextField", secure: true), [.value], "\(method)")
      XCTAssertEqual(ways(method, "AXSecureTextField", secure: true, web: true), [.value], "\(method)")
    }
    XCTAssertFalse(ValueLadder.takesKeys(role: "AXTextField", secure: true))
    XCTAssertTrue(ValueLadder.takesKeys(role: "AXIncrementor", secure: false))
    XCTAssertFalse(ValueLadder.takesKeys(role: "AXSlider", secure: false))
  }

  func testOnlyAPlainWebFieldThatDoesNotSayItHasTheFocusIsPressedFirst() {
    func presses(_ role: String, secure: Bool = false, web: Bool = true, focused: Bool? = nil, actions: [String] = ["AXPress"]) -> Bool {
      ValueLadder.pressesFirst(role: role, secure: secure, inWeb: web, focused: focused, actions: actions)
    }
    XCTAssertTrue(presses("AXTextField"))
    XCTAssertTrue(presses("AXTextArea", focused: false))
    XCTAssertTrue(presses("AXSearchField"))
    XCTAssertFalse(presses("AXTextField", focused: true), "it has the page's focus already")
    XCTAssertFalse(presses("AXTextField", web: false), "outside a page a write goes to its own element")
    XCTAssertFalse(presses("AXTextField", actions: []), "no press on offer")
    XCTAssertFalse(presses("AXTextField", secure: true), "a password field is not touched")
    XCTAssertFalse(presses("AXComboBox"), "a press can open its list")
    XCTAssertFalse(presses("AXIncrementor"))
    XCTAssertFalse(presses("AXPopUpButton"))
  }

  func testTheHintNamesWhatCanStillBeTried() {
    XCTAssertEqual(ValueLadder.hint(role: "AXCheckBox", actions: ["AXPress"], method: .auto), "use action check or uncheck")
    XCTAssertEqual(ValueLadder.hint(role: "AXButton", subrole: "AXSwitch", actions: [], method: .ax), "use action check or uncheck")
    XCTAssertTrue(ValueLadder.hint(role: "AXTextField", actions: [], method: .ax).contains("method auto or event"))
    XCTAssertTrue(ValueLadder.hint(role: "AXTextField", actions: [], method: .auto).contains("act type"))
    XCTAssertTrue(ValueLadder.hint(role: "AXSlider", actions: ["AXIncrement", "AXDecrement"], method: .auto).contains("increment and decrement"))
    XCTAssertTrue(ValueLadder.hint(role: "AXIncrementor", actions: ["AXIncrement", "AXDecrement"], method: .auto).contains("increment and decrement"))
    XCTAssertTrue(ValueLadder.hint(role: "AXIncrementor", actions: [], method: .auto).contains("act type"))
    XCTAssertEqual(ValueLadder.hint(role: "AXSlider", actions: [], method: .auto), "read the element before trying another way")
  }

  func testANumberControlThatHoldsTextGetsItsNumberAsTextAndTheOtherKindOnRequest() {
    // What it holds decides the first kind: a web number input holds text.
    XCTAssertEqual(ValueCoercion.coerce("15", role: "AXIncrementor", current: .string), .string("15"))
    XCTAssertEqual(ValueCoercion.coerce(" 15 ", role: "AXIncrementor", current: .string), .string("15"))
    XCTAssertEqual(ValueCoercion.coerce("15", role: "AXIncrementor", current: .number), .double(15))
    XCTAssertEqual(ValueCoercion.coerce("15", role: "AXIncrementor", current: .none), .double(15))
    XCTAssertEqual(ValueCoercion.coerce("0.5", role: "AXSlider", current: .string), .string("0.5"))
    // The other kind is the one that was not picked.
    XCTAssertEqual(ValueCoercion.coerce("15", role: "AXIncrementor", current: .string, otherKind: true), .double(15))
    XCTAssertEqual(ValueCoercion.coerce("15", role: "AXIncrementor", current: .number, otherKind: true), .string("15"))
    XCTAssertEqual(ValueCoercion.coerce("15", role: "AXIncrementor", current: .none, otherKind: true), .string("15"))
    // Still a number either way, and a text field or a checkbox has one kind only.
    XCTAssertNil(ValueCoercion.coerce("many", role: "AXIncrementor", current: .string))
    XCTAssertNil(ValueCoercion.coerce("many", role: "AXIncrementor", current: .number, otherKind: true))
    XCTAssertNil(ValueCoercion.coerce("15", role: "AXTextField", current: .string, otherKind: true))
    XCTAssertNil(ValueCoercion.coerce("true", role: "AXCheckBox", current: .number, otherKind: true))
  }

  // MARK: 3. a field in a web page

  func testAWebFieldIsPressedBeforeItsValueIsWrittenSoTheValueLandsInIt() throws {
    page(focus: "other")
    mac.values = ["field": "", "other": "Ada"]
    let r = try set("field", "Window seat", .ax)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["focus_press"] as? Bool, true)
    XCTAssertEqual(mac.values["field"], "Window seat")
    XCTAssertEqual(mac.values["other"], "Ada", "the field that had the page's focus keeps what it held")
    XCTAssertEqual(writes, ["perform field AXPress", "set field Window seat"])
    XCTAssertTrue(mac.posted.isEmpty)
    // One that says it has the page's focus is written to directly.
    mac.log = []
    let again = try set("field", "Aisle seat", .ax)
    XCTAssertNil(again["focus_press"])
    XCTAssertEqual(writes, ["set field Aisle seat"])
    XCTAssertEqual(mac.values["field"], "Aisle seat")
  }

  func testAValueIsNotWrittenWhileTheAppNamesAnotherFieldOfThePage() {
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\"", name = "\(AXTree.shortRole("AXTextField")) \"Name\""
    for method in [InputMethod.ax, .auto, .foreground] {
      setUp()
      try? foregroundLease()
      page(focus: "other", pressMoves: false)   // the press is acknowledged and the page's focus stays where it was
      mac.values = ["field": "", "other": "Ada"]
      mac.selectionResult = .ok
      selectAllInTheMenu()
      var looks = 0
      mac.onPress = { [unowned self] _ in self.mac.onPause = { looks += 1 } }
      let e = error { try self.set("field", "Window seat", method) }
      XCTAssertEqual(e?.code, .failed, "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere", "\(method)")
      XCTAssertEqual(e?.extra["focus_press"] as? Bool, true, "the refusal says the field was pressed")
      XCTAssertNil(e?.extra["landed_in"], "nothing landed anywhere")
      XCTAssertEqual(e?.detail, "Target has its keyboard focus on \(name), where a value written to \(field) in a web page would go; nothing was written. Click \(field) first, then send the value again", "\(method)")
      // The field with the page's focus keeps what it held, and nothing is sent: no write, no selection, no paste, no key.
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], "\(method)")
      XCTAssertEqual(writes, ["perform field AXPress"], "\(method)")
      XCTAssertTrue(mac.posted.isEmpty, "\(method)")
      XCTAssertTrue((2...10).contains(looks), "\(method): the app is given a moment to name the field after the press, and no more: \(looks) pauses")
    }
  }

  func testAPressThatShowsAMomentLaterIsWaitedForAndTheValueIsWritten() throws {
    // The press is taken at once and shows three looks later: in what the app names and what the field says of
    // itself, or in what the field says alone. The page's focus is where the engine puts a written value, and the
    // field is the one that says where that is.
    for appNamesIt in [true, false] {
      setUp()
      page(focus: "other", pressMoves: false)
      mac.values = ["field": "", "other": "Ada"]
      if !appNamesIt { mac.writesLandIn = { _ in "field" } }
      var looks = 0
      mac.onPress = { [unowned self] e in
        self.mac.onPause = { [unowned self] in
          looks += 1
          guard looks == 3 else { return }
          self.mac.states[e] = AXState(focused: true)
          if appNamesIt { self.mac.states["other"] = AXState(); self.mac.focused = e }
        }
      }
      let r = try set("field", "Window seat", .ax)
      let what = appNamesIt ? "the app names the field" : "the field alone says it"
      XCTAssertEqual(r["effect"] as? String, "changed", what)
      XCTAssertEqual(r["focus_press"] as? Bool, true, what)
      XCTAssertEqual(mac.values, ["field": "Window seat", "other": "Ada"], what)
      XCTAssertEqual(writes, ["perform field AXPress", "set field Window seat"], what)
      XCTAssertEqual(mac.focused, appNamesIt ? "field" : "other", what)
    }
  }

  /// In WebKit, AXPress fires a click on contenteditable editors (AXTextArea) without focusing them, whereas
  /// writing AXSelectedTextRange (caretToEnd) focuses the editor in the background so AXValue succeeds on the
  /// first write without bringing the browser forward.
  func testSetValueFocusesWebKitContentEditableViaCaretWhenPressDoesNotFocus() throws {
    page(focus: nil, pressMoves: false)
    mac.stealFocusOnFocus = true
    mac.values["area"] = "\n"
    mac.states["area"] = AXState(value: "\n", focused: false)
    // Only writes into the focused web element stick (WebKit's page-focus rule).
    mac.writesLandIn = { [unowned self] e in self.mac.states[e]?.focused == true ? e : nil }
    mac.onCaretToEnd = { [unowned self] e in
      self.mac.states[e] = AXState(value: self.mac.values[e], focused: true)
      return true
    }

    let r = try set("area", "Prompt text")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(mac.values["area"], "Prompt text")
    XCTAssertTrue(mac.log.contains("caret-to-end area"))
    XCTAssertFalse(mac.log.contains("focus area"), "AXFocused must not be written")
    XCTAssertEqual(mac.front, 100, "browser must stay in background")

    // Works even when AXPress is not offered on the contenteditable editor.
    setUp()
    page(focus: nil, pressMoves: false)
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Body", value: "\n", actions: [], frame: CGRect(x: 150, y: 260, width: 200, height: 80))
    mac.values["area"] = "\n"
    mac.states["area"] = AXState(value: "\n", focused: false)
    mac.writesLandIn = { [unowned self] e in self.mac.states[e]?.focused == true ? e : nil }
    mac.onCaretToEnd = { [unowned self] e in
      self.mac.states[e] = AXState(value: self.mac.values[e], focused: true)
      return true
    }
    let noPress = try set("area", "Direct caret focus")
    XCTAssertEqual(noPress["effect"] as? String, "changed")
    XCTAssertEqual(noPress["method_used"] as? String, "ax")
    XCTAssertNil(noPress["focus_press"])
    XCTAssertEqual(mac.values["area"], "Direct caret focus")
    XCTAssertEqual(mac.front, 100)

    // Field turns into a password field when caretToEnd focuses it -> secure_field, nothing written.
    setUp()
    page(focus: nil, pressMoves: false)
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Body", value: "\n", actions: [], frame: CGRect(x: 150, y: 260, width: 200, height: 80))
    mac.states["area"] = AXState(value: "\n", focused: false)
    mac.onCaretToEnd = { [unowned self] e in
      self.mac.nodes[e] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 260, width: 200, height: 80))
      self.mac.states[e] = AXState(focused: true)
      return true
    }
    let pw = error { try self.set("area", "secret") }
    XCTAssertEqual(pw?.code, .failed)
    XCTAssertEqual(pw?.extra["reason"] as? String, "secure_field")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set area ") })

    // Field becomes unreadable after caretToEnd without AXPress -> focus_unknown with accurate wording.
    setUp()
    page(focus: nil, pressMoves: false)
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Body", value: "\n", actions: [], frame: CGRect(x: 150, y: 260, width: 200, height: 80))
    mac.states["area"] = AXState(value: "\n", focused: false)
    mac.onCaretToEnd = { [unowned self] e in
      self.mac.states[e] = nil
      self.mac.nodes[e] = nil
      return true
    }
    let unread = error { try self.set("area", "Draft") }
    XCTAssertEqual(unread?.code, .failed)
    XCTAssertEqual(unread?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(unread?.retryable, false)
    XCTAssertTrue(unread?.detail.contains("given the page's focus") == true, unread?.detail ?? "")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set area ") })
  }

  func testWithoutAPressThatWasTakenTheValueIsNotWrittenBesideAnotherFieldEither() {
    // A combo box is not pressed, since its press can open its list. A field can offer no press, and a press can
    // be refused or not answered. The field does not say that it has the page's focus, and the app names another
    // field of the page: that decides each time, before anything is written.
    let cases: [(what: String, change: (FakeMac) -> Void, pressed: Bool)] = [
      ("a combo box", { $0.nodes["field"]!.role = "AXComboBox" }, false),
      ("a field that offers no press", { $0.nodes["field"]!.actions = [] }, false),
      ("a press that is refused", { $0.performResults["AXPress"] = .unsupported("AXError -25206") }, true),
      ("a press that answers with an error", { $0.performResults["AXPress"] = .failed("AXError -25204") }, true),
      ("a press that does not return in time", { $0.performResults["AXPress"] = .stillRunning }, true),
    ]
    for c in cases {
      setUp()
      page(focus: "other", pressMoves: false)
      mac.values = ["field": "", "other": "Ada"]
      c.change(mac)
      let e = error { try self.set("field", "Window seat", .ax) }
      XCTAssertEqual(e?.code, .failed, c.what)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere", c.what)
      XCTAssertEqual(e?.retryable, false, c.what)
      XCTAssertNil(e?.extra["focus_press"], "\(c.what): no press is named that was not taken")
      XCTAssertTrue(e?.detail.hasSuffix("nothing was written. Click \(Runner<FakeMac>.called(mac.nodes["field"]!)) first, then send the value again") == true, "\(c.what): \(e?.detail ?? "")")
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], c.what)
      XCTAssertEqual(writes, c.pressed ? ["perform field AXPress"] : [], c.what)
    }
    // Under auto the keyboard does not take over either: the refusal comes before any way is tried.
    setUp()
    page(focus: "other", pressMoves: false)
    mac.nodes["field"]!.role = "AXComboBox"
    mac.values = ["field": "", "other": "Ada"]
    selectAllInTheMenu()
    keysLand { "other" }
    XCTAssertEqual(error { try self.set("field", "Window seat", .auto) }?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertEqual(mac.values, ["field": "", "other": "Ada"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(writes, [])
  }

  func testAChromiumFieldIsWrittenToWhateverThePagesFocus() throws {
    // Chromium writes a value to the element it was written to. Its elements list an attribute of their own, and
    // a field that lists it is written to as before.
    page(focus: "other", pressMoves: false)
    mac.writesLandIn = nil
    mac.listed["field"] = ["ChromeAXNodeId"]
    mac.values = ["field": "", "other": "Ada"]
    let r = try set("field", "Window seat", .ax)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["focus_press"] as? Bool, true)
    XCTAssertEqual(mac.values, ["field": "Window seat", "other": "Ada"])
    XCTAssertEqual(writes, ["perform field AXPress", "set field Window seat"])
  }

  func testAFieldOutsideThePageWithTheKeyboardDoesNotStopTheWrite() throws {
    // A browser's address field has the keyboard. It is not in the page, so the page's own focus is not known from
    // it: the value is written as before, and the field is read afterwards.
    page(focus: "other", pressMoves: false)
    mac.webArea.remove("other")
    mac.writesLandIn = { _ in "field" }
    mac.values = ["field": "", "other": "ferry.example"]
    let r = try set("field", "Window seat", .ax)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values, ["field": "Window seat", "other": "ferry.example"])
  }

  func testAValueThatLandsInAnotherFieldAllTheSameIsNeverOkAndTheRefusalSaysWhere() {
    // Nothing said beforehand that the write would go there: the field is one that takes its own writes, or it says
    // that it has the page's focus. The read of the other field after the write still shows it.
    let shapes: [(what: String, make: (FakeMac) -> Void, pressed: Bool)] = [
      ("a field that takes its own writes", { $0.listed["field"] = ["ChromeAXNodeId"] }, true),
      ("a field that says it has the page's focus", { $0.states["field"] = AXState(focused: true) }, false),
    ]
    for shape in shapes {
      for method in [InputMethod.ax, .auto, .foreground] {
        setUp()
        try? foregroundLease()
        page(focus: "other", pressMoves: false)   // the app goes on naming the other field, and the value goes there
        shape.make(mac)
        mac.values = ["field": "", "other": "Ada"]
        mac.selectionResult = .ok
        selectAllInTheMenu()
        let what = "\(shape.what), \(method)"
        let e = error { try self.set("field", "Window seat", method) }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, false, what)
        XCTAssertEqual(e?.extra["reason"] as? String, "wrong_field", what)
        XCTAssertEqual(e?.extra["focus_press"] as? Bool, shape.pressed ? true : nil, "\(what): the refusal says whether the field was pressed")
        let landed = e?.extra["landed_in"] as? JSON
        XCTAssertEqual(landed?["label"] as? String, "Name", what)
        XCTAssertEqual(landed?["role"] as? String, AXTree.shortRole("AXTextField"), what)
        XCTAssertTrue(e?.detail.contains("\"Name\"") == true && e?.detail.contains("\"Cabin note\"") == true, e?.detail ?? "")
        XCTAssertFalse(e?.detail.contains("Window seat") ?? true, "the text is not in the refusal")
        XCTAssertFalse(e?.detail.contains("Ada") ?? true, "nor what the other field held")
        XCTAssertEqual(mac.values["field"], "", what)
        // Nothing is sent after it: no second write, no selection, no paste, no key.
        XCTAssertEqual(writes, (shape.pressed ? ["perform field AXPress"] : []) + ["set field Window seat"], what)
        XCTAssertTrue(mac.posted.isEmpty, what)
      }
    }
  }

  /// The look before a write knows what the app named then. A page can move its focus while the value is on its
  /// way, and an app can name a field a moment late. So after a write that the field does not show, the app is
  /// asked once more, and a text field of the page that it names now and that holds the value ends the act: no
  /// second write, no selection, no paste and no key follow, and the reply is not ok.
  func testAFieldTheAppNamesOnlyAfterAWriteThatDidNotShowIsReadForTheValue() {
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\""
    let shapes: [(what: String, before: (ValueWriteTests) -> Void, takes: String, called: String)] = [
      // The press gave the field the page's focus, and the app named the field. By the time the value arrived the
      // page had moved its focus on to the notes.
      ("the page moved its focus on after the look", { $0.page(focus: "other") }, "area", "\(AXTree.shortRole("AXTextArea")) \"Notes\""),
      // The app named nothing, and the press moved nothing that could be seen. The app names the field that had
      // the page's focus only afterwards.
      ("the app named nothing before the write", { $0.page(focus: nil, pressMoves: false) }, "other", "\(AXTree.shortRole("AXTextField")) \"Name\""),
      // The keyboard was in a field outside the page, which is read before and after the write and did not take
      // the value. The field the app names afterwards is another one.
      ("the app named a field outside the page before the write", { $0.page(focus: "other", pressMoves: false); $0.mac.webArea.remove("other") },
       "area", "\(AXTree.shortRole("AXTextArea")) \"Notes\""),
    ]
    for shape in shapes {
      for method in [InputMethod.ax, .auto, .foreground] {
        setUp()
        try? foregroundLease()
        shape.before(self)
        mac.values = ["field": "", "other": "Ada", "area": "Log"]
        // The value goes to the field that has the page's focus as it arrives, and the app names that field after it.
        mac.writesLandIn = { [unowned self] _ in
          self.mac.states["field"] = AXState()
          self.mac.states[shape.takes] = AXState(focused: true)
          self.mac.focused = shape.takes
          return shape.takes
        }
        mac.selectionResult = .ok
        selectAllInTheMenu()
        mac.onPaste = { _ in "Edit > Paste" }
        let what = "\(shape.what), \(method)"
        let e = error { try self.set("field", "Window seat", method) }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, false, what)
        XCTAssertEqual(e?.extra["reason"] as? String, "wrong_field", what)
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
        XCTAssertEqual(e?.extra["focus_press"] as? Bool, true, "\(what): the refusal says the field was pressed")
        let landed = e?.extra["landed_in"] as? JSON
        XCTAssertEqual(landed?["label"] as? String, mac.nodes[shape.takes]!.label, what)
        XCTAssertEqual(landed?["role"] as? String, AXTree.shortRole(mac.nodes[shape.takes]!.role), what)
        XCTAssertEqual(e?.detail, "\(field) reads as it did before the value was written, and Target now has its keyboard focus on \(shape.called), which holds the value: "
                         + "it went there, unless \(shape.called) held the same text before. Nothing more was sent. "
                         + "Read the page and put \(shape.called) right, then click \(field) and send the value again", what)
        XCTAssertFalse(e?.detail.contains("Window seat") ?? true, "\(what): the text is not in the refusal")
        XCTAssertFalse(e?.detail.contains("Log") ?? true, "\(what): nor what a field held")
        XCTAssertFalse(e?.detail.contains("Ada") ?? true, what)
        XCTAssertEqual(mac.values["field"], "", what)
        XCTAssertEqual(mac.values[shape.takes], "Window seat", "\(what): the fake's own account of where the value went")
        // Nothing is sent after it.
        XCTAssertEqual(writes, ["perform field AXPress", "set field Window seat"], what)
        XCTAssertTrue(mac.posted.isEmpty, what)
      }
    }
  }

  /// That look refuses only on what it sees: a text field of the same page, in this window, that the look before
  /// the write did not name, and that holds the value now. Anything less shows nothing, and the act ends as it
  /// did before: here under method ax, where the write is the one way, as a write the field ignored.
  func testWhatTheAppNamesAfterAWriteThatDidNotShowRefusesNothingByItself() {
    let rows: [(what: String, text: String, answered: Bool, make: (ValueWriteTests) -> Void)] = [
      ("the field it names holds other text", "Window seat", true, { $0.page(focus: nil, pressMoves: false) }),
      // A field that is empty may have been empty all along.
      ("an empty value", "", true, { $0.page(focus: nil, pressMoves: false); $0.mac.values["field"] = "old"; $0.mac.values["area"] = "" }),
      // Chromium writes a value to the element it was written to, so another field that holds it held it before.
      ("a field of a Chromium page", "Window seat", true,
       { $0.page(focus: nil, pressMoves: false); $0.mac.listed["field"] = ["ChromeAXNodeId"]; $0.mac.values["area"] = "Window seat" }),
      // The field the look before the write named was read then: it held the value all along.
      ("the field that was named before the write and held the value then", "Window seat", true,
       { $0.page(focus: "area", pressMoves: false); $0.mac.states["field"] = AXState(focused: true); $0.mac.values["area"] = "Window seat" }),
      ("a text field outside the page", "Window seat", true,
       { $0.page(focus: nil, pressMoves: false); $0.mac.webArea.remove("area"); $0.mac.values["area"] = "Window seat" }),
      ("a field of another window of the app", "Window seat", true,
       { $0.page(focus: nil, pressMoves: false); $0.mac.elementWindows["area"] = 8; $0.mac.values["area"] = "Window seat" }),
      // What the app names is no text field: a stepper that shows the same number.
      ("an element that is no text field", "7", true,
       { $0.page(focus: nil, pressMoves: false); $0.mac.nodes["area"]!.role = "AXIncrementor"; $0.mac.values["area"] = "7" }),
      // The look after the write is not answered: nothing was seen.
      ("a look that is not answered", "Window seat", false, { $0.page(focus: nil, pressMoves: false); $0.mac.values["area"] = "Window seat" }),
    ]
    for row in rows {
      setUp()
      mac.values = ["field": "", "other": "Ada", "area": "Log"]
      row.make(self)
      // The write lands nowhere, and the app names the notes after it, or does not answer.
      mac.writesLandIn = { [unowned self] _ in
        self.mac.focused = "area"
        self.mac.focusUnread = !row.answered
        return nil
      }
      let before = mac.values
      let e = error { try self.set("field", row.text, .ax) }
      XCTAssertEqual(e?.extra["reason"] as? String, "write_ignored", row.what)
      XCTAssertNil(e?.extra["landed_in"], row.what)
      XCTAssertEqual(mac.values, before, row.what)
    }
    // A control that is no text field is not one whose write a page sends to the field with its focus. A stepper
    // that ignores the first kind of value gets the other kind, whatever a text field beside it holds.
    setUp()
    page(focus: nil, pressMoves: false)
    mac.values = ["seats": "3", "area": "7"]
    mac.writesLandIn = { [unowned self] _ in self.mac.focused = "area"; return nil }
    XCTAssertEqual((try? set("seats", "7", .ax))?["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["seats"], "7")
    // A field that changed and holds other text was reached by the write: a page that rewrites what it is given.
    // What else holds the value then is not looked for.
    setUp()
    page(focus: nil, pressMoves: false)
    mac.values = ["field": "", "other": "Ada", "area": "Log"]
    mac.writesLandIn = { [unowned self] _ in
      self.mac.values["field"] = "WINDOW"
      self.mac.focused = "area"
      return "area"
    }
    let rewritten = error { try self.set("field", "Window seat", .ax) }
    XCTAssertEqual(rewritten?.extra["reason"] as? String, "value_mismatch")
    XCTAssertNil(rewritten?.extra["landed_in"])
    // A write that shows late: by the time the app is asked, the field it names is the one that was aimed at, and
    // that field holds the value. Nothing went anywhere else, and the keyboard way finds the value there.
    setUp()
    page(focus: "other")
    mac.values = ["field": "", "other": "Ada", "area": "Log"]
    mac.writesLandIn = { _ in nil }
    mac.onFocusLook = { [unowned self] in
      if self.mac.log.contains("set field Window seat") { self.mac.values["field"] = "Window seat" }
    }
    selectAllInTheMenu()
    let late = try? set("field", "Window seat")
    XCTAssertEqual(late?["effect"] as? String, "changed", "a field that holds the value after all is not a landing elsewhere")
    XCTAssertEqual(mac.values, ["field": "Window seat", "other": "Ada", "area": "Log"])
    XCTAssertTrue(mac.posted.isEmpty, "no key was sent on top of it")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") || $0.hasPrefix("menu ") })
  }

  /// A write through the field's selection is a write into the page as well, and is followed by the same look.
  func testALandingSeenAfterAWriteThroughTheSelectionEndsTheActToo() {
    page(focus: "other")
    mac.values = ["field": "", "other": "Ada", "area": "Log"]
    mac.writesLandIn = { _ in nil }          // the value write is answered and lands nowhere
    mac.selectionResult = .ok
    mac.ignoresSelectionWrite = true         // the selection write is answered too, and the field keeps what it held
    selectAllInTheMenu()
    mac.onPaste = { _ in "Edit > Paste" }
    // The page puts what is written through a selection into the notes, which have its focus by then.
    mac.onPause = { [unowned self] in
      guard self.mac.log.contains(where: { $0.hasPrefix("replace-selection ") }), self.mac.focused != "area" else { return }
      self.mac.states["field"] = AXState()
      self.mac.states["area"] = AXState(focused: true)
      self.mac.focused = "area"
      self.mac.values["area"] = "Window seat"
    }
    let e = error { try self.set("field", "Window seat") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "wrong_field")
    XCTAssertEqual((e?.extra["landed_in"] as? JSON)?["label"] as? String, "Notes")
    XCTAssertEqual(writes, ["perform field AXPress", "set field Window seat", "replace-selection field Window seat"], "no paste and no Select All followed")
    XCTAssertTrue(mac.posted.isEmpty, "no key followed")
    XCTAssertEqual(mac.values["field"], "")
  }

  func testAWriteAWebFieldDoesNotTakeIsARefusalAndNotNoEffect() {
    page(focus: nil, pressMoves: false)
    mac.writesLandIn = { _ in nil }   // acknowledged, and it lands nowhere
    mac.values = ["field": "old", "other": "Ada"]
    let e = error { try self.set("field", "Window seat", .ax) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "the same call would be ignored again; the refusal names the other way")
    XCTAssertEqual(e?.extra["reason"] as? String, "write_ignored")
    XCTAssertTrue(e?.detail.contains("method auto or event") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.contains("read the page too") == true, "where it went in the page could not be told")
    XCTAssertEqual(e?.extra["focus_press"] as? Bool, true)
    XCTAssertFalse(e?.detail.contains("Window seat") ?? true)
    XCTAssertEqual(mac.values, ["field": "old", "other": "Ada"])
    XCTAssertEqual(writes, ["perform field AXPress", "set field Window seat"])
  }

  func testAWebFieldThatHoldsTheValueAlreadyIsNotWrittenTo() throws {
    page(focus: "other")
    mac.values = ["field": "Window seat", "other": "Ada"]
    for method in [InputMethod.auto, .ax, .event] {
      let r = try set("field", "Window seat", method)
      XCTAssertEqual(r["effect"] as? String, "no_effect", "\(method)")
      XCTAssertNil(r["focus_press"])
    }
    XCTAssertEqual(writes, [], "a write there could land in the other field")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.focused, "other")
    // Outside a page a write reaches its own element, and is sent as before.
    mac.webArea = []; mac.writesLandIn = nil
    XCTAssertEqual(try set("field", "Window seat", .ax)["effect"] as? String, "no_effect")
    XCTAssertEqual(writes, ["set field Window seat"])
  }

  func testAPasswordFieldWithThePagesFocusStopsTheWrite() throws {
    page(focus: "pw", pressMoves: false)
    mac.values = ["field": ""]
    selectAllInTheMenu()
    mac.onPaste = { _ in "Edit > Paste" }
    let e = error { try self.set("field", "Window seat") }
    // The window in front would be stopped the same way, so this is not a call to send again, there or here.
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.extra["focus_press"] as? Bool, true)
    XCTAssertTrue(e?.detail.contains("a password field") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.hasSuffix("nothing was written. Click \(AXTree.shortRole("AXTextField")) \"Cabin note\" first, then send the value again") == true, e?.detail ?? "")
    XCTAssertFalse(e?.detail.contains("foreground") ?? true, "the foreground is not a way out")
    XCTAssertFalse(e?.detail.contains("Window seat") ?? true)
    XCTAssertFalse(e?.detail.contains("Passphrase") ?? true, "a password field is not named by its label either")
    XCTAssertEqual(writes, ["perform field AXPress"], "the press went, and nothing was written, pasted or typed")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertNil(mac.values["pw"])
    // With the window in front it is still not written, and the answer is the same one.
    try foregroundLease()
    mac.log = []
    let front = error { try self.set("field", "Window seat", .foreground) }
    XCTAssertEqual(front?.code, .failed)
    XCTAssertEqual(front?.retryable, false)
    XCTAssertEqual(front?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(writes, ["perform field AXPress"])
    // A password field in another window of the app is not this page's focus.
    mac.elementWindows["pw"] = 8
    mac.onPress = { [unowned self] e in self.mac.focused = e }
    XCTAssertEqual(try set("field", "Window seat", .ax)["effect"] as? String, "changed")
  }

  /// Before a value is written in a page, the app is asked what else has its keyboard in the window. A look that
  /// failed is not a look that found nothing there: the app did not answer, or what it named does not say which
  /// window it is in or what it is. A password field with the page's focus would take the value then, and another
  /// field would lose what it holds. So nothing is written, and the same call may be sent again: it looks again.
  func testAValueIsNotWrittenInAPageWhileTheLookAtTheAppsFocusFails() throws {
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\""
    let named = "Target names an element as its keyboard focus that does not say which window it is in or what it is"
    let shapes: [(what: String, fail: (FakeMac) -> Void, says: String, next: String)] = [
      ("the app does not answer", { $0.focusUnread = true },
       "Target did not say which element has its keyboard focus in window 7", "it may be busy, so send the call again"),
      ("what it names does not say its window", { $0.elementWindows["pw"] = nil }, named, "read the window, then send the call again"),
      ("what it names does not say what it is", { $0.nodes["pw"] = nil }, named, "read the window, then send the call again"),
    ]
    for shape in shapes {
      for method in [InputMethod.ax, .auto, .foreground] {
        setUp()
        try foregroundLease()
        page(focus: "pw", pressMoves: false)   // a password field has the page's focus, and keeps it
        mac.values = ["field": "", "other": "Ada"]
        mac.selectionResult = .ok
        selectAllInTheMenu()
        mac.onPaste = { _ in "Edit > Paste" }
        shape.fail(mac)
        let what = "\(shape.what), \(method)"
        let e = error { try self.set("field", "Window seat", method) }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, true, "\(what): the same call looks again")
        XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown", what)
        XCTAssertEqual(e?.extra["focus_press"] as? Bool, true, "\(what): the refusal says the field was pressed")
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(what): the press is input")
        XCTAssertEqual(e?.detail, "\(shape.says), so where a value written in this page would go is not known, and nothing was written to \(field); \(shape.next)", what)
        XCTAssertEqual(writes, ["perform field AXPress"], "\(what): the press went, and nothing after it")
        XCTAssertTrue(mac.posted.isEmpty, "\(what): no key went")
        XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], "\(what): nothing reached the field that has the page's focus")
      }
    }
    // The look is taken again while a press is given its moment to show. The app names another field of the page
    // at first and then stops answering: that is no sign that the page's focus has moved, and nothing is written.
    setUp()
    page(focus: "other", pressMoves: false)
    mac.values = ["field": "", "other": "Ada"]
    var pauses = 0
    mac.onPress = { [unowned self] _ in
      self.mac.onPause = { [unowned self] in
        pauses += 1
        if pauses == 2 { self.mac.focusUnread = true }   // after the first look, which named the other field
      }
    }
    let later = error { try self.set("field", "Window seat", .ax) }
    XCTAssertEqual(later?.extra["reason"] as? String, "focus_unknown", later?.detail ?? "nothing was refused")
    XCTAssertEqual(later?.retryable, true)
    XCTAssertEqual(later?.extra["focus_press"] as? Bool, true)
    XCTAssertEqual(writes, ["perform field AXPress"])
    XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], "the field that has the page's focus keeps what it holds")
    // An app that answers that nothing has its keyboard has answered, and the value is written as before.
    setUp()
    page(focus: nil, pressMoves: false)
    mac.writesLandIn = { _ in "field" }
    mac.values = ["field": "", "other": "Ada"]
    XCTAssertEqual(try set("field", "Window seat", .ax)["effect"] as? String, "changed")
    XCTAssertEqual(mac.values, ["field": "Window seat", "other": "Ada"])
    // A Chromium field takes a written value itself, so nothing rests on the look: it is written as before.
    setUp()
    page(focus: "other", pressMoves: false)
    mac.writesLandIn = nil
    mac.listed["field"] = ["ChromeAXNodeId"]
    mac.focusUnread = true
    mac.values = ["field": "", "other": "Ada"]
    XCTAssertEqual(try set("field", "Window seat", .ax)["effect"] as? String, "changed")
    XCTAssertEqual(mac.values, ["field": "Window seat", "other": "Ada"])
  }

  /// A `type` with method ax writes its text to the field through accessibility, and where the field does not take
  /// text that way the value is written in its place. In a page that write can go to the field with the page's
  /// focus, as a value does. So it gets the look a value gets, with nothing pressed: nothing is written while a
  /// password field or another text field of the page has that focus, or while the look fails.
  func testTextThroughAccessibilityIsNotWrittenInAPageWhereItCouldGoToAnotherField() throws {
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\"", name = "\(AXTree.shortRole("AXTextField")) \"Name\""
    let cases: [(what: String, focus: String, fail: (FakeMac) -> Void, reason: String, retryable: Bool, detail: String)] = [
      ("a password field has the page's focus", "pw", { _ in }, "secure_field", false,
       "Target has its keyboard focus in a password field, where text written to \(field) in a web page would go; nothing was written. Click \(field) first, then send the text again"),
      ("another field has the page's focus", "other", { _ in }, "focus_elsewhere", false,
       "Target has its keyboard focus on \(name), where text written to \(field) in a web page would go; nothing was written. Click \(field) first, then send the text again"),
      ("the app does not answer", "pw", { $0.focusUnread = true }, "focus_unknown", true,
       "Target did not say which element has its keyboard focus in window 7, so where text written in this page would go is not known, and nothing was written to \(field); it may be busy, so send the call again"),
      ("what it names does not say its window", "pw", { $0.elementWindows["pw"] = nil }, "focus_unknown", true,
       "Target names an element as its keyboard focus that does not say which window it is in or what it is, so where text written in this page would go is not known, and nothing was written to \(field); read the window, then send the call again"),
    ]
    for c in cases {
      // The field takes the text, or does not, and then the value would be written in its place.
      for insert in [AXOutcome.ok, .unsupported("AXError -25205")] {
        setUp()
        page(focus: c.focus, pressMoves: false)
        mac.values = ["field": "Ferry", "other": "Ada"]
        mac.insertResult = insert
        c.fail(mac)
        let what = "\(c.what), \(insert == .ok ? "a field that takes text" : "a field that does not")"
        let e = error { try self.act(.type, self.ref("field")) { $0.text = " ticket"; $0.method = .ax } }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, c.retryable, what)
        XCTAssertEqual(e?.extra["reason"] as? String, c.reason, what)
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what)
        XCTAssertEqual(e?.detail, c.detail, what)
        XCTAssertFalse(e?.detail.contains("Passphrase") ?? true, "\(what): a password field is not named by its label")
        XCTAssertFalse(mac.log.contains { $0.hasPrefix("insert ") || $0.hasPrefix("set ") || $0.hasSuffix(" AXPress") }, "\(what): nothing was written, and nothing pressed")
        XCTAssertEqual(mac.values, ["field": "Ferry", "other": "Ada"], what)
      }
    }
    // What is written as before: a field that has the page's focus, or says that it has; a page with no focus that
    // the app names; a field outside the page with the keyboard; a Chromium field and a field of a native window,
    // where a write reaches its own element, on a look that failed too.
    let written: [(what: String, make: (ValueWriteTests) -> Void)] = [
      ("the app names the field", { $0.page(focus: "field", pressMoves: false) }),
      ("the field says it has the page's focus", { $0.page(focus: "other", pressMoves: false); $0.mac.states["field"] = AXState(focused: true) }),
      ("the app names nothing", { $0.page(focus: nil, pressMoves: false) }),
      ("a field outside the page has the keyboard", { $0.page(focus: "other", pressMoves: false); $0.mac.webArea.remove("other") }),
      ("a Chromium field, and the app does not answer", { $0.page(focus: "other", pressMoves: false); $0.mac.listed["field"] = ["ChromeAXNodeId"]; $0.mac.focusUnread = true }),
      ("a native window, and the app does not answer", { $0.mac.focused = "other"; $0.mac.focusUnread = true }),
    ]
    for w in written {
      setUp()
      w.make(self)
      mac.values = ["field": "Ferry", "other": "Ada"]
      let r = try act(.type, ref("field")) { $0.text = " ticket"; $0.method = .ax }
      XCTAssertEqual(r["method_used"] as? String, "ax", w.what)
      XCTAssertEqual(mac.log.filter { $0.hasPrefix("insert ") }, ["insert field  ticket"], w.what)
      XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"], w.what)
    }
  }

  /// Text for a password field is a secret. In a page it is written through accessibility only while the page's
  /// focus is known to be on that field: anywhere else it could be seen.
  func testSecretTextIsNotWrittenThroughAccessibilityInAPageWhoseFocusIsNotKnownToBeOnThePasswordField() throws {
    let cases: [(what: String, focus: String?, saysFocused: Bool)] = [
      ("another field has the page's focus", "other", false),
      ("nothing has the page's focus", nil, false),
      ("the password field says it has the focus and the app names another field", "other", true),
    ]
    for c in cases {
      setUp()
      page(focus: c.focus, pressMoves: false)
      mac.values = ["field": "", "other": "Ada"]
      if c.saysFocused { mac.states["pw"] = AXState(focused: true) }
      let e = error { try self.act(.type, self.ref("pw")) { $0.text = "synthetic-passphrase"; $0.method = .ax } }
      XCTAssertEqual(e?.code, .failed, c.what)
      XCTAssertEqual(e?.retryable, false, c.what)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere", c.what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, c.what)
      XCTAssertEqual(e?.detail, "the password field does not have the page's focus as far as Target says, and text written in this page goes to the field that has it, where it could be seen: nothing was written. Click the password field, then send this again", c.what)
      for (key, value) in e?.extra ?? [:] { XCTAssertFalse("\(value)".contains("synthetic-passphrase"), "\(c.what): \(key)") }
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("insert ") || $0.hasPrefix("set ") }, "\(c.what): nothing was written")
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], c.what)
    }
    // A look that failed says nothing of where the page's focus is. Nothing is written, and the call looks again.
    setUp()
    page(focus: "pw", pressMoves: false)
    mac.values = ["field": "", "other": "Ada"]
    mac.focusUnread = true
    let unread = error { try self.act(.type, self.ref("pw")) { $0.text = "synthetic-passphrase"; $0.method = .ax } }
    XCTAssertEqual(unread?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(unread?.retryable, true)
    XCTAssertTrue(unread?.detail.hasSuffix("nothing was written to a password field; it may be busy, so send the call again") == true, unread?.detail ?? "nothing was refused")
    XCTAssertFalse(unread?.detail.contains("synthetic-passphrase") ?? true)
    XCTAssertFalse(unread?.detail.contains("Passphrase") ?? true, "a password field is not named by its label")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("insert ") || $0.hasPrefix("set ") })
    // With the page's focus on the password field, and the app naming it, the text goes there, and into no reply.
    setUp()
    page(focus: "pw", pressMoves: false)
    mac.values = ["field": "", "other": "Ada"]
    let r = try act(.type, ref("pw")) { $0.text = "synthetic-passphrase"; $0.method = .ax }
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("insert ") }, ["insert pw synthetic-passphrase"])
    for (key, value) in r { XCTAssertFalse("\(value)".contains("synthetic-passphrase"), key) }
    // A Chromium field takes what is written to it, whatever has the page's focus: it is written as before.
    setUp()
    page(focus: "other", pressMoves: false)
    mac.listed["pw"] = ["ChromeAXNodeId"]
    mac.values = ["field": "", "other": "Ada"]
    _ = try act(.type, ref("pw")) { $0.text = "synthetic-passphrase"; $0.method = .ax }
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("insert ") }, ["insert pw synthetic-passphrase"])
  }

  /// The keys of a value stop for the same password field as the write does. Where one keeps the keyboard after
  /// the field was focused, no key goes, and the refusal does not name method foreground, as it does for any
  /// other element that keeps the keyboard: for a value that way is the write first, which is stopped for the
  /// same password field. It names the click, as that stop does.
  func testTheKeysOfAValueStopForAPasswordFieldThatKeepsTheKeyboardAndNameTheClick() throws {
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\""
    page(focus: "pw", pressMoves: false)
    mac.front = 200   // Exercise the keyboard check after the background WebKit gate.
    mac.values = ["field": "Ferry ticket"]
    selectAllInTheMenu()
    keysLand { [unowned self] in self.mac.focused }
    let e = error { try self.set("field", "Window seat", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "the same call would find the keyboard there again")
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.detail, "Target kept its keyboard focus in a password field, where the keys of a value for \(field) would go; nothing was typed. Click \(field) first, then send the value again")
    XCTAssertNil(e?.extra["focus_click"])
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"))
    XCTAssertTrue(mac.posted.isEmpty, "no key and no click went")
    XCTAssertEqual(mac.values, ["field": "Ferry ticket"])
    // The way the refusal named before is stopped for the same field, which is why it is not named.
    try foregroundLease()
    let front = error { try self.set("field", "Window seat", .foreground) }
    XCTAssertEqual(front?.code, .failed)
    XCTAssertEqual(front?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)

    // A click that went for the keyboard and left it in the password field is said, and the window is read first.
    setUp()
    page(focus: "pw", pressMoves: false)
    mac.front = 200   // Exercise the keyboard check after the background WebKit gate.
    mac.values = ["field": "Ferry ticket"]
    selectAllInTheMenu()
    keysLand { [unowned self] in self.mac.focused }
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    let clicked = error { try self.set("field", "Window seat", .event) }
    XCTAssertEqual(clicked?.code, .failed)
    XCTAssertEqual(clicked?.retryable, false)
    XCTAssertEqual(clicked?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(clicked?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(clicked?.detail, "Target kept its keyboard focus in a password field, where the keys of a value for \(field) would go; nothing was typed. \(field) was clicked once for the keyboard, so read the window before sending anything more")
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(mac.values, ["field": "Ferry ticket"])
  }

  /// What is not that stop keeps the refusal it had, with the way that works for it. Another field that keeps the
  /// keyboard, a password field in another window of the app, and a window that is no web page, where a written
  /// value reaches its own element: the foreground is a way on. A repair is left as it was too, since its refusal
  /// says that a write went before the keys were tried.
  func testWhatKeepsTheKeyboardFromTheKeysOfAValueIsAPasswordStopOnlyInThatPage() throws {
    func refused(_ what: String, _ method: InputMethod = .event) -> ScreenError? {
      mac.front = 200   // Let the focus attempt reach the field that kept the keyboard.
      mac.values = ["field": "Ferry ticket", "other": "Ada"]
      selectAllInTheMenu()
      let e = error { try self.set("field", "Window seat", method) }
      XCTAssertEqual(e?.code, .needsForeground, what)
      XCTAssertEqual(e?.retryable, true, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere", what)
      XCTAssertTrue(e?.detail.hasSuffix("so nothing was typed; retry with method foreground") == true, "\(what): \(e?.detail ?? "")")
      XCTAssertTrue(mac.posted.isEmpty, what)
      return e
    }
    page(focus: "other", pressMoves: false)
    _ = refused("another field of the page")
    setUp()
    page(focus: "pw", pressMoves: false)
    mac.elementWindows["pw"] = 8
    _ = refused("a password field in another window of the app")
    setUp()
    mac.focused = "pw"
    mac.elementWindows = ["field": 7, "pw": 7]
    _ = refused("a password field of a window that is no web page")
    // A repair: the page takes the write nowhere and puts its focus in its password field as it does.
    setUp()
    page(focus: "other")
    mac.writesLandIn = { [unowned self] _ in self.mac.focused = "pw"; return nil }
    let repair = refused("the keys as a repair", .auto)
    XCTAssertTrue(repair?.detail.contains("did not take the accessibility write, and it could not be typed instead") == true, repair?.detail ?? "")
  }

  // MARK: 4. a write that is ignored, by role

  func testAnIgnoredWriteWithNothingElseSentNamesAnotherWayAndIsNotOneToSendAgain() {
    mac.ignoreSetValue = true
    mac.values = ["field": "old", "volume": "0.5", "aisle": "0"]
    let field = error { try self.set("field", "new", .ax) }
    XCTAssertEqual(field?.code, .failed)
    XCTAssertEqual(field?.retryable, false, "sent, and seen to change nothing: the same call would be ignored again")
    XCTAssertEqual(field?.extra["reason"] as? String, "write_ignored")
    XCTAssertTrue(field?.detail.hasPrefix("\(AXTree.shortRole("AXTextField")) \"Cabin note\" did not take the value") == true, field?.detail ?? "")
    XCTAssertTrue(field?.detail.hasSuffix("send it with method auto or event, which can type it") == true, field?.detail ?? "")
    // A slider is given both kinds of value and says what else there is.
    let slider = error { try self.set("volume", "0.8") }
    XCTAssertEqual(slider?.code, .failed)
    XCTAssertEqual(slider?.retryable, false)
    XCTAssertEqual(slider?.extra["reason"] as? String, "write_ignored")
    XCTAssertTrue(slider?.detail.contains("increment and decrement") == true, slider?.detail ?? "")
    XCTAssertEqual(mac.log.filter { $0.contains("volume") && $0.hasPrefix("set") }, ["set volume 0.8", "set-other volume 0.8"])
    // A checkbox that keeps its state names the verbs that press it.
    let box = error { try self.set("aisle", "true") }
    XCTAssertEqual(box?.retryable, false)
    XCTAssertEqual(box?.extra["reason"] as? String, "write_ignored")
    XCTAssertTrue(box?.detail.contains("check or uncheck") == true, box?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// A read-only value is refused before anything is written, and the refusal names the way that replaces what
  /// the control holds. `type` and `keys` are not that way: a type adds to what a field holds, and keys carry no
  /// value. A control that takes typed text is sent the same value by the keyboard, and that call does replace
  /// it. A password field is never typed into by a set_value, so it is told what a type does.
  func testAReadOnlyValueNamesTheWayThatReplacesWhatTheControlHolds() throws {
    mac.setResult = .notSettable("AXValue")
    let held = ["field": "Ferry ticket", "seats": "3", "volume": "0.5", "aisle": "0"]
    mac.values = held
    let byKeys = "Where it takes typing, send the value with method event, which selects what the field holds and types over it; a type would add to it"
    let cases: [(element: String, value: String, method: InputMethod, names: String)] = [
      ("field", "Pier 9", .auto, byKeys),
      ("field", "Pier 9", .ax, byKeys),
      ("seats", "15", .auto, byKeys),
      ("volume", "0.8", .auto, "Use its increment and decrement actions, or arrow keys once it has the keyboard"),
      ("aisle", "true", .auto, "Use action check or uncheck"),
      ("pw", "Pier 9", .auto, "Type it by the field's ref instead: keys add to what the field holds"),
    ]
    for c in cases {
      let what = "\(c.element), \(c.method)"
      let e = error { try self.set(c.element, c.value, c.method) }
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.retryable, false, "\(what): the same call would be refused again")
      XCTAssertEqual(e?.extra["reason"] as? String, "not_settable", what)
      XCTAssertEqual(e?.detail, "the element refused the value (AXValue is not settable); nothing was written. \(c.names)", what)
    }
    XCTAssertEqual(mac.values, held)
    XCTAssertTrue(mac.posted.isEmpty, "no key went in its place")
    // The way it names for a field is the keyboard alone: nothing is written, and what the field holds is replaced.
    mac.focused = "field"
    selectAllInTheMenu()
    keysLand { "field" }
    let r = try set("field", "Pier 9", .event)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(mac.values["field"], "Pier 9")
  }

  func testASliderThatSnapsToAnotherValueIsAMismatchWithoutLengths() {
    mac.values["volume"] = "0.5"
    mac.firstKindLeaves["volume"] = "0.7"   // it keeps to its steps
    mac.otherKindLeaves["volume"] = "0.7"
    let e = error { try self.set("volume", "0.72") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "it moved: sending the same again changes nothing")
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertNil(e?.extra["expected_length"], "a number has no length worth naming")
    XCTAssertTrue(e?.detail.contains("steps or limits") == true, e?.detail ?? "")
    XCTAssertFalse(e?.detail.contains("0.7") ?? true)
  }

  func testAStateOrANumberReadBackAnotherWayStillHolds() throws {
    mac.values = ["volume": "0.5", "aisle": "0"]
    mac.onPause = { [unowned self] in
      // The app shows what it was given in its own form.
      if self.mac.values["volume"] == "0.8" { self.mac.values["volume"] = "0.80" }
      if self.mac.values["aisle"] == "true" { self.mac.values["aisle"] = "1" }
    }
    XCTAssertEqual(try set("volume", "0.8")["effect"] as? String, "changed")
    XCTAssertEqual(try set("aisle", "true")["effect"] as? String, "changed")
    XCTAssertEqual(try set("aisle", "on")["effect"] as? String, "no_effect", "it is on already")
  }

  // MARK: 5. a number input

  func testANumberInputEmptiedByItsFirstKindOfValueGetsTheOtherKind() throws {
    mac.webArea = ["seats"]
    mac.values["seats"] = "3"
    mac.firstKindLeaves["seats"] = ""
    let r = try set("seats", "15", .ax)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(mac.values["seats"], "15")
    XCTAssertEqual(writes, ["set seats 15", "set-other seats 15"])
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testANumberInputLeftEmptyByBothKindsIsAMismatchUnderAxAndTypedUnderAuto() throws {
    mac.webArea = ["seats"]
    mac.values["seats"] = "3"
    mac.firstKindLeaves["seats"] = ""
    mac.otherKindLeaves["seats"] = ""
    let e = error { try self.set("seats", "15", .ax) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "it was emptied: the caller has to see that")
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertTrue(e?.detail.contains("it is empty now") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty, "method ax sends no keys")
    // Under auto the keys carry it into the field the writes emptied.
    mac.values["seats"] = "3"
    mac.focused = "seats"
    keysLand { "seats" }
    let r = try set("seats", "15")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["fallback"] as? String, "events")
    XCTAssertEqual(mac.values["seats"], "15")
    XCTAssertEqual(keysPosted, "15")
  }

  func testAStepperFieldIsNotTypedIntoWhileTheAppNamesAnotherElement() {
    mac.values = ["seats": "3", "other": "Ada"]
    mac.focused = "other"
    selectAllInTheMenu()
    keysLand { "other" }
    let e = error { try self.set("seats", "15", .event) }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"), "nothing was selected where the keyboard is")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["other"], "Ada")
    // An empty one has nothing to select, and is still not typed into.
    mac.values["seats"] = ""
    let empty = error { try self.set("seats", "15", .event) }
    XCTAssertEqual(empty?.extra["reason"] as? String, "focus_elsewhere")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["other"], "Ada")
  }

  func testAStepperDoesNotGetKeysWhenTheFocusReadFails() {
    mac.focusUnread = true
    selectAllInTheMenu()
    mac.selectionCovered = { _ in true }
    for value in ["", "3"] {
      mac.values["seats"] = value
      let e = error { try self.set("seats", "15", .event) }
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown")
      XCTAssertFalse(mac.log.contains("menu Edit > Select All"))
      XCTAssertTrue(mac.posted.isEmpty)
    }
  }

  func testAStepperFieldIsGivenSelectAllOnlyWhenItReportsATextSelection() throws {
    mac.values["seats"] = "3"
    mac.focused = "seats"
    selectAllInTheMenu()
    keysLand { "seats" }
    // A date's month is a stepper that does not edit text: Select All there would select the page around it.
    mac.selectionCovered = { _ in nil }
    let e = error { try self.set("seats", "15", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "the same call would find the same control: the refusal names its other actions")
    XCTAssertEqual(e?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertTrue(e?.detail.contains("increment and decrement") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"))
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["seats"], "3")
    // A number input edits text and says what is selected: it is replaced. That the app names it is not enough.
    mac.selectionCovered = { _ in false }
    let unshown = error { try self.set("seats", "15", .event) }
    XCTAssertEqual(unshown?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertEqual(unshown?.retryable, false, "a Select All went: the window is read before anything more is sent")
    XCTAssertTrue(mac.posted.isEmpty)
    mac.selectionCovered = nil; mac.allSelected = false   // from here it reports what a Select All leaves
    let r = try set("seats", "15", .event)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(mac.values["seats"], "15")
  }

  /// The refusal for a Select All that did not show says what the app did say. A stepper's field is asked for its
  /// own selection whatever the app names, so the app may well name it: the sentence then says that it does, and
  /// names what the control offers besides typing, since a click would change nothing. One the app does not name
  /// is told to click, as before.
  func testAStepperTheAppNamesIsNotSaidToBeWithoutTheKeyboardWhenItsSelectionDoesNotShow() {
    let stepper = "\(AXTree.shortRole("AXIncrementor")) \"Seats\""
    mac.values["seats"] = "3"
    selectAllInTheMenu()
    keysLand { "seats" }
    mac.selectionCovered = { _ in false }
    mac.focused = "seats"
    let named = error { try self.set("seats", "15", .event) }
    XCTAssertEqual(named?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertEqual(named?.retryable, false)
    XCTAssertEqual(named?.detail, "Target names \(stepper) as its keyboard focus, and \(stepper) did not show its text selected after Select All, so nothing was typed over it; read the window, then use its increment and decrement actions, or arrow keys once it has the keyboard")
    mac.focused = nil
    let unnamed = error { try self.set("seats", "15", .event) }
    XCTAssertEqual(unnamed?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertEqual(unnamed?.detail, "Target does not say that \(stepper) has the keyboard, and \(stepper) did not show its text selected after Select All, so nothing was typed over it; read the window, then click \(stepper) and send the value again")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["seats"], "3")
  }

  func testAStepperFieldThatRefusesTheKeyboardGetsNoSelectAllAndNoKey() {
    mac.values["seats"] = "3"
    mac.refusesFocus = ["seats"]
    selectAllInTheMenu()
    keysLand { "seats" }
    let e = error { try self.set("seats", "15", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused", "nothing was sent, and the refusal says why")
    XCTAssertEqual(e?.detail, "the element refused focus; no key was sent. Click it first: keys sent with no target then go to it")
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"))
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["seats"], "3")
  }

  func testARepairThatWouldEndTheSameWayEveryTimeIsNotCalledSafeToSendAgain() {
    // The writes are ignored, and the keys cannot follow: the stepper reports no text selection, so nothing it
    // holds can be selected and typed over. The same call would get there again.
    mac.ignoreSetValue = true
    mac.values["seats"] = "3"
    mac.focused = "seats"
    selectAllInTheMenu()
    mac.selectionCovered = { _ in nil }
    let e = error { try self.set("seats", "15") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "selection_unconfirmed", "what stopped the keys is the reason")
    XCTAssertTrue(e?.detail.contains("did not take the accessibility write, and it could not be typed instead") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.contains("increment and decrement") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"))
  }

  // MARK: 6. a text view

  func testATextAreaOutsideWebContentIsReplacedThroughItsSelection() throws {
    mac.values["area"] = "Draft"
    mac.selectionResult = .ok
    let r = try set("area", "Boarding at nine")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["fallback"], "it is the first way there, not a repair")
    XCTAssertEqual(writes, ["replace-selection area Boarding at nine"])
    // One that refuses the selection write still gets the value write.
    mac.selectionResult = .unsupported("no selection write")
    mac.log = []
    XCTAssertEqual(try set("area", "Gate B", .ax)["effect"] as? String, "changed")
    XCTAssertEqual(writes, ["replace-selection area Gate B", "set area Gate B"])
    XCTAssertEqual(mac.values["area"], "Gate B")
    // It is emptied the same way, and one that holds the text already is left alone.
    mac.selectionResult = .ok
    mac.log = []
    XCTAssertEqual(try set("area", "")["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["area"], "")
    XCTAssertEqual(writes, ["replace-selection area "])
    mac.log = []
    XCTAssertEqual(try set("area", "")["effect"] as? String, "no_effect")
    XCTAssertEqual(writes, [])
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// A selection write the app does not answer for may have replaced the text, or left it selected for whatever is
  /// sent next. Nothing follows it: not the value write, whose refusal would say that nothing was sent, and no key.
  func testAnUncertainSelectionWriteEndsTheActAndNothingFollowsIt() {
    let unanswered = AXOutcome.failed("AXError \(AXCode.cannotComplete)")
    let then: [(name: String, value: AXOutcome)] = [
      ("a value write the app would not answer for", .settableUnknown("AXValue", AXCode.cannotComplete)),
      ("a value write the element does not take", .unsupported("AXError \(AXCode.attributeUnsupported)")),
      ("a read-only value", .notSettable("AXValue")),
      ("a value write that would be taken", .ok),
    ]
    for c in then {
      setUp()
      mac.values["area"] = "Draft"
      mac.selectionResult = unanswered
      mac.setResult = c.value
      let e = error { try self.set("area", "Boarding at nine") }
      XCTAssertEqual(e?.code, .failed, c.name)
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", c.name)
      XCTAssertEqual(e?.retryable, false, c.name)
      XCTAssertEqual(e?.detail, "writing the text through its selection failed (AXError -25204); it may have happened, so read the element before retrying", c.name)
      XCTAssertEqual(writes, ["replace-selection area Boarding at nine"], "\(c.name): nothing follows a write that may have landed")
      XCTAssertTrue(mac.posted.isEmpty, c.name)
    }
    // As a repair too: a text field that kept its text after the value write gets the selection write, and no key
    // follows one that may have landed.
    setUp()
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.ignoreSetValue = true
    mac.selectionResult = unanswered
    selectAllInTheMenu()
    keysLand { "field" }
    let repair = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(repair?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(repair?.retryable, false)
    XCTAssertEqual(writes, ["set field Pier 9", "replace-selection field Pier 9"], "no Select All, no paste")
    XCTAssertTrue(mac.posted.isEmpty, "no key after a selection write that may have landed")
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
    // Accessibility that was turned off is said as that, and nothing follows it either.
    setUp()
    mac.values["area"] = "Draft"
    mac.selectionResult = .denied
    XCTAssertEqual(error { try self.set("area", "Boarding at nine") }?.code, .noGrant)
    XCTAssertEqual(writes, ["replace-selection area Boarding at nine"])
  }

  func testATextAreaInAWebPageKeepsTheValueWriteFirst() throws {
    page(focus: "area")
    mac.values["area"] = "Draft"
    mac.selectionResult = .ok
    XCTAssertEqual(try set("area", "Boarding at nine")["effect"] as? String, "changed")
    XCTAssertEqual(writes, ["set area Boarding at nine"])
  }

  // MARK: 7. by keys

  func testMethodEventReplacesWhatTheFieldHoldsByKeysAlone() throws {
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    selectAllInTheMenu()
    mac.selectionResult = .ok
    mac.onPaste = { _ in "Edit > Paste" }
    keysLand { "field" }
    let r = try set("field", "Pier 9", .event)
    XCTAssertEqual(mac.values["field"], "Pier 9", "replaced, not added to")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["fallback"])
    XCTAssertEqual(writes, ["menu Edit > Select All"], "no accessibility write and no paste: the keys alone")
    XCTAssertEqual(keysPosted, "Pier 9")
    // An empty field has nothing to select.
    mac.values["field"] = ""
    mac.log = []; mac.posted = []
    XCTAssertEqual(try set("field", "Pier 9", .event)["effect"] as? String, "changed")
    XCTAssertEqual(writes, [])
    XCTAssertEqual(mac.values["field"], "Pier 9")
    // Text that a type would paste (an address, an accented letter) is typed too: event never uses the pasteboard.
    mac.log = []
    XCTAssertEqual(try set("field", "zoë@example.test", .event)["effect"] as? String, "changed")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste") })
    XCTAssertEqual(mac.values["field"], "zoë@example.test")
  }

  func testKeysThatDoNotShowInTheFieldAreAMissAndNothingSendsThemAgain() {
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.focused = "field"
    selectAllInTheMenu()
    mac.selectionResult = .ok
    let e = error { try self.set("field", "Pier 9", .event) }   // the app takes no key
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 6)
    XCTAssertFalse(e?.detail.contains("Pier 9") ?? true)
    XCTAssertTrue(e?.detail.hasSuffix("; Select All was pressed first, so what it selected was replaced by what followed or is still selected") == true, "the refusal names all that was sent: \(e?.detail ?? "")")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection") || $0.hasPrefix("set ") }, "event sends nothing through accessibility")
  }

  func testKeysIntoATextViewThatReadsAsBeforeAreNotKnownToHaveMissed() {
    mac.values["area"] = "Draft"
    mac.focused = "area"
    selectAllInTheMenu()
    let e = error { try self.set("area", "Boarding at nine", .event) }   // a view that keeps typed text out of its value
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "the text may be there: nothing sends it again")
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 16)
    XCTAssertTrue(e?.detail.contains("not every control shows what is typed into it") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.hasSuffix("; Select All was pressed first, so what it selected was replaced by what followed or is still selected") == true, e?.detail ?? "")
    XCTAssertFalse(e?.detail.contains("Boarding") ?? true)
  }

  func testKeysOfAValueThatATextViewDoesNotShowNameTheOtherPlaceTheyMayBe() {
    // A text view need not show what is typed into it, so the keys may be in it. The app has its keyboard on
    // another field by the time the view is read, so they may be there: the refusal says both, and what was
    // selected first.
    mac.values = ["area": "Draft", "other": "Ada"]
    mac.focused = "area"
    selectAllInTheMenu()
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { self.mac.focused = "other" } }
    let e = error { try self.set("area", "Boarding at nine", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 16)
    XCTAssertEqual(e?.detail, "the keys were sent and \(AXTree.shortRole("AXTextArea")) \"Notes\" reads as it did before; not every control shows what is typed into it, "
                     + "but Target now has its keyboard focus on \(AXTree.shortRole("AXTextField")) \"Name\" and the text may have gone there, "
                     + "so read the window before sending anything more; Select All was pressed first, so what it selected was replaced by what followed or is still selected")
    XCTAssertFalse(e?.detail.contains("Boarding") ?? true)
  }

  func testAValueTypedWithAReturnIsUnknownWhereTheFieldReadsAsItDidBefore() throws {
    // A field that sends its text on Return and empties reads, after the keys, as it did before them. A Return
    // moves on from the field, so its value says nothing, and that is not a sign that nothing happened.
    mac.values["field"] = ""
    mac.focused = "field"
    var keeps = false
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down else { return }
      if k.keyCode == 36 { if !keeps { self.mac.values["field"] = "" }; return }
      if let s = k.unicode { self.mac.values["field", default: ""] += s }
    }
    let sent = try set("field", "Pier 9\n", .event)
    XCTAssertEqual(sent["effect"] as? String, "unknown", "the keys went, and what they did could not be read")
    XCTAssertNil(sent["basis"])
    XCTAssertEqual(keysPosted, "Pier 9")
    XCTAssertEqual(mac.values["field"], "")
    // One that keeps the text is seen to have changed.
    keeps = true
    let kept = try set("field", "Pier 9\n", .event)
    XCTAssertEqual(kept["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "Pier 9")
  }

  func testKeysThatLeaveOtherTextInTheFieldAreAMismatch() {
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    selectAllInTheMenu()
    mac.selectionResult = .ok
    // The app drops the selection, so the keys are added to what was there.
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.extra["expected_length"] as? Int, 6)
    XCTAssertEqual(e?.extra["actual_length"] as? Int, 18)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection") }, "event does not repair through accessibility")
  }

  func testWithoutASelectAllToPressInTheBackgroundNothingIsTyped() {
    // The app names the field, and the field does not take a write of its selection (the fake refuses one that no
    // test allows).
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    keysLand { "field" }
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\""
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.extra["reason"] as? String, "no_select_all")
    XCTAssertEqual(e?.detail, "Target has no Select All to press in the background, and the text in \(field) could not be shown to be selected through the field itself either, so it could not be replaced; nothing was typed; retry with method foreground")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
    // A field the app does not name is not selected through itself: a selection there would not show where the
    // keys go. Neither is a stepper's field, which the app naming it does not show to edit text.
    let unnamed: [(what: String, element: String, focus: String?, value: String)] = [
      ("the app names nothing", "field", nil, "Pier 9"), ("a stepper the app names", "seats", "seats", "15"),
    ]
    for c in unnamed {
      setUp()
      mac.values = ["field": "Ferry ticket", "seats": "3"]
      mac.focused = c.focus
      takesItsOwnSelection(c.element)
      keysLand { c.element }
      let e = error { try self.set(c.element, c.value, .event) }
      XCTAssertEqual(e?.code, .needsForeground, c.what)
      XCTAssertEqual(e?.retryable, true, c.what)
      XCTAssertEqual(e?.extra["reason"] as? String, "no_select_all", c.what)
      XCTAssertTrue(e?.detail.hasPrefix("Target has no Select All to press in the background, so the text in ") == true, "\(c.what): \(e?.detail ?? "")")
      XCTAssertFalse(mac.log.contains("select-whole \(c.element)"), c.what)
      XCTAssertEqual(keysPosted, "", c.what)
      XCTAssertEqual(mac.values, ["field": "Ferry ticket", "seats": "3"], c.what)
    }
  }

  // The field's own selection, where the app has no Select All to press.

  /// A field that takes a write of the whole of its text as its selection, and reports it, as a text field in a
  /// browser does.
  private func takesItsOwnSelection(_ e: String = "field") { mac.onSelectWhole = { $0 == e } }

  func testWithNoSelectAllToPressAFieldTheAppNamesIsSelectedThroughItselfAndTypedOver() throws {
    // A browser that is not in front has no Select All to press. The field takes the whole of its text as its
    // selection and reports it, and the app names the field before and after: the keys replace what it held.
    for text in ["Pier 9", ""] {
      setUp()
      mac.values = ["field": "Ferry ticket", "other": "Ada"]
      mac.focused = "field"
      takesItsOwnSelection()
      keysLand { "field" }
      let r = try set("field", text, .event)
      let what = text.isEmpty ? "emptied" : "replaced"
      XCTAssertEqual(r["effect"] as? String, "changed", what)
      XCTAssertEqual(r["method_used"] as? String, "event", what)
      XCTAssertEqual(mac.values, ["field": text, "other": "Ada"], what)
      XCTAssertEqual(mac.log.filter { $0 == "select-whole field" }.count, 1, what)
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("menu ") || $0.hasPrefix("paste ") || $0.hasPrefix("set ") || $0.hasPrefix("focus ") },
                     "\(what): nothing was pressed in the menu, pasted or written, and the field the app names is not focused again")
      if !text.isEmpty { XCTAssertEqual(keysPosted, text, what) }
    }
  }

  func testARepairByKeysInTheBackgroundSelectsThroughTheFieldToo() throws {
    // Under auto the field ignored the write. With no Select All and no Paste to press, the field's own selection
    // and the keys carry the value.
    mac.ignoreSetValue = true
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    takesItsOwnSelection()
    keysLand { "field" }
    let r = try set("field", "Pier 9")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["fallback"] as? String, "events")
    XCTAssertEqual(mac.values["field"], "Pier 9")
    XCTAssertEqual(keysPosted, "Pier 9")
  }

  func testAFieldThatReportsItsTextSelectedBeforehandHasItsCaretPutAtTheEndBeforeItsOwnSelectionIsWritten() throws {
    // A browser can select a field's text as the field takes the focus. A report from before says nothing of the
    // write, so the caret goes to the end first, and the report has to turn whole again.
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.wholeSelected = ["field"]
    mac.onCaretToEnd = { _ in true }
    takesItsOwnSelection()
    keysLand { "field" }
    XCTAssertEqual(try set("field", "Pier 9", .event)["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "Pier 9")
    XCTAssertEqual(mac.log.filter { $0 == "caret-to-end field" || $0 == "select-whole field" }, ["caret-to-end field", "select-whole field"])
    // One whose caret cannot be moved, or that goes on reporting the whole selected, is not selected this way,
    // and neither is one that reports no selection at all.
    let cases: [(what: String, make: (FakeMac) -> Void)] = [
      ("its caret cannot be moved", { $0.wholeSelected = ["field"] }),
      ("it keeps reporting the whole selected", { $0.selectionCovered = { _ in true }; $0.onCaretToEnd = { _ in true } }),
      ("it reports no selection", { $0.selectionCovered = { _ in nil } }),
    ]
    for c in cases {
      setUp()
      mac.values["field"] = "Ferry ticket"
      mac.focused = "field"
      c.make(mac)
      takesItsOwnSelection()
      keysLand { "field" }
      let e = error { try self.set("field", "Pier 9", .event) }
      XCTAssertEqual(e?.code, .needsForeground, c.what)
      XCTAssertEqual(e?.retryable, true, c.what)
      XCTAssertEqual(e?.extra["reason"] as? String, "no_select_all", c.what)
      XCTAssertFalse(mac.log.contains("select-whole field"), "\(c.what): nothing was written to its selection")
      XCTAssertTrue(mac.posted.isEmpty, c.what)
      XCTAssertEqual(mac.values["field"], "Ferry ticket", c.what)
    }
  }

  func testAFieldsOwnSelectionHasToShowBeforeAnyKeyFollows() throws {
    // The write is taken and the field never reports the whole of its text selected: nothing is typed, and the
    // looks end after a third of a second.
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.onSelectWhole = { _ in true }
    mac.selectionCovered = { _ in false }
    keysLand { "field" }
    var pauses = 0
    mac.onPause = { pauses += 1 }
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.extra["reason"] as? String, "no_select_all")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
    XCTAssertEqual(mac.log.filter { $0 == "selection? field" }.count, 7, "one look before the write and six after it")
    XCTAssertTrue((5...8).contains(pauses), "\(pauses) pauses")
    // One that shows it at the third look after the write is typed over.
    setUp()
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.onSelectWhole = { _ in true }
    var asked = 0
    mac.selectionCovered = { _ in asked += 1; return asked > 3 }
    keysLand { "field" }
    XCTAssertEqual(try set("field", "Pier 9", .event)["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "Pier 9")
  }

  func testAKeyboardThatMovesWhenTheFieldsOwnSelectionIsWrittenGetsNoKey() {
    // A write to a selection can move the focus, as a menu press can. The app named the field before it and names
    // another element after it, or nothing: no key follows. The refusal does not speak of a Select All, and it
    // names another way, since this selection is in the field and nothing else waits to be replaced.
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\"", other = "\(AXTree.shortRole("AXTextField")) \"Name\""
    let cases: [(focus: String?, sentence: String)] = [
      ("other", "after the text in \(field) was selected Target has its keyboard focus on \(other), not on \(field), so nothing was typed; click \(field) and send the value again, or send it with method foreground"),
      (nil, "Target named \(field) as its keyboard focus before its text was selected and does not after it, so nothing was typed; click \(field) and send the value again, or send it with method foreground"),
    ]
    for c in cases {
      setUp()
      mac.values = ["field": "Ferry ticket", "other": "Ada"]
      mac.focused = "field"
      mac.onSelectWhole = { [unowned self] _ in self.mac.focused = c.focus; return true }
      keysLand { c.focus }
      let e = error { try self.set("field", "Pier 9", .event) }
      XCTAssertEqual(e?.code, .failed, c.sentence)
      XCTAssertEqual(e?.retryable, false, c.sentence)
      XCTAssertEqual(e?.extra["reason"] as? String, "selection_unconfirmed", c.sentence)
      XCTAssertEqual(e?.detail, c.sentence)
      XCTAssertTrue(mac.posted.isEmpty, c.sentence)
      XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"], c.sentence)
    }
  }

  func testKeysThatGoElsewhereAfterTheFieldsOwnSelectionReplaceNothingThere() {
    // The app names the field, and the keys reach another element all the same. A Select All would have selected
    // what that element holds, and the keys would have replaced it. The field's own selection is in the field: the
    // keys are added where they land, and what was there is still there.
    mac.values = ["field": "Ferry ticket", "other": "let a = 1"]
    mac.focused = "field"
    takesItsOwnSelection()
    keysLand { "other" }
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertTrue(e?.detail.hasSuffix("; what the field holds was selected first through the field itself, and may still be selected") == true, e?.detail ?? "")
    XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "let a = 1Pier 9"])
  }

  /// The keys of a value go where the keyboard is. A page that moves it as the first key arrives gets the whole of
  /// the value in another field, and the refusal names that field. Where it is a password field, the keys stop at
  /// the next look, and the refusal says how many may be in it and that what the field held was selected first.
  func testAValueWhoseKeysTheKeyboardLeftNamesWhereTheyWentAndStopsAtAPasswordField() throws {
    let text = "Pier 9, Gate 2, 7 pm"
    let selectedFirst = "; what the field holds was selected first through the field itself, and may still be selected"
    func keyboardMoves(to place: String) {
      setUp()
      mac.values = ["field": "Ferry ticket", "other": "Ada", "pw": ""]
      mac.focused = "field"
      takesItsOwnSelection()
      keysLand { [unowned self] in self.mac.focused }
      let land = mac.onPost
      var moved = false
      mac.onPost = { [unowned self] e in
        if !moved, case .key(let k) = e, k.down { moved = true; self.mac.focused = place }
        land?(e)
      }
      mac.focusedSecure = { [unowned self] in self.mac.focused == "pw" }
    }

    // Another text field: all of it goes there, added to what that field held, and the refusal names the field.
    keyboardMoves(to: "other")
    let other = error { try self.set("field", text, .event) }
    XCTAssertEqual(other?.code, .failed)
    XCTAssertEqual(other?.retryable, false)
    XCTAssertEqual(other?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(other?.extra["typed_chars"] as? Int, 20)
    XCTAssertEqual(other?.detail, "the keys were sent and the field reads as it did before: Target now has its keyboard focus on textField \"Name\", so the text may have gone there; "
                     + "read the window before typing again" + selectedFirst)
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
    XCTAssertEqual(mac.values["other"], "Ada" + text)

    // A password field: no more of the value follows than had gone at the look before the ninth character.
    keyboardMoves(to: "pw")
    let secure = error { try self.set("field", text, .event) }
    XCTAssertEqual(secure?.code, .failed)
    XCTAssertEqual(secure?.retryable, false)
    XCTAssertEqual(secure?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(secure?.extra["typed_chars"] as? Int, 8)
    XCTAssertEqual(secure?.detail, "keyboard focus went into a password field while the text was typed, so typing stopped after 8 characters; the last 8 or fewer may be in that field, "
                     + "and nothing more was typed. Read the window before sending anything more" + selectedFirst)
    XCTAssertEqual(mac.values["field"], "Ferry ticket", "none of the keys reached the field")
    XCTAssertEqual(mac.values["pw"]?.count, 8, "the keys up to the look, and no more")
    XCTAssertFalse(secure?.detail.contains("Pier") == true || secure?.detail.contains("Passphrase") == true, "neither the text nor the label of a password field")
    XCTAssertFalse(secure?.extra.values.contains { "\($0)".contains("Pier") || "\($0)".contains("Passphrase") } ?? true)
  }

  /// Keys of a value that end before the first of them goes leave what the field held selected: the next key that
  /// reached the field would replace it. The refusal that ended them says so, whatever it is.
  func testKeysOfAValueThatEndEarlyNameTheSelectionThatWentFirst() throws {
    let selectedFirst = "; what the field holds was selected first through the field itself, and may still be selected"
    // The stop key is pressed while the field's own selection is written. Nothing follows it: not the keys of a
    // text, not the Delete of an empty value, and not the paste of a repair under auto.
    let stops: [(what: String, text: String, method: InputMethod, repair: Bool)] = [
      ("the keys of a text", "Pier 9", .event, false),
      ("the Delete of an empty value", "", .event, false),
      ("the paste of a repair", "Pier 9", .auto, true),
    ]
    for c in stops {
      setUp()
      mac.values = ["field": "Ferry ticket", "other": "Ada"]
      mac.focused = "field"
      mac.ignoreSetValue = c.repair
      mac.onSelectWhole = { [unowned self] e in _ = self.leases.stop(); return e == "field" }
      mac.onPaste = { _ in XCTFail("\(c.what): nothing is pasted after a stop"); return "Edit > Paste" }
      let stopped = error { try self.set("field", c.text, c.method) }
      XCTAssertEqual(stopped?.code, .stopped, c.what)
      XCTAssertNil(stopped?.extra["typed_chars"], "\(c.what): no key went")
      XCTAssertNil(stopped?.extra["combos_sent"], c.what)
      XCTAssertTrue(mac.posted.isEmpty, c.what)
      XCTAssertEqual(mac.wholeSelected, ["field"], "\(c.what): what the field holds is still selected")
      // Where the stop is asked decides the words, and each of the two is a whole sentence. In this tree the first
      // key of the keyboard way asks it, and the refusal that ends the keys names the selection. A tree with #182
      // asks it right after the selection, before the keyboard way begins, and says what the act leaves behind in
      // the words of that check. The second goes from here once both are in main.
      let said = stopped?.detail
      let endedTheKeys = "Screen control is stopped. The user can re-arm it" + selectedFirst
      let heldAfterTheSelection = "Screen control is stopped. The user can re-arm it. What the field holds was selected through the field itself before that "
        + "and no text followed, so it may still be selected: read the field before typing into it"
      XCTAssertTrue(said == endedTheKeys || said == heldAfterTheSelection, "\(c.what): \(said ?? "nothing was refused")")
    }

    // Another window of the app takes the keyboard at the fourth key: the keys before it replaced what the field
    // held, and the refusal still names what was selected for them.
    setUp()
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.focused = "field"
    takesItsOwnSelection()
    keysLand { "field" }
    let land = mac.onPost
    var downs = 0
    mac.onPost = { [unowned self] e in
      land?(e)
      if case .key(let k) = e, k.down { downs += 1; if downs == 4 { self.mac.keyWindow = 8 } }
    }
    let left = error { try self.set("field", "Pier 9, Gate 2, 7 pm", .event) }
    XCTAssertEqual(left?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(left?.extra["typed_chars"] as? Int, 8)
    XCTAssertEqual(left?.detail, "keyboard focus left window 7 during input, so the remaining keys were not sent" + selectedFirst)

    // A field that read empty had nothing selected, and nothing is said of a selection.
    setUp()
    mac.values = ["field": "", "other": "Ada"]
    mac.focused = "field"
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { self.mac.keyWindow = 8 } }
    let empty = error { try self.set("field", "Pier 9, Gate 2, 7 pm", .event) }
    XCTAssertEqual(empty?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(empty?.detail, "keyboard focus left window 7 during input, so the remaining keys were not sent")
  }

  /// What was selected for the keys of a value is named once: by the refusal that ends them early, or by the one
  /// that follows them. So it is after a Delete that does not show, which names no element either, since no text
  /// went, and after a paste that was pressed and does not show.
  func testTheSelectionForTheKeysOfAValueIsNamedOnce() {
    // An empty value is a Delete over what the field held. The app has its keyboard on another field by the read.
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.focused = "field"
    takesItsOwnSelection()
    mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down { self.mac.focused = "other" } }
    let deleted = error { try self.set("field", "", .event) }
    XCTAssertEqual(deleted?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(deleted?.extra["combos_sent"] as? Int, 1)
    XCTAssertEqual(deleted?.detail, "the keys were sent and the field reads as it did before: the text went somewhere else or was dropped; read the window before typing again"
                     + "; what the field holds was selected first through the field itself, and may still be selected")
    // A paste that was pressed, under auto, after a Select All in the menu.
    setUp()
    mac.ignoreSetValue = true
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.focused = "field"
    selectAllInTheMenu()
    mac.onPaste = { _ in "Edit > Paste" }
    let pasted = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(pasted?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(pasted?.extra["fallback"] as? String, "paste")
    XCTAssertEqual(pasted?.detail, "Edit > Paste was pressed and the field reads as it did before: the text went somewhere else or was not taken; "
                     + "read the window, and send it again with method event only if the text is nowhere in it"
                     + "; Select All was pressed first, so what it selected was replaced by what followed or is still selected")
    XCTAssertTrue(mac.posted.isEmpty, "no key followed the paste")
  }

  func testAFieldsOwnSelectionIsNotWrittenWhereSelectAllCanBePressedOrTheWindowIsInFront() throws {
    // With a Select All in the menu it is pressed, as before.
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    selectAllInTheMenu()
    takesItsOwnSelection()
    keysLand { "field" }
    XCTAssertEqual(try set("field", "Pier 9", .event)["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("menu Edit > Select All"))
    XCTAssertFalse(mac.log.contains("select-whole field"))
    // In front with no such menu item the key itself goes, as before.
    setUp()
    try foregroundLease()
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.setResult = .unsupported("AXValue is not settable")   // so that the keys carry the value
    takesItsOwnSelection()
    keysLand { "field" }
    let r = try set("field", "Pier 9", .foreground)
    XCTAssertEqual(r["method_used"] as? String, "foreground")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "Pier 9")
    XCTAssertFalse(mac.log.contains("select-whole field"))
  }

  func testSelectAllIsFollowedOnlyWhereItIsKnownToHaveSelectedTheField() throws {
    selectAllInTheMenu()
    keysLand { "other" }   // the keyboard is in another field, and the app does not say so
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.focused = nil
    // A field that does not say what is selected in it could not show that a Select All reached it: none is pressed.
    mac.selectionCovered = { _ in nil }
    let silent = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(silent?.code, .failed)
    XCTAssertEqual(silent?.retryable, false)
    XCTAssertEqual(silent?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertTrue(silent?.detail.contains("no Select All was pressed and nothing was typed; click") == true, silent?.detail ?? "")
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"))
    XCTAssertTrue(mac.posted.isEmpty)
    // One that does say, and does not show the whole of its text selected after the Select All, was not reached.
    mac.selectionCovered = { _ in false }
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "a Select All went: the window is read before anything more is sent")
    XCTAssertEqual(e?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertFalse(e?.detail.contains("Pier 9") ?? true)
    XCTAssertEqual(mac.log.filter { $0 == "menu Edit > Select All" }.count, 1)
    XCTAssertTrue(mac.posted.isEmpty, "nothing followed the Select All")
    XCTAssertEqual(mac.values["other"], "Ada", "what the keyboard was on is as it was")
    // Emptying a field is Select All and Delete, under the same rule.
    let cleared = error { try self.set("field", "", .event) }
    XCTAssertEqual(cleared?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertTrue(mac.posted.isEmpty)
    // A field whose selection the Select All changed to the whole of its text has the keyboard, whatever the app
    // names.
    keysLand { "field" }
    mac.selectionCovered = nil; mac.allSelected = false
    XCTAssertEqual(try set("field", "Pier 9", .event)["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "Pier 9")
    XCTAssertEqual(try set("field", "", .event)["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "")
    // So does one the app names as its focus, before the Select All and after it, and its selection is not asked for.
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.selectionCovered = { _ in nil }
    mac.log = []
    XCTAssertEqual(try set("field", "Pier 9", .event)["effect"] as? String, "changed")
    XCTAssertFalse(mac.log.contains("selection? field"))
  }

  func testAFieldThatReportedItsTextSelectedBeforehandIsNotTakenToHaveBeenReached() throws {
    // The field kept a whole selection from before, as a web input does once it has lost the page's focus, and
    // the keyboard is in another field that the app does not name. That the field reports the whole of its text
    // selected after a Select All would show nothing then.
    selectAllInTheMenu()
    keysLand { "other" }
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.focused = nil
    mac.selectionCovered = { _ in true }   // and its caret cannot be moved (the fake refuses the write)
    let kept = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(kept?.code, .failed)
    XCTAssertEqual(kept?.retryable, false)
    XCTAssertEqual(kept?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"), "no Select All goes where its effect could not be told")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"])
    // Its caret is put at the end first, so the selection is the Select All's to make again. One that goes to the
    // other field leaves this one as it is, and nothing is typed.
    var collapsed = false
    mac.onCaretToEnd = { _ in collapsed = true; return true }
    mac.selectionCovered = { _ in !collapsed }
    let missed = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(missed?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertEqual(missed?.retryable, false)
    XCTAssertEqual(mac.log.filter { $0 == "menu Edit > Select All" }.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"])
    // And where the Select All does reach it, it is replaced.
    keysLand { "field" }
    mac.selectionCovered = nil; mac.allSelected = true
    mac.log = []
    XCTAssertEqual(try set("field", "Pier 9", .event)["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("caret-to-end field"))
    XCTAssertEqual(mac.values, ["field": "Pier 9", "other": "Ada"])
  }

  /// The same on every keyboard way. The keyboard is in a document beside the field, which the app does not name,
  /// and the field reports the whole of its text selected whatever is pressed. A Select All would go to the
  /// document, and the paste, the keys or the Delete after it would replace all the document holds.
  func testASelectionLeftInTheFieldLetsNoKeyboardWayThroughToTheDocumentBesideIt() throws {
    let ways: [(name: String, target: String, text: String, method: InputMethod, namesGroup: Bool, ignored: Bool)] = [
      ("the app names the group both are in", "field", "Pier 9", .event, true, false),
      ("the keys repair a write that was ignored", "field", "Pier 9", .auto, false, true),
      ("an empty text, which sends Delete", "field", "", .event, false, false),
      ("in front, after a write that was ignored", "field", "Pier 9", .foreground, false, true),
      ("a stepper's field", "seats", "12", .auto, false, true),
    ]
    for way in ways {
      setUp()
      mac.nodes["doc"] = NodeInfo(role: "AXTextArea", label: "Logbook", value: "", frame: CGRect(x: 150, y: 300, width: 300, height: 90))
      mac.nodes["group"] = NodeInfo(role: "AXGroup", label: "Form")
      mac.parents = ["field": "group", "seats": "group", "doc": "group"]
      mac.values = ["field": "Ferry ticket", "seats": "3", "doc": "Monday: calm sea"]
      mac.focused = way.namesGroup ? "group" : nil
      mac.ignoreSetValue = way.ignored
      mac.selectionCovered = { $0 == way.target }   // left from earlier; the fake refuses the caret write
      selectAllInTheMenu()
      keysLand { "doc" }
      mac.onPaste = { [unowned self] text in self.mac.values["doc"] = text; return "Edit > Paste" }
      if way.method == .foreground { try foregroundLease() }
      let e = error { try self.set(way.target, way.text, way.method) }
      XCTAssertEqual(e?.code, .failed, way.name)
      XCTAssertEqual(e?.retryable, false, way.name)
      XCTAssertEqual(e?.extra["reason"] as? String, "selection_unconfirmed", way.name)
      XCTAssertTrue(e?.detail.contains("reported its text selected before any Select All") == true, "\(way.name): \(e?.detail ?? "nothing was refused")")
      XCTAssertFalse(mac.log.contains("menu Edit > Select All"), "no Select All: \(way.name)")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") }, "no paste: \(way.name)")
      XCTAssertTrue(mac.posted.isEmpty, "no key and no Delete: \(way.name)")
      XCTAssertEqual(mac.values["doc"], "Monday: calm sea", way.name)
    }
  }

  func testASelectAllThatMovesTheFocusIsNotFollowedByAnything() {
    // The app names the field, and pressing Edit > Select All moves its focus, as a menu press can.
    selectAllInTheMenu()
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.focused = "field"
    mac.onMenuPress = { [unowned self] _ in self.mac.focused = "other" }
    keysLand { [unowned self] in self.mac.focused }
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertTrue(e?.detail.hasPrefix("after Select All Target has its keyboard focus on \(AXTree.shortRole("AXTextField")) \"Name\"") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty, "the keys would have replaced what the other field holds")
    XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"])
    // An app that names nothing afterwards no longer shows that the field has the keyboard.
    mac.focused = "field"
    mac.onMenuPress = { [unowned self] _ in self.mac.focused = nil }
    let unnamed = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(unnamed?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertEqual(unnamed?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"])
  }

  /// A Select All that was pressed is a key that went, by its menu item as by the key itself, and a refusal after
  /// it names it (`combos_sent`): what it selected is selected wherever the keyboard was, and the next key there
  /// would replace it. A host ends an intent and a batch at that count. One that was not pressed is not counted,
  /// and an act that worked carries no count.
  func testARefusalAfterASelectAllPressedInTheMenuNamesTheKeyThatWent() throws {
    selectAllInTheMenu()
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    let presses = { [unowned self] in self.mac.log.filter { $0 == "menu Edit > Select All" }.count }
    // The app does not name the field, and the field does not show its text selected afterwards.
    mac.focused = nil
    mac.selectionCovered = { _ in false }
    let unshown = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(unshown?.extra["reason"] as? String, "selection_unconfirmed")
    XCTAssertTrue(unshown?.detail.contains("did not show its text selected after Select All") == true, unshown?.detail ?? "nothing was refused")
    XCTAssertEqual(presses(), 1)
    XCTAssertEqual(unshown?.extra["combos_sent"] as? Int, 1, "the Select All went, and the refusal says so")
    XCTAssertNil(unshown?.extra["typed_chars"], "none of the text did")
    // The same where the keys are the repair of a write the field ignored.
    mac.ignoreSetValue = true
    let repair = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(repair?.extra["reason"] as? String, "selection_unconfirmed", repair?.detail ?? "nothing was refused")
    XCTAssertEqual(repair?.retryable, false)
    XCTAssertEqual(presses(), 2)
    XCTAssertEqual(repair?.extra["combos_sent"] as? Int, 1)
    mac.ignoreSetValue = false
    // The press moved the app's focus to another field, or left the app naming none.
    mac.selectionCovered = nil
    for after in ["other", nil] as [String?] {
      mac.focused = "field"
      mac.onMenuPress = { [unowned self] _ in self.mac.focused = after }
      let moved = error { try self.set("field", "Pier 9", .event) }
      XCTAssertEqual(moved?.extra["reason"] as? String, "selection_unconfirmed", moved?.detail ?? "nothing was refused")
      XCTAssertEqual(moved?.extra["combos_sent"] as? Int, 1, after ?? "the app names nothing")
    }
    mac.onMenuPress = nil
    XCTAssertTrue(mac.posted.isEmpty, "nothing followed any of them")
    // Keys that followed it and do not show in the field: the Select All and the characters are both named.
    mac.focused = "field"
    let unseen = error { try self.set("field", "Pier 9", .event) }   // the app takes no key
    XCTAssertEqual(unseen?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(unseen?.extra["combos_sent"] as? Int, 1)
    XCTAssertEqual(unseen?.extra["typed_chars"] as? Int, 6)

    // No Select All was pressed, so there is none to name: the field does not say what is selected in it, it kept a
    // selection from before, or the app has none to press behind another app.
    mac.posted = []
    mac.focused = nil
    let before = presses()
    for (covered, name) in [(nil, "a field that reports no selection"), (true, "a field that kept its selection")] as [(Bool?, String)] {
      mac.selectionCovered = { _ in covered }
      let e = error { try self.set("field", "Pier 9", .event) }
      XCTAssertEqual(e?.extra["reason"] as? String, "selection_unconfirmed", name)
      XCTAssertNil(e?.extra["combos_sent"], name)
    }
    XCTAssertEqual(presses(), before)
    mac.menu = []
    mac.selectionCovered = { _ in false }
    let absent = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(absent?.code, .needsForeground, "still the refusal that the foreground gets around, not a keyboard that left")
    XCTAssertEqual(absent?.retryable, true)
    XCTAssertNil(absent?.extra["combos_sent"])
    XCTAssertTrue(mac.posted.isEmpty)

    // A Select All that was followed by the text, which the field then holds, is part of an act that worked.
    selectAllInTheMenu()
    mac.focused = "field"
    mac.selectionCovered = nil
    keysLand { "field" }
    let r = try set("field", "Pier 9", .event)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["combos_sent"])
    XCTAssertEqual(mac.values["field"], "Pier 9")

    // In front, where no menu lists it, Select All goes as the key itself, which was counted before: once.
    try foregroundLease()
    mac.menu = []
    mac.onPost = nil
    mac.values["field"] = "Ferry ticket"
    mac.focused = nil
    mac.setResult = .unsupported("AXValue is not settable")
    mac.selectionCovered = { _ in false }
    let front = error { try self.set("field", "Pier 9", .foreground) }
    XCTAssertEqual(front?.extra["reason"] as? String, "selection_unconfirmed", front?.detail ?? "nothing was refused")
    XCTAssertEqual(front?.extra["combos_sent"] as? Int, 1)
    // And where a menu does list it, the press is the one count.
    selectAllInTheMenu()
    let listed = error { try self.set("field", "Pier 9", .foreground) }
    XCTAssertEqual(listed?.extra["reason"] as? String, "selection_unconfirmed", listed?.detail ?? "nothing was refused")
    XCTAssertEqual(listed?.extra["combos_sent"] as? Int, 1)
  }

  func testAnEmptyFieldAskedToBeEmptyGetsNoKey() throws {
    mac.values["field"] = ""
    mac.stateOmitsValue = ["field"]   // what it held could not be read before the act; at the keys it reads as empty
    keysLand { "other" }
    mac.values["other"] = "Ada"
    let r = try set("field", "", .event)
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertTrue(mac.posted.isEmpty, "a Delete with nothing selected would land wherever the keyboard is")
    XCTAssertEqual(mac.values["other"], "Ada")
  }

  func testInFrontAValueThatIsNotSettableGoesByKeys() throws {
    try foregroundLease()
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.setResult = .unsupported("AXValue is not settable")
    keysLand { "field" }
    let r = try set("field", "Pier 9", .foreground)
    XCTAssertEqual(r["method_used"] as? String, "foreground")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "Pier 9", "Select All went as a key, since no menu lists it")
    XCTAssertTrue(mac.log.contains("fg-event"))
    XCTAssertFalse(mac.log.contains("event"), "nothing was posted to a background window")
    // In the background the same refusal stands as before: nothing is typed behind it.
    mac.values["field"] = "Ferry ticket"
    mac.posted = []
    let e = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testInFrontTheAccessibilityWriteStillGoesFirst() throws {
    try foregroundLease()
    mac.values["field"] = "Ferry ticket"
    let r = try set("field", "Pier 9", .foreground)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(writes, ["set field Pier 9"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") }, "a write that holds brings nothing forward")
  }

  func testAnIgnoredWriteDoesNotMakeAFocusClickRetryable() {
    mac.ignoreSetValue = true
    mac.values = ["field": "", "other": "Ada"]
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] event in
      if case .mouse(.up, _, _, _, _, _) = event { self.mac.focusUnread = true }
    }
    let e = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(keysPosted, "")
  }

  func testAPasteThatMovesFocusDoesNotRepairBySelection() {
    mac.ignoreSetValue = true
    mac.values = ["field": ""]
    mac.focused = "field"
    mac.onPaste = { [unowned self] _ in
      self.mac.values["field"] = "Pier"
      self.mac.focused = "other"
      self.mac.selectionResult = .ok
      return "Edit > Paste"
    }
    let e = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(mac.values["field"], "Pier")
  }

  /// The keys of a value need the keyboard in the field first. In a page of a WebKit browser that is not in front a
  /// focus written for that brings the browser forward (TypeArrivesTests), so the keys do not start there: no
  /// focus write, no click, no Select All and no key. Sent by keys alone it is refused with the reason. As the
  /// repair of a write the page ignored, the refusal says that the write went and why the keys could not follow.
  /// Either may be sent again with the window in front. A field the app names already gets the keys where it is.
  func testTheKeysOfAValueWriteNoFocusIntoAWebKitPageThatIsNotInFront() throws {
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\""
    let gate = "\(field) does not have the keyboard, and a keyboard focus written to an element of this page from the background brings Target to the front, "
      + "so it was not written and no key was sent; retry with method foreground"
    func untouched(_ what: String) {
      XCTAssertFalse(mac.log.contains("focus field"), "\(what): no focus was written")
      XCTAssertFalse(mac.log.contains("menu Edit > Select All"), what)
      XCTAssertTrue(mac.posted.isEmpty, "\(what): no key and no click went")
      XCTAssertEqual(mac.front, 100, "\(what): the app that was in front still is")
    }
    page(focus: "other", pressMoves: false)
    mac.stealFocusOnFocus = true
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]   // it could be clicked
    selectAllInTheMenu()
    keysLand { [unowned self] in self.mac.focused }
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.retryable, true, "nothing was sent")
    XCTAssertEqual(e?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(e?.detail, gate)
    untouched("by keys alone")
    XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"])

    // As a repair: the page takes the write nowhere, and the keys that would follow are held back the same way.
    setUp()
    page(focus: nil, pressMoves: false)
    mac.stealFocusOnFocus = true
    mac.writesLandIn = { _ in nil }
    mac.values = ["field": "Ferry ticket"]
    selectAllInTheMenu()
    mac.onPaste = { _ in "Edit > Paste" }
    keysLand { [unowned self] in self.mac.focused }
    let repair = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(repair?.code, .needsForeground)
    XCTAssertEqual(repair?.retryable, true, "the write is one that may be sent again, and nothing else went")
    XCTAssertEqual(repair?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(repair?.detail, "\(field) did not take the accessibility write, and it could not be typed instead: \(gate)")
    untouched("as a repair")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") })
    XCTAssertEqual(mac.values, ["field": "Ferry ticket"])

    // A field the app names already has the keyboard: nothing is written for it, and the value goes by keys.
    setUp()
    page(focus: "field")
    mac.stealFocusOnFocus = true
    mac.values = ["field": "Ferry ticket"]
    selectAllInTheMenu()
    keysLand { [unowned self] in self.mac.focused }
    let r = try set("field", "Pier 9", .event)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "Pier 9")
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.front, 100)
  }

  /// Where the two stops meet. In a page of a WebKit browser that is not in front the field's focus is not written,
  /// and the refusal for that names method foreground beside a click on the field. With a password field holding
  /// the page's keyboard the foreground is no sure way on for a value: there the write comes first, and it is
  /// stopped for the same password field where that keeps the keyboard past the field's press, as it does on this
  /// page. So the keys stop as they do in front, with the refusal that names the click alone.
  func testBehindAPasswordFieldThatHasTheKeyboardOfAWebKitPageStopsTheKeysOfAValueAndNamesTheClick() throws {
    let field = "\(AXTree.shortRole("AXTextField")) \"Cabin note\""
    func behind(focus: String?) {
      setUp()
      page(focus: focus, pressMoves: false)
      mac.stealFocusOnFocus = true
      mac.values = ["field": "Ferry ticket", "other": "Ada"]
      mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]   // it could be clicked
      selectAllInTheMenu()
      keysLand { [unowned self] in self.mac.focused }
    }
    func untouched(_ what: String) {
      XCTAssertFalse(mac.log.contains("focus field"), "\(what): no focus was written")
      XCTAssertFalse(mac.log.contains("menu Edit > Select All"), what)
      XCTAssertTrue(mac.posted.isEmpty, "\(what): no key and no click went")
      XCTAssertEqual(mac.front, 100, "\(what): the app that was in front still is")
      XCTAssertEqual(mac.values, ["field": "Ferry ticket", "other": "Ada"], what)
    }
    behind(focus: "pw")
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false, "the same call would find the keyboard there again")
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.detail, "Target has its keyboard focus in a password field, where the keys of a value for \(field) would go; nothing was typed. Click \(field) first, then send the value again")
    XCTAssertFalse(e?.detail.contains("foreground") ?? true, "the way that is stopped for the same field is not named")
    XCTAssertFalse(e?.detail.contains("Passphrase") ?? true, "the password field is called that and nothing else")
    XCTAssertNil(e?.extra["focus_click"])
    untouched("a password field has the keyboard")
    // The way the other refusal names is stopped for the same field, with the window in front too.
    try foregroundLease()
    let front = error { try self.set("field", "Pier 9", .foreground) }
    XCTAssertEqual(front?.code, .failed)
    XCTAssertEqual(front?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)

    // What is not that stop keeps the refusal it had, which may be sent again in front: another field of the page
    // that has the keyboard, a page that names no focus, and a password field in another window of the app.
    let others: [(what: String, make: (FakeMac) -> Void)] = [
      ("another field has the keyboard", { _ in }),
      ("the app names no focus", { $0.focused = nil }),
      ("a password field in another window of the app", { $0.focused = "pw"; $0.elementWindows["pw"] = 8 }),
    ]
    for c in others {
      behind(focus: "other")
      c.make(mac)
      let gate = error { try self.set("field", "Pier 9", .event) }
      XCTAssertEqual(gate?.code, .needsForeground, c.what)
      XCTAssertEqual(gate?.retryable, true, c.what)
      XCTAssertEqual(gate?.extra["reason"] as? String, "takes_front", c.what)
      XCTAssertTrue(gate?.detail.hasSuffix("retry with method foreground") == true, "\(c.what): \(gate?.detail ?? "")")
      untouched(c.what)
    }

    // A repair keeps its own refusal too, which says that a write went before the keys were tried: the page takes
    // the field's press, takes the write nowhere and puts its focus in its password field as it does.
    setUp()
    page(focus: "other")
    mac.stealFocusOnFocus = true
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    selectAllInTheMenu()
    keysLand { [unowned self] in self.mac.focused }
    mac.writesLandIn = { [unowned self] _ in self.mac.focused = "pw"; return nil }
    let repair = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(repair?.code, .needsForeground)
    XCTAssertEqual(repair?.extra["reason"] as? String, "takes_front")
    XCTAssertTrue(repair?.detail.hasPrefix("\(field) did not take the accessibility write, and it could not be typed instead: ") == true, repair?.detail ?? "")
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAPasteThatDoesNotShowIsAMissAndNoKeyFollowsIt() {
    mac.ignoreSetValue = true
    mac.values = ["field": "Ferry ticket", "area": "Draft"]
    mac.webArea = ["area"]   // a text area in a page gets the write first, then the keyboard
    mac.listed["area"] = ["ChromeAXNodeId"]   // a Chromium page, which takes a keyboard focus where it is
    selectAllInTheMenu()
    mac.onPaste = { _ in "Edit > Paste" }   // pressed, and the field does not show it
    keysLand { "field" }                    // keys would land, if any were sent
    let e = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.extra["fallback"] as? String, "paste")
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertTrue(e?.detail.hasPrefix("Edit > Paste was pressed and the field reads as it did before") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.contains("method event") == true, "the reply names the way that does not paste: \(e?.detail ?? "")")
    XCTAssertTrue(e?.detail.hasSuffix("; Select All was pressed first, so what it selected was replaced by what followed or is still selected") == true, "and the Select All that went before it: \(e?.detail ?? "")")
    XCTAssertFalse(e?.detail.contains("Pier 9") ?? true)
    XCTAssertTrue(mac.posted.isEmpty, "no key followed the paste")
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
    XCTAssertEqual(mac.log.filter { $0 == "menu Edit > Select All" }.count, 1, "nothing was selected again for keys")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("paste ") }.count, 1)
    // A text view need not show what is pasted into it: the text may be there, and the reply says only that.
    mac.log = []
    keysLand { "area" }
    let view = error { try self.set("area", "Boarding at nine") }
    XCTAssertEqual(view?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(view?.extra["fallback"] as? String, "paste")
    XCTAssertEqual(view?.retryable, false)
    XCTAssertTrue(view?.detail.contains("not every control shows what is pasted into it") == true, view?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
    // No paste was pressed (the pasteboard was busy, or the app has no Paste to press): the keys carry the text.
    mac.onPaste = { _ in nil }
    mac.log = []
    keysLand { "field" }
    let typed = try? set("field", "Pier 9")
    XCTAssertEqual(typed?["method_used"] as? String, "event")
    XCTAssertEqual(typed?["fallback"] as? String, "events")
    XCTAssertNil(typed?["menu_item"])
    XCTAssertEqual(mac.values["field"], "Pier 9")
    XCTAssertEqual(keysPosted, "Pier 9")
  }

  /// A code editor's text area can keep its text out of its accessibility value: the value reads empty whatever
  /// the document holds, and a value write is acknowledged and shows nowhere. Nothing is selected for a field that
  /// reads empty, so the paste goes in beside what is there, and it is the last thing sent. A Select All and the
  /// keys after it would replace the document, and a Select All alone would leave all of it selected for whatever
  /// key comes next.
  func testAPasteIntoAnEditorThatShowsNothingIsTheLastThingSent() {
    let shapes: [(named: String?, inPage: Bool)] = [("area", true), ("web", true), (nil, true), ("area", false)]
    for shape in shapes {
      setUp()
      // What the editor really holds, and whether all of it is selected. A key or a paste replaces what is selected.
      // The only menu item here is Select All, so one pressed since the last look has selected the document.
      var document = "let a = 1; let b = 2", selected = false, seen = 0
      func look() { if mac.menuPresses > seen { selected = true; seen = mac.menuPresses } }
      func put(_ s: String) { look(); if selected { document = "" }; selected = false; document += s }
      mac.nodes["web"] = NodeInfo(role: "AXWebArea", label: "Editor")
      mac.parents = ["area": "web"]
      // The page is a Chromium one, which takes a keyboard focus where it is. A WebKit page that is not in front
      // gets none written: testTheKeysOfAValueWriteNoFocusIntoAWebKitPageThatIsNotInFront.
      if shape.inPage { mac.webArea = ["area"]; mac.elementWindows = ["area": 7, "web": 7]; mac.listed["area"] = ["ChromeAXNodeId"] }
      mac.values["area"] = ""
      mac.ignoreSetValue = true
      mac.focused = shape.named
      if shape.named == "area" { mac.states["area"] = AXState(focused: true) }
      selectAllInTheMenu()
      mac.onPaste = { text in put(text); return "Edit > Paste" }
      mac.onPost = { e in
        guard case .key(let k) = e, k.down else { return }
        if k.flags.contains(.maskCommand) { if k.keyCode == 0 { selected = true }; return }
        if let s = k.unicode { put(s) }
      }
      let what = "the app names \(shape.named ?? "nothing"), \(shape.inPage ? "in a page" : "outside web content")"
      let e = error { try self.set("area", "Pier 9") }
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", what)
      XCTAssertEqual(e?.extra["fallback"] as? String, "paste", "the refusal names the paste: \(what)")
      XCTAssertEqual(e?.detail, "Edit > Paste was pressed and \(AXTree.shortRole("AXTextArea")) \"Notes\" reads as it did before; not every control shows what is pasted into it, so read the window before sending anything more", what)
      XCTAssertTrue(mac.posted.isEmpty, "no key follows the paste: \(what)")
      XCTAssertFalse(mac.log.contains("menu Edit > Select All"), "and no Select All: \(what)")
      look()
      XCTAssertFalse(selected, "nothing is left selected: \(what)")
      XCTAssertEqual(document, "let a = 1; let b = 2Pier 9", "the paste went in once, beside what was there: \(what)")
      // The caller reads the window, finds nothing it can read there, and sends the value by keys. Nothing was left
      // selected for them to replace.
      let again = error { try self.set("area", "Pier 9", .event) }
      XCTAssertEqual(again?.extra["reason"] as? String, "delivery_unknown", what)
      XCTAssertTrue(document.hasPrefix("let a = 1; let b = 2"), "the document keeps its own text (\(document)): \(what)")
    }
  }

  func testAnAppThatDoesNotSayWhichWindowHasItsKeyboardGetsNoClickForAValueByKeys() {
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.keyWindow = nil   // the read fails, and nothing else says which window the keys reach
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]   // the field could be clicked
    selectAllInTheMenu()
    keysLand { "field" }
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.retryable, true, "nothing was sent")
    XCTAssertNil(e?.extra["focus_click"])
    XCTAssertTrue(mac.posted.isEmpty, "no click and no key")
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
  }

  func testAClickForAValueByKeysThatLeavesTheWindowNotKeyIsSaidInTheRefusal() {
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.keyWindow = 8   // the app names another window, and the click does not change that
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    selectAllInTheMenu()
    keysLand { "field" }
    let e = error { try self.set("field", "Pier 9", .event) }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.retryable, false, "a click is input: the same call is not one to send again unread")
    XCTAssertEqual(e?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere", "the click was seen to change nothing")
    XCTAssertTrue(e?.detail.hasSuffix("; the field was clicked once, so read the window first") == true, e?.detail ?? "")
    XCTAssertEqual(keysPosted, "")
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"))
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
  }

  func testKeysForAValueThatWentToAnotherElementAndCameBackAreNotRepaired() {
    // The write is ignored and the keys carry the value. The keyboard leaves the field while they go and is back
    // by the read: the field holds part of the text and the other field the rest. Writing the whole text over the
    // field then would leave that rest where it is, under ok.
    mac.ignoreSetValue = true
    mac.values = ["field": "", "other": ""]
    mac.focused = "field"
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      self.mac.selectionResult = .ok   // from here the field would take a whole-text write through its selection
      self.mac.values[downs <= 3 ? "field" : "other", default: ""] += s
      if downs == 3 { self.mac.focused = "other" }
      if downs == 9 { self.mac.focused = "field" }   // back with the last key
    }
    let e = error { try self.set("field", "Aft cabin") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertTrue(e?.detail.contains("had its keyboard focus on \(AXTree.shortRole("AXTextField")) \"Name\" while the text was typed") == true, e?.detail ?? "nothing was refused")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") }.count, 1, "the try before the keys, and none after them")
    XCTAssertEqual(mac.values, ["field": "Aft", "other": " cabin"])
  }

  func testARepairThatCannotStartSaysTheWriteWasIgnoredAndCanBeSentAgain() {
    mac.ignoreSetValue = true
    mac.values["field"] = "Ferry ticket"
    // No Select All in the menu: the keys cannot replace what is there in the background.
    let e = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.extra["reason"] as? String, "no_select_all", "the reason is what stopped the keys, as for any other stop")
    XCTAssertTrue(e?.detail.contains("did not take the accessibility write, and it could not be typed instead") == true, e?.detail ?? "")
    XCTAssertFalse(e?.detail.contains("Pier 9") ?? true)
    XCTAssertTrue(mac.posted.isEmpty)
    // The app's key window is another one: the keys are not tried, and nothing is clicked for a repair.
    mac.keyWindow = 8
    selectAllInTheMenu()
    mac.log = []
    let other = error { try self.set("field", "Pier 9") }
    XCTAssertEqual(other?.code, .needsForeground)
    XCTAssertEqual(other?.retryable, true)
    XCTAssertFalse(mac.log.contains("menu Edit > Select All"))
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testWithConfirmAnIgnoredWriteSubmitsNothing() {
    mac.ignoreSetValue = true
    mac.values["field"] = "Ferry ticket"
    mac.nodes["field"]!.actions = ["AXConfirm"]
    let e = error { try self.set("field", "Pier 9", confirm: true) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertTrue(e?.detail.contains("nothing was submitted") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains("perform field AXConfirm"))
  }

  /// A field that does not hold the text when it is to be submitted is refused with what went before it, so that a
  /// caller knows what it may do next without reading the words.
  func testARefusedSubmitNamesWhatWentBeforeIt() {
    mac.nodes["field"]!.actions = ["AXPress", "AXConfirm"]
    // Nothing but the accessibility write went, and the field reads as it did before: another way may put the
    // text there. Under ax, as an intent's first route sends it, and under auto, where the keys could not start.
    for method in [InputMethod.ax, .auto] {
      mac.ignoreSetValue = true
      mac.values["field"] = "Ferry ticket"
      let e = error { try self.set("field", "Pier 9", method, confirm: true) }
      XCTAssertEqual(e?.code, .failed, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "write_ignored", "\(method): \(e?.detail ?? "nothing was refused")")
      XCTAssertEqual(e?.retryable, false, "the same call would be ignored again")
      XCTAssertTrue(e?.detail.hasPrefix("the field did not accept the text; nothing was submitted") == true, "the words an older host reads: \(e?.detail ?? "")")
      XCTAssertNil(e?.extra["typed_chars"])
      XCTAssertFalse(e?.detail.contains("Pier 9") ?? true)
    }
    XCTAssertFalse(mac.log.contains("perform field AXConfirm"))
    XCTAssertTrue(mac.posted.isEmpty)
    // A field that took the write in another form changed: the write arrived, so no reason says that it did not,
    // and the refusal is as it was.
    mac.ignoreSetValue = false
    mac.firstKindLeaves["field"] = "Pier 9 (east)"
    let other = error { try self.set("field", "Pier 9", .ax, confirm: true) }
    XCTAssertEqual(other?.code, .failed)
    XCTAssertNil(other?.extra["reason"], other?.detail ?? "nothing was refused")
    XCTAssertEqual(other?.retryable, false)
    XCTAssertEqual(other?.detail, "the field did not accept the text; nothing was submitted")
    XCTAssertEqual(mac.values["field"], "Pier 9 (east)")
    mac.firstKindLeaves = [:]
    // In a web page the field is pressed for the page's focus before the write. The refusal still says so. The
    // window is in front: behind others a value that is to be submitted is not written into such a page at all.
    // It is in front from the start of a run of its own. After the acts above, an app that comes forward is taken
    // for one that an act brought forward, and is sent back.
    setUp()
    mac.nodes["field"]!.actions = ["AXPress", "AXConfirm"]
    mac.front = 200
    mac.values["field"] = "Ferry ticket"
    page(focus: nil)
    mac.writesLandIn = { _ in nil }   // the page takes the write and puts it nowhere
    let pressed = error { try self.set("field", "Pier 9", .ax, confirm: true) }
    XCTAssertEqual(pressed?.extra["reason"] as? String, "write_ignored", pressed?.detail ?? "nothing was refused")
    XCTAssertEqual(pressed?.extra["focus_press"] as? Bool, true)
    XCTAssertTrue(mac.log.contains("perform field AXPress"))
    XCTAssertFalse(mac.log.contains("perform field AXConfirm"))
    // Keys or a paste that went and do not show: the text may be somewhere, and nothing sends it again. The
    // refusal is built from what went, whatever the field reads.
    let info = mac.nodes["field"]!
    let keys = Runner<FakeMac>.notSubmitted(info, before: "Ferry ticket", now: "Ferry ticket", wanted: "Pier 9", keysWent: true, pressed: false, clicked: true)
    XCTAssertEqual(keys.code, .failed)
    XCTAssertEqual(keys.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(keys.retryable, false)
    XCTAssertEqual(keys.extra["focus_click"] as? Bool, true)
    XCTAssertNil(keys.extra["focus_press"])
    XCTAssertTrue(keys.detail.hasPrefix("the field did not accept the text; nothing was submitted: keys or a paste were sent for it"), keys.detail)
    // What the field held before is not known: nothing shows that the write left it alone.
    let unknown = Runner<FakeMac>.notSubmitted(info, before: nil, now: "Ferry ticket", wanted: "Pier 9", keysWent: false, pressed: false, clicked: false)
    XCTAssertNil(unknown.extra["reason"])
    XCTAssertNil(unknown.retryable)
  }

  func testMethodEventWithConfirmTypesThenSubmits() throws {
    mac.values["field"] = "Ferry ticket"
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.focused = "field"
    selectAllInTheMenu()
    keysLand { "field" }
    let r = try set("field", "Pier 9", .event, confirm: true)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["confirmed"] as? String, "ax_confirm")
    XCTAssertEqual(mac.values["field"], "Pier 9")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") })
  }

  // MARK: 8. a password field

  /// A page can turn a text field into a password field as it takes the focus. It was read as a text field, and
  /// named as one.
  private func turnsIntoAPasswordField(_ e: String) {
    mac.nodes[e]!.subrole = "AXSecureTextField"
  }

  func testAFieldThatBecomesAPasswordFieldWhenItTakesTheKeyboardGetsNoKeyAndNoPaste() {
    let cases: [(what: String, method: InputMethod, holds: String, ignoresTheWrite: Bool)] = [
      ("keys into an empty field", .event, "", false),
      ("keys over what the field holds", .event, "Ferry ticket", false),
      ("the keyboard after a write the field ignored", .auto, "", true),
      ("the same over what the field holds", .auto, "Ferry ticket", true),
    ]
    for c in cases {
      setUp()
      mac.values = ["field": c.holds, "other": "Ada"]
      mac.focused = "other"
      mac.ignoreSetValue = c.ignoresTheWrite
      selectAllInTheMenu()
      mac.onPaste = { _ in "Edit > Paste" }
      keysLand { "field" }
      mac.onFocus = { [unowned self] e in
        guard e == "field" else { return }
        self.turnsIntoAPasswordField("field")
        self.mac.focused = "field"
      }
      let e = error { try self.set("field", "Pier 9", c.method) }
      XCTAssertEqual(e?.code, .failed, c.what)
      XCTAssertEqual(e?.retryable, false, c.what)
      XCTAssertEqual(e?.extra["reason"] as? String, "secure_field", c.what)
      XCTAssertEqual(e?.detail, "the field became a password field when it took the keyboard, so nothing was typed into it. Read the window again, and send this again only if it is meant for a password field", c.what)
      XCTAssertNil(e?.extra["typed_chars"], c.what)
      XCTAssertTrue(mac.posted.isEmpty, "\(c.what): no key went")
      XCTAssertEqual(mac.menuPresses, 0, "\(c.what): no Select All was pressed")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") }, "\(c.what): nothing was put on the pasteboard")
      XCTAssertFalse(mac.log.contains { $0 == "selection? field" }, "\(c.what): its selection was not asked for")
      XCTAssertEqual(mac.values["field"], c.holds, c.what)
    }
  }

  func testAFieldThatBecomesAPasswordFieldWhenItIsPressedInAPageIsNotWrittenTo() {
    for method in [InputMethod.ax, .auto] {
      setUp()
      page(focus: "other")
      mac.values = ["field": "", "other": "Ada"]
      selectAllInTheMenu()
      mac.onPaste = { _ in "Edit > Paste" }
      let moves = mac.onPress
      mac.onPress = { [unowned self] e in moves?(e); if e == "field" { self.turnsIntoAPasswordField("field") } }
      let e = error { try self.set("field", "Pier 9", method) }
      XCTAssertEqual(e?.code, .failed, "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "secure_field", "\(method)")
      XCTAssertEqual(e?.extra["focus_press"] as? Bool, true, "\(method)")
      XCTAssertEqual(e?.detail, "the field became a password field when it was pressed for the page's focus, so nothing was written to it. Read the window again, and send this again only if it is meant for a password field", "\(method)")
      XCTAssertFalse(e?.detail.contains("Cabin note") ?? true, "it is not named by the label it had")
      XCTAssertEqual(writes, ["perform field AXPress"], "\(method): the press went, and nothing was written, pasted or typed")
      XCTAssertTrue(mac.posted.isEmpty, "\(method)")
      XCTAssertEqual(mac.values["field"], "", "\(method)")
    }
  }

  func testAPasswordFieldKeepsItsOneWriteAndIsNeverReadPressedPastedOrTyped() throws {
    mac.webArea = ["pw", "other"]
    mac.elementWindows = ["pw": 7, "other": 7]
    // The page's focus is on the password field. With it on another field the secret would go there, and that is
    // refused before anything is written: section 9.
    mac.focused = "pw"
    mac.states["pw"] = AXState(focused: true)
    selectAllInTheMenu()
    mac.selectionResult = .ok
    mac.onPaste = { _ in "Edit > Paste" }
    mac.selectionCovered = { _ in XCTFail("a password field's selection is not asked for"); return nil }
    for method in [InputMethod.auto, .ax, .event] {
      mac.log = []
      let r = try set("pw", "synthetic-passphrase", method)
      XCTAssertEqual(r["method_used"] as? String, "ax", "\(method)")
      XCTAssertEqual(writes, ["set pw synthetic-passphrase"], "\(method)")
      XCTAssertNil(r["focus_press"])
      for (key, value) in r { XCTAssertFalse("\(value)".contains("synthetic-passphrase"), key) }
    }
    XCTAssertTrue(mac.posted.isEmpty)
    // A refused write says so without the text.
    mac.setResult = .unsupported("AXValue is not settable")
    let e = error { try self.set("pw", "synthetic-passphrase") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertFalse(e?.detail.contains("synthetic-passphrase") ?? true)
    for (key, value) in e?.extra ?? [:] { XCTAssertFalse("\(value)".contains("synthetic-passphrase"), key) }
  }

  // MARK: 9. what comes between the steps of one write

  /// What can come between two steps of one act, with the refusal that is its own: the person stops screen control,
  /// uses the window themselves or locks the screen, or the lease runs out.
  private let interruptions: [(what: String, code: ErrorCode)] = [
    ("a stop", .stopped), ("the person's own key", .userActive), ("the lock", .locked), ("the end of the lease", .notLeased),
  ]
  private func interrupt(_ what: String) {
    switch what {
    case "a stop": _ = leases.stop(now: t0.addingTimeInterval(1))
    case "the person's own key": _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "key")
    case "the lock": mac.locked = true
    default: runner.now = { [unowned self] in self.t0.addingTimeInterval(61) }
    }
  }
  private let pressedNotWritten = ". The field was pressed for the page's focus before that, so that focus may now be on it, and nothing was written to it"
  private let writtenNotShown = ". A write of the value went before that and the field did not show it, so read the field before sending the value again"
  private let keysNotRepaired = ". Keys of this act went before that and the field holds other text than the one sent; it was left as it is, so read the field before sending anything again"
  private let pasteNotRepaired = ". A paste of this act went before that and the field holds other text than the one sent; it was left as it is, so read the field before sending anything again"

  /// The press that gives a field the page's focus can take two seconds, and the looks after it a third of one more.
  /// What comes in that time holds the write. The refusal is the one of what came, it says what the act left
  /// behind, which is the press, and it is not one to send again as it stands.
  func testWhatComesAfterThePressForThePagesFocusHoldsTheValueWrite() {
    for (what, code) in interruptions {
      setUp()
      page(focus: "other")
      mac.values = ["field": "", "other": "Ada"]
      let moves = mac.onPress
      mac.onPress = { [unowned self] e in moves?(e); self.interrupt(what) }
      let e = error { try self.set("field", "Window seat", .ax) }
      XCTAssertEqual(e?.code, code, what)
      XCTAssertEqual(e?.detail.hasSuffix(pressedNotWritten), true, "\(what): \(e?.detail ?? "no refusal")")
      XCTAssertEqual(e?.extra["focus_press"] as? Bool, true, what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(writes, ["perform field AXPress"], what)
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], what)
    }
  }

  /// A value write that the field did not show is followed by the write through its selection, after looks that
  /// take a quarter of a second. What comes in that time holds the second write, and the refusal says that a
  /// write went before it.
  func testWhatComesAfterAWriteThatDidNotShowHoldsTheWriteThroughTheSelection() {
    for (what, code) in interruptions {
      setUp()
      page(focus: "other")
      mac.values = ["field": "", "other": "Ada"]
      mac.writesLandIn = { _ in nil }   // the page answers ok and puts the value nowhere
      mac.selectionResult = .ok
      mac.onPause = { [unowned self] in if self.mac.log.contains("set field Window seat") { self.interrupt(what) } }
      let e = error { try self.set("field", "Window seat", .auto) }
      XCTAssertEqual(e?.code, code, what)
      XCTAssertEqual(e?.detail.hasSuffix(writtenNotShown), true, "\(what): \(e?.detail ?? "no refusal")")
      XCTAssertEqual(e?.extra["focus_press"] as? Bool, true, what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(writes, ["perform field AXPress", "set field Window seat"], what)
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], what)
    }
  }

  /// The keyboard is the last way, after two writes that did not show and the looks that follow each. What comes
  /// in that time holds it whole: the window is not brought forward or clicked, the keyboard is not moved to the
  /// field, and no key goes.
  func testWhatComesAfterTwoWritesThatDidNotShowHoldsTheKeyboardWay() {
    for (what, code) in interruptions {
      setUp()
      mac.values = ["field": "", "other": "Ada"]
      mac.ignoreSetValue = true         // the field answers ok to a value and keeps what it held,
      mac.selectionResult = .ok         // and the same to a write through its selection
      mac.ignoresSelectionWrite = true
      mac.onPause = { [unowned self] in if self.mac.log.contains("replace-selection field Window seat") { self.interrupt(what) } }
      let e = error { try self.set("field", "Window seat", .auto) }
      XCTAssertEqual(e?.code, code, what)
      XCTAssertEqual(e?.detail.hasSuffix(writtenNotShown), true, "\(what): \(e?.detail ?? "no refusal")")
      XCTAssertNil(e?.extra["focus_press"], what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(writes, ["set field Window seat", "replace-selection field Window seat"], what)
      XCTAssertFalse(mac.log.contains("focus field"), "\(what): the keyboard was moved to the field")
      XCTAssertEqual(keysPosted, "", what)
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], what)
    }
  }

  /// Keys that leave other text in a field are repaired by one more write, of the whole text through the field's
  /// selection. It follows the time the keys are given to show and the looks at the field, which is two and a half
  /// seconds at most. What comes in that time holds that write: the refusal is the one of what came, it counts
  /// the keys that went and says that the field holds other text, and the field stays as it reads.
  func testWhatComesAfterTheKeysOfAValueHoldsTheWriteThatRepairsThem() {
    for (what, code) in interruptions {
      setUp()
      mac.ignoreSetValue = true         // the write is ignored and the keys carry the value
      mac.values = ["field": "", "other": "Ada"]
      mac.focused = "field"
      var downs = 0
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down, let s = k.unicode else { return }
        downs += 1
        self.mac.selectionResult = .ok   // from here the field would take a whole-text write through its selection
        if downs != 2 { self.mac.values["field", default: ""] += s }   // one key is dropped
      }
      mac.onPause = { [unowned self] in if downs == 11 { self.interrupt(what) } }
      let e = error { try self.set("field", "Window seat") }
      XCTAssertEqual(e?.code, code, what)
      XCTAssertEqual(e?.detail.hasSuffix(keysNotRepaired), true, "\(what): \(e?.detail ?? "no refusal")")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, 11, what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") }.count, 1, "\(what): the try before the keys, and none after them")
      XCTAssertEqual(mac.values, ["field": "Wndow seat", "other": "Ada"], what)
    }
  }

  /// The same write follows a paste that the field shows part of, and the Delete of an empty value that left part
  /// of what the field held. It is held there too, and the refusal says which of the two went.
  func testWhatComesAfterAPasteOrADeleteOfAValueHoldsTheWriteThatRepairsIt() {
    mac.ignoreSetValue = true
    mac.values = ["field": "", "other": "Ada"]
    mac.focused = "field"
    mac.onPaste = { [unowned self] _ in
      self.mac.values["field"] = "Window"
      self.mac.selectionResult = .ok
      return "Edit > Paste"
    }
    mac.onPause = { [unowned self] in if self.mac.log.contains("paste Window seat") { self.interrupt("a stop") } }
    let pasted = error { try self.set("field", "Window seat") }
    XCTAssertEqual(pasted?.code, .stopped)
    XCTAssertEqual(pasted?.detail.hasSuffix(pasteNotRepaired), true, pasted?.detail ?? "no refusal")
    XCTAssertEqual(pasted?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(pasted?.retryable, false)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") }.count, 1, "the try before the paste, and none after it")
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(mac.values, ["field": "Window", "other": "Ada"])

    setUp()
    mac.ignoreSetValue = true
    mac.values = ["field": "Ferry ticket", "other": "Ada"]
    mac.focused = "field"
    selectAllInTheMenu()
    var deleted = false
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, k.keyCode == 51 else { return }
      deleted = true
      self.mac.values["field"] = "Ferry"   // the Delete took part of what was there
      self.mac.selectionResult = .ok
    }
    mac.onPause = { [unowned self] in if deleted { self.interrupt("a stop") } }
    let emptied = error { try self.set("field", "") }
    XCTAssertEqual(emptied?.code, .stopped)
    XCTAssertEqual(emptied?.detail.hasSuffix(keysNotRepaired), true, emptied?.detail ?? "no refusal")
    XCTAssertEqual(emptied?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(emptied?.retryable, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection ") }, "nothing was written through the selection")
    XCTAssertEqual(mac.values, ["field": "Ferry", "other": "Ada"])
  }

  /// A key of the person's own in the field, while the keys of a value are given time to show, makes the field read
  /// as other text, just as a key that was dropped does, and the repair would write over it. The input tap tells
  /// the two apart: it saw a key in this window that was not this act's. Then the repair is refused, although
  /// nothing else stopped the act, and the field stays as the person left it. A key that was dropped, with no input
  /// of the person's, is repaired as before.
  func testAKeyOfThePersonsOwnInTheFieldIsNotWrittenOverByTheRepair() throws {
    func keysGo(dropping dropped: Int?, thePersonTypes: Bool) {
      setUp()
      mac.ignoreSetValue = true
      mac.values = ["field": "", "other": "Ada"]
      mac.focused = "field"
      var downs = 0, typed = false
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down, let s = k.unicode else { return }
        downs += 1
        self.mac.selectionResult = .ok
        if downs != dropped { self.mac.values["field", default: ""] += s }
      }
      mac.onPause = { [unowned self] in
        guard thePersonTypes, downs == 11, !typed else { return }
        typed = true
        self.mac.values["field", default: ""] += "!"   // the person's key lands in the field, and the tap sees it
        _ = self.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(1), kind: "key")
      }
    }
    keysGo(dropping: nil, thePersonTypes: true)
    let e = error { try self.set("field", "Window seat") }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertEqual(e?.detail.hasSuffix(keysNotRepaired), true, e?.detail ?? "no refusal")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 11)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") }.count, 1, "the try before the keys, and none after them")
    XCTAssertEqual(mac.values["field"], "Window seat!", "what the person typed is still there")

    keysGo(dropping: 2, thePersonTypes: false)
    let r = try set("field", "Window seat")
    XCTAssertEqual(r["repaired"] as? Bool, true)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") }.count, 2, "the try before the keys, and the repair")
    XCTAssertEqual(mac.values["field"], "Window seat")
  }

  /// The repair goes only on the app's word that the keyboard is on the field, at a look taken just before it. A
  /// look that the app does not answer is no such word: nothing is written on top of the keys, and the mismatch
  /// is reported as it is.
  func testALookThatFailsJustBeforeTheRepairOfAValueIsNotTheFieldHavingTheKeyboard() {
    mac.ignoreSetValue = true
    mac.values = ["field": "", "other": "Ada"]
    mac.focused = "field"
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, let s = k.unicode else { return }
      downs += 1
      self.mac.selectionResult = .ok
      if downs != 2 { self.mac.values["field", default: ""] += s }   // one key is dropped
    }
    mac.onPause = { [unowned self] in if downs == 11 { self.mac.focusUnread = true } }   // the app stops answering after the last key
    let e = error { try self.set("field", "Window seat") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("replace-selection ") }.count, 1, "the try before the keys, and none after them")
    XCTAssertEqual(mac.values, ["field": "Wndow seat", "other": "Ada"])
  }

  /// A focus write puts the keyboard on a field, after looks at what the app names as its focus, and those wait on
  /// an app that is slow to answer. What comes in that time holds the focus write: the keyboard stays where it
  /// was, and no key goes.
  func testWhatComesWhileTheAppIsAskedForItsFocusHoldsTheFocusWrite() {
    for (what, code) in interruptions {
      setUp()
      mac.values = ["field": "", "other": "Ada"]
      mac.focused = "other"
      mac.focusUnread = true            // the app does not answer at first, and then names the other field
      mac.onPause = { [unowned self] in
        guard self.mac.focusUnread else { return }
        self.mac.focusUnread = false
        self.interrupt(what)
      }
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "Window seat"; $0.method = .event } }
      XCTAssertEqual(e?.code, code, what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what)
      XCTAssertFalse(mac.log.contains("focus field"), "\(what): the keyboard was moved to the field")
      XCTAssertEqual(keysPosted, "", what)
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], what)
    }
  }

  // MARK: 10. a look that failed is not a no

  /// A page can turn a field into a password field as it takes the focus, and the look after the press is what
  /// catches it. A field that does not answer that look is not known to be none: nothing is written to it.
  func testAFieldThatCannotBeReadAfterThePressForThePagesFocusIsNotWrittenTo() {
    for method in [InputMethod.ax, .auto] {
      setUp()
      page(focus: "other")
      mac.values = ["field": "", "other": "Ada"]
      selectAllInTheMenu()
      mac.onPaste = { _ in "Edit > Paste" }
      let moves = mac.onPress
      mac.onPress = { [unowned self] e in
        moves?(e)
        guard e == "field" else { return }
        self.turnsIntoAPasswordField("field")
        self.mac.unreadableStates = ["field"]
      }
      let e = error { try self.set("field", "Pier 9", method) }
      XCTAssertEqual(e?.code, .failed, "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown", "\(method)")
      XCTAssertEqual(e?.extra["focus_press"] as? Bool, true, "\(method)")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(method)")
      XCTAssertEqual(e?.detail, "the field could not be read after it was pressed for the page's focus, so nothing was written to it: whether it is a password field now is not known. Read the window again before sending this again", "\(method)")
      XCTAssertEqual(writes, ["perform field AXPress"], "\(method): the press went, and nothing after it")
      XCTAssertTrue(mac.posted.isEmpty, "\(method): no key went")
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], "\(method)")
    }
  }

  /// The same for a field that takes the keyboard by a focus write: one that cannot be read after it gets no key
  /// and no paste.
  func testAFieldThatCannotBeReadAfterItTookTheKeyboardGetsNoKeyAndNoPaste() {
    for method in [InputMethod.auto, .event] {
      setUp()
      mac.values = ["field": "", "other": "Ada"]
      mac.focused = "other"
      mac.onPaste = { _ in "Edit > Paste" }
      keysLand { "field" }
      mac.onFocus = { [unowned self] e in
        guard e == "field" else { return }
        self.turnsIntoAPasswordField("field")
        self.mac.unreadableStates = ["field"]
        self.mac.focused = "field"
      }
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "ada@ferry.example"; $0.method = method } }
      XCTAssertEqual(e?.code, .failed, "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown", "\(method)")
      XCTAssertNil(e?.extra["focus_click"], "\(method)")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(method): a focus write is not input")
      XCTAssertEqual(e?.detail, "the field could not be read after it took the keyboard, so nothing was typed into it: whether it is a password field now is not known. Read the window again before sending this again", "\(method)")
      XCTAssertTrue(mac.posted.isEmpty, "\(method): no key went")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") }, "\(method): nothing was put on the pasteboard")
      XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], "\(method)")
    }
  }

  /// A value for a password field is a secret. In a page a written value goes to the field with the page's focus,
  /// so it is written only while that focus is known to be on the password field. With the focus on another field
  /// it would show there: nothing is written, and the secret is in no part of the refusal.
  func testASecretIsNotWrittenInAPageWhoseFocusIsNotKnownToBeOnThePasswordField() {
    let cases: [(what: String, focus: String?, unread: Bool, saysFocused: Bool)] = [
      ("another field has the page's focus", "other", false, false),
      ("nothing has the page's focus", nil, false, false),
      ("the password field says it has the focus and the app names another field", "other", false, true),
      ("the password field says it has the focus and the app does not answer", "pw", true, true),
    ]
    for c in cases {
      for method in [InputMethod.auto, .ax] {
        setUp()
        page(focus: c.focus, pressMoves: false)
        mac.values = ["field": "", "other": "Ada"]
        if c.saysFocused { mac.states["pw"] = AXState(focused: true) }
        mac.focusUnread = c.unread
        let what = "\(c.what), \(method)"
        let e = error { try self.set("pw", "synthetic-passphrase", method) }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, false, what)
        XCTAssertEqual(e?.extra["reason"] as? String, "focus_elsewhere", what)
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what)
        XCTAssertEqual(e?.detail, "the password field does not have the page's focus as far as Target says, and a value written in this page goes to the field that has it, where it could be seen: nothing was written. Click the password field, then send this again", what)
        for (key, value) in e?.extra ?? [:] { XCTAssertFalse("\(value)".contains("synthetic-passphrase"), "\(what): \(key)") }
        XCTAssertEqual(writes, [], "\(what): nothing was written")
        XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], what)
      }
    }
    // With the page's focus on the password field, and the app naming it, the secret goes there and nowhere else.
    setUp()
    page(focus: "pw", pressMoves: false)
    mac.values = ["field": "", "other": "Ada"]
    let r = try? set("pw", "synthetic-passphrase")
    XCTAssertNotNil(r)
    XCTAssertEqual(mac.values, ["field": "", "other": "Ada", "pw": "synthetic-passphrase"])
    for (key, value) in r ?? [:] { XCTAssertFalse("\(value)".contains("synthetic-passphrase"), key) }
    // A Chromium field takes a written value itself, whatever has the page's focus: it is written as before.
    setUp()
    page(focus: "other", pressMoves: false)
    mac.writesLandIn = nil
    mac.listed["pw"] = ["ChromeAXNodeId"]
    mac.values = ["field": "", "other": "Ada"]
    XCTAssertNotNil(try? set("pw", "synthetic-passphrase"))
    XCTAssertEqual(writes, ["set pw synthetic-passphrase"])
    XCTAssertEqual(mac.values, ["field": "", "other": "Ada", "pw": "synthetic-passphrase"])
  }

  /// A value that is submitted is written after a focus write, so that the field's editor takes the submit. A page
  /// can turn the field into a password field at that write. The field then says it has the focus, so nothing
  /// presses it, and nothing looked at it again: the value went into what was a password field by then. The look
  /// is taken after that focus write, in a page and in a native window, and a field that cannot be read then is
  /// not known to be none. The page's window is in front: behind others no focus is written into such a page, so
  /// a field of it that does not have the keyboard gets no value to submit at all.
  func testAFieldThatBecomesAPasswordFieldAtTheFocusWriteForASubmitIsNotWrittenTo() {
    for inPage in [true, false] {
      for unread in [false, true] {
        setUp()
        if inPage { mac.front = 200; page(focus: "other", pressMoves: false) } else { mac.focused = "other" }
        mac.values = ["field": "", "other": "Ada"]
        mac.onFocus = { [unowned self] e in
          guard e == "field" else { return }
          self.turnsIntoAPasswordField("field")
          if unread { self.mac.unreadableStates = ["field"] }
          self.mac.states["other"] = AXState()
          self.mac.states["field"] = AXState(focused: true)
          self.mac.focused = "field"
        }
        let what = "\(inPage ? "in a page" : "in a native window"), \(unread ? "and it cannot be read" : "and it says so")"
        let e = error { try self.set("field", "Pier 9", .ax, confirm: true) }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, false, what)
        XCTAssertEqual(e?.extra["reason"] as? String, unread ? "focus_unknown" : "secure_field", what)
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(what): a focus write is not input")
        XCTAssertEqual(e?.detail, unread
          ? "the field could not be read after it took the keyboard, so nothing was written to it and nothing was submitted: whether it is a password field now is not known. Read the window again before sending this again"
          : "the field became a password field when it took the keyboard, so nothing was written to it and nothing was submitted. Read the window again, and send this again only if it is meant for a password field", what)
        XCTAssertEqual(writes, [], "\(what): nothing was written")
        XCTAssertTrue(mac.log.contains("focus field"), "\(what): the focus write went")
        XCTAssertTrue(mac.posted.isEmpty, "\(what): no key went")
        XCTAssertEqual(mac.values, ["field": "", "other": "Ada"], what)
      }
    }
  }
}
