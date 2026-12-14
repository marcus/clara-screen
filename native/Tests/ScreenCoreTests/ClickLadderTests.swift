import CoreGraphics
import XCTest
@testable import ScreenCore

/// The decisions of a click on a ref inside web content: which ways, in which order, and when to stop.
final class ClickLadderTests: XCTestCase {
  typealias F = ClickLadder.Facts
  typealias Rung = ClickLadder.Rung
  typealias R = ClickLadder.RungResult

  /// Walks `rungs` with a result per rung (delivered and not judged unless given), and says which were sent.
  private func walk(_ rungs: [Rung], _ results: [Rung: R] = [:]) -> (sent: [Rung], out: ClickLadder.Outcome) {
    var sent: [Rung] = []
    let out = ClickLadder.walk(rungs) { rung in sent.append(rung); return results[rung] ?? .delivered(.unjudged) }
    return (sent, out)
  }

  // MARK: the plan

  func testAccessibilityComesFirstAndThePointerLast() {
    XCTAssertEqual(ClickLadder.plan(F(pressable: true, keyed: true)), [.press, .focusKey, .pointer])
    XCTAssertEqual(ClickLadder.plan(F(pressable: true, keyed: false)), [.press, .pointer])
    XCTAssertEqual(ClickLadder.plan(F(pressable: false, keyed: true)), [.focusKey, .pointer])
    XCTAssertEqual(ClickLadder.plan(F(pressable: false, keyed: false)), [.pointer], "nothing to press and no key: a pointer event, as before")
  }

  func testMethodAxNeverSendsAPointerEventAndMethodEventSendsNothingElse() {
    XCTAssertEqual(ClickLadder.plan(F(method: .ax, pressable: true, keyed: true)), [.press, .focusKey])
    XCTAssertEqual(ClickLadder.plan(F(method: .ax, pressable: true)), [.press])
    XCTAssertEqual(ClickLadder.plan(F(method: .ax)), [], "nothing accessibility can do: the caller is told")
    XCTAssertEqual(ClickLadder.plan(F(method: .event, pressable: true, keyed: true)), [.pointer])
  }

  func testTheLadderNeverTakesTheForegroundItself() {
    XCTAssertEqual(ClickLadder.plan(F(method: .foreground, pressable: true, keyed: true)), [])
    XCTAssertEqual(Rung.allCases.map(\.rawValue), ["ax", "ax_focus_key", "event"])
  }

  // MARK: the walk

  func testStopsAtTheFirstRungThatOpensTheControl() {
    let (sent, out) = walk([.press, .focusKey, .pointer], [.press: .delivered(.stillClosed), .focusKey: .delivered(.opened)])
    XCTAssertEqual(sent, [.press, .focusKey])
    XCTAssertEqual(out.end, .delivered(.focusKey, .opened))
    XCTAssertEqual(out.earlier, [ClickLadder.Tried(.press, .delivered(.stillClosed))])
    XCTAssertFalse(out.pointerIsFallback)
  }

  func testADeliveredPressIsNotRepeatedAnotherWay() {
    // A button's press went through and nothing says what it did: pressing again could do it twice.
    let (sent, out) = walk([.press, .focusKey, .pointer])
    XCTAssertEqual(sent, [.press])
    XCTAssertEqual(out.end, .delivered(.press, .unjudged))
    XCTAssertTrue(out.earlier.isEmpty, "the first rung answered: the reply has nothing to add")
  }

  func testAComboBoxThatOnlyTookFocusIsOpenedAnotherWay() {
    let (sent, out) = walk([.press, .focusKey, .pointer],
                           [.press: .delivered(.stillClosed), .focusKey: .delivered(.stillClosed), .pointer: .delivered(.opened)])
    XCTAssertEqual(sent, [.press, .focusKey, .pointer])
    XCTAssertEqual(out.end, .delivered(.pointer, .opened))
    XCTAssertEqual(out.earlier.map(\.result.word), ["still_closed", "still_closed"])
    XCTAssertTrue(out.pointerIsFallback)
  }

  func testARungThatCannotBeSentOrIsRefusedOutrightIsPassedOver() {
    let (sent, out) = walk([.press, .focusKey, .pointer], [.press: .refused, .focusKey: .skipped(.focusElsewhere)])
    XCTAssertEqual(sent, [.press, .focusKey, .pointer])
    XCTAssertEqual(out.end, .delivered(.pointer, .unjudged))
    XCTAssertEqual(out.earlier.map(\.result.word), ["refused", "focus_elsewhere"])
  }

