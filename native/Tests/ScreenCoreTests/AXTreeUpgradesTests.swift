// Model-affordable trees: window-local bounds, skeletons, open surfaces, search breadcrumbs, counted
// truncation, a wall-clock budget, unnamed rows and cells pruned, and refs that see the element's info.
import CoreGraphics
import XCTest
@testable import ScreenCore

/// A clock that moves one second each time it is read.
private final class StepClock {
  var t = Date(timeIntervalSince1970: 0)
  func now() -> Date { t += 1; return t }
}

final class AXTreeUpgradesTests: XCTestCase {
  func testLineSeparatorsStayInsideOneOutlineLine() {
    let value = "one\ntwo\rthree\r\nfour\u{2028}five\u{2029}six"
    let flat = "one two three four five six"
    XCTAssertEqual(AXTree.clean(value, 60), flat)
    var src = app()
    src.nodes["find"]!.0.value = value
    let result = render(src, root: "find", AXTree.Options(includeRoot: true))
    XCTAssertEqual(result.text, "find AXTextField \"Find\" value=\"\(flat)\"\n")
  }

  func testRefShowsFullValueOnlyOnRequestedElement() {
    var src = app()
    let path = String(repeating: "folder/", count: 20) + "report.txt"
    src.nodes["find"]!.0.value = path
    let preview = "value=\"" + String(path.prefix(60)) + "…\""
    XCTAssertTrue(render(src).text.contains(preview))
    XCTAssertTrue(render(src, root: "tb", AXTree.Options(includeRoot: true)).text.contains(preview))
    let result = render(src, root: "find", AXTree.Options(includeRoot: true))
    XCTAssertTrue(result.text.contains("value=\"\(path)\""))
    XCTAssertFalse(result.truncated)
    XCTAssertEqual(result.refs, 1)
  }

  func testSmallExplicitRefBudgetIsNotRaisedToTheTreeMinimum() {
    let src = app()
    XCTAssertEqual(AXTree.byteBudget(80), 512)
    XCTAssertEqual(AXTree.byteBudget(80, scoped: true), 80)
    for skeleton in [false, true] {
      let opts = AXTree.Options(includeRoot: true, skeleton: skeleton)
      let result = render(src, root: "find", max: AXTree.byteBudget(8, scoped: true), opts)
      XCTAssertTrue(result.truncated)
      XCTAssertEqual(result.refs, 0)
      XCTAssertEqual(result.text, "")
    }
  }

  func testRefLimitsValueInUTF8BytesAndKeepsBounds() {
    var src = app()
    let value = String(repeating: "🍊", count: 300)
    src.nodes["find"]!.0.value = value
    let opts = AXTree.Options(includeRoot: true, windowFrame: win)
    let full = render(src, root: "find", opts)
    XCTAssertEqual(render(src, root: "find", max: full.text.utf8.count, opts).text, full.text)
    for limit in 512...515 {
      let result = render(src, root: "find", max: limit, opts)
      XCTAssertTrue(result.truncated)
      XCTAssertEqual(result.refs, 1)
      XCTAssertLessThanOrEqual(result.text.utf8.count, limit)
      XCTAssertTrue(result.text.contains("🍊…\" @60,10 120×20"))
      XCTAssertFalse(result.text.contains("�"))
    }
  }

  func testTransientReadsAreNeverCacheHits() {
    XCTAssertTrue(render(app()).cacheable)
    XCTAssertFalse(render(app(), AXTree.Options(query: "missing item")).cacheable)
    XCTAssertFalse(render(app(), surfaces: ["sheet"]).cacheable)
    var incomplete = render(app())
    incomplete.timedOut = true
    XCTAssertFalse(incomplete.cacheable)
  }

  let win = CGRect(x: 100, y: 200, width: 800, height: 600)
  func r(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat = 40, _ h: CGFloat = 20) -> CGRect { CGRect(x: 100 + x, y: 200 + y, width: w, height: h) }
  func lines(_ res: AXTree.Result) -> [String] { res.text.split(separator: "\n").map(String.init) }
  func render(_ src: FakeAX, root: String = "w", max: Int = 8192, _ o: AXTree.Options = AXTree.Options(),
              surface: String? = nil, surfaces: [String] = []) -> AXTree.Result {
    AXTree.render(root: root, source: src, clip: win, maxBytes: max, maxDepth: 40, options: o, surface: surface, surfaces: surfaces) { $0 }
  }
  /// The prefix the agent host's matchElement reads: ref, role, then an optional quoted name.
  func hostParse(_ line: String) -> (ref: String, role: String, name: String?)? {
    guard let m = line.range(of: #"^\s*(\S+)\s+(\S+)\s*(?:"([^"]*)")?"#, options: .regularExpression) else { return nil }
    let head = String(line[m]).trimmingCharacters(in: .whitespaces)
    let parts = head.split(separator: " ", maxSplits: 2).map(String.init)
    let name = parts.count > 2 ? String(parts[2].dropFirst().dropLast()) : nil
    return (parts[0], parts[1], name)
  }

  // A small app: toolbar, a sidebar outline, a table of rows whose cells hold buttons, an inspector group, a sheet.
  func app(rows: Int = 3) -> FakeAX {
    var n: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Docs", frame: win), ["tb", "split", "insp", "anon", "emptyScroll", "sheet", "close"]),
      "close": (NodeInfo(role: "AXButton", subrole: "AXCloseButton", actions: ["AXPress"], frame: r(5, 5, 12, 12)), []),
      "tb": (NodeInfo(role: "AXToolbar", frame: r(0, 0, 800, 40)), ["open", "find"]),
      "open": (NodeInfo(role: "AXButton", label: "Open", actions: ["AXPress"], frame: r(10.4, 10.6, 30.2, 19.5)), []),
      "find": (NodeInfo(role: "AXTextField", subrole: "AXSearchField", label: "Find", value: "", frame: r(60, 10, 120, 20)), []),
      "split": (NodeInfo(role: "AXSplitGroup", frame: r(0, 40, 800, 400)), ["side", "main"]),
      "side": (NodeInfo(role: "AXScrollArea", frame: r(0, 40, 150, 400)), ["outline"]),
      "outline": (NodeInfo(role: "AXOutline", subrole: "AXSourceList", label: "Sidebar", frame: r(0, 40, 150, 400)), ["s1", "s2"]),
      "s1": (NodeInfo(role: "AXRow", label: "Recents", actions: ["AXPress"], frame: r(0, 50, 150, 20)), []),
      "s2": (NodeInfo(role: "AXRow", label: "Shared", frame: r(0, 70, 150, 20)), []),
      "main": (NodeInfo(role: "AXScrollArea", frame: r(150, 40, 650, 400)), ["table"]),
      "table": (NodeInfo(role: "AXTable", label: "Files", frame: r(150, 40, 650, 400)), (0..<rows).map { "row\($0)" }),
      "insp": (NodeInfo(role: "AXGroup", label: "Inspector", frame: r(0, 440, 800, 100)), ["wrap", "note"]),
      "wrap": (NodeInfo(role: "AXCheckBox", label: "Wrap", value: "0", actions: ["AXPress"], frame: r(10, 450)), []),
      "note": (NodeInfo(role: "AXStaticText", label: "Saved", frame: r(60, 450)), []),
      "anon": (NodeInfo(role: "AXGroup", frame: r(0, 540, 800, 20)), ["hint"]),
      "hint": (NodeInfo(role: "AXStaticText", label: "Hint", frame: r(0, 540)), []),
      "emptyScroll": (NodeInfo(role: "AXScrollArea", frame: r(0, 560, 800, 20)), []),
      "sheet": (NodeInfo(role: "AXSheet", label: "Save", frame: r(200, 40, 400, 200)), ["tabs", "ok"]),
      "tabs": (NodeInfo(role: "AXTabGroup", label: "Format", frame: r(210, 60, 380, 100)), ["pdf"]),
      "pdf": (NodeInfo(role: "AXRadioButton", label: "PDF", value: "1", actions: ["AXPress"], frame: r(220, 70)), []),
      "ok": (NodeInfo(role: "AXButton", label: "Save", actions: ["AXPress"], frame: r(500, 200)), []),
    ]
    for i in 0..<rows {
      // Finder-like rows: no name, only a context menu; the cell is unnamed too; the button inside is what matters.
      n["row\(i)"] = (NodeInfo(role: "AXRow", actions: ["AXShowMenu", "AXScrollToVisible"], frame: r(150, 50 + CGFloat(i) * 20, 650, 20)), ["cell\(i)"])
      n["cell\(i)"] = (NodeInfo(role: "AXCell", frame: r(150, 50 + CGFloat(i) * 20, 650, 20)), ["btn\(i)"])
      n["btn\(i)"] = (NodeInfo(role: "AXButton", label: "file\(i).txt", actions: ["AXPress"], frame: r(160, 50 + CGFloat(i) * 20, 200, 20)), [])
    }
    return FakeAX(nodes: n)
  }

