// Reading past the visible part of the window. A default read lists what is inside the window's frame and now
// counts what it left outside it; an `offscreen` read lists that too and marks each such line; a capped table and
// an element that did not answer leave the read marked incomplete; and `webOnly` keeps a read to the page.
import CoreGraphics
import XCTest
@testable import ScreenCore

/// A source whose table is read in pages, with its on-screen rows on request, as a live table is.
private final class PagedRows: AXSource {
  var nodes: [String: (NodeInfo, [String])]
  var visible: [String]?
  var pages: [(from: Int, count: Int)] = []
  var visibleReads = 0
  init(nodes: [String: (NodeInfo, [String])]) { self.nodes = nodes }
  func info(_ e: String) -> NodeInfo { nodes[e]!.0 }
  func children(_ e: String) -> [String] { nodes[e]!.1 }
  func childCount(_ e: String) -> Int? { e == "table" ? nodes[e]!.1.count : nil }
  func children(_ e: String, from index: Int, maxCount: Int) -> [String]? {
    guard e == "table" else { return nil }
    let kids = nodes[e]!.1, end = min(kids.count, index + maxCount)
    pages.append((index, end - index))
    return index < end ? Array(kids[index..<end]) : []
  }
  func visibleRowPage(_ e: String) -> AXRowPage<String>? {
    guard e == "table", let visible else { return nil }
    visibleReads += 1
    return AXRowPage(rows: visible, header: nil, firstIndex: 0, total: nodes[e]!.1.count)
  }
}

/// A source some of whose elements do not answer, as a busy app's do not: when asked for their children (`silent`),
/// for whether they can open (`unsure`), or for their own attributes (`blank`). It gives what the helper's own source
/// gives for each, and counts an element once however many of its reads it left open (`LiveReads` in `MacAX.swift`):
/// no children, a row that cannot open, an element of the role `AXUnknown`.
private final class BusyAX: AXSource {
  let base: FakeAX
  var silent: Set<String>
  var unsure: Set<String> = [], blank: Set<String> = []
  /// The rows that can open, where they answer.
  var opens: Set<String> = []
  private(set) var unanswered = 0
  private var open: Set<String> = []
  init(_ base: FakeAX, silent: Set<String>) { self.base = base; self.silent = silent }
  private func left(_ e: String) { if open.insert(e).inserted { unanswered += 1 } }
  func info(_ e: String) -> NodeInfo {
    if blank.contains(e) { left(e); return NodeInfo(role: "AXUnknown") }
    return base.info(e)
  }
  func children(_ e: String) -> [String] {
    if silent.contains(e) { left(e); return [] }
    return base.children(e)
  }
  func canOpen(_ e: String) -> Bool {
    if unsure.contains(e) { left(e); return false }
    return opens.contains(e)
  }
}

final class AXOffscreenTests: XCTestCase {
  let win = CGRect(x: 0, y: 0, width: 800, height: 600)
  /// The closing line of a listing that left `n` elements outside the window, and of a search that did.
  func outside(_ n: Int) -> String {
    "… at least \(n) more element\(n == 1 ? "" : "s") out of view; scroll, or read with offscreen\n"
  }
  func unsearched(_ n: Int) -> String {
    "… at least \(n) element\(n == 1 ? "" : "s") out of view not searched; scroll, or search with offscreen\n"
  }

