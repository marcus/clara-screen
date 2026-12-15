import CoreGraphics
import XCTest
@testable import ScreenCore

final class AXTreeOutputTests: XCTestCase {
  func render(_ src: FakeAX, root: String = "win", max: Int = 8192, clip: CGRect? = CGRect(x: 0, y: 0, width: 800, height: 600),
              _ options: AXTree.Options = AXTree.Options()) -> AXTree.Result {
    let refs = RefTable<String>()
    return AXTree.render(root: root, source: src, clip: clip, maxBytes: max, maxDepth: 40, options: options) { refs.ref(for: $0, window: 1) }
  }
  func lines(_ r: AXTree.Result) -> [String] { r.text.split(separator: "\n").map(String.init) }
  let box = CGRect(x: 10, y: 10, width: 50, height: 20)

  func testControlsKeepTheirValueBesideTheirLabel() {
    // Calculator's display: AXDescription "Edit field", AXValue "42".
    let calc = AXTree.labelAndValue(role: "AXStaticText", labels: [nil, "Edit field"], value: "42") { nil }
    XCTAssertEqual(calc.label, "Edit field"); XCTAssertEqual(calc.value, "42")
    let plain = AXTree.labelAndValue(role: "AXStaticText", labels: ["", ""], value: "Hello") { nil }
    XCTAssertEqual(plain.label, "Hello"); XCTAssertNil(plain.value, "a value that is the label is not repeated")
    XCTAssertEqual(AXTree.labelAndValue(role: "AXCheckBox", labels: ["Wrap"], value: "0") { nil }.value, "0")
    XCTAssertEqual(AXTree.labelAndValue(role: "AXPopUpButton", labels: ["Font"], value: "Helvetica") { nil }.value, "Helvetica")
    XCTAssertNil(AXTree.labelAndValue(role: "AXButton", labels: ["OK"], value: "x") { nil }.value, "buttons have no state worth a value")
    XCTAssertEqual(AXTree.labelAndValue(role: "AXTextField", labels: [], value: "") { "Name" }.label, "Name", "title element labels")
    XCTAssertEqual(AXTree.labelAndValue(role: "AXTextField", labels: [], value: "") { nil }.value, "", "an empty field still shows")

    let src = FakeAX(nodes: [
      "win": (NodeInfo(role: "AXWindow", frame: CGRect(x: 0, y: 0, width: 800, height: 600)), ["calc", "wrap", "font"]),
      "calc": (NodeInfo(role: "AXStaticText", label: calc.label, value: calc.value, frame: box), []),
      "wrap": (NodeInfo(role: "AXCheckBox", label: "Wrap", value: "1", actions: ["AXPress"], frame: box), []),
      "font": (NodeInfo(role: "AXPopUpButton", label: "Font", value: "Helvetica", actions: ["AXPress"], frame: box), []),
    ])
    XCTAssertEqual(lines(render(src)), [
      "e1 AXStaticText \"Edit field\" value=\"42\"",
      "e2 AXCheckBox \"Wrap\" value=\"1\" press",
      "e3 AXPopUpButton \"Font\" value=\"Helvetica\" press",
    ])
  }

  func testTrafficLightsAreNamedAndSeparatorsSkipped() {
    let src = FakeAX(nodes: [
      "win": (NodeInfo(role: "AXWindow", frame: CGRect(x: 0, y: 0, width: 800, height: 600)), ["c", "m", "z", "menu"]),
      "c": (NodeInfo(role: "AXButton", subrole: "AXCloseButton", actions: ["AXPress"], frame: box), []),
      "m": (NodeInfo(role: "AXButton", subrole: "AXMinimizeButton", actions: ["AXPress"], frame: box), []),
      "z": (NodeInfo(role: "AXButton", subrole: "AXFullScreenButton", actions: ["AXPress"], frame: box), []),
      "menu": (NodeInfo(role: "AXMenu", frame: box), ["copy", "sep", "paste"]),
      "copy": (NodeInfo(role: "AXMenuItem", label: "Copy", actions: ["AXPress"], frame: box), []),
      "sep": (NodeInfo(role: "AXMenuItem", actions: ["AXPress"], frame: box, enabled: false), []),
      "paste": (NodeInfo(role: "AXMenuItem", label: "Paste", actions: ["AXPress"], frame: box, enabled: false), []),
    ])
    let l = lines(render(src))
    // Window buttons order last, after the menu and its items.
    XCTAssertEqual(Array(l.suffix(3)), ["e3 AXButton \"close\" press titlebar", "e4 AXButton \"minimize\" press titlebar", "e5 AXButton \"full screen\" press titlebar"],
                   l.joined(separator: "\n"))
    XCTAssertEqual(l.filter { $0.contains("AXMenuItem") }.count, 2, "the separator is gone, a disabled titled item stays")
    XCTAssertTrue(l.contains("e2 AXMenuItem \"Paste\" press disabled"), "an untitled menu lists its items unindented")
  }

