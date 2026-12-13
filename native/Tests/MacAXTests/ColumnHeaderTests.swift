import ScreenCore
import XCTest
@testable import clara_screen

final class ColumnHeaderTests: XCTestCase {
  func testUnknownSortDirectionNeedsIndependentHeaderEvidence() {
    let unknown = "AXUnknownSortDirection"
    let button: ColumnHeaderState<String>? = MacPlatform.classifyHeader(direction: unknown) { nil }
    XCTAssertNil(button, "WebKit also exposes this value on ordinary AXButtons")

    let sampled = ColumnHeaderState(rows: ["a", "b"])
    XCTAssertEqual(MacPlatform.classifyHeader(direction: unknown) { sampled },
                   ColumnHeaderState(direction: unknown, rows: sampled.rows))
    let header: ColumnHeaderState<String>? = MacPlatform.classifyHeader(direction: unknown) { ColumnHeaderState() }
    XCTAssertEqual(header?.direction, unknown)
  }

  func testSortedDirectionsIdentifyHeadersWithoutStructuralReads() {
    for direction in ["AXAscendingSortDirection", "AXDescendingSortDirection"] {
      let header: ColumnHeaderState<String>? = MacPlatform.classifyHeader(direction: direction) {
        XCTFail("Unexpected ancestor lookup")
        return nil
      }
      XCTAssertEqual(header?.direction, direction)
    }
  }
}
