// One meaning for "in view". A read leaves out, or marks `offscreen`, what `AXTree.inView` calls out of view, and
// `scroll_to` says `visible` by the same test: the element's frame meets the window, and every scroll area above it.
import CoreGraphics
import XCTest
@testable import ScreenCore

final class AXInViewTests: XCTestCase {
  typealias Above = AXTree.Above
  let win = CGRect(x: 0, y: 0, width: 800, height: 600)
  let window = Above(role: "AXWindow", frame: CGRect(x: 0, y: 0, width: 800, height: 600))
  /// A list that shows y 100 to 400, in a window that shows y 0 to 600.
  let list = Above(role: "AXScrollArea", frame: CGRect(x: 0, y: 100, width: 300, height: 300))
  let shown = CGRect(x: 10, y: 150, width: 200, height: 24)
  let hidden = CGRect(x: 10, y: 450, width: 200, height: 24)    // inside the window, below what the list shows
  let below = CGRect(x: 10, y: 900, width: 200, height: 24)     // below the window

  func inView(_ frame: CGRect?, _ above: Above...) -> Bool? { AXTree.inView(frame, viewport: win, above: above) }

  // MARK: the test itself

  func testInViewWhereTheFrameMeetsTheWindowAndEveryParentUpToIt() {
    XCTAssertEqual(inView(shown, window), true)
    XCTAssertEqual(inView(shown, list, window), true)
    XCTAssertEqual(inView(shown, Above(role: "AXGroup", frame: win), list, Above(role: "AXSplitGroup", frame: win), window), true)
  }

  func testOutOfViewWhereTheFrameMissesTheWindowOrAScrollAreaAboveIt() {
    XCTAssertEqual(inView(below, window), false)
    XCTAssertEqual(inView(below, list, window), false)
    XCTAssertEqual(inView(hidden, list, window), false, "inside the window, and its list hides it")
    // A list further up hides it just as well, whatever sits between.
    XCTAssertEqual(inView(hidden, Above(role: "AXGroup", frame: CGRect(x: 0, y: 440, width: 300, height: 60)), list, window), false)
    // A list with no extent shows nothing of what is in it.
    XCTAssertEqual(inView(shown, Above(role: "AXScrollArea", frame: CGRect(x: 0, y: 150, width: 300, height: 0)), window), false)
    // Outside the window is out of view whatever the parents say, or do not say.
    XCTAssertEqual(inView(below), false)
    XCTAssertEqual(inView(below, Above(role: nil, frame: nil), window), false)
  }

  func testNotSaidWhereTheFramesCannotSay() {
    // No frame, or an empty one: the element is not placed anywhere.
    XCTAssertNil(inView(nil, window))
    XCTAssertNil(inView(CGRect(x: 10, y: 150, width: 0, height: 24), window))
    // A parent that could not be read, or that does not say its frame.
    XCTAssertNil(inView(shown, Above(role: nil, frame: nil), window))
    XCTAssertNil(inView(shown, Above(role: "AXScrollArea", frame: nil), window))
    XCTAssertNil(inView(shown, Above(role: "AXGroup", frame: nil), window))
    // The parents end before a window: what is above was not looked at.
    XCTAssertNil(inView(shown))
    XCTAssertNil(inView(shown, list))
    // Outside a parent that is not a scroll area: a box on a page that clips its rows and one that lets them show
    // past its edge read the same.
    XCTAssertNil(inView(hidden, Above(role: "AXGroup", frame: list.frame), window))
    // A parent with no size has no box to be outside of, and says nothing either way.
    XCTAssertEqual(inView(shown, Above(role: "AXGroup", frame: CGRect(x: 0, y: 150, width: 300, height: 0)), window), true)
    // A frame one point thick: what a browser that clips its own frames reports for a row its list hides.
    XCTAssertNil(inView(CGRect(x: 10, y: 399, width: 200, height: 1), list, window))
    XCTAssertEqual(inView(CGRect(x: 10, y: 398, width: 200, height: 2), list, window), true)
  }

