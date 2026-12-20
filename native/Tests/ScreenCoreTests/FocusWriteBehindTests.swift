import CoreGraphics
import XCTest
@testable import ScreenCore

/// The key code of Return.
private let returnKey: UInt16 = 36

/// The keyboard focus that an act writes: before a value or a text that is to be submitted, before the Return of a
/// `confirm`, for a `focus` by ref, for a click by point that accessibility answers by focusing a field, and for
/// keys or text aimed at a ref. A browser on WebKit comes to the front when that focus is written to an element of
/// its page, so from the background it is not written into a page that is not in front, on any of these paths, and
/// not on a read that failed either. All strings are synthetic.
final class FocusWriteBehindTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  /// What every refusal here says of the focus that was held back.
  private let held = " does not have the keyboard, and a keyboard focus written to an element of this page from the background brings Target to the front, "
  private let field = "textField \"Cabin note\""

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Search", value: "", frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 160, width: 200, height: 24))
    mac.nodes["row"] = NodeInfo(role: "AXRow", label: "Berth 12", frame: CGRect(x: 150, y: 300, width: 200, height: 24))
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
  private var keysPosted: String {
    mac.posted.compactMap { e -> String? in if case .key(let k) = e, k.down { return k.unicode }; return nil }.joined()
  }
  private var returns: Int {
    mac.posted.filter { if case .key(let k) = $0, k.down, k.keyCode == returnKey { return true }; return false }.count
  }
  private var clicks: Int {
    mac.posted.filter { if case .mouse(.down, _, _, _, _, _) = $0 { return true }; return false }.count
  }
  private var focusWrites: Int { mac.log.filter { $0.hasPrefix("focus ") }.count }
  private let point = Target.point(CGPoint(x: 150, y: 110))

  /// A page in a window of a browser on WebKit that is not in front: its elements are in web content and list no
  /// ChromeAXNodeId, `focus` is what the app names as its keyboard focus, and a focus written to an element moves
  /// the keyboard there and brings the browser forward. Keys land in whatever the app names.
  private func webKitPage(focus: String? = "other") {
    setUp()
    mac.webArea = ["field", "other", "pw", "row"]
    mac.values["field"] = ""
    mac.focused = focus
    mac.stealFocusOnFocus = true
    mac.onFocus = { [unowned self] e in
      self.mac.focused = e
      self.mac.states[e] = AXState(focused: true)
    }
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, k.keyCode != returnKey, let s = k.unicode, let at = self.mac.focused { self.mac.values[at, default: ""] += s }
    }
    // What a click by point finds under it: the field, which takes the keyboard focus and has nothing to press.
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
  }

  /// Nothing reached the page, and the browser stayed where it was.
  private func assertNothingWent(_ what: String, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(focusWrites, 0, "\(what): no focus was written", file: file, line: line)
    XCTAssertTrue(mac.posted.isEmpty, "\(what): no key and no click", file: file, line: line)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") || $0.hasPrefix("insert ") || $0.hasSuffix(" AXPress") || $0.hasSuffix(" AXConfirm") },
                   "\(what): nothing was written or pressed", file: file, line: line)
    XCTAssertEqual(mac.front, 100, "\(what): the browser stayed where it was", file: file, line: line)
    XCTAssertFalse(mac.log.contains("activate 100"), "\(what): so nothing had to be handed back", file: file, line: line)
  }
  /// The refusal of the gate: the same call works with the window in front, and nothing was sent.
  private func assertTakesFront(_ e: ScreenError?, _ detail: String, _ what: String, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(e?.code, .needsForeground, what, file: file, line: line)
    XCTAssertEqual(e?.extra["reason"] as? String, "takes_front", what, file: file, line: line)
    XCTAssertEqual(e?.retryable, true, "\(what): nothing went, so the same call is safe in front", file: file, line: line)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what, file: file, line: line)
    XCTAssertEqual(e?.detail, detail, what, file: file, line: line)
  }

  /// The refusal for a read that failed: nothing was sent, and the same call reads again.
  private func assertUnread(_ e: ScreenError?, _ reason: String, _ detail: String, _ what: String, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(e?.code, .failed, what, file: file, line: line)
    XCTAssertEqual(e?.extra["reason"] as? String, reason, what, file: file, line: line)
    XCTAssertEqual(e?.retryable, true, "\(what): nothing went, and the same call reads again", file: file, line: line)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what, file: file, line: line)
    XCTAssertEqual(e?.detail, detail, what, file: file, line: line)
  }
  private var keyDowns: Int {
    mac.posted.filter { if case .key(let k) = $0, k.down { return true }; return false }.count
  }

  /// The page itself and a group in it, around the fields: the password field is inside the group, and everything
  /// is inside the page.
  private func nested() {
    mac.nodes["web"] = NodeInfo(role: "AXWebArea", label: "Bookings", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["group"] = NodeInfo(role: "AXGroup", label: "Sign in", frame: CGRect(x: 140, y: 150, width: 300, height: 80))
    mac.parents = ["field": "web", "other": "web", "row": "web", "group": "web", "pw": "group"]
    mac.webArea.formUnion(["web", "group"])
    mac.focusedSecure = { [unowned self] in self.mac.focused.flatMap { self.mac.nodes[$0] }?.secure == true }
  }

  // MARK: 1. before the write of a value or a text that is to be submitted

  /// What `set_field` with submit sends on its first route: a value by accessibility, with `confirm`. The field
  /// is given the keyboard before the write so that it submits from an editing session, and in a page of a WebKit
  /// browser that is not in front that focus is not written. So nothing is: no value either, since a value written
  /// to a field without the keyboard is not what gets submitted.
  func testAValueThatIsToBeSubmittedIsNotWrittenIntoAWebKitPageThatIsNotInFront() {
    let submitted = "which is submitted only from a field that has the keyboard: nothing was sent; retry with method foreground"
    for method in [InputMethod.ax, .auto] {
      for actions in [[String](), ["AXConfirm"]] {
        webKitPage()
        mac.nodes["field"]!.actions = actions
        let e = error { try self.act(.setValue, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = method } }
        let what = "\(method), \(actions)"
        assertTakesFront(e, field + held + "so it was not written and neither was the value, " + submitted, what)
        assertNothingWent(what)
        XCTAssertEqual(mac.values["field"], "", what)
        // The words a host reads for a value that is written and only lacks its Return are not said of this one.
        XCTAssertFalse(e?.detail.contains("nothing was submitted") ?? true, what)
      }
    }
    // Text inserted through accessibility with a submit takes the same focus first.
    webKitPage()
    let inserted = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = .ax } }
    assertTakesFront(inserted, field + held + "so it was not written and neither was the text, " + submitted, "a text by accessibility")
    assertNothingWent("a text by accessibility")
    // A password field is only ever called that, and no click is named for it: it gets no pointer event.
    webKitPage()
    let secret = error { try self.act(.setValue, self.ref("pw")) { $0.text = "tide-0412"; $0.confirm = true } }
    assertTakesFront(secret, "a password field" + held + "so it was not written and neither was the value, " + submitted, "a password field")
    assertNothingWent("a password field")
    XCTAssertFalse(secret?.detail.contains("Passphrase") ?? true)
    XCTAssertFalse(secret?.detail.contains("tide-0412") ?? true)
  }

  /// A field the app already names as its keyboard focus is in its editing session: the value is written and
  /// submitted where the window is, with no focus written before the value or before the Return.
  func testAFieldTheAppAlreadyNamesIsWrittenAndSubmittedWithNoFocusWrite() throws {
    // No confirm action: the Return goes to the field the app names.
    webKitPage(focus: "field")
    let byReturn = try act(.setValue, ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = .ax }
    XCTAssertEqual(byReturn["confirmed"] as? String, "return")
    XCTAssertEqual(mac.values["field"], "Deck 4")
    XCTAssertEqual(returns, 1, "the Return went")
    XCTAssertEqual(focusWrites, 0, "nothing was written for the keyboard, before the value or before the Return")
    XCTAssertEqual(mac.front, 100)
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertNotEqual(byReturn["took_focus"] as? Bool, true)
    // With a confirm action the field is submitted by it.
    webKitPage(focus: "field")
    mac.nodes["field"]!.actions = ["AXConfirm"]
    let byAction = try act(.setValue, ref("field")) { $0.text = "Deck 4"; $0.confirm = true }
    XCTAssertEqual(byAction["confirmed"] as? String, "ax_confirm")
    XCTAssertEqual(mac.values["field"], "Deck 4")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
    XCTAssertNotEqual(byAction["took_focus"] as? Bool, true)
  }

  /// No focus is written for such a field, and it is looked at all the same before its value goes: a field that
  /// cannot be read gets no text, however it came by the keyboard. One that does not answer is not known to be no
  /// password field. One that turned into a password field after the act read it is one, and the refusal says that
  /// much of it and no more: no focus was written, so it did not turn as it took one. Here the field turns, or stops
  /// answering, while the cursor is on its way to it. Nothing is written, nothing is submitted and nothing was sent.
  func testAFieldTheAppAlreadyNamesIsLookedAtBeforeItsValueIsWritten() {
    let cases: [(what: String, unread: Bool, reason: String, detail: String)] = [
      ("it does not answer", true, "focus_unknown",
       "the field could not be read after it took the keyboard, so nothing was written to it and nothing was submitted: whether it is a password field now is not known. Read the window again before sending this again"),
      ("it is a password field by then", false, "secure_field",
       "the field became a password field after it was read for this, so nothing was written to it and nothing was submitted. Read the window again, and send this again only if it is meant for a password field"),
    ]
    for c in cases {
      for actions in [[String](), ["AXConfirm"]] {
        webKitPage(focus: "field")
        mac.nodes["field"]!.actions = actions
        mac.elapse = { [unowned self] _ in
          if c.unread { self.mac.unreadableStates = ["field"] } else { self.mac.nodes["field"]!.subrole = "AXSecureTextField" }
        }
        let what = "\(c.what), \(actions)"
        let e = error { try self.act(.setValue, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = .ax } }
        XCTAssertEqual(e?.code, .failed, what)
        XCTAssertEqual(e?.retryable, false, what)
        XCTAssertEqual(e?.extra["reason"] as? String, c.reason, what)
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what)
        XCTAssertEqual(e?.detail, c.detail, what)
        assertNothingWent(what)
        XCTAssertEqual(mac.values["field"], "", what)
        XCTAssertFalse(e?.detail.contains("Cabin note") ?? true, "\(what): it is called the field and nothing else")
      }
    }
  }

  /// A search field inside web content has no native AppKit field editor, even inside an AXToolbar of
  /// the page. Whether in the background, in front, or on Chromium, no keyboard focus is written before
  /// the value: it takes the value the way any web field does (press for page focus, then write).
  func testASearchFieldInAToolbarOfAPageGetsItsValueWithNoFocusWrite() throws {
    func toolbar() {
      webKitPage()
      mac.nodes["find"] = NodeInfo(role: "AXTextField", subrole: "AXSearchField", label: "Find a sailing", value: "", actions: ["AXPress"],
                                   frame: CGRect(x: 150, y: 240, width: 200, height: 24))
      mac.nodes["bar"] = NodeInfo(role: "AXToolbar", label: "Sailings")
      mac.parents = ["find": "bar"]
      mac.webArea.formUnion(["find", "bar"])
      mac.values["find"] = ""
      // A press moves the page's focus to what was pressed, as a page does.
      mac.onPress = { [unowned self] e in self.mac.focused = e; self.mac.states[e] = AXState(focused: true) }
    }
    toolbar()
    let r = try act(.setValue, ref("find")) { $0.text = "north"; $0.method = .ax }
    XCTAssertEqual(mac.values["find"], "north")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["focus_press"] as? Bool, true, "the page's focus came by the press")
    XCTAssertEqual(focusWrites, 0, "no keyboard focus was written")
    XCTAssertEqual(mac.front, 100)
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertNotEqual(r["took_focus"] as? Bool, true)
    // In front and on Chromium, a page search field still uses the web field path with no focus write.
    toolbar()
    mac.front = 200
    let inFront = try act(.setValue, ref("find")) { $0.text = "north"; $0.method = .ax }
    XCTAssertEqual(focusWrites, 0, "in front: web search field skips native focus write")
    XCTAssertEqual(inFront["focus_press"] as? Bool, true, "in front")
    XCTAssertEqual(mac.values["find"], "north", "in front")
    toolbar()
    mac.stealFocusOnFocus = false
    mac.listed["find"] = ["ChromeAXNodeId"]
    let chromium = try act(.setValue, ref("find")) { $0.text = "north"; $0.method = .ax }
    XCTAssertEqual(focusWrites, 0, "a Chromium page: web search field skips native focus write")
    XCTAssertEqual(chromium["focus_press"] as? Bool, true, "a Chromium page")
    XCTAssertEqual(mac.values["find"], "north", "a Chromium page")
    // A read that failed writes nothing, and the same call reads again.
    toolbar()
    mac.walkUnread = ["find"]
    let unread = error { try self.act(.setValue, self.ref("find")) { $0.text = "north"; $0.method = .ax } }
    assertUnread(unread, "front_unknown", "whether a keyboard focus written to textField \"Find a sailing\" from the background would bring Target to the front is not known "
                 + "(Target did not answer when the element was read), so it was not written and nothing was sent; Target may be busy, so send the call again, or retry with method foreground",
                 "a walk that failed")
    assertNothingWent("a walk that failed")
    XCTAssertEqual(mac.values["find"], "")
  }

  // MARK: 2. before the Return of a confirm

  /// Text typed into a field the app already names goes with nothing written for the keyboard. Its Return goes
  /// the same way: the field still has the keyboard, so no focus is written for the Return either.
  func testTheReturnOfATypeGoesWithNoFocusWriteWhereTheAppNamesTheField() throws {
    webKitPage(focus: "field")
    let r = try act(.type, ref("field")) { $0.text = "Deck 4"; $0.confirm = true }
    XCTAssertEqual(r["confirmed"] as? String, "return")
    XCTAssertEqual(mac.values["field"], "Deck 4")
    XCTAssertEqual(keysPosted.filter { $0 != "\r" }, "Deck 4")
    XCTAssertEqual(returns, 1)
    XCTAssertEqual(focusWrites, 0, "no focus was written, for the text or for the Return")
    XCTAssertEqual(mac.front, 100)
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertNotEqual(r["took_focus"] as? Bool, true)
  }

  /// The keyboard can leave the field between the write and the Return: a page moves its focus as it takes a
  /// value. The Return is not sent then, and no focus is written to bring the keyboard back. By then the value is
  /// written, and the refusal says so: it never says that nothing was sent.
  func testAReturnThatIsHeldBackAfterAValueSaysThatTheValueIsWritten() {
    webKitPage(focus: "field")
    // The page takes the value into the field and moves its focus on.
    mac.writesLandIn = { [unowned self] e in self.mac.focused = "other"; return e }
    let e = error { try self.act(.setValue, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = .ax } }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(e?.retryable, true, "the same value written again leaves the same value")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "the value went")
    XCTAssertEqual(e?.detail, "nothing was submitted: the value is written, and the Return that submits it was not sent. " + field
                   + " does not have the keyboard, and a keyboard focus written to an element of this page from the background brings Target to the front, so it was not written; "
                   + "retry with method foreground")
    XCTAssertFalse(e?.detail.contains("nothing was sent") ?? true)
    XCTAssertEqual(mac.values["field"], "Deck 4", "the value is where the refusal says it is")
    XCTAssertEqual(returns, 0, "no Return went")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
    XCTAssertFalse(mac.log.contains("activate 100"))
    // A press that went for the page's focus before the write is still named, as on a refused write.
    webKitPage(focus: "field")
    mac.nodes["field"]!.actions = ["AXPress"]
    mac.writesLandIn = { [unowned self] e in self.mac.focused = "other"; return e }
    let pressed = error { try self.act(.setValue, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = .ax } }
    XCTAssertEqual(pressed?.extra["reason"] as? String, "takes_front", pressed?.detail ?? "nothing was refused")
    XCTAssertEqual(pressed?.extra["focus_press"] as? Bool, true)
    XCTAssertEqual(pressed?.retryable, true)
    XCTAssertEqual(returns, 0)
    XCTAssertEqual(focusWrites, 0)
  }

  /// The same after text that was typed: the same call would type it a second time, so the refusal is not one to
  /// send again, its reason is the one for a keyboard that moved midway, and it names the Return alone.
  func testAReturnThatIsHeldBackAfterTypedTextIsNotRetryableAndSaysThatTheTextWent() {
    webKitPage(focus: "field")
    // The page moves its focus on once the last character is in.
    let landing = mac.onPost
    var characters = 0
    mac.onPost = { [unowned self] e in
      landing?(e)
      guard case .key(let k) = e else { return }
      if k.down, k.unicode != nil { characters += 1 } else if !k.down, characters == 6 { self.mac.focused = "other" }
    }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 6)
    XCTAssertEqual(e?.detail, "the text was sent, and the Return that submits it was not: " + field
                   + " does not have the keyboard any more, and a keyboard focus written to an element of this page from the background brings Target to the front, so it was not written. "
                   + "Read the window before sending anything again. The same call would send the text a second time: a Return alone goes by keys at this ref with method foreground")
    XCTAssertFalse(e?.detail.contains("nothing was sent") ?? true)
    XCTAssertEqual(mac.values["field"], "Deck 4")
    XCTAssertEqual(returns, 0, "no Return went")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
  }

  /// The refusal by what went before the Return (pure).
  func testWhatAHeldReturnSaysGoesByWhatWentBeforeIt() {
    let w = mac.windows[7]!, info = mac.nodes["field"]!
    let front = "a keyboard focus written to an element of this page from the background brings Target to the front, so it was not written"
    let known = FocusHeld.takesFront(inside: false)
    // A value that went by keys: the keys are not sent again on the strength of a flag.
    let keyed = Runner<FakeMac>.returnHeld(known, w, info, value: true, sent: true, byKeys: true)
    XCTAssertEqual(keyed.code, .failed)
    XCTAssertEqual(keyed.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(keyed.retryable, false)
    XCTAssertEqual(keyed.detail, "the value was sent by keys, and the Return that submits it was not: " + field + " does not have the keyboard any more, and " + front
                   + ". Read the window before sending anything again. Once the field is seen to hold the value, the same call with method foreground sends no key for it and submits it")
    // A Return with no text before it: nothing went at all.
    let bare = Runner<FakeMac>.returnHeld(known, w, info, value: false, sent: false, byKeys: false)
    XCTAssertEqual(bare.code, .needsForeground)
    XCTAssertEqual(bare.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(bare.retryable, true)
    XCTAssertEqual(bare.detail, "nothing was submitted: no text was sent, and neither was the Return that submits what the field holds. " + field
                   + " does not have the keyboard, and " + front + "; retry with method foreground")
    // Text that went without a key (an insert through accessibility) would go a second time as well.
    let inserted = Runner<FakeMac>.returnHeld(known, w, info, value: false, sent: true, byKeys: false)
    XCTAssertEqual(inserted.code, .failed)
    XCTAssertEqual(inserted.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(inserted.retryable, false)
    XCTAssertTrue(inserted.detail.hasPrefix("the text was sent, and the Return that submits it was not: "), inserted.detail)
    // A password field is only ever called that, and no click is named for it.
    let secret = Runner<FakeMac>.returnHeld(known, w, mac.nodes["pw"]!, value: true, sent: true, byKeys: false)
    XCTAssertEqual(secret.detail, "nothing was submitted: the value is written, and the Return that submits it was not sent. a password field does not have the keyboard, and "
                   + front + "; retry with method foreground")
    // A read that failed is not a field known to be without the keyboard. The refusal says which read, a value
    // that is written is still one to send again, and the way named first is the same call.
    let unread = "whether a keyboard focus written to " + field + " from the background would bring Target to the front is not known (Target did not answer when the element was read), so it was not written"
    let unanswered = "Target did not answer which element has its keyboard focus, so " + field + " is not known to have it, and " + front
    let again = "; Target may be busy, so send the call again, or retry with method foreground"
    let written = "nothing was submitted: the value is written, and the Return that submits it was not sent. "
    let frontUnread = Runner<FakeMac>.returnHeld(.frontUnread, w, info, value: true, sent: true, byKeys: false)
    XCTAssertEqual(frontUnread.code, .failed)
    XCTAssertEqual(frontUnread.extra["reason"] as? String, "front_unknown")
    XCTAssertEqual(frontUnread.retryable, true)
    XCTAssertEqual(frontUnread.detail, written + unread + again)
    let focusUnread = Runner<FakeMac>.returnHeld(.focusUnread, w, info, value: true, sent: true, byKeys: false)
    XCTAssertEqual(focusUnread.code, .failed)
    XCTAssertEqual(focusUnread.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(focusUnread.retryable, true)
    XCTAssertEqual(focusUnread.detail, written + unanswered + again)
    // After text that went it is not one to send again, whichever read failed.
    let typedUnread = Runner<FakeMac>.returnHeld(.frontUnread, w, info, value: false, sent: true, byKeys: true)
    XCTAssertEqual(typedUnread.code, .failed)
    XCTAssertEqual(typedUnread.extra["reason"] as? String, "front_unknown")
    XCTAssertEqual(typedUnread.retryable, false)
    XCTAssertEqual(typedUnread.detail, "the text was sent, and the Return that submits it was not: " + unread
                   + ". Read the window before sending anything again. The same call would send the text a second time: a Return alone goes by keys at this ref with method foreground")
    let typedUnanswered = Runner<FakeMac>.returnHeld(.focusUnread, w, info, value: false, sent: true, byKeys: true)
    XCTAssertEqual(typedUnanswered.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(typedUnanswered.retryable, false)
    for refusal in [keyed, bare, inserted, secret, frontUnread, focusUnread, typedUnread, typedUnanswered] {
      XCTAssertFalse(refusal.detail.contains("nothing was sent"), refusal.detail)
    }
  }

  // MARK: 3. a focus by ref

  func testAFocusByRefIsNotWrittenIntoAWebKitPageThatIsNotInFront() throws {
    webKitPage()
    let e = error { try self.act(.focus, self.ref("field")) }
    assertTakesFront(e, field + held + "so it was not written and nothing was sent; retry with method foreground", "a text field")
    assertNothingWent("a text field")
    // No click is named for what a click would press, or for a password field.
    webKitPage()
    let row = error { try self.act(.focus, self.ref("row")) }
    assertTakesFront(row, "row \"Berth 12\"" + held + "so it was not written and nothing was sent; retry with method foreground", "a row")
    assertNothingWent("a row")
    webKitPage()
    let secret = error { try self.act(.focus, self.ref("pw")) }
    assertTakesFront(secret, "a password field" + held + "so it was not written and nothing was sent; retry with method foreground", "a password field")
    assertNothingWent("a password field")
    // An element the app already names has the keyboard: there is nothing to do, and the reply says so.
    webKitPage(focus: "field")
    let named = try act(.focus, ref("field"))
    XCTAssertEqual(named["already"] as? Bool, true)
    XCTAssertEqual(named["effect"] as? String, "no_effect")
    XCTAssertEqual(named["input_sent"] as? Bool, false)
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
    XCTAssertNotEqual(named["took_focus"] as? Bool, true)
  }

  // MARK: 4. a click by point that accessibility answers by focusing a field

  func testAClickByPointWritesNoFocusIntoAWebKitPageThatIsNotInFront() throws {
    // Under method auto, falling back to a background single left-click event inside an inactive WebKit page
    // fails fast with needs_foreground (reason: first_mouse) because WKWebView refuses first mouse.
    webKitPage()
    let autoErr = error { try self.act(.click, self.point) }
    XCTAssertEqual(autoErr?.code, .needsForeground)
    XCTAssertEqual(autoErr?.extra["reason"] as? String, "first_mouse")
    XCTAssertEqual(autoErr?.retryable, true)
    assertNothingWent("method auto")
    // Explicit method event still posts the pointer event (plumbing unchanged).
    webKitPage()
    let ev = try act(.click, point) { $0.method = .event }
    XCTAssertEqual(ev["method_used"] as? String, "event")
    XCTAssertEqual(clicks, 1, "explicit event still posts")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
    // Method ax sends no event: nothing is clicked, and the refusal names method foreground.
    webKitPage()
    let e = error { try self.act(.click, self.point) { $0.method = .ax } }
    assertTakesFront(e, field + held + "so the focus that a click by accessibility writes to it was not written and nothing was clicked; "
                     + "retry with method foreground", "method ax")
    assertNothingWent("method ax")
    // A field the app already names has the keyboard: nothing is written and nothing is clicked, under either method.
    for method in [InputMethod.auto, .ax] {
      webKitPage(focus: "field")
      let named = try act(.click, point) { $0.method = method }
      XCTAssertEqual(named["picked"] as? String, field, "\(method)")
      XCTAssertEqual(named["method_used"] as? String, "ax", "\(method)")
      XCTAssertEqual(named["input_sent"] as? Bool, false, "\(method)")
      XCTAssertEqual(focusWrites, 0, "\(method)")
      XCTAssertTrue(mac.posted.isEmpty, "\(method)")
      XCTAssertEqual(mac.front, 100, "\(method)")
    }
  }

  /// Non-AXPress web targets (such as delegated React divs or staticText) fail fast with first_mouse on a
  /// background single non-Command left-click under method auto, while AXPress, right-click, Command-click,
  /// double-click, native chrome, Chromium, frontmost WebKit, and explicit method event remain unchanged.
  func testWebKitFirstMouseRefusalAndExemptions() throws {
    let card = NodeInfo(role: "AXStaticText", label: "Deck 4", frame: CGRect(x: 150, y: 200, width: 80, height: 20))
    let button = NodeInfo(role: "AXButton", label: "Book", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 100, height: 24))
    func setupCard(inWeb: Bool = true, chromium: Bool = false, front: Int32 = 100) {
      webKitPage()
      mac.front = front
      mac.nodes["card"] = card
      mac.webArea = inWeb ? ["card"] : []
      mac.listed["card"] = chromium ? ["ChromeAXNodeId"] : []
      mac.candidates = [("card", card, false, false, 7)]
    }

    // Plain single left-click in background WebKit -> needs_foreground, reason: first_mouse, retryable: true.
    setupCard()
    let plain = error { try self.act(.click, self.point) }
    XCTAssertEqual(plain?.code, .needsForeground)
    XCTAssertEqual(plain?.extra["reason"] as? String, "first_mouse")
    XCTAssertEqual(plain?.retryable, true)
    assertNothingWent("plain WebKit background point click")

    // Shift+click (non-Command single left-click) -> also refused as first_mouse.
    setupCard()
    let shifted = error { try self.act(.click, self.point) { $0.mods = [.shift] } }
    XCTAssertEqual(shifted?.code, .needsForeground)
    XCTAssertEqual(shifted?.extra["reason"] as? String, "first_mouse")
    XCTAssertEqual(shifted?.retryable, true)
    assertNothingWent("Shift+click WebKit background")

    // AXPress target in background WebKit -> still succeeds via AX.
    setupCard()
    mac.nodes["btn"] = button
    mac.webArea = ["btn"]
    mac.candidates = [("btn", button, false, false, 7)]
    let pressed = try act(.click, point)
    XCTAssertEqual(pressed["method_used"] as? String, "ax")
    XCTAssertEqual(clicks, 0)

    // Right-click in background WebKit -> still posts event.
    setupCard()
    let right = try act(.click, point) { $0.button = .right }
    XCTAssertEqual(right["method_used"] as? String, "event")
    XCTAssertEqual(clicks, 1)

    // Command-click in background WebKit -> still posts event.
    setupCard()
    let cmd = try act(.click, point) { $0.mods = [.cmd] }
    XCTAssertEqual(cmd["method_used"] as? String, "event")
    XCTAssertEqual(clicks, 1)

    // Double-click in background WebKit -> still posts event.
    setupCard()
    let dbl = try act(.click, point) { $0.count = 2 }
    XCTAssertEqual(dbl["method_used"] as? String, "event")
    XCTAssertEqual(clicks, 2)

    // Native chrome (outside AXWebArea) -> still posts event.
    setupCard(inWeb: false)
    let chrome = try act(.click, point)
    XCTAssertEqual(chrome["method_used"] as? String, "event")
    XCTAssertEqual(clicks, 1)

    // Chromium page (lists ChromeAXNodeId) -> still posts event.
    setupCard(chromium: true)
    let chromium = try act(.click, point)
    XCTAssertEqual(chromium["method_used"] as? String, "event")
    XCTAssertEqual(clicks, 1)

    // Frontmost key WebKit window -> still posts event.
    setupCard(front: 200)
    let front = try act(.click, point)
    XCTAssertEqual(front["method_used"] as? String, "event")
    XCTAssertEqual(clicks, 1)

    // Explicit method event -> still posts event.
    setupCard()
    let explicit = try act(.click, point) { $0.method = .event }
    XCTAssertEqual(explicit["method_used"] as? String, "event")
    XCTAssertEqual(clicks, 1)

    // Unreadable walk / attribute list on a non-pressable target -> does NOT falsely refuse as first_mouse.
    for fail in [{ self.mac.walkUnread = ["card"] }, { self.mac.listUnread = ["card"] }] {
      setupCard()
      fail()
      let fallback = try act(.click, point)
      XCTAssertEqual(fallback["method_used"] as? String, "event")
      XCTAssertEqual(clicks, 1)
    }
  }

  // MARK: 5. what keeps the write

  /// What takes a focus write where it is keeps it at all four places: a Chromium page, whose elements list
  /// ChromeAXNodeId, an app's own field, a window that is in front already, and a call that asked for the window
  /// to come forward.
  func testAChromiumPageAnAppsOwnFieldAWindowInFrontAndTheForegroundKeepEveryFocusWrite() throws {
    let kept: [(what: String, arrange: () throws -> InputMethod)] = [
      ("a Chromium page", { [unowned self] in self.mac.stealFocusOnFocus = false; self.mac.listed["field"] = ["ChromeAXNodeId"]; return .auto }),
      ("an app's own field", { [unowned self] in self.mac.stealFocusOnFocus = false; self.mac.webArea = []; return .auto }),
      ("a window in front", { [unowned self] in self.mac.front = 200; return .auto }),
      ("method foreground", { [unowned self] in try self.foregroundLease(); return .foreground }),
    ]
    for k in kept {
      // Before the write of a value that is to be submitted, by its confirm action.
      webKitPage()
      mac.nodes["field"]!.actions = ["AXConfirm"]
      var method = try k.arrange()
      let written = try act(.setValue, ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = method }
      XCTAssertEqual(written["confirmed"] as? String, "ax_confirm", k.what)
      XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1, "\(k.what): the focus is written before the value")
      XCTAssertEqual(mac.values["field"], "Deck 4", k.what)

      // And before its Return, for a field with no confirm action. The page moves its focus on as it takes the
      // value, so the app does not name the field by then, and the focus is written again.
      webKitPage()
      method = try k.arrange()
      mac.writesLandIn = { [unowned self] e in self.mac.focused = "other"; return e }
      let returned = try act(.setValue, ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = method }
      XCTAssertEqual(returned["confirmed"] as? String, "return", k.what)
      XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 2, "\(k.what): before the value and before the Return")
      XCTAssertEqual(returns, 1, k.what)

      // A focus by ref.
      webKitPage()
      method = try k.arrange()
      let focused = try act(.focus, ref("field")) { $0.method = method == .foreground ? .foreground : .auto }
      XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1, "\(k.what): a focus by ref")
      XCTAssertEqual(focused["input_sent"] as? Bool, true, k.what)
      XCTAssertNil(focused["already"], k.what)

      // A click by point. With method foreground a click is the real pointer's, and accessibility is not asked.
      guard method != .foreground else { continue }
      webKitPage()
      _ = try k.arrange()
      let clicked = try act(.click, point)
      XCTAssertEqual(clicked["picked"] as? String, field, k.what)
      XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1, "\(k.what): a click by point")
      XCTAssertEqual(clicks, 0, "\(k.what): the focus is what the click did")
    }
  }

  // MARK: 6. keys and text aimed at an element that holds the keyboard somewhere inside it

  /// Keys aimed at a ref go with nothing written where the app already names that element. A page, a group or a
  /// row that only has the keyboard somewhere inside it is not that element: the keys would go to whatever is in
  /// there, and here that is a password field. So nothing is sent, for text and for a key that makes text, and the
  /// refusal does not say what the element inside is.
  func testTextAimedAtAnElementIsNotSentToWhatHasTheKeyboardInsideIt() {
    let inside = " does not have the keyboard: an element inside it has it, and a keyboard focus written to an element of this page from the background brings Target to the front, "
      + "so it was not written and no key was sent; retry with method foreground, which gives it the keyboard, or send this with no target: it then goes to what has the keyboard"
    let letter = (try? Keys.parseSequence("a")) ?? []
    XCTAssertEqual(letter.count, 1)
    for (target, name) in [("web", "webArea \"Bookings\""), ("group", "group \"Sign in\"")] {
      webKitPage(focus: "pw"); nested()
      let typed = error { try self.act(.type, self.ref(target)) { $0.text = "abc" } }
      assertTakesFront(typed, name + inside, "text at \(target)")
      assertNothingWent("text at \(target)")
      XCTAssertNil(mac.values["pw"], "text at \(target): nothing reached the password field")
      XCTAssertFalse(typed?.detail.contains("Passphrase") ?? true, "text at \(target): the field inside is not named")
      XCTAssertFalse(typed?.detail.contains("password") ?? true, "text at \(target): and what it is, is not said")

      webKitPage(focus: "pw"); nested()
      let key = error { try self.act(.keys, self.ref(target)) { $0.keys = letter } }
      assertTakesFront(key, name + inside, "a text key at \(target)")
      assertNothingWent("a text key at \(target)")
      XCTAssertNil(mac.values["pw"], "a text key at \(target)")
    }
    // The same for a text field inside it: text aimed at the page goes to the page or nowhere.
    webKitPage(focus: "other"); nested()
    let beside = error { try self.act(.type, self.ref("web")) { $0.text = "abc" } }
    assertTakesFront(beside, "webArea \"Bookings\"" + inside, "the keyboard in a text field of the page")
    assertNothingWent("the keyboard in a text field of the page")
    XCTAssertEqual(mac.values["other"] ?? "", "")
    // Sent with no target the same text is stopped by the look such text gets: a password field has the keyboard.
    webKitPage(focus: "pw"); nested()
    let untargeted = error { try self.act(.type, nil) { $0.text = "abc" } }
    XCTAssertEqual(untargeted?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(untargeted?.extra["input_sent"] as? Bool, false)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertNil(mac.values["pw"])
  }

  /// What still goes with nothing written: keys for an element the app names itself, for one whose own option the
  /// app names, and for a text field that has the keyboard on an element inside it, which is where it is edited.
  func testKeysStillGoToAnElementThatHasTheKeyboard() throws {
    let down = try Keys.parseSequence("down")
    // The page itself has the keyboard: text aimed at it goes to it.
    webKitPage(focus: "web"); nested()
    let typed = try act(.type, ref("web")) { $0.text = "abc" }
    XCTAssertEqual(mac.values["web"], "abc")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
    XCTAssertNotEqual(typed["took_focus"] as? Bool, true)
    // A list whose active option the app names has the keyboard itself: the option is its own.
    webKitPage(focus: "option"); nested()
    mac.nodes["list"] = NodeInfo(role: "AXList", label: "Berths", frame: CGRect(x: 150, y: 330, width: 200, height: 60))
    mac.nodes["option"] = NodeInfo(role: "AXStaticText", label: "Berth 12", frame: CGRect(x: 150, y: 330, width: 200, height: 20))
    mac.parents["list"] = "web"; mac.parents["option"] = "list"
    mac.webArea.formUnion(["list", "option"])
    mac.owned["list"] = ["option"]
    _ = try act(.keys, ref("list")) { $0.keys = down }
    XCTAssertEqual(keyDowns, 1, "the key went to the list")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
    // A combo box with the keyboard on the field inside it has the keyboard.
    webKitPage(focus: "inner"); nested()
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Berth", frame: CGRect(x: 150, y: 330, width: 200, height: 24))
    mac.nodes["inner"] = NodeInfo(role: "AXTextField", label: "", value: "", frame: CGRect(x: 152, y: 332, width: 160, height: 20))
    mac.parents["combo"] = "web"; mac.parents["inner"] = "combo"
    mac.webArea.formUnion(["combo", "inner"])
    _ = try act(.keys, ref("combo")) { $0.keys = down }
    XCTAssertEqual(keyDowns, 1, "the key went to the combo box")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
  }

  // MARK: 7. a read that failed

  /// A look at the app's focus that fails is not a look that found the element with the keyboard, and not one
  /// that found it without. Nothing is written or sent on it, the refusal says which look failed, and the same
  /// call looks again.
  func testALookAtTheAppsFocusThatFailsSendsNothingAndIsOneToSendAgain() throws {
    let unanswered = "Target did not answer which element has its keyboard focus, so "
    let comes = " is not known to have it, and a keyboard focus written to an element of this page from the background brings Target to the front, "
    let again = "Target may be busy, so send the call again, or retry with method foreground"
    // Text aimed at the page while a password field in it has the keyboard, and the app does not say so.
    webKitPage(focus: "pw"); nested()
    mac.focusUnread = true
    let typed = error { try self.act(.type, self.ref("web")) { $0.text = "abc" } }
    assertUnread(typed, "focus_unknown", unanswered + "webArea \"Bookings\"" + comes + "so it was not written and no key was sent; " + again, "text at the page")
    assertNothingWent("text at the page")
    XCTAssertNil(mac.values["pw"])
    // A value that is to be submitted.
    webKitPage(focus: "field")
    mac.focusUnread = true
    let value = error { try self.act(.setValue, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = .ax } }
    assertUnread(value, "focus_unknown", unanswered + field + comes
                 + "so it was not written and neither was the value, which is submitted only from a field that has the keyboard: nothing was sent; " + again, "a value")
    assertNothingWent("a value")
    XCTAssertEqual(mac.values["field"], "")
    // A focus by ref.
    webKitPage(focus: "field")
    mac.focusUnread = true
    let focus = error { try self.act(.focus, self.ref("field")) }
    assertUnread(focus, "focus_unknown", unanswered + field + comes + "so it was not written and nothing was sent; " + again, "a focus by ref")
    assertNothingWent("a focus by ref")
    // A click by point under method ax (focus_unknown) and under auto (first_mouse, since the page is known to be WebKit behind).
    webKitPage(focus: "field")
    mac.focusUnread = true
    let click = error { try self.act(.click, self.point) { $0.method = .ax } }
    assertUnread(click, "focus_unknown", unanswered + field + comes + "so the focus that a click by accessibility writes to it was not written and nothing was clicked; "
                 + again, "a click under ax")
    assertNothingWent("a click under ax")
    webKitPage(focus: "field")
    mac.focusUnread = true
    let byPoint = error { try self.act(.click, self.point) }
    XCTAssertEqual(byPoint?.code, .needsForeground)
    XCTAssertEqual(byPoint?.extra["reason"] as? String, "first_mouse")
    XCTAssertEqual(byPoint?.retryable, true)
    assertNothingWent("a click under auto")
  }

  /// Whether a focus written to an element brings its app forward is read from the element: what it is inside,
  /// and which attributes it lists. A read that failed is neither answer. An element whose walk toward a page was
  /// not answered is not one outside any page, to which the focus is written, and one whose list of attributes
  /// did not come is not one of a WebKit page, which is told to come forward. Nothing is written, and the same
  /// call reads again.
  func testAFailedReadOfWhatAFocusWriteWouldDoWritesNothingAndIsOneToSendAgain() throws {
    let unknown = "whether a keyboard focus written to " + field + " from the background would bring Target to the front is not known (Target did not answer when the element was read), "
    let again = "Target may be busy, so send the call again, or retry with method foreground"
    let down = try Keys.parseSequence("down")
    let failures: [(what: String, arrange: () -> Void)] = [
      ("the walk toward the page", { [unowned self] in self.mac.walkUnread = ["field"] }),
      ("the list of attributes", { [unowned self] in self.mac.listUnread = ["field"] }),
      ("the list of attributes of a Chromium field", { [unowned self] in self.mac.listed["field"] = ["ChromeAXNodeId"]; self.mac.listUnread = ["field"] }),
      ("the walk from an app's own field", { [unowned self] in self.mac.webArea = []; self.mac.walkUnread = ["field"] }),
    ]
    for f in failures {
      // Text typed into the field, whose focus the ladder for keys writes.
      webKitPage(); f.arrange()
      let typed = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4" } }
      assertUnread(typed, "front_unknown", unknown + "so it was not written and no key was sent; " + again, "\(f.what): text")
      assertNothingWent("\(f.what): text")
      // Keys aimed at it.
      webKitPage(); f.arrange()
      let keys = error { try self.act(.keys, self.ref("field")) { $0.keys = down } }
      assertUnread(keys, "front_unknown", unknown + "so it was not written and no key was sent; " + again, "\(f.what): keys")
      assertNothingWent("\(f.what): keys")
      // A value that is to be submitted.
      webKitPage(); f.arrange()
      let value = error { try self.act(.setValue, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = .ax } }
      assertUnread(value, "front_unknown", unknown + "so it was not written and neither was the value, which is submitted only from a field that has the keyboard: nothing was sent; " + again,
                   "\(f.what): a value")
      assertNothingWent("\(f.what): a value")
      XCTAssertEqual(mac.values["field"], "", "\(f.what): a value")
      // A focus by ref.
      webKitPage(); f.arrange()
      let focus = error { try self.act(.focus, self.ref("field")) }
      assertUnread(focus, "front_unknown", unknown + "so it was not written and nothing was sent; " + again, "\(f.what): a focus by ref")
      assertNothingWent("\(f.what): a focus by ref")
      // A click by point: refused under method ax, and sent to the point under auto.
      webKitPage(); f.arrange()
      let click = error { try self.act(.click, self.point) { $0.method = .ax } }
      assertUnread(click, "front_unknown", unknown + "so the focus that a click by accessibility writes to it was not written and nothing was clicked; "
                   + again, "\(f.what): a click under ax")
      assertNothingWent("\(f.what): a click under ax")
      webKitPage(); f.arrange()
      let byPoint = try act(.click, point)
      XCTAssertEqual(byPoint["method_used"] as? String, "event", f.what)
      XCTAssertEqual(clicks, 1, f.what)
      XCTAssertEqual(focusWrites, 0, f.what)
      XCTAssertEqual(mac.front, 100, f.what)
    }
    // An element that lists ChromeAXNodeId is one of a Chromium page wherever the walk stopped: the write goes.
    webKitPage()
    mac.stealFocusOnFocus = false
    mac.listed["field"] = ["ChromeAXNodeId"]
    mac.walkUnread = ["field"]
    _ = try act(.type, ref("field")) { $0.text = "Deck 4" }
    XCTAssertTrue(mac.log.contains("focus field"), "a Chromium field takes the write where it is")
    XCTAssertEqual(mac.values["field"], "Deck 4")
    // A field the app already names needs no write, whatever one would do: its keys go.
    webKitPage(focus: "field")
    mac.listUnread = ["field"]
    _ = try act(.keys, ref("field")) { $0.keys = down }
    XCTAssertEqual(keyDowns, 1)
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
  }

  /// A window that is not the app's key window can get the keyboard by a click in the field, which goes with a
  /// focus write. Where what that write would do could not be read, neither is sent. The refusal is the one of the
  /// read that failed, which is one to send again, and not the one for a window that is not key.
  func testAWindowThatIsNotKeyIsNotClickedForTheKeyboardOnAReadThatFailed() {
    let unknown = "whether a keyboard focus written to " + field + " from the background would bring Target to the front is not known (Target did not answer when the element was read), "
      + "so it was not written and no key was sent; Target may be busy, so send the call again, or retry with method foreground"
    for unread in ["the walk toward the page", "the list of attributes"] {
      webKitPage()
      mac.keyWindow = 8   // another window of the app has the keyboard
      if unread == "the walk toward the page" { mac.walkUnread = ["field"] } else { mac.listUnread = ["field"] }
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4" } }
      assertUnread(e, "front_unknown", unknown, unread)
      XCTAssertNil(e?.extra["focus_click"], unread)
      assertNothingWent(unread)
    }
    // With both reads answered the refusal is the one for a window that is not key, as before.
    webKitPage()
    mac.keyWindow = 8
    let known = error { try self.act(.type, self.ref("field")) { $0.text = "Deck 4" } }
    XCTAssertEqual(known?.code, .needsForeground)
    XCTAssertEqual(known?.detail, "Target's key window is another window, so keys would go there; retry with method foreground")
    assertNothingWent("both reads answered")
  }

  /// The Return of a `confirm` whose focus could not be judged: the value is written by then, and the refusal says
  /// so, with the reason of the read that failed.
  func testAReturnHeldOnAReadThatFailedSaysThatTheValueIsWritten() {
    webKitPage(focus: "field")
    // The page takes the value and moves its focus on, and the app stops answering for the field.
    mac.writesLandIn = { [unowned self] e in self.mac.focused = "other"; self.mac.walkUnread = ["field"]; return e }
    let e = error { try self.act(.setValue, self.ref("field")) { $0.text = "Deck 4"; $0.confirm = true; $0.method = .ax } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "front_unknown")
    XCTAssertEqual(e?.retryable, true, "the same value written again leaves the same value")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "the value went")
    XCTAssertEqual(e?.detail, "nothing was submitted: the value is written, and the Return that submits it was not sent. whether a keyboard focus written to " + field
                   + " from the background would bring Target to the front is not known (Target did not answer when the element was read), so it was not written; "
                   + "Target may be busy, so send the call again, or retry with method foreground")
    XCTAssertEqual(mac.values["field"], "Deck 4")
    XCTAssertEqual(returns, 0, "no Return went")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertEqual(mac.front, 100)
  }

  // MARK: 8. the reads themselves

  /// What the two reads of an element say of a focus written to it, and what each read says when it failed (pure).
  func testWhatTheReadsOfAnElementSayOfAFocusWrittenToIt() {
    var asked = 0
    let outside = FocusFront.judge(inPage: false) { asked += 1; return nil }
    XCTAssertEqual(outside, .stays, "an app's own control takes the write where it is")
    XCTAssertEqual(asked, 0, "and is not asked for its attributes")
    let webKit = FocusFront.judge(inPage: true) { false }
    XCTAssertEqual(webKit, .comes)
    let chromium = FocusFront.judge(inPage: true) { true }
    XCTAssertEqual(chromium, .stays)
    let noList = FocusFront.judge(inPage: true) { nil }
    XCTAssertEqual(noList, .unread, "a list that did not come is not a list without the name")
    let noWalk = FocusFront.judge(inPage: nil) { false }
    XCTAssertEqual(noWalk, .unread, "a walk that failed is not a walk that found no page")
    let noWalkChromium = FocusFront.judge(inPage: nil) { true }
    XCTAssertEqual(noWalkChromium, .stays, "an element that lists the name is one of a Chromium page wherever the walk stopped")
    let neither = FocusFront.judge(inPage: nil) { nil }
    XCTAssertEqual(neither, .unread)
    // A platform that says nothing of pages has none.
    XCTAssertEqual(PlatformStub().focusFront("anything"), .stays)

    // The list of attribute names.
    let ok = AXCode.success, absent = AXCode.noValue, busy = AXCode.cannotComplete
    XCTAssertEqual(AttributeNames.hold("ChromeAXNodeId", code: ok, names: ["AXRole", "ChromeAXNodeId"]), true)
    XCTAssertEqual(AttributeNames.hold("ChromeAXNodeId", code: ok, names: ["AXRole"]), false)
    XCTAssertEqual(AttributeNames.hold("ChromeAXNodeId", code: ok, names: []), false)
    XCTAssertNil(AttributeNames.hold("ChromeAXNodeId", code: busy, names: nil))
    XCTAssertNil(AttributeNames.hold("ChromeAXNodeId", code: busy, names: ["ChromeAXNodeId"]), "what came with an error is no list")
    XCTAssertNil(AttributeNames.hold("ChromeAXNodeId", code: ok, names: nil))

    // The walk toward a web area, over a tree of names: what each element's role read and parent read answer.
    struct Reads { var role: (Int32, String?); var parent: (Int32, String?) }
    func walk(_ tree: [String: Reads], from start: String) -> Bool? {
      PageWalk.inPage(from: start, role: { (code: tree[$0]!.role.0, role: tree[$0]!.role.1) },
                      parent: { (code: tree[$0]!.parent.0, element: tree[$0]!.parent.1) })
    }
    var tree: [String: Reads] = [
      "field": Reads(role: (ok, "AXTextField"), parent: (ok, "group")),
      "group": Reads(role: (ok, "AXGroup"), parent: (ok, "web")),
      "web": Reads(role: (ok, "AXWebArea"), parent: (ok, "window")),
      "window": Reads(role: (ok, "AXWindow"), parent: (ok, "app")),
      "app": Reads(role: (ok, "AXApplication"), parent: (absent, nil)),
    ]
    XCTAssertEqual(walk(tree, from: "field"), true)
    XCTAssertEqual(walk(tree, from: "web"), true, "the web area itself")
    XCTAssertEqual(walk(tree, from: "window"), false, "the top was reached, and every role on the way was answered")
    // A parent that was not answered: what is above it is not known.
    tree["group"]!.parent = (busy, nil)
    XCTAssertNil(walk(tree, from: "field"))
    // A role that was not answered under a web area that is found: in the page all the same.
    tree["group"] = Reads(role: (busy, nil), parent: (ok, "web"))
    XCTAssertEqual(walk(tree, from: "field"), true)
    // A role that was not answered under a top that was reached: that element may be the web area.
    tree["group"] = Reads(role: (ok, "AXGroup"), parent: (ok, "web"))
    tree["web"] = Reads(role: (busy, nil), parent: (ok, "window"))
    XCTAssertNil(walk(tree, from: "field"))
    // An element that answers that it has no role is no web area.
    tree["web"] = Reads(role: (absent, nil), parent: (ok, "window"))
    XCTAssertEqual(walk(tree, from: "field"), false)
    // The top says that it has no parent in either of two ways, or names something that is no element.
    tree["app"]!.parent = (AXCode.attributeUnsupported, nil)
    XCTAssertEqual(walk(tree, from: "field"), false)
    tree["app"]!.parent = (ok, nil)
    XCTAssertEqual(walk(tree, from: "field"), false)
    // A tree whose parents loop comes to the bound of the walk, which says neither.
    tree["app"]!.parent = (ok, "window")
    XCTAssertNil(walk(tree, from: "field"))
  }

  /// In a background WebKit key window whose WKWebView holds first responder, AppKit reports no focused element
  /// (.nothing). A plain non-password text field without confirm can move DOM focus via caretToEnd
  /// (AXSelectedTextRange) without writing AXFocused or activating the browser.
  func testBackgroundWebKitPlainTextFieldFocusesViaCaretWithoutTakingFront() throws {
    webKitPage(focus: nil)
    mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Prompt box", value: "\n", frame: CGRect(x: 150, y: 240, width: 300, height: 40))
    mac.webArea.insert("area")
    mac.values["area"] = "\n"
    mac.states["area"] = AXState(value: "\n", focused: false)
    var domFocused: String?
    mac.onCaretToEnd = { [unowned self] e in
      domFocused = e
      self.mac.states[e] = AXState(value: self.mac.values[e], focused: true)
      return true
    }
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, let s = k.unicode, let at = domFocused {
        if self.mac.values[at] == "\n" { self.mac.values[at] = "" }
        self.mac.values[at, default: ""] += s
      }
    }

    let first = try act(.type, ref("area")) { $0.text = "Hello" }
    XCTAssertEqual(first["method_used"] as? String, "event")
    XCTAssertEqual(first["focus_confirmed"] as? Bool, false)
    XCTAssertEqual(mac.values["area"], "Hello")
    XCTAssertEqual(focusWrites, 0, "AXFocused must not be written")
    XCTAssertEqual(mac.front, 100, "browser must stay in background")
    XCTAssertTrue(mac.log.contains("caret-to-end area"))

    // Once the field already reports AXFocused=true under .nothing, a follow-up type sends keys without moving the caret.
    mac.log = []
    let second = try act(.type, ref("area")) { $0.text = "!" }
    XCTAssertEqual(second["method_used"] as? String, "event")
    XCTAssertEqual(mac.values["area"], "Hello!")
    XCTAssertEqual(focusWrites, 0)
    XCTAssertFalse(mac.log.contains("caret-to-end area"), "already focused field keeps its caret")
    XCTAssertEqual(mac.front, 100)
  }

  /// Every guard on the background WebKit caret-focus path stays strict: another focused element (such as an
  /// address bar), NSWindow (.around), confirm, password/non-plain roles, a sheet over the field, disabled fields
  /// that ignore caretToEnd, and fields that turn into password fields or vanish on focus.
  func testBackgroundWebKitCaretFocusGatesStayStrict() {
    func setupWebKitEditor() {
      webKitPage(focus: nil)
      mac.nodes["area"] = NodeInfo(role: "AXTextArea", label: "Prompt box", value: "", frame: CGRect(x: 150, y: 240, width: 300, height: 40))
      mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Model", value: "", frame: CGRect(x: 150, y: 280, width: 200, height: 24))
      mac.nodes["win"] = NodeInfo(role: "AXWindow", label: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
      mac.webArea.formUnion(["area", "combo"])
      mac.values["area"] = ""
      mac.values["combo"] = ""
      mac.states["area"] = AXState(value: "", focused: false)
      mac.states["combo"] = AXState(value: "", focused: false)
      mac.onCaretToEnd = { [unowned self] e in
        self.mac.states[e] = AXState(value: self.mac.values[e], focused: true)
        return true
      }
    }

    // Address bar / another element focused (.elsewhere) -> takes_front, caretToEnd not called.
    setupWebKitEditor()
    mac.focused = "other"
    let elsewhere = error { try self.act(.type, self.ref("area")) { $0.text = "Hello" } }
    XCTAssertEqual(elsewhere?.code, .needsForeground)
    XCTAssertEqual(elsewhere?.extra["reason"] as? String, "takes_front")
    XCTAssertFalse(mac.log.contains("caret-to-end area"))
    assertNothingWent("elsewhere")

    // Window itself is first responder (.around) -> takes_front, caretToEnd not called.
    setupWebKitEditor()
    mac.parents["area"] = "win"
    mac.focused = "win"
    let around = error { try self.act(.type, self.ref("area")) { $0.text = "Hello" } }
    XCTAssertEqual(around?.code, .needsForeground)
    XCTAssertEqual(around?.extra["reason"] as? String, "takes_front")
    XCTAssertFalse(mac.log.contains("caret-to-end area"))
    assertNothingWent("around")

    // Confirmed submit still refuses takes_front before typing.
    setupWebKitEditor()
    let confirmErr = error { try self.act(.type, self.ref("area")) { $0.text = "Hello"; $0.confirm = true } }
    XCTAssertEqual(confirmErr?.code, .needsForeground)
    XCTAssertEqual(confirmErr?.extra["reason"] as? String, "takes_front")
    XCTAssertFalse(mac.log.contains("caret-to-end area"))
    assertNothingWent("confirm")

    // ComboBox is not a plain text role -> takes_front.
    setupWebKitEditor()
    let comboErr = error { try self.act(.type, self.ref("combo")) { $0.text = "Hello" } }
    XCTAssertEqual(comboErr?.code, .needsForeground)
    XCTAssertEqual(comboErr?.extra["reason"] as? String, "takes_front")
    XCTAssertFalse(mac.log.contains("caret-to-end combo"))
    assertNothingWent("combo")

    // Sheet attached to the window owns keyboard focus -> takes_front.
    setupWebKitEditor()
    mac.windows[9] = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 150, y: 120, width: 300, height: 200))
    mac.keyWindow = 9
    mac.ownsFocused = true
    mac.elementWindows["area"] = 7
    let sheetErr = error { try self.act(.type, self.ref("area")) { $0.text = "Hello" } }
    XCTAssertEqual(sheetErr?.code, .needsForeground)
    XCTAssertEqual(sheetErr?.extra["reason"] as? String, "takes_front")
    XCTAssertFalse(mac.log.contains("caret-to-end area"))
    assertNothingWent("sheet")

    // Disabled field: caretToEnd returns true but AXFocused stays false -> takes_front, no key sent.
    setupWebKitEditor()
    mac.onCaretToEnd = { _ in true }
    let disabledErr = error { try self.act(.type, self.ref("area")) { $0.text = "Hello" } }
    XCTAssertEqual(disabledErr?.code, .needsForeground)
    XCTAssertEqual(disabledErr?.extra["reason"] as? String, "takes_front")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 100)

    // Field turns into a password field on caretToEnd -> secure_field, no key sent.
    setupWebKitEditor()
    mac.onCaretToEnd = { [unowned self] e in
      self.mac.nodes[e] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 240, width: 300, height: 40))
      self.mac.states[e] = AXState(focused: true)
      return true
    }
    let pwErr = error { try self.act(.type, self.ref("area")) { $0.text = "Hello" } }
    XCTAssertEqual(pwErr?.code, .failed)
    XCTAssertEqual(pwErr?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)

    // Field becomes unreadable after caretToEnd -> focus_unknown, not retryable, no key sent.
    setupWebKitEditor()
    mac.onCaretToEnd = { [unowned self] e in
      self.mac.states[e] = nil
      self.mac.nodes[e] = nil
      return true
    }
    let unreadErr = error { try self.act(.type, self.ref("area")) { $0.text = "Hello" } }
    XCTAssertEqual(unreadErr?.code, .failed)
    XCTAssertEqual(unreadErr?.extra["reason"] as? String, "focus_unknown")
    XCTAssertEqual(unreadErr?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty)
  }
}