  // MARK: 1. window-local bounds

  func testActionableLinesEndWithWindowLocalBoundsAndKeepTheirPrefix() {
    let l = lines(render(app(), AXTree.Options(windowFrame: win)))
    let open = l.first { $0.contains("\"Open\"") }!
    XCTAssertEqual(open.trimmingCharacters(in: .whitespaces), "open AXButton \"Open\" press @10,11 30×20", "rounded, relative to the window")
    XCTAssertTrue(l.contains { $0.trimmingCharacters(in: .whitespaces) == "find AXTextField \"Find\" @60,10 120×20" },
                  "text roles are actionable without actions: \(l)")
    XCTAssertTrue(l.contains { $0.trimmingCharacters(in: .whitespaces) == "note AXStaticText \"Saved\"" }, "plain text carries no bounds")
    XCTAssertTrue(l.contains { $0.trimmingCharacters(in: .whitespaces) == "insp AXGroup \"Inspector\" @0,440 800×100" }, "containers do")
    XCTAssertTrue(l.contains { $0.trimmingCharacters(in: .whitespaces) == "sheet AXSheet \"Save\" @200,40 400×200" }, "surfaces do")
    // The host's parser still reads the same ref, role and name.
    let p = hostParse(open)!
    XCTAssertEqual(p.ref, "open"); XCTAssertEqual(p.role, "AXButton"); XCTAssertEqual(p.name, "Open")
    let field = hostParse(l.first { $0.contains("\"Find\"") }!)!
    XCTAssertEqual(field.role, "AXTextField"); XCTAssertEqual(field.name, "Find")
  }

