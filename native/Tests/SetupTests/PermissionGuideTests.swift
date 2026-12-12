import AppKit
import XCTest
import ScreenCore
@testable import clara_screen

final class PermissionGuideTests: XCTestCase {
  @MainActor func testFirstDragProvidesAppFileURL() throws {
    _ = NSApplication.shared
    let source = AppDragView()
    XCTAssertTrue(source.acceptsFirstMouse(for: nil))
    let bundle = Bundle.main.bundleURL
    let item = source.draggingItem(at: NSPoint(x: 50, y: 40))
    let writer = try XCTUnwrap(item.item as? NSURL)
    XCTAssertEqual(writer as URL, bundle)
    XCTAssertEqual(item.draggingFrame.midX, 50)
    XCTAssertEqual(item.draggingFrame.midY, 40)
    let pasteboard = NSPasteboard.withUniqueName()
    defer { pasteboard.releaseGlobally() }
    XCTAssertTrue(writer.writableTypes(for: pasteboard).contains(.fileURL))
    XCTAssertEqual(writer.pasteboardPropertyList(forType: .fileURL) as? String, bundle.absoluteString)
  }

  @MainActor func testGuideFitsAndReceivesTheFirstPressAcrossTheTile() throws {
    _ = NSApplication.shared
    let watch = GrantWatch { (false, false) }
    let controller = SetupController(watch: watch, checkAtLaunch: false, explicitSetup: false)
    func source(in view: NSView) -> AppDragView? {
      if let drag = view as? AppDragView { return drag }
      return view.subviews.lazy.compactMap { source(in: $0) }.first
    }
    for permission in SetupPermission.allCases {
      let panel = controller.permissionGuidePanel(permission)
      defer { panel.close() }
      XCTAssertTrue(panel.styleMask.contains(.nonactivatingPanel))
      let content = try XCTUnwrap(panel.contentView)
      content.layoutSubtreeIfNeeded()
      let tile = try XCTUnwrap(source(in: content))
      let frame = tile.convert(tile.bounds, to: content)
      XCTAssertTrue(content.bounds.contains(frame))
      XCTAssertGreaterThan(frame.width, 200)
      XCTAssertGreaterThanOrEqual(frame.height, 44)
      for x in [frame.minX + 20, frame.maxX - 20] {
        let point = content.convert(NSPoint(x: x, y: frame.midY), to: content.superview)
        XCTAssertTrue(content.hitTest(point) === tile)
      }
    }
  }
}