  func testARungThatMayHaveActedEndsTheLadder() {
    let first = walk([.press, .focusKey, .pointer], [.press: .uncertain])
    XCTAssertEqual(first.sent, [.press], "never a second press for one request")
    XCTAssertEqual(first.out.end, .uncertain(.press))
    XCTAssertTrue(first.out.earlier.isEmpty)
    let later = walk([.press, .focusKey, .pointer], [.press: .delivered(.stillClosed), .focusKey: .uncertain])
    XCTAssertEqual(later.sent, [.press, .focusKey])
    XCTAssertEqual(later.out.end, .uncertain(.focusKey))
    XCTAssertEqual(later.out.earlier.map(\.rung), [.press])
  }

  func testALadderThatRunsOutSaysTheControlIsStillClosed() {
    let closed = R.delivered(.stillClosed)
    let (sent, out) = walk([.press, .focusKey, .pointer], [.press: closed, .focusKey: closed, .pointer: closed])
    XCTAssertEqual(sent, [.press, .focusKey, .pointer])
    XCTAssertEqual(out.end, .stillClosed(.pointer))
    XCTAssertEqual(out.earlier, out.tried, "no rung answered, so every one is named")
    // The last rungs could not be sent: the one that was delivered still decides.
    let partly = walk([.press, .focusKey, .pointer], [.press: closed, .focusKey: .skipped(.notKeyWindow), .pointer: .skipped(.covered)])
    XCTAssertEqual(partly.out.end, .stillClosed(.press))
    XCTAssertEqual(partly.out.tried.map(\.result.word), ["still_closed", "not_key_window", "covered"])
  }

  func testAClickNothingCouldSendIsNotADeliveredOne() {
    let (sent, out) = walk([.press, .focusKey], [.press: .refused, .focusKey: .skipped(.noKey)])
    XCTAssertEqual(sent, [.press, .focusKey])
    XCTAssertEqual(out.end, .nothingSent)
    XCTAssertEqual(out.earlier.count, 2)
    XCTAssertEqual(walk([]).out.end, .nothingSent)
  }

  func testAFailureWhileSendingIsTheClicksFailure() {
    var sent = 0
    XCTAssertThrowsError(try ClickLadder.walk([.press, .pointer]) { _ in sent += 1; throw ScreenError(.userActive) }) {
      XCTAssertEqual(($0 as? ScreenError)?.code, .userActive)
    }
    XCTAssertEqual(sent, 1)
  }

  func testEachRungTriedHasAWordForTheReply() {
    XCTAssertEqual(ClickLadder.Tried(.press, .delivered(.stillClosed)).json as? [String: String], ["method": "ax", "result": "still_closed"])
    XCTAssertEqual(ClickLadder.Tried(.focusKey, .skipped(.secureFocus)).json as? [String: String], ["method": "ax_focus_key", "result": "secure_focus"])
    XCTAssertEqual(ClickLadder.Tried(.pointer, .skipped(.covered)).json as? [String: String], ["method": "event", "result": "covered"])
    XCTAssertEqual(R.delivered(.unjudged).word, "delivered")
    XCTAssertEqual(R.delivered(.opened).word, "opened")
    XCTAssertEqual(R.refused.word, "refused")
    XCTAssertEqual(R.uncertain.word, "uncertain")
  }

  // MARK: what a control says, and which key it takes

  func testOnlyAReadableAnswerSaysWhetherAControlIsOpen() {
    XCTAssertEqual(ClickLadder.seen(expanded: true), .opened)
    XCTAssertEqual(ClickLadder.seen(expanded: false), .stillClosed)
    XCTAssertEqual(ClickLadder.seen(expanded: nil), .unjudged, "gone or replaced: not known to be closed, so nothing more is sent")
  }

  func testTheActivationKeyIsNeverReturnExceptOnALink() {
    XCTAssertEqual(ClickLadder.activationKey(role: "AXLink"), "return")
    XCTAssertEqual(ClickLadder.activationKey(role: "AXComboBox"), "down")
    for role in ["AXPopUpButton", "AXMenuButton", "AXButton", "AXCheckBox", "AXRadioButton", "AXSwitch", "AXDisclosureTriangle"] {
      XCTAssertEqual(ClickLadder.activationKey(role: role), "space", role)
    }
    XCTAssertEqual(ClickLadder.activationKey(role: "AXGroup", subrole: "AXSwitch"), "space")
    XCTAssertEqual(ClickLadder.activationKey(role: "AXGroup", subrole: "AXToggle"), "space")
  }