  func testTheWalkUpEndsAtWhatTheElementIsShownIn() {
    // A scroll area above the window, or above a sheet, a dialog or a menu, hides nothing in it.
    let far = Above(role: "AXScrollArea", frame: CGRect(x: 0, y: 2000, width: 10, height: 10))
    for top in ["AXWindow", "AXApplication", "AXSheet", "AXDialog", "AXSystemDialog", "AXAlert", "AXMenu", "AXPopover"] {
      XCTAssertEqual(inView(shown, Above(role: top, frame: win), far), true, top)
    }
    // Nothing past it is read: a walk up that asks for one parent at a time stops asking there.
    var asked = 0
    let parents = AnySequence(AnyIterator<Above> { asked += 1; return asked == 1 ? self.list : asked == 2 ? self.window : far })
    XCTAssertEqual(AXTree.inView(shown, viewport: win, above: parents), true)
    XCTAssertEqual(asked, 2)
    // And a run of parents that never reaches one is given up after 64.
    asked = 0
    let endless = AnySequence(AnyIterator<Above> { asked += 1; return Above(role: "AXGroup", frame: self.win) })
    XCTAssertNil(AXTree.inView(shown, viewport: win, above: endless))
    XCTAssertLessThanOrEqual(asked, 65)
  }

  func testAPopoverIsTheViewportOfWhatIsInIt() {
    // A popover hangs over the edge of its window, and what is in it shows there.
    let over = CGRect(x: 320, y: -180, width: 200, height: 30)
    let popover = Above(role: "AXPopover", frame: CGRect(x: 300, y: -200, width: 346, height: 460))
    XCTAssertEqual(inView(over, window), false)
    XCTAssertEqual(inView(over, popover, window), true)
    XCTAssertEqual(inView(over, Above(role: "AXGroup", frame: popover.frame), popover, window), true)
    // What is outside the popover is not in view through it, though it lies inside the window.
    XCTAssertEqual(inView(CGRect(x: 10, y: 500, width: 100, height: 30), popover, window), false)
    // A scroll area inside the popover hides what it hides.
    XCTAssertEqual(inView(over, Above(role: "AXScrollArea", frame: CGRect(x: 300, y: 0, width: 346, height: 200)), popover, window), false)
    // A popover that does not meet the window, or that gives no frame (it is another window's), is no viewport.
    XCTAssertEqual(inView(over, Above(role: "AXPopover", frame: CGRect(x: 300, y: -700, width: 346, height: 460)), window), false)
    XCTAssertEqual(inView(over, Above(role: "AXPopover", frame: nil), window), false)
    XCTAssertEqual(inView(shown, Above(role: "AXPopover", frame: nil), window), true)
  }

  func testWhatIsInASheetShowsInTheSheetsFrameAsWellAsTheWindows() {
    // A sheet wider than its window: the button past the window's edge is on screen, where the sheet shows it.
    let past = CGRect(x: 820, y: 300, width: 80, height: 24)
    let sheet = Above(role: "AXSheet", frame: CGRect(x: -100, y: 100, width: 1000, height: 300))
    XCTAssertEqual(inView(past, window), false)
    XCTAssertEqual(inView(past, sheet, window), true)
    XCTAssertEqual(inView(past, Above(role: "AXGroup", frame: sheet.frame), sheet, window), true)
    // What meets the window is in view as it was, whatever the sheet's frame says.
    XCTAssertEqual(inView(CGRect(x: 10, y: 500, width: 100, height: 30), sheet, window), true)
    // What a list in the sheet hides is out of view, and so is what meets neither.
    XCTAssertEqual(inView(past, list, sheet, window), false)
    XCTAssertEqual(inView(CGRect(x: 820, y: 500, width: 80, height: 24), sheet, window), false)
    // A sheet that gives no frame or an empty one, or one that does not meet the window, leaves the window's.
    XCTAssertEqual(inView(past, Above(role: "AXSheet", frame: nil), window), false)
    XCTAssertEqual(inView(past, Above(role: "AXSheet", frame: .zero), window), false)
    XCTAssertEqual(inView(past, Above(role: "AXSheet", frame: CGRect(x: 810, y: 100, width: 300, height: 300)), window), false)
    // A menu and a dialog are held to the window, as they were.
    for over in ["AXMenu", "AXDialog", "AXSystemDialog", "AXAlert"] {
      XCTAssertEqual(inView(past, Above(role: over, frame: sheet.frame), window), false, over)
    }
  }