  // A background-launched app's menu bar: every frame 0×0.
  let menus = FakeAX(nodes: [
    "bar": (NodeInfo(role: "AXMenuBar", frame: .zero), ["apple", "file", "edit"]),
    "apple": (NodeInfo(role: "AXMenuBarItem", label: "Apple", actions: ["AXPress"], frame: .zero), ["appleMenu"]),
    "appleMenu": (NodeInfo(role: "AXMenu", frame: .zero), ["lock"]),
    "lock": (NodeInfo(role: "AXMenuItem", label: "Lock Screen", actions: ["AXPress"], frame: .zero, shortcut: MenuShortcut(char: "Q", modifiers: 4)), []),
    "file": (NodeInfo(role: "AXMenuBarItem", label: "File", actions: ["AXPress"], frame: .zero), ["fileMenu"]),
    "fileMenu": (NodeInfo(role: "AXMenu", frame: .zero), ["save", "sep", "saveAs", "close"]),
    "save": (NodeInfo(role: "AXMenuItem", label: "Save…", actions: ["AXPress"], frame: .zero, enabled: false, shortcut: MenuShortcut(char: "S")), []),
    "sep": (NodeInfo(role: "AXMenuItem", frame: .zero, enabled: false), []),
    "saveAs": (NodeInfo(role: "AXMenuItem", label: "Save As…", actions: ["AXPress"], frame: .zero, shortcut: MenuShortcut(char: "S", modifiers: 1)), []),
    "close": (NodeInfo(role: "AXMenuItem", label: "Close", actions: ["AXPress"], frame: .zero, shortcut: MenuShortcut(char: "W")), []),
    "edit": (NodeInfo(role: "AXMenuBarItem", label: "Edit", actions: ["AXPress"], frame: .zero), ["editMenu"]),
    "editMenu": (NodeInfo(role: "AXMenu", frame: .zero), ["all", "del"]),
    "all": (NodeInfo(role: "AXMenuItem", label: "Select All", actions: ["AXPress"], frame: .zero, shortcut: MenuShortcut(char: "A")), []),
    "del": (NodeInfo(role: "AXMenuItem", label: "Delete", actions: ["AXPress"], frame: .zero, shortcut: MenuShortcut(char: "", virtualKey: 51)), []),
  ])

  func testMenuBarListsZeroSizedMenusWithTheirShortcuts() {
    XCTAssertEqual(render(menus, root: "bar", clip: nil).refs, 0, "window reads still skip 0×0 elements")
    let r = render(menus, root: "bar", clip: nil, AXTree.Options(allowZeroFrame: true))
    let l = lines(r)
    XCTAssertTrue(l.contains { $0.hasSuffix("AXMenuItem \"Save As…\" [shift+cmd+s] press") }, l.joined(separator: "\n"))
    XCTAssertTrue(l.contains { $0.hasSuffix("AXMenuItem \"Save…\" [cmd+s] press disabled") })
    XCTAssertTrue(l.contains { $0.hasSuffix("AXMenuItem \"Delete\" [cmd+delete] press") })
    XCTAssertTrue(l.contains { $0.hasSuffix("AXMenuItem \"Lock Screen\" [ctrl+cmd+q] press") })
    XCTAssertEqual(r.refs, 9, "3 menu bar items and 6 items; the separator is skipped")
  }

