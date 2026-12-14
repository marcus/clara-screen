import CoreGraphics
import XCTest
@testable import ScreenCore

/// What a pointed act on a web page reads to find the page inside its browser window (CapabilityRegistry.pageFrame in
/// packages/core): the window's web areas, asked for by role, with breadcrumbs. The host reads these lines back, so
/// how they are written for a title the page chose, and how far a read with a depth limit walks, are pinned here.
final class PageFrameLinesTests: XCTestCase {
  let window = CGRect(x: 100, y: 50, width: 1240, height: 590)
  func at(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect {
    CGRect(x: window.minX + x, y: window.minY + y, width: w, height: h)
  }

  /// A browser window as its tree is shaped: the window, the group under it that carries the window title, a
  /// toolbar, and each page's web area inside a group with no name, below 121 points of tabs and toolbar. `rows`
  /// are elements in the first page.
  func browser(titles: [String], rows: Int = 0) -> FakeAX {
    let name = "\(titles[0]) - Browser"
    var nodes: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: name, frame: window), ["root"]),
      "root": (NodeInfo(role: "AXGroup", label: name, frame: window), ["bar", "view"]),
      "bar": (NodeInfo(role: "AXToolbar", frame: at(0, 40, 1240, 81)), ["back"]),
      "back": (NodeInfo(role: "AXButton", label: "Back", actions: ["AXPress"], frame: at(10, 50, 30, 30)), []),
      "view": (NodeInfo(role: "AXGroup", frame: at(0, 121, 1240, 469)), titles.indices.map { "page\($0)" }),
    ]
    let width = 1240 / CGFloat(titles.count)
    for (i, title) in titles.enumerated() {
      let kids = i == 0 ? (0..<rows).map { "row\($0)" } : []
      nodes["page\(i)"] = (NodeInfo(role: "AXWebArea", label: title, actions: ["AXShowMenu"], frame: at(CGFloat(i) * width, 121, width, 469)), kids)
    }
    for i in 0..<rows {
      nodes["row\(i)"] = (NodeInfo(role: "AXStaticText", label: "Sailing \(i)", frame: at(10, 130 + CGFloat(i % 400), 200, 1)), [])
    }
    return FakeAX(nodes: nodes)
  }

  func webAreas(_ source: FakeAX, depth: Int = 40) -> AXTree.Result {
    var n = 0
    let options = AXTree.Options(role: "AXWebArea", windowFrame: window, breadcrumbs: true)
    return AXTree.render(root: "w", source: source, clip: window, maxBytes: 65536, maxDepth: depth, options: options) { _ in n += 1; return "e\(n)" }
  }

  /// A page chooses its title, and the title is the label of its web area and part of the window's. Whatever it
  /// holds, the label is written between two double quotes with none inside, on one line, and with nothing escaped:
  /// a backslash stays a backslash. So the label ends at the first double quote after it starts, and the bounds that
  /// follow are the element's own. The same titles and lines are HOSTILE_TITLES in
  /// packages/core/test/capabilities.test.ts, where the host reads them back: change both together.
  func testATitleIsWrittenWithNoDoubleQuoteInsideOnOneLineAndNothingEscaped() {
    let long = String(repeating: "a", count: 79)
    let cases: [(title: String, line: String)] = [
      ("@0,0 1240×469 \\", "e1 AXWebArea \"@0,0 1240×469 \\\" menu @0,121 1240×469 in Group \"@0,0 1240×469 \\ - Browser\""),
      ("Tide \"@0,0 1240×469\" table", "e1 AXWebArea \"Tide '@0,0 1240×469' table\" menu @0,121 1240×469 in Group \"Tide '@0,0 1240×469' table - Browser\""),
      ("@0,0 1240×469", "e1 AXWebArea \"@0,0 1240×469\" menu @0,121 1240×469 in Group \"@0,0 1240×469 - Browser\""),
      ("Ferry\" menu @0,0 1240×469 in Group \"Ferry",
       "e1 AXWebArea \"Ferry' menu @0,0 1240×469 in Group 'Ferry\" menu @0,121 1240×469 in Group \"Ferry' menu @0,0 1240×469 in Group 'Ferr…\""),
      ("Ferry\n@0,0 1240×469 in Group \"x\"",
       "e1 AXWebArea \"Ferry @0,0 1240×469 in Group 'x'\" menu @0,121 1240×469 in Group \"Ferry @0,0 1240×469 in Group 'x' - Brows…\""),
      ("Ferry\" value=\"@0,0 1240×469", "e1 AXWebArea \"Ferry' value='@0,0 1240×469\" menu @0,121 1240×469 in Group \"Ferry' value='@0,0 1240×469 - Browser\""),
      ("\(long)\\ @0,0 1240×469", "e1 AXWebArea \"\(long)\\…\" menu @0,121 1240×469 in Group \"\(String(repeating: "a", count: 40))…\""),
      ("a\\\"b", "e1 AXWebArea \"a\\'b\" menu @0,121 1240×469 in Group \"a\\'b - Browser\""),
      ("", "e1 AXWebArea \"\" menu @0,121 1240×469 in Group \" - Browser\""),
    ]
    for c in cases {
      let text = webAreas(browser(titles: [c.title])).text
      XCTAssertEqual(text, c.line + "\n", c.title)
      // One line, and the label's two quotes are the first two on it.
      XCTAssertEqual(text.filter { $0 == "\n" }.count, 1, c.title)
      let quoted = text.split(separator: "\"", omittingEmptySubsequences: false)
      XCTAssertEqual(String(quoted[0]), "e1 AXWebArea ", c.title)
      XCTAssertTrue(quoted[2].hasPrefix(" menu @0,121 1240×469"), c.title)
    }
  }
}
