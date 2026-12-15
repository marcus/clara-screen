// What a read says where a table, an outline or a list is cut inside another one. Each says under itself how many
// of its own rows were left out, the one around it says only what it lost itself, and `omitted` counts those rows.
import CoreGraphics
import XCTest
@testable import ScreenCore

/// One element of a made-up tree: its ref, its role, its name, whether it is selected or can be pressed, and what
/// it holds.
private struct Part {
  var ref: String, role: String, label = "", selected = false, press = false, kids: [Part] = []
}
private func row(_ ref: String, _ label: String = "", selected: Bool = false, holds kids: [Part] = []) -> Part {
  Part(ref: ref, role: "AXRow", label: label, selected: selected, kids: kids)
}
private func cell(_ ref: String, _ label: String, holds kids: [Part] = []) -> Part { Part(ref: ref, role: "AXCell", label: label, kids: kids) }
private func text(_ ref: String, _ label: String) -> Part { Part(ref: ref, role: "AXStaticText", label: label) }
private func button(_ ref: String, _ label: String) -> Part { Part(ref: ref, role: "AXButton", label: label, press: true) }
private func group(_ ref: String, _ label: String, _ kids: [Part]) -> Part { Part(ref: ref, role: "AXGroup", label: label, kids: kids) }
private func list(_ ref: String, _ label: String, _ kids: [Part]) -> Part { Part(ref: ref, role: "AXList", label: label, kids: kids) }
private func table(_ ref: String, _ label: String, _ kids: [Part]) -> Part { Part(ref: ref, role: "AXTable", label: label, kids: kids) }
private func outline(_ ref: String, _ label: String, _ kids: [Part]) -> Part { Part(ref: ref, role: "AXOutline", label: label, kids: kids) }
private func window(_ kids: [Part]) -> Part { Part(ref: "w", role: "AXWindow", label: "Harbour office", kids: kids) }

/// A list that holds a text and a table whose rows carry their names, and a button after the list.
private func boards(_ rows: Int) -> Part {
  let crew = (1...rows).map { row("r\($0)", "Deckhand \($0)") }
  return window([list("boards", "Boards", [text("watch", "On watch today"), table("crew", "Crew", crew)]), button("done", "Done")])
}
/// An outline of three rows whose first row holds a table.
private func files(_ rows: Int) -> Part {
  let cargo = (1...rows).map { row("k\($0)", "Crate \($0)") }
  return window([outline("files", "Files", [row("o1", "manifest", holds: [table("cargo", "Cargo", cargo)]), row("o2", "ledger"), row("o3", "tides")])])
}
/// A list of three piers. Each pier holds a list, and that list holds a text, a table of deckhands and a text.
private func piers(_ first: Int) -> Part {
  func pier(_ i: Int, _ hands: Int) -> Part {
    let crew = (1...hands).map { row("h\(i)_\($0)", "Deckhand \(i).\($0)") }
    let berths = [text("b\(i)a", "Berth \(i) east"), table("crew\(i)", "Crew \(i)", crew), text("b\(i)z", "Berth \(i) west")]
    return group("pier\(i)", "Pier \(i)", [list("berths\(i)", "Berths \(i)", berths)])
  }
  return window([list("piers", "Piers", [pier(1, first), pier(2, 3), pier(3, 2)]), button("done", "Done")])
}
/// A list of thirty berths inside a list, with two texts after it.
private func lists() -> Part {
  let berths = (1...30).map { text("b\($0)", "Berth \($0)") }
  let items = [text("north", "North pier"), list("berths", "Berths", berths), text("south", "South pier"), text("west", "West pier")]
  return window([list("piers", "Piers", items), button("done", "Done")])
}
/// A table with no name and no action, which a listing gives no line, inside a list, with texts after it. Its rows
/// have no name either: each holds the cell that names a deckhand, and `selected` says which are listed for that.
private func unnamedTable(_ rows: Int, after: Int, selected: (Int) -> Bool = { _ in false }) -> Part {
  let crew = (1...rows).map { row("r\($0)", selected: selected($0), holds: [cell("c\($0)", "Deckhand \($0)")]) }
  let rest = [text("tides", "Tides at noon"), text("wind", "Wind from the west"), text("fog", "Fog by dusk")].prefix(after)
  let items: [Part] = [text("watch", "On watch today"), table("crew", "", crew)] + rest
  return window([list("boards", "Boards", items), button("done", "Done")])
}
/// Three levels with the one that has no line in the middle: a list holds a table with no name, whose rows have none
/// either, and each row holds a cell that names a boat and holds a list of its hands.
private func fleet(_ first: Int) -> Part {
  func boat(_ i: Int, _ hands: Int) -> Part {
    let crew = (1...hands).map { text("h\(i)_\($0)", "Deckhand \(i).\($0)") }
    return row("r\(i)", holds: [cell("boat\(i)", "Boat \(i)", holds: [list("hands\(i)", "Hands \(i)", crew)])])
  }
  return window([list("fleet", "Fleet", [table("boats", "", [boat(1, first), boat(2, 4), boat(3, 3)]), text("notes", "Harbour notes")]), button("done", "Done")])
}
/// An outline whose thirteenth row holds a table with no name and nothing else. With `named` that row carries a
/// name and keeps its line; without, it has none and is listed only while it is selected.
private func manifest(named: Bool) -> Part {
  let hold = (1...8).map { row("k\($0)", holds: [cell("c\($0)", "Crate \($0)")]) }
  let lead = (1...12).map { row("p\($0)", "Chart \($0)") }
  let o1 = row("o1", named ? "manifest" : "", selected: !named, holds: [table("cargo", "", hold)])
  let rows: [Part] = lead + [o1, row("o2", "ledger"), row("o3", "tides")]
  return window([outline("files", "Files", rows), button("send", "Send order")])
}

