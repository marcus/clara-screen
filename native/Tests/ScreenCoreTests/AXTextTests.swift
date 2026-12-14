// Text an agent must not misread. A listing counts what it cut and says how to read it; a read of one element
// shows its label and value whole; `full` lists every text whole within the byte limit; a dialog's message is not
// cut; and a query shows the part that matched.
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
  let hint = "cut short; read one whole by ref, or all with full"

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

  func testFullStillHoldsTheByteLimit() {
    // 200 bytes: the note's line is cut where they end, and says so; the rest is left out and counted.
    let res = read(app(), max: 200, AXTree.Options(full: true))
    let all = lines(res)
    XCTAssertEqual(all.count, 3, res.text)
    XCTAssertEqual(all[0].utf8.count + 1, 200)
    XCTAssertTrue(all[0].hasPrefix("note AXTextArea \"\" value=\"The harbor ferry 'Tern' leaves pier 4"), all[0])
    XCTAssertTrue(all[0].hasSuffix("…\""), all[0])
    XCTAssertEqual(all[1], "… 3 more elements not listed; try skeleton")
    XCTAssertEqual(all[2], "… truncated at 200 bytes; use query, role, ref, or raise maxBytes")
    XCTAssertTrue(res.truncated)
    XCTAssertEqual(res.clipped, 1)
    XCTAssertEqual(res.refs, 1)
    XCTAssertEqual(res.omitted, 3)
    XCTAssertFalse(res.text.contains("cut short"), "the byte limit cut it, and the truncation notice says what to do")
  }

  func testFullLeavesOutALineThatCannotShowWhatAListingWould() {
    // After the note and the caption 80 bytes are left: too few for the path's line even as a listing shows it,
    // so that line is left out with the rest instead of listed with a stub of its value.
    let res = read(app(), max: 512, AXTree.Options(full: true))
    XCTAssertEqual(lines(res), [
      "note AXTextArea \"\" value=\"\(flatNote)\"",
      "caption AXStaticText \"\(caption)\"",
      "… 2 more elements not listed; try skeleton",
      "… truncated at 512 bytes; use query, role, ref, or raise maxBytes",
    ])
    XCTAssertTrue(res.truncated)
    XCTAssertEqual(res.clipped, 0)
    XCTAssertEqual(res.omitted, 2)
  }

  func testAScopedFullReadNeverPassesItsLimit() {
    var src = app()
    src.nodes["caption"]!.0.label = String(repeating: "🍊", count: 81)
    for full in [false, true] {
      let opts = AXTree.Options(includeRoot: true, full: full)
      // Every line of the read, without the closing note a listing adds when there is room for it.
      let all = lines(read(src, opts)).filter { !$0.hasPrefix("…") }
      let whole = all.reduce(0) { $0 + $1.utf8.count + 1 }
      for limit in stride(from: 24, through: whole + 80, by: 7) {
        let res = read(src, max: limit, opts)
        XCTAssertLessThanOrEqual(res.text.utf8.count, limit, "full \(full)")
        XCTAssertFalse(res.text.contains("\u{FFFD}"), "no character is cut in half")
        XCTAssertEqual(res.clipped, cuts(res.text), "limit \(limit) full \(full): \(res.text)")
        XCTAssertEqual(res.truncated, limit < whole, "limit \(limit) full \(full)")
      }
    }
  }

  func testNoReadShowsWhatAPasswordFieldHolds() {
    // A password field's value is dropped when its info is built and nothing inside the field is read, so there is
    // nothing for `full` or a read of the field itself to show.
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
    // And it takes at most half of the bytes left, so what comes after it in the sheet is still listed.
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
    // 900 bytes: 630 are taken when the message comes, and its 200 are more than half of the 270 left.
    let tight = read(late, max: 900)
    XCTAssertTrue(tight.text.contains(cutMessage), tight.text)
    XCTAssertTrue(tight.text.contains("  ok AXButton \"Sail\" press\n"), tight.text)
    XCTAssertFalse(tight.truncated, tight.text)
    XCTAssertEqual(tight.clipped, 1)
    XCTAssertEqual(lines(tight).last, "… 1 text \(hint)")
  }

  func testAMessageIsWholeInASearchToo() {
    let message = words(200, "sailing")
    let res = read(dialog(message: message), AXTree.Options(query: "sailing20"))
    XCTAssertEqual(res.text, "message AXStaticText \"\(message)\"\n")
    XCTAssertEqual(res.clipped, 0)
    XCTAssertNil(res.soleRef)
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
