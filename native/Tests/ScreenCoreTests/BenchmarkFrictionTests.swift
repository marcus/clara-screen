// Friction a live six-app benchmark surfaced: key names and all-or-nothing sequences, matching a window the app does
// not number, SwiftUI radio names, what a click on system chrome changed, and shots of wide thin strips.
import CoreGraphics
import XCTest
@testable import ScreenCore

final class KeyAliasTests: XCTestCase {
  func code(_ s: String) throws -> UInt16 { try Keys.parseCombo(s).keyCode }

  func testPunctuationHasNames() throws {
    let names: [(String, String)] = [
      ("period", "."), ("dot", "."), ("comma", ","), ("slash", "/"), ("minus", "-"), ("dash", "-"), ("equal", "="), ("equals", "="),
      ("semicolon", ";"), ("quote", "'"), ("apostrophe", "'"), ("bracketleft", "["), ("lbracket", "["), ("bracketright", "]"),
      ("rbracket", "]"), ("backslash", "\\"), ("grave", "`"), ("backtick", "`"),
    ]
    for (name, char) in names {
      let named = try Keys.parseCombo(name), literal = try Keys.parseCombo(char)
      XCTAssertEqual(named, literal, name)
      XCTAssertEqual(named.char, char, "\(name) types its character")
    }
    XCTAssertEqual(try Keys.parseCombo("Period").keyCode, 47, "names are case-blind")
    XCTAssertEqual(try Keys.parseCombo("cmd+comma"), try Keys.parseCombo("cmd+,"))
    XCTAssertEqual(try Keys.parseCombo("ctrl+opt+cmd+period").keyCode, 47)
  }

  func testNamedKeysAndModifiersHaveTheirUsualSpellings() throws {
    XCTAssertEqual(try code("spacebar"), 49); XCTAssertEqual(try code("space"), 49)
    XCTAssertEqual(try code("esc"), 53); XCTAssertEqual(try code("enter"), 36)
    XCTAssertEqual(try code("del"), 51); XCTAssertEqual(try code("backspace"), 51); XCTAssertEqual(try code("delete"), 51)
    for (alias, mod) in [("super", Modifier.cmd), ("meta", .cmd), ("command", .cmd), ("cmd", .cmd), ("ctrl", .ctrl), ("control", .ctrl),
                         ("opt", .opt), ("option", .opt), ("alt", .opt)] {
      XCTAssertEqual(try Keys.parseCombo("\(alias)+a").mods, [mod], alias)
    }
    // A session shortcut is refused under every spelling of its key.
    XCTAssertThrowsError(try Keys.parseSequence("super+shift+del"))
  }

  func testASequenceSplitsOnCommasAndSpaces() throws {
    XCTAssertEqual(Keys.splitSequence("cmd+a,2,period,5,return"), ["cmd+a", "2", "period", "5", "return"])
    XCTAssertEqual(Keys.splitSequence("cmd+a, 2 , return"), ["cmd+a", "2", "return"])
    XCTAssertEqual(Keys.splitSequence("cmd+a delete"), ["cmd+a", "delete"])
    // A comma that is the key itself stays one.
    XCTAssertEqual(Keys.splitSequence("cmd+,"), ["cmd+,"])
    XCTAssertEqual(Keys.splitSequence("cmd+,,return"), ["cmd+,", "return"])
    XCTAssertEqual(Keys.splitSequence(","), [","])
    XCTAssertEqual(Keys.splitSequence("a , b"), ["a", "b"], "between keys a comma separates; the key is written comma")
    XCTAssertEqual(try Keys.parseSequence(["a", ",", "b"]).map(\.keyCode), [0, 43, 11], "a list's lone comma is the key")
    let keys = try Keys.parseSequence("cmd+a,2,period,5,return")
    XCTAssertEqual(keys.map(\.keyCode), [0, 19, 47, 23, 36])
    XCTAssertEqual(try Keys.parseSequence(["cmd+a,2", "period"]).count, 3, "a list's items split the same way")
  }

