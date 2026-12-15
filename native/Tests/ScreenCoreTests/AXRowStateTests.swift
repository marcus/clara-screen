// What the state on a row's line costs, and what it leaves out. Whether a row that answered "not expanded" can open
// is one request more, asked only where a line shows the answer. Rows that are all selected say so once. A read
// that is cut does not end on a row that shows nothing, and the notes under a table count rows.
import CoreGraphics
import XCTest
@testable import ScreenCore

/// A source that keeps count of what it is asked beyond the reads every element costs.
private final class AskedAX: AXSource {
  var nodes: [String: (NodeInfo, [String])]
  /// Rows that can open, so that their "not expanded" means collapsed.
  var opens: Set<String> = []
  /// Collections read in pages of their children, as a live one is.
  var paged: Set<String> = []
  /// Whether a table counts its rows and those selected, as AppKit's does.
  var counts = true
  /// The rows asked whether they can open, and the counts asked of a table, in order.
  private(set) var asked: [String] = []
  private(set) var counted: [String] = []
  init(_ nodes: [String: (NodeInfo, [String])]) { self.nodes = nodes }
  func info(_ e: String) -> NodeInfo { nodes[e]!.0 }
  func children(_ e: String) -> [String] { nodes[e]!.1 }
  func childCount(_ e: String) -> Int? { paged.contains(e) ? nodes[e]!.1.count : nil }
  func children(_ e: String, from index: Int, maxCount: Int) -> [String]? {
    guard paged.contains(e) else { return nil }
    let kids = nodes[e]!.1, end = min(kids.count, index + maxCount)
    return index < end ? Array(kids[index..<end]) : []
  }
  func canOpen(_ e: String) -> Bool { asked.append(e); return opens.contains(e) }
  private func rows(_ e: String) -> [NodeInfo] { nodes[e]!.1.map { nodes[$0]!.0 }.filter { $0.role == "AXRow" } }
  func countRows(_ e: String) -> Int? { counted.append("rows " + e); return counts ? rows(e).count : nil }
  func countSelectedRows(_ e: String) -> Int? {
    counted.append("selected " + e)
    return counts ? rows(e).filter { $0.selected == true }.count : nil
  }
  func forget() { asked = []; counted = [] }
}

final class AXRowStateTests: XCTestCase {
  let win = CGRect(x: 0, y: 0, width: 800, height: 600)
  func at(_ i: Int) -> CGRect { CGRect(x: 0, y: 40 + CGFloat(i) * 20, width: 400, height: 20) }
  private func read(_ src: AskedAX, root: String = "w", max: Int = 4096, _ options: AXTree.Options = AXTree.Options()) -> AXTree.Result {
    AXTree.render(root: root, source: src, clip: win, maxBytes: max, maxDepth: 10, options: options) { $0 }
  }
  func text(_ info: NodeInfo) -> String { AXTree.line("e1", info, indent: 0).text }

  func testInnerCollectionCapKeepsOuterSelectedRowForItsLaterChild() {
    for paged in [false, true] {
      let src = AskedAX([
        "w": (NodeInfo(role: "AXWindow", frame: win), ["outer"]),
        "outer": (NodeInfo(role: "AXRow", frame: at(0), selected: true), ["list", "name"]),
        "list": (NodeInfo(role: "AXList", frame: at(0)), ["item"]),
        "item": (NodeInfo(role: "AXRow", label: String(repeating: "a", count: 80), frame: at(0)), []),
        "name": (NodeInfo(role: "AXStaticText", label: "Order name", frame: at(1)), []),
      ])
      if paged { src.paged = ["list"] }
      var options = AXTree.Options()
      options.collectionShare = 0.15
      let result = read(src, max: 256, options)
      XCTAssertTrue(result.text.contains("1 more rows omitted"), result.text)
      XCTAssertTrue(result.text.contains("Order name"), result.text)
      XCTAssertTrue(result.text.contains("outer AXRow \"\" selected"), result.text)

      // When the omission note cannot fit either, the whole listing stops. Nothing remains
      // under the outer row, so it must be withdrawn with its mark and counted as omitted.
      src.nodes["w"]!.1 = ["fill", "outer"]
      src.nodes["fill"] = (NodeInfo(role: "AXStaticText", label: "x", frame: at(0)), [])
      let cut = read(src, max: 60, options)
      XCTAssertTrue(cut.truncated)
      XCTAssertTrue(cut.text.hasPrefix("fill AXStaticText"), cut.text)
      XCTAssertFalse(cut.text.contains("outer AXRow"), cut.text)
      XCTAssertEqual(cut.refs, 1)
      XCTAssertEqual(cut.marks.map(\.ref), ["fill"])
      XCTAssertEqual(cut.omitted, 3, cut.text)
    }
  }

  // MARK: whether a row can open

  /// A tree in a web page. Its rows carry their names, and every one that is not open answers "not expanded",
  /// a closed folder and a file alike. Only `archive` can open.
  private func tree() -> AskedAX {
    func row(_ i: Int, _ name: String, isOpen: Bool = false, level: Int = 0) -> NodeInfo {
      NodeInfo(role: "AXRow", subrole: "AXOutlineRow", label: name, actions: ["AXPress"], frame: at(i),
               expanded: isOpen ? true : nil, level: level, mayBeCollapsed: !isOpen)
    }
    let src = AskedAX([
      "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["tree", "send"]),
      "tree": (NodeInfo(role: "AXOutline", label: "Files", frame: CGRect(x: 0, y: 40, width: 400, height: 400)), ["docs", "guide", "archive", "tides", "ledger"]),
      "docs": (row(0, "docs", isOpen: true), []), "guide": (row(1, "guide.md", level: 1), []),
      "archive": (row(2, "archive"), []), "tides": (row(3, "tides.txt"), []),
      // Below the window: left out of a read of what is in view.
      "ledger": (row(200, "ledger.csv"), []),
      "send": (NodeInfo(role: "AXButton", label: "Send order", actions: ["AXPress"], frame: CGRect(x: 420, y: 40, width: 100, height: 24)), []),
    ])
    src.opens = ["archive", "ledger"]
    return src
  }