  /// A mail-like window: a 400-row table, then a toolbar with a search field that orders after it.
  func bigWindow(rows: Int = 400) -> FakeAX {
    var nodes: [String: (NodeInfo, [String])] = [
      "win": (NodeInfo(role: "AXWindow", label: "Inbox", frame: CGRect(x: 0, y: 0, width: 800, height: 600)), ["scroll", "toolbar", "close"]),
      "close": (NodeInfo(role: "AXButton", subrole: "AXCloseButton", actions: ["AXPress"], frame: box), []),
      "toolbar": (NodeInfo(role: "AXToolbar", frame: CGRect(x: 0, y: 0, width: 800, height: 50)), ["reply", "search"]),
      "reply": (NodeInfo(role: "AXButton", label: "Reply", actions: ["AXPress"], frame: box), []),
      "search": (NodeInfo(role: "AXTextField", subrole: "AXSearchField", label: "Search", value: "", frame: box), []),
      "scroll": (NodeInfo(role: "AXScrollArea", frame: CGRect(x: 0, y: 50, width: 800, height: 550)), ["table"]),
      "table": (NodeInfo(role: "AXTable", label: "Messages", frame: CGRect(x: 0, y: 50, width: 800, height: 550)), (0..<rows).map { "r\($0)" }),
    ]
    for i in 0..<rows {
      nodes["r\(i)"] = (NodeInfo(role: "AXRow", label: "Message number \(i) from someone", actions: ["AXPress"], frame: CGRect(x: 0, y: 60, width: 800, height: 20)), [])
    }
    return FakeAX(nodes: nodes)
  }

  func testABigTableLeavesRoomForTheToolbar() {
    let r = render(bigWindow(), max: 4000)
    let l = lines(r)
    XCTAssertTrue(l.contains { $0.contains("AXButton \"Reply\"") }, l.joined(separator: "\n"))
    XCTAssertTrue(l.contains { $0.contains("AXTextField \"Search\"") })
    XCTAssertTrue(l.contains { $0.contains("AXButton \"close\"") })
    let note = l.first { $0.contains("more rows omitted; use query or maxBytes") }
    XCTAssertNotNil(note)
    let shown = l.filter { $0.contains("AXRow") }.count
    XCTAssertTrue(note!.contains("… \(400 - shown) more rows omitted"), note!)
    XCTAssertTrue(r.truncated, "rows were left out")
    XCTAssertLessThanOrEqual(r.text.utf8.count, 4000)
    // Without the cap the table takes everything.
    var o = AXTree.Options(); o.capCollections = false
    let uncapped = render(bigWindow(), max: 4000, o)
    XCTAssertTrue(uncapped.truncated)
    XCTAssertFalse(uncapped.text.contains("Reply"))
    XCTAssertTrue(uncapped.text.hasSuffix("… truncated at 4000 bytes; use query, role, ref, or raise maxBytes\n"))
  }

  func testQueryAndRoleFindMatchesPastABigTable() {
    let q = lines(render(bigWindow(), max: 600, AXTree.Options(query: "NUMBER 350")))
    XCTAssertEqual(q.count, 1); XCTAssertTrue(q[0].hasSuffix("AXRow \"Message number 350 from someone\" press"), q[0])
    let buttons = lines(render(bigWindow(), max: 600, AXTree.Options(role: "button")))
    XCTAssertEqual(buttons.map { $0.split(separator: " ").dropFirst().joined(separator: " ") },
                   ["AXButton \"Reply\" press", "AXButton \"close\" press titlebar"])
    XCTAssertEqual(lines(render(bigWindow(), AXTree.Options(role: "AXSearchField"))).count, 1, "subroles match too")
    XCTAssertEqual(lines(render(bigWindow(), AXTree.Options(query: "reply", role: "AXRow"))).count, 0, "both must match")
    XCTAssertEqual(lines(render(bigWindow(), AXTree.Options(query: "press", role: "button"))).count, 2, "actions match")
    XCTAssertEqual(lines(render(bigWindow(), AXTree.Options(query: "close"))).count, 1, "subrole names match")
  }

  func testRefScopedReadListsTheElementAndItsSubtree() {
    let r = render(bigWindow(rows: 3), root: "toolbar", AXTree.Options(includeRoot: true))
    XCTAssertEqual(lines(r), ["e1 AXToolbar \"\"", "  e2 AXButton \"Reply\" press", "  e3 AXTextField \"Search\""])
    let filtered = render(bigWindow(rows: 3), root: "toolbar", AXTree.Options(role: "textfield", includeRoot: true))
    XCTAssertEqual(lines(filtered).count, 1)
  }