  func testOneBadKeyAnywhereRefusesTheWholeSequenceBeforeAnythingIsSent() {
    XCTAssertThrowsError(try Keys.parseSequence("cmd+a,2,perod,5,return")) { e in
      let e = e as? ScreenError
      XCTAssertEqual(e?.code, .badRequest)
      XCTAssertEqual(e?.extra["index"] as? Int, 2)
      XCTAssertEqual(e?.extra["count"] as? Int, 5)
      XCTAssertEqual(e?.extra["sent"] as? Int, 0)
      XCTAssertEqual(e?.extra["reason"] as? String, "unknown_key")
      XCTAssertNotNil(e?.extra["grammar"] as? String)
      XCTAssertTrue(e?.detail.contains("key 3 of 5") == true && e?.detail.contains("nothing was sent") == true, e?.detail ?? "")
    }
    XCTAssertThrowsError(try Keys.parseSequence(["cmd+a", "hyper+b"])) { XCTAssertEqual(($0 as? ScreenError)?.extra["index"] as? Int, 1) }
    // The request never parses, so the runner is never reached with the valid head of the list.
    XCTAssertThrowsError(try ActRequest.parse(Request(["act": "keys", "window": 7, "keys": "cmd+a,2,perod,5,return"]))) {
      XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest)
    }
    XCTAssertEqual(try ActRequest.parse(Request(["act": "keys", "window": 7, "keys": "cmd+a,2,period,5,return"])).keys.count, 5)
  }
}

final class WindowMatchTests: XCTestCase {
  let dialog = CGRect(x: 800, y: 400, width: 420, height: 160)
  typealias C = WindowMatch.Candidate

  func testSheetHitsAndLivenessMissesNeverReadGeneralChildren() {
    let numbers: [String: UInt32] = ["main": 1, "sheet": 2, "alert": 3]
    for scan in [false, true] {
      let result = WindowMatch.hierarchy(roots: ["main"], target: scan ? 3 : 99,
        number: { numbers[$0] }, sheets: { ["main": ["sheet"], "sheet": ["alert"]][$0] ?? [] },
        children: { _ in XCTFail("unexpected AXChildren read"); return [] },
        isWindow: { _ in XCTFail("unexpected role read"); return false }, scanChildren: scan,
        applicationWindows: { XCTFail("unexpected application scan"); return [] })
      XCTAssertEqual(result.exact, scan ? "alert" : nil)
      XCTAssertEqual(result.candidates, ["main", "sheet", "alert"])
    }
  }

  func testNestedAlertIsTheRootForReadsAndExactButtonLookup() throws {
    // Neither sheet appears in AXWindows or AXSheets. Both occur in AXChildren.
    let frame = CGRect(x: 200, y: 200, width: 280, height: 180)
    let numbers: [String: UInt32] = ["main": 1, "sheet": 2, "alert": 3]
    for (role, subrole) in [("AXSheet", ""), ("AXAlert", ""), ("AXWindow", "AXSystemDialog"), ("AXGroup", "AXAlert")] {
      let src = FakeAX(nodes: [
        "main": (NodeInfo(role: "AXWindow"), ["web", "sheet"]),
        "web": (NodeInfo(role: "AXWebArea"), ["unrelated"]),
        "sheet": (NodeInfo(role: "AXSheet"), ["alert", "other"]),
        "alert": (NodeInfo(role: role, subrole: subrole, frame: frame), ["cancel", "ok"]),
        "other": (NodeInfo(role: "AXButton", label: "Allow", actions: ["AXPress"]), []),
        "cancel": (NodeInfo(role: "AXButton", label: "Cancel", actions: ["AXPress"]), []),
        "ok": (NodeInfo(role: "AXButton", label: "Allow", actions: ["AXPress"]), [])
      ])
      let result = WindowMatch.hierarchy(roots: ["main"], target: 3, number: { numbers[$0] },
        sheets: { _ in [] }, children: src.children, isWindow: { e in
          let i = src.info(e)
          return WindowMatch.isWindow(role: i.role, subrole: i.subrole)
        })
      let root = try XCTUnwrap(result.exact)
      XCTAssertEqual(root, "alert")
      let read = AXTree.render(root: root, source: src, clip: frame, maxBytes: 12000, maxDepth: 40) { $0 }
      XCTAssertFalse(read.truncated)
      XCTAssertEqual(read.refs, 2)
      XCTAssertTrue(read.text.contains("Cancel"))
      let hit = AXTree.render(root: root, source: src, clip: frame, maxBytes: 12000, maxDepth: 40,
                              options: AXTree.Options(role: "button", exactName: "Allow")) { $0 }
      XCTAssertEqual(hit.uniqueRef, "ok")
    }
  }

