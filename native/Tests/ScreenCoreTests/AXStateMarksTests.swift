// The state an element is in, on its line: selected, a menu item's check mark, expanded or collapsed, an outline
// row's level and a Dock item whose app is running. Each is a bare word after `disabled` and `focused` and before
// `offscreen` and the bounds, there only when the app reports that state, so an element in none costs no bytes.
import CoreGraphics
import XCTest
@testable import ScreenCore

final class AXStateMarksTests: XCTestCase {
  let win = CGRect(x: 0, y: 0, width: 800, height: 600)
  func text(_ info: NodeInfo, window: CGRect? = nil, offscreen: Bool = false) -> String {
    AXTree.line("e1", info, indent: 0, window: window, offscreen: offscreen).text
  }

  // MARK: the words on a line

  func testALineSaysTheStateItsElementIsIn() {
    XCTAssertEqual(text(NodeInfo(role: "AXRow", label: "docs", actions: ["AXPress"], selected: true, expanded: true, level: 1)),
                   "e1 AXRow \"docs\" press selected expanded level=1\n")
    XCTAssertEqual(text(NodeInfo(role: "AXRow", label: "archive", actions: ["AXPress"], expanded: false)),
                   "e1 AXRow \"archive\" press collapsed\n")
    XCTAssertEqual(text(NodeInfo(role: "AXMenuItem", label: "Wrap to Page", actions: ["AXPress"], mark: "✓")),
                   "e1 AXMenuItem \"Wrap to Page\" press checked\n")
    XCTAssertEqual(text(NodeInfo(role: "AXDockItem", subrole: "AXApplicationDockItem", label: "Notes", actions: ["AXPress", "AXShowMenu"], running: true)),
                   "e1 AXDockItem \"Notes\" press,menu running\n")
  }

  /// What a parser of the line format read before, it reads now: an element in no state has the line it had.
  func testAnElementInNoStateHasTheLineItHad() {
    let plain = NodeInfo(role: "AXRow", label: "tides.txt", actions: ["AXPress"])
    XCTAssertEqual(text(plain), "e1 AXRow \"tides.txt\" press\n")
    // Not selected, a top row, no mark, not running: there is nothing to say.
    let quiet = NodeInfo(role: "AXRow", label: "tides.txt", actions: ["AXPress"], selected: false, level: 0, mark: "", running: false)
    XCTAssertEqual(text(quiet), text(plain))
    XCTAssertEqual(text(NodeInfo(role: "AXMenuItem", label: "Wrap to Page", actions: ["AXPress"], mark: " \n")),
                   "e1 AXMenuItem \"Wrap to Page\" press\n")
  }

  func testStateFollowsDisabledAndFocusedAndComesBeforeOffscreenAndTheBounds() {
    let info = NodeInfo(role: "AXRow", label: "docs", actions: ["AXPress"], frame: CGRect(x: 20, y: 700, width: 400, height: 20),
                        enabled: false, focused: true, selected: true, expanded: true, level: 2)
    XCTAssertEqual(text(info, window: win, offscreen: true),
                   "e1 AXRow \"docs\" press disabled focused selected expanded level=2 offscreen @20,700 400×20\n")
    // A menu item's key equivalent and actions come first, as before; the highlighted item of an open menu is selected.
    let key = MenuShortcut(char: "W", modifiers: MenuShortcut.shift)
    let item = NodeInfo(role: "AXMenuItem", label: "Wrap to Page", actions: ["AXPress"], shortcut: key, selected: true, mark: "✓")
    XCTAssertEqual(text(item), "e1 AXMenuItem \"Wrap to Page\" [\(key.display)] press selected checked\n")
  }

  /// A check mark is `checked`. Another mark is shown as it is, on one line inside double quotes: the Window menu
  /// puts a bullet on a document with unsaved changes and a diamond on a minimized window.
  func testAMenuItemsMarkIsCheckedOrShownAsItIs() {
    func item(_ mark: String) -> String { text(NodeInfo(role: "AXMenuItem", label: "tides.txt", actions: ["AXPress"], mark: mark)) }
    XCTAssertEqual(item("✓"), "e1 AXMenuItem \"tides.txt\" press checked\n")
    // The heavy check mark and a check mark with a variation selector are check marks too.
    XCTAssertEqual(item("✔"), "e1 AXMenuItem \"tides.txt\" press checked\n")
    XCTAssertEqual(item("✓\u{FE0E}"), "e1 AXMenuItem \"tides.txt\" press checked\n")
    XCTAssertEqual(item("•"), "e1 AXMenuItem \"tides.txt\" press mark=\"•\"\n")
    XCTAssertEqual(item("-"), "e1 AXMenuItem \"tides.txt\" press mark=\"-\"\n")
    // Whatever an app puts there stays one short quoted part, so it can never pass for a word of the line.
    XCTAssertEqual(item("\" selected\ndisabled"), "e1 AXMenuItem \"tides.txt\" press mark=\"' se…\"\n")
  }