  func testLocatorMatchesTheWholeLabelAndRoleAcrossWindowAndOpenMenu() {
    let name = String(repeating: "A", count: 90) + " Join"
    let button = NodeInfo(role: "AXButton", label: name, frame: box)
    var src = FakeAX(nodes: [
      "win": (NodeInfo(role: "AXWindow"), ["match", "other", "case", "value", "offscreen"]),
      "match": (button, []),
      "other": (NodeInfo(role: "AXButton", label: String(name.dropLast()) + "s", frame: box), []),
      "case": (NodeInfo(role: "AXButton", label: name.lowercased(), frame: box), []),
      "value": (NodeInfo(role: "AXTextField", label: name, value: name, frame: box), []),
      "offscreen": (NodeInfo(role: "AXButton", label: name, frame: box.offsetBy(dx: 1000, dy: 0)), []),
      "menu": (NodeInfo(role: "AXMenu"), ["menuMatch"]),
      "menuMatch": (button, []),
    ])
    let options = AXTree.Options(role: "BuTToN", exactName: name)
    func search(menu: String? = nil) -> AXTree.Result {
      AXTree.render(root: "win", source: src, clip: box, maxBytes: 8192, maxDepth: 40, options: options, surface: menu) { $0 }
    }
    XCTAssertEqual(search().uniqueRef, "match", "compare the full label before shortening it for display")
    XCTAssertNil(search(menu: "menu").uniqueRef, "the open menu is part of the same search")
    src.nodes["other"] = (button, [])
    XCTAssertNil(search().uniqueRef, "two matching window controls are ambiguous")
  }

  func testIncompleteLocatorNeverReturnsARef() {
    let hit = NodeInfo(role: "AXButton", label: "Join", frame: box)
    let group = NodeInfo(role: "AXGroup", label: "Group")
    var src = FakeAX(nodes: [
      "win": (NodeInfo(role: "AXWindow"), ["match", "group"]),
      "match": (hit, []), "group": (group, ["child"]), "child": (group, []),
      "menu": (NodeInfo(role: "AXMenu"), ["menuMatch"]), "menuMatch": (hit, []),
    ])
    let options = AXTree.Options(role: "AXButton", exactName: "Join")
    func search(bytes: Int = 8192, depth: Int = 40, menu: String? = nil) -> AXTree.Result {
      AXTree.render(root: "win", source: src, clip: box, maxBytes: bytes, maxDepth: depth, options: options, surface: menu) { $0 }
    }
    let depth = search(depth: 1)
    XCTAssertEqual(depth.refs, 1); XCTAssertTrue(depth.truncated); XCTAssertNil(depth.uniqueRef)
    let menu = search(bytes: 36, menu: "menu")
    XCTAssertEqual(menu.refs, 1); XCTAssertTrue(menu.truncated); XCTAssertNil(menu.uniqueRef)
    let children = (0..<AXTree.maxNodes).map { "c\($0)" }
    src.nodes["group"] = (group, children)
    for id in children { src.nodes[id] = (group, []) }
    let nodes = search()
    XCTAssertEqual(nodes.refs, 1); XCTAssertTrue(nodes.truncated); XCTAssertNil(nodes.uniqueRef)
  }

