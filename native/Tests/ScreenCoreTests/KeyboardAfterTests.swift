import CoreGraphics
import XCTest
@testable import ScreenCore

/// The word a reply has for the keyboard after an act (KeyboardAfter.word), by itself.
final class KeyboardAfterTests: XCTestCase {
  private func word(_ focus: FieldFocus, inside: Bool = true, placeToType: Bool = true, anotherSecure: Bool = false) -> String? {
    KeyboardAfter.word(focus: focus, inside: inside, placeToType: placeToType, anotherSecure: anotherSecure)?.rawValue
  }

  func testTheWordsAreTheOnesAReplyCarries() {
    XCTAssertEqual(KeyboardAfter.target.rawValue, "target")
    XCTAssertEqual(KeyboardAfter.elsewhere.rawValue, "elsewhere")
    XCTAssertEqual(KeyboardAfter.nothing.rawValue, "none")
  }

  func testTheSignIsForAPlaceToTypeThatHoldsTheFocusItself() {
    XCTAssertEqual(word(.onField), "target")
    XCTAssertNil(word(.onField, placeToType: false), "a page, a group or a button is no place to type, whatever in it has the keyboard")
    XCTAssertNil(word(.onField, inside: false), "an option the element names as its own, in a list outside it")
    XCTAssertNil(word(.onField, anotherSecure: true), "a password field inside it has the keyboard")
  }

  func testAnotherElementAndNoneAreSaidWhateverTheElementIs() {
    for place in [true, false] {
      XCTAssertEqual(word(.elsewhere, placeToType: place), "elsewhere")
      XCTAssertEqual(word(.nothing, placeToType: place), "none")
    }
  }

  func testNothingIsSaidOfAReadThatFailedOrOfSomethingAroundTheElement() {
    XCTAssertNil(word(.unread))
    XCTAssertNil(word(.around))
  }

  func testTheElementIsAskedOnlyWhereTheFocusIsOnIt() {
    var asked = 0
    func ask() -> Bool { asked += 1; return true }
    for focus in [FieldFocus.elsewhere, .nothing, .unread, .around] {
      _ = KeyboardAfter.word(focus: focus, inside: ask(), placeToType: ask(), anotherSecure: ask())
    }
    XCTAssertEqual(asked, 0)
  }
}