  /// What the batched read of an element says with no request more: open, or nothing, and of a row that answered
  /// "not expanded" that the question is open. The row is collapsed once it has said that it can open.
  func testARowThatAnsweredNotExpandedIsCollapsedOnlyOnceItSaysItCanOpen() {
    /// What the read says of it, and whether the question stays open.
    func said(_ role: String, disclosing: Bool?, expanded: Bool?) -> [Bool?] {
      let answer = AXTree.expansionRead(role: role, disclosing: disclosing, expanded: expanded)
      return [answer.expanded, answer.mayBeCollapsed]
    }
    XCTAssertEqual(said("AXRow", disclosing: nil, expanded: false), [nil, true])
    XCTAssertEqual(said("AXRow", disclosing: false, expanded: false), [nil, true])
    XCTAssertEqual(said("AXRow", disclosing: false, expanded: true), [true, false])
    XCTAssertEqual(said("AXRow", disclosing: true, expanded: nil), [true, false])
    // A native outline row answers AXDisclosing false closed or empty, and nothing for AXExpanded: nothing to ask.
    XCTAssertEqual(said("AXRow", disclosing: false, expanded: nil), [nil, false])
    XCTAssertEqual(said("AXButton", disclosing: nil, expanded: false), [nil, false])
    XCTAssertEqual(said("AXButton", disclosing: nil, expanded: true), [true, false])

    var asked = 0
    let row = NodeInfo(role: "AXRow", label: "archive", mayBeCollapsed: true)
    XCTAssertEqual(text(row), "e1 AXRow \"archive\"\n", "nothing is said of a row that was not asked")
    XCTAssertEqual(text(AXTree.settled(row) { asked += 1; return true }), "e1 AXRow \"archive\" collapsed\n")
    XCTAssertEqual(text(AXTree.settled(row) { asked += 1; return false }), "e1 AXRow \"archive\"\n")
    XCTAssertEqual(asked, 2)
    XCTAssertFalse(AXTree.settled(row) { true }.mayBeCollapsed, "asked once")
    // A row that is open, and one that said nothing of it, is not asked.
    XCTAssertEqual(AXTree.settled(NodeInfo(role: "AXRow", expanded: true)) { asked += 1; return true }.expanded, true)
    XCTAssertNil(AXTree.settled(NodeInfo(role: "AXRow")) { asked += 1; return true }.expanded)
    XCTAssertEqual(asked, 2)
  }

  /// One request more for a row is one too many for every row of a long list. It is made for a row whose line is
  /// written, and for no other: not for the rows a lookup by name passes on its way, which is what a named act
  /// reads, not for a row out of view, and not by a skeleton, which writes no row's line.
  func testARowIsAskedWhetherItCanOpenOnlyWhereItsLineIsWritten() {
    let src = tree()
    XCTAssertEqual(read(src).text, """
      tree AXOutline "Files"
        docs AXRow "docs" press expanded
        guide AXRow "guide.md" press level=1
        archive AXRow "archive" press collapsed
        tides AXRow "tides.txt" press
      send AXButton "Send order" press
      … at least 1 more element out of view; scroll, or read with offscreen

      """)
    XCTAssertEqual(src.asked, ["guide", "archive", "tides"], "each row listed that answered \"not expanded\", once")

    // A lookup by name, as a named act makes it: only the row it lists.
    src.forget()
    XCTAssertEqual(read(src, AXTree.Options(exactName: "tides.txt")).uniqueRef, "tides")
    XCTAssertEqual(src.asked, ["tides"])
    src.forget()
    XCTAssertEqual(read(src, AXTree.Options(exactName: "Send order")).uniqueRef, "send")
    XCTAssertEqual(src.asked, [], "a lookup that lists no row asks none")

    // A search lists what matches, and asks those.
    src.forget()
    XCTAssertTrue(read(src, AXTree.Options(query: "archive")).text.hasPrefix("archive AXRow \"archive\" press collapsed\n"))
    XCTAssertEqual(src.asked, ["archive"])
    src.forget()
    XCTAssertEqual(read(src, AXTree.Options(role: "AXRow")).refs, 4)
    XCTAssertEqual(src.asked, ["guide", "archive", "tides"])

    // Past the view the row below the window is listed, and asked then.
    src.forget()
    XCTAssertTrue(read(src, AXTree.Options(offscreen: true)).text.contains("  ledger AXRow \"ledger.csv\" press collapsed offscreen\n"))
    XCTAssertEqual(src.asked, ["guide", "archive", "tides", "ledger"])

    // A skeleton lists containers. A named row counts whether or not it can open.
    src.forget()
    XCTAssertEqual(read(src, AXTree.Options(skeleton: true)).text, """
      w AXWindow "Harbour office" (6 elements, 5 actionable)
        tree AXOutline "Files" (4 elements, 4 actionable)
      … at least 1 more element out of view; scroll, or read with offscreen

      """)
    XCTAssertEqual(src.asked, [])

    // The row a read was asked for by ref says it on its own line, in a listing and in a skeleton.
    src.forget()
    XCTAssertEqual(read(src, root: "archive", AXTree.Options(includeRoot: true)).text, "archive AXRow \"archive\" press collapsed\n")
    XCTAssertEqual(src.asked, ["archive"])
    src.forget()
    XCTAssertEqual(read(src, root: "archive", AXTree.Options(includeRoot: true, skeleton: true)).text,
                   "archive AXRow \"archive\" press collapsed (0 elements, 0 actionable)\n")
    XCTAssertEqual(src.asked, ["archive"])
  }

  /// The helper reads a window through a source that keeps what it read (`RecordingSource`). The three questions
  /// go through it to the app: left at their defaults there, no live row would say `collapsed`.
  func testTheSourceTheHelperReadsThroughPassesTheQuestionsOn() {
    let files = tree()
    let listing = AXTree.render(root: "w", source: RecordingSource(files), clip: win, maxBytes: 4096, maxDepth: 10) { $0 }
    XCTAssertTrue(listing.text.contains("  archive AXRow \"archive\" press collapsed\n"), listing.text)
    XCTAssertEqual(files.asked, ["guide", "archive", "tides"])
    let all = crew()
    let selected = AXTree.render(root: "w", source: RecordingSource(all), clip: win, maxBytes: 4096, maxDepth: 10) { $0 }
    XCTAssertTrue(selected.text.contains("  … all 4 rows selected\n"), selected.text)
    XCTAssertEqual(all.counted, ["rows crew", "selected crew"])
  }