  /// A checkbox, a radio button (a tab is one) or a switch says its state in its value, so `selected` would say it
  /// twice. Anything else says it: a row, a cell, an option, an icon, the highlighted item of an open menu.
  func testAToggleSaysItsStateInItsValue() {
    let tab = NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Sailings", value: "1", actions: ["AXPress"], selected: true)
    XCTAssertEqual(text(tab), "e1 AXRadioButton \"Sailings\" value=\"1\" press\n")
    for (role, subrole) in [("AXCheckBox", ""), ("AXSwitch", ""), ("AXButton", "AXSwitch"), ("AXButton", "AXToggle")] {
      let line = text(NodeInfo(role: role, subrole: subrole, label: "Night sailings", value: "1", selected: true))
      XCTAssertFalse(line.contains("selected"), line)
    }
    for role in ["AXRow", "AXCell", "AXStaticText", "AXImage", "AXMenuItem", "AXMenuBarItem", "AXDockItem"] {
      XCTAssertEqual(text(NodeInfo(role: role, label: "Kelp", selected: true)), "e1 \(role) \"Kelp\" selected\n")
    }
    // A toggle with no value on its line has said nothing yet, so the word is its only way to.
    XCTAssertEqual(text(NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Sailings", actions: ["AXPress"], selected: true)),
                   "e1 AXRadioButton \"Sailings\" press selected\n")
    XCTAssertEqual(text(NodeInfo(role: "AXCheckBox", label: "Night sailings", value: "", selected: true)), "e1 AXCheckBox \"Night sailings\" selected\n")
    XCTAssertEqual(AXTree.selectedState(NodeInfo(role: "AXRadioButton", selected: true), row: { nil }), true)
    XCTAssertNil(AXTree.selectedState(NodeInfo(role: "AXRadioButton", value: "1", selected: true), row: { nil }))
  }

  /// A level is an outline row's, a mark a menu item's and a running app a Dock item's: a word is said only of the
  /// kind of element it is defined for, whatever else answers the question (a web view answers some for any element).
  func testAWordIsSaidOnlyOfTheKindOfElementItIsDefinedFor() {
    XCTAssertEqual(text(NodeInfo(role: "AXHeading", label: "Sailings", level: 2)), "e1 AXHeading \"Sailings\"\n")
    XCTAssertEqual(text(NodeInfo(role: "AXRow", label: "guide.md", level: 2)), "e1 AXRow \"guide.md\" level=2\n")
    XCTAssertEqual(text(NodeInfo(role: "AXCheckBox", label: "Night sailings", value: "1", mark: "✓")), "e1 AXCheckBox \"Night sailings\" value=\"1\"\n")
    XCTAssertEqual(text(NodeInfo(role: "AXRow", label: "guide.md", mark: "✓")), "e1 AXRow \"guide.md\"\n")
    XCTAssertEqual(text(NodeInfo(role: "AXButton", label: "Notes", actions: ["AXPress"], running: true)), "e1 AXButton \"Notes\" press\n")
  }

  /// A quoted label or value that says a state word is not a state: the words come after every quoted part.
  func testStateWordsComeAfterTheQuotedParts() {
    let info = NodeInfo(role: "AXTextField", label: "selected", value: "expanded level=3", actions: ["AXConfirm"], selected: true)
    XCTAssertEqual(text(info), "e1 AXTextField \"selected\" value=\"expanded level=3\" confirm selected\n")
  }

  // MARK: what the app's answers mean

  /// Either AXDisclosing or AXExpanded true is expanded. A false proves nothing alone: an AppKit outline row answers
  /// AXDisclosing false whether it is closed or has nothing under it, and WebKit answers AXExpanded false for
  /// any element asked. So only a row is called collapsed, and only when it lists AXExpanded among its attributes,
  /// which is asked of that row alone.
  func testExpandedIsTakenOnTrueAndCollapsedOnlyFromARowThatListsTheAttribute() {
    var asked = 0
    let lists = { () -> Bool in asked += 1; return true }
    XCTAssertEqual(AXTree.expandedState(role: "AXRow", disclosing: true, expanded: nil, listsExpanded: lists), true)
    XCTAssertEqual(AXTree.expandedState(role: "AXButton", disclosing: nil, expanded: true, listsExpanded: lists), true)
    XCTAssertEqual(AXTree.expandedState(role: "AXRow", disclosing: false, expanded: true, listsExpanded: lists), true)
    XCTAssertNil(AXTree.expandedState(role: "AXRow", disclosing: false, expanded: nil, listsExpanded: lists))
    XCTAssertNil(AXTree.expandedState(role: "AXButton", disclosing: nil, expanded: false, listsExpanded: lists))
    XCTAssertNil(AXTree.expandedState(role: "AXStaticText", disclosing: false, expanded: false, listsExpanded: lists))
    XCTAssertEqual(asked, 0, "only a row that answered false is asked what it lists")
    XCTAssertEqual(AXTree.expandedState(role: "AXRow", disclosing: false, expanded: false, listsExpanded: lists), false)
    XCTAssertEqual(AXTree.expandedState(role: "AXRow", disclosing: nil, expanded: false, listsExpanded: lists), false)
    XCTAssertEqual(asked, 2)
    XCTAssertNil(AXTree.expandedState(role: "AXRow", disclosing: false, expanded: false) { false })
  }

  /// What a verb acts on is open when either AXDisclosing or AXExpanded says so: a browser answers AXDisclosing
  /// false for a disclosure of a page whose AXExpanded says it is open, and the first answer alone read it as
  /// closed. Otherwise it is what the app answered, AXDisclosing first, and nothing where it answered neither.
  func testAnElementIsOpenForAVerbWhenEitherAttributeSaysSo() {
    XCTAssertEqual(AXState.open(disclosing: false, expanded: true), true, "a disclosure of a page that is open")
    XCTAssertEqual(AXState.open(disclosing: true, expanded: false), true)
    XCTAssertEqual(AXState.open(disclosing: true, expanded: nil), true, "an outline row that is open")
    XCTAssertEqual(AXState.open(disclosing: nil, expanded: true), true)
    XCTAssertEqual(AXState.open(disclosing: false, expanded: false), false)
    XCTAssertEqual(AXState.open(disclosing: false, expanded: nil), false, "an outline row that is closed")
    XCTAssertEqual(AXState.open(disclosing: nil, expanded: false), false)
    XCTAssertNil(AXState.open(disclosing: nil, expanded: nil), "an element that answers neither has no such state")
  }

  /// What a read of one element says of its selection: what the app says, and nothing for a toggle. A table keeps
  /// its selection on the row (AppKit), so a cell that does not say it is selected is selected with its row, which
  /// is asked only then.
  func testAnElementIsSelectedWhenItSaysSoAndACellWithItsRow() {
    var asked = 0
    func row(_ answer: Bool?) -> () -> Bool? { { asked += 1; return answer } }
    XCTAssertEqual(AXTree.selectedState(NodeInfo(role: "AXRow", selected: true), row: row(nil)), true)
    XCTAssertEqual(AXTree.selectedState(NodeInfo(role: "AXRow", selected: false), row: row(true)), false)
    XCTAssertNil(AXTree.selectedState(NodeInfo(role: "AXRow"), row: row(true)))
    XCTAssertNil(AXTree.selectedState(NodeInfo(role: "AXButton"), row: row(true)))
    XCTAssertNil(AXTree.selectedState(NodeInfo(role: "AXCheckBox", value: "1", selected: false), row: row(true)))
    XCTAssertEqual(AXTree.selectedState(NodeInfo(role: "AXCell", selected: true), row: row(false)), true)
    XCTAssertEqual(asked, 0, "only a cell that does not say it is selected asks its row")
    XCTAssertEqual(AXTree.selectedState(NodeInfo(role: "AXCell"), row: row(true)), true)
    XCTAssertEqual(AXTree.selectedState(NodeInfo(role: "AXCell", selected: false), row: row(true)), true)
    XCTAssertEqual(AXTree.selectedState(NodeInfo(role: "AXCell"), row: row(false)), false)
    XCTAssertEqual(AXTree.selectedState(NodeInfo(role: "AXCell", selected: false), row: row(nil)), false)
    XCTAssertNil(AXTree.selectedState(NodeInfo(role: "AXCell"), row: row(nil)))
    XCTAssertEqual(asked, 5)
  }

  // MARK: in a read

  /// A file list as AppKit gives one: an outline whose rows have no name and nothing to act on, each holding a cell
  /// that names its file. `docs` is open, `guide.md` is inside it and `tides.txt` is selected.
  func files(state: Bool = true) -> FakeAX {
    func at(_ i: Int) -> CGRect { CGRect(x: 0, y: 40 + CGFloat(i) * 20, width: 400, height: 20) }
    func row(_ i: Int, selected: Bool? = nil, expanded: Bool? = nil, level: Int? = nil) -> NodeInfo {
      state ? NodeInfo(role: "AXRow", subrole: "AXOutlineRow", frame: at(i), selected: selected, expanded: expanded, level: level)
        : NodeInfo(role: "AXRow", subrole: "AXOutlineRow", frame: at(i))
    }
    func cell(_ i: Int, _ name: String) -> NodeInfo { NodeInfo(role: "AXCell", label: name, frame: at(i)) }
    return FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["list"]),
      "list": (NodeInfo(role: "AXOutline", label: "Files", frame: CGRect(x: 0, y: 40, width: 400, height: 400)), ["r1", "r2", "r3", "r4"]),
      "r1": (row(0, selected: false, expanded: true, level: 0), ["c1"]), "c1": (cell(0, "docs"), []),
      "r2": (row(1, selected: false, level: 1), ["c2"]), "c2": (cell(1, "guide.md"), []),
      "r3": (row(2, selected: true, level: 0), ["c3"]), "c3": (cell(2, "tides.txt"), []),
      "r4": (row(3, selected: false, level: 0), ["c4"]), "c4": (cell(3, "ledger.csv"), []),
    ])
  }
  func read(_ src: FakeAX, _ options: AXTree.Options = AXTree.Options()) -> AXTree.Result {
    AXTree.render(root: "w", source: src, clip: win, maxBytes: 4096, maxDepth: 10, options: options) { $0 }
  }

  /// An unnamed row is left out of a listing and its cells are listed. One that is selected or open has something to
  /// say, so it gets a line and its cells sit under it. A level alone does not list a row: it would add a line for
  /// every row of a sidebar.
  func testAnUnnamedRowIsListedForTheStateItIsIn() {
    let res = read(files())
    XCTAssertEqual(res.text, """
      list AXOutline "Files"
        r1 AXRow "" expanded
          c1 AXCell "docs"
        c2 AXCell "guide.md"
        r3 AXRow "" selected
          c3 AXCell "tides.txt"
        c4 AXCell "ledger.csv"

      """)
    XCTAssertEqual([res.refs, res.clipped], [7, 0])
    XCTAssertFalse(res.truncated)
  }

  /// A row listed for its state is still no name for what is under it: a text that repeats the list's name is left
  /// out under such a row as it is under a row that is not listed.
  func testARowListedForItsStateNamesNothingUnderIt() {
    func list(selected: Bool) -> String {
      read(FakeAX(nodes: [
        "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["list"]),
        "list": (NodeInfo(role: "AXOutline", label: "Files", frame: CGRect(x: 0, y: 40, width: 400, height: 400)), ["r1"]),
        "r1": (NodeInfo(role: "AXRow", frame: CGRect(x: 0, y: 40, width: 400, height: 20), selected: selected), ["c1"]),
        "c1": (NodeInfo(role: "AXCell", frame: CGRect(x: 0, y: 40, width: 400, height: 20)), ["t1", "t2"]),
        "t1": (NodeInfo(role: "AXStaticText", label: "Files", frame: CGRect(x: 0, y: 40, width: 200, height: 20)), []),
        "t2": (NodeInfo(role: "AXStaticText", label: "12 items", frame: CGRect(x: 200, y: 40, width: 200, height: 20)), []),
      ])).text
    }
    XCTAssertEqual(list(selected: false), "list AXOutline \"Files\"\n  t2 AXStaticText \"12 items\"\n")
    XCTAssertEqual(list(selected: true), "list AXOutline \"Files\"\n  r1 AXRow \"\" selected\n    t2 AXStaticText \"12 items\"\n")
  }

  func testAListInNoStateReadsAsItDid() {
    let res = read(files(state: false))
    XCTAssertEqual(res.text, """
      list AXOutline "Files"
        c1 AXCell "docs"
        c2 AXCell "guide.md"
        c3 AXCell "tides.txt"
        c4 AXCell "ledger.csv"

      """)
    XCTAssertEqual(res.refs, 5)
  }

  /// A role search lists every row, flat, each with the state it is in and where it is.
  func testARoleSearchShowsEachRowsState() {
    let res = read(files(), AXTree.Options(role: "AXRow", breadcrumbs: true))
    XCTAssertEqual(res.text, """
      r1 AXRow "" expanded in Outline "Files"
      r2 AXRow "" level=1 in Outline "Files"
      r3 AXRow "" selected in Outline "Files"
      r4 AXRow "" in Outline "Files"

      """)
  }

  /// A skeleton counts what a listing would show, so a row listed for its state counts too.
  func testASkeletonCountsTheRowsAListingShows() {
    XCTAssertEqual(read(files(), AXTree.Options(skeleton: true)).text,
                   "w AXWindow \"Harbour office\" (7 elements, 0 actionable)\n  list AXOutline \"Files\" (6 elements, 0 actionable)\n")
    XCTAssertEqual(read(files(state: false), AXTree.Options(skeleton: true)).text,
                   "w AXWindow \"Harbour office\" (5 elements, 0 actionable)\n  list AXOutline \"Files\" (4 elements, 0 actionable)\n")
  }

  /// A read that gives a cut text its spare bytes prints that line again, with the state it had.
  func testALinePrintedAgainForItsWholeTextKeepsItsState() {
    let name = String(repeating: "Sailing notes for the winter timetable. ", count: 3)   // 120 characters, cut at 80 on a line
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["list"]),
      "list": (NodeInfo(role: "AXOutline", label: "Files", frame: CGRect(x: 0, y: 40, width: 400, height: 400)), ["a"]),
      "a": (NodeInfo(role: "AXRow", label: name, actions: ["AXPress"], frame: CGRect(x: 0, y: 40, width: 400, height: 20),
                     selected: true, expanded: false, level: 1), []),
    ])
    let cut = read(src), whole = read(src, AXTree.Options(full: true))
    XCTAssertEqual(cut.text, "list AXOutline \"Files\"\n  a AXRow \"" + String(name.prefix(80)) + "…\" press selected collapsed level=1\n… 1 text cut short\n")
    XCTAssertEqual(whole.text, "list AXOutline \"Files\"\n  a AXRow \"" + name + "\" press selected collapsed level=1\n")
    XCTAssertEqual([cut.clipped, whole.clipped], [1, 0])
  }

  /// A tree in a web page names its rows, so each is listed anyway and carries its state: which folder is open,
  /// which is closed and what is inside which.
  func testANamedRowCarriesItsStateWhereItIsListed() {
    func at(_ i: Int) -> CGRect { CGRect(x: 0, y: 40 + CGFloat(i) * 20, width: 400, height: 20) }
    func row(_ i: Int, _ name: String, expanded: Bool? = nil, level: Int = 0, selected: Bool = false) -> NodeInfo {
      NodeInfo(role: "AXRow", subrole: "AXOutlineRow", label: name, actions: ["AXPress"], frame: at(i), selected: selected, expanded: expanded, level: level)
    }
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["tree"]),
      "tree": (NodeInfo(role: "AXOutline", label: "Files", frame: CGRect(x: 0, y: 40, width: 400, height: 400)), ["a", "b", "c", "d"]),
      "a": (row(0, "docs", expanded: true), []), "b": (row(1, "guide.md", level: 1, selected: true), []),
      "c": (row(2, "archive", expanded: false), []), "d": (row(3, "tides.txt"), []),
    ])
    XCTAssertEqual(read(src, AXTree.Options(windowFrame: win)).text, """
      tree AXOutline "Files" @0,40 400×400
        a AXRow "docs" press expanded @0,40 400×20
        b AXRow "guide.md" press selected level=1 @0,60 400×20
        c AXRow "archive" press collapsed @0,80 400×20
        d AXRow "tides.txt" press @0,100 400×20

      """)
  }
}