  func testWithoutAWindowFrameLinesAreUnchanged() {
    let plain = render(app())
    XCTAssertFalse(plain.text.contains("@"), plain.text)
    XCTAssertFalse(plain.text.contains("×"))
    let with = render(app(), AXTree.Options(windowFrame: win))
    let strip = { (s: String) in s.replacingOccurrences(of: #" @-?\d+,-?\d+ \d+×\d+"#, with: "", options: .regularExpression) }
    XCTAssertEqual(strip(with.text), plain.text, "bounds are only appended")
  }

  func testEmptyFramesCarryNoBounds() {
    let src = FakeAX(nodes: [
      "bar": (NodeInfo(role: "AXMenuBar", frame: .zero), ["file"]),
      "file": (NodeInfo(role: "AXMenuBarItem", label: "File", actions: ["AXPress"], frame: .zero), []),
      "w": (NodeInfo(role: "AXWindow", frame: win), ["nf"]),
      "nf": (NodeInfo(role: "AXButton", label: "No frame", actions: ["AXPress"]), []),
    ])
    let menu = AXTree.render(root: "bar", source: src, clip: nil, maxBytes: 4096, maxDepth: 10,
                             options: AXTree.Options(allowZeroFrame: true, windowFrame: win)) { $0 }
    XCTAssertEqual(lines(menu), ["file AXMenuBarItem \"File\" press"])
    XCTAssertEqual(lines(render(src, AXTree.Options(windowFrame: win))), ["nf AXButton \"No frame\" press"])
  }

  func testLocalBoundsRoundsAndHandlesNegativeOrigins() {
    XCTAssertEqual(AXTree.localBounds(CGRect(x: 95.4, y: 199.6, width: 10.49, height: 0.6), in: win), "@-5,0 10×1")
    XCTAssertEqual(AXTree.localBounds(CGRect(x: 100.5, y: 210, width: 1.5, height: 2), in: win), "@1,10 2×2", "halves round away from zero")
  }

  // MARK: 2. skeleton

  func testSkeletonListsContainersWithCounts() {
    let res = render(app(rows: 3), AXTree.Options(windowFrame: win, skeleton: true))
    let l = lines(res)
    XCTAssertEqual(l, [
      "w AXWindow \"Docs\" @0,0 800×600 (18 elements, 10 actionable)",
      "  split AXSplitGroup \"\" @0,40 800×400 (7 elements, 4 actionable)",
      "    main AXScrollArea \"\" @150,40 650×400 (4 elements, 3 actionable)",
      "      table AXTable \"Files\" @150,40 650×400 (3 elements, 3 actionable)",
      "    side AXScrollArea \"\" @0,40 150×400 (3 elements, 1 actionable)",
      "      outline AXOutline \"Sidebar\" @0,40 150×400 (2 elements, 1 actionable)",
      "  insp AXGroup \"Inspector\" @0,440 800×100 (2 elements, 1 actionable)",
      "  sheet AXSheet \"Save\" @200,40 400×200 (3 elements, 2 actionable)",
      "    tabs AXTabGroup \"Format\" @210,60 380×100 (1 elements, 1 actionable)",
      "  tb AXToolbar \"\" @0,0 800×40 (2 elements, 2 actionable)",
    ], res.text)
    XCTAssertEqual(res.refs, l.count)
    XCTAssertFalse(res.text.contains("anon"), "an anonymous group is no container")
    XCTAssertFalse(res.text.contains("emptyScroll"), "a container with nothing in it is left out")
  }

  func testSkeletonRootCountMatchesAnOrdinaryRead() {
    var o = AXTree.Options(); o.capCollections = false
    let full = render(app(rows: 40), max: 64 * 1024, o)
    let skel = render(app(rows: 40), AXTree.Options(skeleton: true))
    let actionable = lines(full).filter { $0.contains("press") || $0.contains("AXTextField") }.count
    XCTAssertEqual(lines(skel)[0], "w AXWindow \"Docs\" (\(full.refs) elements, \(actionable) actionable)")
  }

  func testSkeletonRefsResolveForADrillDown() {
    let refs = RefTable<String>()
    let skel = AXTree.render(root: "w", source: app(), clip: win, maxBytes: 8192, maxDepth: 40, options: AXTree.Options(skeleton: true)) {
      refs.ref(for: $0, window: 1)
    }
    let tableRef = String(lines(skel).first { $0.contains("AXTable") }!.trimmingCharacters(in: .whitespaces).split(separator: " ")[0])
    XCTAssertEqual(try refs.resolve(tableRef, window: 1), "table")
    let drill = AXTree.render(root: "table", source: app(), clip: win, maxBytes: 8192, maxDepth: 40, options: AXTree.Options(includeRoot: true)) {
      refs.ref(for: $0, window: 1)
    }
    XCTAssertTrue(drill.text.hasPrefix("\(tableRef) AXTable \"Files\""), drill.text)
    XCTAssertTrue(drill.text.contains("AXButton \"file2.txt\""))
  }

  func testSkeletonByteLimitSaysHowManyContainersAreLeft() {
    let res = render(app(), max: 300, AXTree.Options(skeleton: true))
    XCTAssertTrue(res.truncated)
    let l = lines(res)
    XCTAssertLessThanOrEqual(res.text.utf8.count, 300 + 80)
    XCTAssertEqual(l.last, "… \(10 - res.refs) more containers; read one by ref or raise maxBytes", res.text)
  }

  func testSkeletonStopsAtTheDeadlineWithPartialCounts() {
    let clock = StepClock()
    let res = render(app(rows: 50), AXTree.Options(skeleton: true, deadline: Date(timeIntervalSince1970: 10), now: clock.now))
    XCTAssertTrue(res.timedOut)
    XCTAssertTrue(res.truncated)
    XCTAssertTrue(res.text.hasSuffix("… counts are partial: the walk stopped at the time budget\n"), res.text)
    XCTAssertLessThan(res.visited, 15)
  }

  // MARK: 3. open surfaces

  func testOpenSurfacesLeadTheTextWithRefsShared() {
    var src = app()
    src.nodes["menu"] = (NodeInfo(role: "AXMenu", frame: r(300, 300, 100, 60)), ["cut"])
    src.nodes["cut"] = (NodeInfo(role: "AXMenuItem", label: "Cut", actions: ["AXPress"], frame: r(300, 300, 100, 20)), [])
    let refs = RefTable<String>()
    let res = AXTree.render(root: "w", source: src, clip: win, maxBytes: 8192, maxDepth: 40, options: AXTree.Options(windowFrame: win),
                            surface: "menu", surfaces: ["sheet", "menu", "sheet"]) { refs.ref(for: $0, window: 1) }
    let l = lines(res)
    XCTAssertEqual(Array(l.prefix(3)), ["open surfaces:", "e1 AXSheet \"Save\" @200,40 400×200", "e2 AXMenu \"\" @300,300 100×60"])
    XCTAssertEqual(res.surfaces.map(\.ref), ["e1", "e2"], "listed once each")
    XCTAssertEqual(res.surfaces.map(\.info.role), ["AXSheet", "AXMenu"])
    XCTAssertTrue(l.dropFirst(3).contains { $0.hasPrefix("e1 AXSheet \"Save\"") }, "the sheet keeps its ref in the tree: \(l)")
    XCTAssertTrue(l.contains("open menu:"))
    XCTAssertEqual(res.refs, l.count - 3 - 1, "surface lines are not counted as tree refs")
    // The host's matcher finds the overlay by role and name from the first lines.
    XCTAssertEqual(hostParse(l[1])?.role, "AXSheet")
  }

  func testNoSurfacesNoHeader() {
    XCTAssertFalse(render(app()).text.contains("open surfaces:"))
    XCTAssertTrue(render(app()).surfaces.isEmpty)
  }

  func testSurfacesTakeAtMostAQuarterOfTheBytes() {
    var src = app()
    var many: [String] = []
    for i in 0..<40 {
      src.nodes["pop\(i)"] = (NodeInfo(role: "AXPopover", label: "Popover number \(i)", frame: r(10, 10)), [])
      many.append("pop\(i)")
    }
    let res = render(src, max: 2048, surfaces: many)
    let head = res.text.components(separatedBy: "\n").prefix { $0 == "open surfaces:" || $0.contains("AXPopover") }.joined(separator: "\n")
    XCTAssertLessThanOrEqual(head.utf8.count, 2048 / 4)
    XCTAssertEqual(res.surfaces.count, 40, "the reply's list keeps every surface")
    XCTAssertLessThanOrEqual(res.text.utf8.count, 2048 + 200)
  }

  func testSkeletonKeepsTheSurfacesHeader() {
    let res = render(app(), AXTree.Options(skeleton: true), surfaces: ["sheet"])
    XCTAssertEqual(Array(lines(res).prefix(3)), ["open surfaces:", "sheet AXSheet \"Save\"", "w AXWindow \"Docs\" (18 elements, 10 actionable)"])
  }

  func testSurfaceClassification() {
    XCTAssertTrue(AXTree.isSurface(NodeInfo(role: "AXSheet")))
    XCTAssertTrue(AXTree.isSurface(NodeInfo(role: "AXPopover")))
    XCTAssertTrue(AXTree.isSurface(NodeInfo(role: "AXMenu")))
    XCTAssertTrue(AXTree.isSurface(NodeInfo(role: "AXWindow", subrole: "AXDialog")))
    XCTAssertTrue(AXTree.isSurface(NodeInfo(role: "AXWindow", subrole: "AXSystemDialog")))
    XCTAssertFalse(AXTree.isSurface(NodeInfo(role: "AXWindow", subrole: "AXStandardWindow")))
    XCTAssertFalse(AXTree.isSurface(NodeInfo(role: "AXGroup")))
  }

  // MARK: 4. breadcrumbs

  func testSearchResultsNameTheirContainer() {
    let o = { (q: String?, role: String?) in AXTree.Options(query: q, role: role, breadcrumbs: true) }
    XCTAssertEqual(lines(render(app(), o("open", nil))), ["open AXButton \"Open\" press in Toolbar"])
    XCTAssertEqual(lines(render(app(), o(nil, "radiobutton"))), ["pdf AXRadioButton \"PDF\" value=\"1\" press in TabGroup \"Format\""],
                   "the nearest container wins")
    XCTAssertEqual(lines(render(app(), o("recents", nil))), ["s1 AXRow \"Recents\" press in Sidebar"])
    XCTAssertEqual(lines(render(app(), o("file1", nil))), ["btn1 AXButton \"file1.txt\" press in Table \"Files\""])
    XCTAssertEqual(lines(render(app(), o("wrap", nil))), ["wrap AXCheckBox \"Wrap\" value=\"0\" press in Group \"Inspector\""])
    XCTAssertEqual(lines(render(app(), o("hint", nil))), ["hint AXStaticText \"Hint\""], "an anonymous group places nothing")
    let saves = lines(render(app(), o("save", "button")))
    XCTAssertEqual(saves, ["ok AXButton \"Save\" press in Sheet \"Save\""])
    // A matching container is placed by its own ancestors, not itself.
    XCTAssertEqual(lines(render(app(), o(nil, "AXTabGroup"))), ["tabs AXTabGroup \"Format\" in Sheet \"Save\""])
  }

  func testBreadcrumbsComeAfterBounds() {
    let l = lines(render(app(), AXTree.Options(query: "open", windowFrame: win, breadcrumbs: true)))
    XCTAssertEqual(l, ["open AXButton \"Open\" press @10,11 30×20 in Toolbar"])
    XCTAssertEqual(hostParse(l[0])?.name, "Open")
  }

  func testDialogWindowsAndMenusAreContexts() {
    let src = FakeAX(nodes: [
      "d": (NodeInfo(role: "AXWindow", subrole: "AXDialog", label: "Export", frame: win), ["go"]),
      "go": (NodeInfo(role: "AXButton", label: "Go", actions: ["AXPress"], frame: r(10, 10)), []),
      "m": (NodeInfo(role: "AXMenu", frame: r(10, 10, 100, 40)), ["copy"]),
      "copy": (NodeInfo(role: "AXMenuItem", label: "Copy", actions: ["AXPress"], frame: r(10, 10)), []),
    ])
    let res = render(src, root: "d", AXTree.Options(query: "o", breadcrumbs: true), surface: "m")
    XCTAssertEqual(lines(res), ["go AXButton \"Go\" press in Dialog \"Export\"", "open menu:", "copy AXMenuItem \"Copy\" press in Menu"])
    // A ref-scoped read of the dialog places what is under it, but not the dialog in itself.
    let scoped = render(src, root: "d", AXTree.Options(query: "go", includeRoot: true, breadcrumbs: true))
    XCTAssertEqual(lines(scoped), ["go AXButton \"Go\" press in Dialog \"Export\""])
    let self_ = render(src, root: "d", AXTree.Options(query: "export", includeRoot: true, breadcrumbs: true))
    XCTAssertEqual(lines(self_), ["d AXWindow \"Export\""])
  }

  func testNoBreadcrumbsUnlessAskedForUnfilteredOrExactName() {
    XCTAssertEqual(lines(render(app(), AXTree.Options(query: "open"))), ["open AXButton \"Open\" press"])
    XCTAssertFalse(render(app(), AXTree.Options(breadcrumbs: true)).text.contains(" in "))
    let exact = render(app(), AXTree.Options(role: "button", exactName: "Open", breadcrumbs: true))
    XCTAssertEqual(lines(exact), ["open AXButton \"Open\" press"])
    XCTAssertEqual(exact.uniqueRef, "open")
  }

  func testContextNames() {
    XCTAssertEqual(AXTree.contextName(NodeInfo(role: "AXToolbar")), "Toolbar")
    XCTAssertEqual(AXTree.contextName(NodeInfo(role: "AXWindow", subrole: "AXDialog", label: "Save")), "Dialog \"Save\"")
    XCTAssertEqual(AXTree.contextName(NodeInfo(role: "AXOutline", subrole: "AXSourceList")), "Sidebar")
    XCTAssertEqual(AXTree.contextName(NodeInfo(role: "AXOutline", subrole: "AXSourceList", label: "Sidebar")), "Sidebar")
    XCTAssertEqual(AXTree.contextName(NodeInfo(role: "AXWebArea", label: "Say \"hi\"")), "WebArea \"Say 'hi'\"")
    XCTAssertEqual(AXTree.contextName(NodeInfo(role: "AXScrollArea", label: "Comments")), "ScrollArea \"Comments\"")
    XCTAssertNil(AXTree.contextName(NodeInfo(role: "AXScrollArea")))
    XCTAssertNil(AXTree.contextName(NodeInfo(role: "AXGroup")))
    XCTAssertNil(AXTree.contextName(NodeInfo(role: "AXWindow", label: "Docs")))
  }

  // MARK: 5. counted truncation and the time budget

  func bigList(_ rows: Int) -> FakeAX {
    var n: [String: (NodeInfo, [String])] = ["w": (NodeInfo(role: "AXWindow", frame: win), ["list"])]
    n["list"] = (NodeInfo(role: "AXList", frame: win), (0..<rows).map { "i\($0)" })
    for i in 0..<rows { n["i\(i)"] = (NodeInfo(role: "AXButton", label: "Item \(i)", actions: ["AXPress"], frame: r(0, 0)), []) }
    return FakeAX(nodes: n)
  }

  func testRefContainerKeepsItsTruncationFooterInsideTheBudget() {
    var src = bigList(300)
    src.nodes["list"]!.0.role = "AXGroup"
    let opts = AXTree.Options(includeRoot: true)
    for limit in [600, 1000, 2000] {
      let result = render(src, root: "list", max: limit, opts)
      XCTAssertTrue(result.truncated)
      XCTAssertLessThanOrEqual(result.text.utf8.count, limit)
      let listed = lines(result).filter { $0.contains("AXButton") }.count
      XCTAssertGreaterThan(listed, 0)
      XCTAssertEqual(result.refs, listed + 1)
      XCTAssertEqual(result.marks.count, result.refs)
      XCTAssertEqual(result.omitted, 300 - listed)
      XCTAssertTrue(result.text.hasSuffix("… \(result.omitted) more elements not listed; try skeleton\n"
                                        + "… truncated at \(limit) bytes; use query, role, ref, or raise maxBytes\n"))
    }
    let full = render(src, root: "list", max: 16000, opts)
    let exact = render(src, root: "list", max: full.text.utf8.count, opts)
    XCTAssertFalse(exact.truncated)
    XCTAssertEqual(exact.text, full.text)
  }

  func testTruncationCountsWhatIsLeft() {
    var o = AXTree.Options(); o.capCollections = false
    let res = render(bigList(300), max: 2000, o)
    XCTAssertTrue(res.truncated)
    let listed = lines(res).filter { $0.contains("AXButton") }.count
    XCTAssertEqual(res.omitted, 300 - listed)
    XCTAssertFalse(res.omittedAtLeast)
    XCTAssertTrue(res.text.hasSuffix("… \(300 - listed) more elements not listed; try skeleton\n"
                                     + "… truncated at 2000 bytes; use query, role, ref, or raise maxBytes\n"), res.text)
    XCTAssertLessThanOrEqual(res.text.utf8.count, 2000 + 200)
  }

  func testFilteredTruncationCountsRemainingMatches() {
    let res = render(bigList(300), max: 500, AXTree.Options(query: "Item 1"))
    let listed = lines(res).filter { $0.contains("AXButton") }.count
    let all = (0..<300).filter { "Item \($0)".contains("Item 1") }.count
    XCTAssertEqual(res.omitted, all - listed)
    XCTAssertNil(res.uniqueRef)
  }

  func testCountingStopsAtTheNodeLimit() {
    var o = AXTree.Options(); o.capCollections = false
    let res = render(bigList(AXTree.maxNodes + 500), max: 1000, o)
    XCTAssertTrue(res.omittedAtLeast)
    XCTAssertLessThan(res.omitted, AXTree.maxNodes)
    XCTAssertTrue(res.text.contains("… at least \(res.omitted) more elements not listed"), res.text)
    XCTAssertLessThanOrEqual(res.visited, AXTree.maxNodes + 1)
  }

  func testNodeLimitWithoutTheByteLimitSaysSo() {
    let res = render(bigList(AXTree.maxNodes + 10), max: 64 * 1024 * 16, AXTree.Options(query: "no such thing"))
    XCTAssertTrue(res.truncated)
    XCTAssertEqual(res.omitted, 0)
    XCTAssertTrue(res.text.hasSuffix("… truncated at the \(AXTree.maxNodes)-element walk limit; use query, role, ref, or skeleton\n"), res.text)
  }

  func testDeadlineStopsTheWalk() {
    let clock = StepClock()
    let res = render(bigList(100), AXTree.Options(deadline: Date(timeIntervalSince1970: 5.5), now: clock.now))
    XCTAssertTrue(res.timedOut); XCTAssertTrue(res.truncated)
    XCTAssertEqual(lines(res).filter { $0.contains("AXButton") }.count, 3, "root, list, then three items before the clock runs out")
    XCTAssertTrue(res.text.hasSuffix("… walk stopped at the time budget; use query, role, ref, or skeleton\n"), res.text)
    XCTAssertFalse(res.text.contains("bytes"))
  }

  func testAPassedDeadlineReadsNothing() {
    let res = render(bigList(10), AXTree.Options(deadline: Date(timeIntervalSince1970: 0), now: { Date(timeIntervalSince1970: 1) }))
    XCTAssertTrue(res.timedOut)
    XCTAssertEqual(res.refs, 0)
    XCTAssertEqual(res.text, "… walk stopped at the time budget; use query, role, ref, or skeleton\n")
  }

  /// A caller that cannot wait the walk's six seconds says how long it can, counted from where its read began.
  func testACallersLimitEndsTheWalkSoonerAndNeverLater() {
    let began = Date(timeIntervalSince1970: 100)
    let now = began.addingTimeInterval(0.2)   // what the read did before its walk
    let own = now.addingTimeInterval(AXTree.walkSeconds)
    XCTAssertEqual(AXTree.walkSeconds, 6)
    XCTAssertEqual(AXTree.walkDeadline(began: began, now: now, maxMs: nil), own, "no limit: the walk's own six seconds")
    XCTAssertEqual(AXTree.walkDeadline(began: began, now: now, maxMs: 450), began.addingTimeInterval(0.45), "counted from where the read began")
    for long in [6_300, 60_000] { XCTAssertEqual(AXTree.walkDeadline(began: began, now: now, maxMs: long), own, "\(long): never later than the walk's own end") }
    for none in [0, -5] { XCTAssertEqual(AXTree.walkDeadline(began: began, now: now, maxMs: none), began.addingTimeInterval(0.001), "\(none)") }
    // A limit that ran out before the walk began: the walk reads nothing and says so.
    let late = AXTree.walkDeadline(began: began, now: now, maxMs: 100)
    XCTAssertLessThan(late, now)
    let res = render(bigList(10), AXTree.Options(deadline: late, now: { now }))
    XCTAssertTrue(res.timedOut)
    XCTAssertEqual(res.refs, 0)
  }

  func testDeadlineDuringTheCountMakesItAFloor() {
    let clock = StepClock()
    var o = AXTree.Options(deadline: Date(timeIntervalSince1970: 40.5), now: clock.now); o.capCollections = false
    let res = render(bigList(300), max: 400, o)
    XCTAssertTrue(res.timedOut); XCTAssertTrue(res.omittedAtLeast)
    XCTAssertTrue(res.text.hasSuffix("… the count stopped at the time budget\n… truncated at 400 bytes; use query, role, ref, or raise maxBytes\n"), res.text)
    XCTAssertTrue(res.text.contains("… at least \(res.omitted) more elements"))
  }

  func testNoDeadlineNeverTimesOut() {
    XCTAssertFalse(render(bigList(50)).timedOut)
    XCTAssertFalse(AXTree.Options().expired())
  }

  // MARK: 6. unnamed rows and cells

  func testUnnamedRowsAndCellsArePrunedButTheirControlsStay() {
    let l = lines(render(app(rows: 2)))
    XCTAssertFalse(l.contains { $0.contains("AXRow \"\"") || $0.contains("AXCell") }, l.joined(separator: "\n"))
    let table = l.firstIndex { $0.contains("AXTable \"Files\"") }!
    XCTAssertEqual(l[table + 1], String(repeating: "  ", count: 1) + "btn0 AXButton \"file0.txt\" press", "children move up to the row's place")
    XCTAssertTrue(l.contains { $0.contains("s2 AXRow \"Shared\"") }, "a named row stays even with nothing to press")
  }

  func testRowsWithAValueOrAnActionStay() {
    XCTAssertTrue(AXTree.isEmptyRowOrCell(NodeInfo(role: "AXRow", actions: ["AXShowMenu", "AXScrollToVisible"])))
    XCTAssertTrue(AXTree.isEmptyRowOrCell(NodeInfo(role: "AXCell")))
    XCTAssertFalse(AXTree.isEmptyRowOrCell(NodeInfo(role: "AXRow", label: "a")))
    XCTAssertFalse(AXTree.isEmptyRowOrCell(NodeInfo(role: "AXCell", value: "3")))
    XCTAssertFalse(AXTree.isEmptyRowOrCell(NodeInfo(role: "AXRow", actions: ["AXPress"])))
    XCTAssertFalse(AXTree.isEmptyRowOrCell(NodeInfo(role: "AXButton")))
  }

  func testFilteringByRoleStillFindsUnnamedRows() {
    XCTAssertEqual(lines(render(app(rows: 2), AXTree.Options(role: "row"))).filter { $0.contains("AXRow \"\"") }.count, 2)
  }

  // MARK: 7. refs that see the element

  func testRefClosureCanSeeTheElementInfo() {
    var seen: [String: (String, String)] = [:]
    let res = AXTree.render(root: "w", source: app(rows: 1), clip: win, maxBytes: 8192, maxDepth: 40, surfaces: ["sheet"]) { (e: String, i: NodeInfo) -> String in
      seen[e] = (i.role, AXTree.displayLabel(i)); return e
    }
    XCTAssertEqual(seen["open"]?.0, "AXButton"); XCTAssertEqual(seen["open"]?.1, "Open")
    XCTAssertEqual(seen["sheet"]?.0, "AXSheet")
    XCTAssertEqual(seen["close"]?.1, "close")
    XCTAssertEqual(Set(seen.keys).count, res.refs, "each listed tree element once; the sheet is listed in the tree too")
    // The one-argument form still gives the same text.
    let one = AXTree.render(root: "w", source: app(rows: 1), clip: win, maxBytes: 8192, maxDepth: 40, surfaces: ["sheet"]) { $0 }
    XCTAssertEqual(one.text, res.text)
  }
}

/// A source that reads collections in pages and counts every read, as the live source does.
/// Follows vercel-labs/agent-desktop (Apache-2.0), tree/query/child_read.rs and visible_rows.rs.
private final class PagedAX: AXSource {
  var nodes: [String: (NodeInfo, [String])]
  var paged: Set<String>
  var visible: [String: [String]] = [:]
  var rowCount: Int?
  var firstIndex = 0
  var header: String?
  var headerKnown = true
  func visibleRowPage(_ e: String) -> AXRowPage<String>? {
    guard let rows = visible[e] else { return nil }
    return AXRowPage(rows: rows, header: header, firstIndex: firstIndex, total: rowCount, headerKnown: headerKnown)
  }
  var infoReads = 0
  var wholeReads: [String] = []
  var pages: [(node: String, from: Int, count: Int)] = []
  init(nodes: [String: (NodeInfo, [String])], paged: Set<String>) { self.nodes = nodes; self.paged = paged }
  func info(_ e: String) -> NodeInfo { infoReads += 1; return nodes[e]!.0 }
  func children(_ e: String) -> [String] { wholeReads.append(e); return nodes[e]!.1 }
  func childCount(_ e: String) -> Int? { paged.contains(e) ? nodes[e]!.1.count : nil }
  func children(_ e: String, from index: Int, maxCount: Int) -> [String]? {
    guard paged.contains(e) else { return nil }
    let kids = nodes[e]!.1
    let end = min(kids.count, index + maxCount)
    pages.append((e, index, end - index))
    return index < end ? Array(kids[index..<end]) : []
  }
  func visibleRows(_ e: String) -> [String]? { visible[e] }
  var pagedChildrenRead: Int { pages.reduce(0) { $0 + $1.count } }
}

final class PagedCollectionTests: XCTestCase {
  let win = CGRect(x: 0, y: 0, width: 800, height: 600)

  /// A window holding a 5,000-row table whose rows are 20 pt tall, starting at y = 40; only the first ~28 fit.
  private func bigTable(rows: Int = 5000, role: String = "AXTable", rowFrame: ((Int) -> CGRect)? = nil) -> PagedAX {
    var n: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Files", frame: win), ["table", "done"]),
      "table": (NodeInfo(role: role, label: "Files", frame: CGRect(x: 0, y: 40, width: 800, height: 520)), (0..<rows).map { "row\($0)" }),
      "done": (NodeInfo(role: "AXButton", label: "Done", actions: ["AXPress"], frame: CGRect(x: 700, y: 570, width: 60, height: 20)), []),
    ]
    for i in 0..<rows {
      let f = rowFrame?(i) ?? CGRect(x: 0, y: 40 + CGFloat(i) * 20, width: 800, height: 20)
      n["row\(i)"] = (NodeInfo(role: "AXRow", label: "file\(i).txt", actions: ["AXPress"], frame: f), [])
    }
    return PagedAX(nodes: n, paged: ["table"])
  }

  private func render(_ src: PagedAX, clip: CGRect? = nil, max: Int = 8192, _ o: AXTree.Options = AXTree.Options()) -> AXTree.Result {
    AXTree.render(root: "w", source: src, clip: clip ?? win, maxBytes: max, maxDepth: 40, options: o) { $0 }
  }

  func testA5000RowTableReadsOnePageAndCountsTheRest() {
    let src = bigTable()
    let res = render(src)
    XCTAssertFalse(src.wholeReads.contains("table"), "the table's children are never read all at once")
    XCTAssertEqual(src.pages.count, 1, "one page reaches past the window's bottom edge")
    XCTAssertLessThanOrEqual(src.pagedChildrenRead, AXTree.pageSize)
    XCTAssertLessThan(src.infoReads, 60, "rows past the window are not read one by one")
    XCTAssertTrue(res.text.contains("file0.txt")); XCTAssertTrue(res.text.contains("file26.txt"))
    XCTAssertFalse(res.text.contains("file40.txt"))
    XCTAssertTrue(res.text.contains("Done"), "what follows the table is still listed")
    // Rows 0…26 lie wholly inside the window; row 27 is cut by its bottom edge and is listed; row 28 starts below it.
    XCTAssertEqual(res.omitted, 5000 - 28)
    XCTAssertTrue(res.omittedAtLeast, "unread rows may hold more than one element each")
    XCTAssertTrue(res.text.contains("… 4972 more rows not read; scroll or read with ref table"))
    XCTAssertTrue(res.text.contains("… at least 4972 more elements out of view; scroll, or read with offscreen"))
  }

  func testSkeletonOnLargeTablePagesInsteadOfReadingAllRows() {
    let src = bigTable()
    let res = render(src, max: 12_000, AXTree.Options(windowFrame: win, skeleton: true))
    XCTAssertFalse(src.wholeReads.contains("table"), "skeleton must not read all 5,000 rows at once")
    XCTAssertLessThanOrEqual(src.infoReads, 200, "skeleton reads at most one page of a large table")
    XCTAssertTrue(res.text.contains("AXTable \"Files\""), res.text)
    XCTAssertTrue(res.text.contains("elements"), res.text)
  }

  func testTheByteLimitStopsPagingAndAddsTheUnreadRows() {
    // Every row is inside a tall clip, so only the byte limit stops the read.
    let src = bigTable(rowFrame: { _ in CGRect(x: 0, y: 50, width: 800, height: 20) })
    let res = render(src, clip: CGRect(x: 0, y: 0, width: 800, height: 100_000), max: 2000,
                     AXTree.Options(capCollections: false))
    XCTAssertEqual(src.pages.count, 1, "listing stopped inside the first page")
    XCTAssertTrue(res.truncated)
    XCTAssertTrue(res.omittedAtLeast)
    XCTAssertGreaterThanOrEqual(res.omitted, 5000 - AXTree.pageSize)
    XCTAssertLessThan(src.infoReads, 200, "rows past the byte limit are counted, not read")
  }

  func testACappedCollectionNotesEveryRowItLeftOut() {
    let src = bigTable(rowFrame: { _ in CGRect(x: 0, y: 50, width: 800, height: 20) })
    let res = render(src, clip: CGRect(x: 0, y: 0, width: 800, height: 100_000), max: 2000)
    XCTAssertEqual(src.pages.count, 1)
    let note = res.text.split(separator: "\n").first { $0.contains("more rows omitted") }
    XCTAssertNotNil(note)
    let listedRows = res.text.split(separator: "\n").filter { $0.contains("AXRow") }.count
    XCTAssertEqual(note.map(String.init)?.contains("… \(5000 - listedRows) more rows omitted"), true, res.text)
    XCTAssertTrue(res.text.contains("Done"), "the cap leaves room for what follows")
  }

  func testTenVisibleRowsAndAColumnHaveNoUnreadRows() {
    let src = bigTable(rows: 10)
    src.visible["table"] = src.nodes["table"]!.1
    src.rowCount = 10
    src.nodes["column"] = (NodeInfo(role: "AXColumn"), [])
    src.nodes["table"]!.1.append("column")
    for budget in [AXTree.defaultMaxBytes, 65536] {
      let res = render(src, max: budget)
      for i in 0..<10 { XCTAssertTrue(res.text.contains("file\(i).txt")) }
      XCTAssertFalse(res.truncated)
      XCTAssertEqual(res.omitted, 0)
      XCTAssertFalse(res.omittedAtLeast)
      XCTAssertFalse(res.text.contains("more rows"))
    }
    XCTAssertTrue(src.pages.isEmpty)
    XCTAssertFalse(src.wholeReads.contains("table"))
  }

  func testRecordingSourceKeepsTheRowCountForAnnotations() {
    enum Handle: Hashable { case table, row }
    struct Source: AXSource {
      func visibleRowPage(_ e: Handle) -> AXRowPage<Handle>? {
        e == .table ? AXRowPage(rows: [.row], header: nil, firstIndex: 0, total: 1) : nil
      }
      func info(_ e: Handle) -> NodeInfo { NodeInfo(role: e == .table ? "AXTable" : "AXRow", label: "Item") }
      func children(_ e: Handle) -> [Handle] { [] }
      func childCount(_ e: Handle) -> Int? { e == .table ? 2 : nil }
    }
    let src = RecordingSource(Source())
    let res = AXTree.render(root: .table, source: src, clip: win, maxBytes: 8192, maxDepth: 40) { _ in "item" }
    XCTAssertNotNil(src.last(.row))
    XCTAssertEqual(res.omitted, 0)
    XCTAssertFalse(res.truncated)
  }

  func testHeaderDoesNotHideAnOffscreenRowOrCountAsOne() {
    for role in ["AXTable", "AXOutline"] {
      let src = bigTable(rows: 11, role: role)
      src.visible["table"] = Array(src.nodes["table"]!.1.dropLast())
      src.header = "header"
      src.nodes["header"] = (NodeInfo(role: "AXButton", label: "Sort"), [])
      src.rowCount = 11
      let res = render(src)
      XCTAssertTrue(res.text.contains("Sort"))
      XCTAssertEqual(res.omitted, 1)
      XCTAssertTrue(res.omittedAtLeast)
      let search = AXTree.Options(exactName: "file0.txt")
      XCTAssertEqual(render(src, search).omitted, 1)
      src.visible["table"]!.append("row10")
      XCTAssertEqual(render(src).omitted, 0)
      XCTAssertEqual(render(src, search).uniqueRef, "row0")
    }
  }

  func testFailedHeaderReadAndDuplicateRowsCannotCertifyAUniqueResult() {
    let src = bigTable(rows: 2)
    src.visible["table"] = ["row0", "row1"]
    src.rowCount = 2
    src.headerKnown = false
    let search = AXTree.Options(exactName: "file0.txt")
    XCTAssertNil(render(src, search).uniqueRef)
    src.headerKnown = true
    src.visible["table"] = ["row0", "row0"]
    XCTAssertNil(render(src, search).uniqueRef)
  }

  func testMissingOrContradictoryRowCountDoesNotCertifyCoverage() {
    let src = bigTable(rows: 12)
    src.visible["table"] = Array(src.nodes["table"]!.1.dropFirst(2))
    src.firstIndex = 2
    for count in [nil, 10, 11] {
      src.rowCount = count
      let res = render(src, AXTree.Options(exactName: "file2.txt"))
      XCTAssertEqual(res.refs, 1)
      XCTAssertNil(res.uniqueRef)
      XCTAssertTrue(res.truncated)
      XCTAssertTrue(res.omittedAtLeast)
      XCTAssertEqual(res.omitted, 2)
      XCTAssertTrue(res.text.contains("row coverage unknown"))
      XCTAssertTrue(render(src, AXTree.Options(skeleton: true)).truncated)
    }
    XCTAssertTrue(src.pages.isEmpty)
    XCTAssertFalse(src.wholeReads.contains("table"))
  }

  func testVisibleRowsAreReadInsteadOfPagingFromTheTop() {
    // Scrolled to row 3000: the on-screen rows are 3000…3025.
    let src = bigTable(rowFrame: { i in CGRect(x: 0, y: 40 + CGFloat(i - 3000) * 20, width: 800, height: 20) })
    src.firstIndex = 3000
    src.rowCount = 5000
    src.visible["table"] = (3000..<3026).map { "row\($0)" }
    let res = render(src)
    XCTAssertTrue(src.pages.isEmpty, "no page is read when visible rows answer")
    XCTAssertFalse(src.wholeReads.contains("table"))
    XCTAssertTrue(res.text.contains("file3000.txt")); XCTAssertTrue(res.text.contains("file3025.txt"))
    XCTAssertFalse(res.text.contains("\"file0.txt\""))
    XCTAssertEqual(res.omitted, 5000 - 26)
    XCTAssertTrue(res.omittedAtLeast)
  }

  func testExactNameOutsideAScrolledTableKeepsItsVisibleMatch() {
    let src = bigTable()
    src.visible["table"] = (0..<26).map { "row\($0)" }
    src.rowCount = 5000
    let result = render(src, AXTree.Options(exactName: "Done"))
    XCTAssertEqual(result.omitted, 4974)
    XCTAssertFalse(result.truncated)
    XCTAssertEqual(result.uniqueRef, "done")
  }

  func testASearchPagesOnUntilItFindsAMatch() {
    // Rows all on screen (a tall clip): a query reads as many pages as the node budget allows.
    let src = bigTable(rows: 600, rowFrame: { _ in CGRect(x: 0, y: 50, width: 800, height: 20) })
    let res = render(src, clip: CGRect(x: 0, y: 0, width: 800, height: 100_000), AXTree.Options(query: "file450.txt"))
    XCTAssertEqual(res.refs, 1)
    XCTAssertTrue(res.text.contains("row450"))
    XCTAssertEqual(src.pages.count, 5, "600 rows in pages of 128")
    XCTAssertEqual(res.omitted, 0)
    XCTAssertFalse(res.omittedAtLeast)
  }

  func testNodeLimitAtAPageBoundaryCannotClaimAUniqueTarget() {
    let src = bigTable(rows: AXTree.maxNodes, rowFrame: { _ in CGRect(x: 0, y: 50, width: 800, height: 20) })
    let res = AXTree.render(root: "table", source: src, clip: win, maxBytes: 8192, maxDepth: 40,
                            options: AXTree.Options(exactName: "file0.txt")) { $0 }
    XCTAssertEqual(res.refs, 1)
    XCTAssertTrue(res.truncated)
    XCTAssertNil(res.uniqueRef)
  }

  func testAFailedPageLeavesTheSearchIncomplete() {
    final class Failing: AXSource {
      let base: PagedAX
      init(_ b: PagedAX) { base = b }
      func info(_ e: String) -> NodeInfo { base.info(e) }
      func children(_ e: String) -> [String] { base.children(e) }
      func childCount(_ e: String) -> Int? { base.childCount(e) }
      func children(_ e: String, from index: Int, maxCount: Int) -> [String]? { index == 0 ? base.children(e, from: index, maxCount: maxCount) : nil }
    }
    let src = bigTable(rows: 300, rowFrame: { _ in CGRect(x: 0, y: 50, width: 800, height: 20) })
    let res = AXTree.render(root: "w", source: Failing(src), clip: CGRect(x: 0, y: 0, width: 800, height: 100_000), maxBytes: 8192,
                            maxDepth: 40, options: AXTree.Options(role: "row", exactName: "file3.txt")) { $0 }
    XCTAssertEqual(res.refs, 1)
    XCTAssertNil(res.uniqueRef, "rows that could not be read may hold another match")
    XCTAssertEqual(res.omitted, 300 - AXTree.pageSize)
  }

  func testOtherCollectionRolesPageToo() {
    for role in ["AXOutline", "AXList", "AXBrowser", "AXGrid"] {
      let src = bigTable(rows: 1000, role: role)
      let res = render(src)
      XCTAssertFalse(src.wholeReads.contains("table"), role)
      XCTAssertEqual(src.pages.count, 1, role)
      XCTAssertGreaterThan(res.omitted, 900, role)
    }
  }

  func testSourcesWithoutPagingReadCollectionsWhole() {
    let src = bigTable(rows: 40)
    src.paged = []
    let res = render(src)
    XCTAssertTrue(src.wholeReads.contains("table"))
    XCTAssertTrue(src.pages.isEmpty)
    XCTAssertEqual(res.omitted, 0, "an eager read adds no unread rows")
    XCTAssertFalse(res.text.contains("not read"))
  }

  func testTheDepthLimitNoteCountsWithoutReadingRows() {
    let src = bigTable()
    let res = AXTree.render(root: "w", source: src, clip: win, maxBytes: 8192, maxDepth: 1) { $0 }
    XCTAssertTrue(res.text.contains("… 5000 children at depth limit; read with ref table"), res.text)
    XCTAssertFalse(src.wholeReads.contains("table"))
  }
}

/// Name precedence: title, title element, description, a content value, placeholder; never help.
/// Follows vercel-labs/agent-desktop (Apache-2.0), core/tree/accname.rs.
final class NamePrecedenceTests: XCTestCase {
  func name(_ role: String, _ labels: [String?], value: String? = nil, titleElement: String? = nil) -> (label: String, value: String?) {
    AXTree.labelAndValue(role: role, labels: labels, value: value) { titleElement }
  }