/// A list of six notices with `last` after them, and a button after the list.
private func notices(then last: Part) -> Part {
  let items: [Part] = (1...6).map { text("n\($0)", "Notice \($0)") } + [last]
  return window([list("boards", "Boards", items), button("done", "Done")])
}

/// The tree as a source that reads it the way a live one is read. `reading` says how its collections give their
/// children: all at once, as a source that does not page does; in pages of their children; or, for a table or an
/// outline, as the rows on screen with the header first. The helper's own source (`LiveAX` in `MacAX.swift`) gives
/// the last where the rows' indexes run in step, with the total it counts from `AXRows`, and pages through the
/// children otherwise. A table or an outline counts its rows; anything else answers nil, as the helper does for an
/// element that has no `AXRows` to count.
private final class NestedAX: AXSource {
  enum Reading: CaseIterable { case atOnce, pages, visibleRows }
  private(set) var infos: [String: NodeInfo] = [:]
  private(set) var kids: [String: [String]] = [:]
  private(set) var parents: [String: String] = [:]
  let reading: Reading
  /// Tables and outlines whose rows on screen come with no total, as where the count was not answered.
  var uncounted: Set<String> = []
  private var under: [String: [String]] = [:]

  init(_ root: Part, _ reading: Reading = .atOnce) {
    self.reading = reading
    add(root, in: nil)
  }
  private func add(_ part: Part, in parent: String?) {
    precondition(infos[part.ref] == nil, "two elements with the ref \(part.ref)")
    infos[part.ref] = NodeInfo(role: part.role, label: part.label, actions: part.press ? ["AXPress"] : [], selected: part.selected ? true : nil)
    kids[part.ref] = part.kids.map { $0.ref }
    if let parent { parents[part.ref] = parent }
    for kid in part.kids { add(kid, in: part.ref) }
  }

  func info(_ e: String) -> NodeInfo { infos[e]! }
  func children(_ e: String) -> [String] { kids[e]! }
  func hasRows(_ e: String) -> Bool { infos[e]!.role == "AXTable" || infos[e]!.role == "AXOutline" }
  func isCollection(_ e: String) -> Bool { AXTree.pagedRoles.contains(infos[e]!.role) }
  /// The children that are its rows: the rows of a table or an outline, and every child of anything else.
  func rows(_ e: String) -> [String] { hasRows(e) ? kids[e]!.filter { infos[$0]!.role == "AXRow" } : kids[e]! }
  func childCount(_ e: String) -> Int? { reading != .atOnce && isCollection(e) ? kids[e]!.count : nil }
  func children(_ e: String, from index: Int, maxCount: Int) -> [String]? {
    guard reading != .atOnce, isCollection(e) else { return nil }
    let all = kids[e]!, end = min(all.count, index + maxCount)
    return index < end ? Array(all[index..<end]) : []
  }
  func visibleRowPage(_ e: String) -> AXRowPage<String>? {
    guard reading == .visibleRows, hasRows(e) else { return nil }
    let own = rows(e)
    guard !own.isEmpty else { return nil }
    let header = kids[e]!.first(where: { infos[$0]!.role != "AXRow" })
    return AXRowPage(rows: own, header: header, firstIndex: 0, total: uncounted.contains(e) ? nil : own.count)
  }
  func countRows(_ e: String) -> Int? { hasRows(e) ? rows(e).count : nil }
  func countSelectedRows(_ e: String) -> Int? { hasRows(e) ? rows(e).filter { infos[$0]!.selected == true }.count : nil }
  /// An element and all that is under it.
  func below(_ e: String) -> [String] {
    if let known = under[e] { return known }
    let all = [e] + kids[e]!.flatMap { below($0) }
    under[e] = all
    return all
  }
}

/// What a text lists: the ref of each element's line with its indent and its place among the lines, and the lines
/// under collections that say rows were left out.
private struct Listing {
  var lines: [String]
  var refs: [String] = []
  var indent: [String: Int] = [:]
  var at: [String: Int] = [:]
  /// Each line that says rows were left out: its place among the lines, its indent, and its count, nil where it
  /// has none.
  var notes: [(at: Int, indent: Int, rows: Int?)] = []
  /// Lines that speak of what was omitted and have neither form.
  var odd: [String] = []

  init(_ text: String) {
    lines = text.split(separator: "\n").map(String.init)
    for (i, line) in lines.enumerated() {
      let pad = line.prefix(while: { $0 == " " }).count
      let rest = String(line.dropFirst(pad))
      if rest.hasPrefix("…") {
        guard rest.contains("omitted") else { continue }
        let number = rest.split(separator: " ").compactMap { Int($0) }.first
        if rest == "… more omitted; use query or maxBytes" {
          notes.append((at: i, indent: pad / 2, rows: nil))
        } else if let number, number > 0, rest == "… \(number) more rows omitted; use query or maxBytes" {
          notes.append((at: i, indent: pad / 2, rows: number))
        } else {
          odd.append(line)
        }
      } else if let ref = rest.split(separator: " ").first {
        refs.append(String(ref))
        indent[String(ref)] = pad / 2
        at[String(ref)] = i
      }
    }
  }
}

/// A tree of the sweep: the collection the others are in, and the most lines a cut leaves under its collections.
private struct Tree {
  let name: String, top: String, levels: Int, make: () -> Part
}

final class AXCutCountTests: XCTestCase {
  let win = CGRect(x: 0, y: 0, width: 800, height: 600)
  private func read(_ src: NestedAX, max: Int, _ options: AXTree.Options = AXTree.Options(), menu: String? = nil) -> AXTree.Result {
    AXTree.render(root: "w", source: src, clip: win, maxBytes: max, maxDepth: 40, options: options, surface: menu) { $0 }
  }
  private func listing(_ lines: [String]) -> String { lines.map { $0 + "\n" }.joined() }
  private func rowLines(_ text: String) -> [String] {
    text.split(separator: "\n").map(String.init).filter { $0.contains("omitted; use query or maxBytes") }
  }