  func testAlertDrawnWithAPaddedHostOverASheet() {
    let backing = WindowInfo(id: 3, pid: 7, bundle: "", app: "Test", frame: dialog, onscreen: false)
    let parent = WindowInfo(id: 2, pid: 7, bundle: "", app: "Test", frame: dialog.insetBy(dx: -150, dy: -160))
    let host = WindowInfo(id: 4, pid: 7, bundle: "", app: "Test", frame: dialog.insetBy(dx: -75, dy: -75))
    func match(_ windows: [WindowInfo]) -> UInt32? {
      WindowMatch.sheetHost(backing: 3, parent: 2, frame: dialog, windows: windows)
    }
    XCTAssertEqual(match([parent, backing, host]), 4)
    var sibling = host
    sibling.id = 5
    XCTAssertNil(match([parent, backing, host, sibling]), "ambiguous")
    sibling.pid = 8
    XCTAssertNil(match([parent, backing, sibling]), "other process")
    XCTAssertNil(match([backing, host]), "no visible parent")
    var unrelated = host
    unrelated.frame.origin.x += 3
    XCTAssertNil(match([parent, backing, unrelated]), "an off-center window is not the host")
    var live = backing
    live.onscreen = true
    XCTAssertNil(match([parent, live, host]), "a real visible sheet keeps its own number")
  }

  func testNestedFrameFallbackFollowsBothEdgesOnceAndRejectsOtherWindows() {
    let tree = WindowMatch.hierarchy(roots: ["main", "main"], target: 3, number: { _ in nil },
      sheets: { $0 == "main" ? ["sheet"] : [] },
      children: { $0 == "sheet" ? ["alert"] : ["main"] }, isWindow: { _ in true })
    XCTAssertNil(tree.exact)
    XCTAssertEqual(tree.candidates, ["main", "sheet", "alert"])
    var candidates = tree.candidates.map { C(frame: $0 == "alert" ? dialog : nil) }
    XCTAssertEqual(WindowMatch.pick(frame: dialog, title: "", candidates: candidates), 2)
    candidates[2].claimedElsewhere = true
    XCTAssertNil(WindowMatch.pick(frame: dialog, title: "", candidates: candidates))
  }

  func testADialogThatCannotSayItsNumberIsMatchedByItsFrame() {
    let main = C(frame: CGRect(x: 100, y: 80, width: 1400, height: 900), title: "Audacity", windowID: 61021, claimedElsewhere: true)
    let alert = C(frame: dialog.insetBy(dx: 1, dy: 1), title: "", windowID: nil)
    XCTAssertEqual(WindowMatch.pick(frame: dialog, title: "", candidates: [main, alert]), 1)
  }

  func testFramesMatchByOverlapOrByCenterAndSize() {
    XCTAssertTrue(WindowMatch.sameFrame(dialog, dialog.offsetBy(dx: 4, dy: 4)))
    // A thin strip a few points off overlaps little, yet is the same size at nearly the same place.
    let strip = CGRect(x: 0, y: 0, width: 600, height: 20)
    XCTAssertLessThan(WindowMatch.iou(strip, strip.offsetBy(dx: 0, dy: 8)), 0.85)
    XCTAssertTrue(WindowMatch.sameFrame(strip, strip.offsetBy(dx: 0, dy: 8)))
    XCTAssertFalse(WindowMatch.sameFrame(dialog, dialog.offsetBy(dx: 40, dy: 0)))
    XCTAssertFalse(WindowMatch.sameFrame(dialog, CGRect(x: 800, y: 400, width: 420, height: 300)))
    XCTAssertFalse(WindowMatch.sameFrame(dialog, .zero))
    XCTAssertEqual(WindowMatch.iou(dialog, dialog), 1, accuracy: 0.0001)
  }

