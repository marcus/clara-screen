import AppKit
import XCTest
@testable import clara_screen

extension NSPasteboard {
  /// A board of this test process alone. `withUniqueName()` names a board after a clock, so two test processes that
  /// ask in the same moment get one name, and with it one board: each then sees the other's writes as a change by
  /// another app. This name holds the process id and a UUID.
  static func ofThisProcess() -> NSPasteboard {
    NSPasteboard(name: NSPasteboard.Name("clara-screen-tests.\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString)"))
  }
}

final class PasteboardTests: XCTestCase {
  // Test runs that go at once must not meet on a board. The name of a test's board holds its process, and no two
  // boards of one process have one name.
  func testATestBoardIsNamedAfterItsProcess() {
    let one = NSPasteboard.ofThisProcess(), other = NSPasteboard.ofThisProcess()
    defer { one.releaseGlobally(); other.releaseGlobally() }
    XCTAssertTrue(one.name.rawValue.contains(".\(ProcessInfo.processInfo.processIdentifier)."), one.name.rawValue)
    XCTAssertNotEqual(one.name, other.name)
    one.clearContents()
    XCTAssertTrue(one.setString("one", forType: .string))
    XCTAssertNil(other.string(forType: .string))
  }

  func testEmptyPasteboardIsClearedAfterPasteOrDisabledMenu() {
    // A nil path means Edit > Paste was still disabled after staging the text.
    for path: String? in ["Edit > Paste", nil] {
      let board = NSPasteboard.ofThisProcess()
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
      XCTAssertTrue(board.pasteboardItems?.isEmpty ?? true)
      XCTAssertNil(board.string(forType: .string))
    }
  }

  func testCleanupRestoresPreviousContents() {
    let board = NSPasteboard.ofThisProcess()
    defer { board.releaseGlobally() }
    board.clearContents()
    board.setString("previous copy", forType: .string)
    _ = AX.pasteText("abc@example.test", on: board) { "Edit > Paste" }
    XCTAssertEqual(board.string(forType: .string), "previous copy")
  }

  func testCleanupPreservesANewerCopy() {
    let board = NSPasteboard.ofThisProcess()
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