  // MARK: each collection counts its own rows

  /// A list that holds a table of 24 rows, read at 512 bytes: the list's share of the bytes ends inside the table.
  /// The line under the table counts the table's rows, the list lost nothing and has no line, and `omitted` counts
  /// the rows. The list's own count stood there instead, at the list's indent: `… 0 more rows omitted`, with no
  /// `omitted` at all.
  func testATableCutInsideAListCountsItsOwnRows() {
    for reading in NestedAX.Reading.allCases {
      let res = read(NestedAX(boards(24), reading), max: 512)
      var want = ["boards AXList \"Boards\"", "  watch AXStaticText \"On watch today\"", "  crew AXTable \"Crew\""]
      want += (1...11).map { "    r\($0) AXRow \"Deckhand \($0)\"" }
      want += ["    … 13 more rows omitted; use query or maxBytes", "done AXButton \"Done\" press"]
      XCTAssertEqual(res.text, listing(want), "\(reading)")
      XCTAssertEqual(res.omitted, 13, "\(reading)")
      XCTAssertTrue(res.truncated, "\(reading)")
      XCTAssertTrue(res.omittedAtLeast, "a row can hold more than one element")
    }
  }

  /// An outline whose first row holds a table of 300 rows, read at 1024 bytes: the table says how many of its rows
  /// were left out, and then the outline says how many of its own. The outline's count stood alone there, under
  /// the table's last row, where a reader takes it for the table's.
  func testATableInARowOfAnOutlineAndTheOutlineEachCountTheirOwn() {
    for reading in NestedAX.Reading.allCases {
      let res = read(NestedAX(files(300), reading), max: 1024)
      let end = ["      k25 AXRow \"Crate 25\"", "      … 275 more rows omitted; use query or maxBytes", "  … 2 more rows omitted; use query or maxBytes"]
      XCTAssertTrue(res.text.hasPrefix("files AXOutline \"Files\"\n  o1 AXRow \"manifest\"\n    cargo AXTable \"Cargo\"\n      k1 AXRow \"Crate 1\"\n"), res.text)
      XCTAssertTrue(res.text.hasSuffix(listing(end)), "\(reading)\n\(res.text)")
      XCTAssertEqual(rowLines(res.text).count, 2, res.text)
      XCTAssertEqual([res.refs, res.omitted], [28, 277], "\(reading)")
      XCTAssertTrue(res.truncated)
    }
  }

  /// Three levels: a table in a list in a list. Each has its line, the innermost first, so that each stands where
  /// its own rows end.
  func testThreeCollectionsOneInsideTheOtherEachCountTheirOwn() {
    for reading in NestedAX.Reading.allCases {
      let res = read(NestedAX(piers(20), reading), max: 648)
      let end = ["        h1_9 AXRow \"Deckhand 1.9\"", "        … 11 more rows omitted; use query or maxBytes",
                 "      … 1 more rows omitted; use query or maxBytes", "  … 2 more rows omitted; use query or maxBytes", "done AXButton \"Done\" press"]
      XCTAssertTrue(res.text.hasSuffix(listing(end)), "\(reading)\n\(res.text)")
      XCTAssertEqual(rowLines(res.text).count, 3, res.text)
      XCTAssertEqual(res.omitted, 14, "\(reading)")
    }
  }

  /// A list in a list: what a list holds are its rows, whatever they are.
  func testAListCutInsideAListCountsItsOwnItems() {
    for reading in NestedAX.Reading.allCases {
      let res = read(NestedAX(lists(), reading), max: 496)
      let end = ["    b9 AXStaticText \"Berth 9\"", "    … 21 more rows omitted; use query or maxBytes", "  … 2 more rows omitted; use query or maxBytes",
                 "done AXButton \"Done\" press"]
      XCTAssertTrue(res.text.hasSuffix(listing(end)), "\(reading)\n\(res.text)")
      XCTAssertEqual(res.omitted, 23, "\(reading)")
    }
  }

  /// Three lists side by side, each cut by its own share (a fifth of the bytes here): each has its own line, and
  /// none says another's again. The third is cut inside its one item, of which something is listed: it lost no
  /// whole row, and its line gives no number where the list before it gave fourteen.
  func testCollectionsEachCutByItsOwnShareEachSayTheirOwn() {
    let north = (1...20).map { text("n\($0)", "Berth \($0) north") }, south = (1...20).map { text("s\($0)", "Berth \($0) south") }
    let shed = group("shed1", "Shed 1", (1...20).map { text("k\($0)", "Crate \($0)") })
    let src = NestedAX(window([list("north", "North pier", north), list("south", "South pier", south), list("sheds", "Sheds", [shed]),
                               button("done", "Done")]))
    var options = AXTree.Options()
    options.collectionShare = 0.2
    let res = read(src, max: 1050, options)
    var want = ["north AXList \"North pier\""]
    want += (1...6).map { "  n\($0) AXStaticText \"Berth \($0) north\"" }
    want += ["  … 14 more rows omitted; use query or maxBytes", "south AXList \"South pier\""]
    want += (1...6).map { "  s\($0) AXStaticText \"Berth \($0) south\"" }
    want += ["  … 14 more rows omitted; use query or maxBytes", "sheds AXList \"Sheds\"", "  shed1 AXGroup \"Shed 1\""]
    want += (1...6).map { "    k\($0) AXStaticText \"Crate \($0)\"" }
    want += ["  … more omitted; use query or maxBytes", "done AXButton \"Done\" press"]
    XCTAssertEqual(res.text, listing(want))
    XCTAssertEqual(res.omitted, 29)
  }

