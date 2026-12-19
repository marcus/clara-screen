import CoreGraphics
import XCTest
@testable import ScreenCore

/// The way of a click that writes keyboard focus and then sends the control's key looks at the app's keyboard focus
/// before the write and after it. These tests are about a look the app does not answer. Such a look has not found
/// the keyboard on the control and has not found it elsewhere. Before the write nothing is written on it and the
/// way is passed over. After the write the click ends there, since the write may have been the click.
final class FocusKeyLookTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let still = [UInt8](repeating: 10, count: 64)

  /// A booking page in a browser window behind the user's app: a picker for the pier that lists AXExpanded and
  /// reads closed, a button beside it, and a second button that offers no press of its own.
  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.browser", app: "Browser", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", actions: ["AXPress"], frame: CGRect(x: 100, y: 150, width: 600, height: 350))
    mac.nodes["pier"] = NodeInfo(role: "AXComboBox", label: "Pier", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["find"] = NodeInfo(role: "AXButton", label: "Find sailings", actions: ["AXPress"], frame: CGRect(x: 150, y: 250, width: 120, height: 24))
    mac.nodes["cabins"] = NodeInfo(role: "AXButton", label: "Cabins", frame: CGRect(x: 400, y: 250, width: 70, height: 24))
    mac.parents = ["pier": "page", "find": "page", "cabins": "page"]
    mac.webArea = ["pier", "find", "cabins"]
    for e in ["pier", "find", "cabins"] {
      mac.states[e] = AXState(expanded: false)
      mac.listed[e] = ["ChromeAXNodeId"]
    }
    mac.listed["pier"] = ["AXExpanded", "ChromeAXNodeId"]
    mac.listed["cabins"] = ["AXExpanded", "ChromeAXNodeId"]
    mac.picture = (still, still)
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
  private func click(_ e: String = "pier", _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON { try sentChecked(runner, mac, request(e, edit)) }
  private func refused(_ e: String = "pier", _ edit: (inout ActRequest) -> Void = { _ in }) -> ScreenError? {
    do { _ = try click(e, edit); return nil } catch { return error as? ScreenError }
  }
  private var presses: [String] { mac.log.filter { $0.hasSuffix(" AXPress") } }
  private var mouseDowns: Int { mac.posted.filter { if case .mouse(.down, _, _, _, _, _) = $0 { return true }; return false }.count }
  private var keysDown: [UInt16] { mac.posted.compactMap { if case .key(let k) = $0, k.down { return k.keyCode }; return nil } }
  private func tried(_ j: JSON?) -> [String] { (j?["tried"] as? [JSON] ?? []).map { "\($0["method"] ?? "?") \($0["result"] ?? "?")" } }
  private func delivered(_ j: JSON?) -> [Bool?] { (j?["tried"] as? [JSON] ?? []).map { $0["delivered"] as? Bool } }
  /// The picker opens on a key or on a pointer release, as a page's own widget does.
  private func opens(_ e: String = "pier", onKey: UInt16? = nil, onPointer: Bool = false) {
    mac.onPost = { [unowned self] event in
      if case .key(let k) = event, k.down, k.keyCode == onKey { mac.states[e]!.expanded = true }
      if onPointer, case .mouse(.up, _, _, _, _, _) = event { mac.states[e]!.expanded = true }
    }
  }
  /// The browser is the app in front, with its keyboard on `focus`, or on nothing.
  private func inFront(focus: String? = nil) { mac.front = 200; mac.focused = focus }
  /// The caller's own hold on the foreground, taken as a client takes it. No connection is named for it or for
  /// the window's lease, so one caller holds both. The clicks here that may bring their app forward
  /// (`borrowFocus`) are sent under it, as a click by method foreground is.
  private func holdFront() throws {
    let window = try XCTUnwrap(leases.lease(forWindow: 7))
    try runner.setForegroundLease(Lease(id: "F", agent: window.agent, window: nil, expires: window.expires), prompt: false)
  }
  /// What the click says where the app did not answer after the focus write, after the part about a press.
  private func unanswered(_ name: String) -> String {
    "keyboard focus was written to \(name) for its key, and Browser did not answer where its keyboard focus is after that, so the key was not sent and no other way was tried. What the focus write did is not known: read the window before sending more"
  }

  // MARK: the word that allows the key

  func testBorrowFocusGoesWithAPlainClickOnly() throws {
    func parse(_ extra: JSON, word: Any? = true) throws -> ActRequest {
      var raw: JSON = ["act": "click", "window": 7, "target": ["ref": "e1"]]
      if let word { raw["borrow_focus"] = word }
      for (k, v) in extra { raw[k] = v }
      return try ActRequest.parse(Request(raw))
    }
    // A click with the right button, a double or triple click and a click with a modifier held go by no ladder, so
    // nothing of theirs writes keyboard focus or sends a key. The word would allow nothing there.
    let plain = "borrow_focus goes with a plain click or press: the left button, once, with no modifier. It allows keyboard focus and the key that stands in for that press, and a right click, a double click or a click with a modifier has no such key"
    let others: [JSON] = [["button": "right"], ["count": 2], ["count": 3], ["mods": ["cmd"]], ["mods": ["shift", "opt"]],
                          ["act": "press", "count": 2], ["act": "press", "button": "right"], ["method": "ax", "mods": ["ctrl"]]]
    for other in others {
      XCTAssertThrowsError(try parse(other), "\(other)") {
        XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest, "\(other)")
        XCTAssertEqual(($0 as? ScreenError)?.detail, plain, "\(other)")
      }
      // Without the word such a click is parsed as ever, and a word that asks for nothing refuses none.
      XCTAssertFalse(try parse(other, word: nil).borrowFocus, "\(other)")
      XCTAssertFalse(try parse(other, word: false).borrowFocus, "\(other)")
    }
    // A plain click that says so in full is still one.
    XCTAssertTrue(try parse(["button": "left", "count": 1, "mods": [String]()]).borrowFocus)
    XCTAssertTrue(try parse(["act": "press", "method": "ax", "count": 1]).borrowFocus)
    // What was refused before keeps its own sentence.
    XCTAssertThrowsError(try parse(["method": "event", "count": 2])) {
      XCTAssertEqual(($0 as? ScreenError)?.detail, "borrow_focus goes with a click or press on an element ref, under method auto or ax")
    }
  }

  // MARK: the look before the write

  func testAnAppThatDoesNotAnswerBeforeTheWriteGetsNoFocusWriteAndNoKey() throws {
    // The press left the picker closed, and the browser does not answer where its keyboard focus is. That is not an
    // answer that it is elsewhere: nothing is written on it, and the way is passed over for the pointer event. So a
    // browser that comes forward for a focus write is not brought forward on a look that failed.
    for borrowed in [false, true] {
      setUp()
      if borrowed { mac.stealFocusOnFocus = true; try holdFront() } else { inFront(focus: "find") }
      mac.focusUnread = true
      opens(onKey: 125, onPointer: true)
      let r = try click { $0.borrowFocus = borrowed }
      XCTAssertEqual(presses, ["perform pier AXPress"], "borrowed \(borrowed)")
      XCTAssertFalse(mac.log.contains("focus pier"), "borrowed \(borrowed): no write on a look that failed")
      XCTAssertTrue(keysDown.isEmpty, "borrowed \(borrowed)")
      XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key focus_unknown"], "borrowed \(borrowed)")
      XCTAssertEqual(delivered(r), [true, false], "borrowed \(borrowed)")
      XCTAssertEqual(r["method_used"] as? String, "event", "borrowed \(borrowed)")
      XCTAssertEqual(mouseDowns, 1, "borrowed \(borrowed)")
      XCTAssertEqual(r["took_focus"] as? Bool, false, "borrowed \(borrowed)")
      XCTAssertEqual(mac.front, borrowed ? 100 : 200, "borrowed \(borrowed)")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") }, "borrowed \(borrowed)")
    }
  }

  func testAnAppIsAskedOnceMoreForItsKeyboardFocusAndNoFurther() throws {
    // A read that times out takes seconds, so an app that did not answer is asked a second time and not a third.
    // The press is not offered here, so that look is the first thing the click does.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    inFront(focus: "find")
    mac.focusUnread = true
    mac.onPause = { [unowned self] in mac.focusUnread = false }   // it answers a moment later
    var waitedBeforeTheWrite: [Double]?
    mac.onFocus = { [unowned self] e in waitedBeforeTheWrite = mac.paused; mac.focused = e }
    opens(onKey: 125)
    let r = try click()
    XCTAssertEqual(waitedBeforeTheWrite?.last, 0.05, "asked once more, after a short wait, before anything is written")
    XCTAssertTrue(mac.log.contains("focus pier"), "it named the button, so focus is written to the picker")
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(tried(r), ["ax refused"])

    // One that would answer at a third ask is not waited for. Under method ax nothing is left to send then. Nothing
    // was sent or written, and the same call looks again.
    setUp()
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    inFront(focus: "find")
    mac.focusUnread = true
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.focusUnread = false } }
    mac.onFocus = { [unowned self] e in mac.focused = e }
    opens(onKey: 125)
    let e = refused { $0.method = .ax }
    XCTAssertEqual(mac.paused.filter { $0 == 0.05 }.count, 1, "asked twice, with one wait between")
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(e?.retryable, true, "nothing was sent and nothing was written")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(tried(e?.extra), ["ax refused", "ax_focus_key focus_unknown"])
    XCTAssertEqual(delivered(e?.extra), [false, false])
    XCTAssertEqual(e?.detail, "nothing pressed comboBox \"Pier\" through accessibility (ax refused, ax_focus_key focus_unknown): focus plus its key was left out because Browser did not answer where its keyboard focus is. It may be busy, so send the call again; method auto or event sends a pointer event")
    XCTAssertFalse(mac.log.contains("focus pier"))
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, false)
  }

  func testUnderMethodAxAKeyLeftOutOnAFailedLookIsNamedAsAWayNotTried() {
    // The press was delivered and changed nothing, and the key was left out because the browser did not answer.
    // Accessibility has a way left, so the run-out does not say that it has none.
    inFront(focus: "find")
    mac.focusUnread = true
    opens(onKey: 125)
    let e = refused { $0.method = .ax }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(e?.retryable, false, "a press was delivered: read the window first")
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key focus_unknown"])
    XCTAssertEqual(e?.detail, "a press was delivered to comboBox \"Pier\" and nothing in the window changed: it still reads closed. Read the window before sending more; the way not tried is focus plus its key, which was left out because Browser did not answer where its keyboard focus is")
    XCTAssertFalse(mac.log.contains("focus pier"))
    XCTAssertTrue(mac.posted.isEmpty)
  }

  // MARK: the look after the write

  func testAFocusWriteTheAppDoesNotAnswerForEndsTheClick() {
    // The browser answered before the write: nothing had its keyboard, or the button had. After the write it does
    // not answer. That is not the page moving the focus on, and it does not show that the keyboard stayed where it
    // was: the key is not sent, no pointer event follows, and the click says that what it did is not known.
    for before in [nil, "find"] as [String?] {
      setUp()
      inFront(focus: before)
      mac.onFocus = { [unowned self] _ in mac.focusUnread = true }
      opens(onKey: 125, onPointer: true)
      let what = "keyboard on \(before ?? "nothing") before"
      let e = refused()
      XCTAssertNotNil(e, "\(what): a failed look is not reported as the page's answer")
      XCTAssertEqual(e?.code, .failed, what)
      XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown", what)
      XCTAssertEqual(e?.retryable, false, what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(what): the write may have been the click")
      XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key uncertain"], what)
      XCTAssertEqual(delivered(e?.extra), [true, nil], "\(what): whether the app took it is not known, so it is not said")
      XCTAssertEqual(e?.detail, "a press was delivered to comboBox \"Pier\" and nothing in the window changed. Then " + unanswered("comboBox \"Pier\""), what)
      XCTAssertEqual(presses, ["perform pier AXPress"], what)
      XCTAssertEqual(mac.log.filter { $0 == "focus pier" }.count, 1, what)
      XCTAssertTrue(keysDown.isEmpty, what)
      XCTAssertEqual(mouseDowns, 0, what)
      XCTAssertEqual(e?.extra["took_focus"] as? Bool, false, what)
    }
  }

  func testAFocusWriteTheAppDoesNotAnswerForIsNamedAloneWhereNoPressWent() {
    // The press was refused outright, so the focus write is all that went.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    inFront(focus: "find")
    mac.onFocus = { [unowned self] _ in mac.focusUnread = true }
    opens(onKey: 125, onPointer: true)
    var e = refused()
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(tried(e?.extra), ["ax refused", "ax_focus_key uncertain"])
    XCTAssertEqual(delivered(e?.extra), [false, nil])
    XCTAssertEqual(e?.detail, unanswered("comboBox \"Pier\""))
    XCTAssertTrue(mac.posted.isEmpty)

    // A control with no press of its own: the key is its first way, and the list of ways is still given.
    setUp()
    inFront(focus: "find")
    mac.onFocus = { [unowned self] _ in mac.focusUnread = true }
    opens("cabins", onKey: 49, onPointer: true)
    e = refused("cabins")
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(tried(e?.extra), ["ax_focus_key uncertain"])
    XCTAssertEqual(e?.detail, unanswered("button \"Cabins\""))
    XCTAssertTrue(presses.isEmpty)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAnAppAskedOnceMoreAfterTheWriteGetsItsKey() throws {
    // After the write the browser does not answer at once and names the picker a moment later: the key goes.
    inFront(focus: "find")
    var pauses = 0
    mac.onFocus = { [unowned self] e in
      self.mac.focused = e
      self.mac.focusUnread = true
      // The first pause after the write lets the write settle. The second is the wait before the second ask.
      self.mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { self.mac.focusUnread = false } }
    }
    opens(onKey: 125)
    let r = try click()
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(mouseDowns, 0)
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(tried(r), ["ax no_change"])
  }

  func testAFrontTheWriteTookGoesBackWhereTheAppDidNotAnswerAfterIt() throws {
    // Allowed by the caller, who holds the foreground, the write brought this browser forward, as a page on WebKit
    // does. The click ends on the look that failed, and the front goes back to the app that had it.
    try holdFront()
    mac.stealFocusOnFocus = true
    mac.onFocus = { [unowned self] _ in mac.focusUnread = true }
    opens(onKey: 125, onPointer: true)
    let e = refused { $0.borrowFocus = true }
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key uncertain"])
    XCTAssertTrue(mac.posted.isEmpty, "no key and no pointer event")
    let write = mac.log.firstIndex(of: "focus pier"), back = mac.log.firstIndex(of: "activate 100")
    XCTAssertNotNil(write)
    XCTAssertNotNil(back, "the front goes back to the app that had it")
    if let write, let back { XCTAssertLessThan(write, back) }
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(e?.extra["focus_restored"] as? Bool, true)
  }

  // MARK: what an answer still is

  func testAnAppThatAnswersThatNothingHasItsKeyboardHasAnswered() throws {
    // Nothing had the keyboard before the write and nothing has it after: the app said so both times, so the
    // keyboard stayed where it was. The key is left out as before, and the pointer event follows.
    inFront()
    opens(onKey: 125, onPointer: true)
    let r = try click()
    XCTAssertTrue(mac.log.contains("focus pier"), "nothing is an answer, so focus is written")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key focus_elsewhere"])
    XCTAssertEqual(delivered(r), [true, false])
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(mouseDowns, 1)
  }

  func testAControlTheWriteOpenedIsOpenWhateverTheLookSays() throws {
    // Focus alone opened the picker. What the control says is read first, and the look is only for the key.
    inFront(focus: "find")
    mac.onFocus = { [unowned self] e in mac.states[e]!.expanded = true; mac.focusUnread = true }
    let r = try click()
    XCTAssertTrue(mac.posted.isEmpty, "it is open: a key now would move the choice")
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(tried(r), ["ax no_change"])
  }
}
