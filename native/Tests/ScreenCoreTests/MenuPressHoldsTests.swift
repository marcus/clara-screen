import CoreGraphics
import XCTest
@testable import ScreenCore

/// A menu item that an act presses is found by a search of the menu bar first: the item of a shortcut sent to an
/// app that is not in front, Select All, Edit > Paste. A slow menu bar takes seconds to search. What comes in that
/// time holds the press: the platform asks the act once more with the item found, right before it presses it
/// (Runner.beforeMenuPress). All strings are synthetic.
final class MenuPressHoldsTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Name", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 120, width: 200, height: 24))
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
  private func keys(_ s: String) throws -> JSON {
    try act(.keys, nil) { $0.keys = try! Keys.parseSequence(s) }
  }
  private func set(_ e: String, _ text: String, _ method: InputMethod = .auto) throws -> JSON {
    try act(.setValue, ref(e)) { $0.text = text; $0.method = method }
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private var keysPosted: String {
    mac.posted.compactMap { e -> String? in if case .key(let k) = e, k.down { return k.unicode }; return nil }.joined()
  }
  private var menuItemsPressed: [String] { mac.log.filter { $0.hasPrefix("menu ") } }

  /// What can come while the menu bar is searched, with the refusal that is its own. The last is the app's keyboard
  /// going to another of its windows, where a command of the menu bar and a paste would then act.
  private let interruptions: [(what: String, code: ErrorCode)] = [
    ("a stop", .stopped), ("the person's own key", .userActive), ("the end of the lease", .notLeased),
    ("the keyboard in another window", .needsForeground),
  ]
  private func interrupt(_ what: String) {
    switch what {
    case "a stop": _ = leases.stop(now: t0.addingTimeInterval(1))
    case "the person's own key": _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "key")
    case "the end of the lease": runner.now = { [unowned self] in self.t0.addingTimeInterval(61) }
    default: mac.keyWindow = 8
    }
  }

  // MARK: 1. a shortcut's menu item

  /// A shortcut sent to an app that is not in front is pressed as the menu item that has it. The press searches the
  /// bar for the item, and what comes while it searches holds the press. No key goes in the item's place.
  func testWhatComesWhileThePressSearchesTheBarHoldsAShortcutsMenuItem() throws {
    for (came, code) in interruptions {
      setUp()
      mac.menu = [(MenuShortcut(char: "S"), "File > Save")]
      mac.onMenuSearch = { [unowned self] in self.interrupt(came) }
      let e = error { try self.keys("cmd+s") }
      XCTAssertEqual(e?.code, code, came)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, came)
      XCTAssertNil(e?.extra["combos_sent"], came)
      XCTAssertEqual(mac.menuPresses, 1, "\(came): the press had begun, and was held with its item found")
      XCTAssertEqual(menuItemsPressed, [], came)
      XCTAssertTrue(mac.posted.isEmpty, "\(came): keys went in the item's place")
    }
    // With nothing coming the item is pressed.
    setUp()
    mac.menu = [(MenuShortcut(char: "S"), "File > Save")]
    XCTAssertEqual(try keys("cmd+s")["menu_item"] as? String, "File > Save")
    XCTAssertEqual(menuItemsPressed, ["menu File > Save"])
  }

  /// The second of two shortcuts is held the same way, and the refusal counts the one that went. A keyboard that
  /// went to another window after a shortcut went is the refusal an act gives for that (`focus_changed`), which
  /// does not ask for a retry in front: a retry would send the first shortcut again.
  func testAShortcutHeldAfterAnotherWentSaysThatOneWent() {
    for (came, code) in interruptions {
      setUp()
      mac.menu = [(MenuShortcut(char: "S"), "File > Save"), (MenuShortcut(char: "W"), "File > Close")]
      var searches = 0
      mac.onMenuSearch = { [unowned self] in
        searches += 1
        if searches == 2 { self.interrupt(came) }
      }
      let e = error { try self.keys("cmd+s cmd+w") }
      let keyboardLeft = code == .needsForeground
      XCTAssertEqual(e?.code, keyboardLeft ? .failed : code, came)
      if keyboardLeft { XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed", came) }
      XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1, came)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, came)
      XCTAssertEqual(e?.retryable, false, came)
      XCTAssertEqual(menuItemsPressed, ["menu File > Save"], "\(came): the Close was pressed")
      XCTAssertTrue(mac.posted.isEmpty, came)
    }
  }

  /// The lookup that goes before the press reads the menu bar too. What comes while it reads holds the act there:
  /// the bar is not searched a second time for an act that is held already.
  func testWhatComesWhileTheLookupReadsTheBarHoldsTheActBeforeThePressBegins() {
    for (came, code) in interruptions {
      setUp()
      mac.menu = [(MenuShortcut(char: "S"), "File > Save")]
      mac.onMenuLookup = { [unowned self] in self.interrupt(came) }
      let e = error { try self.keys("cmd+s") }
      XCTAssertEqual(e?.code, code, came)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, came)
      XCTAssertEqual(mac.menuReads, 1, came)
      XCTAssertEqual(mac.menuPresses, 0, "\(came): the bar was searched again for an act that was held")
      XCTAssertEqual(menuItemsPressed, [], came)
      XCTAssertTrue(mac.posted.isEmpty, came)
    }
  }

  /// A combination that no menu lists goes as key events once the lookup has said so. What comes while the lookup
  /// reads the bar holds those keys.
  func testWhatComesWhileTheLookupReadsTheBarHoldsTheKeysOfACombinationNoMenuLists() throws {
    // With nothing coming the keys go as events.
    XCTAssertEqual(try keys("cmd+j")["method_used"] as? String, "event")
    XCTAssertFalse(mac.posted.isEmpty)
    for (came, code) in interruptions {
      setUp()
      mac.onMenuLookup = { [unowned self] in self.interrupt(came) }
      let e = error { try self.keys("cmd+j") }
      XCTAssertEqual(e?.code, code, came)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, came)
      XCTAssertEqual(mac.menuReads, 1, came)
      XCTAssertTrue(mac.posted.isEmpty, "\(came): the keys went")
    }
  }

  // MARK: 2. Select All

  /// The keyboard way of a value selects what the field holds with the app's Select All. What comes while that item
  /// is searched for holds it, and the keys that would have typed over the selection.
  func testWhatComesWhileSelectAllIsSearchedForHoldsItAndTheKeys() {
    for (came, code) in interruptions {
      setUp()
      mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")]
      mac.values = ["field": "Ferry ticket"]
      mac.focused = "field"
      mac.onMenuSearch = { [unowned self] in self.interrupt(came) }
      let e = error { try self.set("field", "Window seat", .event) }
      XCTAssertEqual(e?.code, code, came)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, came)
      XCTAssertNil(e?.extra["combos_sent"], "\(came): the Select All counts as one that went")
      XCTAssertEqual(mac.menuPresses, 1, came)
      XCTAssertEqual(menuItemsPressed, [], came)
      XCTAssertEqual(keysPosted, "", came)
      XCTAssertEqual(mac.values["field"], "Ferry ticket", came)
    }
  }

  // MARK: 3. Edit > Paste

  /// A `type` pastes a text that holds an @. The platform stages the text and searches the bar for Edit > Paste, up
  /// to three times. What comes in that time holds the press: nothing is pasted, the pasteboard is put back, the
  /// refusal says how that went, and no key goes in the paste's place.
  func testWhatComesWhileEditPasteIsSearchedForHoldsThePasteOfATypedText() {
    for (came, code) in interruptions {
      setUp()
      mac.values = ["field": ""]
      mac.focused = "field"
      mac.pasteRestoration = "restored"
      var pasted = false
      mac.onPaste = { [unowned self] text in pasted = true; self.mac.values["field"] = text; return "Edit > Paste" }
      mac.onPasteSearch = { [unowned self] in self.interrupt(came) }
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "ada@example.test" } }
      XCTAssertEqual(e?.code, code, came)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, came)
      XCTAssertEqual(e?.extra["restoration"] as? String, "restored", came)
      XCTAssertFalse(pasted, "\(came): Edit > Paste was pressed")
      XCTAssertEqual(mac.pastesPutBack, 1, "\(came): the pasteboard was not put back")
      XCTAssertTrue(mac.posted.isEmpty, "\(came): keys went in the paste's place")
      XCTAssertEqual(mac.values["field"], "", came)
    }
    // With nothing coming the text is pasted.
    setUp()
    mac.values = ["field": ""]
    mac.focused = "field"
    mac.onPaste = { [unowned self] text in self.mac.values["field"] = text; return "Edit > Paste" }
    XCTAssertEqual(try act(.type, ref("field")) { $0.text = "ada@example.test" }["menu_item"] as? String, "Edit > Paste")
    XCTAssertEqual(mac.values["field"], "ada@example.test")
    XCTAssertEqual(mac.pastesPutBack, 0)
  }

  /// With the window in front a stop that comes while Edit > Paste is searched for holds the paste too.
  func testAStopThatComesWhileEditPasteIsSearchedForHoldsThePasteInFront() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    mac.values = ["field": ""]
    mac.focused = "field"
    var pasted = false
    mac.onPaste = { [unowned self] text in pasted = true; self.mac.values["field"] = text; return "Edit > Paste" }
    mac.onPasteSearch = { [unowned self] in self.interrupt("a stop") }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "ada@example.test"; $0.method = .foreground } }
    XCTAssertEqual(e?.code, .stopped)
    XCTAssertFalse(pasted, "Edit > Paste was pressed")
    XCTAssertEqual(mac.pastesPutBack, 1)
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(mac.values["field"], "")
  }

  /// The keyboard way of a value pastes under method auto. What comes while Edit > Paste is searched for holds that
  /// paste as well, and the refusal says that a write of the value went before it.
  func testWhatComesWhileEditPasteIsSearchedForHoldsThePasteOfAValue() {
    for (came, code) in interruptions {
      setUp()
      mac.ignoreSetValue = true           // the field answers ok to a value and keeps what it held
      mac.values = ["field": ""]
      mac.focused = "field"
      var pasted = false
      mac.onPaste = { [unowned self] text in pasted = true; self.mac.values["field"] = text; return "Edit > Paste" }
      mac.onPasteSearch = { [unowned self] in self.interrupt(came) }
      let e = error { try self.set("field", "Window seat") }
      XCTAssertEqual(e?.code, code, came)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(came): a write of the value went before the paste")
      XCTAssertEqual(e?.retryable, false, came)
      XCTAssertFalse(pasted, "\(came): Edit > Paste was pressed")
      XCTAssertEqual(mac.pastesPutBack, 1, "\(came): the pasteboard was not put back")
      XCTAssertTrue(mac.posted.isEmpty, "\(came): keys went in the paste's place")
      XCTAssertEqual(mac.values["field"], "", came)
    }
  }
}
