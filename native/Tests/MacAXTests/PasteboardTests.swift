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

  /// A paste can be held between the staging of its text and the press, by what the act asks right before it
  /// presses Edit > Paste. Its press is asked with the text on the board. What it throws is thrown on, and the
  /// board holds again what it held before.
  func testAPasteHeldBeforeItsPressPutsTheBoardBack() throws {
    struct Held: Error {}
    let board = NSPasteboard.ofThisProcess()
    defer { board.releaseGlobally() }
    board.clearContents()
    board.setString("previous copy", forType: .string)
    var staged: String?, status: String?
    XCTAssertThrowsError(try AX.heldPaste("abc@example.test", on: board, restoration: { status = $0 }) {
      staged = board.string(forType: .string)
      throw Held()
    }) { XCTAssertTrue($0 is Held, "\($0)") }
    XCTAssertEqual(staged, "abc@example.test", "the press is asked with the text staged")
    XCTAssertEqual(board.string(forType: .string), "previous copy")
    XCTAssertEqual(status, "restored")
    // A press that is not held answers its path, and the board is put back as after any paste.
    XCTAssertEqual(try AX.heldPaste("abc@example.test", on: board) { "Edit > Paste" }, "Edit > Paste")
    XCTAssertEqual(board.string(forType: .string), "previous copy")
  }
}
