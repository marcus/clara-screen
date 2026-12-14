import XCTest
@testable import ScreenCore

final class PopoverAXTests: XCTestCase {
  private struct Tree: AXSource {
    let window = CGRect(x: 100, y: 300, width: 800, height: 500)
    var popover = CGRect(x: 300, y: 50, width: 346, height: 460)
    var field = CGRect(x: 320, y: 80, width: 200, height: 30)
    func info(_ e: Int) -> NodeInfo {
      switch e {
      case 0: return NodeInfo(role: "AXWindow", frame: window)
      case 1: return NodeInfo(role: "AXSheet", frame: window)
      case 2: return NodeInfo(role: "AXPopover", frame: popover)
      case 3: return NodeInfo(role: "AXTextField", label: "Filter", frame: field)
      case 4: return NodeInfo(role: "AXTextField", label: "Sibling", frame: field)
      default: return NodeInfo(role: "AXTextField", label: "Outside", frame: CGRect(x: 710, y: 320, width: 100, height: 30))
      }
    }
    func children(_ e: Int) -> [Int] {
      [0: [1], 1: [2, 4], 2: [3, 5]][e] ?? []
    }
    func read(_ root: Int, role: String? = nil, exactName: String? = nil, skeleton: Bool = false) -> AXTree.Result {
      AXTree.render(root: root, source: self, clip: window, maxBytes: 4096, maxDepth: 40,
                    options: .init(role: role, exactName: exactName, includeRoot: root != 0, windowFrame: window, skeleton: skeleton)) { e in "r\(e)" }
    }
  }

  func testOverhangIsScopedToPopover() {
    let tree = Tree()
    for root in [0, 1, 2] {
      let result = tree.read(root, role: "textField")
      XCTAssertEqual(result.refs, 1, result.text)
      XCTAssertEqual(tree.read(root, role: "textField", exactName: "Filter").uniqueRef, "r3")
      XCTAssertTrue(result.text.contains("Filter"), result.text)
      XCTAssertTrue(result.text.contains("@220,-220"), result.text)
      XCTAssertFalse(result.truncated)
    }
    let full = tree.read(0)
    XCTAssertTrue(full.text.contains("r3 AXTextField"), full.text)
    XCTAssertFalse(full.text.contains("Sibling"), full.text)
    XCTAssertFalse(full.text.contains("Outside"), full.text)
    let skeleton = tree.read(0, skeleton: true)
    XCTAssertTrue(skeleton.text.contains("r2 AXPopover \"\" @200,-250 346×460 (1 elements, 1 actionable)"), skeleton.text)
  }

  func testFieldRefRetainsOwnerAndLocalCoordinates() throws {
    let tree = Tree()
    let host = WindowInfo(id: 7, pid: 42, bundle: "test", app: "Test", frame: tree.window)
    let refs = RefTable<Int>()
    let result = AXTree.render(root: 0, source: tree, clip: host.frame, maxBytes: 4096, maxDepth: 40,
                               options: .init(role: "textField", exactName: "Filter")) {
      refs.ref(for: $0, window: host.id, info: $1)
    }
    let ref = try XCTUnwrap(result.uniqueRef)
    XCTAssertThrowsError(try refs.resolve(ref, window: 8))
    let field = try refs.resolve(ref, window: host.id)
    func clip(owned: Bool) -> CGRect {
      AXTree.scopedClip(root: field, window: host, parent: { [3: 2, 2: 1, 1: 0][$0] },
                        role: { (tree.info($0).role, "") }, frame: { tree.info($0).frame }, belongs: { _ in owned })
    }
    XCTAssertEqual(clip(owned: false), host.frame)
    let scoped = AXTree.render(root: field, source: tree, clip: clip(owned: true), maxBytes: 4096, maxDepth: 40,
                               options: .init(includeRoot: true, windowFrame: host.frame)) {
      refs.ref(for: $0, window: host.id, info: $1)
    }
    XCTAssertTrue(scoped.text.contains("\(ref) AXTextField \"Filter\" @220,-220"), scoped.text)
  }

  func testDetachedPopoverAndCyclicParentsStayClipped() {
    var tree = Tree()
    tree.popover.origin.y -= 500
    tree.field.origin.y -= 500
    XCTAssertEqual(tree.read(0, role: "textField").refs, 0)
    XCTAssertFalse(tree.read(0, skeleton: true).text.contains("AXPopover"))
    let host = WindowInfo(id: 7, pid: 42, bundle: "test", app: "Test", frame: tree.window)
    var reads = 0
    let clip = AXTree.scopedClip(root: 3, window: host, parent: { reads += 1; return 7 - $0 },
                                 role: { _ in ("AXGroup", "") }, frame: { _ in nil }, belongs: { _ in true })
    XCTAssertEqual(clip, host.frame)
    XCTAssertEqual(reads, 2)
  }
}
