import CoreGraphics
import XCTest
@testable import ScreenCore

/// A key combination that the Mac would take as a shortcut of its own is not posted in front
/// (Runner.holdTheMacsShortcut). The rule itself, and how the Mac's list is read, is in SystemShortcutsTests. The
/// fake Mac has the usual shortcuts switched on (`usualShortcuts`) unless a test gives it another list.
final class FrontShortcutTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Timetable", title: "Sailings", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    let clara = Agent(name: "clara", colour: "#0a0")
    try! leases.set(Lease(id: "L", agent: clara, window: 7, expires: t0.addingTimeInterval(60)))
    try! leases.set(Lease(id: "F", agent: clara, window: nil, expires: t0.addingTimeInterval(60)))
  }

  private func act(_ op: ActOp, _ target: Target? = nil, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  private func keys(_ written: String, _ method: InputMethod = .foreground) throws -> JSON {
    try act(.keys) { $0.keys = try! Keys.parseSequence(written); $0.method = method }
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func refusal(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private var keysDown: [UInt16] { mac.posted.compactMap { if case .key(let k) = $0, k.down { return k.keyCode }; return nil } }
  private func code(_ key: String) -> UInt16 { try! Keys.parseCombo(key).keyCode }
  private var cameForward: Bool { mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") } }

  /// Refused before the window comes forward, before the cursor moves and before any key goes: the combination is
  /// the Mac's, so the same call would be refused again.
  func testACombinationOfTheMacsIsRefusedInFrontBeforeAnythingMoves() {
    for written in ["ctrl+f2", "ctrl+f3", "ctrl+f8", "ctrl+up", "cmd+shift+3", "cmd+space", "fn+q", "fn+ctrl+f2", "cmd+tab", "cmd+shift+tab"] {
      setUp()
      let e = refusal { try self.keys(written) }
      XCTAssertEqual(e?.code, .badRequest, written)
      XCTAssertEqual(e?.extra["reason"] as? String, "system_shortcut", written)
      XCTAssertEqual(e?.retryable, false, written)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, written)
      XCTAssertEqual(e?.detail.contains("it is the Mac's and not Timetable's"), true, "\(written): \(e?.detail ?? "")")
      XCTAssertTrue(mac.posted.isEmpty, "\(written): no event went out")
      XCTAssertFalse(cameForward, "\(written): \(mac.log)")
      XCTAssertTrue(mac.glides.isEmpty, "\(written): the cursor stayed where it was")
      XCTAssertEqual(mac.front, 100, written)
    }
  }

  /// A key that is posted to the window from behind does not pass the place where the Mac matches its shortcuts:
  /// it is not held, and the list is not read for it.
  func testTheSameCombinationGoesToTheWindowFromBehind() throws {
    let r = try keys("ctrl+f2", .event)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(keysDown.last, code("f2"))
    XCTAssertEqual(Set(mac.log.filter { $0.hasSuffix("event") }), ["event"], "posted to the window, not in front")
    XCTAssertEqual(mac.shortcutReads, 0)
    XCTAssertEqual(mac.front, 100)
  }

  /// A combination that is none of the Mac's goes in front as before.
  func testACombinationThatIsNotTheMacsGoesInFront() throws {
    _ = try keys("cmd+s")
    XCTAssertEqual(keysDown, [Modifier.cmd.keyCode, code("s")])
    XCTAssertEqual(Set(mac.log.filter { $0.hasSuffix("event") }), ["fg-event"])
    XCTAssertTrue(cameForward)
  }

  /// One of the Mac's anywhere in a sequence means that no key of the sequence goes, and the refusal says which.
  func testOneOfTheMacsInASequenceMeansThatNoKeyOfItGoes() {
    let e = refusal { try self.keys("x ctrl+f2 return") }
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertEqual(e?.extra["reason"] as? String, "system_shortcut")
    XCTAssertEqual(e?.extra["index"] as? Int, 1)
    XCTAssertEqual(e?.extra["count"] as? Int, 3)
    XCTAssertEqual(e?.extra["sent"] as? Int, 0)
    XCTAssertEqual(e?.detail.hasSuffix(" (key 2 of 3); nothing was sent"), true, e?.detail ?? "")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertTrue(mac.posted.isEmpty, "the x before it did not go either")
    XCTAssertFalse(cameForward, "\(mac.log)")
  }

  /// A list that could not be read, or that gave nothing to go by, is not a Mac with no shortcuts. What the Mac
  /// could take is not sent: to be tried again where the read failed, and not where the list was read and would say
  /// the same again. The refusal names the way on either way. What makes text or moves in it goes.
  func testWithTheListUnreadWhatTheMacCouldTakeIsNotSentInFront() throws {
    let lists: [(list: [SystemShortcuts.Entry]?, again: Bool)] = [
      (nil, true), ([], false), ([SystemShortcuts.Entry(keyCode: nil, modifiers: nil, enabled: true)], false),
    ]
    for (n, c) in lists.enumerated() {
      for written in ["cmd+s", "ctrl+a", "opt+x", "f5", "x cmd+s"] {
        setUp(); mac.shortcutList = c.list
        let e = refusal { try self.keys(written) }
        XCTAssertEqual(e?.code, .failed, "list \(n), \(written)")
        XCTAssertEqual(e?.extra["reason"] as? String, "shortcuts_unread", "list \(n), \(written)")
        XCTAssertEqual(e?.retryable, c.again, "list \(n), \(written): only a read that failed may go better the next time")
        XCTAssertEqual(e?.detail.contains("Method event posts keys to the window itself"), true, "list \(n), \(written): \(e?.detail ?? "")")
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "list \(n), \(written)")
        XCTAssertTrue(mac.posted.isEmpty, "list \(n), \(written)")
        XCTAssertFalse(cameForward, "list \(n), \(written)")
      }
      setUp(); mac.shortcutList = c.list
      _ = try keys("x shift+a return tab left delete escape")
      XCTAssertEqual(keysDown.filter { $0 != Modifier.shift.keyCode }.count, 7, "list \(n): what makes text or moves in it goes")
      XCTAssertEqual(Set(mac.log.filter { $0.hasSuffix("event") }), ["fg-event"], "list \(n)")
    }
  }

  /// One entry that names no key does not hold back the keys an app takes itself: it is passed over, and the rest
  /// of the list stands. And a key with no modifier goes in front whatever an entry says of it.
  func testAnOddEntryDoesNotHoldBackAnAppsOwnKeys() throws {
    let keyless = SystemShortcuts.Entry(keyCode: nil, modifiers: nil, enabled: true)
    let bare = SystemShortcuts.Entry(keyCode: Int(code("a")), modifiers: 0, enabled: true)
    for written in ["cmd+a", "cmd+c", "cmd+v", "cmd+s", "cmd+z"] {
      setUp(); mac.shortcutList = usualShortcuts + [keyless, bare]
      _ = try keys(written)
      XCTAssertEqual(keysDown, [Modifier.cmd.keyCode, code(String(written.last!))], written)
      XCTAssertEqual(Set(mac.log.filter { $0.hasSuffix("event") }), ["fg-event"], written)
    }
    setUp(); mac.shortcutList = usualShortcuts + [keyless, bare]
    _ = try keys("a space up return")
    XCTAssertEqual(keysDown, [code("a"), code("space"), code("up"), code("return")], "a key with no modifier goes whatever the list says")
    setUp(); mac.shortcutList = usualShortcuts + [keyless, bare]
    XCTAssertEqual(refusal { try self.keys("ctrl+f2") }?.extra["reason"] as? String, "system_shortcut", "the rest of the list stands")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// A key whose entry does not say its modifiers is not sent in front with any: the list was read and would say
  /// the same again, so the refusal is not one to send again, and it names the way on. The key by itself goes.
  func testAKeyWhoseEntryDoesNotSayItsModifiersIsNotSentInFrontWithAny() throws {
    let unsaid = SystemShortcuts.Entry(keyCode: Int(code("k")), modifiers: nil, enabled: true)
    for written in ["cmd+k", "ctrl+shift+k", "x cmd+k"] {
      setUp(); mac.shortcutList = usualShortcuts + [unsaid]
      let e = refusal { try self.keys(written) }
      XCTAssertEqual(e?.code, .failed, written)
      XCTAssertEqual(e?.extra["reason"] as? String, "shortcuts_unread", written)
      XCTAssertEqual(e?.retryable, false, written)
      XCTAssertEqual(e?.detail.hasPrefix("the Mac's list of its own shortcuts was read and does not say whether"), true, "\(written): \(e?.detail ?? "")")
      XCTAssertEqual(e?.detail.contains("Method event posts keys to the window itself"), true, "\(written): \(e?.detail ?? "")")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, written)
      XCTAssertTrue(mac.posted.isEmpty, written)
      XCTAssertFalse(cameForward, written)
    }
    setUp(); mac.shortcutList = usualShortcuts + [unsaid]
    _ = try keys("k cmd+j")
    XCTAssertEqual(keysDown, [code("k"), Modifier.cmd.keyCode, code("j")])
    // From behind the key is posted to the window, where the Mac matches no shortcut: the way the refusal names.
    setUp(); mac.shortcutList = usualShortcuts + [unsaid]
    _ = try keys("cmd+k", .event)
    XCTAssertEqual(keysDown.last, code("k"))
    XCTAssertEqual(mac.shortcutReads, 0)
  }

  /// The list is read once for an act, before its first key in front, and looked up for the keys after it.
  func testTheListIsReadOnceForAnAct() throws {
    _ = try keys("x y z return")
    XCTAssertEqual(mac.shortcutReads, 1)
    _ = try keys("cmd+s")
    XCTAssertEqual(mac.shortcutReads, 2, "and again for the next act: a shortcut can have been set since")
    _ = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }
    XCTAssertEqual(mac.shortcutReads, 2, "a click sends no key")
  }

  /// A combination an act makes itself is asked for where it is sent. A value that is not settable goes by keys in
  /// front, and where no menu lists Select All its key is sent: not where that key is one of the Mac's, and not
  /// where the list could not be read.
  func testACombinationAnActMakesItselfIsAskedForToo() {
    func unsettable(_ list: [SystemShortcuts.Entry]?) -> ScreenError? {
      setUp()
      mac.values["field"] = "Ferry ticket"
      mac.focused = "field"
      mac.setResult = .unsupported("AXValue is not settable")
      mac.shortcutList = list
      return refusal { try self.act(.setValue, self.ref("field")) { $0.text = "Pier 9"; $0.method = .foreground } }
    }
    let taken = unsettable([shortcutEntry("cmd+a")])
    XCTAssertEqual(taken?.code, .badRequest)
    XCTAssertEqual(taken?.extra["reason"] as? String, "system_shortcut")
    XCTAssertTrue(keysDown.isEmpty, "Select All did not go as a key, and nothing was typed after it")
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
    XCTAssertEqual(mac.shortcutReads, 1)

    let unread = unsettable(nil)
    XCTAssertEqual(unread?.code, .failed)
    XCTAssertEqual(unread?.extra["reason"] as? String, "shortcuts_unread")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
  }
}

