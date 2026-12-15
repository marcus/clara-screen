import CoreGraphics
import XCTest
@testable import ScreenCore

/// A pointer event lands on whatever is drawn where it goes. These tests are about where one goes for a ref, and
/// about a ref that is out of view by the test a read marks a line `offscreen` by: a row its list has scrolled away
/// lies inside the window's frame, with something else drawn in its place. Such a ref gets no pointer event, by any
/// way of sending one, and a ref that shows in part gets it where it shows.
final class PointerOutOfViewTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let still = [UInt8](repeating: 10, count: 64)

  /// A booking app's window (x 100 to 700, y 100 to 500) with a list of berths that shows y 150 to 300, and a
  /// toolbar under the list. `near` is a row in view. `row`, `book` and `note` are in the list and scrolled away:
  /// they lie inside the window, where the toolbar is drawn. `far` lies below the window.
  ///
  /// The same window holds a page for the tests of a click in web content: its view shows y 150 to 400, `pier`
  /// and `find` are in view, and `more` lies below what the view shows, inside the window.
  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.booking", app: "Booking", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["app"] = NodeInfo(role: "AXApplication")
    mac.nodes["win"] = NodeInfo(role: "AXWindow", frame: mac.windows[7]!.frame)
    mac.nodes["list"] = NodeInfo(role: "AXScrollArea", label: "Berths", frame: CGRect(x: 150, y: 150, width: 300, height: 150))
    mac.nodes["near"] = NodeInfo(role: "AXStaticText", label: "Berth 1", actions: ["AXScrollToVisible"], frame: CGRect(x: 150, y: 200, width: 300, height: 30))
    mac.nodes["row"] = NodeInfo(role: "AXStaticText", label: "Berth 40", actions: ["AXScrollToVisible"], frame: CGRect(x: 150, y: 420, width: 300, height: 30))
    mac.nodes["book"] = NodeInfo(role: "AXButton", label: "Book", actions: ["AXPress", "AXShowMenu", "AXScrollToVisible"], frame: CGRect(x: 150, y: 430, width: 60, height: 30))
    mac.nodes["note"] = NodeInfo(role: "AXTextField", label: "Note", value: "", actions: ["AXScrollToVisible"], frame: CGRect(x: 220, y: 430, width: 200, height: 24))
    mac.nodes["far"] = NodeInfo(role: "AXStaticText", label: "Berth 90", actions: ["AXScrollToVisible"], frame: CGRect(x: 150, y: 2000, width: 300, height: 30))
    mac.nodes["send"] = NodeInfo(role: "AXButton", label: "Send order", actions: ["AXPress"], frame: CGRect(x: 150, y: 410, width: 300, height: 60))
    mac.parents = ["win": "app", "list": "win", "near": "list", "row": "list", "book": "list", "note": "list", "far": "list", "send": "win"]

    mac.nodes["view"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 100, y: 150, width: 600, height: 250))
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", actions: ["AXPress"], frame: CGRect(x: 100, y: 150, width: 600, height: 900))
    mac.nodes["pier"] = NodeInfo(role: "AXComboBox", label: "Pier", actions: ["AXPress"], frame: CGRect(x: 500, y: 200, width: 150, height: 24))
    mac.nodes["find"] = NodeInfo(role: "AXButton", label: "Find sailings", actions: ["AXPress", "AXShowMenu"], frame: CGRect(x: 500, y: 250, width: 120, height: 24))
    mac.nodes["more"] = NodeInfo(role: "AXButton", label: "More sailings", actions: ["AXPress", "AXShowMenu", "AXScrollToVisible"], frame: CGRect(x: 500, y: 430, width: 120, height: 24))
    for e in ["pier", "find", "more"] { mac.parents[e] = "page"; mac.states[e] = AXState(expanded: false) }
    mac.parents["page"] = "view"; mac.parents["view"] = "win"
    mac.webArea = ["pier", "find", "more"]
    mac.listed["pier"] = ["AXExpanded"]
    mac.picture = (still, still)

    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func ref(_ e: String) -> String {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return runner.refs.ref(for: e, window: 7)
  }
  private func request(_ op: ActOp, _ e: String, _ edit: (inout ActRequest) -> Void = { _ in }) -> ActRequest {
    var a = ActRequest(op: op, window: 7); a.lease = "L"
    a.target = .ref(ref(e))
    edit(&a)
    return a
  }
  private func act(_ op: ActOp, _ e: String, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON { try sentChecked(runner, mac, request(op, e, edit)) }
  private func refused(_ op: ActOp, _ e: String, _ edit: (inout ActRequest) -> Void = { _ in }) -> ScreenError? {
    do { _ = try act(op, e, edit); return nil } catch { return error as? ScreenError }
  }
  /// Where each button went down.
  private var downs: [CGPoint] { mac.posted.compactMap { if case let .mouse(.down, _, global, _, _, _) = $0 { return global }; return nil } }
  private var ups: [CGPoint] { mac.posted.compactMap { if case let .mouse(.up, _, global, _, _, _) = $0 { return global }; return nil } }
  private var presses: [String] { mac.log.filter { $0.hasSuffix(" AXPress") } }
  private var cameForward: Bool { mac.log.contains { $0.hasPrefix("raise ") || $0.hasPrefix("activate ") } }
  private func tried(_ j: JSON?) -> [String] { (j?["tried"] as? [JSON] ?? []).map { "\($0["method"] ?? "?") \($0["result"] ?? "?")" } }
  private func forget() { mac.posted = []; mac.glides = []; mac.log = []; mac.capturedAround = [] }
  /// The foreground is this agent's to take.
  private func foreground() throws {
    try leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }
  /// The browser is the app in front, with its keyboard on `focus`.
  private func inFront(focus: String) { mac.front = 200; mac.focused = focus }

  private let byScrollTo = "Scroll it into view first: the action scroll_to on its ref, or a scroll of what holds it"
  /// What a refusal says of `what`, which is out of view.
  private func hidden(_ what: String) -> String {
    "\(what) is out of view: a pointer event would go to whatever is drawn in its place, so none was sent. \(byScrollTo)"
  }
  /// The refusal of a pointer event at an element that is out of view: nothing sent, and not the same call again.
  private func assertHeld(_ e: ScreenError?, _ words: String, _ note: String = "", file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(e?.code, .badRequest, note, file: file, line: line)
    XCTAssertEqual(e?.extra["reason"] as? String, "offscreen", note, file: file, line: line)
    XCTAssertEqual(e?.retryable, false, note, file: file, line: line)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, note, file: file, line: line)
    XCTAssertEqual(e?.detail, words, note, file: file, line: line)
    XCTAssertTrue(mac.posted.isEmpty, "\(note): \(mac.posted.count) events were posted", file: file, line: line)
  }

  // MARK: a ref that is out of view gets no pointer event

  func testAClickOnARowItsListHasScrolledAwaySendsNoPointerEvent() throws {
    // In view, a row that offers no press is clicked at its middle with pointer events.
    let r = try act(.click, "near")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(downs, [CGPoint(x: 300, y: 215)])
    // The row its list has scrolled away lies inside the window, where the toolbar is drawn: the click would go to
    // the toolbar. Nothing is sent, and it is said before the cursor moves.
    forget()
    assertHeld(refused(.click, "row"), hidden("\(ref("row")) (staticText \"Berth 40\")"))
    XCTAssertTrue(mac.glides.isEmpty, "the cursor did not move to where the row is not")
    // The same for a press, which is a click by another name.
    assertHeld(refused(.press, "row"), hidden("\(ref("row")) (staticText \"Berth 40\")"), "press")
  }

  func testEveryWayOfSendingAPointerEventAtItIsHeld() throws {
    let book = "\(ref("book")) (button \"Book\")"
    // Through accessibility the button is pressed where it is: a press needs no view.
    _ = try act(.click, "book")
    XCTAssertEqual(presses, ["perform book AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    forget()
    // As pointer events it is not: by the method that asks for them, and for the clicks accessibility has no form of.
    assertHeld(refused(.click, "book") { $0.method = .event }, hidden(book), "method event")
    assertHeld(refused(.click, "book") { $0.button = .right }, hidden(book), "a right click")
    assertHeld(refused(.click, "book") { $0.count = 2 }, hidden(book), "a double click")
    assertHeld(refused(.click, "book") { $0.mods = [.cmd] }, hidden(book), "a click with a modifier")
    XCTAssertTrue(presses.isEmpty, "and nothing pressed it in their place")
    // With the real pointer neither, and the window stays where it is: the refusal comes before the raise.
    try foreground()
    forget()
    assertHeld(refused(.click, "book") { $0.method = .foreground }, hidden(book), "method foreground")
    XCTAssertFalse(cameForward, "\(mac.log)")
    XCTAssertTrue(mac.glides.isEmpty)
  }

  func testADragNeitherStartsNorPassesThroughNorEndsAtIt() throws {
    let row = hidden("\(ref("row")) (staticText \"Berth 40\")")
    assertHeld(refused(.drag, "row") { $0.method = .event; $0.to = .point(CGPoint(x: 100, y: 100)) }, row, "the start")
    let to = Target.ref(ref("row"))
    assertHeld(refused(.drag, "near") { $0.method = .event; $0.to = to }, row, "the end")
    assertHeld(refused(.drag, "near") { $0.method = .event; $0.waypoints = [to]; $0.to = .point(CGPoint(x: 100, y: 100)) }, row, "a point on the way")
    // In view the drag goes from the middle of one row to the middle of the other.
    mac.nodes["row"]!.frame = CGRect(x: 150, y: 240, width: 300, height: 30)
    _ = try act(.drag, "near") { $0.method = .event; $0.to = to }
    XCTAssertEqual(downs, [CGPoint(x: 300, y: 215)])
    XCTAssertEqual(ups, [CGPoint(x: 300, y: 255)])
  }

  func testAPressTheAppRefusesGetsNoPointerEventInItsPlace() throws {
    // The app answers that the button takes no press here, and nothing answers for the point: in view, the click
    // goes on as a pointer event at the button's middle.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.nodes["book"]!.frame = CGRect(x: 150, y: 240, width: 60, height: 30)
    let r = try act(.click, "book")
    XCTAssertEqual(r["fallback"] as? String, "event")
    XCTAssertEqual(downs, [CGPoint(x: 180, y: 255)])
    // Out of view no event stands in for the press, and the refusal says both.
    forget()
    mac.nodes["book"]!.frame = CGRect(x: 150, y: 430, width: 60, height: 30)
    let e = refused(.click, "book")
    assertHeld(e, "press is not supported here, and " + hidden("\(ref("book")) (button \"Book\")"))
    XCTAssertEqual(presses, ["perform book AXPress"], "the press was asked for, and the app refused it outright")
  }

  func testTheClickThatFetchesTheKeyboardIsNotSentAtAFieldOutOfView() throws {
    // Another window of the app has the keyboard, and the app answers for the field wherever its frame lies. In
    // view, typing by ref clicks the field's middle first.
    mac.keyWindow = 8
    mac.candidates = [("note", mac.nodes["note"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { mac.keyWindow = 7 } }
    mac.nodes["note"]!.frame = CGRect(x: 220, y: 240, width: 200, height: 24)
    let r = try act(.type, "note") { $0.text = "hi" }
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertEqual(downs, [CGPoint(x: 320, y: 252)])
    // Out of view the click is left out, and the act answers as it does where that click cannot go.
    forget()
    mac.keyWindow = 8
    mac.nodes["note"]!.frame = CGRect(x: 220, y: 430, width: 200, height: 24)
    let e = refused(.type, "note") { $0.text = "hi" }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertNil(e?.extra["focus_click"])
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertTrue(mac.posted.isEmpty, "no click and no key")
    XCTAssertFalse(mac.log.contains("focus note"), "and no focus write for a click that does not go")
  }

  func testARefusalNamesTheScrollThatTheElementHas() {
    // An element that cannot scroll itself into view is told the other scroll.
    mac.nodes["row"]!.actions = []
    let e = refused(.click, "row")
    XCTAssertEqual(e?.extra["reason"] as? String, "offscreen")
    XCTAssertEqual(e?.detail, "\(ref("row")) (staticText \"Berth 40\") is out of view: a pointer event would go to whatever is drawn in its place, so none was sent. "
                   + "Scroll it into view first: a scroll of what holds it, since it has no scroll_to of its own (no AXScrollToVisible)")
    // A password field goes unnamed, as in a reply.
    mac.nodes["note"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", actions: ["AXScrollToVisible"], frame: CGRect(x: 220, y: 430, width: 200, height: 24))
    let secret = refused(.click, "note") { $0.method = .event }
    XCTAssertEqual(secret?.detail, hidden("\(ref("note")) (textField)"))
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testWhatAnApprovalCallsOffscreenGetsNoPointerEvent() throws {
    // One answer for the person asked to approve an act and for the act: where the approval says `offscreen`, no
    // pointer event goes, and where it does not, one does.
    mac.nodes["loose"] = NodeInfo(role: "AXStaticText", label: "Loose", frame: CGRect(x: 150, y: 420, width: 300, height: 30))
    mac.nodes["boxed"] = NodeInfo(role: "AXStaticText", label: "Boxed", frame: CGRect(x: 150, y: 420, width: 300, height: 30))
    mac.nodes["box"] = NodeInfo(role: "AXGroup", frame: CGRect(x: 150, y: 150, width: 300, height: 150))
    mac.nodes["unread"] = NodeInfo(role: "AXStaticText", label: "Unread", frame: CGRect(x: 150, y: 420, width: 300, height: 30))
    mac.parents["boxed"] = "box"; mac.parents["box"] = "win"; mac.parents["unread"] = "ghost"
    for (e, away) in [("near", false), ("send", false), ("row", true), ("book", true), ("note", true), ("far", true),
                      // Where the frames cannot say, an element is not called out of view, and the event goes as it
                      // did: no parent is known, a box that is no scroll area, a parent that cannot be read.
                      ("loose", false), ("boxed", false), ("unread", false)] {
      forget()
      let a = request(.click, e) { $0.method = .event }
      XCTAssertEqual(try runner.describe(a)["offscreen"] as? Bool, away, e)
      let sent = (try? sentChecked(runner, mac, a)) != nil
      XCTAssertEqual(sent, !away, e)
      XCTAssertEqual(downs.isEmpty, away, "\(e): \(downs)")
    }
    // An element with no extent in a page is out of view for both: a browser that cuts frames to what shows gives
    // a button below the fold just that. Outside a page it is an element its app does not show, for both.
    forget()
    mac.nodes["more"]!.frame = CGRect(x: 500, y: 400, width: 120, height: 0)
    let cut = request(.click, "more") { $0.method = .event }
    XCTAssertEqual(try runner.describe(cut)["offscreen"] as? Bool, true)
    XCTAssertEqual(refused(.click, "more") { $0.method = .event }?.extra["reason"] as? String, "offscreen")
    XCTAssertTrue(mac.posted.isEmpty)
    mac.nodes["row"]!.frame = CGRect(x: 150, y: 420, width: 300, height: 0)
    mac.parents["row"] = "win"
    XCTAssertEqual(try runner.describe(request(.click, "row") { $0.method = .event })["offscreen"] as? Bool, false)
  }

  func testWhatMainSaidOfAPointOutsideTheWindowAndOfAScrollStands() {
    // Below the window: the refusal a point outside the window has always had.
    let far = refused(.click, "far")
    XCTAssertEqual(far?.code, .badRequest)
    XCTAssertEqual(far?.detail, "target point is outside the window; scroll it into view first")
    XCTAssertNil(far?.extra["reason"])
    // A scroll by ref has its own aim, and its own words where nothing of its target shows.
    let wheel = refused(.scroll, "row") { $0.dy = 1 }
    XCTAssertEqual(wheel?.detail, "scroll target is outside its visible area. Scroll its container instead")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  // MARK: in web content

  func testThePagesPointerEventIsLeftOutAtARefOutOfView() throws {
    // In view, the pointer event alone goes to the button's middle.
    _ = try act(.click, "find") { $0.method = .event }
    XCTAssertEqual(downs, [CGPoint(x: 560, y: 262)])
    // Below what the page's view shows, inside the window: none is sent.
    forget()
    let e = refused(.click, "more") { $0.method = .event }
    assertHeld(e, hidden("button \"More sailings\""))
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, false)
    // Under method auto the ways before it are tried, and the list says why the last one was not.
    forget()
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let auto = refused(.click, "more")
    assertHeld(auto, hidden("button \"More sailings\""), "auto")
    XCTAssertEqual(tried(auto?.extra), ["ax refused", "ax_focus_key not_in_front", "event offscreen"])
  }

  func testAClickThatRanOutOfWaysNamesNoForegroundClickForARefOutOfView() {
    // In front, a press and the key were delivered to a picker that still reads closed. In view, the way not tried
    // is a click with the real pointer.
    inFront(focus: "pier")
    let shown = refused(.click, "pier")
    XCTAssertEqual(shown?.code, .needsForeground)
    XCTAssertEqual(shown?.extra["reason"] as? String, "still_closed")
    // Out of view no pointer click reaches it, in front either: the click ends there and names the scroll. A press
    // and a key went out before that, so the refusal has the code a caller ends at whatever the reason, it says
    // that input went, and its sentence begins with what was delivered and never says that nothing was sent.
    forget()
    mac.nodes["pier"]!.frame = CGRect(x: 500, y: 430, width: 150, height: 24)
    mac.nodes["pier"]!.actions = ["AXPress", "AXScrollToVisible"]
    let e = refused(.click, "pier")
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertEqual(e?.extra["reason"] as? String, "offscreen")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key no_change"])
    XCTAssertEqual(e?.detail, "a press and focus plus its key were delivered to comboBox \"Pier\" and nothing in the window changed: it still reads closed. "
                   + "comboBox \"Pier\" is out of view, so no pointer event followed: it would go to whatever is drawn in its place, in the background or in front. "
                   + "Read the window before sending more. A pointer click needs it in view: the action scroll_to on its ref, or a scroll of what holds it")
    XCTAssertFalse(e?.detail.contains("none was sent") == true, e?.detail ?? "")
    XCTAssertTrue(downs.isEmpty)
    // Behind other apps the key is left out and the pointer event is the way that was held: the same end, after
    // the one press.
    forget()
    mac.front = 100
    mac.focused = nil
    let behind = refused(.click, "pier")
    XCTAssertEqual(behind?.code, .badRequest)
    XCTAssertEqual(behind?.extra["reason"] as? String, "offscreen")
    XCTAssertEqual(behind?.retryable, false)
    XCTAssertEqual(behind?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(tried(behind?.extra), ["ax no_change", "ax_focus_key not_in_front", "event offscreen"])
    XCTAssertEqual(behind?.detail, "a press was delivered to comboBox \"Pier\" and nothing in the window changed: it still reads closed. "
                   + "comboBox \"Pier\" is out of view, so no pointer event followed: it would go to whatever is drawn in its place, in the background or in front. "
                   + "Read the window before sending more. A pointer click needs it in view: the action scroll_to on its ref, or a scroll of what holds it")
    XCTAssertEqual(presses, ["perform pier AXPress"])
    XCTAssertTrue(downs.isEmpty)
  }

  func testAfterAWayThatWentWhatIsOverThePlaceIsNamedBeforeTheView() throws {
    // The picker is out of view, and accessibility names another control at the place where it would be clicked.
    // A click that ran out of ways has always named that control and ended there, and it still does: what is over
    // the place is asked before the view. In front, after a press and the key.
    inFront(focus: "pier")
    mac.nodes["pier"]!.frame = CGRect(x: 500, y: 430, width: 150, height: 24)
    mac.candidates = [("send", mac.nodes["send"]!, false, false, 7)]
    let e = refused(.click, "pier")
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key no_change"])
    let cover = try XCTUnwrap((e?.extra["cover"] as? JSON)?["ref"] as? String)
    XCTAssertEqual(try runner.refs.resolve(cover, window: 7), "send")
    XCTAssertEqual(e?.detail, "a press and focus plus its key were delivered to comboBox \"Pier\" and nothing in the window changed: it still reads closed. "
                   + "button \"Send order\" (\(cover)) is over the middle of comboBox \"Pier\", so a pointer click there would go to it, in the background or in front: none was sent. "
                   + "Read the window first. Click that instead if it is what you mean, or scroll comboBox \"Pier\" clear of it")
    XCTAssertTrue(downs.isEmpty)
    // Behind other apps, after the one press: the pointer event is the way that looked, and the list and the
    // reason say the same.
    forget()
    mac.front = 100
    mac.focused = nil
    let behind = refused(.click, "pier")
    XCTAssertEqual(behind?.code, .failed)
    XCTAssertEqual(behind?.extra["reason"] as? String, "covered")
    XCTAssertEqual(behind?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(tried(behind?.extra), ["ax no_change", "ax_focus_key not_in_front", "event covered"])
    XCTAssertEqual(try runner.refs.resolve(try XCTUnwrap((behind?.extra["cover"] as? JSON)?["ref"] as? String), window: 7), "send")
    XCTAssertTrue(downs.isEmpty)
    // A password field at that place is the reason, as ever, and is not named.
    forget()
    let vault = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 500, y: 420, width: 150, height: 40))
    mac.nodes["vault"] = vault
    mac.parents["vault"] = "win"
    mac.candidates = [("vault", vault, false, true, 7)]
    let secret = refused(.click, "pier")
    XCTAssertEqual(secret?.code, .failed)
    XCTAssertEqual(secret?.extra["reason"] as? String, "secure_field")
    XCTAssertNil(secret?.extra["cover"])
    XCTAssertFalse(secret?.detail.contains("Passphrase") == true, secret?.detail ?? "")
    XCTAssertTrue(downs.isEmpty)
  }

  func testThePagesPointerEventNamesWhatIsUnderThePlaceBeforeTheView() throws {
    // Nothing was sent yet. A button below what the page's view shows, with another control named at the place: the
    // pointer event is left out as it is for a ref in view, and the click names the control.
    mac.candidates = [("send", mac.nodes["send"]!, false, false, 7)]
    let e = refused(.click, "more") { $0.method = .event }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    let cover = try XCTUnwrap((e?.extra["cover"] as? JSON)?["ref"] as? String)
    XCTAssertEqual(try runner.refs.resolve(cover, window: 7), "send")
    XCTAssertEqual(e?.detail, "button \"Send order\" (\(cover)) is over the middle of button \"More sailings\", so a click there would go to it; nothing was clicked. "
                   + "Click that instead if it is what you mean, or scroll button \"More sailings\" clear of it")
    XCTAssertTrue(mac.posted.isEmpty)
    // Under method auto the ways before it are tried, and the list says for the last one what the reason says.
    forget()
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let auto = refused(.click, "more")
    XCTAssertEqual(auto?.code, .failed)
    XCTAssertEqual(auto?.extra["reason"] as? String, "covered")
    XCTAssertEqual(auto?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(tried(auto?.extra), ["ax refused", "ax_focus_key not_in_front", "event covered"])
    XCTAssertTrue(mac.posted.isEmpty)
    // A password field at that place is the reason, and is not named.
    forget()
    let vault = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 500, y: 420, width: 150, height: 40))
    mac.nodes["vault"] = vault
    mac.parents["vault"] = "win"
    mac.candidates = [("vault", vault, false, true, 7)]
    let secret = refused(.click, "more") { $0.method = .event }
    XCTAssertEqual(secret?.code, .failed)
    XCTAssertEqual(secret?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(secret?.extra["input_sent"] as? Bool, false)
    XCTAssertNil(secret?.extra["cover"])
    XCTAssertFalse(secret?.detail.contains("Passphrase") == true, secret?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
    // With nothing else named there the event is left out as out of view
    // (testThePagesPointerEventIsLeftOutAtARefOutOfView).
  }

  func testARightClickThatBecomesAPointerEventInAPageIsHeld() throws {
    // Method ax asks for AXShowMenu, which a page answers with the browser's own menu, so the right click goes as a
    // pointer event there. In view it does.
    let r = try act(.click, "find") { $0.button = .right; $0.method = .ax }
    XCTAssertEqual(r["fallback"] as? String, "event")
    XCTAssertEqual(downs, [CGPoint(x: 560, y: 262)])
    forget()
    assertHeld(refused(.click, "more") { $0.button = .right; $0.method = .ax }, hidden("\(ref("more")) (button \"More sailings\")"))
    XCTAssertFalse(mac.log.contains { $0.hasSuffix(" AXShowMenu") })
  }

  func testARefAPageGivesNoExtentGetsNoPointerEvent() throws {
    // A browser that cuts frames to what shows gives a button below the fold no height. The middle of such a frame
    // is a point on the page's edge, where something else is drawn, and nothing of the button shows: it is out of
    // view, whichever way the pointer event was to go.
    mac.nodes["more"]!.frame = CGRect(x: 500, y: 400, width: 120, height: 0)
    let byRef = hidden("\(ref("more")) (button \"More sailings\")")
    assertHeld(refused(.click, "more") { $0.method = .event }, hidden("button \"More sailings\""), "the pointer event alone")
    assertHeld(refused(.click, "more") { $0.button = .right }, byRef, "a right click")
    assertHeld(refused(.click, "more") { $0.count = 2 }, byRef, "a double click")
    assertHeld(refused(.drag, "more") { $0.method = .event; $0.to = .point(CGPoint(x: 100, y: 100)) }, byRef, "a drag")
    try foreground()
    assertHeld(refused(.click, "more") { $0.method = .foreground }, byRef, "the real pointer")
    XCTAssertFalse(cameForward, "\(mac.log)")
  }

  // MARK: a ref that shows in part gets the event where it shows

  /// A row of the list at `y`, 30 high, that offers no press.
  private func berth(_ y: CGFloat, x: CGFloat = 150, width: CGFloat = 300, height: CGFloat = 30) {
    mac.nodes["berth"] = NodeInfo(role: "AXStaticText", label: "Berth 5", frame: CGRect(x: x, y: y, width: width, height: height))
    mac.parents["berth"] = "list"
  }
  /// Where a click on the row goes as pointer events.
  private func clicked(_ e: String = "berth", _ edit: (inout ActRequest) -> Void = { _ in }) throws -> [CGPoint] {
    forget()
    _ = try act(.click, e, edit)
    return downs
  }

  func testAClickWhoseMiddleShowsKeepsItsPoint() throws {
    // Whole in view: the middle of the frame, as ever.
    berth(200)
    XCTAssertEqual(try clicked(), [CGPoint(x: 300, y: 215)])
    // Cut by the list's lower edge at y 300, with its middle above the edge: the same point, not the middle of the
    // 24 points that show.
    berth(276)
    XCTAssertEqual(try clicked(), [CGPoint(x: 300, y: 291)])
  }

  func testAMiddleItsListHidesMovesToTheMiddleOfWhatShows() throws {
    // The row shows its upper 10 points above the list's lower edge. Its middle, at y 305, is inside the window,
    // where the toolbar is drawn: the click goes to the middle of what shows.
    berth(290)
    XCTAssertEqual(try clicked(), [CGPoint(x: 300, y: 295)])
    // A row wider than its list, scrolled sideways: the same across.
    berth(200, x: 400)
    XCTAssertEqual(try clicked(), [CGPoint(x: 425, y: 215)])
    // A table that reports its whole content as its frame gets the click in the middle of what its list shows,
    // where its own middle lies far below the window.
    berth(150, height: 2000)
    XCTAssertEqual(try clicked(), [CGPoint(x: 300, y: 225)])
    // With the real pointer too.
    try foreground()
    berth(290)
    XCTAssertEqual(try clicked { $0.method = .foreground }, [CGPoint(x: 300, y: 295)])
  }

  func testTheWindowsEdgeAndEveryListAboveCountAndWhatIsAboveASheetDoesNot() throws {
    // Cut by the window's lower edge at y 500, with its middle below it: the middle of what the window shows.
    mac.nodes["tail"] = NodeInfo(role: "AXStaticText", label: "Total", frame: CGRect(x: 150, y: 490, width: 60, height: 40))
    mac.parents["tail"] = "win"
    XCTAssertEqual(try clicked("tail"), [CGPoint(x: 180, y: 495)])
    // A list inside the list: what both show.
    mac.nodes["inner"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 150, y: 250, width: 200, height: 200))
    mac.parents["inner"] = "list"
    mac.nodes["berth"] = NodeInfo(role: "AXStaticText", label: "Berth 5", frame: CGRect(x: 150, y: 280, width: 300, height: 100))
    mac.parents["berth"] = "inner"
    XCTAssertEqual(try clicked(), [CGPoint(x: 250, y: 290)])
    // The walk up ends at what the element is shown in: a scroll area above a sheet hides nothing in it.
    mac.nodes["sheet"] = NodeInfo(role: "AXSheet", frame: CGRect(x: 200, y: 100, width: 400, height: 300))
    mac.parents["sheet"] = "list"
    mac.nodes["berth"] = NodeInfo(role: "AXStaticText", label: "Berth 5", frame: CGRect(x: 250, y: 290, width: 300, height: 60))
    mac.parents["berth"] = "sheet"
    XCTAssertEqual(try clicked(), [CGPoint(x: 400, y: 320)])
  }

  func testADragAPressTheAppRefusedAndAPagesPointerEventAreAimedTheSameWay() throws {
    // Where a drag ends.
    berth(290)
    let to = Target.ref(ref("berth"))
    _ = try act(.drag, "near") { $0.method = .event; $0.to = to }
    XCTAssertEqual(ups, [CGPoint(x: 300, y: 295)])
    // The pointer event that stands in for a press the app refused outright.
    forget()
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.nodes["book"]!.frame = CGRect(x: 150, y: 290, width: 60, height: 30)
    _ = try act(.click, "book")
    XCTAssertEqual(downs, [CGPoint(x: 180, y: 295)])
    mac.performResults = [:]
    // A button of a page that its view shows the upper 10 points of.
    forget()
    mac.nodes["more"]!.frame = CGRect(x: 500, y: 390, width: 120, height: 24)
    _ = try act(.click, "more") { $0.method = .event }
    XCTAssertEqual(downs, [CGPoint(x: 560, y: 395)])
    // And the right click that becomes a pointer event there.
    forget()
    _ = try act(.click, "more") { $0.button = .right; $0.method = .ax }
    XCTAssertEqual(downs, [CGPoint(x: 560, y: 395)])
  }

  // MARK: what goes with the place the event goes to

  func testTheCursorAndThePictureGoWithAnEventThatIsAimedLate() throws {
    // The app refuses the press of a button whose middle its list hides. The cursor went to the middle, as for any
    // press, and goes on to where the pointer event is sent. The picture is compared around that place.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.nodes["book"]!.frame = CGRect(x: 150, y: 290, width: 60, height: 30)
    _ = try act(.click, "book")
    XCTAssertEqual(downs, [CGPoint(x: 180, y: 295)])
    XCTAssertEqual(mac.glides, [CGPoint(x: 180, y: 305), CGPoint(x: 180, y: 295)])
    XCTAssertFalse(mac.capturedAround.isEmpty)
    XCTAssertTrue(mac.capturedAround.allSatisfy { $0 == CGPoint(x: 80, y: 195) }, "\(mac.capturedAround)")
    // Whole in view the cursor is where the event goes already.
    forget()
    mac.nodes["book"]!.frame = CGRect(x: 150, y: 240, width: 60, height: 30)
    _ = try act(.click, "book")
    XCTAssertEqual(mac.glides, [CGPoint(x: 180, y: 255)])
    XCTAssertTrue(mac.capturedAround.allSatisfy { $0 == CGPoint(x: 80, y: 155) }, "\(mac.capturedAround)")
    mac.performResults = [:]
    // The pointer event of a click in a page, for a button its view shows the upper 10 points of.
    forget()
    mac.nodes["more"]!.frame = CGRect(x: 500, y: 390, width: 120, height: 24)
    _ = try act(.click, "more") { $0.method = .event }
    XCTAssertEqual(mac.glides, [CGPoint(x: 560, y: 402), CGPoint(x: 560, y: 395)])
    XCTAssertFalse(mac.capturedAround.isEmpty)
    XCTAssertTrue(mac.capturedAround.allSatisfy { $0 == CGPoint(x: 460, y: 295) }, "\(mac.capturedAround)")
    // A picker that says it is closed is watched by the click itself: around the same place.
    forget()
    mac.nodes["pier"]!.frame = CGRect(x: 500, y: 390, width: 150, height: 24)
    let e = refused(.click, "pier") { $0.method = .event }
    XCTAssertEqual(e?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(downs, [CGPoint(x: 575, y: 395)])
    XCTAssertFalse(mac.capturedAround.isEmpty)
    XCTAssertTrue(mac.capturedAround.allSatisfy { $0 == CGPoint(x: 475, y: 295) }, "\(mac.capturedAround)")
  }

  func testAnAppHiddenFromAgentsIsLookedForWhereTheEventGoes() throws {
    // A window of an app that is hidden from agents lies over the 10 points of a row that show.
    mac.windows[7]!.bundle = "com.example.target"
    mac.hidden = ["com.example.vault"]
    mac.windows[9] = WindowInfo(id: 9, pid: 300, bundle: "com.example.vault", app: "Vault", frame: CGRect(x: 290, y: 292, width: 20, height: 6))
    berth(290)
    XCTAssertEqual(refused(.click, "berth")?.code, .hiddenApp)
    XCTAssertTrue(mac.posted.isEmpty)
    // Over the row's middle, which the list hides and where no event goes, it stops nothing.
    mac.windows[9]!.frame = CGRect(x: 290, y: 302, width: 20, height: 6)
    XCTAssertEqual(try clicked(), [CGPoint(x: 300, y: 295)])
    // The same where the event is aimed only once the app has refused a press.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.nodes["book"]!.frame = CGRect(x: 150, y: 290, width: 60, height: 30)
    mac.windows[9]!.frame = CGRect(x: 170, y: 292, width: 20, height: 6)
    forget()
    XCTAssertEqual(refused(.click, "book")?.code, .hiddenApp)
    XCTAssertTrue(mac.posted.isEmpty)
    // And for the pointer event of a click in a page.
    mac.performResults = [:]
    mac.nodes["more"]!.frame = CGRect(x: 500, y: 390, width: 120, height: 24)
    mac.windows[9]!.frame = CGRect(x: 550, y: 392, width: 20, height: 6)
    forget()
    XCTAssertEqual(refused(.click, "more") { $0.method = .event }?.code, .hiddenApp)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAClickThatRanOutLooksAtWhatIsOverThePlaceARealPointerWouldGoTo() {
    // A picker taller than what the page's view shows: its middle lies below the window, and the 10 points of it
    // that show are where a click with the real pointer would go. In front, a press and the key were delivered and
    // it still reads closed. Nothing answers for that place: the click with the real pointer is the way not tried.
    inFront(focus: "pier")
    mac.nodes["pier"]!.frame = CGRect(x: 500, y: 390, width: 150, height: 300)
    let open = refused(.click, "pier")
    XCTAssertEqual(open?.code, .needsForeground)
    XCTAssertEqual(open?.extra["reason"] as? String, "still_closed")
    // Another control answers there: no pointer click reaches the picker in front either, and the click says so.
    forget()
    mac.candidates = [("send", mac.nodes["send"]!, false, false, 7)]
    let e = refused(.click, "pier")
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key no_change"])
  }
}