  /// A table in a web page: rows with no name, each holding the cell that names it, every one answering "not
  /// expanded".
  private func grid(_ n: Int = 3, opens: Set<String> = []) -> AskedAX {
    var nodes: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["grid"]),
      "grid": (NodeInfo(role: "AXTable", label: "Sailings", frame: CGRect(x: 0, y: 40, width: 400, height: 400)), (1...n).map { "r\($0)" }),
    ]
    for i in 1...n {
      nodes["r\(i)"] = (NodeInfo(role: "AXRow", frame: at(i - 1), mayBeCollapsed: true), ["c\(i)"])
      nodes["c\(i)"] = (NodeInfo(role: "AXCell", label: "Sailing \(i)", frame: at(i - 1)), [])
    }
    let src = AskedAX(nodes)
    src.opens = opens
    return src
  }

  /// A row with no name is listed only for a state it is in, so whether it is collapsed decides whether it has a
  /// line: such a row is asked, in a listing and in a skeleton, which counts what a listing shows. A row that is
  /// collapsed and has no name gets a line, as one that is expanded does.
  func testARowWithNoNameIsAskedBecauseItsLineHangsOnTheAnswer() {
    let src = grid(opens: ["r2"])
    let listing = read(src)
    XCTAssertEqual(listing.text, """
      grid AXTable "Sailings"
        c1 AXCell "Sailing 1"
        r2 AXRow "" collapsed
          c2 AXCell "Sailing 2"
        c3 AXCell "Sailing 3"

      """)
    XCTAssertEqual(src.asked, ["r1", "r2", "r3"])
    src.forget()
    XCTAssertEqual(read(src, AXTree.Options(skeleton: true)).text,
                   "w AXWindow \"Harbour office\" (5 elements, 0 actionable)\n  grid AXTable \"Sailings\" (4 elements, 0 actionable)\n")
    XCTAssertEqual(src.asked, ["r1", "r2", "r3"])
    // A lookup of a cell passes the rows by.
    src.forget()
    XCTAssertEqual(read(src, AXTree.Options(exactName: "Sailing 3")).uniqueRef, "c3")
    XCTAssertEqual(src.asked, [])
    // A row that is selected has its line whatever the answer, so the question waits for the line.
    let chosen = grid(opens: ["r1"])
    chosen.nodes["r1"]!.0.selected = true
    XCTAssertTrue(read(chosen).text.hasPrefix("grid AXTable \"Sailings\"\n  r1 AXRow \"\" selected collapsed\n    c1 AXCell \"Sailing 1\"\n"))
    XCTAssertEqual(chosen.asked, ["r1", "r2", "r3"])
  }

  /// A row with an empty frame shows nothing. In a page it is one the browser has given no frame yet, as Chromium
  /// leaves what is below the fold: out of view, counted there by a read and listed by a read past the view, so it
  /// is asked like any row with no name. Outside a page it is one its app does not show at all: it is not listed
  /// whatever it answers, so it is not asked. A skeleton counts both as a listing shows them.
  func testARowWithAnEmptyFrameIsAskedOnlyWhereItCanBeListed() {
    let empty = CGRect(x: 0, y: 600, width: 400, height: 0)
    let page = grid(opens: ["r2"])
    page.nodes["w"]!.1 = ["page"]
    page.nodes["page"] = (NodeInfo(role: "AXWebArea", label: "Timetable", frame: win), ["grid"])
    page.nodes["r2"]!.0.frame = empty
    page.nodes["c2"]!.0.frame = empty
    let inView = read(page)
    XCTAssertFalse(inView.text.contains("r2 "), inView.text)
    XCTAssertEqual(inView.offscreen, 2, "the row, which is collapsed, and the cell in it")
    XCTAssertEqual(page.asked, ["r1", "r2", "r3"])
    page.forget()
    let past = read(page, AXTree.Options(offscreen: true))
    XCTAssertTrue(past.text.contains("r2 AXRow \"\" collapsed offscreen\n"), past.text)
    XCTAssertTrue(past.text.contains("c2 AXCell \"Sailing 2\" offscreen\n"), past.text)
    XCTAssertEqual(page.asked, ["r1", "r2", "r3"])
    page.forget()
    XCTAssertEqual(read(page, AXTree.Options(skeleton: true)).offscreen, 2)
    XCTAssertEqual(page.asked, ["r1", "r2", "r3"])
    page.forget()
    let counted = read(page, AXTree.Options(skeleton: true, offscreen: true))
    XCTAssertTrue(counted.text.contains("grid AXTable \"Sailings\" (4 elements, 0 actionable)\n"), counted.text)
    XCTAssertEqual(page.asked, ["r1", "r2", "r3"])

    // In a window of an app the row has no line, the cell it holds has, and the row is not asked.
    let app = grid(opens: ["r2"])
    app.nodes["r2"]!.0.frame = empty
    let listing = read(app)
    XCTAssertEqual(listing.text, """
      grid AXTable "Sailings"
        c1 AXCell "Sailing 1"
        c2 AXCell "Sailing 2"
        c3 AXCell "Sailing 3"

      """)
    XCTAssertEqual(listing.offscreen, 0)
    XCTAssertEqual(app.asked, ["r1", "r3"])
    app.forget()
    XCTAssertEqual(read(app, AXTree.Options(skeleton: true)).text,
                   "w AXWindow \"Harbour office\" (4 elements, 0 actionable)\n  grid AXTable \"Sailings\" (3 elements, 0 actionable)\n")
    XCTAssertEqual(app.asked, ["r1", "r3"])
  }

  // MARK: every row selected

  /// A table as AppKit gives one: rows with no name, each holding the cell that names a deckhand. `named` puts the
  /// name on the row, as a list in a web page does. `echo`: a cell says what its row says. `texts`: the name is on
  /// a text inside a cell with none. `piers`: a second cell in each row. `hollowEvery`: each row at a multiple of
  /// it holds a cell that names nothing.
  private func crew(_ n: Int = 4, named: Bool = false, echo: Bool = false, texts: Bool = false, piers: Bool = false, hollowEvery: Int = 0,
                    selected: (Int) -> Bool = { _ in true }) -> AskedAX {
    var nodes: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["crew", "done"]),
      "crew": (NodeInfo(role: "AXTable", label: "Crew", frame: CGRect(x: 0, y: 40, width: 400, height: 500)), (1...n).map { "r\($0)" }),
      "done": (NodeInfo(role: "AXButton", label: "Done", actions: ["AXPress"], frame: CGRect(x: 420, y: 40, width: 60, height: 24)), []),
    ]
    for i in 1...n {
      if named {
        nodes["r\(i)"] = (NodeInfo(role: "AXRow", label: "Deckhand \(i)", actions: ["AXPress"], frame: at(i - 1), selected: selected(i)), [])
      } else {
        let hollow = hollowEvery > 0 && i % hollowEvery == 0
        nodes["r\(i)"] = (NodeInfo(role: "AXRow", frame: at(i - 1), selected: selected(i)), piers ? ["c\(i)", "p\(i)"] : ["c\(i)"])
        nodes["c\(i)"] = (NodeInfo(role: "AXCell", label: hollow || texts ? "" : "Deckhand \(i)", frame: at(i - 1), selected: echo ? selected(i) : nil),
                          texts ? ["t\(i)"] : [])
        if texts { nodes["t\(i)"] = (NodeInfo(role: "AXStaticText", label: "Deckhand \(i)", frame: at(i - 1)), []) }
        if piers { nodes["p\(i)"] = (NodeInfo(role: "AXCell", label: "Pier \(i)", frame: at(i - 1)), []) }
      }
    }
    return AskedAX(nodes)
  }

  /// Select all put a line over every row, which nearly doubled a listing and halved the names an 8 KB read
  /// shows. Where every row of a table is selected, one line under the table says so, and its rows and the cells
  /// in them go without the word. The table is asked for its two counts when the walk meets its first selected
  /// row, once.
  func testEveryRowSelectedIsSaidOnceUnderTheTable() {
    let all = crew()
    let res = read(all)
    XCTAssertEqual(res.text, """
      crew AXTable "Crew"
        … all 4 rows selected
        c1 AXCell "Deckhand 1"
        c2 AXCell "Deckhand 2"
        c3 AXCell "Deckhand 3"
        c4 AXCell "Deckhand 4"
      done AXButton "Done" press

      """)
    XCTAssertEqual([res.refs, res.clipped], [6, 0])
    XCTAssertFalse(res.truncated)
    XCTAssertEqual(all.counted, ["rows crew", "selected crew"])
    // Cells that say what their row says go without the word too, and rows that carry their names keep their lines.
    XCTAssertEqual(read(crew(echo: true)).text, res.text)
    XCTAssertEqual(read(crew(named: true)).text, """
      crew AXTable "Crew"
        … all 4 rows selected
        r1 AXRow "Deckhand 1" press
        r2 AXRow "Deckhand 2" press
        r3 AXRow "Deckhand 3" press
        r4 AXRow "Deckhand 4" press
      done AXButton "Done" press

      """)
    // A skeleton counts what the listing shows.
    XCTAssertEqual(read(crew(), AXTree.Options(skeleton: true)).text,
                   "w AXWindow \"Harbour office\" (6 elements, 1 actionable)\n  crew AXTable \"Crew\" (4 elements, 0 actionable)\n")
    // Cells with no name that say what their row says have no line either: the texts in them are what is listed,
    // and what a skeleton counts.
    XCTAssertEqual(read(crew(echo: true, texts: true)).text, """
      crew AXTable "Crew"
        … all 4 rows selected
        t1 AXStaticText "Deckhand 1"
        t2 AXStaticText "Deckhand 2"
        t3 AXStaticText "Deckhand 3"
        t4 AXStaticText "Deckhand 4"
      done AXButton "Done" press

      """)
    XCTAssertEqual(read(crew(echo: true, texts: true), AXTree.Options(skeleton: true)).text,
                   "w AXWindow \"Harbour office\" (6 elements, 1 actionable)\n  crew AXTable \"Crew\" (4 elements, 0 actionable)\n")

    // One row that is not selected, and each selected row says it on its own line, as before.
    let most = crew(echo: true) { $0 != 3 }
    XCTAssertEqual(read(most).text, """
      crew AXTable "Crew"
        r1 AXRow "" selected
          c1 AXCell "Deckhand 1" selected
        r2 AXRow "" selected
          c2 AXCell "Deckhand 2" selected
        c3 AXCell "Deckhand 3"
        r4 AXRow "" selected
          c4 AXCell "Deckhand 4" selected
      done AXButton "Done" press

      """)
    XCTAssertEqual(most.counted, ["rows crew", "selected crew"], "asked at the first selected row and not again")
    XCTAssertEqual(read(most, AXTree.Options(skeleton: true)).text,
                   "w AXWindow \"Harbour office\" (9 elements, 1 actionable)\n  crew AXTable \"Crew\" (7 elements, 0 actionable)\n")

    // A table with nothing selected is not asked.
    let none = crew { _ in false }
    XCTAssertFalse(read(none).text.contains("selected"))
    XCTAssertEqual(none.counted, [])
    // One row is no "all rows", and a table that cannot count says each row as before.
    let one = crew(1)
    XCTAssertEqual(read(one).text, "crew AXTable \"Crew\"\n  r1 AXRow \"\" selected\n    c1 AXCell \"Deckhand 1\"\ndone AXButton \"Done\" press\n")
    XCTAssertEqual(one.counted, ["rows crew"])
    let silent = crew()
    silent.counts = false
    XCTAssertEqual(read(silent).text.components(separatedBy: "AXRow \"\" selected\n").count - 1, 4)
    XCTAssertEqual(silent.counted, ["rows crew"])
  }

  /// A read that is cut counts what it left out as a whole read would have listed it. The rows of a table that are
  /// all selected have no lines there, so they are not among the elements left out: the table is asked in a read
  /// that is already cut too. And the line is a line: with no room for it the listing ends, as it does at a row
  /// that does not fit, and no row says the word in its place.
  func testRowsThatAreAllSelectedAreNotCountedAsLeftOutOfAReadThatIsCut() {
    // Cut before the table, at a button whose line does not fit: nothing is listed after it, the line of all rows
    // selected no more than the table's, though each would fit. The button, the table and its four cells are left out.
    let before = crew()
    before.nodes["w"]!.1 = ["done", "crew"]
    before.nodes["done"]!.0.label = "Send the order to the harbour office"
    let none = read(before, max: 40, AXTree.Options(capCollections: false))
    XCTAssertEqual([none.refs, none.omitted], [0, 6], none.text)
    XCTAssertFalse(none.text.contains("rows selected"), none.text)
    XCTAssertEqual(before.counted, ["rows crew", "selected crew"])
    // Cut at the line itself: the table is listed, and its cells and the button are left out.
    let atLine = read(crew(), max: 30, AXTree.Options(capCollections: false))
    XCTAssertEqual(atLine.text, """
      crew AXTable "Crew"
      … 5 more elements not listed; try skeleton
      … truncated at 30 bytes; use query, role, ref, or raise maxBytes

      """)
    XCTAssertEqual([atLine.refs, atLine.omitted], [1, 5])
    XCTAssertTrue(atLine.truncated)
    // No room for the line, though a cell's line is shorter and would fit: the listing ends there, and no cell is
    // listed with nothing said of its row.
    let tight = read(crew(12), max: 46, AXTree.Options(capCollections: false))
    XCTAssertEqual([tight.refs, tight.omitted], [1, 13], tight.text)
    // Where some rows are not selected, each selected row is one of the elements left out, as it would be listed.
    let some = read(crew { $0 != 3 }, max: 10, AXTree.Options(capCollections: false))
    XCTAssertEqual([some.refs, some.omitted], [0, 9], some.text)
  }

  /// The same where the share of the bytes that ends is not the table's own: a table that is the last thing in a
  /// list, cut by the list's share at the line of all rows selected. The table says under its own line that its
  /// twelve rows were left out, as it does at a row that does not fit, and no cell is listed with nothing said of
  /// its row, though one would have fitted.
  func testWithNoRoomForTheLineUnderAnOuterShareNoCellIsListed() {
    let src = crew(12)
    src.nodes["w"] = (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["list"])
    src.nodes["list"] = (NodeInfo(role: "AXList", label: "Boards", frame: win), (1...6).map { "n\($0)" } + ["crew"])
    for i in 1...6 {
      src.nodes["n\(i)"] = (NodeInfo(role: "AXStaticText", label: "Notice \(i)", frame: CGRect(x: 420, y: 40 + CGFloat(i) * 20, width: 300, height: 20)), [])
    }
    let whole = read(src, max: 65536).text
    XCTAssertTrue(whole.contains("  crew AXTable \"Crew\"\n    … all 12 rows selected\n    c1 AXCell \"Deckhand 1\"\n"), whole)
    // The list's share ends where the first cell's line would end, two bytes short of the line of all rows selected.
    let head = whole.components(separatedBy: "    … all 12 rows selected\n")[0].utf8.count
    let share = head - "list AXList \"Boards\"\n".utf8.count + "    c1 AXCell \"Deckhand 1\"\n".utf8.count
    let limit = (share...4 * share).first { Int(Double($0) * 0.7) >= share }!
    let cut = read(src, max: limit)
    XCTAssertFalse(cut.text.contains("AXCell"), "\(limit) bytes\n\(cut.text)")
    XCTAssertTrue(cut.text.hasSuffix("  crew AXTable \"Crew\"\n    … 12 more rows omitted; use query or maxBytes\n"), cut.text)
    XCTAssertEqual(cut.omitted, 12)
    XCTAssertTrue(cut.truncated)
  }

  /// A table inside a cell of another has rows of its own: its rows are all selected, and those of the table
  /// around it are not.
  func testATableInsideACellHasRowsOfItsOwn() {
    var nodes: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["fleet"]),
      "fleet": (NodeInfo(role: "AXTable", label: "Fleet", frame: CGRect(x: 0, y: 40, width: 600, height: 500)), ["f1", "f2"]),
      "f1": (NodeInfo(role: "AXRow", frame: at(0), selected: true), ["k1"]),
      "k1": (NodeInfo(role: "AXCell", label: "Boat 1", frame: at(0)), ["crew"]),
      "crew": (NodeInfo(role: "AXTable", label: "Crew", frame: CGRect(x: 0, y: 60, width: 400, height: 60)), ["r1", "r2", "r3"]),
      "f2": (NodeInfo(role: "AXRow", frame: at(4)), ["k2"]),
      "k2": (NodeInfo(role: "AXCell", label: "Boat 2", frame: at(4)), []),
    ]
    for i in 1...3 {
      nodes["r\(i)"] = (NodeInfo(role: "AXRow", frame: at(i), selected: true), ["c\(i)"])
      nodes["c\(i)"] = (NodeInfo(role: "AXCell", label: "Deckhand \(i)", frame: at(i)), [])
    }
    let src = AskedAX(nodes)
    XCTAssertEqual(read(src).text, """
      fleet AXTable "Fleet"
        f1 AXRow "" selected
          k1 AXCell "Boat 1"
            crew AXTable "Crew"
              … all 3 rows selected
              c1 AXCell "Deckhand 1"
              c2 AXCell "Deckhand 2"
              c3 AXCell "Deckhand 3"
        k2 AXCell "Boat 2"

      """)
    XCTAssertEqual(src.counted, ["rows fleet", "selected fleet", "rows crew", "selected crew"])
    XCTAssertEqual(read(src, AXTree.Options(skeleton: true)).text, """
      w AXWindow "Harbour office" (8 elements, 0 actionable)
        fleet AXTable "Fleet" (7 elements, 0 actionable)
          crew AXTable "Crew" (3 elements, 0 actionable)

      """)
  }

  /// The line is a listing's. A search lists each row with its state, a read of one row by ref says it of that
  /// row, and neither asks the table.
  func testASearchAndAReadByRefSayItOfEachRow() {
    let all = crew()
    XCTAssertEqual(read(all, AXTree.Options(role: "AXRow")).text,
                   "r1 AXRow \"\" selected\nr2 AXRow \"\" selected\nr3 AXRow \"\" selected\nr4 AXRow \"\" selected\n")
    XCTAssertEqual(read(all, root: "r2", AXTree.Options(includeRoot: true)).text, "r2 AXRow \"\" selected\n  c2 AXCell \"Deckhand 2\"\n")
    XCTAssertEqual(all.counted, [])
    // Nor does a read kept to the web page, which lists nothing of a table outside it.
    XCTAssertEqual(read(all, AXTree.Options(webOnly: true)).text, "… no web page in this window\n")
    XCTAssertEqual(all.counted, [])
    // A read of the table by ref is a listing of it.
    XCTAssertTrue(read(all, root: "crew", AXTree.Options(includeRoot: true)).text.hasPrefix("crew AXTable \"Crew\"\n  … all 4 rows selected\n  c1 AXCell \"Deckhand 1\"\n"))
  }

  // MARK: a read that is cut

  /// The lines of rows and cells with no name that have nothing listed under them: the next line is not under theirs.
  func bare(_ text: String) -> [String] {
    let lines = text.split(separator: "\n").map(String.init)
    func indent(_ l: String) -> Int { l.prefix { $0 == " " }.count }
    return lines.indices.filter { i in
      (lines[i].contains("AXRow \"\" ") || lines[i].contains("AXCell \"\" ")) && (i + 1 == lines.count || indent(lines[i + 1]) <= indent(lines[i]))
    }.map { lines[$0] }
  }
  func noted(_ text: String, _ what: String) -> Int? {
    text.split(separator: "\n").first { $0.contains(what) }.flatMap { line in
      line.split(separator: " ").compactMap { Int($0) }.first
    }
  }

  /// A row with no name is listed for its state with its cells under it. Where a table's share of the bytes ended
  /// between the two, the read ended on `AXRow "" selected` with nothing under it, and the note counted that row
  /// as listed. The row's line now goes with the cell that did not fit: every limit is tried, for a table read
  /// whole and for one read in pages, and the rows listed and the rows the note leaves out are all the rows.
  func testAReadCutAtATablesShareDoesNotEndOnARowThatShowsNothing() {
    for paged in [false, true] {
      var notes = 0
      for max in stride(from: 600, through: 4200, by: 13) {
        let src = crew(24) { $0 % 4 != 0 }   // not all, so each selected row has its line
        if paged { src.paged = ["crew"] }
        let res = read(src, max: max)
        XCTAssertEqual(bare(res.text), [], "max \(max) paged \(paged)\n\(res.text)")
        let cells = res.text.components(separatedBy: "AXCell \"Deckhand ").count - 1
        guard let left = noted(res.text, "more rows omitted") else { continue }
        notes += 1
        XCTAssertEqual(cells + left, 24, "max \(max) paged \(paged)\n\(res.text)")
        XCTAssertTrue(res.truncated)
      }
      XCTAssertGreaterThan(notes, 50, "the table was cut at most of the limits tried")
    }
  }

  /// The same where the whole read's limit ends the listing: the line of the row goes with the cell that did not
  /// fit, and is counted with what was left out. And where the closing lines of a read by ref take lines back to
  /// make room for themselves: a row left with nothing under it goes too.
  func testAReadCutAtItsLimitDoesNotEndOnARowThatShowsNothing() {
    var cut = 0, squeezed = 0
    for max in stride(from: 300, through: 1500, by: 7) {
      let src = crew(24) { $0 % 4 != 0 }
      let whole = read(src, max: max, AXTree.Options(capCollections: false))
      XCTAssertEqual(bare(whole.text), [], "max \(max)\n\(whole.text)")
      if whole.truncated {
        cut += 1
        // What is listed and what is left out are all there is: the table, 24 cells, 18 selected rows and a button.
        XCTAssertEqual(whole.refs + whole.omitted, 44, "max \(max)\n\(whole.text)")
      }
      let scoped = read(src, root: "crew", max: max, AXTree.Options(includeRoot: true, capCollections: false))
      XCTAssertEqual(bare(scoped.text), [], "by ref, max \(max)\n\(scoped.text)")
      XCTAssertLessThanOrEqual(scoped.text.utf8.count, max, "a read by ref holds its limit")
      if scoped.truncated {
        squeezed += 1
        XCTAssertEqual(scoped.refs + scoped.omitted, 43, "by ref, max \(max)\n\(scoped.text)")
      }
      // A read by ref whose table is cut at its share of the bytes, which has no closing lines to make room for.
      let capped = read(src, root: "crew", max: max, AXTree.Options(includeRoot: true))
      XCTAssertEqual(bare(capped.text), [], "by ref with the share, max \(max)\n\(capped.text)")
    }
    XCTAssertGreaterThan(cut, 100)
    XCTAssertGreaterThan(squeezed, 100)
  }

  /// The same for a cell with no name that says what its row says, with the text that names it under it: the
  /// row's line and the cell's go with the text that did not fit.
  func testACellThatShowsNothingGoesWithItsRow() {
    var notes = 0
    for max in stride(from: 600, through: 3000, by: 11) {
      let res = read(crew(24, echo: true, texts: true) { $0 % 4 != 0 }, max: max)
      XCTAssertEqual(bare(res.text), [], "max \(max)\n\(res.text)")
      let named = res.text.components(separatedBy: "AXStaticText \"Deckhand ").count - 1
      guard let left = noted(res.text, "more rows omitted") else { continue }
      notes += 1
      XCTAssertEqual(named + left, 24, "max \(max)\n\(res.text)")
    }
    XCTAssertGreaterThan(notes, 50, "the table was cut at most of the limits tried")
  }

  /// What is taken back is a row with nothing under it, and no more. A row whose first cell fits keeps its line and
  /// that cell where the cut falls before its second cell.
  func testARowKeepsItsLineOnceACellIsListedUnderIt() {
    var kept = 0
    for max in stride(from: 600, through: 2400, by: 7) {
      let res = read(crew(24, piers: true) { $0 % 4 != 0 }, max: max)
      XCTAssertEqual(bare(res.text), [], "max \(max)\n\(res.text)")
      let lines = res.text.components(separatedBy: "\n")
      guard let note = lines.firstIndex(where: { $0.contains("more rows omitted") }), note >= 2 else { continue }
      if lines[note - 1].contains("AXCell \"Deckhand "), lines[note - 2].contains("AXRow \"\" selected") { kept += 1 }
    }
    XCTAssertGreaterThan(kept, 10, "a cut between a row's two cells leaves the row and its first cell")
  }

  /// A selected row that holds nothing a listing names has a line with nothing under it in a whole read too. The
  /// cut did not leave it so, and it stays where the row after it does not fit: the rows listed and the rows the
  /// note leaves out are all the rows.
  func testARowThatHoldsNothingNamedIsNotTakenBackWithTheRowAfterIt() {
    var after = 0
    for max in stride(from: 300, through: 1130, by: 3) {
      let res = read(crew(19, hollowEvery: 5) { $0 % 4 != 0 }, max: max)
      guard let left = noted(res.text, "more rows omitted") else { continue }
      let lines = res.text.components(separatedBy: "\n")
      let cells = lines.filter { $0.contains("AXCell \"Deckhand ") }.count
      // Its own cell would be the next line, two levels in.
      let hollow = lines.indices.filter { lines[$0].contains("AXRow \"\" selected") && !lines[$0 + 1].hasPrefix("    ") }
      XCTAssertEqual(cells + hollow.count + left, 19, "max \(max)\n\(res.text)")
      if let last = hollow.last, lines[last + 1].contains("more rows omitted") { after += 1 }
    }
    XCTAssertGreaterThan(after, 5, "the cut fell right after such a row at some of the limits")
  }

  /// A table in a web page as it is read past the view: through its children, which are its rows, then its three
  /// columns and a header group.
  private func sailings(_ n: Int = 60) -> AskedAX {
    var kids = (1...n).map { "r\($0)" }
    var nodes: [String: (NodeInfo, [String])] = [:]
    for i in 1...n {
      nodes["r\(i)"] = (NodeInfo(role: "AXRow", frame: at(i - 1)), ["c\(i)"])
      nodes["c\(i)"] = (NodeInfo(role: "AXCell", label: "Sailing \(i)", frame: at(i - 1)), [])
    }
    for i in 1...3 {
      kids.append("col\(i)")
      nodes["col\(i)"] = (NodeInfo(role: "AXColumn", frame: CGRect(x: CGFloat(i - 1) * 130, y: 40, width: 130, height: CGFloat(n) * 20)), [])
    }
    kids.append("head")
    nodes["head"] = (NodeInfo(role: "AXGroup", frame: CGRect(x: 0, y: 20, width: 400, height: 20)), [])
    nodes["w"] = (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["grid"])
    nodes["grid"] = (NodeInfo(role: "AXTable", label: "Sailings", frame: CGRect(x: 0, y: 40, width: 400, height: 500)), kids)
    let src = AskedAX(nodes)
    src.paged = ["grid"]
    return src
  }

  /// The notes under a table say rows, and counted what was left of the table's children: a table in a web page
  /// said `28 more rows omitted` where 24 rows were left, its three columns and its header group among them. Where
  /// the table can count its rows, the notes count rows. It is asked once, and only for a note. The counts in the
  /// result are of everything left unread, as they were.
  func testTheNotesUnderATableCountRowsAndNotItsColumns() {
    let src = sailings()
    // Past the view, where the table's share of the bytes ends the listing.
    let past = read(src, max: 2048, AXTree.Options(offscreen: true))
    let listed = past.text.components(separatedBy: "AXCell \"Sailing ").count - 1
    XCTAssertGreaterThan(listed, 28)
    XCTAssertLessThan(listed, 60)
    XCTAssertEqual(noted(past.text, "more rows omitted"), 60 - listed, past.text)
    XCTAssertEqual(src.counted, ["rows grid"])
    // In view, where the read stops at the first row below the window: 28 rows fit above 600 points.
    src.forget()
    let inView = read(src)
    XCTAssertTrue(inView.text.contains("  c28 AXCell \"Sailing 28\"\n  … 32 more rows not read; scroll or read with ref grid and offscreen\n"), inView.text)
    XCTAssertEqual([inView.offscreen, inView.omitted], [36, 36])
    XCTAssertEqual(src.counted, ["rows grid"])
    // Rows all read, and what is left below the window is no row: no note of rows, and the count still says that
    // something is out of view.
    let short = sailings(20)
    short.nodes["head"]!.0.frame = CGRect(x: 0, y: 700, width: 400, height: 20)
    let below = read(short)
    XCTAssertFalse(below.text.contains("more rows"), below.text)
    XCTAssertEqual(below.offscreen, 1)
    // A table read to its end is not asked.
    src.forget()
    let whole = read(src, max: 16384, AXTree.Options(offscreen: true))
    XCTAssertFalse(whole.text.contains("more rows"), whole.text)
    XCTAssertEqual(src.counted, [])
    // One that cannot count its rows says what it has left, as before.
    src.counts = false
    XCTAssertTrue(read(src).text.contains("… 36 more rows not read; scroll or read with ref grid and offscreen\n"))

    // The same table read whole at once, as a source that does not page gives it.
    let flat = sailings()
    flat.paged = []
    let capped = read(flat, max: 2048, AXTree.Options(offscreen: true))
    let shown = capped.text.components(separatedBy: "AXCell \"Sailing ").count - 1
    XCTAssertLessThan(shown, 60)
    XCTAssertEqual(noted(capped.text, "more rows omitted"), 60 - shown, capped.text)
  }

  /// A table whose rows are followed by what a table also holds: here a header with two buttons to sort by.
  /// `headerFirst` puts it before them.
  private func headed(_ n: Int = 10, headerFirst: Bool = false) -> AskedAX {
    var kids = (1...n).map { "r\($0)" }
    var nodes: [String: (NodeInfo, [String])] = [:]
    for i in 1...n {
      nodes["r\(i)"] = (NodeInfo(role: "AXRow", frame: at(i)), ["c\(i)"])
      nodes["c\(i)"] = (NodeInfo(role: "AXCell", label: "Sailing \(i)", frame: at(i)), [])
    }
    kids.insert("head", at: headerFirst ? 0 : n)
    nodes["head"] = (NodeInfo(role: "AXGroup", frame: at(0)), ["h1", "h2"])
    nodes["h1"] = (NodeInfo(role: "AXButton", label: "Sort by pier", actions: ["AXPress"], frame: CGRect(x: 0, y: 40, width: 200, height: 20)), [])
    nodes["h2"] = (NodeInfo(role: "AXButton", label: "Sort by time", actions: ["AXPress"], frame: CGRect(x: 200, y: 40, width: 200, height: 20)), [])
    nodes["w"] = (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["grid"])
    nodes["grid"] = (NodeInfo(role: "AXTable", label: "Sailings", frame: CGRect(x: 0, y: 40, width: 400, height: 500)), kids)
    return AskedAX(nodes)
  }

  /// Where a table's share of the bytes ends in what follows its rows, every row is listed, and the note does not
  /// count the header as a row left out: it said `1 more rows omitted` there. With no row left out it gives no
  /// number, and `omitted` counts the button that is known to be missing.
  func testANoteDoesNotCountWhatFollowsTheRowsAsARow() {
    for paged in [false, true] {
      let src = headed()
      if paged { src.paged = ["grid"] }
      let whole = read(src, max: 65536).text
      XCTAssertTrue(whole.hasSuffix("  h1 AXButton \"Sort by pier\" press\n  h2 AXButton \"Sort by time\" press\n"), whole)
      // A limit under which the table's share ends ten bytes into the line of the first button.
      let lines = whole.components(separatedBy: "\n")
      let rows = lines.dropFirst().prefix { !$0.contains("AXButton") }.reduce(0) { $0 + $1.utf8.count + 1 }
      let limit = Int((Double(rows + 10) / 0.7).rounded(.up)) + 1
      let cut = read(src, max: limit)
      XCTAssertTrue(cut.text.hasSuffix("  c10 AXCell \"Sailing 10\"\n  … more omitted; use query or maxBytes\n"), "paged \(paged), \(limit) bytes\n\(cut.text)")
      XCTAssertEqual(cut.omitted, 1, "paged \(paged)")
      XCTAssertTrue(cut.truncated)
    }
  }

  /// Where the header comes before the rows the count was right, and stays so: the rows walked are counted, not
  /// the children.
  func testANoteCountsRowsWhereTheHeaderComesFirst() {
    for paged in [false, true] {
      let src = headed(26, headerFirst: true)
      if paged { src.paged = ["grid"] }
      let res = read(src, max: 700)
      XCTAssertTrue(res.text.hasPrefix("grid AXTable \"Sailings\"\n  h1 AXButton \"Sort by pier\" press\n"), res.text)
      let listed = res.text.components(separatedBy: "AXCell \"Sailing ").count - 1
      XCTAssertGreaterThan(listed, 5)
      XCTAssertLessThan(listed, 26)
      XCTAssertEqual(noted(res.text, "more rows omitted"), 26 - listed, "paged \(paged)\n\(res.text)")
    }
  }

  // MARK: rules of the words that had no test

  /// A disclosure triangle says whether it is open in its value, like a checkbox: `selected` would say it twice.
  func testADisclosureTriangleSaysItsStateInItsValue() {
    XCTAssertEqual(text(NodeInfo(role: "AXDisclosureTriangle", label: "Details", value: "1", actions: ["AXPress"], selected: true)),
                   "e1 AXDisclosureTriangle \"Details\" value=\"1\" press\n")
    XCTAssertEqual(text(NodeInfo(role: "AXDisclosureTriangle", label: "Details", actions: ["AXPress"], selected: true)),
                   "e1 AXDisclosureTriangle \"Details\" press selected\n")
  }

  /// A check mark an app writes as an emoji carries the variation selector U+FE0F, and is a check mark.
  func testACheckMarkWithTheEmojiSelectorIsChecked() {
    for mark in ["✓\u{FE0F}", "✔\u{FE0F}"] {
      XCTAssertEqual(text(NodeInfo(role: "AXMenuItem", label: "Night Sailings", actions: ["AXPress"], mark: mark)),
                     "e1 AXMenuItem \"Night Sailings\" press checked\n", mark)
    }
  }

  /// The words come in one order: selected, the mark, expanded or collapsed, the level, running.
  func testTheMarkComesAfterSelectedAndRunningComesLast() {
    XCTAssertEqual(text(NodeInfo(role: "AXMenuItem", label: "Recent", actions: ["AXPress"], selected: true, expanded: true, mark: "✓")),
                   "e1 AXMenuItem \"Recent\" press selected checked expanded\n")
    XCTAssertEqual(text(NodeInfo(role: "AXRow", label: "Recent", actions: ["AXPress"], selected: true, expanded: false, level: 2)),
                   "e1 AXRow \"Recent\" press selected collapsed level=2\n")
    XCTAssertEqual(text(NodeInfo(role: "AXMenuItem", label: "Recent", actions: ["AXPress"], selected: true, expanded: true, mark: "•")),
                   "e1 AXMenuItem \"Recent\" press selected mark=\"•\" expanded\n")
    XCTAssertEqual(text(NodeInfo(role: "AXDockItem", label: "Notes", actions: ["AXPress"], selected: true, expanded: true, running: true)),
                   "e1 AXDockItem \"Notes\" press selected expanded running\n")
  }

  /// A cell with no name is listed for its state as a row is: a selected cell that holds a text gets a line, and
  /// the text sits under it.
  func testACellWithNoNameIsListedForTheStateItIsIn() {
    func list(selected: Bool) -> String {
      read(AskedAX([
        "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["grid"]),
        "grid": (NodeInfo(role: "AXTable", label: "Sailings", frame: CGRect(x: 0, y: 40, width: 400, height: 400)), ["r1"]),
        "r1": (NodeInfo(role: "AXRow", frame: at(0)), ["c1", "c2"]),
        "c1": (NodeInfo(role: "AXCell", frame: CGRect(x: 0, y: 40, width: 200, height: 20), selected: selected), ["t1"]),
        "t1": (NodeInfo(role: "AXStaticText", label: "Pier 4", frame: CGRect(x: 0, y: 40, width: 200, height: 20)), []),
        "c2": (NodeInfo(role: "AXCell", frame: CGRect(x: 200, y: 40, width: 200, height: 20)), ["t2"]),
        "t2": (NodeInfo(role: "AXStaticText", label: "07:40", frame: CGRect(x: 200, y: 40, width: 200, height: 20)), []),
      ])).text
    }
    XCTAssertEqual(list(selected: false), "grid AXTable \"Sailings\"\n  t1 AXStaticText \"Pier 4\"\n  t2 AXStaticText \"07:40\"\n")
    XCTAssertEqual(list(selected: true), "grid AXTable \"Sailings\"\n  c1 AXCell \"\" selected\n    t1 AXStaticText \"Pier 4\"\n  t2 AXStaticText \"07:40\"\n")
  }
}
