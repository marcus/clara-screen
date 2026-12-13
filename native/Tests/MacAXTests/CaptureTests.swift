import ScreenCaptureKit
import XCTest
@testable import clara_screen

final class CaptureTests: XCTestCase {
  func testOnlyTheSheetDisablesWindowCompositing() {
    guard #available(macOS 14.2, *) else { return }
    let sheet = Capture.configuration(width: 800, height: 651, source: nil, isolate: true)
    XCTAssertFalse(sheet.includeChildWindows)
    XCTAssertEqual(sheet.width, 800)
    XCTAssertEqual(sheet.height, 651)
    let parent = Capture.configuration(width: 800, height: 559, source: nil, isolate: false)
    XCTAssertTrue(parent.includeChildWindows)
  }
}