/// The runner saying it, on a Mac in memory: a ferry line's booking window.
final class KeyboardAfterRunnerTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let still = [UInt8](repeating: 50, count: 400)
  /// An eighth of the picture changed: the area around the point.
  var painted: [UInt8] { var p = still; for i in 0..<50 { p[i] = 250 }; return p }
  let at = Target.point(CGPoint(x: 50, y: 50))

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.ferries", app: "Harbour Ferries", title: "Bookings",
                                frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["form"] = NodeInfo(role: "AXGroup", label: "Booking", frame: CGRect(x: 140, y: 130, width: 240, height: 130))
    mac.nodes["from"] = NodeInfo(role: "AXTextField", label: "From", value: "", frame: CGRect(x: 150, y: 140, width: 200, height: 24))
    mac.nodes["to"] = NodeInfo(role: "AXTextField", label: "To", value: "", frame: CGRect(x: 150, y: 170, width: 200, height: 24))
    mac.nodes["book"] = NodeInfo(role: "AXButton", label: "Book", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 80, height: 24))
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", label: "Timetable", frame: CGRect(x: 400, y: 130, width: 280, height: 130))
    mac.nodes["note"] = NodeInfo(role: "AXTextArea", label: "Note", value: "", frame: CGRect(x: 410, y: 140, width: 200, height: 60))
    mac.nodes["sailings"] = NodeInfo(role: "AXScrollArea", label: "Sailings", frame: CGRect(x: 140, y: 280, width: 540, height: 200))
    mac.nodes["filter"] = NodeInfo(role: "AXTextField", subrole: "AXSearchField", label: "Filter", value: "",
                                   frame: CGRect(x: 150, y: 290, width: 200, height: 24))
    mac.parents = ["from": "form", "to": "form", "book": "form", "note": "page", "filter": "sailings"]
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
  private func onUp(_ f: @escaping () -> Void) { mac.onPost = { e in if case .mouse(.up, _, _, _, _, _) = e { f() } } }
  /// The verdict and what it rests on, as one line: `changed pixels`, `no_effect state`, `unknown`.
  private func verdict(_ r: JSON) -> String {
    ([r["effect"] as? String ?? "?"] + (r["basis"] as? [String] ?? [])).joined(separator: " ")
  }
  private func keyboard(_ r: JSON) -> String? { r["keyboard"] as? String }
  /// A combo box built around a field of its own, in the booking form.
  private func comboBox(_ box: String, label: String, field: NodeInfo) {
    mac.nodes[box] = NodeInfo(role: "AXComboBox", label: label, frame: CGRect(x: 150, y: 230, width: 200, height: 24))
    mac.nodes[box + "-text"] = field
    mac.parents[box] = "form"
    mac.parents[box + "-text"] = box
  }

  // MARK: the sign

  func testAFieldThatTookTheKeyboardIsSaidToHaveIt() throws {
    // A click on a field by its ref has no press to make and goes as a pointer event. The app names the field after it.
    mac.focused = "to"
    mac.probes = [still, painted]
    onUp { [unowned self] in mac.focused = "from" }
    let byRef = try act(.click, ref("from"))
    XCTAssertEqual(byRef["method_used"] as? String, "event")
    XCTAssertEqual(keyboard(byRef), "target")
    // A point on a field is a focus write, and the field takes it.
    mac.onPost = nil; mac.focused = "to"; mac.takesFocus = ["from"]
    mac.candidates = [(element: "from", info: mac.nodes["from"]!, selectable: false, focusable: true, window: 7)]
    let byPoint = try act(.click, at)
    XCTAssertEqual(byPoint["method_used"] as? String, "ax")
    XCTAssertEqual(keyboard(byPoint), "target")
    // A double click at the same point has no accessibility form: it goes to the point, and is set against the
    // field under it.
    mac.takesFocus = []; mac.focused = "to"; mac.probes = [still, painted]
    onUp { [unowned self] in mac.focused = "from" }
    let twice = try act(.click, at) { $0.count = 2 }
    XCTAssertEqual(twice["method_used"] as? String, "event")
    XCTAssertEqual(keyboard(twice), "target")
    // A focus act.
    mac.onPost = nil; mac.candidates = []; mac.focused = "to"; mac.takesFocus = ["from"]
    XCTAssertEqual(keyboard(try act(.focus, ref("from"))), "target")
    // The word does not hang on the verdict: a picture that read the same, and a picture that could not be read.
    mac.takesFocus = []
    for probes in [[still, still], []] {
      mac.focused = "to"; mac.probes = probes
      onUp { [unowned self] in mac.focused = "from" }
      XCTAssertEqual(keyboard(try act(.click, ref("from"))), "target", "\(probes.count) pictures")
    }
  }

  func testAComboBoxAroundItsFieldIsAPlaceToType() throws {
    comboBox("route", label: "Route", field: NodeInfo(role: "AXTextField", value: ""))
    mac.focused = "to"; mac.probes = [still, painted]
    onUp { [unowned self] in mac.focused = "route-text" }
    XCTAssertEqual(keyboard(try act(.click, ref("route"))), "target", "the app names the field inside the box")
    // An option the box names as its own, in a list that is not inside it: text typed for the box would reach it,
    // and still nothing is said of the keyboard, in either direction.
    mac.nodes["routes"] = NodeInfo(role: "AXList", label: "Routes")
    mac.nodes["skerry"] = NodeInfo(role: "AXStaticText", label: "Harbour to Skerry")
    mac.parents["skerry"] = "routes"
    mac.owned["route"] = ["skerry"]
    mac.focused = "to"; mac.probes = [still, painted]
    onUp { [unowned self] in mac.focused = "skerry" }
    XCTAssertNil(try act(.click, ref("route"))["keyboard"])
  }

  func testAContainerWithAFieldInsideItIsNeverSaidToHaveTheKeyboard() throws {
    for (container, field) in [("form", "from"), ("page", "note"), ("sailings", "filter")] {
      mac.focused = "book"; mac.probes = [still, painted]
      onUp { [unowned self] in mac.focused = field }
      let r = try act(.click, ref(container))
      XCTAssertEqual(r["method_used"] as? String, "event", container)
      XCTAssertNil(r["keyboard"], "\(container): the keyboard is in \(field), which the click was not aimed at")
    }
    // A button that has the keyboard itself is no place to type either.
    mac.onPost = nil; mac.focused = "from"
    mac.onPress = { [unowned self] _ in mac.focused = "book" }
    XCTAssertNil(try act(.press, ref("book"))["keyboard"])
  }

  func testWhatIsPressedInTheRefsPlaceIsWhatTheKeyboardIsSetAgainst() throws {
    // A text inside a link in a page: the link is pressed in its place. The app then names the icon beside the
    // text, which is inside the link too: the keyboard is in what was pressed, and that is no place to type.
    mac.nodes["fares"] = NodeInfo(role: "AXLink", label: "Fare rules", actions: ["AXPress"], frame: CGRect(x: 406, y: 208, width: 108, height: 20))
    mac.nodes["fares-text"] = NodeInfo(role: "AXStaticText", label: "Fare rules", frame: CGRect(x: 430, y: 210, width: 80, height: 16))
    mac.nodes["fares-icon"] = NodeInfo(role: "AXImage", frame: CGRect(x: 410, y: 210, width: 16, height: 16))
    mac.parents["fares"] = "page"; mac.parents["fares-text"] = "fares"; mac.parents["fares-icon"] = "fares"
    mac.webArea = ["note", "fares", "fares-text", "fares-icon"]
    mac.focused = "from"
    mac.onPress = { [unowned self] _ in mac.focused = "fares-icon" }
    let r = try act(.click, ref("fares-text"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["picked"] as? String, "link \"Fare rules\"")
    XCTAssertNil(r["keyboard"], "the keyboard is inside the link that was pressed")
    // Another element of the page has it: that is said against the link as well.
    mac.onPress = { [unowned self] _ in mac.focused = "note" }
    XCTAssertEqual(keyboard(try act(.click, ref("fares-text"))), "elsewhere")
  }

  func testAPasswordFieldIsSaidOfItselfAlone() throws {
    comboBox("card", label: "Card", field: NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Card PIN"))
    mac.takesFocus = ["card-text"]
    XCTAssertEqual(keyboard(try act(.focus, ref("card-text"))), "target", "the act named the field itself")
    // The box around it is a place to type by what it holds, and says nothing while that field has the keyboard.
    mac.focused = "to"; mac.probes = [still, painted]
    onUp { [unowned self] in mac.focused = "card-text" }
    XCTAssertNil(try act(.click, ref("card"))["keyboard"])
    // With the keyboard there, text that names no element is refused as it was: the word opens nothing.
    mac.onPost = nil; mac.posted = []
    mac.focusedSecure = { true }
    XCTAssertThrowsError(try act(.type, nil) { $0.text = "2468" }) {
      XCTAssertEqual(($0 as? ScreenError)?.extra["reason"] as? String, "secure_field")
    }
    XCTAssertThrowsError(try act(.keys, nil) { $0.keys = try! Keys.parseSequence("2") }) {
      XCTAssertEqual(($0 as? ScreenError)?.extra["reason"] as? String, "secure_field")
    }
    XCTAssertTrue(mac.posted.isEmpty, "no key went out")
  }

  func testWhatTheAppNamesInsideAFieldIsNotKnownToBeNoPasswordFieldWhereItDoesNotAnswer() throws {
    // The app names an element inside the field that was clicked, and that element does not answer when it is
    // asked what it is. A read that failed has not said that this is no password field: nothing is said.
    mac.parents["from-editor"] = "from"
    mac.focused = "to"; mac.probes = [still, painted]
    onUp { [unowned self] in mac.focused = "from-editor" }
    XCTAssertNil(try act(.click, ref("from"))["keyboard"])
    // One that answers, and is none, is the field's own: the keyboard is in the field.
    mac.nodes["from-editor"] = NodeInfo(role: "AXStaticText")
    mac.focused = "to"; mac.probes = [still, painted]
    XCTAssertEqual(keyboard(try act(.click, ref("from"))), "target")
  }

  // MARK: another element, none, and nothing said

  func testAnotherElementOrNoneIsSaid() throws {
    // A press through accessibility leaves the keyboard where it was.
    mac.focused = "from"
    let pressed = try act(.press, ref("book"))
    XCTAssertEqual(pressed["method_used"] as? String, "ax")
    XCTAssertEqual(keyboard(pressed), "elsewhere")
    // So does a pointer click that the field it was aimed at did not take.
    mac.probes = [still, painted]
    let dropped = try act(.click, ref("to"))
    XCTAssertEqual(dropped["method_used"] as? String, "event")
    XCTAssertEqual(keyboard(dropped), "elsewhere")
    // A field on another branch of the app's tree, as one in another of its windows is.
    mac.nodes["refund"] = NodeInfo(role: "AXGroup", label: "Refund")
    mac.nodes["reason"] = NodeInfo(role: "AXTextField", label: "Reason")
    mac.parents["reason"] = "refund"
    mac.focused = "reason"
    XCTAssertEqual(keyboard(try act(.focus, ref("from"))), "elsewhere")
    // A click at a point on something accessibility has no way to click goes to the point, and is set against
    // what is under it.
    mac.candidates = [(element: "form", info: mac.nodes["form"]!, selectable: false, focusable: false, window: 7)]
    mac.focused = "filter"; mac.probes = [still, painted]
    let byPoint = try act(.click, at)
    XCTAssertEqual(byPoint["method_used"] as? String, "event")
    XCTAssertEqual(keyboard(byPoint), "elsewhere")
    mac.candidates = []
    // An app that answers that nothing has its keyboard.
    mac.focused = nil
    XCTAssertEqual(keyboard(try act(.press, ref("book"))), "none")
    mac.probes = [still, painted]
    XCTAssertEqual(keyboard(try act(.click, ref("from"))), "none")
  }

  func testNothingIsSaidWhereNothingIsKnown() throws {
    // The app does not answer when asked for its focused element.
    mac.focused = "from"; mac.focusUnread = true
    XCTAssertNil(try act(.press, ref("book"))["keyboard"])
    XCTAssertNil(try act(.focus, ref("from"))["keyboard"])
    mac.probes = [still, painted]
    XCTAssertNil(try act(.click, ref("from"))["keyboard"])
    // It names the group the field is in and nothing finer.
    mac.focusUnread = false; mac.focused = "form"
    mac.probes = [still, painted]
    XCTAssertNil(try act(.click, ref("from"))["keyboard"])
    // A point with nothing under it that accessibility names.
    mac.focused = "from"; mac.probes = [still, painted]
    XCTAssertNil(try act(.click, at)["keyboard"])
    // An act that is no click, press or focus.
    XCTAssertNil(try act(.setValue, ref("to")) { $0.text = "Skerry" }["keyboard"])
  }

  func testAClickInSystemChromeSaysNothingOfTheKeyboardOrOfAMenu() throws {
    mac.windows[20] = WindowInfo(id: 20, pid: 91, bundle: "com.apple.dock", app: "Dock", title: "Dock",
                                 frame: CGRect(x: 300, y: 900, width: 900, height: 82), systemChrome: true)
    mac.nodes["ferries"] = NodeInfo(role: "AXDockItem", subrole: "AXApplicationDockItem", label: "Harbour Ferries", actions: ["AXPress"],
                                    frame: CGRect(x: 340, y: 910, width: 60, height: 60))
    try leases.set(Lease(id: "D", agent: Agent(name: "clara", colour: "#0a0"), window: 20, expires: t0.addingTimeInterval(60)))
    runner.refs.observe(20, size: mac.windows[20]!.frame.size)
    var a = ActRequest(op: .press, window: 20); a.lease = "D"; a.target = .ref(runner.refs.ref(for: "ferries", window: 20))
    let r = try sentChecked(runner, mac, a)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["keyboard"], "what a click there opens belongs to no accessibility window")
    // A right click there is read as it was: its menu is asked for only where nothing else was seen to change,
    // and the reply has no word on it.
    var asked: Int { mac.log.filter { $0 == "open-menu?" }.count }
    mac.log = []
    onUp { [unowned self] in mac.chrome.insert(4545) }
    var c = ActRequest(op: .click, window: 20); c.lease = "D"; c.target = .point(CGPoint(x: 70, y: 40)); c.button = .right
    let menu = try sentChecked(runner, mac, c)
    XCTAssertEqual(verdict(menu), "changed chrome")
    XCTAssertEqual(menu["chrome_opened"] as? [Int], [4545])
    XCTAssertNil(menu["context_menu"])
    XCTAssertEqual(asked, 1, "before the click, and not again for the panel that came up")
    mac.onPost = nil; mac.log = []
    let nothing = try sentChecked(runner, mac, c)
    XCTAssertNil(nothing["chrome_opened"])
    XCTAssertNil(nothing["context_menu"])
    XCTAssertEqual(asked, 2, "before the click and, with nothing seen to change, after it")
  }

  // MARK: the looks that read the focus with its error kept

  func testAFocusReadThatFailedOnOneSideOfAClickSettlesNothing() throws {
    // The app did not answer before the click and names a field after it: nothing shows that the click put the
    // keyboard there, and nothing that it did not. The picture read the same, and still this is no no_effect.
    mac.focused = "from"; mac.focusUnread = true
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focusUnread = false }
    let came = try act(.click, at)
    XCTAssertEqual(verdict(came), "unknown focus")
    XCTAssertEqual(came["focus_unread"] as? Bool, true)
    // It named a field before and does not answer after. A click can start work that keeps its app from answering,
    // and no_effect would ask for that click again.
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focusUnread = true }
    let went = try act(.click, at)
    XCTAssertEqual(verdict(went), "unknown focus")
    XCTAssertEqual(went["focus_unread"] as? Bool, true)
    // The same where what it answered on the one side is that nothing has its keyboard.
    mac.focusUnread = false; mac.focused = nil
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focusUnread = true }
    let silent = try act(.click, at)
    XCTAssertEqual(verdict(silent), "unknown focus")
    XCTAssertEqual(silent["focus_unread"] as? Bool, true)
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focusUnread = false }
    let answered = try act(.click, at)
    XCTAssertEqual(verdict(answered), "unknown focus")
    XCTAssertEqual(answered["focus_unread"] as? Bool, true)
    // An app that answers neither time is not set apart from one that never answers that read: the picture decides
    // as it did, and the reply does not say that a read failed on one side.
    mac.onPost = nil; mac.focusUnread = true
    mac.probes = [still, still]
    let never = try act(.click, at)
    XCTAssertEqual(verdict(never), "no_effect pixels")
    XCTAssertNil(never["focus_unread"])
    // Nothing is made of the read where the picture settled the click, or where no picture could be compared.
    mac.focused = "from"; mac.focusUnread = false
    mac.probes = [still, painted]
    onUp { [unowned self] in mac.focusUnread = true }
    let shown = try act(.click, at)
    XCTAssertEqual(verdict(shown), "changed pixels")
    XCTAssertNil(shown["focus_unread"])
    mac.focusUnread = false
    mac.probes = []
    let unpictured = try act(.click, at)
    XCTAssertEqual(verdict(unpictured), "unknown")
    XCTAssertNil(unpictured["focus_unread"])
    // Another window of the app that came up with the click is a change the reply names: it settles the click,
    // and the reply does not say beside it that a read failed.
    mac.focusUnread = false
    mac.probes = [still, still]
    onUp { [unowned self] in
      mac.focusUnread = true
      mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.ferries", app: "Harbour Ferries", title: "Ticket",
                                  frame: CGRect(x: 200, y: 160, width: 300, height: 200))
    }
    let opened = try act(.click, at)
    XCTAssertEqual(verdict(opened), "changed windows")
    XCTAssertNil(opened["focus_unread"])
    mac.windows[8] = nil
    // On the app's own word both times, focus that came or went still counts against a picture that read the same,
    // and focus that the app says is on no element both times is no change.
    mac.focusUnread = false; mac.focused = nil
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focused = "from" }
    XCTAssertEqual(verdict(try act(.click, at)), "changed focus")
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focused = nil }
    XCTAssertEqual(verdict(try act(.click, at)), "changed focus")
    mac.onPost = nil
    mac.probes = [still, still]
    let none = try act(.click, at)
    XCTAssertEqual(verdict(none), "no_effect pixels")
    XCTAssertNil(none["focus_unread"])
  }

  func testAFocusActWhoseKeyboardWentToAnotherElementSettlesNothing() throws {
    // The write was answered with ok and the app's focus moved, to a field the act did not name.
    mac.focused = "to"
    mac.onFocus = { [unowned self] _ in mac.focused = "filter" }
    let strayed = try act(.focus, ref("from"))
    XCTAssertEqual(verdict(strayed), "unknown")
    XCTAssertEqual(keyboard(strayed), "elsewhere")
    // Focus that went to the field the act named is the change the act is for.
    mac.focused = "to"
    mac.onFocus = { [unowned self] _ in mac.focused = "from" }
    let took = try act(.focus, ref("from"))
    XCTAssertEqual(verdict(took), "changed focus")
    XCTAssertEqual(keyboard(took), "target")
  }

  // MARK: a context click and its menu

  func testAContextClickSaysWhetherItsMenuCameUp() throws {
    mac.nodes["menu"] = NodeInfo(role: "AXMenu")
    // The menu is a window above the app, and the app names it as its open menu.
    mac.probes = [still, still]
    onUp { [unowned self] in mac.chrome.insert(4242); mac.openMenuElement = "menu" }
    let menu = try act(.click, at) { $0.button = .right }
    XCTAssertEqual(verdict(menu), "changed chrome menu")
    XCTAssertEqual(menu["context_menu"] as? Bool, true)
    XCTAssertEqual(menu["chrome_opened"] as? [Int], [4242])
    // A window came up and the read found no menu. The reply says what was read, and that is one bounded look:
    // the window can be a tooltip or a banner, and it can be a menu the look did not reach.
    mac.chrome = []; mac.openMenuElement = nil
    mac.probes = [still, still]
    onUp { [unowned self] in mac.chrome.insert(4343) }
    let tip = try act(.click, at) { $0.button = .right }
    XCTAssertEqual(verdict(tip), "changed chrome")
    XCTAssertEqual(tip["context_menu"] as? Bool, false)
    XCTAssertEqual(tip["chrome_opened"] as? [Int], [4343])
    // Nothing came up.
    mac.chrome = []; mac.onPost = nil
    mac.probes = [still, still]
    let nothing = try act(.click, at) { $0.button = .right }
    XCTAssertEqual(verdict(nothing), "no_effect pixels")
    XCTAssertEqual(nothing["context_menu"] as? Bool, false)
    // A click with Control held is a context click too.
    mac.probes = [still, still]
    onUp { [unowned self] in mac.chrome.insert(4444); mac.openMenuElement = "menu" }
    XCTAssertEqual(try act(.click, at) { $0.mods = [.ctrl] }["context_menu"] as? Bool, true)
    // The app is not asked, and the reply says nothing, where a menu was open before the click, where the click
    // changed the picture at its point and no window came up, and after a click that is no context click.
    mac.chrome = []; mac.onPost = nil
    mac.probes = [still, still]
    XCTAssertNil(try act(.click, at) { $0.button = .right }["context_menu"], "the menu was open already")
    mac.openMenuElement = nil
    mac.probes = [still, painted]
    XCTAssertNil(try act(.click, at) { $0.button = .right }["context_menu"])
    mac.probes = [still, still]
    XCTAssertNil(try act(.click, at)["context_menu"])
  }
}
