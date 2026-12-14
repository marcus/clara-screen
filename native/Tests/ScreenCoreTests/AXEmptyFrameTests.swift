// A browser that cuts an element's frame to what shows of it (Chromium) leaves an element below the fold of a page
// with an empty frame. A read lists no element with an empty frame, and once it left such an element out without a
// word, in view or past it: a name below the fold could not be found, and the line that sends a caller to
// `offscreen` sent it to a read that showed less. In a page an empty frame is out of view by the one test
// (`AXTree.inView`): a read counts it, an offscreen read lists it, and `scroll_to` says `visible: false` of it.
import CoreGraphics
import XCTest
@testable import ScreenCore

/// A table as such a browser reports it: its rows and cells keep their frames wherever they are, the text in a
/// cell below the fold has no height, and every row is called visible.
private final class CutTable: AXSource {
  var nodes: [String: (NodeInfo, [String])] = [:]
  func info(_ e: String) -> NodeInfo { nodes[e]!.0 }
  func children(_ e: String) -> [String] { nodes[e]!.1 }
  func childCount(_ e: String) -> Int? { e == "table" ? nodes[e]!.1.count : nil }
  func children(_ e: String, from index: Int, maxCount: Int) -> [String]? {
    guard e == "table" else { return nil }
    let kids = nodes[e]!.1, end = min(kids.count, index + maxCount)
    return index < end ? Array(kids[index..<end]) : []
  }
  func visibleRowPage(_ e: String) -> AXRowPage<String>? {
    guard e == "table" else { return nil }
    return AXRowPage(rows: nodes[e]!.1, header: nil, firstIndex: 0, total: nodes[e]!.1.count)
  }
}

final class AXEmptyFrameTests: XCTestCase {
  typealias Above = AXTree.Above
  let win = CGRect(x: 0, y: 0, width: 900, height: 900)
  /// The page shows y 120 to 900.
  let page = CGRect(x: 0, y: 120, width: 900, height: 780)
  var window: Above { Above(role: "AXWindow", frame: win) }
  var web: Above { Above(role: "AXWebArea", frame: page) }
  /// What the browser gives an element below the fold: its width, no height, at the page's lower edge.
  func cut(_ x: CGFloat = 24, _ width: CGFloat = 240) -> CGRect { CGRect(x: x, y: 900, width: width, height: 0) }

