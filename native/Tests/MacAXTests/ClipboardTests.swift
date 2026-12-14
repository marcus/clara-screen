import AppKit
import ApplicationServices
import XCTest
@testable import clara_screen

final class ClipboardTests: XCTestCase {
  private func withBoard(_ body: (NSPasteboard) throws -> Void) rethrows {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    board.clearContents()
    try body(board)
  }

  private func seed(_ board: NSPasteboard) {
    // AppKit synthesizes plain-text flavors when writing RTF. Seed the
    // exact representations a rich-only source can put on the pasteboard.
    var ref: Pasteboard?
    XCTAssertEqual(PasteboardCreate(board.name.rawValue as CFString, &ref), noErr)
    guard let ref else { return XCTFail() }
    XCTAssertEqual(PasteboardClear(ref), noErr)
    func put(_ id: Int, _ type: NSPasteboard.PasteboardType, _ data: [UInt8]) {
      XCTAssertEqual(PasteboardPutItemFlavor(ref, PasteboardItemID(bitPattern: id)!,
                                             type.rawValue as CFString, Data(data) as CFData, []), noErr)
    }
    put(1, .rtf, [1, 2])
    put(1, .html, [3, 4])
    put(2, .png, [5, 6])
  }

  private func checkSeed(_ board: NSPasteboard) throws {
    let items = try XCTUnwrap(board.pasteboardItems)
    XCTAssertEqual(items.count, 2)
    XCTAssertEqual(items.first?.types, [.rtf, .html])
    XCTAssertEqual(items.first?.data(forType: .rtf), Data([1, 2]))
    XCTAssertEqual(items.first?.data(forType: .html), Data([3, 4]))
    XCTAssertEqual(items.last?.types, [.png])
    XCTAssertEqual(items.last?.data(forType: .png), Data([5, 6]))
  }