  func testAnElementThatIsAnotherLiveWindowIsNeverMatched() {
    // The app's main window sits exactly where the closed one was: it says which window it is, and it is not this one.
    let other = C(frame: dialog, title: "Save changes?", windowID: 9, claimedElsewhere: true)
    XCTAssertNil(WindowMatch.pick(frame: dialog, title: "Save changes?", candidates: [other]))
  }

  func testAnExactTitleMatchesWhenTheFrameDoesNotAndOnlyOneCarriesIt() {
    let moved = C(frame: dialog.offsetBy(dx: 300, dy: 0), title: "Save changes?")
    let untitled = C(frame: CGRect(x: 0, y: 0, width: 50, height: 50), title: "")
    XCTAssertEqual(WindowMatch.pick(frame: dialog, title: "Save changes?", candidates: [untitled, moved]), 1)
    XCTAssertNil(WindowMatch.pick(frame: dialog, title: "Save changes?", candidates: [moved, moved]), "two with the title: no guess")
    XCTAssertNil(WindowMatch.pick(frame: dialog, title: "", candidates: [moved, untitled]), "an empty title matches nothing")
    XCTAssertNil(WindowMatch.pick(frame: dialog, title: "Save", candidates: [moved]), "a part of a title is not the title")
  }

  func testTwoCandidatesAtTheSameFrameAreToldApartByTitleOrLeftUnmatched() {
    let a = C(frame: dialog, title: "Export"), b = C(frame: dialog, title: "Warning")
    XCTAssertEqual(WindowMatch.pick(frame: dialog, title: "Warning", candidates: [a, b]), 1)
    XCTAssertNil(WindowMatch.pick(frame: dialog, title: "", candidates: [a, b]))
    XCTAssertNil(WindowMatch.pick(frame: dialog, title: "Other", candidates: [a, b]))
    // One clearly closer than the other wins on overlap alone.
    let near = C(frame: dialog), loose = C(frame: dialog.insetBy(dx: 8, dy: 5))
    XCTAssertEqual(WindowMatch.pick(frame: dialog, title: "", candidates: [loose, near]), 1)
    XCTAssertNil(WindowMatch.pick(frame: dialog, title: "", candidates: []))
  }
}

final class SwiftUIControlNameTests: XCTestCase {
  /// System Settings > Appearance, "Click in the scroll bar to": every option's title element is the group's caption.
  func testARadioButtonIsNamedByItsDescriptionAheadOfItsGroupsCaption() {
    let caption = "Click in the scroll bar to"
    let next = AXTree.labelAndValue(role: "AXRadioButton", labels: [nil, "Jump to the next page", nil, nil], value: "1") { caption }
    let spot = AXTree.labelAndValue(role: "AXRadioButton", labels: [nil, "Jump to the spot that’s clicked", nil, nil], value: "0") { caption }
    XCTAssertEqual(next.label, "Jump to the next page"); XCTAssertEqual(next.value, "1")
    XCTAssertEqual(spot.label, "Jump to the spot that’s clicked"); XCTAssertEqual(spot.value, "0")
    for q in ["Jump to", "jump to the spot that's clicked", "spot that’s"] {
      XCTAssertTrue(AXTree.matches(NodeInfo(role: "AXRadioButton", label: spot.label, value: "0"), query: q, role: nil), q)
    }
    XCTAssertTrue(AXTree.matches(NodeInfo(role: "AXRadioButton", label: next.label), query: "Jump to", role: "radiobutton"))
    // With no description the caption still names it, and a title of its own beats both.
    XCTAssertEqual(AXTree.labelAndValue(role: "AXRadioButton", labels: [nil, nil, nil, nil], value: "0") { caption }.label, caption)
    XCTAssertEqual(AXTree.labelAndValue(role: "AXRadioButton", labels: ["Always", "desc", nil, nil], value: "0") { caption }.label, "Always")
    // Other controls keep their title element ahead of a description (a switch's title element is its real name).
    XCTAssertEqual(AXTree.labelAndValue(role: "AXCheckBox", subrole: "AXSwitch", labels: [nil, "switch", nil, nil], value: "1") { "Tint window background" }.label,
                   "Tint window background")
  }

