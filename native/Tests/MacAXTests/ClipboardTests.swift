import ScreenCore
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
    // Written past AppKit, which hears of it a moment late: let it see both items before a test reads the board.
    let deadline = Date().addingTimeInterval(2)
    while board.pasteboardItems?.count != 2, Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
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

  // A restore goes through Pasteboard Manager, and AppKit hears of that a moment late. Until it has, the next
  // operation reads the board as it was staged. When restore returns before then, the second of these two fails
  // within a few rounds and the first in most runs.
  func testPastesBackToBackKeepTheOwnersText() throws {
    continueAfterFailure = false
    try withBoard { board in
      board.setString("the owner's text", forType: .string)
      let clipboard = Clipboard(on: board)
      for round in 0..<300 {
        let paste = try clipboard.paste("staged \(round)") { nil }.get()
        XCTAssertEqual(paste.restoration, .restored, "round \(round)")
      }
      XCTAssertEqual(board.string(forType: .string), "the owner's text")
    }
  }

  func testAppKitHasSeenARestoreWhenItReturns() throws {
    continueAfterFailure = false
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      for round in 0..<200 {
        var staged = 0
        let paste = try clipboard.paste("staged \(round)") { staged = board.changeCount; return nil }.get()
        XCTAssertEqual(paste.restoration, .restored, "round \(round)")
        XCTAssertNotEqual(board.changeCount, staged, "round \(round): AppKit still shows the staged board")
        XCTAssertTrue(board.pasteboardItems?.isEmpty == true, "round \(round): the board was empty before the paste")
      }
    }
  }

  // The count AppKit reports moves when a restore clears the board, and the items go back after that. A read of
  // the board in between (another request's thread can make one) leaves AppKit holding the part that was back by
  // then, at the new count. When restore returns on the count alone, the next paste saves that part as the owner's
  // and the owner loses the rest for good: this fails in the first rounds.
  func testAReadInsideARestoreDoesNotCostTheOwnerAnItem() throws {
    continueAfterFailure = false
    try withBoard { board in
      seed(board)
      var puts = 0
      let clipboard = Clipboard(on: board, afterPut: {
        puts += 1
        if puts == 1 { _ = board.types }
      })
      for round in 0..<60 {
        puts = 0
        let paste = try clipboard.paste("staged \(round)") { nil }.get()
        XCTAssertEqual(paste.restoration, .restored, "round \(round)")
        XCTAssertEqual(board.pasteboardItems?.map(\.types), [[.rtf, .html], [.png]], "round \(round)")
      }
      try checkSeed(board)
    }
  }

  // Once the restore has put everything back, someone else may write the board before AppKit has shown it. What
  // AppKit shows from then on is theirs, so a restore that kept waiting for its own items would wait its whole
  // quarter second for nothing, on every such paste: these take about that long each when it does.
  func testAWriteByAnotherRightAfterARestoreDoesNotHoldThePasteUp() throws {
    continueAfterFailure = false
    try withBoard { board in
      seed(board)
      var calls = 0
      let clipboard = Clipboard(on: board, afterPut: {
        calls += 1
        guard calls == 4 else { return }   // three representations went back; the fourth call is "all back"
        board.clearContents()
        board.setString("another's", forType: .string)
      })
      let clock = ContinuousClock()
      for round in 0..<8 {
        calls = 0
        seed(board)
        var restoration: Clipboard.Restoration?
        let took = try clock.measure { restoration = try clipboard.paste("staged \(round)") { nil }.get().restoration }
        XCTAssertEqual(restoration, .restored, "round \(round)")
        XCTAssertEqual(board.string(forType: .string), "another's", "round \(round): the later write stands")
        XCTAssertLessThan(took, .milliseconds(150), "round \(round): waited for items that could not come back")
      }
    }
  }

  // AppKit's pasteboard is not built for two threads. Every act reads the board's change count before and after,
  // on its own request thread, while another request may be pasting. Without one lock around every use of the
  // board this crashes inside AppKit within a few hundred pastes.
  func testAnActOnAnotherThreadDoesNotCrashAPaste() {
    withBoard { board in
      board.setString("the owner's text", forType: .string)
      let clipboard = Clipboard(on: board)
      let pasting = NSLock()
      pasting.lock()
      let readerDone = DispatchSemaphore(value: 0)
      Thread.detachNewThread {
        while !pasting.try() { _ = try? clipboard.trackingChanges { [:] } }
        pasting.unlock()
        readerDone.signal()
      }
      var notRestored = 0
      for round in 0..<600 where (try? clipboard.paste("staged \(round)") { nil }.get())?.restoration != .restored {
        notRestored += 1
      }
      pasting.unlock()
      readerDone.wait()
      XCTAssertEqual(notRestored, 0)
      XCTAssertEqual(board.string(forType: .string), "the owner's text")
    }
  }

  /// Holds the board on another thread until the returned closure is called (three seconds at most, so a test
  /// that waits for it fails instead of hanging), as an operation does while it saves a large board or one whose
  /// owner supplies its data late.
  private func holdBoard() -> () -> Void {
    let held = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0), done = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
      Clipboard.onBoard {
        held.signal()
        _ = release.wait(timeout: .now() + 3)
      }
      done.signal()
    }
    held.wait()
    return {
      release.signal()
      done.wait()
    }
  }

  // The count around an act is read for a flag. No act waits for another caller's clipboard to report a flag.
  func testAnActDoesNotWaitForAnotherCallersClipboard() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      let letGo = holdBoard()
      defer { letGo() }
      let start = Date()
      let result = try clipboard.trackingChanges { [:] }
      XCTAssertLessThan(Date().timeIntervalSince(start), 1)
      XCTAssertNil(result["clipboard_changed"])
    }
  }

  // An act that pasted says so, also when the board is held by then and the count cannot be read.
  func testAnActReportsItsOwnPasteWhenItCannotLookAtTheCount() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      var letGo: (() -> Void)?
      defer { letGo?() }
      let result = try clipboard.trackingChanges {
        _ = try clipboard.paste("fixture") { nil }.get()
        letGo = self.holdBoard()
        return [:]
      }
      XCTAssertEqual(result["clipboard_changed"] as? Bool, true)
    }
  }

  // A section that reads late data can hold the board for seconds. Once it has outlasted a moment, nothing queues
  // behind it: twenty acts beside it take no time at all, where each used to wait a moment. An act that could not
  // look at the count before its work does not look again after it, so it waited once.
  func testAnActDoesNotQueueBehindALongClipboardOperation() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      let letGo = holdBoard()
      defer { letGo() }
      Thread.sleep(forTimeInterval: Clipboard.moment * 2)
      let start = Date()
      for _ in 0..<20 { XCTAssertNil(try clipboard.trackingChanges { [:] }["clipboard_changed"]) }
      XCTAssertLessThan(Date().timeIntervalSince(start), Clipboard.moment * 4)
    }
  }

  // The thread that holds a long section is not behind it. Its own look at the board gets in, where it was turned
  // away like everyone else's once the section was a moment old.
  func testTheHolderOfALongSectionIsNotTurnedAway() {
    let inside: Int? = Clipboard.onBoard {
      Thread.sleep(forTimeInterval: Clipboard.moment * 1.5)
      return Clipboard.onBoardIfFree { 1 }
    }
    XCTAssertEqual(inside, 1)
  }

  // Another process writes the board in two steps: it clears it, and then it puts what was copied. A paste that
  // saved the board between the two took the empty board for the owner's and put that back over the copy. Here the
  // second step comes while the paste waits for it, or at the latest while it pastes.
  func testAPasteThatStartsWhileAnotherIsStillWritingKeepsWhatWasCopied() throws {
    try withBoard { board in
      var copied = 0, put = true
      let finish = {
        guard !put else { return }
        put = true
        XCTAssertTrue(board.setString("copied \(copied)", forType: .string))
      }
      let clipboard = Clipboard(on: board, whileEmpty: finish)
      // Twice: on a board this process has not written, and on one that its own restore left a moment ago. That
      // restore owns the board until the other's clear, and no longer.
      for round in 1...2 {
        board.clearContents()   // the other's first step
        (copied, put) = (round, false)
        let paste = try clipboard.paste("staged \(round)") {
          XCTAssertTrue(put, "the copy must finish before the paste stages text, round \(round)")
          finish()
          return nil
        }.get()
        XCTAssertEqual(paste.restoration, .restored, "round \(round)")
        XCTAssertEqual(board.string(forType: .string), "copied \(round)", "round \(round)")
      }
    }
  }

  // A board that holds nothing and gets nothing is empty, and is saved as that after a moment. The next paste does
  // not wait again: the board is as this process's own restore left it, so nobody is in the middle of writing it.
  func testABoardThatStaysEmptyIsWaitedForAMomentAndOnce() throws {
    try withBoard { board in
      var waits = 0
      let clipboard = Clipboard(on: board, whileEmpty: {
        waits += 1
        Thread.sleep(forTimeInterval: Clipboard.moment / 5)
      })
      XCTAssertEqual(try clipboard.paste("staged") { nil }.get().restoration, .restored)
      XCTAssertTrue(board.pasteboardItems?.isEmpty == true)
      XCTAssertGreaterThanOrEqual(waits, 1, "a board with nothing on it gets a second look")
      XCTAssertLessThanOrEqual(waits, 6, "and looks for a moment at most")
      let first = waits
      XCTAssertEqual(try clipboard.paste("again") { nil }.get().restoration, .restored)
      XCTAssertEqual(waits, first, "nobody has cleared the board since this process restored it")
      XCTAssertTrue(board.pasteboardItems?.isEmpty == true)
    }
  }

  // A fresh clear can look identical to our empty restore. The next paste must give the writer a turn.
  func testClearAfterEmptyRestoreWaitsForTheNextCopy() throws {
    try withBoard { board in
      var copying = false
      let clipboard = Clipboard(on: board, whileEmpty: {
        if copying {
          copying = false
          XCTAssertTrue(board.setString("new copy", forType: .string))
        } else {
          Thread.sleep(forTimeInterval: 0.001)
        }
      })
      XCTAssertEqual(try clipboard.paste("first") { nil }.get().restoration, .restored)
      board.clearContents()
      copying = true
      let result = try clipboard.paste("second") {
        XCTAssertFalse(copying)
        return nil
      }.get()
      XCTAssertEqual(result.restoration, .restored)
      XCTAssertEqual(board.string(forType: .string), "new copy")
    }
  }

  // A Copy that this thread sent changed the board. When it is not put back (the board changed again), the act
  // still says so, also when the count cannot be read by then.
  func testAnActReportsItsOwnCopyWhenItCannotLookAtTheCount() throws {
    try withBoard { board in
      var pauses = 0
      let clipboard = Clipboard(on: board, pause: {
        pauses += 1
        if pauses == 1 { board.clearContents(); board.setString("another's", forType: .string) }
      })
      var letGo: (() -> Void)?
      defer { letGo?() }
      let result = try clipboard.trackingChanges {
        let copy = clipboard.copy { board.clearContents(); board.setString("copied", forType: .string) }
        guard case .failure(let failure) = copy else { XCTFail("the board changed again, so the copy is not read"); return [:] }
        XCTAssertEqual(failure.restoration, .skippedChanged)
        letGo = self.holdBoard()
        return [:]
      }
      XCTAssertEqual(result["clipboard_changed"] as? Bool, true)
    }
  }

  // AppKit writes the general pasteboard for a Copy in this app's own windows, on the main thread. It takes the
  // board like every other use, and does not wait for an agent's operation.
  func testACopyInThisAppsWindowsTakesTheBoard() throws {
    var sent = 0
    let send = { sent += 1; return true }
    let letGo = holdBoard()
    let start = Date()
    XCTAssertFalse(Clipboard.copySelection(send))
    XCTAssertEqual(sent, 0, "nothing reaches AppKit while another thread is on the board")
    XCTAssertLessThan(Date().timeIntervalSince(start), 1)
    letGo()
    XCTAssertTrue(Clipboard.copySelection(send))
    XCTAssertEqual(sent, 1)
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

extension ClipboardTests {
  func testCopyWireSendsOnlyOneFixedShortcutAndRestores() throws {
    try withBoard { board in
      seed(board)
      let clipboard = Clipboard(on: board)
      var sends = 0
      let result = try clipboard.handle(Request(["action": "copy", "window": 8, "lease": "test", "include_types": true,
                                                 "generation": 3, "expected_facts": ["title": "Scratch"]])) { act in
        sends += 1
        XCTAssertEqual(act.generation, 3)
        XCTAssertEqual(act.expectedFacts?["title"] as? String, "Scratch")
        XCTAssertEqual(act.window, 8)
        XCTAssertEqual(act.lease, "test")
        XCTAssertEqual(act.keys, [try Keys.parseCombo("cmd+c")])
        XCTAssertEqual(act.method, .auto)
        board.clearContents()
        XCTAssertTrue(board.setString("selection", forType: .string))
      }
      XCTAssertEqual(sends, 1)
      XCTAssertEqual(result["text"] as? String, "selection")
      XCTAssertEqual(result["restoration"] as? String, "restored")
      XCTAssertNotNil(result["types"])
      try checkSeed(board)
    }
  }

  func testWireFailureHidesTextAndReportsChange() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      let request = Request(["action": "copy", "window": 8, "lease": "test"])
      XCTAssertThrowsError(try clipboard.handle(request) { _ in
        board.clearContents()
        throw ScreenError(.failed, "private selection")
      }) { error in
        let failure = error as? ScreenError
        XCTAssertEqual(failure?.retryable, false)
        XCTAssertEqual(failure?.extra["restoration"] as? String, "skippedChanged")
        XCTAssertEqual(failure?.extra["clipboard_changed"] as? Bool, true)
        XCTAssertFalse(String(describing: error).contains("private selection"))
      }
    }
  }

  func testActChangeIncludesRestoredPasteAndFailures() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      let result = try clipboard.trackingChanges {
        _ = try clipboard.paste("fixture") { "Paste" }.get()
        return [:]
      }
      XCTAssertEqual(result["clipboard_changed"] as? Bool, true)
      XCTAssertThrowsError(try clipboard.trackingChanges {
        board.clearContents()
        throw ScreenError(.failed)
      }) { XCTAssertEqual(($0 as? ScreenError)?.extra["clipboard_changed"] as? Bool, true) }
    }
  }

  func testPasteFallbackReportsRestorationEvenWhenMenuStaysDisabled() {
    withBoard { board in
      var status: String?
      let path = AX.pasteText("temporary", on: board, restoration: { status = $0 }) {
        board.clearContents()
        board.setString("newer", forType: .string)
        return nil
      }
      XCTAssertNil(path)
      XCTAssertEqual(status, "skippedChanged")
      XCTAssertEqual(board.string(forType: .string), "newer")
    }
  }

  func testReadWriteWireUsesOnlyTextAndRequestedTypes() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      let write = try clipboard.handle(Request(["action": "write", "text": "sample"])) { _ in XCTFail() }
      XCTAssertEqual(write["restoration"] as? String, "notRequested")
      XCTAssertNil(write["text"])
      let read = try clipboard.handle(Request(["action": "read"])) { _ in XCTFail() }
      XCTAssertEqual(read["text"] as? String, "sample")
      XCTAssertNil(read["types"])
      XCTAssertNil(read["clipboard_changed"])
      let typed = try clipboard.handle(Request(["action": "read", "include_types": true])) { _ in XCTFail() }
      XCTAssertTrue((typed["types"] as? [String])?.contains(NSPasteboard.PasteboardType.string.rawValue) == true)
      XCTAssertThrowsError(try clipboard.handle(Request(["action": "copy", "window": 8])) { _ in XCTFail() })
    }
  }
}