  func testNoKeyWhereOneWouldTypeOrScroll() {
    for role in ["AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField"] {
      XCTAssertNil(ClickLadder.activationKey(role: role), "\(role): Space would type")
    }
    for role in ["AXStaticText", "AXImage", "AXGroup", "AXCell", "AXRow", "AXList", "AXWebArea", "AXUnknown"] {
      XCTAssertNil(ClickLadder.activationKey(role: role), "\(role): Space would scroll the page")
    }
  }

  func testAPlaceToTypeTakesNoKey() {
    // A search field lists AXExpanded for its suggestions, and a click on it is for typing.
    XCTAssertTrue(ClickLadder.isField(role: "AXTextField", listsSelection: false))
    XCTAssertTrue(ClickLadder.isField(role: "AXGroup", subrole: "AXSearchField", listsSelection: false))
    // A combo box that takes text has a text selection of its own. One that only offers a list has none.
    XCTAssertTrue(ClickLadder.isField(role: "AXComboBox", listsSelection: true))
    XCTAssertFalse(ClickLadder.isField(role: "AXComboBox", listsSelection: false))
    XCTAssertFalse(ClickLadder.isField(role: "AXPopUpButton", listsSelection: true), "only a combo box is asked")
    // A combo box around its text field is a place to type too. Nothing else is, whatever is inside it.
    XCTAssertTrue(ClickLadder.takesCaret(role: "AXComboBox", listsSelection: false, holdsField: true))
    XCTAssertFalse(ClickLadder.takesCaret(role: "AXComboBox", listsSelection: false, holdsField: false))
    XCTAssertFalse(ClickLadder.takesCaret(role: "AXButton", listsSelection: true, holdsField: true))
    XCTAssertEqual(ClickLadder.activationKey(role: "AXComboBox"), "down")
    XCTAssertNil(ClickLadder.activationKey(role: "AXComboBox", takesCaret: true), "Down would move the choice")
  }

  func testStillClosedIsAMissOnlyWhereOpeningIsWhatAClickDoes() {
    for role in ["AXButton", "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle", "AXComboBox"] {
      XCTAssertTrue(ClickLadder.opens(role: role, expanded: false, takesCaret: false, listsExpanded: true), role)
    }
    // A tree item or a row says whether it is open, and a click selects it. A link is followed.
    for role in ["AXRow", "AXCell", "AXLink", "AXMenuItem", "AXRadioButton", "AXCheckBox", "AXGroup", "AXTextField"] {
      XCTAssertFalse(ClickLadder.opens(role: role, expanded: false, takesCaret: false, listsExpanded: true), role)
    }
    XCTAssertFalse(ClickLadder.opens(role: "AXComboBox", expanded: false, takesCaret: true, listsExpanded: true), "a place to type")
    XCTAssertFalse(ClickLadder.opens(role: "AXButton", expanded: false, takesCaret: false, listsExpanded: false), "a page answers not expanded for anything")
    XCTAssertFalse(ClickLadder.opens(role: "AXButton", expanded: true, takesCaret: false, listsExpanded: true), "open already: the click closes it")
    XCTAssertFalse(ClickLadder.opens(role: "AXButton", expanded: nil, takesCaret: false, listsExpanded: true))
  }

  // MARK: the pressable element above a ref

  private let text = CGRect(x: 200, y: 300, width: 80, height: 16)
  private func node(_ role: String, _ frame: CGRect?, press: Bool = true, enabled: Bool = true, subrole: String = "") -> NodeInfo {
    NodeInfo(role: role, subrole: subrole, actions: press ? ["AXPress"] : [], frame: frame, enabled: enabled)
  }

