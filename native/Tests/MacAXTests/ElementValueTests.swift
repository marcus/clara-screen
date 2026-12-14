import ScreenCore
import XCTest
@testable import clara_screen

/// What a read of one element says about its value, when the app gave one, gave an empty one, or gave none.
final class ElementValueTests: XCTestCase {
  /// The text part of the element a ref read sends, for a value that `read` got from the app.
  private func element(secure: Bool = false, read: () -> String?) -> JSON {
    AXTree.elementText(label: "Subject", value: AX.elementValue(secure: secure, read: read), secure: secure, maxBytes: 4096)
  }

  func testAValueTheAppDidNotGiveIsLeftOutAndNotSentAsEmpty() {
    let unread = element { nil }
    XCTAssertNil(unread["value"], "a caller types into a field that reads empty, and one that could not be read is not that")
    XCTAssertNil(unread["valueTruncated"])
    XCTAssertEqual(unread["label"] as? String, "Subject")
  }

  func testAnEmptyValueIsSentAsEmpty() {
    let empty = element { "" }
    XCTAssertEqual(empty["value"] as? String, "")
    XCTAssertEqual(empty["valueTruncated"] as? Bool, false)
    XCTAssertEqual(element { "Ferry Aurora" }["value"] as? String, "Ferry Aurora")
  }

  func testAPasswordFieldIsNeverAsked() {
    let secret = element(secure: true) {
      XCTFail("a password field's value was read")
      return "tide-0412"
    }
    XCTAssertNil(secret["value"])
    XCTAssertEqual(secret["secure"] as? Bool, true)
  }
}