  // MARK: where there is no count to give

  /// Where the share ends and no whole row is left out, the line says that something is left out and gives no
  /// number: in what follows the rows (here a table with no rows at all, cut in its header), and inside the last
  /// row. `… 0 more rows omitted` stood there. `omitted` counts the line that is known to be missing.
  func testWhereNoWholeRowIsLeftOutTheLineHasNoNumber() {
    let sorts = ["pier", "time", "ferry", "berth", "crew", "tide"].enumerated().map { button("h\($0.offset + 1)", "Sort by \($0.element)") }
    for reading in NestedAX.Reading.allCases {
      let header = read(NestedAX(window([table("grid", "Sailings", [group("head", "", sorts)])]), reading), max: 144)
      XCTAssertEqual(header.text, listing(["grid AXTable \"Sailings\"", "  h1 AXButton \"Sort by pier\" press", "  h2 AXButton \"Sort by time\" press",
                                           "  … more omitted; use query or maxBytes"]), "\(reading)")
      XCTAssertEqual(header.omitted, 1, "\(reading)")
      XCTAssertTrue(header.truncated)

      let sailings = (1...3).map { row("r\($0)", "Sailing \($0)", holds: [cell("a\($0)", "Pier \($0)"), cell("b\($0)", "Ferry \($0)")]) }
      let src = NestedAX(window([table("grid", "Sailings", sailings)]), reading)
      let last = read(src, max: 250)
      XCTAssertTrue(last.text.hasSuffix("    b2 AXCell \"Ferry 2\"\n  r3 AXRow \"Sailing 3\"\n  … more omitted; use query or maxBytes\n"), "\(reading)\n\(last.text)")
      XCTAssertEqual(last.omitted, 1, "\(reading)")
      // Cut inside a row that others follow: the line counts the rows after it, and `omitted` the cell known to
      // be missing from it as well.
      let inside = read(src, max: 194)
      XCTAssertTrue(inside.text.hasSuffix("  r2 AXRow \"Sailing 2\"\n    a2 AXCell \"Pier 2\"\n  … 1 more rows omitted; use query or maxBytes\n"), "\(reading)\n\(inside.text)")
      XCTAssertEqual(inside.omitted, 2, "\(reading)")
    }
  }

  /// Rows on screen that an app gave with no total it can be held to are not counted: the line has no number,
  /// under the innermost collection and under one around it alike.
  func testRowsGivenWithNoTotalAreNotCounted() {
    let inner = NestedAX(boards(24), .visibleRows)
    inner.uncounted = ["crew"]
    let crew = read(inner, max: 512)
    XCTAssertTrue(crew.text.hasSuffix(listing(["    r11 AXRow \"Deckhand 11\"", "    … more omitted; use query or maxBytes", "done AXButton \"Done\" press",
                                               "… incomplete collection read; row coverage unknown"])), crew.text)
    XCTAssertFalse(crew.text.contains("more rows omitted"), crew.text)
    XCTAssertEqual(crew.omitted, 1)

    let outer = NestedAX(files(300), .visibleRows)
    outer.uncounted = ["files"]
    let both = read(outer, max: 1024)
    XCTAssertTrue(both.text.hasSuffix(listing(["      k25 AXRow \"Crate 25\"", "      … 275 more rows omitted; use query or maxBytes",
                                               "  … more omitted; use query or maxBytes", "… incomplete collection read; row coverage unknown"])), both.text)
    XCTAssertEqual(both.omitted, 275)
  }

  /// Something left out is counted even where no line is known to be missing and no row can be counted. A table
  /// whose rows are all selected says so in a line under its own, before its first row. Here the list's share ends
  /// before that line would, and the table's rows came with no total: `omitted` counts one. The table's two counts
  /// are asked of it apart from the rows on screen (`AX.count` and `AX.visibleRows`), so one can be answered where
  /// the other is not.
  func testSomethingLeftOutIsCountedWhereNoLineIsKnownToBeMissing() {
    let crew = (1...12).map { row("r\($0)", selected: true, holds: [cell("c\($0)", "Deckhand \($0)")]) }
    let items: [Part] = (1...6).map { text("n\($0)", "Notice \($0)") } + [table("crew", "Crew", crew)]
    let src = NestedAX(window([list("boards", "Boards", items), button("done", "Done")]), .visibleRows)
    src.uncounted = ["crew"]
    let res = read(src, max: 305)
    var want = ["boards AXList \"Boards\""]
    want += (1...6).map { "  n\($0) AXStaticText \"Notice \($0)\"" }
    want += ["  crew AXTable \"Crew\"", "    … more omitted; use query or maxBytes", "done AXButton \"Done\" press",
             "… incomplete collection read; row coverage unknown"]
    XCTAssertEqual(res.text, listing(want))
    XCTAssertEqual(res.omitted, 1)
    XCTAssertTrue(res.truncated)
  }

  // MARK: all the lines or none

  /// With no room for the lines under the limit of the whole read, none is written: the listing ends there, and the
  /// closing lines say that the read was cut and count what is known to be left out, as a floor.
  func testWithNoRoomForTheLinesNoneIsWrittenAndTheReadSaysItWasCut() {
    for reading in NestedAX.Reading.allCases {
      let res = read(NestedAX(boards(24), reading), max: 172)
      XCTAssertEqual(res.text, listing(["boards AXList \"Boards\"", "  watch AXStaticText \"On watch today\"", "  crew AXTable \"Crew\"",
                                        "    r1 AXRow \"Deckhand 1\"", "    r2 AXRow \"Deckhand 2\"",
                                        "… at least 2 more elements not listed; try skeleton",
                                        "… truncated at 172 bytes; use query, role, ref, or raise maxBytes"]), "\(reading)")
      XCTAssertEqual(res.omitted, 2, "\(reading)")
      XCTAssertTrue(res.truncated)
      XCTAssertTrue(res.omittedAtLeast)
    }
  }

