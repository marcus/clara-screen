import XCTest
import ScreenCore

final class PopoverCaptureTests: XCTestCase {
  private let parent = WindowInfo(id: 1, pid: 7, bundle: "", app: "Test", title: "Document",
                                  frame: CGRect(x: -1200, y: 180, width: 1060, height: 740))
  private let sheet = CGRect(x: -954, y: 250, width: 568, height: 462)
  private let popover = WindowInfo(id: 3, pid: 7, bundle: "", app: "Test",
                                   frame: CGRect(x: -716, y: 60, width: 346, height: 460))

  func testProtrudingPopoverDespiteExactContentAndNonSheetRole() {
    XCTAssertEqual(Shot.windowFit(content: popover.frame, window: popover.frame, scale: 2), .exact)
    XCTAssertTrue(Shot.isolateSheet(window: popover, behind: [sheet, parent.frame]) { false })
    XCTAssertTrue(Shot.isolateSheet(window: popover, behind: [parent.frame]) { nil })
  }

  func testParentAndSheetExcludeProtrudingChildEvenWhenFilterClaimsExact() {
    let panel = WindowInfo(id: 2, pid: 7, bundle: "", app: "Test", frame: sheet)
    for target in [parent, panel] {
      XCTAssertEqual(Shot.windowFit(content: target.frame, window: target.frame, scale: 2), .exact)
      XCTAssertTrue(Shot.isolateSheet(window: target, behind: [], untitledAbove: [popover.frame]) { false })
    }
  }

  func testIsolatedWindowDoesNotApplyGroupOffsetToLocalRegion() {
    let group = parent.frame.union(popover.frame)
    XCTAssertEqual(Shot.windowFit(content: group, window: parent.frame, scale: 1),
                   .crop(CGRect(x: 0, y: 120, width: 1060, height: 740)))
    for target in [parent, popover] {
      XCTAssertEqual(Shot.windowFit(content: group, window: target.frame, scale: 1, isolated: true), .exact)
    }
  }

  func testProtrudingControlMapsOnlyThroughPopoverCrop() throws {
    let control = CGRect(x: 40, y: 20, width: 90, height: 28)
    let crop = try XCTUnwrap(Shot.cropPlan(rect: control, window: popover.frame, captured: popover.frame,
                                         imageSize: (692, 920)))
    XCTAssertEqual(crop.pixels, CGRect(x: 80, y: 40, width: 180, height: 56))
    XCTAssertEqual(crop.global, CGRect(x: -676, y: 80, width: 90, height: 28))
    let inParent = crop.global.offsetBy(dx: -parent.frame.minX, dy: -parent.frame.minY)
    XCTAssertNil(Shot.cropPlan(rect: inParent, window: parent.frame, captured: parent.frame, imageSize: (2120, 1480)))
  }

  func testOrdinaryWindowsAndChromeKeepCompositing() {
    let beside = popover.frame.offsetBy(dx: 0, dy: -popover.frame.height)
    XCTAssertFalse(Shot.isolateSheet(window: parent, behind: [], untitledAbove: [sheet, beside]) { nil })
    XCTAssertFalse(Shot.isolateSheet(window: parent, behind: [popover.frame]) { false })
    var menu = popover
    menu.systemChrome = true
    XCTAssertFalse(Shot.isolateSheet(window: menu, behind: [parent.frame]) { XCTFail(); return nil })
  }
}