  func testInlineSafariStripLeavesRoomForThePageAndCanBeReadByRef() {
    let tabs = (1...26).map { "tab\($0)" }
    var src = FakeAX(nodes: [
      "win": (NodeInfo(role: "AXWindow"), ["chrome", "scroll"]),
      "chrome": (NodeInfo(role: "AXGroup"), ["strip"]),
      "strip": (NodeInfo(role: "AXOpaqueProviderGroup", subrole: "AXOpaqueProviderList", label: "Tab bar, 26 tabs"), tabs + ["add"]),
      "add": (NodeInfo(role: "AXButton", label: "New tab"), []),
      "scroll": (NodeInfo(role: "AXScrollArea"), ["page"]),
      "page": (NodeInfo(role: "AXWebArea", label: "Settings"), ["section"]),
      "section": (NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Account settings"), []),
    ])
    for id in tabs {
      src.nodes[id] = (NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Open browser tab \(id)", actions: ["AXPress"]), [])
    }
    XCTAssertFalse(render(src, max: 512).text.contains("Account settings"))
    let compact = render(src, max: 512, AXTree.Options(inline: true))
    XCTAssertFalse(compact.truncated)
    XCTAssertTrue(compact.text.contains("Tab bar, 26 tabs"))
    XCTAssertTrue(compact.text.contains("New tab"))
    XCTAssertTrue(compact.text.contains("Account settings"))
    XCTAssertFalse(compact.text.contains("Open browser tab"))
    XCTAssertTrue(render(src, root: "strip", AXTree.Options(includeRoot: true)).text.contains("Open browser tab tab26"))
  }

  func testFocusedComesFromTheSource() {
    let src = FakeAX(nodes: [
      "win": (NodeInfo(role: "AXWindow", frame: CGRect(x: 0, y: 0, width: 800, height: 600)), ["a", "b"]),
      "a": (NodeInfo(role: "AXCell", label: "one", frame: box, focused: false), []),
      "b": (NodeInfo(role: "AXCell", label: "two", frame: box, focused: true), []),
    ])
    XCTAssertEqual(lines(render(src)), ["e1 AXCell \"one\"", "e2 AXCell \"two\" focused"])
  }

  func testMarksCarryEveryListedFrame() {
    let r = render(bigWindow(rows: 2))
    XCTAssertEqual(r.marks.count, r.refs)
    XCTAssertEqual(r.marks.first?.ref, "e1")
  }
}

final class MenuShortcutTests: XCTestCase {
  func combo(_ s: String) -> Keys.Combo { try! Keys.parseCombo(s) }

  func testModifierMaskFollowsApple() {
    let save = MenuShortcut(char: "S")
    XCTAssertTrue(save.matches(combo("cmd+s")))
    XCTAssertFalse(save.matches(combo("cmd+shift+s")))
    XCTAssertFalse(save.matches(combo("s")), "no command means bit 8")
    XCTAssertTrue(MenuShortcut(char: "S", modifiers: 1).matches(combo("shift+cmd+s")))
    XCTAssertTrue(MenuShortcut(char: "F", modifiers: 2 | 4).matches(combo("ctrl+opt+cmd+f")))
    XCTAssertFalse(MenuShortcut(char: "F", modifiers: 2).matches(combo("ctrl+opt+cmd+f")))
    XCTAssertTrue(MenuShortcut(char: "Q", modifiers: 4 | 8).matches(combo("ctrl+q")), "no-command equivalents match without cmd")
    XCTAssertFalse(save.matches(combo("fn+cmd+s")))
    XCTAssertEqual(MenuShortcut(char: "F", modifiers: 2 | 4).display, "ctrl+opt+cmd+f")
  }

  func testNamedKeysByVirtualKeyAndFunctionCharacters() {
    XCTAssertTrue(MenuShortcut(char: "", virtualKey: 51).matches(combo("cmd+delete")))
    XCTAssertTrue(MenuShortcut(char: nil, virtualKey: 36, modifiers: 1).matches(combo("cmd+shift+return")))
    XCTAssertTrue(MenuShortcut(char: "\u{F700}").matches(combo("cmd+up")))
    XCTAssertTrue(MenuShortcut(char: "\u{8}").matches(combo("cmd+backspace")))
    XCTAssertTrue(MenuShortcut(char: "\u{F705}").matches(combo("cmd+f2")))
    XCTAssertFalse(MenuShortcut(char: "\u{F700}").matches(combo("cmd+down")))
    XCTAssertEqual(MenuShortcut(char: "\u{F702}", modifiers: 2).display, "opt+cmd+left")
    // As Finder reports them (read live): Force Quit is char "⎋" with virtual key 53; Move to Trash is "\u{8}" with 51.
    XCTAssertTrue(MenuShortcut(char: "\u{238B}", virtualKey: 53, modifiers: 2).matches(combo("opt+cmd+escape")))
    XCTAssertEqual(MenuShortcut(char: "\u{238B}", virtualKey: 53, modifiers: 2).display, "opt+cmd+escape")
    XCTAssertTrue(MenuShortcut(char: "\u{8}", virtualKey: 51).matches(combo("cmd+delete")))
    XCTAssertTrue(MenuShortcut(char: "C", modifiers: 6).matches(combo("ctrl+opt+cmd+c")), "Copy as Link")
  }

  func testATypeableCharacterWinsOverAVirtualKeyBesideIt() {
    // An app that reports a virtual key beside an ordinary character is still matched and shown by the character.
    let save = MenuShortcut(char: "S", virtualKey: 1)
    XCTAssertTrue(save.matches(combo("cmd+s")))
    XCTAssertEqual(save.display, "cmd+s")
    XCTAssertFalse(MenuShortcut(char: "S", virtualKey: 13).matches(combo("cmd+w")), "the character decides, not a stray key code")
  }

  func testZoomInsPlusIsPressedAsThePlusKey() {
    // Core sends cmd++ as the = key, written "plus".
    XCTAssertTrue(MenuShortcut(char: "+").matches(combo("cmd+plus")))
    XCTAssertTrue(MenuShortcut(char: "+").matches(combo("cmd+=")))
    XCTAssertTrue(MenuShortcut(char: "=").matches(combo("cmd+plus")))
    XCTAssertFalse(MenuShortcut(char: "+").matches(combo("cmd+-")))
  }

  func testFindSkipsAppleMenuAndDisabledItems() {
    let menus = AXTreeOutputTests().menus
    XCTAssertEqual(MenuShortcuts.find(root: "bar", source: menus, combo: combo("cmd+a"))?.path, "Edit > Select All")
    XCTAssertEqual(MenuShortcuts.find(root: "bar", source: menus, combo: combo("cmd+shift+s"))?.element, "saveAs")
    XCTAssertNil(MenuShortcuts.find(root: "bar", source: menus, combo: combo("cmd+s")), "Save… is disabled")
    XCTAssertNil(MenuShortcuts.find(root: "bar", source: menus, combo: combo("ctrl+cmd+q")), "never the Apple menu")
    XCTAssertEqual(MenuShortcuts.find(root: "bar", source: menus, combo: combo("cmd+delete"))?.path, "Edit > Delete")
    XCTAssertNil(MenuShortcuts.find(root: "bar", source: menus, combo: combo("cmd+k")))
  }
}

final class MenuRoutingTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All"), (MenuShortcut(char: "W"), "File > Close")]
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }
  func keys(_ s: String, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: .keys, window: 7); a.lease = "L"; a.keys = try Keys.parseSequence(s); edit(&a)
    return try sentChecked(runner, mac, a)
  }

  func testBackgroundCmdComboIsPressedInTheMenuBar() throws {
    let r = try keys("cmd+a")
    XCTAssertEqual(r["method_used"] as? String, "ax_menu")
    XCTAssertEqual(r["menu_item"] as? String, "Edit > Select All")
    XCTAssertEqual(r["matched_menu"] as? String, "Edit > Select All")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertTrue(mac.log.contains("menu Edit > Select All"))
  }

  func testDisabledShortcutNamesItsPathWithoutSendingKeys() throws {
    mac.unpressedMenu = FakeAX(nodes: [
      "bar": (NodeInfo(role: "AXMenuBar"), ["apple", "edit"]),
      "apple": (NodeInfo(role: "AXMenuBarItem", label: "Apple"), []),
      "edit": (NodeInfo(role: "AXMenuBarItem", label: "Edit"), ["undo", "style"]),
      "undo": (NodeInfo(role: "AXMenuItem", label: "Undo", enabled: false, shortcut: MenuShortcut(char: "Z")), []),
      "style": (NodeInfo(role: "AXMenuItem", label: "Style", enabled: false), ["bold"]),
      "bold": (NodeInfo(role: "AXMenuItem", label: "Bold", shortcut: MenuShortcut(char: "B")), []),
    ])
    for (key, path) in [("cmd+z", "Edit > Undo"), ("cmd+b", "Edit > Style > Bold")] {
      XCTAssertThrowsError(try keys(key)) { error in
        let e = error as? ScreenError
        XCTAssertEqual(e?.code, .needsForeground)
        XCTAssertEqual(e?.extra["reason"] as? String, "disabled")
        XCTAssertEqual(e?.extra["matched_menu"] as? String, path)
        XCTAssertTrue(e?.detail.contains(path) == true)
        XCTAssertEqual(e?.retryable, true)
      }
    }
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(try keys("cmd+b") { $0.method = .event }["method_used"] as? String, "event")
    XCTAssertEqual(try keys("shift+cmd+b")["method_used"] as? String, "event")
    XCTAssertEqual(mac.posted.count, 10)
  }

  func testMultiComboStopsAtDisabledCommandWithoutReplayingPrefix() throws {
    mac.unpressedMenu = FakeAX(nodes: [
      "bar": (NodeInfo(role: "AXMenuBar"), ["apple", "undo"]),
      "apple": (NodeInfo(role: "AXMenuBarItem", label: "Apple"), []),
      "undo": (NodeInfo(role: "AXMenuItem", label: "Undo", enabled: false, shortcut: MenuShortcut(char: "Z")), []),
    ])
    XCTAssertThrowsError(try keys("cmd+z tab")) { error in
      let e = error as? ScreenError
      XCTAssertEqual(e?.code, .needsForeground)
      XCTAssertEqual(e?.retryable, true)
      XCTAssertEqual(e?.extra["reason"] as? String, "disabled")
    }
    XCTAssertThrowsError(try keys("cmd+a cmd+z tab")) { error in
      let e = error as? ScreenError
      XCTAssertEqual(e?.code, .failed)
      XCTAssertEqual(e?.retryable, false)
      XCTAssertEqual(e?.extra["reason"] as? String, "disabled")
      XCTAssertEqual(e?.extra["matched_menu"] as? String, "Undo")
      XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1)
    }
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.log.filter { $0 == "menu Edit > Select All" }.count, 1)
  }

  func testUnlistedCmdComboFallsThroughToEvents() throws {
    let r = try keys("cmd+k")
    XCTAssertEqual(mac.menuReads, 1)
    XCTAssertEqual(mac.menuPresses, 0, "no second menu walk on a miss")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertNil(r["menu_item"])
    XCTAssertEqual(mac.posted.count, 4)
  }

  func testMixedSequenceNamesEachMenuItem() throws {
    let r = try keys("cmd+a delete")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["menu_item"] as? String, "Edit > Select All")
    XCTAssertEqual((r["menu_items"] as? [Any])?.count, 2)
    XCTAssertEqual(mac.posted.count, 2, "only delete went as events")
  }

  func testPlainKeysAndOtherMethodsNeverUseTheMenu() throws {
    _ = try keys("a")
    _ = try keys("cmd+a") { $0.method = .event }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("menu") })
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    XCTAssertEqual(try keys("cmd+a") { $0.method = .foreground }["method_used"] as? String, "foreground")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("menu") })
  }

  func testAnotherKeyWindowRefusesBeforeTheMenu() throws {
    mac.keyWindow = 8   // cmd+w would close that other window
    XCTAssertThrowsError(try keys("cmd+w")) { XCTAssertEqual(($0 as? ScreenError)?.code, .needsForeground) }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("menu") })
  }

  func testRightClickByRefIsAWindowEvent() throws {
    mac.nodes["text"] = NodeInfo(role: "AXTextArea", actions: ["AXShowMenu"], frame: CGRect(x: 150, y: 150, width: 200, height: 100))
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    var a = ActRequest(op: .click, window: 7); a.lease = "L"; a.target = .ref(runner.refs.ref(for: "text", window: 7)); a.button = .right
    let r = try runner.act(a)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertFalse(mac.log.contains { $0.contains("AXShowMenu") })
    guard case let .mouse(_, button, _, _, _, _)? = mac.posted.dropFirst().first else { return XCTFail() }
    XCTAssertEqual(button, .right)
  }

  func testRightClickAtAPointNeverPicksAShowMenu() throws {
    mac.candidates = [("text", NodeInfo(role: "AXTextArea", actions: ["AXShowMenu"]), false, true, 7)]
    var a = ActRequest(op: .click, window: 7); a.lease = "L"; a.target = .point(CGPoint(x: 10, y: 10)); a.button = .right
    XCTAssertEqual(try runner.act(a)["method_used"] as? String, "event")
    a.method = .ax
    XCTAssertEqual(try runner.act(a)["method_used"] as? String, "ax")
    XCTAssertTrue(mac.log.contains("perform text AXShowMenu"))
  }
}

