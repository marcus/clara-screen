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

  /// A page "page" with a button "btn" that shows "Extras" and names no list of its own. A press draws the list
  /// "menu" under it and a second press takes it away. The list keeps several choices: the rows in `on` read
  /// selected as it comes up, it stays up when a row is pressed, and a press on a row turns that row's selection
  /// over. It says that it keeps several choices only where `says`.
  func extrasPage(_ items: [String], on: Set<Int>, says: Bool) {
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["btn"] = NodeInfo(role: "AXPopUpButton", label: "Extras", actions: ["AXPress"], frame: slot)
    mac.parents["btn"] = "page"
    mac.webArea = ["btn"]
    mac.states["btn"] = AXState(expanded: false)
    mac.listed["btn"] = ["AXBlockQuoteLevel"]
    if says { mac.several["menu"] = true }
    mac.onFocus = { [unowned self] e in self.mac.focused = e }
    mac.onPress = { [unowned self] e in
      if e == "btn" {
        if self.mac.parents["menu"] != nil { self.take("menu"); return }
        var rows: [(Int, String)] = []
        for (i, item) in items.enumerated() { rows.append((i, item)) }
        self.draw("menu", rows: rows)
        for i in items.indices { self.mac.states["menu.\(i)"] = AXState(selected: on.contains(i)) }
        self.mac.focused = "btn"
      }
      if e.hasPrefix("menu."), let i = Int(e.dropFirst(5)), items.indices.contains(i) {
        let was = self.mac.states[e]?.selected ?? false
        self.mac.states[e] = AXState(selected: !was)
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

  // MARK: where "nothing was listed" may be said

  func testAListLeftUpByACallBeforeIsNotCalledNothingListed() {
    // A text that fits two rows left the field's list up, and the next call names one of them in full. The list was
    // showing before that call sent anything, so it is not read as one that came up for it, and it holds the
    // option. "The field listed nothing for the text" would send the caller away from an option on the screen.
    comboPage(["Inside cabin", "Inside suite", "Suite"])
    let first = refused("combo", "Inside")
    XCTAssertEqual(first?.extra["candidates"] as? [String], ["Inside cabin", "Inside suite"])
    XCTAssertNotNil(mac.nodes["menu"], "the list is left up")
    mac.log = []
    let e = refused("combo", "Inside cabin")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertEqual(e?.extra["read"] as? Int, 0)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertTrue(e?.detail.contains("a list that was showing in the page before the call holds \"Inside cabin\"") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.hasSuffix("No option was pressed, and nothing was closed or taken out of the field. Read the window and press the option by its ref. "
                                        + "The control now shows \"Inside cabin\".") == true, e?.detail ?? "")
    XCTAssertEqual(mac.values["combo"], "Inside cabin")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform menu") || $0.hasPrefix("replace-selection") || $0.hasPrefix("attr combo") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAPageTooLongToLookOverIsNotCalledNothingListed() {
    // The page holds more elements than one look reaches, so the look before the field is opened does not end and
    // a list that comes up cannot be told from one that was there. The field's list does come up for the text.
    comboPage(["Inside cabin", "Suite"])
    for i in 0..<5100 {
      mac.nodes["z\(i)"] = NodeInfo(role: "AXGroup")
      mac.parents["z\(i)"] = "page"
    }
    let e = refused("combo", "Suite")
    XCTAssertNotNil(mac.nodes["menu"], "the list came up")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertTrue(e?.detail.contains("could not be looked over to its end before this comboBox was opened") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform menu") }, "\(mac.log)")

    // The page was looked over before the field was opened, and it grows past what one look reaches as it hears
    // the text. No look after the text ends, so a list that came up for it would not have been seen.
    setUp()
    comboPage(["Inside cabin", "Suite"], listAfter: nil)
    let heard = mac.writesLandIn
    mac.writesLandIn = { [unowned self] e in
      let field = heard?(e)
      for i in 0..<5100 where self.mac.nodes["z\(i)"] == nil {
        self.mac.nodes["z\(i)"] = NodeInfo(role: "AXGroup")
        self.mac.parents["z\(i)"] = "page"
      }
      return field
    }
    let late = refused("combo", "Suite")
    XCTAssertEqual(mac.values["combo"], "Suite")
    XCTAssertEqual(late?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(late?.extra["closed"] as? Bool, false)
    XCTAssertTrue(late?.detail.contains("was not looked over to its end after the last thing this call sent") == true, late?.detail ?? "")
  }

  func testAControlThatReadsAsOpenWithNoListToShowIsNotCalledNothingListed() {
    // The field says that it is expanded while its list is up, and takes no collapse. A text that fits two rows
    // leaves the list up, so the next call finds a field that reads as open before anything is sent: its list is
    // not told from the rest of the page, and no look is taken for one that comes up.
    comboPage(["Inside cabin", "Inside suite", "Suite"], says: true)
    mac.attrResults["AXExpanded"] = .unsupported("not settable")
    XCTAssertEqual(refused("combo", "Inside")?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(mac.states["combo"]?.expanded, true)
    mac.log = []
    let e = refused("combo", "Inside cabin")
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertTrue(e?.detail.contains("read as open when the call began") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("attr combo") }, "\(mac.log)")

    // What the page draws for the text is a group of texts and no list, and the field says that it is open: it
    // put something up that could not be read as a list.
    setUp()
    comboPage(["Inside cabin", "Suite"], says: true, popupRole: "AXGroup")
    let group = refused("combo", "Suite")
    XCTAssertEqual(group?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(group?.extra["closed"] as? Bool, false)
    XCTAssertTrue(group?.detail.contains("says that it is open, and no list was found that came up for it") == true, group?.detail ?? "")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform menu") }, "\(mac.log)")

    // The same page where the field never says that it is open: the page was looked over before and after, no list
    // came up and none was there, and the field does not read as open. Nothing was listed, and that is the answer.
    setUp()
    comboPage(["Inside cabin", "Suite"], popupRole: "AXGroup")
    let none = refused("combo", "Suite")
    XCTAssertEqual(none?.extra["reason"] as? String, "nothing_listed")
    XCTAssertNil(none?.extra["closed"])
  }

  func testAControlWithAListOfItsOwnIsToldThatNothingWasListedAsBefore() {
    // The field names its list, and that list is up when the call begins, with the two rows that the text of a
    // call before fits. It is read as it stands: the field is not opened, and its page is not looked over. The new
    // text fits no cabin, the page takes the list away, and "nothing was listed" is the answer. What the field
    // offers was read in this call, so no list of its own can have gone unseen.
    comboPage(["Inside cabin", "Inside suite", "Suite"], holds: "Inside", named: true)
    draw("menu", rows: [(0, "Inside cabin"), (1, "Inside suite")])
    mac.linked["combo"] = ["menu"]; drawnFor = "Inside"
    pageFocus = "combo"; mac.states["combo", default: AXState()].focused = true
    let tick = mac.onPause
    mac.onPause = { [unowned self] in
      tick?()
      if self.mac.nodes["menu"] != nil, self.mac.children("menu").isEmpty { self.take("menu"); self.mac.linked["combo"] = nil }
    }
    let e = refused("combo", "Hammock")
    XCTAssertNil(mac.nodes["menu"], "the page took the list away")
    XCTAssertEqual(performed("combo"), 0, "the field was not opened: its list was read as it stood")
    XCTAssertEqual(mac.values["combo"], "Hammock")
    XCTAssertEqual(e?.extra["reason"] as? String, "nothing_listed")
    XCTAssertTrue(e?.detail.contains("the text went into the field, and the comboBox listed nothing for it") == true, e?.detail ?? "")

    // The field names its list, and for a text that fits no cabin its page leaves that list up without a row. The
    // page is too long to look over, which counts for a list that the field does not name. This one is named and
    // is showing, with nothing in it, and that is the answer.
    setUp()
    comboPage(["Inside cabin", "Suite"], named: true)
    for i in 0..<5100 {
      mac.nodes["z\(i)"] = NodeInfo(role: "AXGroup")
      mac.parents["z\(i)"] = "page"
    }
    let named = refused("combo", "Hammock")
    XCTAssertEqual(mac.linked["combo"], ["menu"], "the list is up, and the field names it")
    XCTAssertEqual(mac.values["combo"], "Hammock")
    XCTAssertEqual(named?.extra["reason"] as? String, "nothing_listed")
  }

  func testAFieldThatHoldsTheTextUnderAListThatWasLeftUpIsNotToldToBeEmptied() {
    // A page of a browser on Chromium. The field holds "Suite" from a call before, and the list that call brought
    // up is still showing with the option in it. The text cannot be typed again into a field that holds it. "The
    // field lists no options for it, empty it first" is not so while that list is up: the answer is the list.
    // First where the field takes no write through its selection, then where it takes one and nothing comes of it.
    for writes in [false, true] {
      setUp()
      comboPage(["Inside cabin", "Suite"], holds: "Suite", listAfter: nil)
      mac.listed["combo"] = ["ChromeAXNodeId"]; mac.stealFocusOnFocus = false
      mac.selectionResult = writes ? .ok : .unsupported("no selection write"); mac.ignoresSelectionWrite = false
      draw("menu", rows: [(1, "Suite")])
      let e = refused("combo", "Suite")
      XCTAssertEqual(e?.extra["reason"] as? String, "options_unread", "\(writes)")
      XCTAssertEqual(e?.extra["closed"] as? Bool, false, "\(writes)")
      XCTAssertTrue(e?.detail.contains("a list that was showing in the page before the call holds \"Suite\"") == true, e?.detail ?? "")
      XCTAssertEqual(performed("menu.1"), 0, "\(mac.log)")
      XCTAssertTrue(mac.posted.isEmpty, "no key is typed")
      XCTAssertEqual(mac.values["combo"], "Suite")
    }
  }

  // MARK: a value that went in was typed

  func testAValueThatThePageRewritesWasTypedAndItsListIsRead() throws {
    // The page writes what is typed into its field in capitals. The value was written and the page heard it: the
    // field reads otherwise than before the write, though not as the text. So the text was typed. The list that
    // came up for it is read and the option is pressed, and no key follows the value.
    comboPage(["Inside cabin", "Suite"], completesTo: "SUITE")
    let r = try choose("combo", "Suite")
    XCTAssertEqual(r["chosen"] as? String, "Suite")
    XCTAssertEqual(r["list"] as? String, "position")
    XCTAssertEqual(r["filtered"] as? Bool, true)
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.1"), 1)
    XCTAssertEqual(mac.values["combo"], "Suite")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set ") }, ["set combo Suite"])
    XCTAssertTrue(mac.posted.isEmpty, "no key and no click")

    // Where the page lists nothing for it, the refusal says that the text went in, and what the field shows of it.
    setUp()
    comboPage(["Inside cabin", "Suite"], listAfter: nil, completesTo: "HAMMOCK")
    let e = refused("combo", "Hammock")
    XCTAssertEqual(e?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual(e?.extra["value_after"] as? String, "HAMMOCK")
    XCTAssertTrue(e?.detail.hasPrefix("no option matches \"Hammock\": the text went into the field, which shows \"HAMMOCK\", and the comboBox listed nothing for it.") == true,
                  e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAValueThatLeftTheFieldAsItWasIsNotCalledNothingTyped() {
    // The field holds other text, and the value written to it changes nothing the field shows: its page typed it
    // nowhere. Keys go into an empty field only, so none follow. The value was written all the same, and the
    // refusal says that, and not that nothing was typed.
    comboPage(["Inside cabin", "Suite"], holds: "Standard")
    mac.writesLandIn = { _ in nil }
    let e = refused("combo", "Suite")
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("set ") }, ["set combo Suite"])
    XCTAssertEqual(e?.detail, "the text was written to the field as a value, which the field did not show, and the field is not empty, so no keys were typed after it. "
                     + "Empty the field first (set_field with no text), then choose again. Nothing was chosen.")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["combo"], "Standard")
  }

  // MARK: a row that reads selected

  func testARowThatOnlyReadsSelectedUnderAControlThatDoesNotShowItIsPressed() throws {
    // The button shows a prompt, and its list marks the first row as selected as it comes up: that is where the
    // list starts, and nothing is chosen. The option is pressed like any other, and the button then shows it.
    buttonPage(["None", "Breakfast", "Full board"], shows: "Choose a meal", highlights: 0)
    let r = try choose("btn", "None")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.0"), 1)
    XCTAssertEqual(mac.nodes["btn"]?.label, "None")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertNil(r["rests_on"])

    // The same under a field that is empty: the row is pressed, and the page writes the option into the field.
    setUp()
    comboPage(["Inside cabin", "Outside cabin"], listOnPress: true, highlights: 0)
    let c = try choose("combo", "Inside cabin")
    XCTAssertEqual(c["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.0"), 1)
    XCTAssertEqual(mac.values["combo"], "Inside cabin")
    XCTAssertEqual(c["verified"] as? Bool, true)

    // A page that does nothing with the press: the row is pressed once, the list stays and the button shows its
    // prompt. That the row reads selected after the press says nothing, since it read so before it: the choice is
    // not read back, and the answer does not say that anything changed.
    setUp()
    buttonPage(["None", "Breakfast", "Full board"], shows: "Choose a meal", highlights: 0)
    let draws = mac.onPress
    mac.onPress = { e in if e != "menu.0" { draws?(e) } }
    let kept = try choose("btn", "None")
    XCTAssertEqual(kept["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.0"), 1)
    XCTAssertEqual(mac.nodes["btn"]?.label, "Choose a meal")
    XCTAssertEqual(mac.states["menu.0"]?.selected, true)
    XCTAssertEqual(kept["verified"] as? Bool, false, "the row read selected before the press as well")
    XCTAssertNotEqual(kept["effect"] as? String, "changed")

    // Where the button shows the option that its row marks, the option is the choice and is not pressed.
    setUp()
    buttonPage(["None", "Breakfast", "Full board"], shows: "Breakfast", highlights: 1)
    let shown = try choose("btn", "Breakfast")
    XCTAssertEqual(shown["delivery"] as? String, "none")
    XCTAssertEqual(shown["rests_on"] as? String, "control_shows")
    XCTAssertEqual(shown["verified"] as? Bool, true)
    XCTAssertNil(shown["already"], "the list had to be opened to see")
    XCTAssertEqual(performed("menu.1"), 0)
  }

  func testARowThatReadsSelectedInAListThatKeepsSeveralChoicesIsNotPressed() throws {
    // The list says that it keeps several choices. A row of it that reads selected is a choice, and a press on it
    // would take that choice out: it is not pressed, and the answer says what it rests on.
    extrasPage(["Bicycle", "Pet", "Late checkout"], on: [1], says: true)
    let r = try choose("btn", "Pet")
    XCTAssertEqual(r["delivery"] as? String, "none")
    XCTAssertEqual(r["rests_on"] as? String, "list_keeps_several")
    XCTAssertEqual(r["verified"] as? Bool, true)
    XCTAssertEqual(performed("menu.1"), 0)

    // The list does not say, and two of its rows read selected with nothing typed: one list has one highlight, so
    // these are choices. The row is not pressed.
    setUp()
    extrasPage(["Bicycle", "Pet", "Late checkout"], on: [0, 1], says: false)
    let two = try choose("btn", "Pet")
    XCTAssertEqual(two["delivery"] as? String, "none")
    XCTAssertEqual(two["rests_on"] as? String, "several_selected")
    XCTAssertEqual(performed("menu.1"), 0)

    // A row that is not selected is pressed there as anywhere, and reads selected after it.
    setUp()
    extrasPage(["Bicycle", "Pet", "Late checkout"], on: [0], says: true)
    let off = try choose("btn", "Pet")
    XCTAssertEqual(off["delivery"] as? String, "ax_press")
    XCTAssertEqual(off["verified"] as? Bool, true)
    XCTAssertNil(off["rests_on"])
    XCTAssertEqual(mac.states["menu.1"]?.selected, true)

    // After typed text too, where the list says it: the row that the text brought up reads selected, and is left.
    setUp()
    comboPage(["Bicycle", "Pet"], highlights: 1)
    mac.several["menu"] = true
    let typed = try choose("combo", "Pet")
    XCTAssertEqual(typed["delivery"] as? String, "none")
    XCTAssertEqual(typed["rests_on"] as? String, "list_keeps_several")
    XCTAssertEqual(typed["filtered"] as? Bool, true)
    XCTAssertEqual(performed("menu.1"), 0)

    // A grid is not asked. A browser on WebKit answers "several" for every grid whose page does not say otherwise,
    // so that is no word of the page's: the row that the text highlighted is pressed.
    setUp()
    comboPage(["Bicycle", "Pet"], highlights: 1, popupRole: "AXGrid")
    mac.several["menu"] = true
    let grid = try choose("combo", "Pet")
    XCTAssertEqual(grid["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.1"), 1)
  }

  func testWhatAListSaysIsAskedOfTheListThatHoldsTheRow() throws {
    /// The button names two lists, which both come up on its press: "menu" with the meals, whose first row reads
    /// selected as it comes up, and "diets" below it. A press on a meal writes it on the button and takes both away.
    func twoLists(dietsSay: Bool, dietOn: Bool) {
      buttonPage(["None", "Breakfast", "Full board"], shows: "Choose a meal", highlights: 0)
      if dietsSay { mac.several["diets"] = true }
      let draws = mac.onPress
      mac.onPress = { [unowned self] e in
        let wasUp = self.mac.parents["menu"] != nil
        draws?(e)
        if e == "btn", !wasUp {
          self.draw("diets", rows: [(0, "Vegetarian"), (1, "Halal")], at: 5)
          if dietOn { self.mac.states["diets.0"] = AXState(selected: true) }
          self.mac.linked["btn"] = ["menu", "diets"]
        }
        if e.hasPrefix("menu.") { self.take("diets"); self.mac.linked["btn"] = nil }
      }
    }

    // Another list of the button's says that it keeps several choices. That says nothing of a row of the meals: the
    // row that only reads selected is pressed.
    twoLists(dietsSay: true, dietOn: false)
    let r = try choose("btn", "None")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.0"), 1, "\(mac.log)")
    XCTAssertEqual(r["list"] as? String, "named")
    XCTAssertNil(r["rests_on"])
    XCTAssertEqual(mac.nodes["btn"]?.label, "None")

    // A row reads selected in each of the two lists. One list has one highlight, and these are two lists: the count
    // is of the rows of the list that holds the option, so the row is pressed.
    setUp()
    twoLists(dietsSay: false, dietOn: true)
    let two = try choose("btn", "None")
    XCTAssertEqual(two["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.0"), 1, "\(mac.log)")
    XCTAssertNil(two["rests_on"])

    // The list that holds the row says it: the row is a choice and is not pressed.
    setUp()
    twoLists(dietsSay: false, dietOn: false)
    mac.several["menu"] = true
    let own = try choose("btn", "None")
    XCTAssertEqual(own["delivery"] as? String, "none")
    XCTAssertEqual(own["rests_on"] as? String, "list_keeps_several")
    XCTAssertEqual(performed("menu.0"), 0)
  }

  func testASecondSelectedRowIsPressedWhereTheControlShowsAnotherOfItsOptions() throws {
    // A list of one choice marks two rows as it comes up: its choice, which the button shows, and the first row,
    // which is where the list starts. The button says which option is the choice, so the first row is not one: it
    // is pressed like any option, once, and the choice is read back from the button.
    buttonPage(["Inside cabin", "Outside cabin", "Suite"], shows: "Suite", highlights: 0)
    let draws = mac.onPress
    mac.onPress = { [unowned self] e in
      let wasUp = self.mac.parents["menu"] != nil
      draws?(e)
      if e == "btn", !wasUp { self.mac.states["menu.2"] = AXState(selected: true) }
    }
    let r = try choose("btn", "Inside cabin")
    XCTAssertEqual(r["delivery"] as? String, "ax_press")
    XCTAssertEqual(performed("menu.0"), 1, "\(mac.log)")
    XCTAssertNil(r["rests_on"])
    XCTAssertEqual(mac.nodes["btn"]?.label, "Inside cabin")
    XCTAssertEqual(r["verified"] as? Bool, true)

    // A list that keeps several choices and does not say so, under a button that shows the first of its two choices
    // alone. The other choice is pressed for the same reason, and the press takes its selection off: that was read,
    // so the refusal says it, and nothing is pressed a second time.
    setUp()
    extrasPage(["Bicycle", "Pet", "Late checkout"], on: [0, 1], says: false)
    mac.nodes["btn"]?.label = "Bicycle"
    let off = refused("btn", "Pet")
    XCTAssertEqual(off?.extra["reason"] as? String, "not_chosen")
    XCTAssertEqual(performed("menu.1"), 1, "\(mac.log)")
    XCTAssertEqual(mac.states["menu.1"]?.selected, false)
    XCTAssertEqual(mac.states["menu.0"]?.selected, true)
  }

  func testSeveralSelectedRowsAreChoicesWhereTheControlShowsNoneOfItsOptions() throws {
    // Two rows of the list read selected with nothing typed, the list does not say that it keeps several choices,
    // and the button shows a count, which is no row's text. One list has one highlight, so these are choices: the
    // row is not pressed, and the answer says what it rests on.
    extrasPage(["Bicycle", "Pet", "Late checkout"], on: [0, 1], says: false)
    mac.nodes["btn"]?.label = "2 chosen"
    let counted = try choose("btn", "Pet")
    XCTAssertEqual(counted["delivery"] as? String, "none")
    XCTAssertEqual(counted["rests_on"] as? String, "several_selected")
    XCTAssertEqual(counted["verified"] as? Bool, true)
    XCTAssertEqual(performed("menu.1"), 0)

    // The button shows both choices in one text. That text holds two rows' texts and is neither row's: it is what a
    // control of several choices shows, and the row is not pressed.
    setUp()
    extrasPage(["Bicycle", "Pet", "Late checkout"], on: [0, 1], says: false)
    mac.nodes["btn"]?.label = "Bicycle, Pet"
    let both = try choose("btn", "Pet")
    XCTAssertEqual(both["delivery"] as? String, "none")
    XCTAssertEqual(both["rests_on"] as? String, "several_selected")
    XCTAssertEqual(performed("menu.1"), 0)

    // The button shows only part of a row's text. A part is not the row: a name or a prompt may hold a row's words
    // by chance. The count decides, and the row is not pressed.
    setUp()
    extrasPage(["Bicycle", "Pet", "Late checkout"], on: [0, 1], says: false)
    mac.nodes["btn"]?.label = "Late"
    let part = try choose("btn", "Pet")
    XCTAssertEqual(part["delivery"] as? String, "none")
    XCTAssertEqual(part["rests_on"] as? String, "several_selected")
    XCTAssertEqual(performed("menu.1"), 0)

    // A field that shows nothing, whose list marks two rows as it comes up on a press: the same.
    setUp()
    comboPage(["Bicycle", "Pet", "Late checkout"], listOnPress: true, highlights: 0)
    let draws = mac.onPress
    mac.onPress = { [unowned self] e in
      let wasUp = self.mac.parents["menu"] != nil
      draws?(e)
      if e == "combo", !wasUp { self.mac.states["menu.1"] = AXState(selected: true) }
    }
    let empty = try choose("combo", "Pet")
    XCTAssertEqual(empty["delivery"] as? String, "none")
    XCTAssertEqual(empty["rests_on"] as? String, "several_selected")
    XCTAssertEqual(performed("menu.1"), 0)
  }

  func testAPressThatTookTheSelectionOffSaysSoAndIsNotSentAgain() {
    // A list that keeps several choices and does not say so, with one row selected and nothing else to go by: the
    // row is pressed like any option, and the press takes its selection off. That was read, so the refusal says
    // it, with what was sent, and nothing is pressed a second time.
    extrasPage(["Bicycle", "Pet", "Late checkout"], on: [1], says: false)
    let e = refused("btn", "Pet")
    XCTAssertEqual(e?.extra["reason"] as? String, "not_chosen")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(performed("menu.1"), 1, "\(mac.log)")
    XCTAssertEqual(mac.states["menu.1"]?.selected, false)
    XCTAssertTrue(e?.detail.hasPrefix("option \"Pet\" read as selected before the one step this call sent (ax_press), and reads as not selected after it: "
                                        + "the step took its selection off") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.hasSuffix("It was sent once and is not sent again.") == true, e?.detail ?? "")
    XCTAssertFalse(e?.detail.contains("may have been chosen") == true, e?.detail ?? "")
  }
}