  func testPlainTextAndOptionalTypes() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      seed(board)
      let rich = try clipboard.read(includeTypes: true).get()
      XCTAssertNil(rich.text)
      XCTAssertTrue(rich.types?.contains(NSPasteboard.PasteboardType.png.rawValue) == true)
      try clipboard.write("sample 🌱").get()
      XCTAssertEqual(try clipboard.read().get().text, "sample 🌱")
      XCTAssertNil(try clipboard.read().get().types)
      XCTAssertTrue(try clipboard.read(includeTypes: true).get().types?.contains(
        NSPasteboard.PasteboardType.string.rawValue) == true)
    }
  }

  func testCopyCanAdvanceSeveralCountsAndRestoresEveryRepresentation() throws {
    try withBoard { board in
      seed(board)
      try checkSeed(board)
      var calls = 0
      let result = Clipboard(on: board).copy(includeTypes: true) {
        calls += 1
        board.clearContents()
        board.clearContents()
        XCTAssertTrue(board.setString("copy", forType: .string))
      }
      XCTAssertEqual(calls, 1)
      let content = try result.get()
      XCTAssertEqual(content.text, "copy")
      XCTAssertNotNil(content.types)
      XCTAssertEqual(content.restoration, .restored)
      try checkSeed(board)
      _ = AX.pasteText("temporary", on: board) { nil }
      try checkSeed(board)
    }
  }

  func testDelayedCopyIsObservedWithoutResending() throws {
    try withBoard { board in
      var calls = 0
      var pauses = 0
      let clipboard = Clipboard(on: board, pause: {
        pauses += 1
        if pauses == 1 {
          board.clearContents()
          board.setString("delayed", forType: .string)
        }
      })
      let result = try clipboard.copy { calls += 1 }.get()
      XCTAssertEqual(result.text, "delayed")
      XCTAssertEqual(result.restoration, .restored)
      XCTAssertEqual(calls, 1)
      XCTAssertTrue(board.pasteboardItems?.isEmpty == true)
    }
  }

  func testFailedDeliveryCannotClaimAConcurrentWrite() {
    enum Synthetic: Error { case refused }
    withBoard { board in
      let result = Clipboard(on: board).copy {
        board.clearContents()
        board.setString("later", forType: .string)
        throw Synthetic.refused
      }
      guard case .failure(let failure) = result else { return XCTFail() }
      XCTAssertEqual(failure.code, .sendFailed)
      XCTAssertEqual(failure.restoration, .skippedChanged)
      XCTAssertEqual(board.string(forType: .string), "later")
    }
  }

  func testPasteReportsSkippedCleanupAndSharesTheGate() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      let result = try clipboard.paste("temporary") {
        guard case .failure(let busy) = clipboard.write("nested") else { XCTFail(); return nil }
        XCTAssertEqual(busy.code, .busy)
        board.clearContents()
        board.setString("later", forType: .string)
        return nil
      }.get()
      XCTAssertEqual(result.restoration, .skippedChanged)
      XCTAssertNil(result.path)
      XCTAssertEqual(board.string(forType: .string), "later")
    }
  }

  func testTimeoutDoesNotReturnOrRewriteOldText() {
    withBoard { board in
      board.setString("old", forType: .string)
      let count = board.changeCount
      var calls = 0
      let result = Clipboard(on: board).copy(timeoutMs: 0) { calls += 1 }
      XCTAssertEqual(calls, 1)
      guard case .failure(let failure) = result else { return XCTFail() }
      XCTAssertEqual(failure.code, .timeout)
      XCTAssertEqual(failure.restoration, .unchanged)
      XCTAssertEqual(board.changeCount, count)
    }
  }

  func testReadFailureStillRestoresEmptyBoard() {
    withBoard { board in
      let result = Clipboard(on: board, maxBytes: 2).copy {
        board.clearContents()
        board.setString("🌱", forType: .string)
      }
      guard case .failure(let failure) = result else { return XCTFail() }
      XCTAssertEqual(failure.code, .tooLarge)
      XCTAssertEqual(failure.restoration, .restored)
      XCTAssertTrue(board.pasteboardItems?.isEmpty == true)
    }
  }

  func testSnapshotBudgetIsAggregateAndCheckedBeforeSending() throws {
    try withBoard { board in
      seed(board)
      let count = board.changeCount
      let clipboard = Clipboard(on: board, maxBytes: 5)
      let result = clipboard.copy { XCTFail("sent Copy") }
      guard case .failure(let failure) = result else { return XCTFail() }
      XCTAssertEqual(failure.code, .tooLarge)
      XCTAssertEqual(failure.restoration, .unchanged)
      XCTAssertThrowsError(try clipboard.write("🌱🌱").get())
      XCTAssertEqual(board.changeCount, count)
      try checkSeed(board)
    }
  }

  func testSecondObservedChangeIsNeverReadOrRestoredOver() {
    withBoard { board in
      let clipboard = Clipboard(on: board, pause: {
        board.clearContents()
        board.setString("later", forType: .string)
      })
      let result = clipboard.copy {
        board.clearContents()
        board.setString("first", forType: .string)
      }
      guard case .failure(let failure) = result else { return XCTFail() }
      XCTAssertEqual(failure.code, .changed)
      XCTAssertEqual(failure.restoration, .skippedChanged)
      XCTAssertEqual(board.string(forType: .string), "later")
    }
  }

  func testThrowIsRedactedAndNestedAccessFailsWithoutBlocking() throws {
    enum Synthetic: Error { case refused(String) }
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      var calls = 0
      let result = clipboard.copy {
        calls += 1
        XCTAssertNil(AX.pasteText("nested", on: board) { XCTFail(); return nil })
        guard case .failure(let busy) = Clipboard(on: board).read() else { return XCTFail() }
        XCTAssertEqual(busy.code, .busy)
        throw Synthetic.refused("sensitive")
      }
      XCTAssertEqual(calls, 1)
      guard case .failure(let failure) = result else { return XCTFail() }
      XCTAssertEqual(failure.code, .sendFailed)
      XCTAssertEqual(failure.restoration, .unchanged)
      XCTAssertFalse(String(describing: failure).contains("sensitive"))
      try clipboard.write("available").get()
    }
  }
}