  func testATextInsideALinkOrAnIconInsideAButtonIsPartOfIt() {
    let link = node("AXLink", CGRect(x: 196, y: 298, width: 120, height: 20))
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [link]), 0)
    let span = node("AXGroup", CGRect(x: 198, y: 299, width: 84, height: 18), press: false)
    let button = node("AXButton", CGRect(x: 160, y: 290, width: 200, height: 36))
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [span, button]), 1, "the nearest one that offers a press")
    let tab = node("AXGroup", CGRect(x: 100, y: 290, width: 400, height: 36), subrole: "AXTabButton")
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [tab]), 0, "a control by its subrole")
  }

  func testNeverThePageAndNeverFarAbove() {
    let group = node("AXGroup", CGRect(x: 0, y: 0, width: 900, height: 900), press: false)
    let page = node("AXWebArea", CGRect(x: 0, y: 0, width: 900, height: 900))
    let link = node("AXLink", CGRect(x: 196, y: 298, width: 120, height: 20))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [group, page]))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [page, link]), "nothing beyond the page")
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [node("AXScrollArea", page.frame), link]))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [group, group, group, group, link]), "four levels and no more")
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [group, group, group, link]), 3)
  }

  func testItMustCoverTheRefAndTheRefMustHaveAPlace() {
    let elsewhere = node("AXLink", CGRect(x: 500, y: 300, width: 120, height: 20))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [elsewhere]))
    XCTAssertNil(ClickLadder.pressableAncestor(of: nil, above: [node("AXLink", CGRect(x: 196, y: 298, width: 120, height: 20))]))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [node("AXLink", nil)]))
  }

  func testAContainerIsPressedAtItsOwnMiddleSoOnlyATightOneStandsForTheRef() {
    // A plain element with a click handler around its own text: its middle is in the text.
    let tight = node("AXGroup", CGRect(x: 190, y: 294, width: 100, height: 28))
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [tight]), 0)
    // A list with one handler for all its rows: a press on it would land on the row at its middle.
    let list = node("AXList", CGRect(x: 100, y: 280, width: 400, height: 600))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [list]))
    let row = node("AXRow", CGRect(x: 100, y: 296, width: 700, height: 24))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [row]), "the row's middle is in another cell")
    // A control further up still counts.
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [list, node("AXLink", list.frame)]), 1)
  }

  func testNothingAboveADisabledControlIsPressedInItsPlace() {
    let off = node("AXButton", CGRect(x: 160, y: 290, width: 200, height: 36), enabled: false)
    let card = node("AXLink", CGRect(x: 100, y: 200, width: 400, height: 300))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [off, card]))
  }

  // MARK: a click by point on a canvas

  func testAPointOnAPagesCanvasIsNeverAPress() {
    // A page draws its seating plan on a canvas: one image, and the point says which seat.
    let plan = NodeInfo(role: "AXImage", label: "Seating plan", actions: ["AXPress"])
    let page: (Int) -> Bool = { _ in true }
    XCTAssertNil(AXTree.pick([(plan, false, false)], right: false, inPage: page), "a press carries no coordinates")
    let group = NodeInfo(role: "AXGroup", actions: ["AXPress"])
    XCTAssertNil(AXTree.pick([(plan, false, false), (group, false, false)], right: false, inPage: page))
    // An image inside a link is the link.
    let link = NodeInfo(role: "AXLink", label: "Deck plan", actions: ["AXPress"])
    XCTAssertEqual(AXTree.pick([(plan, false, false), (link, false, false)], right: false, inPage: page)?.index, 1)
    XCTAssertEqual(AXTree.pick([(plan, false, false), (link, false, false)], right: false, inPage: page)?.how, .press)
    // An app's own image that offers a press is a control, pressed as before.
    XCTAssertEqual(AXTree.pick([(plan, false, false)], right: false)?.how, .press)
  }
}