  func testAnUnnamedControlIsNamedByTheTextInsideIt() {
    var asked = 0
    let inside = AXTree.labelAndValue(role: "AXRadioButton", labels: [nil, nil, nil, "Pick how clicks scroll"], value: "0",
                                      childText: { asked += 1; return "Jump to the next page" }) { nil }
    XCTAssertEqual(inside.label, "Jump to the next page"); XCTAssertEqual(asked, 1)
    let box = AXTree.labelAndValue(role: "AXCheckBox", labels: [nil, nil, nil, nil], value: "1", childText: { "Reduce motion" }) { nil }
    XCTAssertEqual(box.label, "Reduce motion"); XCTAssertEqual(box.value, "1")
    // The children are read only when nothing else names the control.
    asked = 0
    _ = AXTree.labelAndValue(role: "AXButton", labels: ["OK", nil, nil, nil], value: nil, childText: { asked += 1; return "x" }) { nil }
    _ = AXTree.labelAndValue(role: "AXButton", labels: [nil, "Close", nil, nil], value: nil, childText: { asked += 1; return "x" }) { nil }
    XCTAssertEqual(asked, 0)
    // Roles whose children are content of their own are never named by them.
    XCTAssertEqual(AXTree.labelAndValue(role: "AXGroup", labels: [nil, nil, nil, nil], value: nil, childText: { "inner" }) { nil }.label, "")
    // Help still names nothing, toggle or not.
    XCTAssertEqual(AXTree.labelAndValue(role: "AXCheckBox", subrole: "AXSwitch", labels: [nil, nil, nil, "Dark mode"], value: "0") { nil }.label, "")
    XCTAssertEqual(AXTree.labelAndValue(role: "AXRadioButton", labels: [nil, nil, nil, "Graphite"], value: "0") { nil }.label, "")
  }

  func testQueriesFoldTypographicPunctuation() {
    XCTAssertEqual(AXTree.fold("Wi\u{2011}Fi, that\u{2019}s \u{201C}on\u{201D}\u{00A0}now"), "wi-fi, that's \"on\" now")
    XCTAssertEqual(AXTree.foldPunctuation("Wi\u{2011}Fi"), "Wi-Fi", "an exact name keeps its case")
    let wifi = NodeInfo(role: "AXMenuBarItem", subrole: "AXMenuExtra", label: "Wi\u{2011}Fi, connected, 3 bars")
    XCTAssertTrue(AXTree.matches(wifi, query: "Wi-Fi", role: nil))
    XCTAssertTrue(AXTree.matches(wifi, query: "wi\u{2011}fi", role: nil))
    XCTAssertFalse(AXTree.matches(wifi, query: "Bluetooth", role: nil))
    // An exact-name lookup takes the name as typed too.
    let src = Fake(["w": ("AXWindow", "", ["r"]), "r": ("AXRadioButton", "Jump to the spot that\u{2019}s clicked", [])])
    let res = AXTree.render(root: "w", source: src, clip: nil, maxBytes: 4096, maxDepth: 5,
                            options: AXTree.Options(role: "radiobutton", exactName: "Jump to the spot that's clicked")) { $0 }
    XCTAssertEqual(res.uniqueRef, "r")
  }

  struct Fake: AXSource {
    var nodes: [String: (String, String, [String])]
    init(_ n: [String: (String, String, [String])]) { nodes = n }
    func info(_ e: String) -> NodeInfo {
      let n = nodes[e]!
      return NodeInfo(role: n.0, label: n.1, actions: n.0 == "AXWindow" ? [] : ["AXPress"], frame: CGRect(x: 0, y: 0, width: 100, height: 20))
    }
    func children(_ e: String) -> [String] { nodes[e]!.2 }
  }
}

final class StatusBarTests: XCTestCase {
  let left = CGRect(x: -3008, y: 0, width: 3008, height: 1692), right = CGRect(x: 0, y: 0, width: 3008, height: 1692)
  func bar(_ d: CGRect, id: UInt32 = 1, title: String = "Menubar", app: String = "Window Server") -> WindowInfo {
    WindowInfo(id: id, pid: 439, bundle: "", app: app, title: title, frame: CGRect(x: d.minX, y: d.minY, width: d.width, height: 30), systemChrome: true)
  }