final class MarksTests: XCTestCase {
  let image = CGSize(width: 400, height: 300)
  func size(_ ref: String) -> CGSize { CGSize(width: 10 + 8 * CGFloat(ref.count), height: 16) }

  func testBadgesStayInsideAndNeverPileUp() {
    let targets: [(ref: String, rect: CGRect)] = [
      ("e1", CGRect(x: 20, y: 20, width: 100, height: 30)),
      ("e2", CGRect(x: 22, y: 21, width: 100, height: 30)),     // nearly the same spot: moves to another corner
      ("e3", CGRect(x: 390, y: 290, width: 40, height: 40)),    // hangs off the bottom right: clamped in
      ("e4", CGRect(x: 500, y: 500, width: 10, height: 10)),    // outside the image: no badge
      ("e5", CGRect(x: 20, y: 20, width: 20, height: 18)),      // every corner taken: skipped
    ]
    let badges = Marks.layout(targets, image: image, size: size)
    XCTAssertEqual(badges.map(\.ref), ["e1", "e2", "e3"])
    let bounds = CGRect(origin: .zero, size: image)
    for b in badges { XCTAssertTrue(bounds.contains(b.rect), "\(b)") }
    for (i, a) in badges.enumerated() { for b in badges[(i + 1)...] {
      let o = a.rect.intersection(b.rect)
      XCTAssertLessThanOrEqual(o.isNull ? 0 : o.width * o.height, 0.25 * b.rect.width * b.rect.height)
    } }
    XCTAssertEqual(badges[0].rect.origin, CGPoint(x: 21, y: 21), "top-left corner, just inside")
  }

