import AppKit
import XCTest
@testable import clara_screen

final class PasteboardTests: XCTestCase {
  func testEmptyPasteboardIsClearedAfterPasteOrDisabledMenu() {
    // A nil path means Edit > Paste was still disabled after staging the text.
    for path: String? in ["Edit > Paste", nil] {
      let board = NSPasteboard.withUniqueName()
      defer { board.releaseGlobally() }
      board.clearContents()
      let text = "abc@example.test"
      var attempted = false
      let result = AX.pasteText(text, on: board) {
        attempted = true
        XCTAssertEqual(board.string(forType: .string), text)
        return path
      }
      XCTAssertTrue(attempted)
      XCTAssertEqual(result, path)
      XCTAssertTrue(board.settledItems()?.isEmpty ?? true)
      XCTAssertNil(board.string(forType: .string))
    }
  }

  func testCleanupRestoresPreviousContents() {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    board.setString("previous copy", forType: .string)
    _ = AX.pasteText("abc@example.test", on: board) { "Edit > Paste" }
    XCTAssertEqual(board.settledString("previous copy"), "previous copy")
  }

  func testCleanupPreservesANewerCopy() {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    _ = AX.pasteText("abc@example.test", on: board) {
      board.clearContents()
      board.setString("new copy", forType: .string)
      return nil
    }
    XCTAssertEqual(board.string(forType: .string), "new copy")
  }
}