  /// Where the table's line would fit and the outline's after it would not, neither is written: a table that says
  /// what it lost under an outline that does not would read as an outline listed whole.
  func testWhereNotEveryLineFitsNoneIsWritten() {
    let src = NestedAX(files(60))
    var none = 0, both = 0
    for limit in 300...460 {
      let res = read(src, max: limit)
      let lines = rowLines(res.text)
      XCTAssertNotEqual(lines.count, 1, "\(limit) bytes\n\(res.text)")
      if lines.count == 2 { both += 1 }
      guard lines.isEmpty else { continue }
      XCTAssertTrue(res.text.hasSuffix("… truncated at \(limit) bytes; use query, role, ref, or raise maxBytes\n"), "\(limit) bytes\n\(res.text)")
      // The limits at which the table's line alone had room.
      let listed = res.text.components(separatedBy: "…")[0].utf8.count
      if limit - listed >= "      … 51 more rows omitted; use query or maxBytes\n".utf8.count { none += 1 }
    }
    XCTAssertGreaterThan(none, 20, "the table's line had room and the outline's had not at some of the limits")
    XCTAssertGreaterThan(both, 20)
  }

  // MARK: what `omitted` and the closing line count

  /// `omitted` counts the rows the lines under collections count and what the limit of the whole read left out
  /// after them. The closing line counts only the second: the lines have said the first.
  func testTheClosingLineCountsOnlyWhatNoLineUnderACollectionCounts() {
    let crew = (1...24).map { row("r\($0)", "Deckhand \($0)") }
    let orders = (1...10).map { button("b\($0)", "Send order \($0)") }
    let kids: [Part] = [list("boards", "Boards", [text("watch", "On watch today"), table("crew", "Crew", crew)])] + orders
    let res = read(NestedAX(window(kids)), max: 512)
    XCTAssertTrue(res.text.hasSuffix(listing(["    r11 AXRow \"Deckhand 11\"", "    … 13 more rows omitted; use query or maxBytes",
                                              "b1 AXButton \"Send order 1\" press", "b2 AXButton \"Send order 2\" press",
                                              "… 8 more elements not listed; try skeleton",
                                              "… truncated at 512 bytes; use query, role, ref, or raise maxBytes"])), res.text)
    XCTAssertEqual(res.omitted, 21)
    XCTAssertTrue(res.omittedAtLeast)
  }

  /// A read by ref holds its limit: its closing lines take lines back to make room for themselves. Where the lines
  /// under the collections go that way, the closing line counts their rows, as a floor, so the rows are still said.
  func testAReadByRefThatTakesTheLinesBackCountsTheirRowsInItsClosingLine() {
    let crew = (1...24).map { row("r\($0)", "Deckhand \($0)") }
    let send = button("send", "Send the order to the harbour office before the evening tide turns")
    let src = NestedAX(window([list("boards", "Boards", [text("watch", "On watch today"), table("crew", "Crew", crew)]), send]))
    var back = 0, kept = 0
    for limit in 480...760 {
      let res = read(src, max: limit, AXTree.Options(includeRoot: true))
      XCTAssertLessThanOrEqual(res.text.utf8.count, limit, "a read by ref holds its limit")
      if !rowLines(res.text).isEmpty { kept += 1; continue }
      // The table's 24 rows that are not listed and the button: every one is in `omitted` only where the lines
      // were written and then taken back.
      let rows = res.text.components(separatedBy: " AXRow ").count - 1
      guard res.omitted == 25 - rows else { continue }
      back += 1
      XCTAssertTrue(res.text.hasSuffix("… at least \(res.omitted) more elements not listed; try skeleton\n"
                                       + "… truncated at \(limit) bytes; use query, role, ref, or raise maxBytes\n"), "\(limit) bytes\n\(res.text)")
    }
    XCTAssertGreaterThan(back, 20, "the lines were taken back at some of the limits")
    XCTAssertGreaterThan(kept, 20)
  }

  /// An open menu is listed in bytes of its own, and what its lines count is not taken from the count of what the
  /// window left out.
  func testRowsCountedUnderAnOpenMenuAreNotTakenFromTheWindowsCount() {
    let recent = (1...20).map { text("m\($0)", "Sailing \($0)") }
    let orders = (1...30).map { button("b\($0)", "Send order \($0)") }
    let kids: [Part] = [Part(ref: "menu", role: "AXMenu", kids: [list("recent", "Recent", recent)])] + orders
    var options = AXTree.Options()
    options.collectionShare = 0.2
    let res = read(NestedAX(window(kids)), max: 1032, options, menu: "menu")
    XCTAssertTrue(res.text.hasSuffix(listing(["b22 AXButton \"Send order 22\" press", "open menu:", "recent AXList \"Recent\"", "  m1 AXStaticText \"Sailing 1\"",
                                              "  m2 AXStaticText \"Sailing 2\"", "  m3 AXStaticText \"Sailing 3\"", "  m4 AXStaticText \"Sailing 4\"",
                                              "  m5 AXStaticText \"Sailing 5\"", "  m6 AXStaticText \"Sailing 6\"",
                                              "  … 14 more rows omitted; use query or maxBytes", "… 8 more elements not listed; try skeleton",
                                              "… truncated at 1032 bytes; use query, role, ref, or raise maxBytes"])), res.text)
    XCTAssertEqual(res.omitted, 22)
  }

  // MARK: a collection with no line of its own