  /// A page with a paragraph in view, a box with no height whose text shows past it, and below the fold a
  /// paragraph, a button, and a named group with a button in it.
  func harbour() -> FakeAX {
    FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Browser", frame: win), ["toolbar", "web"]),
      "toolbar": (NodeInfo(role: "AXToolbar", frame: CGRect(x: 0, y: 0, width: 900, height: 120)), ["reload"]),
      "reload": (NodeInfo(role: "AXButton", label: "Reload", actions: ["AXPress"], frame: CGRect(x: 10, y: 40, width: 30, height: 30)), []),
      "web": (NodeInfo(role: "AXWebArea", label: "Harbour form", frame: page), ["b1", "box", "b80", "send", "racks"]),
      "b1": (NodeInfo(role: "AXStaticText", label: "Berth 1 is free until the evening tide.", frame: CGRect(x: 24, y: 200, width: 240, height: 17)), []),
      "box": (NodeInfo(role: "AXGroup", frame: CGRect(x: 24, y: 300, width: 400, height: 0)), ["note"]),
      "note": (NodeInfo(role: "AXStaticText", label: "Pilots board at pier 4.", frame: CGRect(x: 24, y: 300, width: 300, height: 17)), []),
      "b80": (NodeInfo(role: "AXStaticText", label: "Berth 80 is free until the evening tide.", frame: cut()), []),
      "send": (NodeInfo(role: "AXButton", label: "Send order", actions: ["AXPress", "AXScrollToVisible"], frame: cut(24, 120)), []),
      "racks": (NodeInfo(role: "AXGroup", label: "Racks", frame: cut(24, 300)), ["rack12"]),
      "rack12": (NodeInfo(role: "AXButton", label: "Rack 12", actions: ["AXPress"], frame: cut(24, 60)), []),
    ])
  }
  func read<S: AXSource>(_ src: S, root: String = "w", above: [Above] = [], _ o: AXTree.Options = AXTree.Options()) -> AXTree.Result
  where S.Element == String {
    AXTree.render(root: root, source: src, clip: win, maxBytes: 8192, maxDepth: 40, options: o, above: above) { $0 }
  }
  func refs(_ res: AXTree.Result) -> [String] {
    res.text.split(separator: "\n").map { $0.drop(while: { $0 == " " }) }.filter { !$0.hasPrefix("…") }.map { String($0.prefix(while: { $0 != " " })) }
  }
  func line(_ res: AXTree.Result, _ ref: String) -> String? {
    res.text.split(separator: "\n").map(String.init).first { $0.drop(while: { $0 == " " }).hasPrefix(ref + " ") }
  }

  // MARK: the test

  func testAnEmptyFrameInAPageIsOutOfView() {
    func inView(_ frame: CGRect?, _ above: Above...) -> Bool? { AXTree.inView(frame, viewport: win, above: above) }
    XCTAssertEqual(inView(cut(), web, window), false)
    // Whatever lies between it and the page, read or not.
    XCTAssertEqual(inView(cut(), Above(role: "AXGroup", frame: nil), Above(role: nil, frame: nil), web, window), false)
    // No width shows as little as no height.
    XCTAssertEqual(inView(CGRect(x: 900, y: 300, width: 0, height: 17), web, window), false)
    // Outside a page it is an element its app does not show at all, and no scroll brings it up: not said.
    XCTAssertNil(inView(cut(), Above(role: "AXScrollArea", frame: page), window))
    XCTAssertNil(inView(cut(), window))
    XCTAssertNil(inView(cut()))
    // The page is looked for up to what the element is shown in, and no further.
    XCTAssertNil(inView(cut(), window, web))
    XCTAssertNil(inView(cut(), Above(role: "AXSheet", frame: win), web, window))
    // No frame at all says nothing, in a page too. Nor does a frame a point high: a rule across a page has one.
    XCTAssertNil(inView(nil, web, window))
    XCTAssertNil(inView(CGRect(x: 24, y: 899, width: 240, height: 1), web, window))
    // A run of parents that never reaches a page or a window is given up after 64.
    var asked = 0
    let endless = AnySequence(AnyIterator<Above> { asked += 1; return Above(role: "AXGroup", frame: self.win) })
    XCTAssertNil(AXTree.inView(cut(), viewport: win, above: endless))
    XCTAssertLessThanOrEqual(asked, 65)
  }

  // MARK: a read

  func testAReadCountsWhatAPageGivesNoExtentAndAnOffscreenReadListsIt() {
    let res = read(harbour())
    XCTAssertEqual(refs(res), ["web", "b1", "note", "reload"])
    XCTAssertEqual(res.offscreen, 4, "the paragraph, the button, the group and the button in it")
    XCTAssertTrue(res.text.hasSuffix("… at least 4 more elements out of view; scroll, or read with offscreen\n"), res.text)
    XCTAssertFalse(res.truncated)
    // The read past the view lists each of them, marked, with no place: it has none.
    let all = read(harbour(), AXTree.Options(windowFrame: win, offscreen: true))
    XCTAssertEqual(refs(all), ["web", "b1", "note", "b80", "send", "racks", "rack12", "reload"])
    XCTAssertEqual(line(all, "b80"), "  b80 AXStaticText \"Berth 80 is free until the evening tide.\" offscreen")
    XCTAssertEqual(line(all, "send"), "  send AXButton \"Send order\" press offscreen")
    XCTAssertEqual(line(all, "racks"), "  racks AXGroup \"Racks\" offscreen")
    XCTAssertEqual(line(all, "rack12"), "    rack12 AXButton \"Rack 12\" press offscreen")
    XCTAssertEqual(line(all, "reload"), "reload AXButton \"Reload\" press @10,40 30×30")
    XCTAssertEqual(all.offscreen, 0)
    // Nor a mark on a picture, where an empty frame would put one on the page's edge.
    XCTAssertEqual(Set(all.marks.map { $0.ref }), ["web", "b1", "note", "reload"])
  }

  func testWhatIsUnderABoxWithNoHeightIsReadAsItWas() {
    // The box is in view and has no height of its own: its text shows past it, and is listed by every read.
    XCTAssertNotNil(line(read(harbour()), "note"))
    XCTAssertEqual(line(read(harbour(), AXTree.Options(offscreen: true)), "note"), "  note AXStaticText \"Pilots board at pier 4.\"")
    XCTAssertNotNil(line(read(harbour(), AXTree.Options(query: "Pilots")), "note"))
    // A nameless box is no line of its own, in view or past it, and is not counted.
    XCTAssertNil(line(read(harbour(), AXTree.Options(offscreen: true)), "box"))
  }

  func testASearchCountsItsMatchBelowTheFoldAndFindsItThere() {
    let found = read(harbour(), AXTree.Options(query: "Berth 80"))
    XCTAssertEqual(found.refs, 0)
    XCTAssertEqual(found.offscreen, 1, "the match, and not the three that do not match")
    XCTAssertEqual(found.text, "… at least 1 element out of view not searched; scroll, or search with offscreen\n")
    // The read that line asks for shows it.
    let past = read(harbour(), AXTree.Options(query: "Berth 80", offscreen: true))
    XCTAssertEqual(past.text, "b80 AXStaticText \"Berth 80 is free until the evening tide.\" offscreen\n")
    XCTAssertEqual(past.offscreen, 0)
    // A search with no match there says nothing of it: every element was looked at.
    let none = read(harbour(), AXTree.Options(query: "Berth 90"))
    XCTAssertEqual(none.offscreen, 0)
    XCTAssertEqual(none.text, "")
    // An exact name is one element there, and none in view.
    let named = read(harbour(), AXTree.Options(exactName: "Send order"))
    XCTAssertNil(named.uniqueRef)
    XCTAssertEqual(named.offscreen, 1)
    XCTAssertEqual(read(harbour(), AXTree.Options(exactName: "Send order", offscreen: true)).uniqueRef, "send")
  }

  func testOutsideAPageAnEmptyFrameIsNotListedAndNotCounted() {
    // The same elements in a scroll area of an app: one with no extent is one the app does not show at all.
    var src = harbour()
    src.nodes["web"]!.0.role = "AXScrollArea"
    for options in [AXTree.Options(), AXTree.Options(offscreen: true)] {
      let res = read(src, options)
      XCTAssertEqual(refs(res), ["web", "b1", "note", "reload"])
      XCTAssertEqual(res.offscreen, 0)
    }
    XCTAssertEqual(read(src, AXTree.Options(query: "Berth 80", offscreen: true)).text, "")
  }

  func testAReadByRefOfSuchAnElementSaysItIsOutOfView() {
    let above = [web, window]
    let byRef = read(harbour(), root: "send", above: above, AXTree.Options(includeRoot: true))
    XCTAssertEqual(byRef.refs, 0)
    XCTAssertEqual(byRef.offscreen, 1)
    XCTAssertEqual(byRef.text, "… at least 1 more element out of view; scroll, or read with offscreen\n")
    let past = read(harbour(), root: "send", above: above, AXTree.Options(includeRoot: true, offscreen: true))
    XCTAssertEqual(past.text, "send AXButton \"Send order\" press offscreen\n")
    // The group is read by its ref with what is in it.
    let group = read(harbour(), root: "racks", above: above, AXTree.Options(includeRoot: true, offscreen: true))
    XCTAssertEqual(refs(group), ["racks", "rack12"])
    // A read that is not told what is above its root cannot know that it is in a page: nothing, as before.
    let untold = read(harbour(), root: "send", AXTree.Options(includeRoot: true, offscreen: true))
    XCTAssertEqual(untold.refs, 0)
    XCTAssertEqual(untold.offscreen, 0)
  }

  // MARK: a table

  /// The page shows y 120 to 900 and the rows are 30 high from y 150: 25 are in view and 5 below the fold.
  private func oven() -> CutTable {
    let src = CutTable()
    src.nodes["w"] = (NodeInfo(role: "AXWindow", label: "Oven", frame: win), ["web"])
    src.nodes["web"] = (NodeInfo(role: "AXWebArea", label: "Oven", frame: page), ["table", "end"])
    var rows: [String] = []
    for i in 1...30 {
      let y = CGFloat(120 + 30 * i)
      let box = CGRect(x: 24, y: y, width: 400, height: 30)
      src.nodes["r\(i)"] = (NodeInfo(role: "AXRow", frame: box), ["c\(i)"])
      src.nodes["c\(i)"] = (NodeInfo(role: "AXCell", frame: box), ["t\(i)"])
      src.nodes["t\(i)"] = (NodeInfo(role: "AXStaticText", label: "Tray \(i)",
                                     frame: y < 900 ? CGRect(x: 38, y: y + 6, width: 51, height: 17) : cut(38, 51)), [])
      rows.append("r\(i)")
    }
    src.nodes["table"] = (NodeInfo(role: "AXTable", label: "Trays", frame: CGRect(x: 24, y: 150, width: 400, height: 750)), rows)
    src.nodes["end"] = (NodeInfo(role: "AXStaticText", label: "End of the oven", frame: cut()), [])
    return src
  }

  func testTheReadThatALineAsksForShowsTheRowsItCounted() {
    // A search in view counts the rows below the fold and says how to search them.
    let found = read(oven(), AXTree.Options(query: "Tray 28"))
    XCTAssertEqual(found.refs, 0)
    XCTAssertEqual(found.offscreen, 5)
    XCTAssertEqual(found.text, "… at least 5 elements out of view not searched; scroll, or search with offscreen\n")
    // That search finds the row: its text has no extent, and is in the page all the same.
    let past = read(oven(), AXTree.Options(query: "Tray 28", offscreen: true))
    XCTAssertEqual(past.text, "t28 AXStaticText \"Tray 28\" offscreen\n")
    XCTAssertEqual(read(oven(), AXTree.Options(role: "AXStaticText", exactName: "Tray 28", offscreen: true)).uniqueRef, "t28")
    // A read of the whole page lists the 25 in view and counts the rest, and the paragraph after the table.
    let whole = read(oven())
    XCTAssertEqual(refs(whole).filter { $0.hasPrefix("t") && $0 != "table" }, (1...25).map { "t\($0)" })
    XCTAssertEqual(whole.offscreen, 6)
    // And past the view every row, the last five marked.
    let all = read(oven(), AXTree.Options(offscreen: true))
    XCTAssertEqual(refs(all).filter { $0.hasPrefix("t") && $0 != "table" }, (1...30).map { "t\($0)" })
    XCTAssertEqual(line(all, "t25"), "    t25 AXStaticText \"Tray 25\"")
    XCTAssertEqual(line(all, "t26"), "    t26 AXStaticText \"Tray 26\" offscreen")
    XCTAssertEqual(line(all, "end"), "  end AXStaticText \"End of the oven\" offscreen")
    XCTAssertEqual(all.offscreen, 0)
  }

  // MARK: a skeleton

  func testASkeletonCountsWhatIsBelowTheFoldOfAPageAsOutOfView() {
    var src = harbour()
    src.nodes["web"]!.1 = ["b1", "box", "table"]
    src.nodes["table"] = (NodeInfo(role: "AXTable", label: "Moorings", frame: cut(24, 300)), ["m1"])
    src.nodes["m1"] = (NodeInfo(role: "AXButton", label: "Mooring 1", actions: ["AXPress"], frame: cut(24, 60)), [])
    let res = read(src, AXTree.Options(skeleton: true))
    XCTAssertNil(line(res, "table"))
    XCTAssertEqual(res.offscreen, 2, "the table and the button in it")
    // What shows past the box with no height is counted in its page, as it was.
    XCTAssertTrue(line(res, "web")?.hasSuffix("(2 elements, 0 actionable)") ?? false, res.text)
    let all = read(src, AXTree.Options(skeleton: true, offscreen: true))
    XCTAssertTrue(line(all, "table")?.hasSuffix("\"Moorings\" offscreen (1 elements, 1 actionable)") ?? false, all.text)
    XCTAssertTrue(line(all, "web")?.hasSuffix("(4 elements, 1 actionable)") ?? false, all.text)
    XCTAssertEqual(all.offscreen, 0)
    XCTAssertFalse(all.marks.contains { $0.ref == "table" })
  }
}