  func testControlsAreNamedByTheirTitleElementNotTheirState() {
    let box = name("AXCheckBox", [nil, nil, nil, nil], value: "1", titleElement: "Wrap lines")
    XCTAssertEqual(box.label, "Wrap lines"); XCTAssertEqual(box.value, "1")
    let slider = name("AXSlider", [nil, nil, nil, nil], value: "50", titleElement: "Volume")
    XCTAssertEqual(slider.label, "Volume"); XCTAssertEqual(slider.value, "50")
    let popup = name("AXPopUpButton", [nil, nil, "Choose", nil], value: "Helvetica", titleElement: "Font")
    XCTAssertEqual(popup.label, "Font"); XCTAssertEqual(popup.value, "Helvetica")
  }

  func testAControlsStateNeverBecomesItsName() {
    for role in ["AXCheckBox", "AXSlider", "AXPopUpButton", "AXRadioButton", "AXMenuButton"] {
      let r = name(role, [nil, nil, nil, nil], value: "1")
      XCTAssertEqual(r.label, "", role)
      XCTAssertEqual(r.value, "1", "\(role) still shows its state")
    }
  }

  func testTitleElementBeatsPlaceholderAndDescription() {
    XCTAssertEqual(name("AXTextField", [nil, nil, "Search", nil], value: "", titleElement: "Query").label, "Query")
    XCTAssertEqual(name("AXSlider", [nil, "volume slider", nil, nil], value: "3", titleElement: "Volume").label, "Volume")
    XCTAssertEqual(name("AXTextField", [nil, nil, "Search", nil], value: "").label, "Search", "a placeholder is the last resort")
  }