  /// A table with no name and no action has no line, and its rows stand at the indent of what is beside it. Cut
  /// inside one that sits in a list, the two lines come out at one indent, the table's first: one row of the table,
  /// then three of the list.
  func testATableWithNoLineOfItsOwnSaysItsRowsBeforeTheListAroundIt() {
    for reading in NestedAX.Reading.allCases {
      let res = read(NestedAX(unnamedTable(12, after: 3), reading), max: 478)
      var want = ["boards AXList \"Boards\"", "  watch AXStaticText \"On watch today\""]
      want += (1...11).map { "  c\($0) AXCell \"Deckhand \($0)\"" }
      want += ["  … 1 more rows omitted; use query or maxBytes", "  … 3 more rows omitted; use query or maxBytes", "done AXButton \"Done\" press"]
      XCTAssertEqual(res.text, listing(want), "\(reading)")
      XCTAssertEqual(res.omitted, 4, "\(reading)")
    }
  }

  /// Three levels with the table that has no line in the middle: the list of hands, then the table's two rows, then
  /// the one item the outer list lost, the last two at one indent.
  func testThreeLevelsWithTheUnnamedTableInTheMiddle() {
    for reading in NestedAX.Reading.allCases {
      let res = read(NestedAX(fleet(12), reading), max: 720)
      let end = ["      h1_11 AXStaticText \"Deckhand 1.11\"", "      … 1 more rows omitted; use query or maxBytes",
                 "  … 2 more rows omitted; use query or maxBytes", "  … 1 more rows omitted; use query or maxBytes", "done AXButton \"Done\" press"]
      XCTAssertTrue(res.text.hasPrefix("fleet AXList \"Fleet\"\n  boat1 AXCell \"Boat 1\"\n    hands1 AXList \"Hands 1\"\n"), res.text)
      XCTAssertTrue(res.text.hasSuffix(listing(end)), "\(reading)\n\(res.text)")
      XCTAssertEqual(res.omitted, 4, "\(reading)")
    }
  }

  /// A collection inside a row of which nothing is listed is counted with that row, and has no line: a line of
  /// its rows would stand under the row before. Here the row has no name and is listed only for its state. At 400
  /// bytes its own line does not fit. At 420 it fits and the first cell of the table in it does not, so the row's
  /// line goes with that cell, and what the table noted goes with the row: the text is the same. A row that keeps
  /// its line keeps what the table in it says under it.
  func testACollectionInARowLeftOutWholeIsCountedWithThatRow() {
    for reading in NestedAX.Reading.allCases {
      for limit in [400, 420] {
        let gone = read(NestedAX(manifest(named: false), reading), max: limit)
        XCTAssertTrue(gone.text.hasSuffix(listing(["  p12 AXRow \"Chart 12\"", "  … 3 more rows omitted; use query or maxBytes", "send AXButton \"Send order\" press"])),
                      "\(reading), \(limit) bytes\n\(gone.text)")
        XCTAssertEqual(rowLines(gone.text).count, 1, gone.text)
        XCTAssertEqual(gone.omitted, 3, "\(reading), \(limit) bytes")
      }

      let kept = read(NestedAX(manifest(named: true), reading), max: 420)
      XCTAssertTrue(kept.text.contains(listing(["  p12 AXRow \"Chart 12\"", "  o1 AXRow \"manifest\"", "    … 8 more rows omitted; use query or maxBytes",
                                                "  … 2 more rows omitted; use query or maxBytes"])), "\(reading)\n\(kept.text)")
      XCTAssertEqual(rowLines(kept.text).count, 2, kept.text)
    }
  }

  // MARK: what is no row of the table

  /// Every row of a table selected is said once, in a line under the table that is written when the walk meets the
  /// first row. Where the share ends right after that line, nothing of the first row is listed: the line is the
  /// table's. The count took that row for listed and said one too few, `… 11 more rows omitted` of twelve.
  func testARowWithOnlyTheLineOfAllRowsSelectedIsCountedAsLeftOut() {
    for reading in NestedAX.Reading.allCases {
      let crew = (1...12).map { row("r\($0)", selected: true, holds: [cell("c\($0)", "Deckhand \($0)")]) }
      let src = NestedAX(notices(then: table("crew", "Crew", crew)), reading)
      let whole = read(src, max: 65536).text
      XCTAssertTrue(whole.contains("  crew AXTable \"Crew\"\n    … all 12 rows selected\n    c1 AXCell \"Deckhand 1\"\n"), whole)
      // The list's share ends ten bytes into the line of the first cell.
      let head = whole.components(separatedBy: "    c1 AXCell")[0].utf8.count
      let share = head - "boards AXList \"Boards\"\n".utf8.count + 10
      let limit = (share...4 * share).first { Int(Double($0) * 0.7) >= share }!
      let cut = read(src, max: limit)
      XCTAssertTrue(cut.text.hasSuffix(listing(["  crew AXTable \"Crew\"", "    … all 12 rows selected", "    … 12 more rows omitted; use query or maxBytes",
                                                "done AXButton \"Done\" press"])), "\(reading), \(limit) bytes\n\(cut.text)")
      XCTAssertEqual(cut.omitted, 12, "\(reading)")
    }
  }

  /// The rows of a table on screen come with its header first, which is no row. Where the share ends in the header
  /// and nothing of it is listed, the line counts the table's nine rows: read as its rows on screen, the table
  /// counted the header with them and said ten.
  func testAHeaderLeftOutIsNotCountedAsARow() {
    let sorts = group("head", "", [button("h1", "Sort by pier"), button("h2", "Sort by time")])
    let sailings = (1...9).map { row("r\($0)", holds: [cell("c\($0)", "Sailing \($0)")]) }
    for reading in NestedAX.Reading.allCases {
      let res = read(NestedAX(notices(then: table("grid", "Sailings", [sorts] + sailings)), reading), max: 320)
      XCTAssertTrue(res.text.hasSuffix(listing(["  n6 AXStaticText \"Notice 6\"", "  grid AXTable \"Sailings\"", "    … 9 more rows omitted; use query or maxBytes",
                                                "done AXButton \"Done\" press"])), "\(reading)\n\(res.text)")
      // The nine rows, and the button of the header that is known to be missing.
      XCTAssertEqual(res.omitted, 10, "\(reading)")
    }
  }