  func testTheMenuBarWindowIsTheWindowServersStripAtTheTopOfADisplay() {
    XCTAssertTrue(StatusBar.isMenuBar(bar(left), displays: [left, right]))
    XCTAssertTrue(StatusBar.isMenuBar(bar(right, title: ""), displays: [left, right]), "an untitled strip across a display's top")
    XCTAssertFalse(StatusBar.isMenuBar(bar(right, app: "Dock"), displays: [left, right]))
    var indicator = bar(right, title: "StatusIndicator"); indicator.frame = CGRect(x: 2984, y: 1, width: 28, height: 28)
    XCTAssertFalse(StatusBar.isMenuBar(indicator, displays: [left, right]))
    var app = bar(right); app.systemChrome = false
    XCTAssertFalse(StatusBar.isMenuBar(app, displays: [left, right]))
  }

  func testItemsReportedOnAnotherDisplaysBarAreMovedRightEdgeToRightEdge() {
    // As accessibility gave them: on the left display's bar only.
    let items = [CGRect(x: -1052, y: 0, width: 20, height: 30), CGRect(x: -385, y: 0, width: 17, height: 30), CGRect(x: -151, y: 0, width: 128, height: 30)]
    XCTAssertEqual(StatusBar.shift(items: items, menubar: bar(left).frame, displays: [left, right]), .zero)
    XCTAssertEqual(StatusBar.shift(items: items, menubar: bar(right).frame, displays: [left, right]), CGVector(dx: 3008, dy: 0))
    // A narrower display below: the same distance from its right edge.
    let small = CGRect(x: 0, y: 1692, width: 1512, height: 982)
    XCTAssertEqual(StatusBar.shift(items: items, menubar: bar(small).frame, displays: [left, small]), CGVector(dx: 1512, dy: 1692))
    XCTAssertEqual(StatusBar.shift(items: [], menubar: bar(right).frame, displays: [left, right]), .zero)
    // Frames on no display's bar are never guessed onto one.
    XCTAssertNil(StatusBar.shift(items: [CGRect(x: 500, y: 700, width: 20, height: 20)], menubar: bar(right).frame, displays: [left, right]))
  }

  func testChromeChangesAreWindowsThatCameOrWent() {
    XCTAssertNil(StatusBar.changes(before: [1, 2], after: [2, 1]))
    let c = StatusBar.changes(before: [59695, 59691], after: [59695, 59691, 60765])
    XCTAssertEqual(c?.opened, [60765]); XCTAssertEqual(c?.closed, [])
    XCTAssertEqual(StatusBar.changes(before: [1, 9], after: [1])?.closed, [9])
  }
}

final class ShotEdgeTests: XCTestCase {
  let menubar = CGSize(width: 3008, height: 30), window = CGSize(width: 1500, height: 1000), display = CGSize(width: 3008, height: 1692)
  func size(_ points: CGSize, _ requested: Int?, scale: CGFloat = 2) -> (w: Int, h: Int, clamped: Bool) {
    let r = Shot.resolveEdge(requested: requested, points: points, scale: scale)
    let o = Shot.outputSize(points: points, scale: scale, edge: r.edge)
    return (o.width, o.height, r.clamped)
  }

  func testOrdinaryWindowsKeepTheDefaultEdge() {
    XCTAssertEqual(Shot.resolveEdge(requested: nil, points: window, scale: 2).edge, 1280)
    XCTAssertEqual(Shot.resolveEdge(requested: nil, points: display, scale: 2).edge, 1280)
    let w = size(window, nil); XCTAssertEqual(w.w, 1280); XCTAssertEqual(w.h, 853); XCTAssertFalse(w.clamped)
    let small = size(CGSize(width: 400, height: 300), nil, scale: 1)
    XCTAssertEqual(small.w, 400); XCTAssertFalse(small.clamped, "never upscaled, and not a clamp")
    // A wide toolbar window that stays legible at the default keeps it.
    XCTAssertEqual(Shot.resolveEdge(requested: nil, points: CGSize(width: 3000, height: 100), scale: 2).edge, 1280)
  }

  func testAMenuBarIsNotCrushedByTheDefault() {
    // 1280 x 13 before: now one pixel per point.
    let d = size(menubar, nil)
    XCTAssertEqual(d.w, 3008); XCTAssertEqual(d.h, 30); XCTAssertFalse(d.clamped)
    // At 1x there is nothing more to give than the points themselves.
    XCTAssertEqual(size(menubar, nil, scale: 1).w, 3008)
  }