/// Keys and acts at a point never reach the Apple menu (AppleMenu, Runner.holdKeysForAppleMenu and
/// Runner.holdPointerForAppleMenu). A timetable app's window, the bar's own window as system chrome, and the app's
/// menu bar as accessibility has it: the Apple menu first, then File, each with a menu of one command. Every label
/// is made up.
final class AppleMenuInputTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let clara = Agent(name: "clara", colour: "#0a0")

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Timetable", title: "Sailings", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.windows[30] = WindowInfo(id: 30, pid: 439, bundle: "", app: "Window Server", title: "Menubar", frame: CGRect(x: 0, y: 0, width: 1440, height: 30), systemChrome: true)
    mac.chrome = [30]
    mac.apps[200] = ("Timetable", "com.example.target")
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Search", value: "", frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    bar(of: 200)
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: clara, window: 7, expires: t0.addingTimeInterval(60)))
    try! leases.set(Lease(id: "M", agent: clara, window: 30, expires: t0.addingTimeInterval(60)))
    try! leases.set(Lease(id: "F", agent: clara, window: nil, expires: t0.addingTimeInterval(60)))
  }

  /// The menu bar of app `pid`, with its menus closed: a closed menu and its items have no size. What the app has
  /// under a point is told by the frames, the deepest element first.
  private func bar(of pid: Int32) {
    mac.nodes["bar"] = NodeInfo(role: "AXMenuBar", frame: CGRect(x: 0, y: 0, width: 1440, height: 30))
    mac.nodes["apple"] = NodeInfo(role: "AXMenuBarItem", label: "Apple", actions: ["AXPress"], frame: CGRect(x: 0, y: 0, width: 40, height: 30))
    mac.nodes["apple.menu"] = NodeInfo(role: "AXMenu", frame: .zero)
    mac.nodes["apple.restart"] = NodeInfo(role: "AXMenuItem", label: "Restart…", actions: ["AXPress"], frame: .zero)
    mac.nodes["file"] = NodeInfo(role: "AXMenuBarItem", label: "File", actions: ["AXPress"], frame: CGRect(x: 40, y: 0, width: 40, height: 30))
    mac.nodes["file.menu"] = NodeInfo(role: "AXMenu", frame: .zero)
    mac.nodes["file.close"] = NodeInfo(role: "AXMenuItem", label: "Close", actions: ["AXPress"], frame: .zero)
    for (child, parent) in [("apple", "bar"), ("apple.menu", "apple"), ("apple.restart", "apple.menu"),
                            ("file", "bar"), ("file.menu", "file"), ("file.close", "file.menu")] {
      mac.parents[child] = parent
    }
    mac.barFirst[pid] = "apple"
    mac.underPoint[pid] = { [unowned self] p in
      ["apple.restart", "file.close", "apple.menu", "file.menu", "apple", "file"].first { self.mac.nodes[$0]?.frame?.contains(p) == true }
    }
  }
  /// The Apple menu open: it lies over the left of the timetable's window, its command over the middle of the
  /// window's first field.
  private func openAppleMenu() {
    mac.nodes["apple.menu"]!.frame = CGRect(x: 0, y: 30, width: 260, height: 300)
    mac.nodes["apple.restart"]!.frame = CGRect(x: 0, y: 200, width: 260, height: 22)
  }
  /// What says that the Apple menu is open or has the keyboard, each on its own.
  private var signs: [(name: String, set: () -> Void)] {
    [("the first item of the bar is selected", { self.mac.nodes["apple"]!.selected = true }),
     ("a menu under it is open", { self.openAppleMenu() }),
     ("the app names the item as its keyboard focus", { self.mac.focused = "apple" }),
     ("the app names a command of its menu as its keyboard focus", { self.mac.focused = "apple.restart" })]
  }

  private func act(_ op: ActOp, _ target: Target? = nil, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  private func keys(_ written: String, _ method: InputMethod) throws -> JSON {
    try act(.keys) { $0.keys = try! Keys.parseSequence(written); $0.method = method }
  }
  private func click(_ x: Double, _ y: Double, _ method: InputMethod) throws -> JSON {
    try act(.click, .point(CGPoint(x: x, y: y))) { $0.method = method }
  }
  /// A click in the bar's own window, where a point is on a title of the menu bar.
  private func barClick(_ x: Double, _ method: InputMethod) throws -> JSON {
    var a = ActRequest(op: .click, window: 30); a.lease = "M"; a.target = .point(CGPoint(x: x, y: 15)); a.method = method
    return try sentChecked(runner, mac, a)
  }
  private func drag(from: CGPoint, to: CGPoint, via: [CGPoint] = []) throws -> JSON {
    try act(.drag, .point(from)) { $0.to = .point(to); $0.waypoints = via.map { .point($0) }; $0.method = .foreground }
  }
  /// One step of the live pointer in the bar's own window.
  private func step(_ x: Double, left: Bool = false, scroll: Int = 0) throws -> JSON {
    try runner.pointerStep(lease: "F", window: 30, x: x, y: 15, left: left, right: false, scrollDY: scroll)
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func refusal(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private var keysDown: [UInt16] { mac.posted.compactMap { if case .key(let k) = $0, k.down { return k.keyCode }; return nil } }
  private func code(_ key: String) -> UInt16 { try! Keys.parseCombo(key).keyCode }
  private var mice: [(kind: MouseKind, at: CGPoint)] {
    mac.posted.compactMap { if case let .mouse(kind, _, global, _, _, _) = $0 { return (kind, global) }; return nil }
  }
  private var mouseDowns: Int { mice.filter { $0.kind == .down }.count }
  private var pressed: Bool { mac.log.contains { $0.hasPrefix("perform") } }
  private let methods: [InputMethod] = [.auto, .event, .foreground]

  // MARK: keys

  /// In front the keys go wherever the keyboard is. While that is the Apple menu, or the menu is open, the one key
  /// that goes is Escape, which closes it.
  func testInFrontOnlyEscapeGoesWhileTheAppleMenuIsOpenOrHasTheKeyboard() throws {
    for sign in signs {
      for written in ["return", "down", "x", "space", "cmd+s", "shift+escape"] {
        setUp(); sign.set()
        let e = refusal { try self.keys(written, .foreground) }
        XCTAssertEqual(e?.code, .badRequest, "\(sign.name), \(written)")
        XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", "\(sign.name), \(written)")
        XCTAssertEqual(e?.retryable, false, "\(sign.name), \(written)")
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(sign.name), \(written)")
        XCTAssertEqual(e?.detail, "the Apple menu is open, or the keyboard is in it. It is the Mac's, not Timetable's (Restart, Shut Down, Log Out): "
                         + "while it is so, no key is sent in front but Escape, which closes it", "\(sign.name), \(written)")
        XCTAssertTrue(keysDown.isEmpty, "\(sign.name), \(written)")
      }
      setUp(); sign.set()
      let typed = refusal { try self.act(.type) { $0.text = "port"; $0.method = .foreground } }
      XCTAssertEqual(typed?.extra["reason"] as? String, "apple_menu", sign.name)
      XCTAssertEqual(typed?.extra["input_sent"] as? Bool, false, sign.name)
      XCTAssertTrue(keysDown.isEmpty, sign.name)

      setUp(); sign.set()
      _ = try keys("escape", .foreground)
      XCTAssertEqual(keysDown, [Keys.escape], "\(sign.name): Escape goes")
    }
  }

  /// Behind, keys go to the window's app. While its Apple menu is open or has the keyboard the person is in that
  /// menu, and no key at all goes to the app: not Escape either, and not a shortcut by its menu command.
  func testBehindNoKeyAtAllGoesToAnAppWhoseAppleMenuIsOpenOrHasTheKeyboard() throws {
    for sign in signs {
      for method in [InputMethod.auto, .event] {
        for written in ["return", "escape", "x", "cmd+j"] {
          setUp(); sign.set()
          let e = refusal { try self.keys(written, method) }
          XCTAssertEqual(e?.code, .badRequest, "\(sign.name), \(method), \(written)")
          XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", "\(sign.name), \(method), \(written)")
          XCTAssertEqual(e?.retryable, false, "\(sign.name), \(method), \(written)")
          XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(sign.name), \(method), \(written)")
          XCTAssertEqual(e?.detail, "the Apple menu of Timetable is open, or the keyboard is in it. It is the Mac's, not Timetable's (Restart, Shut Down, Log Out): "
                           + "while it is so, no key is sent to Timetable, since the person may be in that menu. Escape with method foreground closes it",
                         "\(sign.name), \(method), \(written)")
          XCTAssertTrue(mac.posted.isEmpty, "\(sign.name), \(method), \(written)")
          XCTAssertEqual(mac.menuReads, 0, "\(sign.name), \(method), \(written): its menu bar is not searched for the shortcut either")
        }
        setUp(); sign.set()
        let typed = refusal { try self.act(.type) { $0.text = "port"; $0.method = method } }
        XCTAssertEqual(typed?.extra["reason"] as? String, "apple_menu", "\(sign.name), \(method)")
        XCTAssertTrue(mac.posted.isEmpty, "\(sign.name), \(method)")
      }
    }
    // The Apple menu of another app is not the window's app's: behind, that app answers for itself.
    setUp()
    mac.nodes["notes.apple"] = NodeInfo(role: "AXMenuBarItem", label: "Apple", selected: true)
    mac.barFirst[100] = "notes.apple"
    _ = try keys("return", .auto)
    XCTAssertEqual(keysDown, [code("return")])
    XCTAssertEqual(mac.barAsked, [200], "the window's app alone")
  }

  /// Escape behind is an accessibility cancel where the app has a menu open. Not where that is the Apple menu: the
  /// person is in it.
  func testEscapeBehindDoesNotCancelTheAppleMenu() throws {
    openAppleMenu()
    mac.openMenuElement = "apple.menu"
    let e = refusal { try self.keys("escape", .auto) }
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertFalse(pressed, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    // Another menu of the app's is cancelled as ever.
    setUp()
    mac.nodes["context"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"], frame: CGRect(x: 140, y: 180, width: 160, height: 90))
    mac.openMenuElement = "context"
    let r = try keys("escape", .auto)
    XCTAssertEqual(r["method_used"] as? String, "ax_cancel")
    XCTAssertTrue(mac.log.contains("perform context AXCancel"), "\(mac.log)")
  }

  /// Another menu of the bar is the app's own: with it open and the keyboard in it, keys go as ever.
  func testAnotherMenuOfTheBarTakesKeysAsEver() throws {
    for method in methods {
      setUp()
      mac.nodes["file"]!.selected = true
      mac.nodes["file.menu"]!.frame = CGRect(x: 40, y: 30, width: 220, height: 300)
      mac.nodes["file.close"]!.frame = CGRect(x: 40, y: 200, width: 220, height: 22)
      mac.focused = "file.close"
      _ = try keys("down", method)
      XCTAssertEqual(keysDown, [code("down")], "\(method)")
    }
  }

  /// A look that is not answered is not an item that is not selected: no key goes, in front or behind, and the same
  /// call may be sent again. Escape in front needs no look.
  func testALookAtTheBarThatIsNotAnsweredSendsNoKey() throws {
    let silences: [(name: String, set: () -> Void)] = [
      ("the app does not answer for its menu bar", { self.mac.barSilent = [200] }),
      ("the first item does not answer for itself", { self.mac.liveReadOverride["apple"] = .unresponsive }),
      ("the first item is gone", { self.mac.liveReadOverride["apple"] = .gone }),
    ]
    for silence in silences {
      for method in methods {
        setUp(); silence.set()
        let e = refusal { try self.keys("return", method) }
        XCTAssertEqual(e?.code, .failed, "\(silence.name), \(method)")
        XCTAssertEqual(e?.extra["reason"] as? String, "menu_unknown", "\(silence.name), \(method)")
        XCTAssertEqual(e?.retryable, true, "\(silence.name), \(method)")
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(silence.name), \(method)")
        XCTAssertEqual(e?.detail, "Timetable did not answer how the first item of its menu bar stands, so whether the keyboard is in the Apple menu "
                         + "is not known and the keys were not sent; the app may be busy, so send the call again", "\(silence.name), \(method)")
        XCTAssertTrue(keysDown.isEmpty, "\(silence.name), \(method)")
      }
      setUp(); silence.set()
      _ = try keys("escape", .foreground)
      XCTAssertEqual(keysDown, [Keys.escape], silence.name)
    }
    // An app that does not say where its keyboard is has still said how its first item stands.
    setUp(); mac.focusUnread = true
    _ = try keys("return", .foreground)
    XCTAssertEqual(keysDown, [code("return")])

    // Nor is the bar on screen taken for the window's app's own where its owner could not be read.
    setUp(); mac.barOwnerUnread = true
    let ownerless = refusal { try self.keys("return", .foreground) }
    XCTAssertEqual(ownerless?.code, .failed)
    XCTAssertEqual(ownerless?.extra["reason"] as? String, "menu_unknown")
    XCTAssertEqual(ownerless?.retryable, true)
    XCTAssertEqual(ownerless?.detail, "which app's menu bar is on screen could not be read, so whether the keyboard is in the Apple menu is not known and the keys were not sent; send the call again")
    XCTAssertTrue(keysDown.isEmpty)
    // Behind, the keys go to the window's app whoever has the bar, so its owner is not asked for.
    setUp(); mac.barOwnerUnread = true
    _ = try keys("return", .auto)
    XCTAssertEqual(keysDown, [code("return")])
  }

  /// In front the keys go wherever the keyboard is, so the app whose menu bar is on screen is asked as well as the
  /// window's: an app with no menu bar of its own can be in front under another app's bar. That app is asked and
  /// not named: the caller was let into the window's app and into no other.
  func testInFrontTheAppWhoseMenuBarIsOnScreenIsAskedToo() throws {
    func underAnotherBar() {
      setUp()
      mac.barFirst = [100: "apple"]   // the timetable names no menu bar, and the bar on screen is another app's
      mac.barOwner = 100
      mac.apps[100] = ("Logbook", "com.example.logbook")
    }
    underAnotherBar(); mac.nodes["apple"]!.selected = true
    let held = refusal { try self.keys("return", .foreground) }
    XCTAssertEqual(held?.extra["reason"] as? String, "apple_menu")
    XCTAssertEqual(mac.barAsked, [200, 100])
    XCTAssertTrue(keysDown.isEmpty)

    underAnotherBar(); mac.barSilent = [100]
    let unread = refusal { try self.keys("return", .foreground) }
    XCTAssertEqual(unread?.extra["reason"] as? String, "menu_unknown")
    XCTAssertEqual(unread?.detail.hasPrefix("the app whose menu bar is on screen did not answer how the first item of its menu bar stands"), true, unread?.detail ?? "")
    XCTAssertEqual(unread?.detail.contains("Logbook"), false, "an app the caller was not let into is not named")
    XCTAssertTrue(keysDown.isEmpty)

    // With that bar as it should be, the key goes.
    underAnotherBar()
    _ = try keys("return", .foreground)
    XCTAssertEqual(keysDown, [code("return")])
  }

  /// Text is looked at before its first character and at every look after it: the keys that follow the moment the
  /// menu took the keyboard do not go, and the refusal says how many went.
  func testTypingStopsAtTheNextLookOnceTheAppleMenuHasTheKeyboard() {
    for method in methods {
      setUp()
      var downs = 0
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down else { return }
        downs += 1
        if downs == 3 { self.mac.nodes["apple"]!.selected = true }
      }
      let e = refusal { try self.act(.type) { $0.text = "a ferry to the far pier"; $0.method = method } }
      XCTAssertEqual(e?.code, .badRequest, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", "\(method)")
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, 8, "\(method): up to the next look")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(e?.detail.hasSuffix("; 8 characters went before, so read the window before sending the rest"), true, "\(method): \(e?.detail ?? "")")
      XCTAssertEqual(downs, 8, "\(method)")
    }
  }

  /// The same for a sequence of keys, which is looked at before every combination.
  func testAKeySequenceStopsWhereTheAppleMenuTookTheKeyboard() {
    for method in methods {
      setUp()
      mac.onPost = { [unowned self] e in if case .key(let k) = e, !k.down { self.mac.nodes["apple"]!.selected = true } }
      let e = refusal { try self.keys("x return", method) }
      XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", "\(method)")
      XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1, "\(method)")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(method)")
      XCTAssertEqual(e?.detail.hasSuffix("; 1 key combination went before, so read the window before sending the rest"), true, "\(method): \(e?.detail ?? "")")
      XCTAssertEqual(keysDown, [code("x")], "\(method)")
    }
  }

  /// A click on a ref in a page can go as the control's key, with the keyboard written to the control first. Not
  /// while the app's Apple menu has the keyboard: the click ends there, before the focus is written.
  func testTheKeyOfAClickInAPageIsHeldBackToo() throws {
    func page() {
      setUp()
      mac.nodes["page"] = NodeInfo(role: "AXWebArea", actions: ["AXPress"], frame: CGRect(x: 100, y: 150, width: 600, height: 350))
      mac.nodes["port"] = NodeInfo(role: "AXComboBox", label: "Port", actions: ["AXPress"], frame: CGRect(x: 150, y: 280, width: 200, height: 24))
      mac.nodes["book"] = NodeInfo(role: "AXButton", label: "Book", actions: ["AXPress"], frame: CGRect(x: 150, y: 320, width: 60, height: 24))
      mac.parents["port"] = "page"; mac.parents["book"] = "page"
      mac.webArea = ["port", "book"]
      mac.states["port"] = AXState(expanded: false); mac.states["book"] = AXState(expanded: false)
      mac.listed["port"] = ["AXExpanded"]
      let still = [UInt8](repeating: 10, count: 64)
      mac.picture = (still, still)
      // The browser is in front with the keyboard on another control of the page. The picker opens on Down.
      mac.front = 200; mac.focused = "book"
      mac.onFocus = { [unowned self] e in self.mac.focused = e }
      mac.onPost = { [unowned self] e in if case .key(let k) = e, k.down, k.keyCode == 125 { self.mac.states["port"]!.expanded = true } }
    }
    page()
    let r = try act(.click, ref("port"))
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(keysDown, [125], "Down for a combo box, as ever")

    page(); mac.nodes["apple"]!.selected = true
    let e = refusal { try self.act(.click, self.ref("port")) }
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"), "the keyboard was not moved for a key that does not go: \(mac.log)")
  }

  // MARK: the words of the refusals

  func testTheRefusalsForTheBarsOwnWindowNameNoApp() {
    let barWindow = mac.windows[30]!
    XCTAssertEqual(AppleMenu.keysHeld(barWindow, foreground: false, Delivery()).detail,
                   "the Apple menu is open, or the keyboard is in it. It is the Mac's and no app's (Restart, Shut Down, Log Out): "
                     + "while it is so, no key is sent here, since the person may be in that menu. Escape with method foreground closes it")
    XCTAssertEqual(AppleMenu.keysUnread(nil, Delivery()).detail,
                   "which app's menu bar is on screen could not be read, so whether the keyboard is in the Apple menu is not known and the keys were not sent; send the call again")
    XCTAssertEqual(AppleMenu.keysUnread(nil, Delivery()).retryable, true)
    let went = Delivery(); went.went()
    XCTAssertEqual(AppleMenu.keysUnread("Timetable", went).retryable, false, "input of the act went before the look")
    XCTAssertEqual(AppleMenu.keysUnread("Timetable", went).detail.hasSuffix("; input of this act went before them, so read the window before sending the rest"), true)
    XCTAssertEqual(AppleMenu.pointerUnread("Timetable", sent: true).retryable, false)
    XCTAssertEqual(AppleMenu.pointerUnread("Timetable", .held, sent: false).retryable, true, "a refused step posted nothing")
    XCTAssertEqual(AppleMenu.pointerUnread("Timetable", .dragBack, sent: true).retryable, false)
  }

  // MARK: acts at a point

  /// The bar's own window is system chrome, and its frame is the bar: a point on the Apple menu's title is inside a
  /// window an act may name. It is refused whichever way the click would go, and the title beside it is clicked.
  func testAPointOnTheAppleMenusTitleInTheBarsOwnWindowIsRefused() throws {
    for method in methods {
      setUp(); mac.front = 200
      let e = refusal { try self.barClick(20, method) }
      XCTAssertEqual(e?.code, .badRequest, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(method)")
      XCTAssertEqual(e?.detail, "the Apple menu is under that point: its title, or something in it. It is the Mac's and no app's (Restart, Shut Down, Log Out), "
                       + "and nothing in it is clicked. Where it is open, Escape closes it", "\(method)")
      XCTAssertTrue(mac.posted.isEmpty, "\(method): \(mac.log)")
      XCTAssertFalse(pressed, "\(method): \(mac.log)")

      setUp(); mac.front = 200
      _ = try barClick(60, method)
      XCTAssertEqual(mouseDowns, 1, "\(method): the File menu's title is the app's")
    }
  }

  /// The first item of the bar is the Apple menu whatever it is titled, and a bar whose owner could not be read is
  /// not a bar with nothing in it.
  func testTheTitleIsKnownByItsPlaceAndABarThatCouldNotBeReadIsNotClicked() {
    mac.front = 200
    mac.nodes["apple"]!.label = ""
    XCTAssertEqual(refusal { try self.barClick(20, .auto) }?.extra["reason"] as? String, "apple_menu")
    XCTAssertTrue(mac.posted.isEmpty)

    // And by its title where the app names no bar to count in.
    setUp(); mac.front = 200; mac.barFirst = [:]
    XCTAssertEqual(refusal { try self.barClick(20, .auto) }?.extra["reason"] as? String, "apple_menu")
    XCTAssertTrue(mac.posted.isEmpty)

    setUp(); mac.barOwnerUnread = true
    let e = refusal { try self.barClick(60, .auto) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "menu_unknown")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.detail, "which app's menu bar is on screen could not be read, so whether the Apple menu is there is not known and nothing was pressed there; send the call again")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// An open Apple menu can lie over the window of its app. A point in it is refused in front and behind, and the
  /// window beside it is clicked as ever.
  func testAnOpenAppleMenuOverTheWindowTakesNoClick() throws {
    for method in methods {
      setUp(); openAppleMenu()
      let e = refusal { try self.click(50, 110, method) }
      XCTAssertEqual(e?.code, .badRequest, "\(method)")
      XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", "\(method)")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(method)")
      XCTAssertEqual(e?.detail, "the Apple menu is under that point: its title, or something in it. It is the Mac's, not Timetable's (Restart, Shut Down, Log Out), "
                       + "and nothing in it is clicked. Where it is open, Escape closes it", "\(method)")
      XCTAssertTrue(mac.posted.isEmpty, "\(method)")
      XCTAssertFalse(pressed, "\(method)")

      setUp(); openAppleMenu()
      _ = try click(400, 110, method)
      XCTAssertEqual(mouseDowns, 1, "\(method): beside the menu")
    }
    // A scroll at that point is no way in either.
    setUp(); openAppleMenu()
    let scrolled = refusal { try self.act(.scroll, .point(CGPoint(x: 50, y: 110))) { $0.dy = 3 } }
    XCTAssertEqual(scrolled?.extra["reason"] as? String, "apple_menu")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// The open menu is a window above the app layer, and a click by point in such a window presses the element under
  /// the point through accessibility. Not a command of the Apple menu.
  func testAPointInTheOpenAppleMenusOwnWindowPressesNothing() throws {
    func menuWindow() throws -> ActRequest {
      setUp(); openAppleMenu(); mac.front = 200
      mac.windows[31] = WindowInfo(id: 31, pid: 200, bundle: "com.example.target", app: "Timetable", title: "", frame: mac.nodes["apple.menu"]!.frame!, systemChrome: true)
      try leases.set(Lease(id: "N", agent: clara, window: 31, expires: t0.addingTimeInterval(60)))
      var a = ActRequest(op: .click, window: 31); a.lease = "N"; a.target = .point(CGPoint(x: 50, y: 180))
      return a
    }
    let a = try menuWindow()
    mac.candidates = [("apple.restart", mac.nodes["apple.restart"]!, false, false, nil)]
    let e = refusal { try sentChecked(self.runner, self.mac, a) }
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertFalse(pressed, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// Another menu of the bar and a menu that hangs from no bar are the app's own, and are clicked as ever.
  func testAMenuThatIsNotTheAppleMenuIsClickedAsEver() throws {
    mac.nodes["file.menu"]!.frame = CGRect(x: 40, y: 30, width: 220, height: 300)
    mac.nodes["file.close"]!.frame = CGRect(x: 40, y: 200, width: 220, height: 22)
    _ = try click(50, 110, .event)
    XCTAssertEqual(mouseDowns, 1, "a command of the File menu")

    setUp()
    mac.nodes["context"] = NodeInfo(role: "AXMenu", frame: CGRect(x: 140, y: 180, width: 160, height: 90))
    mac.nodes["context.rename"] = NodeInfo(role: "AXMenuItem", label: "Rename", frame: CGRect(x: 140, y: 200, width: 160, height: 22))
    mac.parents["context.rename"] = "context"; mac.parents["context"] = "field"
    mac.underPoint[200] = { _ in "context.rename" }
    _ = try click(50, 110, .event)
    XCTAssertEqual(mouseDowns, 1, "a command of a context menu")
  }

  /// A look under the point that is not answered is not a point with nothing under it: nothing is pressed there,
  /// and the same call may be sent again.
  func testALookUnderThePointThatIsNotAnsweredPressesNothing() {
    let silences: [(name: String, set: () -> Void)] = [
      ("the app does not answer the hit test", { self.mac.hitSilent = [200] }),
      ("what is under the point does not say what it is", { self.mac.underPoint[200] = { _ in "ghost" } }),
      ("the item under the point is not titled Apple, and the app does not say which item is first",
       { self.mac.nodes["apple"]!.label = ""; self.mac.underPoint[200] = { _ in "apple" }; self.mac.barSilent = [200] }),
    ]
    for silence in silences {
      for method in methods {
        setUp(); silence.set()
        let e = refusal { try self.click(50, 110, method) }
        XCTAssertEqual(e?.code, .failed, "\(silence.name), \(method)")
        XCTAssertEqual(e?.extra["reason"] as? String, "menu_unknown", "\(silence.name), \(method)")
        XCTAssertEqual(e?.retryable, true, "\(silence.name), \(method)")
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(silence.name), \(method)")
        XCTAssertEqual(e?.detail, "Timetable did not answer what is under that point, so whether the Apple menu is there is not known "
                         + "and nothing was pressed there; the app may be busy, so send the call again", "\(silence.name), \(method)")
        XCTAssertTrue(mac.posted.isEmpty, "\(silence.name), \(method)")
        XCTAssertFalse(pressed, "\(silence.name), \(method)")
      }
    }
  }

  /// A `type` by ref clicks its field where the field does not take the keyboard by a write. That click is looked
  /// at as any other is.
  func testTheClickThatGivesANamedFieldTheKeyboardIsLookedAtToo() {
    mac.values["field"] = ""
    mac.refusesFocus = ["field"]
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.focused = "other"
    openAppleMenu()   // its command lies over the middle of the field
    let e = refusal { try self.act(.type, self.ref("field")) { $0.text = "port side" } }
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu")
    XCTAssertEqual(e?.detail.hasPrefix("the Apple menu is under that point"), true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty, "no click and no key")
  }

  /// A drag is asked for before anything is posted: where it would let go, and every point it is led over.
  func testADragIsNotLedOverTheAppleMenuOrLetGoThere() {
    let over = CGPoint(x: 50, y: 110), clear = CGPoint(x: 400, y: 110)
    let cases: [(name: String, to: CGPoint, via: [CGPoint])] = [
      ("let go in the menu", over, []), ("led over the menu", CGPoint(x: 400, y: 300), [over]),
    ]
    for c in cases {
      setUp(); openAppleMenu()
      let e = refusal { try self.drag(from: clear, to: c.to, via: c.via) }
      XCTAssertEqual(e?.code, .badRequest, c.name)
      XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", c.name)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, c.name)
      XCTAssertTrue(mac.posted.isEmpty, c.name)
    }
  }

  /// A menu that opens while the drag is under way is met at the next step: the button is not carried into it. The
  /// drag goes back to where it began and is let go there.
  func testADragThatMeetsTheAppleMenuOnItsWayGoesBackToWhereItBegan() {
    var drags = 0
    mac.onPost = { [unowned self] e in
      guard case .mouse(.drag, _, _, _, _, _) = e else { return }
      drags += 1
      if drags == 2 { self.openAppleMenu() }
    }
    let e = refusal { try self.drag(from: CGPoint(x: 400, y: 110), to: CGPoint(x: 20, y: 110)) }
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(e?.detail.contains("the drag went back to where it began and was let go there"), true, e?.detail ?? "")
    let began = CGPoint(x: 500, y: 210)
    XCTAssertEqual(mice.suffix(2).map { $0.kind }, [.drag, .up])
    XCTAssertEqual(mice.suffix(2).map { $0.at }, [began, began])
    XCTAssertTrue(mice.allSatisfy { $0.at.x > 260 }, "no event went to a point in the menu: \(mice.map { $0.at })")
  }

  /// The live pointer: a move with no button presses nothing and is not looked up. A press, a scroll and a held
  /// button are: a button that went down on the title beside the Apple menu's opens that menu when it is dragged
  /// over its title.
  func testALivePointerDoesNotPressScrollOrCarryAButtonOntoTheAppleMenu() throws {
    mac.front = 200
    _ = try step(20)
    XCTAssertEqual(mice.map { $0.kind }, [.move])
    XCTAssertTrue(mac.hitTests.isEmpty, "a move with no button needs no look")

    for (left, scroll) in [(true, 0), (false, 3)] {
      let e = refusal { try self.step(20, left: left, scroll: scroll) }
      XCTAssertEqual(e?.code, .badRequest, "left \(left), scroll \(scroll)")
      XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", "left \(left), scroll \(scroll)")
    }
    XCTAssertEqual(mac.posted.count, 1, "nothing but the first move was posted")
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)

    // The button goes down on the File menu's title, and is neither carried onto the Apple menu's nor let go there.
    _ = try step(60, left: true)
    XCTAssertTrue(runner.heldButtons(forLease: "F").left)
    let carried = refusal { try self.step(20, left: true) }
    XCTAssertEqual(carried?.extra["reason"] as? String, "apple_menu")
    XCTAssertEqual(carried?.detail.contains("it stayed where it was, and so did the button"), true, carried?.detail ?? "")
    let letGo = refusal { try self.step(20, left: false) }
    XCTAssertEqual(letGo?.extra["reason"] as? String, "apple_menu")
    XCTAssertTrue(runner.heldButtons(forLease: "F").left, "a refused step leaves the button as it was")
    XCTAssertEqual(mice.last?.kind, .down)
    XCTAssertEqual(mice.last?.at, CGPoint(x: 60, y: 15), "and the pointer where it was")

    // What the lease lets go of when it ends is let go where the pointer last went.
    runner.releasePointer(forLease: "F")
    XCTAssertEqual(mice.last?.kind, .up)
    XCTAssertEqual(mice.last?.at, CGPoint(x: 60, y: 15))
  }

  /// The bar's own window is no app's, so the app that did not answer is the one whose menu bar is on screen, and
  /// it is not named.
  func testALivePointersLookThatIsNotAnsweredRefusesTheStep() {
    mac.front = 200; mac.hitSilent = [200]
    let e = refusal { try self.step(60, left: true) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "menu_unknown")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.detail, "the app whose menu bar is on screen did not answer what is under that point, so whether the Apple menu is there is not known "
                     + "and nothing was pressed there; the app may be busy, so send the call again")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// The look is made with the pointer's lock free. A stop takes that lock on the main thread to let go of what
  /// the pointer holds, and the look asks the main thread which app's menu bar is on screen and then asks an app
  /// what it has under the point: under the lock the stop would wait for that app, or the two for each other. So
  /// a stop comes here at both of those moments, from another thread as the real one does, and has to get through
  /// while the step is still looking. After it the step sends nothing more.
  func testAStopIsNotKeptWaitingWhileALivePointerLooksForTheAppleMenu() throws {
    mac.front = 200
    _ = try step(60, left: true)
    XCTAssertTrue(runner.heldButtons(forLease: "F").left)
    let stops = DispatchGroup()
    var gotThrough: [Bool] = []
    mac.onBarLook = { [unowned self] in
      let done = DispatchSemaphore(value: 0)
      stops.enter()
      Thread.detachNewThread {
        _ = self.leases.stop()
        self.runner.foregroundStopped()
        done.signal()
        stops.leave()
      }
      gotThrough.append(done.wait(timeout: .now() + 3) == .success)
    }
    let e = refusal { try self.step(70, left: true) }
    // A stop that was kept waiting goes on once the step is over: the fake Mac is read when none is still on its way.
    XCTAssertEqual(stops.wait(timeout: .now() + 10), .success)
    XCTAssertEqual(gotThrough, [true, true], "a stop waited for the pointer's lock while the step looked for the Apple menu")
    XCTAssertEqual(e?.code, .stopped, "the step asks again after the look, and hears of the stop")
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
    XCTAssertEqual(mice.map { $0.kind }, [.move, .down, .up], "the stop let the button go, and the step sent nothing after it")
    XCTAssertEqual(mice.last?.at, CGPoint(x: 60, y: 15), "where the pointer was")
  }

  /// An app can take its time over the look, so the step asks again after it what it asked when it began. A stop,
  /// a lock, the person's own input and the end of the lease that came meanwhile end the step there: before its
  /// window comes forward, and before anything is pressed. The look comes before the window does, so the app of
  /// the window and the app whose menu bar is on screen are both asked.
  func testWhatCameWhileALivePointerLookedEndsTheStepBeforeItsWindowComesForward() {
    let came: [(name: String, code: ErrorCode, does: () -> Void)] = [
      ("a stop", .stopped, { _ = self.leases.stop() }),
      ("a lock", .locked, { self.mac.locked = true }),
      ("the person's input", .userActive, { _ = self.leases.noteUserInput(window: nil, now: self.t0, kind: "click") }),
      ("the end of the lease", .notLeased, { _ = self.leases.clear("F") }),
    ]
    for cause in came {
      setUp()
      var looks = 0
      mac.onBarLook = { looks += 1; if looks == 1 { cause.does() } }
      let e = refusal { try self.runner.pointerStep(lease: "F", window: 7, x: 50, y: 50, left: true, right: false) }
      XCTAssertEqual(e?.code, cause.code, cause.name)
      XCTAssertEqual(mac.hitTests.map { $0.pid }, [200, 100], "\(cause.name): the look was made to its end")
      XCTAssertEqual(mac.front, 100, "\(cause.name): the app the person was in is still in front")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") }, "\(cause.name): \(mac.log)")
      XCTAssertTrue(mac.posted.isEmpty, cause.name)
      XCTAssertFalse(runner.heldButtons(forLease: "F").left, cause.name)
    }
    // With nothing in between, the same step brings its window forward and presses.
    setUp()
    _ = try? runner.pointerStep(lease: "F", window: 7, x: 50, y: 50, left: true, right: false)
    XCTAssertEqual(mac.hitTests.map { $0.pid }, [200, 100])
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(mice.map { $0.kind }, [.move, .down])
  }

  /// The look is made for what the pointer holds when the step begins. A release that comes while the step looks
  /// (its caller's, where a call was cancelled) lets the button go where it was. The step does not press it again
  /// where it was going: what it would send is no longer what was looked up, so nothing is sent.
  func testAButtonLetGoWhileItsStepLookedIsNotPressedAgain() throws {
    mac.front = 200
    _ = try step(60, left: true)
    var looks = 0
    mac.onBarLook = { [unowned self] in looks += 1; if looks == 1 { self.runner.releasePointer(forLease: "F") } }
    let e = refusal { try self.step(70, left: true) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.detail, "what the pointer holds changed while this step was under way, so no pointer event was sent; send the step again")
    XCTAssertEqual(mice.map { $0.kind }, [.move, .down, .up], "the release let the button go, and the step did not press it again")
    XCTAssertEqual(mice.last?.at, CGPoint(x: 60, y: 15), "where the pointer was")
    XCTAssertFalse(runner.heldButtons(forLease: "F").left)
  }
}
