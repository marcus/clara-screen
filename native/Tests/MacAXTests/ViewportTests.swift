import XCTest
@testable import clara_screen

final class ViewportTests: XCTestCase {
  func testMenuBarRefStaysUnclipped() {
    let window = CGRect(x: 100, y: 300, width: 800, height: 500)
    // Menu-bar reads start with no clip, even on ordinary app windows.
    XCTAssertNil(Helper.axViewport(clip: nil, ref: "e4", systemChrome: false) {
      XCTFail("A menu-bar ref must not walk the app window's ancestors")
      return window
    })
    let popover = CGRect(x: 300, y: 50, width: 346, height: 460)
    XCTAssertEqual(Helper.axViewport(clip: window, ref: "e4", systemChrome: false) { popover }, popover)
    XCTAssertEqual(Helper.axViewport(clip: window, ref: nil, systemChrome: false) { popover }, window)
    XCTAssertEqual(Helper.axViewport(clip: window, ref: "e4", systemChrome: true) { popover }, window)
  }
}
