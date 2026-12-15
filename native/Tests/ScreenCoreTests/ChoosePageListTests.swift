import CoreGraphics
import Foundation
import XCTest
@testable import ScreenCore

/// `choose` on a dropdown that a page draws itself: which list that comes up is the control's, what is said where
/// no list could be read, a filter that the page rewrites, and a row that reads selected. A fake Mac with one page
/// of a browser on WebKit. All content is synthetic.
final class ChoosePageListTests: XCTestCase {
  var mac: FakeMac!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  var clock = Date(timeIntervalSince1970: 2_000_000)
  let slot = CGRect(x: 150, y: 150, width: 120, height: 24)
  /// The page's own state: one tick a pause, the tick at which it last heard text go into its field, the field that
  /// has its focus, and the text its list was last drawn for.
  var ticks = 0
  var heardAt: Int?
  var pageFocus: String?
  var drawnFor: String?
  /// What the page draws its lists under: the page itself, or the control, for a list that the control holds.
  var listsUnder = "page"

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    let leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.clock }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
    clock = t0; ticks = 0; heardAt = nil; pageFocus = nil; drawnFor = nil; listsUnder = "page"
  }

  // MARK: asking

  func choose(_ e: String, _ text: String, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: .action, window: 7); a.lease = "L"
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    a.target = .ref(runner.refs.ref(for: e, window: 7))
    a.action = "choose"; a.text = text
    edit(&a)
    return try sentChecked(runner, mac, a)
  }

  func refused(_ e: String, _ text: String) -> ScreenError? {
    do { _ = try choose(e, text); return nil } catch let refusal as ScreenError { return refusal } catch { return nil }
  }

  func performed(_ e: String, _ action: String = "AXPress") -> Int { mac.log.filter { $0 == "perform \(e) \(action)" }.count }

  // MARK: pages

  func below(_ n: Int) -> CGRect { slot.offsetBy(dx: 0, dy: CGFloat(30 * n)) }

  /// Draws the list `id` in the page with these rows, in place of the rows it had: the same element, new rows.
  func draw(_ id: String, role: String = "AXList", label: String = "", rows: [(Int, String)], at n: Int = 1) {
    for old in mac.children(id) { mac.nodes[old] = nil; mac.parents[old] = nil }
    mac.nodes[id] = NodeInfo(role: role, label: label, frame: below(n))
    mac.parents[id] = id == "menu" ? listsUnder : "page"
    for (i, row) in rows {
      mac.nodes["\(id).\(i)"] = NodeInfo(role: "AXStaticText", label: row, actions: ["AXPress"], frame: below(n + i))
      mac.parents["\(id).\(i)"] = id
    }
  }

  /// Takes the list `id` out of the page, rows and all.
  func take(_ id: String) {
    for old in mac.children(id) { mac.nodes[old] = nil; mac.parents[old] = nil; mac.states[old] = nil }
    mac.nodes[id] = nil; mac.parents[id] = nil
  }

  /// A page "page" with a combo box "combo". A press gives the field the page's focus and brings nothing forward,
  /// and a value written to the field that has that focus is typed into it by the page, which the page hears as it
  /// hears keys. `listAfter` pauses after the page last heard text go into the field it draws the list "menu" with
  /// the cabins that hold the text, `at` rows below the field (never, when `listAfter` is nil), and it draws the
  /// rows again when it hears another text. A press on a row writes its words into the field and takes the list
  /// away. The field names no list of its own and never says that it is open, unless `named` (it names the list
  /// while the list is up) or `says` (it says it is expanded while the list is up). The other knobs: the list comes
  /// up with every cabin on a press of the field (`listOnPress`), a row that reads selected as the list comes up
  /// (`highlights`), a last row that holds whatever was typed (`echoRow`, with %@ for the text), what the page
  /// makes of a value written to the field in the same breath (`completesTo`), and the role of what it draws
  /// (`popupRole`).
  func comboPage(_ cabins: [String], holds text: String = "", listAfter: Int? = 1, at: Int = 1, says: Bool = false, named: Bool = false,
                 listOnPress: Bool = false, highlights: Int? = nil, echoRow: String? = nil, completesTo: String? = nil, popupRole: String = "AXList") {
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Cabin class", value: text, actions: ["AXPress"], frame: slot)
    mac.parents["combo"] = "page"
    mac.values["combo"] = text
    mac.states["combo"] = AXState(expanded: false)
    mac.webArea = ["combo"]
    mac.listed["combo"] = says ? ["AXBlockQuoteLevel", "AXExpanded"] : ["AXBlockQuoteLevel"]
    mac.stealFocusOnFocus = true
    mac.selectionResult = .ok
    mac.ignoresSelectionWrite = true
    mac.focused = nil
    let list = { [unowned self] (typed: String?) in
      var rows: [(Int, String)] = []
      for (i, cabin) in cabins.enumerated() where typed == nil || cabin.lowercased().contains((typed ?? "").lowercased()) { rows.append((i, cabin)) }
      if let echoRow, let typed { rows.append((cabins.count, echoRow.replacingOccurrences(of: "%@", with: typed))) }
      self.draw("menu", role: popupRole, rows: rows, at: at)
      if let highlights { self.mac.states["menu.\(highlights)"] = AXState(selected: true) }
      if says { self.mac.states["combo", default: AXState()].expanded = true }
      if named { self.mac.linked["combo"] = ["menu"] }
      self.drawnFor = typed ?? ""
    }
    mac.onFocus = { [unowned self] e in
      self.mac.focused = e
      self.pageFocus = e; self.mac.states[e, default: AXState()].focused = true
    }
    mac.writesLandIn = { [unowned self] _ in
      guard let at = self.pageFocus else { return nil }
      self.heardAt = self.ticks
      if let completesTo, at == "combo" {
        self.mac.values["combo"] = completesTo
        return nil
      }
      return at
    }
    mac.onPost = { [unowned self] ev in
      guard case .key(let k) = ev, k.down, let u = k.unicode, self.mac.focused == "combo" else { return }
      self.mac.values["combo", default: ""] += u
      self.heardAt = self.ticks
    }
    mac.onPause = { [unowned self] in
      self.ticks += 1
      guard let listAfter, let at = self.heardAt, self.ticks - at >= listAfter, let typed = self.mac.values["combo"], !typed.isEmpty,
            self.drawnFor != typed else { return }
      list(typed)
    }
    mac.onPress = { [unowned self] e in
      if e == "combo" {
        self.pageFocus = e; self.mac.states[e, default: AXState()].focused = true
        if listOnPress, self.mac.parents["menu"] == nil { list(nil) }
      }
      guard e.hasPrefix("menu."), let i = Int(e.dropFirst(5)), cabins.indices.contains(i) else { return }
      self.mac.values["combo"] = cabins[i]
      self.take("menu")
      if says { self.mac.states["combo", default: AXState()].expanded = false }
      if named { self.mac.linked["combo"] = nil }
      self.heardAt = nil; self.drawnFor = nil
    }
  }

  /// A page "page" with a button "btn" that shows `shows` and names no list of its own. A press draws the list
  /// "menu" under it; with `highlights` that row reads selected as the list comes up. A press on a row writes its
  /// name on the button and takes the list away. The button never says that it is open, as a button with a list of
  /// its own does not in a browser on WebKit, unless `says`.
  func buttonPage(_ items: [String], shows: String, says: Bool = false, highlights: Int? = nil) {
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["btn"] = NodeInfo(role: "AXPopUpButton", label: shows, actions: ["AXPress", "AXShowMenu"], frame: slot)
    mac.parents["btn"] = "page"
    mac.webArea = ["btn"]
    mac.states["btn"] = AXState(expanded: false)
    mac.listed["btn"] = says ? ["AXBlockQuoteLevel", "AXExpanded"] : ["AXBlockQuoteLevel"]
    mac.onFocus = { [unowned self] e in self.mac.focused = e }
    mac.onPress = { [unowned self] e in
      if e == "btn", self.mac.parents["menu"] == nil {
        var rows: [(Int, String)] = []
        for (i, item) in items.enumerated() { rows.append((i, item)) }
        self.draw("menu", rows: rows)
        if let highlights { self.mac.states["menu.\(highlights)"] = AXState(selected: true) }
        if says { self.mac.states["btn"] = AXState(expanded: true) }
        self.mac.focused = "btn"
      }
      if e.hasPrefix("menu."), let i = Int(e.dropFirst(5)), items.indices.contains(i) {
        self.mac.nodes["btn"]?.label = items[i]
        self.take("menu")
        self.mac.states["btn"] = AXState(expanded: false)
      }
    }
  }

  // MARK: which list is the control's

  func testAListThatComesUpAwayFromTheControlIsNotPressedIn() {
    // The field lists nothing for the text, and its page says so in a list of messages some lines further down,
    // which it draws once it hears the text. That list came up during the call, and the field neither names it nor
    // says that it opened, and it does not stand at the field: nothing in it is pressed, and it is left as it is.
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    let tick = mac.onPause
    mac.onPause = { [unowned self] in
      tick?()
      if self.heardAt != nil, self.mac.nodes["log"] == nil {
        self.draw("log", label: "Messages", rows: [(0, "No cabin is called \"\(self.mac.values["combo"] ?? "")\"")], at: 8)
      }
    }
    let e = refused("combo", "Hammock")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertEqual(e?.extra["read"] as? Int, 0)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertNil(e?.extra["candidates"])
    XCTAssertEqual(performed("log.0"), 0, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty, "and nothing is clicked")
    XCTAssertTrue(e?.detail.contains("away from this comboBox") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.hasSuffix("Nothing in it was pressed, and it was left as it is. Read the window and press the option by its ref. The control now shows \"Hammock\".") == true,
                  e?.detail ?? "")

    // A list of the page's own comes up while the call waits after its press, for a reason of the page's: it stands
    // elsewhere, and one of its rows starts with the wanted words. No second way of opening follows the press.
    setUp()
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    let tock = mac.onPause
    mac.onPause = { [unowned self] in
      tock?()
      if self.ticks == 4, self.mac.nodes["feed"] == nil {
        self.draw("feed", label: "Offers", rows: [(0, "Suite upgrades on the night ferry"), (1, "Timetable changes")], at: 6)
      }
    }
    let feed = refused("combo", "Suite")
    XCTAssertEqual(feed?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(feed?.extra["closed"] as? Bool, false)
    XCTAssertNil(feed?.extra["opened"], "whether the press opened the field is not known, so it is not said")
    XCTAssertEqual(performed("feed.0"), 0, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    // No text is typed under a list that was not taken for the field's.
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") || $0.hasPrefix("replace-selection") }, "\(mac.log)")
    XCTAssertEqual(mac.values["combo"], "")
    XCTAssertTrue(feed?.detail.hasSuffix("it was left as it is. Read the window and press the option by its ref. Nothing was chosen.") == true, feed?.detail ?? "")

    // The same in a page of a browser on Chromium, whose field takes the keyboard focus where it is: after the
    // press that the list came up behind, no second way of opening is sent, which could take the list away again.
    setUp()
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    mac.listed["combo"] = ["ChromeAXNodeId"]; mac.stealFocusOnFocus = false
    let tack = mac.onPause
    mac.onPause = { [unowned self] in
      tack?()
      if self.ticks == 4, self.mac.nodes["feed"] == nil {
        self.draw("feed", label: "Offers", rows: [(0, "Suite upgrades on the night ferry")], at: 6)
      }
    }
    let behind = refused("combo", "Suite")
    XCTAssertEqual(behind?.extra["reason"] as? String, "options_unread")
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)

    // A list that comes up away from the field without a row offers nothing to press, so it is no answer: the
    // field listed nothing for the text, and that is said.
    setUp()
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    let tuck = mac.onPause
    mac.onPause = { [unowned self] in
      tuck?()
      if self.heardAt != nil, self.mac.nodes["log"] == nil { self.draw("log", label: "Messages", rows: [], at: 8) }
    }
    XCTAssertEqual(refused("combo", "Hammock")?.extra["reason"] as? String, "nothing_listed")
  }

  func testWhatWasHeldBackIsNotTheAnswerWhileAListIsUpThatWasNotTaken() {
    // The field takes no press, and the keyboard focus that would open it is held back: written from the background
    // it brings the browser forward. A click is what is left, and behind it a list comes up elsewhere in the page.
    // That list is the answer. "No list came up, send the call again with the window in front" would not be true,
    // and would send the same click under the same list.
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    mac.nodes["combo"]?.actions = []
    mac.candidates = [(element: "combo", info: mac.nodes["combo"]!, selectable: false, focusable: true, window: 7)]
    let heard = mac.onPost
    mac.onPost = { [unowned self] ev in
      heard?(ev)
      if self.mac.nodes["feed"] == nil { self.draw("feed", label: "Offers", rows: [(0, "Suite upgrades on the night ferry")], at: 6) }
    }
    let e = refused("combo", "Suite")
    XCTAssertFalse(mac.posted.isEmpty, "the click went")
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertFalse(mac.log.contains("focus combo"), "\(mac.log)")
    XCTAssertEqual(performed("feed.0"), 0, "\(mac.log)")
  }

  func testARowThatRepeatsTheTextIsNotPressedInAListThatOnlyItsPlaceTies() {
    // The field's list comes up at it by the press, before anything was typed: where it stands makes it the
    // field's. It holds no "Hammock", so the text is typed, and the page adds a row that offers to add what was
    // typed. That row holds the text and is not it. In a list that only its place ties to the field such a row is
    // not pressed, whenever the list came up: it is named as what the text is part of.
    comboPage(["Inside cabin", "Suite"], listOnPress: true, echoRow: "Add \"%@\"")
    let e = refused("combo", "Hammock")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["Add \"Hammock\""])
    XCTAssertEqual(e?.extra["opened"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.2"), 0, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAMessageListAtTheFieldAfterTheTextIsNotPressedIn() {
    // The same list of messages, drawn right under the field. Where it stands cannot tell it from the field's own
    // list, and it came up after the text, which it repeats. So only a row that is the text would be pressed: this
    // one holds it among other words, and is named as what the text is part of.
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    let tick = mac.onPause
    mac.onPause = { [unowned self] in
      tick?()
      if self.heardAt != nil, self.mac.nodes["log"] == nil {
        self.draw("log", label: "Messages", rows: [(0, "No cabin is called \"\(self.mac.values["combo"] ?? "")\"")], at: 1)
      }
    }
    let e = refused("combo", "Hammock")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["No cabin is called \"Hammock\""])
    XCTAssertEqual(e?.extra["matches"] as? Int, 1)
    XCTAssertEqual(performed("log.0"), 0, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertTrue(e?.detail.contains("only a row that is the text is pressed") == true, e?.detail ?? "")
    // The list is left for the caller to read, with the text that brought it up: nothing more is sent.
    XCTAssertEqual(mac.values["combo"], "Hammock")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("replace-selection") || $0.hasPrefix("attr combo") }, "\(mac.log)")
  }

  func testAListAtTheFieldAfterTheTextIsTakenForARowThatIsTheText() throws {
    // The field's own list comes up after the text, and the field neither names it nor says that it opened. It
    // stands at the field, and one of its rows is the text apart from case: that row is the option.
    comboPage(["Suite", "Suite with a view"])
    let r = try choose("combo", "suite")
    XCTAssertEqual(r["chosen"] as? String, "Suite")
    XCTAssertEqual(r["list"] as? String, "position")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.0"), 1)
    XCTAssertEqual(r["verified"] as? Bool, true, "the page wrote the option into the field")

    // A text that is only part of the rows is not pressed in such a list: the rows are named.
    setUp()
    comboPage(["Inside cabin", "Outside cabin"])
    let e = refused("combo", "cabin")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["Inside cabin", "Outside cabin"])
    XCTAssertEqual(e?.extra["matches"] as? Int, 2)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform menu") }, "\(mac.log)")
  }

  func testAListThatComesUpAtAButtonByItsPressIsTheButtons() throws {
    // A button of a WebKit page with a list of its own does not list AXExpanded and answers "not expanded" whatever
    // its page says, and this one names no list. Its list comes up at it by the press, before anything was typed:
    // nothing was there to be repeated, so the list is the button's, and a text that is part of a name is taken.
    buttonPage(["None", "Breakfast", "Full board"], shows: "None")
    let r = try choose("btn", "full")
    XCTAssertEqual(r["chosen"] as? String, "Full board")
    XCTAssertEqual(r["list"] as? String, "position")
    XCTAssertEqual(r["opened"] as? String, "ax_press")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(performed("menu.2"), 1)

    // A list that opens above its button is at it as one below is: `gap` points lie between the two. Sixteen
    // points is as far as "at the control" reaches, and a list a line of text further away is not the button's.
    // The button stands lower in its page here, so that the list above it is in the window as well.
    func listAbove(gap: CGFloat) {
      setUp()
      buttonPage(["None", "Breakfast", "Full board"], shows: "None")
      let low = slot.offsetBy(dx: 0, dy: 150)
      mac.nodes["btn"]?.frame = low
      let draws = mac.onPress
      mac.onPress = { [unowned self] e in
        draws?(e)
        guard e == "btn", self.mac.nodes["menu"] != nil else { return }
        let top = low.minY - gap - 72
        self.mac.nodes["menu"]?.frame = CGRect(x: low.minX, y: top, width: low.width, height: 72)
        for i in 0..<3 { self.mac.nodes["menu.\(i)"]?.frame = CGRect(x: low.minX, y: top + CGFloat(24 * i), width: low.width, height: 24) }
      }
    }
    listAbove(gap: 16)
    let above = try choose("btn", "full")
    XCTAssertEqual(above["chosen"] as? String, "Full board")
    XCTAssertEqual(above["list"] as? String, "position")
    XCTAssertEqual(performed("menu.2"), 1)

    listAbove(gap: 40)
    let far = refused("btn", "full")
    XCTAssertEqual(far?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(far?.extra["closed"] as? Bool, false)
    XCTAssertTrue(far?.detail.contains("away from this popUpButton") == true, far?.detail ?? "")
    XCTAssertEqual(performed("menu.2"), 0, "\(mac.log)")
  }

  func testAListElsewhereIsTheControlsWhereTheControlSaysThatItOpened() throws {
    // The page draws the field's list some lines away from it, and the field says that it is expanded while the
    // list is up, which it did not say when the call began: the one list that came up is the field's.
    comboPage(["Inside cabin", "Suite"], at: 6, says: true)
    let r = try choose("combo", "Inside")
    XCTAssertEqual(r["chosen"] as? String, "Inside cabin")
    XCTAssertEqual(r["list"] as? String, "says_open")
    XCTAssertEqual(performed("menu.0"), 1)
    XCTAssertEqual(mac.values["combo"], "Inside cabin")
  }

  func testTwoListsThatComeUpTogetherAreNotToldApart() {
    // The field says that it opened, and two lists came up: which of them is its own is not said by anything.
    comboPage(["Inside cabin", "Suite"], says: true)
    let tick = mac.onPause
    mac.onPause = { [unowned self] in
      tick?()
      if self.mac.nodes["menu"] != nil, self.mac.nodes["feed"] == nil {
        self.draw("feed", label: "Offers", rows: [(0, "Suite upgrades on the night ferry")], at: 6)
      }
    }
    let e = refused("combo", "Suite")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertTrue(e?.detail.contains("2 lists came up in the page during the call") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform menu") || $0.hasPrefix("perform feed") }, "\(mac.log)")
  }

  func testAListTheControlNamesIsReadAsBeforeAndTheAnswerSaysSo() throws {
    comboPage(["Inside cabin", "Suite"], at: 6, named: true)
    let r = try choose("combo", "Inside")
    XCTAssertEqual(r["chosen"] as? String, "Inside cabin")
    XCTAssertEqual(r["list"] as? String, "named")
    XCTAssertEqual(performed("menu.0"), 1)

    // The same where the list is inside the field and the field names nothing.
    setUp()
    listsUnder = "combo"
    comboPage(["Inside cabin", "Suite"], at: 6)
    let held = try choose("combo", "Inside")
    XCTAssertEqual(held["chosen"] as? String, "Inside cabin")
    XCTAssertEqual(held["list"] as? String, "held")
    XCTAssertEqual(performed("menu.0"), 1)
  }

  func testAListAroundTheControlIsNotOneItPutUp() {
    // As the field is pressed its page draws the list around it again, as a new element under another name, with a
    // row that starts with the wanted words. The field is inside that list: it is not a list the field put up.
    comboPage(["Inside cabin"], listAfter: nil)
    let press = mac.onPress
    mac.onPress = { [unowned self] e in
      press?(e)
      guard e == "combo", self.mac.nodes["wrap"] == nil else { return }
      self.mac.nodes["wrap"] = NodeInfo(role: "AXList", label: "Booking", frame: self.slot.insetBy(dx: -40, dy: -40))
      self.mac.parents["wrap"] = "page"; self.mac.parents["combo"] = "wrap"
      self.mac.nodes["wrap.0"] = NodeInfo(role: "AXStaticText", label: "Suite upgrades", actions: ["AXPress"], frame: self.below(1))
      self.mac.parents["wrap.0"] = "wrap"
    }
    let e = refused("combo", "Suite")
    XCTAssertEqual(e?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual(performed("wrap.0"), 0, "\(mac.log)")
  }
}
