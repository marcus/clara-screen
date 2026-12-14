// Text an agent must not misread. A listing counts what it cut and says so; a read of one element shows its label
// and value whole; `full` shows more of every text; a dialog's message is not cut; and a query shows the part that
// matched. None of that costs an element: a read lists what the released helper lists, and whole text takes only
// the bytes that listing left over.
import CoreGraphics
import XCTest
@testable import ScreenCore

final class AXTextTests: XCTestCase {
  let win = CGRect(x: 0, y: 0, width: 800, height: 600)
  func at(_ row: Int) -> CGRect { CGRect(x: 20, y: CGFloat(20 + row * 24), width: 400, height: 20) }

  /// A note as a text editor holds it: four lines, 300 characters, ten double quotes.
  let note = [
    "The harbor ferry \"Tern\" leaves pier 4 at 07:15, 09:45 and 12:30 on weekdays.",
    "On Saturdays the \"Tern\" is replaced by the smaller \"Kestrel\", which carries no cars.",
    "Tickets bought on board cost \"2 tokens\" more than tickets bought at the kiosk.",
    "Ask the deckhand for a \"late return\" stamp before six sharp",
  ].joined(separator: "\n")
  /// The note as one line of a tree shows it.
  var flatNote: String { note.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\"", with: "'") }

  /// Exactly `n` characters of numbered words, so any part of it says where in the text it is from.
  func words(_ n: Int, _ word: String = "berth") -> String {
    var s = ""
    var i = 1
    while s.count < n {
      s += word + String(i) + " "
      i += 1
    }
    return String(s.prefix(n - 1)) + "."
  }

  /// A caption one character over the label width, and a path one character over the value width.
  var caption: String { words(81) }
  var path: String { String(repeating: "pier/", count: 12) + "x" }

  func app() -> FakeAX {
    FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), ["note", "caption", "path", "save"]),
      "note": (NodeInfo(role: "AXTextArea", value: note, frame: at(0)), []),
      "caption": (NodeInfo(role: "AXStaticText", label: caption, frame: at(1)), []),
      "path": (NodeInfo(role: "AXTextField", label: "Path", value: path, frame: at(2)), []),
      "save": (NodeInfo(role: "AXButton", label: "Save", actions: ["AXPress"], frame: at(3)), []),
    ])
  }

  func read(_ src: FakeAX, root: String = "w", max: Int = 8192, _ o: AXTree.Options = AXTree.Options(),
            surfaces: [String] = []) -> AXTree.Result {
    AXTree.render(root: root, source: src, clip: win, maxBytes: max, maxDepth: 40, options: o, surfaces: surfaces) { $0 }
  }
  func lines(_ res: AXTree.Result) -> [String] { res.text.split(separator: "\n").map(String.init) }
  /// The texts a tree text shows only in part: each ends in an ellipsis before its closing quote. Notes are not lines.
  func cuts(_ text: String) -> Int {
    var n = 0
    for line in text.split(separator: "\n") where !line.drop(while: { $0 == " " }).hasPrefix("…") {
      n += line.components(separatedBy: "…\"").count - 1
    }
    return n
  }
  let hint = "cut short"
  /// The refs a text lists, in order, and the bytes its lines take. Notes are not lines.
  func refs(_ res: AXTree.Result) -> [String] {
    lines(res).filter { !$0.drop(while: { $0 == " " }).hasPrefix("…") && !$0.hasSuffix(":") }
      .map { String($0.drop(while: { $0 == " " }).prefix { $0 != " " }) }
  }
  func listed(_ res: AXTree.Result) -> Int {
    lines(res).filter { !$0.drop(while: { $0 == " " }).hasPrefix("…") }.reduce(0) { $0 + $1.utf8.count + 1 }
  }
  /// Two reads that list the same elements and leave out the same.
  func assertSameListing(_ a: AXTree.Result, _ b: AXTree.Result, _ what: String, line: UInt = #line) {
    XCTAssertEqual(refs(a), refs(b), what, line: line)
    XCTAssertEqual(a.refs, b.refs, what, line: line)
    XCTAssertEqual(a.omitted, b.omitted, what, line: line)
    XCTAssertEqual(a.truncated, b.truncated, what, line: line)
  }

  // MARK: a cut is never silent

  func testAListingCountsWhatItCutAndSaysHowToReadIt() {
    let res = read(app())
    let shownNote: String = String(flatNote.prefix(60))
    let shownCaption: String = String(caption.prefix(80))
    let shownPath: String = String(path.prefix(60))
    XCTAssertEqual(lines(res), [
      "note AXTextArea \"\" value=\"\(shownNote)…\"",
      "caption AXStaticText \"\(shownCaption)…\"",
      "path AXTextField \"Path\" value=\"\(shownPath)…\"",
      "save AXButton \"Save\" press",
      "… 3 texts \(hint)",
    ])
    XCTAssertEqual(res.clipped, 3)
    XCTAssertEqual(res.clipped, cuts(res.text))
    XCTAssertFalse(res.truncated, "nothing was left out: a cut text is not a truncated read")
    XCTAssertEqual(res.refs, 4)
    XCTAssertNil(res.soleRef)
  }

  func testTheClosingLineIsTheCountAloneAndNeverTheLineOfAnElement() {
    // Every listing with a cut text pays for this line, so it holds the count and nothing a tool's description says
    // already. A reader of these lines knows an element by its quoted name, or by a role as the second word: the
    // line has neither, whatever the count.
    for n in [1, 2, 3, 40, 1200, 65536] {
      let note = AXTree.shortenedNote(n)
      XCTAssertEqual(note, "… \(n) text\(n == 1 ? "" : "s") cut short\n")
      XCTAssertLessThanOrEqual(note.utf8.count, 26)
      XCTAssertFalse(note.contains("\""))
      let words = note.dropLast().split(separator: " ")
      guard words.count == 5 else { return XCTFail(note) }
      XCTAssertEqual(words[0], "…")
      XCTAssertEqual(Int(words[1]), n)
      XCTAssertFalse(words.contains { $0.hasPrefix("AX") })
    }
    XCTAssertEqual(AXTree.shortenedNote(3).utf8.count, 22)
  }

  func testOneCutIsSaidInTheSingularAndNoCutAddsNothing() {
    var src = app()
    src.nodes["w"]!.1 = ["caption", "save"]
    let one = read(src)
    XCTAssertEqual(one.clipped, 1)
    XCTAssertEqual(lines(one).last, "… 1 text \(hint)")
    src.nodes["w"]!.1 = ["save"]
    let none = read(src)
    XCTAssertEqual(none.text, "save AXButton \"Save\" press\n")
    XCTAssertEqual(none.clipped, 0)
  }

  func testTheCutFallsAfterTheWidthNotAtIt() {
    var src = app()
    let label80 = words(80), value60 = String(repeating: "pier/", count: 12)
    src.nodes["caption"]!.0.label = label80
    src.nodes["path"]!.0.value = value60
    src.nodes["w"]!.1 = ["caption", "path"]
    let res = read(src)
    XCTAssertEqual(lines(res), ["caption AXStaticText \"\(label80)\"", "path AXTextField \"Path\" value=\"\(value60)\""])
    XCTAssertEqual(res.clipped, 0)
    XCTAssertEqual(AXTree.labelWidth, 80)
    XCTAssertEqual(AXTree.valueWidth, 60)
  }

  // MARK: a read of one element

  func testARefReadShowsLabelAndValueWholeOnTheLine() {
    let opts = AXTree.Options(includeRoot: true)
    let text = read(app(), root: "caption", opts)
    XCTAssertEqual(text.text, "caption AXStaticText \"\(caption)\"\n")
    XCTAssertEqual(text.clipped, 0)
    XCTAssertFalse(text.truncated)
    let area = read(app(), root: "note", opts)
    XCTAssertEqual(area.text, "note AXTextArea \"\" value=\"\(flatNote)\"\n")
    XCTAssertEqual(area.clipped, 0)
    XCTAssertNil(area.soleRef, "the element a ref names is read whole by that ref, not as a search's only match")
  }

  func testARefReadKeepsTheShortFormForWhatIsUnderIt() {
    var src = app()
    let title = words(120, "quay")
    src.nodes["w"]!.0.label = title
    let res = read(src, AXTree.Options(includeRoot: true))
    XCTAssertEqual(lines(res).first, "w AXWindow \"\(title)\"")
    XCTAssertEqual(res.clipped, 3)
    XCTAssertEqual(lines(res).last, "… 3 texts \(hint)")
    XCTAssertEqual(res.clipped, cuts(res.text))
  }

  func testARefReadCutsALabelOnlyWhereItsBytesRunOut() {
    let opts = AXTree.Options(includeRoot: true)
    for limit in [40, 60, 90] {
      let res = read(app(), root: "caption", max: limit, opts)
      XCTAssertTrue(res.truncated, "\(limit)")
      XCTAssertEqual(res.clipped, 1, "\(limit)")
      XCTAssertEqual(res.refs, 1, "\(limit)")
      XCTAssertLessThanOrEqual(res.text.utf8.count, limit)
      XCTAssertTrue(res.text.hasPrefix("caption AXStaticText \"berth1 "), res.text)
      XCTAssertTrue(res.text.hasSuffix("…\"\n"), res.text)
    }
    let whole = read(app(), root: "caption", max: 105, opts)
    XCTAssertEqual(whole.text.utf8.count, 105)
    XCTAssertFalse(whole.truncated)
  }

  func testElementTextIsTheAppsOwnTextByteForByte() {
    let label = "Departures \"today\"\nand tomorrow"
    let whole = AXTree.elementText(label: label, value: note, maxBytes: 8192)
    XCTAssertEqual(whole["label"] as? String, label)
    XCTAssertEqual(whole["value"] as? String, note)
    let bytes: [UInt8] = Array((whole["value"] as? String ?? "").utf8)
    XCTAssertEqual(bytes, Array(note.utf8))
    XCTAssertEqual(bytes.filter { $0 == 0x0A }.count, 3, "line breaks stay")
    XCTAssertEqual(bytes.filter { $0 == 0x22 }.count, 10, "double quotes stay")
    XCTAssertEqual(whole["valueTruncated"] as? Bool, false)
    XCTAssertNil(whole["valueLeft"])
    XCTAssertNil(whole["labelLeft"])
  }

  func testElementTextSaysHowMuchTheLimitLeftOut() {
    let cut = AXTree.elementText(label: caption, value: note, maxBytes: 100)
    XCTAssertEqual(cut["label"] as? String, caption)
    XCTAssertNil(cut["labelLeft"])
    XCTAssertEqual(cut["value"] as? String, String(note.prefix(100)))
    XCTAssertEqual(cut["valueTruncated"] as? Bool, true)
    XCTAssertEqual(cut["valueLeft"] as? Int, 200)
    // Whole characters only, and what is left is counted in UTF-8 bytes like the limit.
    let oranges = String(repeating: "🍊", count: 10)
    let part = AXTree.elementText(label: oranges, value: oranges, maxBytes: 10)
    XCTAssertEqual(part["label"] as? String, "🍊🍊")
    XCTAssertEqual(part["labelLeft"] as? Int, 32)
    XCTAssertEqual(part["value"] as? String, "🍊🍊")
    XCTAssertEqual(part["valueLeft"] as? Int, 32)
    // A password field passes no value, so none comes back.
    let secure = AXTree.elementText(label: "Passphrase", value: nil, maxBytes: 8192)
    XCTAssertEqual(secure["label"] as? String, "Passphrase")
    XCTAssertNil(secure["value"])
    XCTAssertNil(secure["valueTruncated"])
  }

  func testElementTextSaysHowMuchOfTheSelectionTheLimitLeftOut() {
    // The whole note is selected: what the limit cuts off it is said, as for the value.
    let cut = AXTree.elementText(label: caption, value: note, selectedText: note, maxBytes: 100)
    XCTAssertEqual(cut["selectedText"] as? String, String(note.prefix(100)))
    XCTAssertEqual(cut["selectedTextLeft"] as? Int, 200)
    XCTAssertEqual(cut["valueLeft"] as? Int, 200)
    // Whole, it says nothing more, and whole characters only.
    let whole = AXTree.elementText(label: caption, value: note, selectedText: "pier 4", maxBytes: 100)
    XCTAssertEqual(whole["selectedText"] as? String, "pier 4")
    XCTAssertNil(whole["selectedTextLeft"])
    let oranges = String(repeating: "🍊", count: 10)
    let part = AXTree.elementText(label: "Crate", value: oranges, selectedText: oranges, maxBytes: 10)
    XCTAssertEqual(part["selectedText"] as? String, "🍊🍊")
    XCTAssertEqual(part["selectedTextLeft"] as? Int, 32)
    // Nothing selected is no key at all.
    for nothing in [nil, ""] as [String?] {
      let none = AXTree.elementText(label: caption, value: note, selectedText: nothing, maxBytes: 100)
      XCTAssertNil(none["selectedText"])
      XCTAssertNil(none["selectedTextLeft"])
    }
  }

  func testElementTextGivesNothingOfAPasswordFieldWhateverItIsHanded() {
    let secure = AXTree.elementText(label: "Passphrase", value: "tern-4-pier", selectedText: "tern", secure: true, maxBytes: 8192)
    XCTAssertEqual(secure["label"] as? String, "Passphrase")
    XCTAssertEqual(secure["secure"] as? Bool, true)
    XCTAssertEqual(secure.keys.sorted(), ["label", "secure"], "no value, no selection, and nothing that says how long either is")
    XCTAssertFalse("\(secure)".contains("tern"))
    // A field that is not one says nothing about it.
    XCTAssertNil(AXTree.elementText(label: "Berth", value: "14", maxBytes: 8192)["secure"])
  }

  // MARK: full

  func testFullListsEveryLabelAndValueWhole() {
    let res = read(app(), AXTree.Options(full: true))
    XCTAssertEqual(lines(res), [
      "note AXTextArea \"\" value=\"\(flatNote)\"",
      "caption AXStaticText \"\(caption)\"",
      "path AXTextField \"Path\" value=\"\(path)\"",
      "save AXButton \"Save\" press",
    ])
    XCTAssertEqual(res.clipped, 0)
    XCTAssertFalse(res.truncated)
    XCTAssertFalse(res.text.contains("cut short"))
  }

  func testFullWorksWithAQueryARoleAndARef() {
    let byQuery = read(app(), AXTree.Options(query: "six sharp", full: true))
    XCTAssertEqual(byQuery.text, "note AXTextArea \"\" value=\"\(flatNote)\"\n")
    XCTAssertNil(byQuery.soleRef, "the line is whole: nothing more to read")
    let byRole = read(app(), AXTree.Options(role: "staticText", full: true))
    XCTAssertEqual(byRole.text, "caption AXStaticText \"\(caption)\"\n")
    let under = read(app(), AXTree.Options(includeRoot: true, full: true))
    XCTAssertEqual(lines(under), [
      "w AXWindow \"Timetable\"",
      "  note AXTextArea \"\" value=\"\(flatNote)\"",
      "  caption AXStaticText \"\(caption)\"",
      "  path AXTextField \"Path\" value=\"\(path)\"",
      "  save AXButton \"Save\" press",
    ])
    for res in [byQuery, byRole, under] {
      XCTAssertEqual(res.clipped, 0)
      XCTAssertFalse(res.truncated)
    }
  }

  func testFullWorksInAMenuBarAndASkeleton() {
    // A closed menu reports no frames; its items are listed anyway.
    let item = words(100, "export")
    let menus = FakeAX(nodes: [
      "bar": (NodeInfo(role: "AXMenuBar"), ["file"]),
      "file": (NodeInfo(role: "AXMenuBarItem", label: "File", actions: ["AXPress"]), ["menu"]),
      "menu": (NodeInfo(role: "AXMenu"), ["item"]),
      "item": (NodeInfo(role: "AXMenuItem", label: item, actions: ["AXPress"]), []),
    ])
    let short = read(menus, root: "bar", AXTree.Options(allowZeroFrame: true))
    XCTAssertTrue(short.text.contains("item AXMenuItem \"\(String(item.prefix(80)))…\" press"), short.text)
    XCTAssertEqual(short.clipped, 1)
    let whole = read(menus, root: "bar", AXTree.Options(allowZeroFrame: true, full: true))
    XCTAssertTrue(whole.text.contains("item AXMenuItem \"\(item)\" press"), whole.text)
    XCTAssertEqual(whole.clipped, 0)

    // A skeleton lists containers: a group's long name is cut and counted there too, and whole with full.
    var src = app()
    let name = words(100, "fare")
    src.nodes["w"]!.1 = ["fares", "save"]
    src.nodes["fares"] = (NodeInfo(role: "AXGroup", label: name, frame: at(4)), ["path"])
    let outline = read(src, AXTree.Options(skeleton: true))
    XCTAssertEqual(lines(outline), [
      "w AXWindow \"Timetable\" (3 elements, 2 actionable)",
      "  fares AXGroup \"\(String(name.prefix(80)))…\" (1 elements, 1 actionable)",
      "… 1 text \(hint)",
    ])
    XCTAssertEqual(outline.clipped, 1)
    let wholeOutline = read(src, AXTree.Options(skeleton: true, full: true))
    XCTAssertEqual(lines(wholeOutline), [
      "w AXWindow \"Timetable\" (3 elements, 2 actionable)",
      "  fares AXGroup \"\(name)\" (1 elements, 1 actionable)",
    ])
    XCTAssertEqual(wholeOutline.clipped, 0)
    XCTAssertFalse(wholeOutline.truncated)
  }

  func testFullNeverGivesUpAnElementForAText() {
    // 200 bytes hold the first two lines of a plain read and leave 2. The caption is one character over the width,
    // so whole it is no longer than cut. The note has nothing to grow into and keeps the listing width.
    let shownNote: String = String(flatNote.prefix(60))
    let res = read(app(), max: 200, AXTree.Options(full: true))
    XCTAssertEqual(lines(res), [
      "note AXTextArea \"\" value=\"\(shownNote)…\"",
      "caption AXStaticText \"\(caption)\"",
      "… 1 text \(hint)",
      "… 2 more elements not listed; try skeleton",
      "… truncated at 200 bytes; use query, role, ref, or raise maxBytes",
    ])
    XCTAssertEqual(res.clipped, 1)
    XCTAssertEqual(res.clipped, cuts(res.text))
    assertSameListing(res, read(app(), max: 200), "200 bytes")
    XCTAssertTrue(res.truncated)
    XCTAssertEqual(res.omitted, 2)
  }

  func testFullCutsATextTooLongForWhatIsLeftAndSaysItsSize() {
    // 512 bytes hold all four lines of a plain read and leave 191. The caption and the path are whole in them. The
    // note's 300 bytes are not: it gets what is left, 240 of them, and its size follows it.
    let res = read(app(), max: 512, AXTree.Options(full: true))
    let shownNote: String = String(flatNote.prefix(240))
    XCTAssertEqual(lines(res), [
      "note AXTextArea \"\" value=\"\(shownNote)…\" valueBytes=300",
      "caption AXStaticText \"\(caption)\"",
      "path AXTextField \"Path\" value=\"\(path)\"",
      "save AXButton \"Save\" press",
      "… 1 text \(hint)",
    ])
    XCTAssertEqual(listed(res), 512, "nothing left over is wasted")
    XCTAssertFalse(res.truncated, "every element is listed: a text still cut is counted, and no more")
    XCTAssertEqual(res.clipped, 1)
    XCTAssertEqual(note.utf8.count, 300)
    // A plain read never carries a size.
    XCTAssertFalse(read(app(), max: 512).text.contains("Bytes="))
  }

  /// A document window: a toolbar, a text area that holds the document, a status line and two buttons.
  func document(lines count: Int) -> (src: FakeAX, text: String) {
    let text = (1...count).map { "Line \($0) of the sailing log: the ferry left pier 4 on time." }.joined(separator: "\n")
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Sailing log", frame: win), ["toolbar", "doc", "status", "save", "close"]),
      "toolbar": (NodeInfo(role: "AXToolbar", frame: CGRect(x: 0, y: 0, width: 800, height: 40)), ["bold", "italic"]),
      "bold": (NodeInfo(role: "AXButton", label: "Bold", actions: ["AXPress"], frame: at(0)), []),
      "italic": (NodeInfo(role: "AXButton", label: "Italic", actions: ["AXPress"], frame: at(0)), []),
      "doc": (NodeInfo(role: "AXTextArea", value: text, actions: ["AXShowMenu"], frame: CGRect(x: 0, y: 40, width: 800, height: 400)), []),
      "status": (NodeInfo(role: "AXStaticText", label: "\(count) lines", frame: at(18)), []),
      "save": (NodeInfo(role: "AXButton", label: "Save", actions: ["AXPress"], frame: at(19)), []),
      "close": (NodeInfo(role: "AXButton", label: "Close", actions: ["AXPress"], frame: at(20)), []),
    ])
    return (src, text)
  }

  func testFullKeepsTheControlsOfADocumentWindow() {
    // 4,000 lines, about 240,000 bytes, in a read of 8,192: the document cannot crowd out the buttons after it.
    let (src, text) = document(lines: 4000)
    let plain = read(src), res = read(src, AXTree.Options(full: true))
    XCTAssertEqual(refs(plain), ["doc", "status", "save", "close", "bold", "italic"])
    assertSameListing(res, plain, "the document window")
    XCTAssertFalse(res.truncated)
    XCTAssertEqual(res.clipped, 1)
    // The document takes what the other lines left, to the byte, and says how long it is.
    let line = lines(res)[0]
    XCTAssertTrue(line.hasPrefix("doc AXTextArea \"\" value=\"Line 1 of the sailing log: the ferry left pier 4 on time. Line 2 of"), line)
    XCTAssertTrue(line.hasSuffix("…\" valueBytes=\(text.utf8.count) menu"), String(line.suffix(60)))
    XCTAssertEqual(listed(res), 8192)
    XCTAssertEqual(lines(res).last, "… 1 text \(hint)")
    // A read with room for the document shows it whole, and so does a read of the element by its ref.
    let (small, smallText) = document(lines: 400)
    let flat = smallText.replacingOccurrences(of: "\n", with: " ")
    let cut = read(small, AXTree.Options(full: true))
    XCTAssertTrue(lines(cut)[0].hasSuffix("…\" valueBytes=\(smallText.utf8.count) menu"))
    let roomy = read(small, max: 32768, AXTree.Options(full: true))
    XCTAssertEqual(lines(roomy)[0], "doc AXTextArea \"\" value=\"\(flat)\" menu")
    XCTAssertEqual(roomy.clipped, 0)
    let byRef = read(small, root: "doc", max: 32768, AXTree.Options(includeRoot: true))
    XCTAssertEqual(byRef.text, "doc AXTextArea \"\" value=\"\(flat)\" menu\n")
    XCTAssertEqual(byRef.clipped, 0)
  }

  func testFullSharesWhatIsLeftSoThatMostTextsAreWhole() {
    // Three texts a plain read cuts, of 150, 5,000 and 9,000 characters, in 2,048 bytes. The short one is whole.
    // The two long ones share what is then left alike, whatever their length, and each says its size.
    let short = words(150, "fare"), long = words(5000, "log"), longer = words(9000, "berth")
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), ["b", "a", "c", "save"]),
      "a": (NodeInfo(role: "AXStaticText", label: short, frame: at(1)), []),
      "b": (NodeInfo(role: "AXTextArea", value: long, frame: at(0)), []),
      "c": (NodeInfo(role: "AXTextArea", value: longer, frame: at(2)), []),
      "save": (NodeInfo(role: "AXButton", label: "Save", actions: ["AXPress"], frame: at(3)), []),
    ])
    let res = read(src, max: 2048, AXTree.Options(full: true))
    let all = lines(res)
    guard all.count == 5 else { return XCTFail("five lines, not \(all.count): \(res.text.prefix(300))") }
    XCTAssertTrue(all[0].hasPrefix("b AXTextArea \"\" value=\"log1 log2 ") && all[0].hasSuffix("…\" valueBytes=5000"), all[0])
    XCTAssertEqual(all[1], "a AXStaticText \"\(short)\"")
    XCTAssertTrue(all[2].hasPrefix("c AXTextArea \"\" value=\"berth1 berth2 ") && all[2].hasSuffix("…\" valueBytes=9000"), all[2])
    XCTAssertEqual(all[3], "save AXButton \"Save\" press")
    XCTAssertEqual(all[4], "… 2 texts \(hint)")
    XCTAssertLessThanOrEqual(abs(all[0].utf8.count - all[2].utf8.count), 1, "the same share, to the byte a division leaves")
    XCTAssertEqual(listed(res), 2048)
    XCTAssertEqual(res.clipped, 2)
    XCTAssertFalse(res.truncated)
    assertSameListing(res, read(src, max: 2048), "2,048 bytes")
  }

  func testASizeIsTheTextsOwnInBytesAndFollowsTheValue() {
    // Characters of several bytes and line breaks of two: the size is that of the text as the app has it, which is
    // what a read of the element by ref has to hold. No character is cut in half.
    let board = String(repeating: "渡船 🍊\r\n", count: 300)
    XCTAssertEqual(board.utf8.count, 3900)
    let name = words(400, "departures")
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), ["board"]),
      "board": (NodeInfo(role: "AXTextField", label: name, value: board, frame: at(0)), []),
    ])
    for limit in [300, 301, 302, 303, 400, 700] {
      let res = read(src, max: limit, AXTree.Options(full: true))
      let line = lines(res)[0]
      XCTAssertTrue(line.hasPrefix("board AXTextField \"departures1 "), line)
      // Each in a part of its own after the value, in the order of the texts.
      XCTAssertTrue(line.hasSuffix("…\" labelBytes=400 valueBytes=3900"), line)
      XCTAssertTrue(line.contains("…\" value=\"渡船 🍊 渡船 "), line)
      XCTAssertFalse(res.text.contains("\u{FFFD}"), "\(limit)")
      XCTAssertLessThanOrEqual(listed(res), limit)
      XCTAssertGreaterThan(listed(res), limit - 8, "all but a character's bytes are used: \(limit)")
      XCTAssertEqual(res.clipped, 2)
      XCTAssertFalse(res.truncated)
    }
  }

  func testFullOnARefReadGivesTheLabelMoreAndKeepsTheValueWhole() {
    // The element a ref read asked for: a name of 900 characters and a short value. The line has the read's bytes
    // and no more, so what the name gains and the size after the value come out of what the listing left, never
    // out of the value.
    var src = app()
    src.nodes["path"]!.0.label = words(900, "quay")
    src.nodes["path"]!.0.value = "pier/4"
    var sized = 0
    for limit in stride(from: 118, through: 1100, by: 11) {
      let plain = read(src, root: "path", max: limit, AXTree.Options(includeRoot: true))
      let full = read(src, root: "path", max: limit, AXTree.Options(includeRoot: true, full: true))
      XCTAssertEqual(plain.clipped, limit < 935 ? 1 : 0, "\(limit)")
      XCTAssertTrue(full.text.contains("\" value=\"pier/4\""), "\(limit): \(full.text.suffix(80))")
      XCTAssertLessThanOrEqual(full.clipped, plain.clipped, "\(limit)")
      XCTAssertLessThanOrEqual(full.text.utf8.count, limit)
      XCTAssertFalse(full.truncated, "\(limit)")
      if full.clipped == 1, limit > 140 {
        sized += 1
        XCTAssertTrue(full.text.hasSuffix("…\" value=\"pier/4\" labelBytes=900\n"), "\(limit): \(full.text.suffix(80))")
        XCTAssertEqual(full.text.utf8.count, limit, "the name takes all that is left")
      }
    }
    XCTAssertGreaterThan(sized, 60)
  }

  func testFullOnARefReadKeepsAValueWithLineBreaksWhole() {
    // A pasted note with a CR LF after every eighth word takes fewer bytes on its line than it holds. The bytes a
    // listing leaves are counted as the line shows them, so the name gets them and the value stays whole.
    let name = words(3000, "caption")
    var note = "", n = 0
    for word in words(6000, "entry").split(separator: " ") { n += 1; note += word + (n % 8 == 0 ? "\r\n" : " ") }
    XCTAssertGreaterThan(note.utf8.count, AXTree.flattened(note).utf8.count + 50)
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Log", frame: win), ["e2"]),
      "e2": (NodeInfo(role: "AXTextArea", label: name, value: note, actions: ["AXShowMenu"], frame: at(1)), []),
    ])
    let value = " value=\"\(AXTree.flattened(note))\""
    for limit in [8192, 8300, 9000, 9100, 9200, 9300, 65536] {
      let plain = read(src, root: "e2", max: limit, AXTree.Options(includeRoot: true))
      let full = read(src, root: "e2", max: limit, AXTree.Options(includeRoot: true, full: true))
      XCTAssertTrue(plain.text.contains(value), "\(limit)")
      XCTAssertTrue(full.text.contains(value), "\(limit): full shows the value a plain read shows")
      XCTAssertFalse(full.truncated, "\(limit)")
      XCTAssertLessThanOrEqual(full.clipped, plain.clipped, "\(limit)")
      XCTAssertLessThanOrEqual(full.text.utf8.count, limit, "\(limit)")
      XCTAssertGreaterThanOrEqual(full.text.utf8.count, plain.text.utf8.count, "\(limit)")
      // The name takes what is left: whole where it fits, else all of it but the size that follows.
      if full.clipped == 1 { XCTAssertEqual(full.text.utf8.count, limit, "\(limit)") }
      else { XCTAssertTrue(full.text.contains(name), "\(limit)") }
    }
    XCTAssertEqual(read(src, root: "e2", AXTree.Options(includeRoot: true, full: true)).clipped, 1)
    XCTAssertEqual(read(src, root: "e2", max: 65536, AXTree.Options(includeRoot: true, full: true)).clipped, 0)
  }

  func testARefReadSaysTruncatedExactlyWhenItCutsTheValueItWasAskedFor() {
    // The same kind of note, at every size around the one it just fits in. Its name is a little over the listing
    // width, and the line is printed again with the name whole from the bytes left over, which a value cut where
    // its room ended leaves too (its line breaks take fewer bytes as shown). Printed again, the value is whole if
    // it was and cut if it was: the read never shows a cut value without saying `truncated`, and never says it of
    // a whole one.
    let name = words(100, "caption")
    var note = "", n = 0
    for word in words(1200, "entry").split(separator: " ") { n += 1; note += word + (n % 4 == 0 ? "\r\n" : " ") }
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Log", frame: win), ["e2"]),
      "e2": (NodeInfo(role: "AXTextArea", label: name, value: note, actions: ["AXShowMenu"], frame: at(1)), []),
    ])
    let value = " value=\"\(AXTree.flattened(note))\""
    let all = read(src, root: "e2", max: 65536, AXTree.Options(includeRoot: true)).text.utf8.count
    var whole = 0, cut = 0
    for limit in (all - 150)...(all + 80) {
      for full in [false, true] {
        let res = read(src, root: "e2", max: limit, AXTree.Options(includeRoot: true, full: full))
        let shown = res.text.contains(value)
        XCTAssertEqual(res.truncated, !shown, "\(limit) bytes, full \(full): \(res.text.suffix(60))")
        XCTAssertLessThanOrEqual(res.text.utf8.count, limit, "\(limit)")
        if shown { whole += 1 } else { cut += 1 }
      }
    }
    XCTAssertGreaterThan(whole, 100)
    XCTAssertGreaterThan(cut, 100)
  }

  func testFullWithAnExcerptShowsThePartOnlyWhereTheTextIsStillCut() {
    // The words are on line 200 of 250. In 2,048 bytes the log is cut before them: its size, then the part. In
    // 32,768 it is whole and the words are in it.
    let opts = AXTree.Options(query: "deck notes", windowFrame: win, full: true, excerpt: true)
    let cut = lines(read(log(), max: 2048, opts))
    XCTAssertEqual(log().nodes["e2"]!.0.value!.utf8.count, 14875)
    XCTAssertTrue(cut[0].hasSuffix("…\" valueBytes=14875 match=\"…see the deck notes for berth six. Line 201 of th…\" menu @0,40 800×400"), String(cut[0].suffix(140)))
    XCTAssertEqual(cut[1], "e5 AXTextField \"Deck notes:\" @20,460 400×22")
    let whole = read(log(), max: 32768, opts)
    XCTAssertFalse(whole.text.contains("match="))
    XCTAssertFalse(whole.text.contains("Bytes="))
    XCTAssertTrue(whole.text.contains("Line 200: see the deck notes for berth six. Line 201"))
    XCTAssertEqual(whole.clipped, 0)
  }

  func testFullListsEveryElementAPlainReadListsAtAnySize() {
    // Whatever the limit, with or without a ref, a skeleton or a search: the same elements, and never more cut.
    var src = app()
    src.nodes["caption"]!.0.label = words(300, "berth")
    src.nodes["fares"] = (NodeInfo(role: "AXGroup", label: words(100, "fare"), frame: at(4)), ["path"])
    src.nodes["w"]!.1 = ["note", "caption", "fares", "save"]
    let kinds: [(String, AXTree.Options)] = [
      ("plain", AXTree.Options()), ("ref", AXTree.Options(includeRoot: true)), ("skeleton", AXTree.Options(skeleton: true)),
      ("query", AXTree.Options(query: "pier")), ("ref and skeleton", AXTree.Options(includeRoot: true, skeleton: true)),
    ]
    for (name, base) in kinds {
      var whole = base
      whole.full = true
      var grew = 0
      for limit in stride(from: 30, through: 1200, by: 7) {
        let plain = read(src, max: limit, base), full = read(src, max: limit, whole)
        assertSameListing(full, plain, "\(name) at \(limit)")
        XCTAssertLessThanOrEqual(full.clipped, plain.clipped, "\(name) at \(limit)")
        XCTAssertEqual(full.clipped, cuts(full.text), "\(name) at \(limit): \(full.text)")
        XCTAssertFalse(full.text.contains("\u{FFFD}"), "\(name) at \(limit)")
        if base.includeRoot { XCTAssertLessThanOrEqual(full.text.utf8.count, limit, "\(name)") }
        else if !base.skeleton { XCTAssertLessThanOrEqual(listed(full), max(limit, listed(plain)), "\(name) at \(limit)") }
        if full.clipped < plain.clipped { grew += 1 }
      }
      XCTAssertGreaterThan(grew, 20, "\(name): with bytes left over, full shows more")
    }
  }

  func testAScopedReadNeverPassesItsLimitAndIsTruncatedOnlyWhenItsLinesDoNotFit() {
    var src = app()
    src.nodes["caption"]!.0.label = String(repeating: "🍊", count: 81)
    // Every line of a plain read, without the closing line it adds when there is room for it.
    let plain = lines(read(src, AXTree.Options(includeRoot: true))).filter { !$0.hasPrefix("…") }
    let whole = plain.reduce(0) { $0 + $1.utf8.count + 1 }
    for full in [false, true] {
      let opts = AXTree.Options(includeRoot: true, full: full)
      for limit in stride(from: 24, through: whole + 400, by: 7) {
        let res = read(src, max: limit, opts)
        XCTAssertLessThanOrEqual(res.text.utf8.count, limit, "full \(full)")
        XCTAssertFalse(res.text.contains("\u{FFFD}"), "no character is cut in half")
        XCTAssertEqual(res.clipped, cuts(res.text), "limit \(limit) full \(full): \(res.text)")
        XCTAssertEqual(res.truncated, limit < whole, "limit \(limit) full \(full)")
      }
    }
  }

  func testNoReadOfTheTreeShowsWhatAPasswordFieldHolds() {
    // A password field's value is dropped when its info is built and nothing inside the field is read, so there is
    // nothing for `full` or a read of the field itself to show. This is the accessibility tree of a native window:
    // a page attached over DevTools is read from the page by other code, which this test says nothing about.
    var src = app()
    src.nodes["pass"] = (NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", value: "tern-kestrel-42",
                                  frame: at(5)), ["dots"])
    src.nodes["dots"] = (NodeInfo(role: "AXStaticText", label: "tern-kestrel-42", frame: at(5)), [])
    src.nodes["w"]!.1 = ["pass", "save"]
    XCTAssertNil(src.nodes["pass"]!.0.value)
    let reads = [
      read(src, AXTree.Options(full: true)),
      read(src, AXTree.Options(query: "passphrase", full: true)),
      read(src, root: "pass", AXTree.Options(includeRoot: true)),
      read(src, root: "pass", AXTree.Options(includeRoot: true, full: true)),
    ]
    for res in reads {
      XCTAssertTrue(res.text.contains("pass AXTextField \"Passphrase\"\n"), res.text)
      XCTAssertFalse(res.text.contains("kestrel"), res.text)
      XCTAssertEqual(res.clipped, 0)
    }
  }

  // MARK: dialogs

  /// A window with a sheet over it: a message, a detail line and a button, and a caption behind the sheet.
  func dialog(message: String, detail: String = "It cannot be undone.") -> FakeAX {
    FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), ["sheet", "caption"]),
      "sheet": (NodeInfo(role: "AXSheet", label: "Confirm", frame: CGRect(x: 100, y: 40, width: 500, height: 300)),
                ["message", "detail", "ok"]),
      "message": (NodeInfo(role: "AXStaticText", label: message, frame: at(2)), []),
      "detail": (NodeInfo(role: "AXStaticText", label: detail, frame: at(3)), []),
      "ok": (NodeInfo(role: "AXButton", label: words(100, "confirm"), actions: ["AXPress"], frame: at(4)), []),
      "caption": (NodeInfo(role: "AXStaticText", label: caption, frame: at(8)), []),
    ])
  }

  func testAMessageInASheetIsNotCut() {
    let message = words(200, "sailing")
    let res = read(dialog(message: message))
    let button: String = String(words(100, "confirm").prefix(80))
    let behind: String = String(caption.prefix(80))
    XCTAssertEqual(lines(res), [
      "sheet AXSheet \"Confirm\"",
      "  message AXStaticText \"\(message)\"",
      "  detail AXStaticText \"It cannot be undone.\"",
      "  ok AXButton \"\(button)…\" press",
      "caption AXStaticText \"\(behind)…\"",
      "… 2 texts \(hint)",
    ])
    XCTAssertEqual(res.clipped, 2, "a button's name and the text behind the sheet keep the listing width")
    XCTAssertFalse(res.truncated)
  }

  func testADialogIsKnownByRoleOrSubroleTheAppsOrAWebPages() {
    let message = words(200, "sailing")
    // An alert in its own window (a subrole), a dialog element, and a web page's alert dialog (a group).
    let shapes: [(String, String)] = [("AXWindow", "AXDialog"), ("AXWindow", "AXSystemDialog"), ("AXDialog", ""), ("AXAlert", ""),
                                      ("AXGroup", "AXApplicationAlertDialog"), ("AXGroup", "AXApplicationDialog"),
                                      ("AXGroup", "AXApplicationAlert")]
    for (role, subrole) in shapes {
      var src = dialog(message: message)
      src.nodes["sheet"]!.0 = NodeInfo(role: role, subrole: subrole, label: "Confirm", frame: CGRect(x: 100, y: 40, width: 500, height: 300))
      let res = read(src)
      XCTAssertTrue(res.text.contains("message AXStaticText \"\(message)\"\n"), "\(role) \(subrole): \(res.text)")
      XCTAssertEqual(res.clipped, 2, "\(role) \(subrole)")
      XCTAssertTrue(AXTree.isDialog(src.nodes["sheet"]!.0), "\(role) \(subrole)")
    }
    // The window itself is the alert: what it says is whole from the root down.
    var alert = dialog(message: message)
    alert.nodes["w"]!.0 = NodeInfo(role: "AXWindow", subrole: "AXDialog", frame: win)
    alert.nodes["w"]!.1 = ["message", "ok"]
    XCTAssertTrue(read(alert).text.contains("message AXStaticText \"\(message)\"\n"))
    // A plain group is no dialog, and neither is a popover: its text keeps the listing width.
    for (role, subrole) in [("AXGroup", ""), ("AXPopover", ""), ("AXGroup", "AXLandmarkMain")] {
      var src = dialog(message: message)
      src.nodes["sheet"]!.0 = NodeInfo(role: role, subrole: subrole, label: "Notes", frame: CGRect(x: 100, y: 40, width: 500, height: 300))
      let res = read(src)
      XCTAssertTrue(res.text.contains("message AXStaticText \"\(String(message.prefix(80)))…\"\n"), "\(role) \(subrole): \(res.text)")
      XCTAssertEqual(res.clipped, 3, "\(role) \(subrole)")
      XCTAssertFalse(AXTree.isDialog(src.nodes["sheet"]!.0), "\(role) \(subrole)")
    }
  }

  func testDialogTextIsWholeOnlyWithinAQuarterOfTheBytes() {
    // 8192 bytes: 2048 for dialog text. Two texts of 900 fit; the third would pass it and keeps the listing width.
    let first = words(900, "first"), second = words(900, "second"), third = words(900, "third")
    var src = dialog(message: first, detail: second)
    src.nodes["sheet"]!.1 = ["message", "detail", "more", "ok"]
    src.nodes["more"] = (NodeInfo(role: "AXStaticText", label: third, frame: at(5)), [])
    let res = read(src)
    XCTAssertTrue(res.text.contains("message AXStaticText \"\(first)\"\n"), res.text)
    XCTAssertTrue(res.text.contains("detail AXStaticText \"\(second)\"\n"), res.text)
    XCTAssertTrue(res.text.contains("more AXStaticText \"\(String(third.prefix(80)))…\"\n"), res.text)
    XCTAssertEqual(res.clipped, 3, "the third text, the button and the caption")
    XCTAssertFalse(res.truncated)
    // A small read has a small quarter: a message over it is listed as any other text, and counted.
    let message = words(200, "sailing")
    let cutMessage = "message AXStaticText \"\(String(message.prefix(80)))…\"\n"
    let small = read(dialog(message: message), max: 600)
    XCTAssertTrue(small.text.contains(cutMessage), small.text)
    XCTAssertEqual(small.clipped, 3)
    XCTAssertFalse(small.truncated)
    // It is whole only in bytes the listing left over, so what comes after it in the sheet is always listed.
    var late = dialog(message: message)
    let fillers = (0..<6).map { "filler\($0)" }
    for (i, name) in fillers.enumerated() {
      late.nodes[name] = (NodeInfo(role: "AXStaticText", label: words(75, "fare"), frame: at(i)), [])
    }
    late.nodes["sheet"]!.1 = fillers + ["message", "detail", "ok"]
    late.nodes["ok"]!.0.label = "Sail"
    late.nodes["w"]!.1 = ["sheet"]
    let roomy = read(late, max: 2048)
    XCTAssertTrue(roomy.text.contains("message AXStaticText \"\(message)\"\n"), roomy.text)
    XCTAssertEqual(roomy.clipped, 0)
    // The listing takes 811 bytes, and the whole message 117 more than the cut one: 928 hold it, 927 do not.
    XCTAssertEqual(listed(read(late, max: 900)), 811)
    let tight = read(late, max: 927)
    XCTAssertTrue(tight.text.contains(cutMessage), tight.text)
    XCTAssertTrue(tight.text.contains("  ok AXButton \"Sail\" press\n"), tight.text)
    XCTAssertFalse(tight.truncated, tight.text)
    XCTAssertEqual(tight.clipped, 1)
    XCTAssertEqual(lines(tight).last, "… 1 text \(hint)")
    let exact = read(late, max: 928)
    XCTAssertTrue(exact.text.contains("message AXStaticText \"\(message)\"\n"), exact.text)
    XCTAssertEqual(listed(exact), 928)
    XCTAssertEqual(exact.clipped, 0)
  }

  func testAMessageIsWholeInASearchToo() {
    let message = words(200, "sailing")
    let res = read(dialog(message: message), AXTree.Options(query: "sailing20"))
    XCTAssertEqual(res.text, "message AXStaticText \"\(message)\"\n")
    XCTAssertEqual(res.clipped, 0)
    XCTAssertNil(res.soleRef)
  }

  // MARK: whole text costs no element

  /// A sheet with a message, and ten captions behind it.
  func crowded(_ subrole: String, message: String) -> FakeAX {
    var src = dialog(message: message)
    src.nodes["sheet"]!.0 = NodeInfo(role: "AXGroup", subrole: subrole, label: "Confirm", frame: CGRect(x: 100, y: 40, width: 500, height: 300))
    let behind = (0..<10).map { "behind\($0)" }
    for (i, name) in behind.enumerated() {
      src.nodes[name] = (NodeInfo(role: "AXStaticText", label: words(81, "quay"), frame: at(9 + i)), [])
    }
    src.nodes["w"]!.1 = ["sheet"] + behind
    return src
  }

  func testAMessageShownWholeNeverCostsAnElement() {
    // The same window twice: its group is a web page's alert dialog, or a plain landmark. A subrole is not on a
    // line, so the released helper lists the two alike, and so must a read of any size: the message is whole only
    // where that leaves every line of the other read in place.
    let message = words(200, "sailing")
    let alert = crowded("AXApplicationAlertDialog", message: message), landmark = crowded("AXLandmarkMain", message: message)
    var whole = 0, cut = 0
    for limit in stride(from: 100, through: 1700, by: 3) {
      let a = read(alert, max: limit), b = read(landmark, max: limit)
      assertSameListing(a, b, "\(limit) bytes")
      XCTAssertLessThanOrEqual(listed(a), limit, "\(limit)")
      if a.text.contains(message) {
        whole += 1
        XCTAssertEqual(a.clipped, b.clipped - 1, "\(limit)")
      } else {
        cut += 1
        XCTAssertEqual(a.text, b.text, "\(limit)")
      }
    }
    XCTAssertGreaterThan(whole, 50, "with bytes left over the message is whole")
    XCTAssertGreaterThan(cut, 300, "and without them it is listed as the released helper lists it")
    // The first size that holds it: the listing and 117 bytes more.
    let all = listed(read(landmark))
    XCTAssertFalse(read(alert, max: all + 116).text.contains(message))
    XCTAssertTrue(read(alert, max: all + 117).text.contains(message))
    XCTAssertEqual(read(alert, max: all + 116).refs, 14)
  }

  func testARefReadListsUnderItWhatTheReleasedHelperLists() {
    // A window with a title of 120 characters, and the same window titled as a line shows that title: 80 characters
    // and an ellipsis. Read by ref, both list the same elements under them at any size. The whole title takes only
    // bytes those lines left over.
    let title = words(120, "quay")
    var long = app(), short = app()
    long.nodes["w"]!.0.label = title
    short.nodes["w"]!.0.label = String(title.prefix(80)) + "…"
    let opts = AXTree.Options(includeRoot: true)
    var whole = 0
    for limit in stride(from: 40, through: 600, by: 3) {
      let a = read(long, max: limit, opts), b = read(short, max: limit, opts)
      assertSameListing(a, b, "\(limit) bytes")
      XCTAssertLessThanOrEqual(a.text.utf8.count, limit)
      if a.text.hasPrefix("w AXWindow \"\(title)\"\n") { whole += 1 }
    }
    XCTAssertGreaterThan(whole, 20)
    // 426 bytes hold the released helper's five lines, and the whole title takes 37 more than the cut one. The
    // title comes before the closing line, which is there once its own 22 bytes fit too.
    let bare = read(long, max: 426, opts)
    XCTAssertEqual(lines(bare).count, 5, "every line, and no room for more")
    XCTAssertEqual(lines(bare)[0], "w AXWindow \"\(String(title.prefix(80)))…\"")
    XCTAssertEqual(bare.clipped, 4)
    XCTAssertFalse(bare.truncated)
    XCTAssertTrue(read(long, max: 425, opts).truncated)
    XCTAssertEqual(lines(read(long, max: 447, opts)).count, 5)
    XCTAssertEqual(lines(read(long, max: 448, opts)).last, "… 4 texts \(hint)")
    XCTAssertEqual(lines(read(long, max: 462, opts))[0], lines(bare)[0])
    let titled = read(long, max: 463, opts)
    XCTAssertEqual(lines(titled).count, 5, "the title whole, and the line about the three other texts has to wait")
    XCTAssertEqual(lines(titled)[0], "w AXWindow \"\(title)\"")
    XCTAssertEqual(titled.clipped, 3)
    XCTAssertEqual(lines(read(long, max: 484, opts)).count, 5)
    XCTAssertEqual(lines(read(long, max: 485, opts)).last, "… 3 texts \(hint)")
  }

  func testTheClosingLineCostsNoElement() {
    // The same lines twice, byte for byte: cut texts, and texts that are just as long without being cut (an orange
    // is one character of four bytes, an ellipsis one of three). Only the first read has a closing line to place,
    // and it lists what the second lists at any size.
    var same = app()
    same.nodes["note"]!.0.value = String(flatNote.prefix(59)) + "🍊"
    same.nodes["caption"]!.0.label = String(caption.prefix(79)) + "🍊"
    same.nodes["path"]!.0.value = String(path.prefix(59)) + "🍊"
    let opts = AXTree.Options(includeRoot: true)
    XCTAssertEqual(read(same, opts).clipped, 0)
    XCTAssertEqual(listed(read(same, opts)), listed(read(app(), opts)))
    for limit in stride(from: 20, through: 420, by: 1) {
      let a = read(app(), max: limit, opts), b = read(same, max: limit, opts)
      assertSameListing(a, b, "\(limit) bytes")
      XCTAssertLessThanOrEqual(a.text.utf8.count, limit)
    }
    // With room after the lines the closing line is there; without it the count still says what was cut.
    let all = listed(read(app(), opts))
    XCTAssertEqual(lines(read(app(), max: all + 22, opts)).last, "… 3 texts \(hint)")
    XCTAssertEqual(lines(read(app(), max: all + 21, opts)).count, 5)
    let bare = read(app(), max: all, opts)
    XCTAssertEqual(lines(bare).count, 5)
    XCTAssertEqual(bare.clipped, 3)
    XCTAssertFalse(bare.truncated)
  }

  // MARK: a query shows what matched, when the read asks

  /// A sailing log of 250 lines in one text area, with the words on line 200, above a field named for them.
  func log() -> FakeAX {
    let text = (1...250).map { $0 == 200 ? "Line 200: see the deck notes for berth six." : "Line \($0) of the sailing log: the ferry left pier 4 on time." }
      .joined(separator: " ")
    return FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Sailing log", frame: win), ["e2", "e5"]),
      "e2": (NodeInfo(role: "AXTextArea", value: text, actions: ["AXShowMenu"], frame: CGRect(x: 0, y: 40, width: 800, height: 400)), []),
      "e5": (NodeInfo(role: "AXTextField", label: "Deck notes:", value: "", frame: CGRect(x: 20, y: 460, width: 400, height: 22)), []),
    ])
  }
  /// The part of `text` a `match` shows for `word`: from eight characters before it, `AXTree.matchWidth` in all.
  func around(_ word: String, in text: String) -> String {
    let chars = Array(text), at = text.distance(from: text.startIndex, to: text.range(of: word)!.lowerBound)
    let start = max(0, min(at - 8, chars.count - AXTree.matchWidth)), end = min(chars.count, start + AXTree.matchWidth)
    return (start > 0 ? "…" : "") + String(chars[start..<end]) + (end < chars.count ? "…" : "")
  }

  /// What a search prints unasked is what the released helper prints: each text from its start, cut at the width.
  /// A caller that takes a name from these lines (a click or a set_field by name) then sees a value's start as it
  /// always did, and never words from deep inside a document.
  func testASearchListsEachTextFromItsStartUnlessAskedForTheMatch() {
    let opts = AXTree.Options(query: "deck notes", windowFrame: win)
    XCTAssertEqual(lines(read(log(), opts)), [
      "e2 AXTextArea \"\" value=\"Line 1 of the sailing log: the ferry left pier 4 on time. Li…\" menu @0,40 800×400",
      "e5 AXTextField \"Deck notes:\" @20,460 400×22",
      "… 1 text \(hint)",
    ])
    let far = AXTree.Options(query: "line 249", windowFrame: win)
    XCTAssertEqual(read(log(), far).text,
                   "e2 AXTextArea \"\" value=\"Line 1 of the sailing log: the ferry left pier 4 on time. Li…\" menu @0,40 800×400\n")
  }

  /// Asked for (`excerpt`), the line keeps the value's start as it was and adds the part around the match after it,
  /// in a part of its own: nothing that reads `value` can take the excerpt for the head of the value.
  func testAnExcerptIsAPartOfItsOwnAfterTheValue() {
    let res = read(log(), AXTree.Options(query: "deck notes", windowFrame: win, excerpt: true))
    XCTAssertEqual(lines(res), [
      "e2 AXTextArea \"\" value=\"Line 1 of the sailing log: the ferry left pier 4 on time. Li…\" match=\"…see the deck notes for berth six. Line 201 of th…\" menu @0,40 800×400",
      "e5 AXTextField \"Deck notes:\" @20,460 400×22",
      "… 1 text \(hint)",
    ])
    XCTAssertEqual(res.clipped, 1, "the value is cut once, however much of it the line shows")
    XCTAssertEqual(AXTree.matchWidth, 48)
  }

  func testAQueryShowsThePartThatMatchedPastTheCut() {
    var src = app()
    // 300 characters with the word at 150: the line shows the start as ever, then the part around the word.
    let before = words(150, "berth"), after = words(143, "quay")
    let label = before + "gangway" + after
    XCTAssertEqual(label.count, 300)
    src.nodes["caption"]!.0.label = label
    src.nodes["w"]!.1 = ["caption", "save"]
    let plain = "caption AXStaticText \"\(String(label.prefix(80)))…\"\n"
    let res = read(src, AXTree.Options(query: "GANGWAY", excerpt: true))
    XCTAssertEqual(res.text, "caption AXStaticText \"\(String(label.prefix(80)))…\" match=\"\(around("gangway", in: label))\"\n")
    XCTAssertTrue(around("gangway", in: label).hasPrefix("…") && around("gangway", in: label).hasSuffix("…"))
    XCTAssertEqual(res.clipped, 1)
    XCTAssertEqual(res.soleRef, "caption")
    // Unasked, or matched by its role alone, the label is cut at the width and that is all.
    XCTAssertEqual(read(src, AXTree.Options(query: "GANGWAY")).text, plain)
    XCTAssertTrue(read(src).text.hasPrefix(plain))
    XCTAssertEqual(read(src, AXTree.Options(role: "staticText", excerpt: true)).text, plain)
    XCTAssertEqual(read(src, AXTree.Options(query: "statictext", excerpt: true)).text, plain)
  }

  func testAMatchBeforeTheCutNeedsNoExcerpt() {
    var src = app()
    let label = "gangway " + words(292, "berth")
    src.nodes["caption"]!.0.label = label
    src.nodes["w"]!.1 = ["caption"]
    let res = read(src, AXTree.Options(query: "gangway", excerpt: true))
    XCTAssertEqual(res.text, "caption AXStaticText \"\(String(label.prefix(80)))…\"\n")
    XCTAssertEqual(res.clipped, 1)
  }

  func testAMatchAtTheEndOrAcrossTheCutIsShown() {
    // The note's last words: the value's start, then its end, with no ellipsis after the end.
    let last = read(app(), AXTree.Options(query: "six sharp", excerpt: true))
    XCTAssertEqual(last.text, "note AXTextArea \"\" value=\"\(String(flatNote.prefix(60)))…\" match=\"\(around("six sharp", in: flatNote))\"\n")
    XCTAssertEqual(around("six sharp", in: flatNote), "…khand for a 'late return' stamp before six sharp")
    XCTAssertEqual(last.clipped, 1)
    XCTAssertEqual(last.soleRef, "note")
    // A match that starts before the cut and ends after it.
    var src = app()
    let label = words(76, "berth") + "gangway" + words(117, "quay")
    src.nodes["caption"]!.0.label = label
    src.nodes["w"]!.1 = ["caption"]
    let across = read(src, AXTree.Options(query: "gangway", excerpt: true))
    XCTAssertEqual(across.text, "caption AXStaticText \"\(String(label.prefix(80)))…\" match=\"\(around("gangway", in: label))\"\n")
  }

  func testAQueryIsFoundAsItIsCompared() {
    // Curly quotes and case fold for the comparison; the excerpt shows the text's own characters.
    var src = app()
    let label = words(150, "berth") + "the “Tern” Gangway" + words(132, "quay")
    src.nodes["caption"]!.0.label = label
    src.nodes["w"]!.1 = ["caption"]
    let res = read(src, AXTree.Options(query: "\"tern\" gangway", excerpt: true))
    XCTAssertEqual(res.refs, 1)
    XCTAssertTrue(res.text.contains(" match=\"…") && res.text.contains("the “Tern” Gangway"), res.text)
    XCTAssertEqual(res.clipped, 1)
    // A value's line break is a space on the line, and a query that spans it in the app's text is still shown.
    src.nodes["path"]!.0.value = words(100, "pier") + "\nlast\ncall " + words(60, "dock")
    src.nodes["w"]!.1 = ["path"]
    let value = read(src, AXTree.Options(query: "last\ncall", excerpt: true))
    XCTAssertEqual(value.refs, 1)
    XCTAssertTrue(value.text.contains(" last call "), value.text)
    // A double quote in the app's text is a single one on the line, in an excerpt as in a value.
    src.nodes["path"]!.0.value = words(100, "pier") + " say \"when\" twice " + words(60, "dock")
    let quoted = read(src, AXTree.Options(query: "\"when\"", excerpt: true))
    XCTAssertTrue(quoted.text.contains("say 'when' twice"), quoted.text)
    XCTAssertEqual(quoted.text.components(separatedBy: "\"").count - 1, 6, "the label, the value and the excerpt, each in its own quotes")
  }

  // MARK: an excerpt costs no element

  /// Forty captions of 300 characters with the word at 150: a search lists each cut at the width.
  func captions(_ n: Int = 40) -> (src: FakeAX, label: String) {
    let label = words(150, "berth") + "gangway" + words(143, "quay")
    var nodes: [String: (NodeInfo, [String])] = ["w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), (1...n).map { "c\($0)" })]
    for i in 1...n { nodes["c\(i)"] = (NodeInfo(role: "AXStaticText", label: label, frame: at(i % 20)), []) }
    return (FakeAX(nodes: nodes), label)
  }

  func testAnExcerptCostsNoElement() {
    // With excerpts a search lists the same elements as without, at every size: the part around a match comes from
    // the bytes the listing left, in listing order, and never takes the place of a line.
    let (src, label) = captions()
    let part = " match=\"\(around("gangway", in: label))\""
    var counts = Set<Int>()
    for limit in stride(from: 300, through: 9000, by: 97) {
      let plain = read(src, max: limit, AXTree.Options(query: "gangway"))
      let asked = read(src, max: limit, AXTree.Options(query: "gangway", excerpt: true))
      assertSameListing(plain, asked, "\(limit) bytes")
      XCTAssertEqual(plain.clipped, asked.clipped, "\(limit)")
      let was = lines(plain).filter { !$0.hasPrefix("…") }, now = lines(asked).filter { !$0.hasPrefix("…") }
      var parts = 0, ended = false
      for (a, b) in zip(was, now) {
        if b == a + part { parts += 1; XCTAssertFalse(ended, "\(limit): the parts go to the first lines listed") }
        else { ended = true; XCTAssertEqual(b, a, "\(limit)") }
      }
      XCTAssertLessThanOrEqual(listed(asked), max(limit, listed(plain)), "\(limit)")
      // As many as the bytes left over hold, and no fewer.
      XCTAssertEqual(parts, min(was.count, max(0, limit - listed(plain)) / part.utf8.count), "\(limit)")
      counts.insert(parts)
    }
    XCTAssertTrue(counts.contains(0) && counts.contains(40), "\(counts.sorted())")
    XCTAssertGreaterThan(counts.count, 20, "and every count between, as the bytes grow")
  }

  func testAnExcerptNeverTakesTheBytesOfAMessage() {
    // A sheet whose message a search shows whole, over ten captions that match too. The bytes left over go to the
    // message first, as in a search without excerpts, and then to the parts.
    let message = words(190, "sailing") + " gangway"
    var src = dialog(message: message)
    let label = words(150, "berth") + "gangway" + words(143, "quay")
    let behind = (0..<10).map { "behind\($0)" }
    for (i, name) in behind.enumerated() { src.nodes[name] = (NodeInfo(role: "AXStaticText", label: label, frame: at(9 + i)), []) }
    src.nodes["w"]!.1 = ["sheet"] + behind
    let whole = "message AXStaticText \"\(message)\""
    let all = listed(read(src, max: 65536, AXTree.Options(query: "gangway")))
    for spare in [0, 30, 62, 200, 400, 2000] {
      let plain = read(src, max: all + spare, AXTree.Options(query: "gangway"))
      let asked = read(src, max: all + spare, AXTree.Options(query: "gangway", excerpt: true))
      XCTAssertTrue(lines(plain).contains(whole), "\(spare)")
      XCTAssertTrue(lines(asked).contains(whole), "\(spare): \(asked.text.prefix(300))")
      assertSameListing(plain, asked, "\(spare)")
      XCTAssertEqual(asked.text.components(separatedBy: " match=").count - 1, min(10, spare / 63), "\(spare)")
    }
  }

  // MARK: the only match

  func testTheOnlyMatchOfASearchIsNamedWhenItsLineIsCut() {
    // Two cut matches: the note says so and names neither.
    let two = read(app(), AXTree.Options(query: "pier"))
    XCTAssertEqual(two.refs, 2, two.text)
    XCTAssertNil(two.soleRef)
    XCTAssertEqual(two.clipped, 2)
    XCTAssertEqual(lines(two).last, "… 2 texts \(hint)")
    // One match, cut: it is named, and no note sends the caller back for it.
    let byRole = read(app(), AXTree.Options(role: "textArea"))
    XCTAssertEqual(byRole.soleRef, "note")
    XCTAssertEqual(byRole.clipped, 1)
    XCTAssertFalse(byRole.text.contains("cut short"))
    // One match that is whole needs nothing more.
    let whole = read(app(), AXTree.Options(query: "save"))
    XCTAssertEqual(whole.refs, 1)
    XCTAssertNil(whole.soleRef)
    XCTAssertEqual(whole.clipped, 0)
  }

  func testTheOnlyMatchBringsASmallPartOfItsTextAndSaysHowMuchIsLeft() {
    // A search asked for a line. Its only match brings its text along up to 512 bytes of each, whatever the read's
    // limit, with the rest counted: a document does not come with it.
    XCTAssertEqual(AXTree.soleElementBytes, 512)
    XCTAssertEqual(AXTree.elementBytes(maxBytes: 8192, sole: true), 512)
    XCTAssertEqual(AXTree.elementBytes(maxBytes: 65536, sole: true), 512)
    // The element a ref names has the read's limit, as it had: that read asked for the element.
    XCTAssertEqual(AXTree.elementBytes(maxBytes: 8192, sole: false), 8192)
    XCTAssertEqual(AXTree.elementBytes(maxBytes: 120, sole: false), 120)
    let document = (1...250).map { "Line \($0) of the sailing log." }.joined(separator: "\n")
    let only = AXTree.elementText(label: caption, value: document, maxBytes: AXTree.elementBytes(maxBytes: 8192, sole: true))
    XCTAssertEqual(only["label"] as? String, caption, "a message or a path is whole")
    XCTAssertNil(only["labelLeft"])
    XCTAssertEqual((only["value"] as? String)?.utf8.count, 512)
    XCTAssertEqual(only["valueLeft"] as? Int, document.utf8.count - 512)
    XCTAssertEqual(only["valueTruncated"] as? Bool, true)
  }

  func testAnExactNameShowsItsNameWholeAndNamesAMatchWithACutValue() {
    let byName = read(app(), AXTree.Options(exactName: caption))
    XCTAssertEqual(byName.text, "caption AXStaticText \"\(caption)\"\n")
    XCTAssertEqual(byName.uniqueRef, "caption")
    XCTAssertEqual(byName.clipped, 0)
    XCTAssertNil(byName.soleRef)
    let field = read(app(), AXTree.Options(exactName: "Path"))
    XCTAssertEqual(field.text, "path AXTextField \"Path\" value=\"\(String(path.prefix(60)))…\"\n")
    XCTAssertEqual(field.uniqueRef, "path")
    XCTAssertEqual(field.soleRef, "path")
    XCTAssertEqual(field.clipped, 1)
  }

  // MARK: open surfaces

  func testOpenSurfaceLinesCountTheirCutsAndTakeFull() {
    let name = words(100, "confirm")
    var src = dialog(message: "Sail now?")
    src.nodes["sheet"]!.0.label = name
    src.nodes["sheet"]!.1 = ["message"]
    src.nodes["w"]!.1 = ["sheet"]
    let short: String = String(name.prefix(80))
    let res = read(src, surfaces: ["sheet"])
    XCTAssertEqual(lines(res), [
      "open surfaces:",
      "sheet AXSheet \"\(short)…\"",
      "sheet AXSheet \"\(short)…\"",
      "  message AXStaticText \"Sail now?\"",
      "… 2 texts \(hint)",
    ])
    XCTAssertEqual(res.clipped, 2)
    // A search with one match: the cut is the surface line's, not the match's, so the note stays and nothing is named.
    let found = read(src, AXTree.Options(query: "sail now"), surfaces: ["sheet"])
    XCTAssertEqual(lines(found), ["open surfaces:", "sheet AXSheet \"\(short)…\"", "message AXStaticText \"Sail now?\"", "… 1 text \(hint)"])
    XCTAssertNil(found.soleRef)
    XCTAssertEqual(found.clipped, 1)
    let whole = read(src, AXTree.Options(full: true), surfaces: ["sheet"])
    XCTAssertEqual(lines(whole), [
      "open surfaces:",
      "sheet AXSheet \"\(name)\"",
      "sheet AXSheet \"\(name)\"",
      "  message AXStaticText \"Sail now?\"",
    ])
    XCTAssertEqual(whole.clipped, 0)
    XCTAssertFalse(whole.truncated)
  }
}