  /// A browser window on a long page: a toolbar with the address, a tab, and a web area whose heading and first
  /// line are in view while its sailings, a closing notice and a button lie below the window's bottom edge.
  func page(sailings: Int = 3) -> FakeAX {
    let below = { (i: Int) in CGRect(x: 20, y: 700 + CGFloat(i) * 40, width: 400, height: 20) }
    var nodes: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), ["toolbar", "tabs", "web"]),
      "toolbar": (NodeInfo(role: "AXToolbar", frame: CGRect(x: 0, y: 0, width: 800, height: 40)), ["address"]),
      "address": (NodeInfo(role: "AXTextField", label: "Address", value: "harbor.example/timetable",
                           frame: CGRect(x: 100, y: 8, width: 500, height: 24)), []),
      "tabs": (NodeInfo(role: "AXTabGroup", frame: CGRect(x: 0, y: 40, width: 800, height: 30)), ["tab"]),
      "tab": (NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Timetable", actions: ["AXPress"],
                       frame: CGRect(x: 0, y: 40, width: 200, height: 30)), []),
      "web": (NodeInfo(role: "AXWebArea", label: "Timetable", frame: CGRect(x: 0, y: 70, width: 800, height: 530)),
              ["h1", "intro"] + (0..<sailings).map { "s\($0)" } + ["notice", "send"]),
      "h1": (NodeInfo(role: "AXHeading", label: "Sailings", frame: CGRect(x: 20, y: 90, width: 400, height: 30)), []),
      "intro": (NodeInfo(role: "AXStaticText", label: "All boats leave from pier 4", frame: CGRect(x: 20, y: 130, width: 400, height: 20)), []),
      "notice": (NodeInfo(role: "AXStaticText", label: "Final notice: gangway seven closes at dusk", frame: below(sailings)), []),
      "send": (NodeInfo(role: "AXButton", label: "Send order", actions: ["AXPress", "AXScrollToVisible"],
                        frame: CGRect(x: 20, y: 700 + CGFloat(sailings + 1) * 40, width: 120, height: 24)), []),
    ]
    for i in 0..<sailings {
      nodes["s\(i)"] = (NodeInfo(role: "AXStaticText", label: "Sailing \(i + 1) leaves at \(7 + i % 12):15", frame: below(i)), [])
    }
    return FakeAX(nodes: nodes)
  }

  func read<S: AXSource>(_ src: S, root: String = "w", max: Int = 8192, _ o: AXTree.Options = AXTree.Options()) -> AXTree.Result
  where S.Element == String {
    AXTree.render(root: root, source: src, clip: win, maxBytes: max, maxDepth: 40, options: o) { $0 }
  }
  func lines(_ res: AXTree.Result) -> [String] { res.text.split(separator: "\n").map(String.init) }
  func line(_ res: AXTree.Result, _ ref: String) -> String? {
    lines(res).first { $0.drop(while: { $0 == " " }).hasPrefix(ref + " ") }
  }

  // MARK: a default read says what it left outside the window

  func testADefaultReadCountsWhatLiesOutsideTheWindow() {
    let res = read(page())
    XCTAssertNotNil(line(res, "h1")); XCTAssertNotNil(line(res, "intro"))
    for hidden in ["s0", "s2", "notice", "send"] { XCTAssertNil(line(res, hidden), hidden) }
    // Three sailings, the notice and the button: five elements the walk met and did not go into.
    XCTAssertEqual(res.offscreen, 5)
    XCTAssertTrue(res.text.hasSuffix(outside(5)), res.text)
    XCTAssertFalse(res.truncated, "what lies outside the window is counted apart from what a limit cut")
    XCTAssertFalse(lines(res).contains { !$0.hasPrefix("…") && $0.contains("offscreen") }, "no line in view carries the mark")
  }

  func testAListingTheByteLimitCutLeavesTheLineOutAndKeepsTheCount() {
    // Its notes already run past the limit, so this one is not added to them. The count still says it.
    let res = read(page(), max: 100)
    XCTAssertTrue(res.truncated)
    XCTAssertEqual(res.offscreen, 5)
    XCTAssertFalse(res.text.contains("out of view"), res.text)
    XCTAssertTrue(res.text.hasSuffix("… truncated at 100 bytes; use query, role, ref, or raise maxBytes\n"), res.text)
  }

  func testNothingOutsideNothingSaid() {
    var src = page(sailings: 0)
    src.nodes["web"]!.1 = ["h1", "intro"]
    let res = read(src)
    XCTAssertEqual(res.offscreen, 0)
    XCTAssertFalse(res.text.contains("out of view"), res.text)
    XCTAssertFalse(res.text.contains("offscreen"), res.text)
  }

  func testOneElementOutsideIsSingular() {
    var src = page(sailings: 0)
    src.nodes["web"]!.1 = ["h1", "intro", "send"]
    let res = read(src)
    XCTAssertEqual(res.offscreen, 1)
    XCTAssertTrue(res.text.hasSuffix(outside(1)), res.text)
  }

  // MARK: an offscreen read lists it and marks each line

  func testAnOffscreenReadListsWhatIsOutsideAndMarksEachLine() {
    let res = read(page(), AXTree.Options(offscreen: true))
    for ref in ["s0", "s1", "s2", "notice", "send"] {
      XCTAssertEqual(line(res, ref)?.contains(" offscreen"), true, ref)
    }
    for ref in ["tab", "web", "h1", "intro", "address"] {
      XCTAssertEqual(line(res, ref)?.contains("offscreen"), false, ref)
    }
    XCTAssertEqual(res.offscreen, 0, "nothing was left outside")
    XCTAssertFalse(res.text.contains("out of view"), res.text)
    XCTAssertFalse(res.truncated)
    XCTAssertEqual(res.refs, 10)
  }

  func testTheMarkFollowsTheStateWordsAndPrecedesTheBounds() {
    let res = read(page(), AXTree.Options(windowFrame: win, offscreen: true))
    // Window-local bounds past the window's 600 points say how far down it is.
    XCTAssertEqual(line(res, "send"), "  send AXButton \"Send order\" press offscreen @20,860 120×24")
    XCTAssertEqual(line(res, "notice"), "  notice AXStaticText \"Final notice: gangway seven closes at dusk\" offscreen")
    XCTAssertEqual(line(res, "tab"), "tab AXRadioButton \"Timetable\" press @0,40 200×30")
    var src = page()
    src.nodes["send"]!.0.enabled = false
    src.nodes["send"]!.0.focused = true
    XCTAssertEqual(line(read(src, AXTree.Options(windowFrame: win, offscreen: true)), "send"),
                   "  send AXButton \"Send order\" press disabled focused offscreen @20,860 120×24")
  }

  func testAQueryFindsWhatIsBelowTheFoldOnlyWhenAsked() {
    let clipped = read(page(), AXTree.Options(query: "final notice", breadcrumbs: true))
    XCTAssertEqual(clipped.refs, 0)
    XCTAssertEqual(clipped.offscreen, 5)
    XCTAssertEqual(clipped.text, unsearched(5), "a search that found nothing says where it did not look")
    XCTAssertFalse(clipped.truncated)

    let res = read(page(), AXTree.Options(query: "final notice", windowFrame: win, breadcrumbs: true, offscreen: true))
    XCTAssertEqual(res.refs, 1)
    // The breadcrumb stays the last thing on the line.
    XCTAssertEqual(res.text, "notice AXStaticText \"Final notice: gangway seven closes at dusk\" offscreen in WebArea \"Timetable\"\n")
    XCTAssertEqual(res.offscreen, 0)
  }

  func testAnExactNameBelowTheFoldIsFoundOnlyUnclipped() {
    let clipped = read(page(), AXTree.Options(role: "AXButton", exactName: "Send order"))
    XCTAssertEqual(clipped.refs, 0)
    XCTAssertNil(clipped.uniqueRef)
    XCTAssertEqual(clipped.offscreen, 5)
    let res = read(page(), AXTree.Options(role: "AXButton", exactName: "Send order", offscreen: true))
    XCTAssertEqual(res.refs, 1)
    XCTAssertEqual(res.uniqueRef, "send")
    XCTAssertEqual(res.text, "send AXButton \"Send order\" press offscreen\n")
  }

  func testWhatIsInViewStillWinsAnExactNameInADefaultRead() {
    // The same name twice: once in view, once below the fold.
    var src = page()
    src.nodes["web"]!.1.insert("top", at: 2)
    src.nodes["top"] = (NodeInfo(role: "AXButton", label: "Send order", actions: ["AXPress"], frame: CGRect(x: 20, y: 160, width: 120, height: 24)), [])
    let clipped = read(src, AXTree.Options(exactName: "Send order"))
    XCTAssertEqual(clipped.uniqueRef, "top", "what is outside the window does not compete with what is in it")
    XCTAssertEqual(clipped.offscreen, 5)
    let wide = read(src, AXTree.Options(exactName: "Send order", offscreen: true))
    XCTAssertEqual(wide.refs, 2)
    XCTAssertNil(wide.uniqueRef)
  }

  func testTheByteLimitBoundsAnOffscreenReadAndSaysSo() {
    let res = read(page(sailings: 400), max: 2000, AXTree.Options(offscreen: true))
    XCTAssertTrue(res.truncated)
    XCTAssertGreaterThan(res.omitted, 300)
    XCTAssertTrue(res.text.hasSuffix("… truncated at 2000 bytes; use query, role, ref, or raise maxBytes\n"), res.text)
    XCTAssertNotNil(line(res, "s0")); XCTAssertNil(line(res, "s399")); XCTAssertNil(line(res, "send"))
    let body = res.text.split(separator: "\n").filter { !$0.hasPrefix("…") }.joined(separator: "\n")
    XCTAssertLessThanOrEqual(body.utf8.count, 2000)
    // A search past the fold reaches the end of the same page within the same bytes.
    let found = read(page(sailings: 400), max: 2000, AXTree.Options(query: "send order", offscreen: true))
    XCTAssertEqual(found.refs, 1); XCTAssertFalse(found.truncated)
  }

  func testAnElementOutsideTheWindowAndWhatIsInsideIt() {
    // A group below the fold with two fields in it: a default read counts the group once, whatever it holds.
    var src = page(sailings: 0)
    src.nodes["web"]!.1 = ["h1", "form"]
    src.nodes["form"] = (NodeInfo(role: "AXGroup", label: "Order form", frame: CGRect(x: 20, y: 900, width: 400, height: 200)), ["name", "berth"])
    src.nodes["name"] = (NodeInfo(role: "AXTextField", label: "Name", value: "", frame: CGRect(x: 20, y: 910, width: 300, height: 24)), [])
    src.nodes["berth"] = (NodeInfo(role: "AXTextField", label: "Berth", value: "12", frame: CGRect(x: 20, y: 950, width: 300, height: 24)), [])
    let clipped = read(src)
    XCTAssertEqual(clipped.offscreen, 1)
    XCTAssertNil(line(clipped, "form"))
    let res = read(src, AXTree.Options(offscreen: true))
    XCTAssertEqual(line(res, "form"), "  form AXGroup \"Order form\" offscreen")
    XCTAssertEqual(line(res, "berth"), "    berth AXTextField \"Berth\" value=\"12\" offscreen")

    // Read by its ref: nothing of it is in view, which a default read now says, and an offscreen read lists it.
    let byRef = read(src, root: "form", AXTree.Options(includeRoot: true))
    XCTAssertEqual(byRef.refs, 0)
    XCTAssertEqual(byRef.offscreen, 1)
    XCTAssertEqual(byRef.text, outside(1))
    let whole = read(src, root: "form", AXTree.Options(includeRoot: true, offscreen: true))
    XCTAssertEqual(lines(whole).map { $0.trimmingCharacters(in: .whitespaces) }, [
      "form AXGroup \"Order form\" offscreen", "name AXTextField \"Name\" offscreen", "berth AXTextField \"Berth\" value=\"12\" offscreen",
    ])
  }

  func testAPopoverKeepsItsOwnViewport() {
    // A popover hangs past the window's right edge. What is inside its frame is in view: never marked, never counted.
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), ["pop"]),
      "pop": (NodeInfo(role: "AXPopover", frame: CGRect(x: 700, y: 100, width: 300, height: 200)), ["in", "out"]),
      "in": (NodeInfo(role: "AXButton", label: "Book", actions: ["AXPress"], frame: CGRect(x: 850, y: 120, width: 80, height: 24)), []),
      "out": (NodeInfo(role: "AXButton", label: "More", actions: ["AXPress"], frame: CGRect(x: 850, y: 400, width: 80, height: 24)), []),
    ])
    let clipped = read(src)
    XCTAssertNotNil(line(clipped, "in")); XCTAssertNil(line(clipped, "out"))
    XCTAssertEqual(clipped.offscreen, 1)
    let res = read(src, AXTree.Options(offscreen: true))
    XCTAssertEqual(line(res, "in")?.contains("offscreen"), false)
    XCTAssertEqual(line(res, "out")?.contains(" offscreen"), true)
  }

  func testAMenuBarReadHasNoWindowToBeOutsideOf() {
    // No clip: nothing is outside, with the option or without.
    for offscreen in [false, true] {
      let res = AXTree.render(root: "w", source: page(), clip: nil, maxBytes: 8192, maxDepth: 40,
                              options: AXTree.Options(offscreen: offscreen)) { $0 }
      XCTAssertEqual(res.refs, 10)
      XCTAssertEqual(res.offscreen, 0)
      XCTAssertFalse(res.text.contains("offscreen"), res.text)
    }
  }

  // MARK: rows

  /// A window on a 600-row table whose rows are 20 points tall from y = 40: the first 28 reach into the window.
  private func table(rows: Int = 600) -> PagedRows {
    var n: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Crew roster", frame: win), ["table", "done"]),
      "table": (NodeInfo(role: "AXTable", label: "Crew", frame: CGRect(x: 0, y: 40, width: 800, height: 520)), (0..<rows).map { "row\($0)" }),
      "done": (NodeInfo(role: "AXButton", label: "Done", actions: ["AXPress"], frame: CGRect(x: 700, y: 570, width: 60, height: 20)), []),
    ]
    for i in 0..<rows {
      n["row\(i)"] = (NodeInfo(role: "AXRow", label: "Deckhand \(i)", actions: ["AXPress"], frame: CGRect(x: 0, y: 40 + CGFloat(i) * 20, width: 800, height: 20)), [])
    }
    return PagedRows(nodes: n)
  }

  func testRowsBelowTheWindowAreCountedAsOutsideIt() {
    let src = table()
    let res = read(src)
    XCTAssertNotNil(line(res, "row27")); XCTAssertNil(line(res, "row28"))
    XCTAssertEqual(res.offscreen, 600 - 28)
    XCTAssertEqual(res.omitted, 600 - 28, "and stay in the count of what was not listed")
    XCTAssertTrue(res.text.contains("… 572 more rows not read; scroll or read with ref table and offscreen\n"), res.text)
    // One closing line for what is outside the window, in place of the old "more elements not listed; … use query or
    // ref": neither a query nor a ref read reached those rows.
    XCTAssertTrue(res.text.hasSuffix(outside(572)), res.text)
    XCTAssertFalse(res.text.contains("not listed"), res.text)
    XCTAssertFalse(res.truncated)
  }

  func testAnOffscreenSearchPagesThroughEveryRow() {
    let src = table()
    src.visible = (0..<28).map { "row\($0)" }
    let clipped = read(src, AXTree.Options(query: "deckhand 450"))
    XCTAssertEqual(clipped.refs, 0)
    XCTAssertEqual(clipped.offscreen, 572)
    XCTAssertEqual(clipped.text, unsearched(572))
    XCTAssertTrue(src.pages.isEmpty, "the visible rows answered")

    let res = read(src, AXTree.Options(query: "deckhand 450", offscreen: true))
    XCTAssertEqual(res.refs, 1)
    XCTAssertEqual(res.text, "row450 AXRow \"Deckhand 450\" press offscreen\n")
    XCTAssertEqual(src.pages.count, 5, "600 rows in pages of 128")
    XCTAssertEqual(src.visibleReads, 1, "an offscreen read does not ask for the rows on screen")
    XCTAssertEqual(res.offscreen, 0); XCTAssertEqual(res.omitted, 0)
    XCTAssertFalse(res.truncated)
    XCTAssertEqual(read(src, AXTree.Options(exactName: "Deckhand 450", offscreen: true)).uniqueRef, "row450")
  }

  func testAnOffscreenListingOfATableIsCappedAndSaysTruncated() {
    let src = table()
    let res = read(src, max: 4000, AXTree.Options(offscreen: true))
    XCTAssertNotNil(line(res, "row0"))
    XCTAssertEqual(line(res, "row40")?.contains(" offscreen"), true, "rows past the window are listed")
    let listed = lines(res).filter { $0.contains("AXRow") }.count
    XCTAssertTrue(res.text.contains("… \(600 - listed) more rows omitted; use query or maxBytes\n"), res.text)
    XCTAssertNotNil(line(res, "done"), "the cap leaves room for what follows the table")
    XCTAssertTrue(res.truncated)
    XCTAssertEqual(res.offscreen, 0)
  }

  // MARK: a capped table is a truncated read

  func testACappedTableSaysTruncated() {
    // 400 rows, all in view of a tall window: the table's share of the bytes runs out, which the note has always said.
    var nodes: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Crew roster", frame: win), ["table", "done"]),
      "table": (NodeInfo(role: "AXTable", label: "Crew", frame: CGRect(x: 0, y: 40, width: 800, height: 520)), (0..<400).map { "row\($0)" }),
      "done": (NodeInfo(role: "AXButton", label: "Done", actions: ["AXPress"], frame: CGRect(x: 700, y: 570, width: 60, height: 20)), []),
    ]
    for i in 0..<400 {
      nodes["row\(i)"] = (NodeInfo(role: "AXRow", label: "Deckhand \(i)", actions: ["AXPress"], frame: CGRect(x: 0, y: 60, width: 800, height: 20)), [])
    }
    let res = read(FakeAX(nodes: nodes), max: 4000)
    let listed = lines(res).filter { $0.contains("AXRow") }.count
    XCTAssertTrue(res.text.contains("… \(400 - listed) more rows omitted; use query or maxBytes\n"), res.text)
    XCTAssertTrue(res.truncated, "rows were left out, so the read is not whole")
    XCTAssertFalse(res.text.contains("truncated at 4000 bytes"), "the rows note already says what to do")
    XCTAssertNotNil(line(res, "done"))
    XCTAssertLessThanOrEqual(res.text.utf8.count, 4000)
    // A table that fits is not truncated, and a search is never capped.
    XCTAssertFalse(read(FakeAX(nodes: nodes), max: 65536).truncated)
    let found = read(FakeAX(nodes: nodes), max: 4000, AXTree.Options(exactName: "Deckhand 399"))
    XCTAssertEqual(found.uniqueRef, "row399"); XCTAssertFalse(found.truncated)
  }

  // MARK: an element that does not answer

  func testAnElementThatDoesNotAnswerLeavesTheReadIncomplete() {
    let src = BusyAX(page(), silent: ["web"])
    let res = read(src)
    XCTAssertEqual(res.unanswered, 1)
    XCTAssertTrue(res.truncated, "the page may hold anything")
    XCTAssertTrue(res.text.hasSuffix("… 1 element did not answer and may hold more; read again\n"), res.text)
    XCTAssertNotNil(line(res, "web")); XCTAssertNil(line(res, "h1"))
    XCTAssertFalse(res.cacheable, "a read the app did not finish answering is not kept")
    // One match elsewhere cannot be called the only one.
    let found = read(BusyAX(page(), silent: ["web"]), AXTree.Options(exactName: "Address"))
    XCTAssertEqual(found.refs, 1)
    XCTAssertNil(found.uniqueRef)
    XCTAssertTrue(found.truncated)
  }

  func testABusyAppDoesNotReadAsAnEmptyOne() {
    let res = read(BusyAX(page(), silent: ["w"]))
    XCTAssertEqual(res.refs, 0)
    XCTAssertTrue(res.truncated)
    XCTAssertEqual(res.text, "… 1 element did not answer and may hold more; read again\n")
    let two = read(BusyAX(page(), silent: ["toolbar", "web"]))
    XCTAssertEqual(two.unanswered, 2)
    XCTAssertTrue(two.text.hasSuffix("… 2 elements did not answer and may hold more; read again\n"), two.text)
    let skeleton = read(BusyAX(page(), silent: ["web"]), AXTree.Options(skeleton: true))
    XCTAssertTrue(skeleton.truncated)
    XCTAssertEqual(skeleton.unanswered, 1)
  }

  /// An outline of three closed rows, the last with no name, and a text after it.
  func closedRows() -> FakeAX {
    let at = { (i: Int) in CGRect(x: 0, y: 40 + CGFloat(i) * 20, width: 800, height: 20) }
    return FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Harbour office", frame: win), ["files", "note"]),
      "files": (NodeInfo(role: "AXOutline", label: "Files", frame: CGRect(x: 0, y: 40, width: 800, height: 200)), ["archive", "charts", "r3"]),
      "archive": (NodeInfo(role: "AXRow", label: "archive", frame: at(0), mayBeCollapsed: true), []),
      "charts": (NodeInfo(role: "AXRow", label: "charts", frame: at(1), mayBeCollapsed: true), []),
      "r3": (NodeInfo(role: "AXRow", frame: at(2), mayBeCollapsed: true), ["c3"]),
      "c3": (NodeInfo(role: "AXCell", label: "tides", frame: at(2)), []),
      "note": (NodeInfo(role: "AXStaticText", label: "Closed at dusk", frame: CGRect(x: 0, y: 300, width: 400, height: 20)), []),
    ])
  }

  /// A closed row that did not say whether it can open is listed as one that cannot, and one with no name, which is
  /// listed only for such a state, has no line: the state is left off, never wrong. The read says it is not whole.
  func testARowThatDoesNotSayWhetherItCanOpenLeavesTheReadIncomplete() {
    let answered = BusyAX(closedRows(), silent: [])
    answered.opens = ["archive", "charts", "r3"]
    let whole = read(answered)
    XCTAssertEqual(whole.text, "files AXOutline \"Files\"\n  archive AXRow \"archive\" collapsed\n  charts AXRow \"charts\" collapsed\n"
                   + "  r3 AXRow \"\" collapsed\n    c3 AXCell \"tides\"\nnote AXStaticText \"Closed at dusk\"\n")
    XCTAssertEqual(whole.unanswered, 0); XCTAssertFalse(whole.truncated); XCTAssertTrue(whole.cacheable)

    let busy = BusyAX(closedRows(), silent: [])
    busy.opens = ["archive", "charts", "r3"]
    busy.unsure = ["charts", "r3"]
    let res = read(busy)
    XCTAssertEqual(res.text, "files AXOutline \"Files\"\n  archive AXRow \"archive\" collapsed\n  charts AXRow \"charts\"\n"
                   + "  c3 AXCell \"tides\"\nnote AXStaticText \"Closed at dusk\"\n… 2 elements did not answer and may hold more; read again\n")
    XCTAssertEqual(res.unanswered, 2)
    XCTAssertTrue(res.truncated, "a row may be closed where the read shows none")
    XCTAssertFalse(res.cacheable)
    // A lookup by name asks no row, so it leaves nothing open.
    let found = read(busy, AXTree.Options(exactName: "Closed at dusk"))
    XCTAssertEqual(found.uniqueRef, "note"); XCTAssertEqual(found.unanswered, 0)
  }

  /// An element whose own attributes did not come has no line, and what is under it is listed where it stood. The
  /// read says it is not whole. One that also left its children unread counts once.
  func testAnElementWhoseAttributesDidNotComeLeavesTheReadIncomplete() {
    let busy = BusyAX(closedRows(), silent: [])
    busy.opens = ["archive", "charts", "r3"]
    busy.blank = ["charts", "r3"]
    let res = read(busy)
    XCTAssertEqual(res.text, "files AXOutline \"Files\"\n  archive AXRow \"archive\" collapsed\n  c3 AXCell \"tides\"\n"
                   + "note AXStaticText \"Closed at dusk\"\n… 2 elements did not answer and may hold more; read again\n")
    XCTAssertEqual(res.unanswered, 2); XCTAssertTrue(res.truncated); XCTAssertFalse(res.cacheable)

    let hung = BusyAX(closedRows(), silent: ["r3"])
    hung.blank = ["r3"]
    let one = read(hung)
    XCTAssertEqual(one.unanswered, 1)
    XCTAssertTrue(one.text.hasSuffix("note AXStaticText \"Closed at dusk\"\n… 1 element did not answer and may hold more; read again\n"), one.text)
    XCTAssertNil(line(one, "c3"))
  }

  func testAnAnsweredReadSaysNothingOfIt() {
    let res = read(BusyAX(page(), silent: []))
    XCTAssertEqual(res.unanswered, 0)
    XCTAssertFalse(res.truncated)
    XCTAssertFalse(res.text.contains("did not answer"))
    XCTAssertTrue(res.cacheable)
  }

  func testOnlyACallThatCouldNotCompleteCountsAsUnanswered() {
    XCTAssertTrue(AXCode.unanswered(AXCode.cannotComplete))
    for code in [AXCode.success, AXCode.failure, AXCode.invalidUIElement, AXCode.attributeUnsupported, AXCode.noValue, AXCode.apiDisabled] {
      XCTAssertFalse(AXCode.unanswered(code), "\(code)")
    }
  }

  // MARK: skeleton

  func testASkeletonLooksPastTheWindowOnlyWhenAsked() {
    var src = page(sailings: 0)
    src.nodes["web"]!.1 = ["h1", "intro", "form"]
    src.nodes["form"] = (NodeInfo(role: "AXGroup", label: "Order form", frame: CGRect(x: 20, y: 900, width: 400, height: 200)), ["name", "send"])
    src.nodes["name"] = (NodeInfo(role: "AXTextField", label: "Name", value: "", frame: CGRect(x: 20, y: 910, width: 300, height: 24)), [])
    src.nodes["send"]!.0.frame = CGRect(x: 20, y: 950, width: 120, height: 24)
    let clipped = read(src, AXTree.Options(skeleton: true))
    XCTAssertNil(line(clipped, "form"))
    XCTAssertEqual(clipped.offscreen, 1)
    XCTAssertTrue(clipped.text.hasSuffix(outside(1)), clipped.text)
    let res = read(src, AXTree.Options(skeleton: true, offscreen: true))
    XCTAssertEqual(line(res, "form"), "    form AXGroup \"Order form\" offscreen (2 elements, 2 actionable)")
    XCTAssertEqual(line(res, "web"), "  web AXWebArea \"Timetable\" (5 elements, 2 actionable)")
    XCTAssertEqual(res.offscreen, 0)
  }

  // MARK: only the page

  func testWebOnlyListsWhatIsInsideThePage() {
    let res = read(page(), AXTree.Options(webOnly: true))
    XCTAssertEqual(lines(res).filter { !$0.hasPrefix("…") }.map { $0.trimmingCharacters(in: .whitespaces) }, [
      "h1 AXHeading \"Sailings\"", "intro AXStaticText \"All boats leave from pier 4\"",
    ], "not the tab, the address field or the web area's own line")
    XCTAssertEqual(res.refs, 2)
    XCTAssertEqual(res.offscreen, 5, "what is outside the window is still counted")
  }

  func testWebOnlyKeepsASearchFromMatchingTheTabAndTheAddress() {
    // The page's name is on its tab, in its address and on the web area before any of the page is there.
    var src = page()
    src.nodes["h1"]!.0.label = "Timetable"
    let whole = read(src, AXTree.Options(query: "timetable"))
    XCTAssertEqual(Set(lines(whole).filter { !$0.hasPrefix("…") }.map { String($0.split(separator: " ")[0]) }), ["tab", "web", "h1", "address"])
    let scoped = read(src, AXTree.Options(query: "timetable", webOnly: true))
    XCTAssertEqual(scoped.refs, 1)
    XCTAssertEqual(line(scoped, "h1"), "h1 AXHeading \"Timetable\"")
    // Before the page has drawn anything, the search finds nothing instead of the tab.
    src.nodes["web"]!.1 = []
    XCTAssertEqual(read(src, AXTree.Options(query: "timetable", webOnly: true)).refs, 0)
    XCTAssertEqual(read(src, AXTree.Options(exactName: "Timetable", webOnly: true)).refs, 0)
  }

  func testWebOnlyWithOffscreenReadsTheWholePage() {
    let res = read(page(), AXTree.Options(webOnly: true, offscreen: true))
    XCTAssertEqual(res.refs, 7)
    XCTAssertEqual(line(res, "send"), "send AXButton \"Send order\" press offscreen")
    XCTAssertNil(line(res, "tab")); XCTAssertNil(line(res, "address")); XCTAssertNil(line(res, "web"))
  }

  func testInWebGoesWithAWholeWindowRead() throws {
    XCTAssertFalse(try AXTree.webScope(nil, ref: false, menubar: false, skeleton: false))
    XCTAssertFalse(try AXTree.webScope(nil, ref: true, menubar: true, skeleton: true), "nothing asked, nothing refused")
    XCTAssertTrue(try AXTree.webScope("web", ref: false, menubar: false, skeleton: false))
    for (ref, menubar, skeleton) in [(true, false, false), (false, true, false), (false, false, true)] {
      XCTAssertThrowsError(try AXTree.webScope("web", ref: ref, menubar: menubar, skeleton: skeleton)) {
        XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest)
      }
    }
    // A scope the helper does not know is refused, never read as the whole window.
    for other in ["", "page", "window", "Web"] {
      XCTAssertThrowsError(try AXTree.webScope(other, ref: false, menubar: false, skeleton: false)) {
        XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest)
      }
    }
  }

  func testWebOnlyInAWindowWithNoPageSaysSo() {
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Crew roster", frame: win), ["done"]),
      "done": (NodeInfo(role: "AXButton", label: "Done", actions: ["AXPress"], frame: CGRect(x: 700, y: 570, width: 60, height: 20)), []),
    ])
    let res = read(src, AXTree.Options(webOnly: true))
    XCTAssertEqual(res.refs, 0)
    XCTAssertEqual(res.text, "… no web page in this window\n")
    XCTAssertFalse(res.truncated)
    XCTAssertFalse(read(page(), AXTree.Options(webOnly: true)).text.contains("no web page"))
  }

  func testAPageOutOfViewIsStillAPage() {
    // The web area itself lies below the window's bottom edge: the window has a page, it is only not in view.
    var src = page(sailings: 0)
    src.nodes["web"]!.0.frame = CGRect(x: 0, y: 700, width: 800, height: 530)
    let res = read(src, AXTree.Options(webOnly: true))
    XCTAssertEqual(res.refs, 0)
    XCTAssertEqual(res.offscreen, 1)
    XCTAssertEqual(res.text, outside(1))
    let wide = read(src, AXTree.Options(webOnly: true, offscreen: true))
    XCTAssertEqual(wide.refs, 4, "the heading, the line, the notice and the button")
    XCTAssertFalse(wide.text.contains("no web page"), wide.text)
  }

  // MARK: beside text that is cut, and text made whole

  let longIntro = (1...6).map { "Boat \($0) leaves from pier 4." }.joined(separator: " ")
  let longNotice = "Final notice: " + (1...5).map { "gangway \($0) closes at dusk." }.joined(separator: " ")

  /// The page with a first line too long for a listing, in view, and a notice too long for one, below the fold.
  func wordy() -> FakeAX {
    var src = page()
    src.nodes["intro"]!.0.label = longIntro
    src.nodes["notice"]!.0.label = longNotice
    return src
  }

  func testTheLineAboutCutTextsComesBeforeTheOneAboutWhatLiesOutside() {
    XCTAssertGreaterThan(longIntro.count, 80); XCTAssertGreaterThan(longNotice.count, 80)
    let res = read(wordy())
    XCTAssertEqual(res.clipped, 1, "the notice is not listed, so it is not counted as cut")
    XCTAssertEqual(res.offscreen, 5)
    XCTAssertFalse(res.truncated)
    XCTAssertEqual(Array(lines(res).suffix(2)), ["… 1 text cut short", String(outside(5).dropLast())])
    // An offscreen read lists the notice too, cut like any other line and marked after its text.
    let wide = read(wordy(), AXTree.Options(offscreen: true))
    XCTAssertEqual(wide.clipped, 2)
    XCTAssertEqual(wide.offscreen, 0)
    XCTAssertEqual(line(wide, "notice")?.trimmingCharacters(in: .whitespaces), "notice AXStaticText \"\(String(longNotice.prefix(80)))…\" offscreen")
    XCTAssertEqual(lines(wide).last, "… 2 texts cut short")
  }

  func testATextMadeWholeKeepsItsLinesMark() {
    // `full` prints a line again with more of its text: what follows the text, the mark too, stays as it was.
    let plain = read(wordy(), AXTree.Options(offscreen: true))
    let full = read(wordy(), AXTree.Options(full: true, offscreen: true))
    XCTAssertEqual(full.clipped, 0)
    XCTAssertEqual(line(full, "notice")?.trimmingCharacters(in: .whitespaces), "notice AXStaticText \"\(longNotice)\" offscreen")
    XCTAssertEqual(line(full, "intro")?.trimmingCharacters(in: .whitespaces), "intro AXStaticText \"\(longIntro)\"")
    XCTAssertEqual(full.refs, plain.refs)
    XCTAssertEqual(lines(full).filter { $0.hasSuffix(" offscreen") }.count, lines(plain).filter { $0.hasSuffix(" offscreen") }.count)
    // With too few bytes for all of it, the size comes after the text and the mark after the size.
    var long = wordy()
    long.nodes["notice"]!.0.label = "Final notice: " + (1...400).map { "gangway \($0) closes at dusk." }.joined(separator: " ")
    let tight = read(long, max: 2048, AXTree.Options(full: true, offscreen: true))
    let bytes = long.nodes["notice"]!.0.label.utf8.count
    XCTAssertTrue(line(tight, "notice")?.hasSuffix("…\" labelBytes=\(bytes) offscreen") ?? false, line(tight, "notice") ?? "")
    XCTAssertEqual(tight.refs, plain.refs, "no element is given up for the text")
    XCTAssertEqual(tight.clipped, 1)
    XCTAssertFalse(tight.truncated)
  }

  func testTheOnlyMatchOutOfViewIsNamedWhenItsLineIsCut() {
    // A search past the visible part whose one match shows its text only in part: its text is read beside the line.
    let res = read(wordy(), AXTree.Options(query: "gangway 5", offscreen: true))
    XCTAssertEqual(res.refs, 1)
    XCTAssertEqual(res.soleRef, "notice")
    XCTAssertEqual(res.clipped, 1)
    XCTAssertEqual(lines(res), ["notice AXStaticText \"\(String(longNotice.prefix(80)))…\" offscreen"])
    // Asked for, the part that matched follows the text and the mark follows that.
    let part = read(wordy(), AXTree.Options(query: "gangway 5", excerpt: true, offscreen: true))
    XCTAssertEqual(lines(part).count, 1)
    XCTAssertTrue(lines(part)[0].hasPrefix("notice AXStaticText \"\(String(longNotice.prefix(80)))…\" match=\"…"), lines(part)[0])
    XCTAssertTrue(lines(part)[0].contains("gangway 5 closes at dusk"), lines(part)[0])
    XCTAssertTrue(lines(part)[0].hasSuffix("\" offscreen"), lines(part)[0])
  }

  func testAReadByRefHoldsItsLimitWithWhatLiesOutsideSaidWhereItFits() {
    // The page read by its ref: the line about what lies outside is one of its notes, and whole text takes only
    // the bytes the lines and the notes left.
    var src = wordy()
    src.nodes["web"]!.0.label = (1...12).map { "Timetable \($0)" }.joined(separator: ", ")
    XCTAssertGreaterThan(src.nodes["web"]!.0.label.count, 80)
    let opts = AXTree.Options(includeRoot: true)
    var said = 0, whole = 0
    for limit in stride(from: 40, through: 900, by: 3) {
      let res = read(src, root: "web", max: limit, opts)
      XCTAssertLessThanOrEqual(res.text.utf8.count, limit, "\(limit)")
      XCTAssertEqual(res.offscreen, 5, "\(limit)")
      if res.text.contains(outside(5)) { said += 1 }
      if res.text.contains(src.nodes["web"]!.0.label) {
        whole += 1
        XCTAssertTrue(res.text.contains(outside(5)), "the note is not given up for the title: \(limit)")
      }
    }
    XCTAssertGreaterThan(said, 100)
    XCTAssertGreaterThan(whole, 50)
  }

  func testASkeletonSaysWhatLiesOutsideAndThenWhatItCut() {
    var src = wordy()
    src.nodes["web"]!.0.label = (1...12).map { "Timetable \($0)" }.joined(separator: ", ")
    let res = read(src, AXTree.Options(skeleton: true))
    XCTAssertEqual(res.offscreen, 5)
    XCTAssertEqual(res.clipped, 1)
    XCTAssertEqual(Array(lines(res).suffix(2)), [String(outside(5).dropLast()), "… 1 text cut short"])
  }
}