  func testAnExplicitTitleWinsWithoutReadingTheTitleElement() {
    var asked = false
    let r = AXTree.labelAndValue(role: "AXCheckBox", labels: ["Bold", nil, nil, nil], value: "0") { asked = true; return "Other" }
    XCTAssertEqual(r.label, "Bold")
    XCTAssertFalse(asked, "the title element is read only when no title names the element")
  }

  func testStaticTextIsStillNamedByItsValue() {
    let t = name("AXStaticText", [nil, nil, nil, nil], value: "Hello")
    XCTAssertEqual(t.label, "Hello"); XCTAssertNil(t.value)
    let calc = name("AXStaticText", [nil, "Edit field", nil, nil], value: "42")
    XCTAssertEqual(calc.label, "Edit field"); XCTAssertEqual(calc.value, "42")
    XCTAssertEqual(name("AXStaticText", [nil, nil, "hint", nil], value: "Hello").label, "Hello", "a static value beats a placeholder")
  }

  func testHelpNeverNamesAnElement() {
    XCTAssertEqual(name("AXButton", [nil, nil, nil, "Click to share"]).label, "")
    XCTAssertEqual(name("AXCheckBox", ["", "", "", "Turns wrapping on"], value: "0").label, "")
    XCTAssertEqual(name("AXButton", [nil, nil, nil, "Click to share"], titleElement: "Share").label, "Share")
  }

  func testEmptyTitleElementFallsThrough() {
    XCTAssertEqual(name("AXSlider", [nil, "Volume", nil, nil], value: "3", titleElement: "").label, "Volume")
  }
}