  func testAnExplicitEdgeIsHonouredUpTo3840AndPastItForSmallAreas() {
    let asked = size(menubar, 3008)
    XCTAssertEqual(asked.w, 3008); XCTAssertEqual(asked.h, 30); XCTAssertFalse(asked.clamped)
    // The whole native strip: 6016 x 60 is 361 k pixels, far under 1920 x 1200.
    let native = size(menubar, 6016)
    XCTAssertEqual(native.w, 6016); XCTAssertEqual(native.h, 60); XCTAssertFalse(native.clamped)
    XCTAssertFalse(size(menubar, 9000).clamped, "past the source's own pixels the source is the answer")
    XCTAssertEqual(size(menubar, 9000).w, 6016)
    let full = size(display, 3840)
    XCTAssertEqual(full.w, 3840); XCTAssertEqual(full.h, 2160); XCTAssertFalse(full.clamped)
    XCTAssertEqual(size(window, 1920).w, 1920, "the old 1920 cap is gone")
  }

  func testAClampIsSaidWheneverTheRequestWasCutDownOrRaised() {
    let big = size(display, 5000)
    XCTAssertEqual(big.w, 3840); XCTAssertTrue(big.clamped)
    XCTAssertFalse(size(window, 5000).clamped, "3000 native pixels fit under the cap: nothing was cut")
    XCTAssertEqual(size(window, 5000).w, 3000)
    let tiny = size(window, 10)
    XCTAssertEqual(tiny.w, 64); XCTAssertTrue(tiny.clamped)
    // A strip too large to shoot natively stops where its output reaches 1920 x 1200 pixels of area.
    let wall = size(CGSize(width: 12000, height: 400), 24000)
    XCTAssertEqual(wall.w, 8313); XCTAssertEqual(wall.h, 277); XCTAssertTrue(wall.clamped)
    XCTAssertLessThanOrEqual(wall.w * wall.h, Shot.smallArea + wall.w)
    XCTAssertEqual(Shot.resolveEdge(requested: 2000, points: .zero, scale: 2).edge, 2000)
  }

  func testCropPlanAndWindowEdgeForCrop() {
    // Right corner of a 3008x30 menu bar at 2x gets full Retina detail when cropped.
    let e = Shot.windowEdgeForCrop(cropSize: CGSize(width: 608, height: 30), windowSize: menubar, scale: 2, requested: nil)
    XCTAssertEqual(e.edge, 1280); XCTAssertFalse(e.clamped); XCTAssertEqual(e.windowEdge, 6016)
    let win = CGRect(x: 0, y: 0, width: 3008, height: 30)
    let plan = Shot.cropPlan(rect: CGRect(x: 2400, y: 0, width: 608, height: 30), window: win, captured: win, imageSize: (6016, 60))
    XCTAssertEqual(plan?.local, CGRect(x: 2400, y: 0, width: 608, height: 30))
    XCTAssertEqual(plan?.global, CGRect(x: 2400, y: 0, width: 608, height: 30))
    XCTAssertEqual(plan?.pixels, CGRect(x: 4800, y: 0, width: 1216, height: 60))

    // A crop partially past the window edge clamps to the window; one completely outside returns nil.
    let offsetWin = CGRect(x: 100, y: 50, width: 800, height: 600)
    let clipped = Shot.cropPlan(rect: CGRect(x: 700, y: 500, width: 300, height: 200), window: offsetWin, captured: offsetWin, imageSize: (1600, 1200))
    XCTAssertEqual(clipped?.local, CGRect(x: 700, y: 500, width: 100, height: 100))
    XCTAssertEqual(clipped?.global, CGRect(x: 800, y: 550, width: 100, height: 100))
    XCTAssertEqual(clipped?.pixels, CGRect(x: 1400, y: 1000, width: 200, height: 200))
    XCTAssertNil(Shot.cropPlan(rect: CGRect(x: 900, y: 0, width: 50, height: 50), window: offsetWin, captured: offsetWin, imageSize: (1600, 1200)))
  }
}