  func testFramesMapIntoShotPixels() {
    let r = Marks.toPixels(CGRect(x: 150, y: 120, width: 20, height: 10), frame: CGRect(x: 100, y: 100, width: 600, height: 400), scale: 2)
    XCTAssertEqual(r, CGRect(x: 100, y: 40, width: 40, height: 20))
  }

  func testAttachedSheetUsesItsOwnPixelsEvenWithAnExactFilterRect() throws {
    let parent = CGRect(x: -1200, y: 100, width: 1060, height: 740)
    let frame = CGRect(x: -954, y: 239, width: 568, height: 462)
    let sheet = WindowInfo(id: 2, pid: 7, bundle: "", app: "Test", frame: frame)
    XCTAssertEqual(Shot.windowFit(content: frame, window: frame, scale: 2), .exact)
    XCTAssertTrue(Shot.isolateSheet(window: sheet, behind: [parent]) { true })
    XCTAssertTrue(Shot.isolateSheet(window: sheet, behind: [parent]) { nil })
    XCTAssertFalse(Shot.isolateSheet(window: sheet, behind: [parent]) { false })
    XCTAssertFalse(Shot.isolateSheet(window: sheet, behind: []) { XCTFail(); return nil })
    XCTAssertFalse(Shot.isolateSheet(window: sheet, behind: [parent.offsetBy(dx: 80, dy: 0)]) { nil })
    let out = Shot.outputSize(points: frame.size, scale: 2, edge: 800)
    XCTAssertEqual(out.width, 800)
    XCTAssertEqual(out.height, 651)
    XCTAssertEqual(Shot.scale(points: frame.size, output: out), 800.0 / 568, accuracy: 0.0001)
    let local = CGRect(x: 45, y: 375, width: 300, height: 80)
    let crop = try XCTUnwrap(Shot.cropPlan(rect: local, window: frame, captured: frame, imageSize: out))
    XCTAssertEqual(crop.global, local.offsetBy(dx: frame.minX, dy: frame.minY))
    XCTAssertGreaterThan(crop.pixels.maxY, 559)
    XCTAssertLessThanOrEqual(crop.pixels.maxY, 651)
  }

  func testWindowCaptureFit() {
    let win = CGRect(x: 200, y: 100, width: 600, height: 400)
    XCTAssertEqual(Shot.windowFit(content: CGRect(x: 0, y: 0, width: 600, height: 400), window: win, scale: 2), .exact)
    XCTAssertEqual(Shot.windowFit(content: .zero, window: win, scale: 2), .exact)
    // A context menu below and right of the window widens the content in global points: crop the window back out.
    XCTAssertEqual(Shot.windowFit(content: CGRect(x: 200, y: 100, width: 750, height: 520), window: win, scale: 2),
                   .crop(CGRect(x: 0, y: 0, width: 1200, height: 800)))
    XCTAssertEqual(Shot.windowFit(content: CGRect(x: 150, y: 80, width: 700, height: 450), window: win, scale: 1),
                   .crop(CGRect(x: 50, y: 20, width: 600, height: 400)))
    // Wider content that does not hold the window in global points (origin zero): place unknown.
    XCTAssertEqual(Shot.windowFit(content: CGRect(x: 0, y: 0, width: 750, height: 520), window: win, scale: 2), .unknown)
  }
}