  // MARK: a read uses it

  /// A window with a toolbar and a list that shows y 100 to 400. Its first row is in view, its second lies inside
  /// the window below what the list shows, and its third below the window.
  func berths() -> FakeAX {
    FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Berths", frame: win), ["toolbar", "list", "status"]),
      "toolbar": (NodeInfo(role: "AXToolbar", frame: CGRect(x: 0, y: 0, width: 800, height: 60)), ["add"]),
      "add": (NodeInfo(role: "AXButton", label: "Add berth", actions: ["AXPress"], frame: CGRect(x: 10, y: 10, width: 90, height: 30)), []),
      "list": (NodeInfo(role: "AXScrollArea", label: "Berths", frame: list.frame!), ["b1", "b2", "b3"]),
      "b1": (NodeInfo(role: "AXButton", label: "Berth 1", actions: ["AXPress"], frame: shown), []),
      "b2": (NodeInfo(role: "AXButton", label: "Berth 2", actions: ["AXPress"], frame: hidden), []),
      "b3": (NodeInfo(role: "AXButton", label: "Berth 3", actions: ["AXPress"], frame: below), []),
      "status": (NodeInfo(role: "AXStaticText", label: "3 berths", frame: CGRect(x: 10, y: 560, width: 200, height: 20)), []),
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

  func testARowItsListHidesIsOutOfViewInARead() {
    // Inside the window's frame is not in view: the list shows y 100 to 400 and the row is at 450.
    let res = read(berths())
    XCTAssertEqual(refs(res), ["list", "b1", "status", "add"])
    XCTAssertEqual(res.offscreen, 2)
    XCTAssertTrue(res.text.hasSuffix("… at least 2 more elements out of view; scroll, or read with offscreen\n"), res.text)
    XCTAssertFalse(res.truncated)
    // An offscreen read lists both, each marked, in the tree's order.
    let all = read(berths(), AXTree.Options(offscreen: true))
    XCTAssertEqual(refs(all), ["list", "b1", "b2", "b3", "status", "add"])
    XCTAssertEqual(line(all, "b1"), "  b1 AXButton \"Berth 1\" press")
    XCTAssertEqual(line(all, "b2"), "  b2 AXButton \"Berth 2\" press offscreen")
    XCTAssertEqual(line(all, "b3"), "  b3 AXButton \"Berth 3\" press offscreen")
    XCTAssertEqual(all.offscreen, 0)
  }

  func testASearchFindsWhatAListHidesOnlyWhenAskedToLookThere() {
    let found = read(berths(), AXTree.Options(query: "Berth 2"))
    XCTAssertEqual(found.refs, 0)
    XCTAssertEqual(found.offscreen, 2)
    XCTAssertEqual(found.text, "… at least 2 elements out of view not searched; scroll, or search with offscreen\n")
    let past = read(berths(), AXTree.Options(query: "Berth 2", offscreen: true))
    XCTAssertEqual(past.text, "b2 AXButton \"Berth 2\" press offscreen\n")
    // An exact name is one element there, and none in view.
    XCTAssertNil(read(berths(), AXTree.Options(exactName: "Berth 2")).uniqueRef)
    XCTAssertEqual(read(berths(), AXTree.Options(exactName: "Berth 2", offscreen: true)).uniqueRef, "b2")
  }

  func testAPageScrolledUnderTheToolbarIsOutOfView() {
    // A browser window: the page is shown below the toolbar, in a scroll area from y 80. A heading the page has
    // scrolled to y 30 lies inside the window's frame, under the toolbar.
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), ["toolbar", "scroll"]),
      "toolbar": (NodeInfo(role: "AXToolbar", frame: CGRect(x: 0, y: 0, width: 800, height: 80)), ["address"]),
      "address": (NodeInfo(role: "AXTextField", label: "Address", value: "harbor.example/timetable", frame: CGRect(x: 100, y: 20, width: 500, height: 24)), []),
      "scroll": (NodeInfo(role: "AXScrollArea", frame: CGRect(x: 0, y: 80, width: 800, height: 520)), ["web"]),
      "web": (NodeInfo(role: "AXWebArea", label: "Timetable", frame: CGRect(x: 0, y: 80, width: 800, height: 520)), ["h1", "send"]),
      "h1": (NodeInfo(role: "AXHeading", label: "Sailings", frame: CGRect(x: 20, y: 30, width: 400, height: 30)), []),
      "send": (NodeInfo(role: "AXButton", label: "Send order", actions: ["AXPress"], frame: CGRect(x: 20, y: 200, width: 120, height: 24)), []),
    ])
    let res = read(src)
    XCTAssertNil(line(res, "h1"))
    XCTAssertNotNil(line(res, "send"))
    XCTAssertEqual(res.offscreen, 1)
    XCTAssertEqual(line(read(src, AXTree.Options(offscreen: true)), "h1"), "  h1 AXHeading \"Sailings\" offscreen")
  }

  func testAParentThatIsNoScrollAreaHidesNothing() {
    // A group whose frame the row lies outside of: a box that clips its rows and one that lets them show past its
    // edge read the same, so the row is listed as it was.
    var src = berths()
    src.nodes["list"]!.0.role = "AXGroup"
    let res = read(src)
    XCTAssertEqual(refs(res), ["list", "b1", "b2", "status", "add"])
    XCTAssertEqual(res.offscreen, 1, "only the row below the window")
    XCTAssertEqual(line(res, "b2"), "  b2 AXButton \"Berth 2\" press")
  }

  func testWhatIsInsideSomethingOutOfViewCountsOnce() {
    // A group the list hides, with two fields in it: a default read counts the group, whatever it holds.
    var src = berths()
    src.nodes["list"]!.1 = ["b1", "form"]
    src.nodes["form"] = (NodeInfo(role: "AXGroup", label: "Mooring", frame: CGRect(x: 10, y: 440, width: 280, height: 100)), ["name", "pier"])
    src.nodes["name"] = (NodeInfo(role: "AXTextField", label: "Name", value: "", frame: CGRect(x: 10, y: 450, width: 200, height: 24)), [])
    src.nodes["pier"] = (NodeInfo(role: "AXTextField", label: "Pier", value: "4", frame: CGRect(x: 10, y: 490, width: 200, height: 24)), [])
    let res = read(src)
    XCTAssertEqual(res.offscreen, 1)
    XCTAssertNil(line(res, "pier"))
    let all = read(src, AXTree.Options(offscreen: true))
    XCTAssertEqual(line(all, "form"), "  form AXGroup \"Mooring\" offscreen")
    XCTAssertEqual(line(all, "pier"), "    pier AXTextField \"Pier\" value=\"4\" offscreen")
  }

  func testAListWithNoExtentShowsNothingOfWhatIsInIt() {
    // A pane dragged shut keeps its rows, with the frames they had: the first still lies across where the pane is.
    var src = berths()
    src.nodes["list"]!.0.frame = CGRect(x: 0, y: 160, width: 300, height: 0)
    let res = read(src)
    XCTAssertEqual(refs(res), ["status", "add"])
    XCTAssertEqual(res.offscreen, 3)
  }

  func testAReadByRefIsToldWhatIsAboveItsRoot() {
    // The row the list hides, read by its ref: nothing of it is in view, as a read of the window says of it.
    let parents = [list, window]
    let byRef = read(berths(), root: "b2", above: parents, AXTree.Options(includeRoot: true))
    XCTAssertEqual(byRef.refs, 0)
    XCTAssertEqual(byRef.offscreen, 1)
    XCTAssertEqual(byRef.text, "… at least 1 more element out of view; scroll, or read with offscreen\n")
    let past = read(berths(), root: "b2", above: parents, AXTree.Options(includeRoot: true, offscreen: true))
    XCTAssertEqual(past.text, "b2 AXButton \"Berth 2\" press offscreen\n")
    // The row in view is read as it was, and so is the list itself, with what it hides left out and counted.
    XCTAssertEqual(read(berths(), root: "b1", above: parents, AXTree.Options(includeRoot: true)).text, "b1 AXButton \"Berth 1\" press\n")
    let whole = read(berths(), root: "list", above: [window], AXTree.Options(includeRoot: true))
    XCTAssertEqual(refs(whole), ["list", "b1"])
    XCTAssertEqual(whole.offscreen, 2)
    // A read that is not told what is above its root can only test the window, as before.
    XCTAssertEqual(read(berths(), root: "b2", AXTree.Options(includeRoot: true)).refs, 1)
  }

  func testASkeletonLeavesOutAContainerAListHides() {
    var src = berths()
    src.nodes["list"]!.1 = ["b1", "table"]
    src.nodes["table"] = (NodeInfo(role: "AXTable", label: "Moorings", frame: CGRect(x: 10, y: 440, width: 280, height: 100)), ["r1"])
    src.nodes["r1"] = (NodeInfo(role: "AXButton", label: "Mooring 1", actions: ["AXPress"], frame: CGRect(x: 10, y: 450, width: 200, height: 24)), [])
    let res = read(src, AXTree.Options(skeleton: true))
    XCTAssertNil(line(res, "table"))
    XCTAssertEqual(res.offscreen, 1)
    XCTAssertNotNil(line(read(src, AXTree.Options(skeleton: true, offscreen: true)), "table"))
  }

  func testASheetWiderThanItsWindowIsReadWhole() {
    // The Save button of a sheet that reaches past the window's right edge: on screen, so listed and not counted.
    let src = FakeAX(nodes: [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: win), ["sheet", "note"]),
      "sheet": (NodeInfo(role: "AXSheet", frame: CGRect(x: -100, y: 100, width: 1000, height: 300)), ["cancel", "save"]),
      "cancel": (NodeInfo(role: "AXButton", label: "Cancel", actions: ["AXPress"], frame: CGRect(x: 700, y: 350, width: 80, height: 24)), []),
      "save": (NodeInfo(role: "AXButton", label: "Save", actions: ["AXPress"], frame: CGRect(x: 810, y: 350, width: 80, height: 24)), []),
      "note": (NodeInfo(role: "AXStaticText", label: "Past the window", frame: CGRect(x: 810, y: 500, width: 80, height: 24)), []),
    ])
    let res = read(src)
    XCTAssertEqual(line(res, "save"), "save AXButton \"Save\" press")
    XCTAssertNotNil(line(res, "cancel"))
    // What is past the window and in no sheet is out of view, as it was.
    XCTAssertNil(line(res, "note"))
    XCTAssertEqual(res.offscreen, 1)
    XCTAssertEqual(line(read(src, AXTree.Options(offscreen: true)), "save"), "save AXButton \"Save\" press")
    XCTAssertEqual(line(read(src, AXTree.Options(offscreen: true)), "note"), "note AXStaticText \"Past the window\" offscreen")
    // By its ref too, told what is above it.
    let sheet = Above(role: "AXSheet", frame: CGRect(x: -100, y: 100, width: 1000, height: 300))
    XCTAssertEqual(read(src, root: "save", above: [sheet, window], AXTree.Options(includeRoot: true)).text, "save AXButton \"Save\" press\n")
  }

  func testAReadWithNoClipHasNoViewToBeOutOf() {
    // A menu bar is read with no clip: its items report frames of their own, and nothing is left out.
    let res = AXTree.render(root: "w", source: berths(), clip: nil, maxBytes: 8192, maxDepth: 40, options: AXTree.Options()) { $0 }
    XCTAssertEqual(refs(res), ["list", "b1", "b2", "b3", "status", "add"])
    XCTAssertEqual(res.offscreen, 0)
  }
}