  // MARK: every limit

  private var trees: [Tree] {
    [
      Tree(name: "a table in a list", top: "boards", levels: 1) { boards(14) },
      Tree(name: "a table of rows listed for their state in a row of an outline", top: "files", levels: 2) {
        let crates = (1...16).map { row("k\($0)", selected: $0 % 3 != 0, holds: [cell("c\($0)", "Crate \($0)")]) }
        let rows = [row("o1", "manifest", holds: [table("cargo", "Cargo", crates)]), row("o2", "ledger"), row("o3", "tides")]
        return window([outline("files", "Files", rows), button("send", "Send order")])
      },
      Tree(name: "a table in a list in a list", top: "piers", levels: 3) { piers(9) },
      Tree(name: "a table with no line in a list", top: "boards", levels: 2) { unnamedTable(12, after: 2, selected: { $0 % 4 == 1 }) },
      Tree(name: "a list in a table with no line in a list", top: "fleet", levels: 3) { fleet(7) },
      Tree(name: "a grid in a list", top: "decks", levels: 2) {
        let berths = (1...10).map { row("g\($0)", "Berth \($0)", holds: [cell("x\($0)", "Ferry \($0)")]) }
        return window([list("decks", "Decks", [Part(ref: "grid", role: "AXGrid", label: "Berths", kids: berths), text("after", "Closed at dusk")]),
                       button("done", "Done")])
      },
      Tree(name: "a table with no line in a row listed for its state", top: "files", levels: 2) {
        let lead = (1...14).map { row("p\($0)", holds: [cell("q\($0)", "Chart \($0)")]) }
        let hold = (1...8).map { row("k\($0)", selected: $0 % 2 == 0, holds: [cell("c\($0)", "Crate \($0)")]) }
        let rest = [row("o1", selected: true, holds: [table("cargo", "", hold), cell("n1", "manifest")]),
                    row("o2", selected: true, holds: [cell("n2", "ledger")]), row("o3", holds: [cell("n3", "tides")])]
        let rows: [Part] = lead + rest
        return window([outline("files", "Files", rows), button("send", "Send order")])
      },
      Tree(name: "a table whose rows are all selected in a list", top: "boards", levels: 1) {
        let crew = (1...10).map { row("r\($0)", selected: true, holds: [cell("c\($0)", "Deckhand \($0)")]) }
        return window([list("boards", "Boards", [text("watch", "On watch today"), table("crew", "Crew", crew)]), button("done", "Done")])
      },
      Tree(name: "a table with a header in a list", top: "boards", levels: 1) {
        let sorts = group("head", "", [button("h1", "Sort by pier"), button("h2", "Sort by time")])
        let sailings = (1...9).map { row("r\($0)", holds: [cell("c\($0)", "Sailing \($0)")]) }
        return window([list("boards", "Boards", [text("watch", "On watch today"), table("grid", "Sailings", [sorts] + sailings)]), button("done", "Done")])
      },
    ]
  }