/// The ladder as the runner walks it, on a page in memory: a ferry timetable with a fare link, a port picker, a
/// Book button and a return-trip checkbox.
final class ClickLadderRunnerTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.browser", app: "Browser", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", actions: ["AXPress"], frame: CGRect(x: 100, y: 150, width: 600, height: 350))
    mac.nodes["link"] = NodeInfo(role: "AXLink", label: "Fare rules", actions: ["AXPress"], frame: CGRect(x: 146, y: 198, width: 88, height: 20))
    mac.nodes["text"] = NodeInfo(role: "AXStaticText", label: "Fare rules", frame: CGRect(x: 150, y: 200, width: 80, height: 16))
    mac.nodes["note"] = NodeInfo(role: "AXStaticText", label: "Sailings may change", frame: CGRect(x: 150, y: 240, width: 160, height: 16))
    mac.nodes["port"] = NodeInfo(role: "AXComboBox", label: "Port", actions: ["AXPress"], frame: CGRect(x: 150, y: 280, width: 200, height: 24))
    mac.nodes["book"] = NodeInfo(role: "AXButton", label: "Book", actions: ["AXPress"], frame: CGRect(x: 150, y: 320, width: 60, height: 24))
    mac.nodes["trip"] = NodeInfo(role: "AXCheckBox", label: "Return trip", value: "0", actions: ["AXPress"], frame: CGRect(x: 150, y: 360, width: 110, height: 20))
    mac.parents = ["text": "link", "link": "page", "note": "page", "port": "page", "book": "page", "trip": "page"]
    mac.webArea = ["link", "text", "note", "port", "book", "trip"]
    // Asked outright, a page answers "not expanded" for any element. Only the port picker lists the attribute.
    for e in ["link", "text", "note", "port", "book", "trip"] { mac.states[e] = AXState(expanded: false) }
    mac.listed["port"] = ["AXExpanded"]
    mac.values["trip"] = "0"
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func request(_ e: String, _ edit: (inout ActRequest) -> Void = { _ in }) -> ActRequest {
    var a = ActRequest(op: .click, window: 7); a.lease = "L"
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    a.target = .ref(runner.refs.ref(for: e, window: 7))
    edit(&a)
    return a
  }
  private func click(_ e: String, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON { try runner.act(request(e, edit)) }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private var presses: [String] { mac.log.filter { $0.hasSuffix(" AXPress") } }
  private var mouseDowns: Int { mac.posted.filter { if case .mouse(.down, _, _, _, _, _) = $0 { return true }; return false }.count }
  private var keysDown: [UInt16] { mac.posted.compactMap { if case .key(let k) = $0, k.down { return k.keyCode }; return nil } }
  private func tried(_ j: JSON?) -> [String] { (j?["tried"] as? [JSON] ?? []).map { "\($0["method"] ?? "?") \($0["result"] ?? "?")" } }
  /// The picker opens on a key or on a pointer release, as a page's own widget does.
  private func openPort(onKey: UInt16? = nil, onPointer: Bool = false) {
    mac.onPost = { [unowned self] event in
      if case .key(let k) = event, k.down, k.keyCode == onKey { mac.states["port"]!.expanded = true }
      if onPointer, case .mouse(.up, _, _, _, _, _) = event { mac.states["port"]!.expanded = true }
    }
  }

  // MARK: the pressable element above the ref

  func testATextInsideALinkPressesTheLink() throws {
    let r = try click("text")
    XCTAssertEqual(presses, ["perform link AXPress"])
    XCTAssertTrue(mac.posted.isEmpty, "no pointer event for a page in the background to drop")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["picked"] as? String, "link \"Fare rules\"")
    XCTAssertEqual((r["acted"] as? JSON)?["role"] as? String, "link")
    XCTAssertNil(r["tried"], "one rung, nothing to add to the reply")
    XCTAssertNil(r["fallback"])
  }

  func testMethodAxPressesTheLinkTooInsteadOfRefusing() throws {
    let r = try click("text") { $0.method = .ax }
    XCTAssertEqual(presses, ["perform link AXPress"])
    XCTAssertEqual(r["method_used"] as? String, "ax")
  }

  func testOutsideWebContentNothingAboveARefIsPressed() throws {
    mac.webArea = []
    let r = try click("text")
    XCTAssertTrue(presses.isEmpty)
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertNil(r["picked"])
  }

  func testAGuardedActPressesOnlyWhatPolicySaw() throws {
    var a = request("text")
    a.expectedFacts = try runner.describe(a)
    let r = try runner.act(a)
    XCTAssertTrue(presses.isEmpty, "policy approved the text, not the link around it")
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
  }

  // MARK: a control the press leaves closed

  func testAPressThatOpensTheControlStopsTheLadder() throws {
    mac.onPress = { [unowned self] e in mac.states[e]!.expanded = true }
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["tried"])
  }

  func testAComboBoxThePressLeavesClosedGetsFocusPlusItsKey() throws {
    // The press only gives it the keyboard focus, as a page's own combo box does. Down opens it.
    mac.onPress = { [unowned self] e in mac.focused = e }
    openPort(onKey: 125)
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"], "pressed once")
    XCTAssertFalse(mac.log.contains("focus port"), "focus was there already, so it is not written again")
    XCTAssertEqual(keysDown, [125], "Down for a combo box")
    XCTAssertEqual(mouseDowns, 0)
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(tried(r), ["ax still_closed"])
    XCTAssertNil(r["fallback"])
  }

  func testFocusIsWrittenWhenThePressLeftItElsewhere() throws {
    mac.focused = "book"
    mac.onFocus = { [unowned self] e in mac.focused = e }
    openPort(onKey: 125)
    let r = try click("port")
    XCTAssertTrue(mac.log.contains("focus port"))
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
  }

  func testAMenuOfTheAppsOwnCountsAsOpened() throws {
    // A pop-up whose list is a menu: the control still reads closed, the menu is there.
    mac.nodes["menu"] = NodeInfo(role: "AXMenu")
    mac.onPress = { [unowned self] _ in mac.openMenuElement = "menu" }
    let r = try click("port")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
  }

  func testThePointerComesLastAndTheReplyNamesWhatWasTriedBeforeIt() throws {
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.onFocus = { [unowned self] e in mac.focused = e }
    openPort(onPointer: true)
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"])
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["fallback"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(tried(r), ["ax refused", "ax_focus_key still_closed"])
  }

  // MARK: a place to type

  func testAComboBoxThatTakesTextIsNotChased() throws {
    // It lists a text selection of its own: the click is for the caret, and Down would move the choice.
    mac.listed["port"] = ["AXExpanded", "AXSelectedTextRange"]
    mac.onPress = { [unowned self] e in mac.focused = e }
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"])
    XCTAssertTrue(mac.posted.isEmpty, "no key and no pointer event")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["tried"])
  }

  func testASearchFieldThatListsExpandedIsNotChased() throws {
    mac.nodes["find"] = NodeInfo(role: "AXTextField", label: "Find a sailing", actions: ["AXPress"], frame: CGRect(x: 400, y: 200, width: 200, height: 24))
    mac.parents["find"] = "page"
    mac.webArea.insert("find")
    mac.states["find"] = AXState(expanded: false)
    mac.listed["find"] = ["AXExpanded"]
    let r = try click("find")
    XCTAssertEqual(presses, ["perform find AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["tried"])
  }

  func testAComboBoxAroundItsFieldIsAPlaceToType() throws {
    // The press puts the caret in the field, and the list opens on typing.
    mac.nodes["wrap"] = NodeInfo(role: "AXGroup", frame: CGRect(x: 150, y: 280, width: 180, height: 24))
    mac.nodes["entry"] = NodeInfo(role: "AXTextField", label: "Port", frame: CGRect(x: 152, y: 282, width: 170, height: 20))
    mac.parents["wrap"] = "port"
    mac.parents["entry"] = "wrap"
    mac.onPress = { [unowned self] _ in mac.focused = "entry" }
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["tried"])
  }

  func testARowOrALinkThatSaysItIsClosedIsNotChased() throws {
    // A tree item says whether it is open, and a click on it selects it.
    mac.nodes["deck"] = NodeInfo(role: "AXRow", subrole: "AXOutlineRow", label: "Car deck", actions: ["AXPress"], frame: CGRect(x: 400, y: 240, width: 200, height: 20))
    mac.nodes["more"] = NodeInfo(role: "AXLink", label: "Routes", actions: ["AXPress"], frame: CGRect(x: 400, y: 280, width: 80, height: 20))
    for e in ["deck", "more"] {
      mac.parents[e] = "page"
      mac.webArea.insert(e)
      mac.states[e] = AXState(expanded: false)
      mac.listed[e] = ["AXExpanded"]
      let r = try click(e)
      XCTAssertEqual(presses.last, "perform \(e) AXPress")
      XCTAssertTrue(mac.posted.isEmpty, e)
      XCTAssertEqual(r["method_used"] as? String, "ax", e)
      XCTAssertNil(r["tried"], e)
    }
    XCTAssertEqual(presses.count, 2)
  }

  func testARefusedPressOnAPlaceToTypeGoesToThePointerWithNoKey() throws {
    mac.listed["port"] = ["AXExpanded", "AXSelectedTextRange"]
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let r = try click("port")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(tried(r), ["ax refused"])
  }

  // MARK: never two presses

  func testAButtonIsPressedOnceWhateverItSays() throws {
    // It reads "not expanded" like everything on the page, and does not list the attribute: that says nothing.
    let r = try click("book")
    XCTAssertEqual(presses, ["perform book AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus book"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertNil(r["tried"])
  }

  func testACheckboxWhoseValueDidNotMoveIsNotPressedAnotherWay() throws {
    let r = try click("trip")
    XCTAssertEqual(presses, ["perform trip AXPress"])
    XCTAssertTrue(mac.posted.isEmpty, "a value that lags would make a second way toggle it back")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    mac.onPress = { [unowned self] e in mac.values[e] = "1" }
    XCTAssertEqual(try click("trip")["effect"] as? String, "changed")
  }

  /// An uncertain end carries no reason, or the one that says the click may have happened. Never one that names a
  /// miss (still_closed, unsupported_action, covered), since a miss is what lets another way or route go on.
  static func namesNoMiss(_ e: ScreenError?) -> Bool {
    guard let e else { return false }
    let reason = e.extra["reason"] as? String
    return reason == nil || reason == "delivery_unknown"
  }

  func testAPressThatMayHaveHappenedEndsTheLadder() {
    mac.performResults["AXPress"] = .failed("AXError -25204")
    let failed = error { try self.click("port") }
    XCTAssertEqual(failed?.code, .failed)
    XCTAssertTrue(failed?.detail.contains("may have happened") == true, failed?.detail ?? "")
    XCTAssertTrue(Self.namesNoMiss(failed), "a reason that names a miss would let another route click again")
    XCTAssertEqual(failed?.retryable, false)
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))

    mac.performResults["AXPress"] = .stillRunning
    let stuck = error { try self.click("port") }
    XCTAssertEqual(stuck?.code, .timeout)
    XCTAssertTrue(Self.namesNoMiss(stuck))
    XCTAssertEqual(stuck?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testTheUserArrivingBetweenRungsStopsTheLadder() {
    mac.onPress = { [unowned self] _ in _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "click") }
    XCTAssertEqual(error { try self.click("port") }?.code, .userActive)
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))
  }

  // MARK: a ladder that runs out

  func testALadderThatRunsOutSaysSoInsteadOfOk() {
    mac.onFocus = { [unowned self] e in mac.focused = e }
    let e = error { try self.click("port") }
    XCTAssertEqual(e?.code, .needsForeground, "auto asks for the foreground rather than taking it")
    XCTAssertEqual(e?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(tried(e?.extra), ["ax still_closed", "ax_focus_key still_closed", "event still_closed"])
    XCTAssertTrue(e?.detail.contains("comboBox \"Port\" still reads closed after a press, focus plus its key, a pointer event") == true, e?.detail ?? "")
    XCTAssertEqual(presses.count, 1)
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(mouseDowns, 1)
  }

  func testMethodAxRunsOutWithoutAPointerEventAndMethodEventWithoutAPress() {
    mac.onFocus = { [unowned self] e in mac.focused = e }
    let ax = error { try self.click("port") { $0.method = .ax } }
    XCTAssertEqual(ax?.code, .failed)
    XCTAssertEqual(ax?.extra["reason"] as? String, "still_closed", "a reason, so another route may still try")
    XCTAssertEqual(tried(ax?.extra), ["ax still_closed", "ax_focus_key still_closed"])
    XCTAssertEqual(mouseDowns, 0)

    mac.log = []; mac.posted = []
    let event = error { try self.click("port") { $0.method = .event } }
    XCTAssertEqual(event?.code, .needsForeground)
    XCTAssertEqual(tried(event?.extra), ["event still_closed"])
    XCTAssertTrue(presses.isEmpty)
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(mouseDowns, 1)
  }

  func testMethodEventStillOpensWhatAPointerOpens() throws {
    openPort(onPointer: true)
    let r = try click("port") { $0.method = .event }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["tried"])
    XCTAssertNil(r["fallback"])
  }

  // MARK: where a key or a pointer event would land

  func testAKeyIsOnlySentWhereItWouldLandOnTheControl() throws {
    openPort(onPointer: true)
    // Another window of the app has the keyboard: nothing is focused and no key is sent.
    mac.keyWindow = 8
    var r = try click("port")
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(tried(r), ["ax still_closed", "ax_focus_key not_key_window"])
    XCTAssertEqual(r["method_used"] as? String, "event")

    // Focus was asked for and went somewhere else.
    mac.keyWindow = 7; mac.states["port"]!.expanded = false; mac.posted = []; mac.log = []
    mac.onFocus = { [unowned self] _ in mac.focused = "book" }
    r = try click("port")
    XCTAssertTrue(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty, "a key goes to whatever has the focus")
    XCTAssertEqual(tried(r), ["ax still_closed", "ax_focus_key focus_elsewhere"])

    // Focus is in a password field.
    mac.states["port"]!.expanded = false; mac.posted = []
    mac.onFocus = { [unowned self] e in mac.focused = e }
    mac.focusedSecure = { true }
    r = try click("port")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(tried(r), ["ax still_closed", "ax_focus_key secure_focus"])
  }

  func testFocusInsideTheControlTakesTheKeyOfWhatHoldsIt() throws {
    // Focus lands on the arrow inside the picker, which no key activates: none is sent.
    mac.nodes["arrow"] = NodeInfo(role: "AXImage", frame: CGRect(x: 326, y: 282, width: 20, height: 20))
    mac.parents["arrow"] = "port"
    mac.onFocus = { [unowned self] _ in mac.focused = "arrow" }
    openPort(onPointer: true)
    let r = try click("port")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(tried(r), ["ax still_closed", "ax_focus_key no_key"])
    XCTAssertEqual(r["method_used"] as? String, "event")
  }

  func testThePointerNeverClicksAPasswordFieldOrAControlOverTheRef() {
    // Nothing above the note offers a press and no key activates a text: the pointer event is the only rung.
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: mac.nodes["note"]!.frame)
    mac.candidates = [("pw", pw, false, true, 7)]
    XCTAssertEqual(error { try self.click("note") }?.extra["reason"] as? String, "secure_field")
    let banner = NodeInfo(role: "AXButton", label: "Accept cookies", actions: ["AXPress"], frame: mac.nodes["note"]!.frame)
    mac.candidates = [("banner", banner, false, false, 7)]
    let covered = error { try self.click("note") }
    XCTAssertEqual(covered?.code, .failed)
    XCTAssertEqual(covered?.extra["reason"] as? String, "covered")
    XCTAssertTrue(covered?.detail.hasPrefix("button \"Accept cookies\" is over the middle of staticText \"Sailings may change\"") == true, covered?.detail ?? "")
    XCTAssertEqual(covered?.retryable, true, "nothing left the helper")
    XCTAssertEqual(mouseDowns, 0)
  }

  func testAPlainTextIsStillClickedByAPointerEvent() throws {
    mac.candidates = [("note", mac.nodes["note"]!, false, false, 7)]
    let r = try click("note")
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertTrue(presses.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertNil(r["tried"])
    XCTAssertNil(r["fallback"], "it was the first rung, not a fallback")
  }

  func testNothingAccessibilityCanDoIsACertainRefusal() {
    let e = error { try self.click("note") { $0.method = .ax } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertTrue(mac.posted.isEmpty)

    // A press the app refused outright, with no key to fall back on under method ax.
    mac.nodes["text"]!.actions = ["AXPress"]
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let refused = error { try self.click("text") { $0.method = .ax } }
    XCTAssertEqual(refused?.code, .failed)
    XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action")
    XCTAssertTrue(refused?.detail.contains("not supported here") == true, refused?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testARefOffTheWindowIsRefusedForThePointerAsBefore() {
    mac.nodes["note"]!.frame = CGRect(x: 900, y: 900, width: 40, height: 20)
    let e = error { try self.click("note") { $0.method = .event } }
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  // MARK: a click by point on a canvas

  /// A seating plan drawn on a canvas, and a click at one seat on it.
  private func seat(_ edit: (inout ActRequest) -> Void = { _ in }) -> ActRequest {
    let plan = NodeInfo(role: "AXImage", label: "Seating plan", actions: ["AXPress"], frame: CGRect(x: 380, y: 200, width: 300, height: 180))
    mac.nodes["plan"] = plan
    mac.parents["plan"] = "page"
    mac.webArea.insert("plan")
    mac.candidates = [("plan", plan, false, false, 7), ("page", mac.nodes["page"]!, false, false, 7)]
    var a = ActRequest(op: .click, window: 7); a.lease = "L"
    a.target = .point(CGPoint(x: 400, y: 200))
    edit(&a)
    return a
  }

  func testAPointOnACanvasGoesAsAPointerEventAtThatPoint() throws {
    let r = try runner.act(seat())
    XCTAssertTrue(presses.isEmpty, "a press would land in the middle of the plan, whichever seat was meant")
    let downs: [CGPoint] = mac.posted.compactMap { if case .mouse(.down, _, let global, _, _, _) = $0 { return global }; return nil }
    XCTAssertEqual(downs, [CGPoint(x: 500, y: 300)])
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertNil(r["picked"])
  }

  func testMethodAxRefusesAPointOnACanvasInsteadOfPressingIt() {
    let e = error { try self.runner.act(self.seat { $0.method = .ax }) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertTrue(e?.detail.contains("nothing actionable under that point") == true, e?.detail ?? "")
    XCTAssertTrue(presses.isEmpty)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAnAppsOwnImageIsStillPressedByPoint() throws {
    let a = seat()
    mac.webArea.remove("plan")
    let r = try runner.act(a)
    XCTAssertEqual(presses, ["perform plan AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["picked"] as? String, "image \"Seating plan\"")
  }
}