  /// One read of `src` against the read with no limit (`whole`), where `top` is the collection the others are in.
  /// What must hold is in the test below; each breach goes to `fault`. Returns how many lines stand under
  /// collections, and whether anything of `top` was left out.
  private func check(_ src: NestedAX, top: String, whole: Listing, cut: AXTree.Result, scoped: Bool, limit: Int,
                     fault: (String) -> Void) -> (lines: Int, cut: Bool) {
    let got = Listing(cut.text)
    let inTop = Set(src.below(top))
    let wholeTop = whole.refs.filter { inTop.contains($0) }, gotTop = got.refs.filter { inTop.contains($0) }
    guard Array(wholeTop.prefix(gotTop.count)) == gotTop else {
      fault("what is listed of the collection is not the start of the whole listing")
      return (0, false)
    }
    if !got.odd.isEmpty { fault("a line about what was omitted in neither form: \(got.odd)") }
    if scoped, cut.text.utf8.count > limit { fault("a read by ref is over its limit") }
    guard gotTop.count < wholeTop.count else {
      if !got.notes.isEmpty { fault("a line says rows were left out of a collection that is listed whole") }
      return (0, false)
    }
    // The first element the limit left out, and the collections it is in, the innermost first.
    let first = wholeTop[gotTop.count]
    let listed = Set(got.refs)
    func shown(_ e: String) -> Bool { src.below(e).contains(where: { listed.contains($0) }) }
    func above(_ e: String) -> [String] {
      var all: [String] = [], next = src.parents[e]
      while let a = next { all.append(a); next = src.parents[a] }
      return all
    }
    var chain: [String] = [], up = src.parents[first]
    while let c = up {
      if src.isCollection(c) { chain.append(c) }
      up = c == top ? nil : src.parents[c]
    }
    // Where a collection's rows stand: one step in for each line above them.
    func rowIndent(_ c: String) -> Int { above(c).filter { whole.indent[$0] != nil }.count + (whole.indent[c] != nil ? 1 : 0) }
    func lost(_ c: String) -> Int { src.rows(c).filter { !shown($0) }.count }
    if !cut.truncated { fault("something is left out and the read is not said to be cut") }
    if cut.omitted < 1 { fault("something is left out and omitted is 0") }
    let unlisted = whole.refs.count - got.refs.count
    if cut.omitted > unlisted { fault("omitted is \(cut.omitted), more than the \(unlisted) elements left out") }

    guard let start = got.notes.first?.at else {
      // No line under any collection: the read ends by saying it was cut, and its closing line counts all of it.
      if !scoped, !cut.text.hasSuffix("… truncated at \(limit) bytes; use query, role, ref, or raise maxBytes\n") {
        fault("no line under a collection that lost rows, and the read does not end by saying it was cut")
      }
      let closing = got.lines.filter { $0.contains("not listed") }
      if !scoped, closing.count != 1 { fault("no closing line counts what was left out") }
      for line in closing where line.split(separator: " ").compactMap({ Int($0) }).first != cut.omitted {
        fault("the closing line does not count the \(cut.omitted) that omitted counts: \(line)")
      }
      return (0, true)
    }
    if got.notes.map({ $0.at }) != Array(start..<(start + got.notes.count)) { fault("the lines do not stand together") }
    if gotTop.contains(where: { got.at[$0]! > start }) { fault("something of the collection is listed after its lines") }
    if let last = gotTop.compactMap({ got.at[$0] }).max(), last < start,
       got.lines[(last + 1)..<start].contains(where: { !$0.drop(while: { $0 == " " }).hasPrefix("…") }) {
      fault("the lines do not follow the last thing listed of the collection")
    }
    // Each line is one collection's, the innermost first, and counts that collection's rows of which nothing is
    // listed. A line with no number is the first line's place, where no whole row was lost, or one that cannot count.
    var at = 0, said: Set<String> = [], innermost = chain.count
    for (k, note) in got.notes.enumerated() {
      while at < chain.count {
        let c = chain[at], counts = !src.uncounted.contains(c)
        let own = note.rows.map { counts && lost(c) == $0 } ?? (!counts || (k == 0 && lost(c) == 0))
        if own, rowIndent(c) == note.indent { break }
        at += 1
      }
      guard at < chain.count else {
        let what = note.rows.map { "of \($0) rows" } ?? "with no number"
        fault("a line \(what) at indent \(note.indent) that is no collection's own")
        return (got.notes.count, true)
      }
      innermost = min(innermost, at)
      said.insert(chain[at])
      at += 1
    }
    // No line stands for a collection inside a child that the line of the collection around it counts whole.
    func toward(_ c: String) -> String {
      var kid = first
      while let parent = src.parents[kid], parent != c { kid = parent }
      return kid
    }
    for c in chain[(innermost + 1)...] where !shown(toward(c)) {
      fault("a line stands for a collection inside a child of \(c) of which nothing is listed")
    }
    for (i, c) in chain.enumerated() where !said.contains(c) {
      if i < innermost {
        if shown(c) { fault("\(c) has something listed, lies inside the innermost collection with a line, and has no line") }
      } else if src.uncounted.contains(c) || lost(c) > 0 {
        fault("\(c) lost \(lost(c)) rows and has no line of its own")
      }
    }
    let counted = got.notes.reduce(0) { $0 + ($1.rows ?? 0) }
    if cut.omitted < counted { fault("omitted is \(cut.omitted), less than the \(counted) rows the lines count") }
    if !cut.omittedAtLeast { fault("omitted counts rows and is not said to be a floor") }
    if whole.refs.allSatisfy({ inTop.contains($0) || listed.contains($0) }), got.lines.contains(where: { $0.contains("not listed") }) {
      fault("the closing line counts again what the lines under the collections count")
    }
    return (got.notes.count, true)
  }

  /// Every limit, on trees of two and three levels, read at once, in pages and as rows on screen, whole and by
  /// ref, with rows that carry their names and rows listed only for their state. Of each read:
  /// - Every numbered line is one collection's own, the innermost first: it stands at the indent of that
  ///   collection's rows, after the last thing listed, and its number and the rows of that collection with something
  ///   listed are all its rows. No line holds a number that is not such a count, and none says `0`.
  /// - A collection that lost whole rows and has something listed has a line of its own. The one exception is a
  ///   read with no such line at all: it ends by saying that it was cut, and its closing line counts everything
  ///   `omitted` counts. No room for the lines is one of the ways there.
  /// - `omitted` is at least the sum of the numbers and at most the elements left out, and is said to be a floor.
  /// - The closing line does not count what the lines count.
  func testAtEveryLimitEachCollectionOfANestedTreeCountsItsOwnRows() {
    for tree in trees {
      var faults: [String] = [], withLines = 0, none = 0, deepest = 0
      for reading in NestedAX.Reading.allCases {
        for scoped in [false, true] {
          let src = NestedAX(tree.make(), reading)
          let options = AXTree.Options(includeRoot: scoped)
          let all = read(src, max: 1 << 20, options)
          XCTAssertFalse(all.truncated, "\(tree.name), \(reading)")
          let whole = Listing(all.text)
          for limit in stride(from: 48, through: all.text.utf8.count + 2, by: scoped ? 3 : 1) {
            let cut = read(src, max: limit, options)
            let result = check(src, top: tree.top, whole: whole, cut: cut, scoped: scoped, limit: limit) { fault in
              faults.append(faults.count < 3 ? "\(tree.name), \(reading), by ref \(scoped), \(limit) bytes: \(fault)\n\(cut.text)" : "")
            }
            if result.lines > 0 { withLines += 1 } else if result.cut { none += 1 }
            deepest = max(deepest, result.lines)
          }
        }
      }
      XCTAssertEqual(faults.count, 0, faults.prefix(3).joined(separator: "\n"))
      XCTAssertGreaterThan(withLines, 100, tree.name)
      XCTAssertGreaterThan(none, 100, "\(tree.name): reads with no room for the lines, and reads the whole limit cut")
      XCTAssertEqual(deepest, tree.levels, tree.name)
    }
  }
}
