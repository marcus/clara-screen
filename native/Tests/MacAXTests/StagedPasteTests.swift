import AppKit
import ScreenCore
import XCTest
@testable import clara_screen

/// The pasteboard around the press of Edit > Paste: nothing is pressed once the board is no longer the one the text
/// was staged on, and the text stays on the board while the act looks at its field. Every board here is a private
/// one of this test process, and all strings are synthetic.
final class StagedPasteTests: XCTestCase {
  private let text = "abc@example.test"

  private func withBoard(holding previous: String?, _ body: (NSPasteboard) throws -> Void) rethrows {
    let board = NSPasteboard.ofThisProcess()
    defer { board.releaseGlobally() }
    board.clearContents()
    if let previous { board.setString(previous, forType: .string) }
    try body(board)
  }
  /// A press the app took, which counts how often it was made.
  private func pressing(_ presses: inout Int, _ outcome: AXOutcome = .ok, answered: Bool = true) -> (outcome: AXOutcome, answered: () -> Bool) {
    presses += 1
    return (outcome, { answered })
  }

  // MARK: the press

  /// What the act asks before it sends comes first, since it can take a moment and is asked of the moment of the
  /// press. Then the board is looked at once more, and then the item is pressed.
  func testThePressComesAfterTheActsHoldAndALastLookAtTheBoard() throws {
    var order: [String] = []
    let look = try AX.pressStaged({ order.append("board"); return true }, before: { order.append("hold") }) {
      order.append("press")
      return (.ok, { true })
    }
    XCTAssertEqual(order, ["hold", "board", "press"])
    XCTAssertNotNil(look)
  }

  func testNothingIsPressedOnceTheBoardIsNotTheStagedOne() throws {
    var presses = 0
    XCTAssertNil(try AX.pressStaged({ false }, before: {}) { self.pressing(&presses) })
    XCTAssertEqual(presses, 0)
    XCTAssertNotNil(try AX.pressStaged({ true }, before: {}) { self.pressing(&presses) })
    XCTAssertEqual(presses, 1)
  }

  /// A hold that refuses is thrown on, with the board not looked at and nothing pressed.
  func testAHoldThatRefusesPressesNothing() {
    struct Held: Error {}
    var presses = 0, looked = false
    XCTAssertThrowsError(try AX.pressStaged({ looked = true; return true }, before: { throw Held() }) { self.pressing(&presses) }) {
      XCTAssertTrue($0 is Held, "\($0)")
    }
    XCTAssertFalse(looked)
    XCTAssertEqual(presses, 0)
  }

  /// A press counts as pressed unless the item certainly refused it. The look at whether the app has answered it
  /// is handed on as the press gave it.
  func testAPressCountsUnlessTheItemCertainlyRefusedIt() throws {
    var presses = 0
    let refusals: [AXOutcome] = [.unsupported("AXError -25206"), .denied]
    for refused in refusals {
      XCTAssertNil(try AX.pressStaged({ true }, before: {}) { self.pressing(&presses, refused) }, "\(refused)")
    }
    let pressed: [(outcome: AXOutcome, answered: Bool)] = [
      (.ok, true), (.stillRunning, false), (.failed("AXError -25204"), false), (.failed("AXError -25200"), true),
    ]
    for (outcome, answered) in pressed {
      let look = try AX.pressStaged({ true }, before: {}) { self.pressing(&presses, outcome, answered: answered) }
      XCTAssertEqual(look?(), answered, "\(outcome)")
    }
    XCTAssertEqual(presses, 6)
  }

  // MARK: whether the app has answered

  func testACallIsAnsweredOnceItCameBackWithAnAnswer() {
    let ok = AX.kept(timeout: 5) { AXCode.success }
    XCTAssertEqual(ok.outcome, .ok)
    XCTAssertTrue(ok.answered())
    // The error of an app that did not answer in the time a call is given: it may act on the call yet.
    let late = AX.kept(timeout: 5) { AXCode.cannotComplete }
    XCTAssertEqual(late.outcome, .failed("AXError \(AXCode.cannotComplete)"))
    XCTAssertFalse(late.answered())
    // Any other error is an answer.
    let failed = AX.kept(timeout: 5) { AXCode.failure }
    XCTAssertEqual(failed.outcome, .failed("AXError \(AXCode.failure)"))
    XCTAssertTrue(failed.answered())
    let refused = AX.kept(timeout: 5) { AXCode.actionUnsupported }
    XCTAssertEqual(refused.outcome, .unsupported("AXError \(AXCode.actionUnsupported)"))
    XCTAssertTrue(refused.answered())
  }

  func testACallThatIsStillOutIsNotAnsweredUntilItComesBack() {
    let release = DispatchSemaphore(value: 0)
    let out = AX.kept(timeout: 0.02) { release.wait(); return AXCode.success }
    XCTAssertEqual(out.outcome, .stillRunning)
    XCTAssertFalse(out.answered(), "the call is still out")
    release.signal()
    let deadline = Date().addingTimeInterval(30)
    while !out.answered(), Date() < deadline { Thread.sleep(forTimeInterval: 0.001) }
    XCTAssertTrue(out.answered(), "the call came back with an answer")
  }

  // MARK: the board

  /// Somebody copies after the text was staged, here while the act asks what it asks before a press. The app would
  /// paste their copy into the act's field. So nothing is pressed, and their copy stays on the board.
  func testACopyMadeAfterTheStagingIsNotPastedAndStays() throws {
    try withBoard(holding: "previous copy") { board in
      var status: String?, presses = 0
      let path = try AX.heldPaste(text, on: board, restoration: { status = $0 }, press: { staged in
        XCTAssertTrue(staged(), "the board is the staged one until somebody writes it")
        let look = try AX.pressStaged(staged, before: {
          board.clearContents()
          board.setString("new copy", forType: .string)
        }) { self.pressing(&presses) }
        return look == nil ? nil : "Edit > Paste"
      }, shown: { XCTFail("nothing was pressed, so there is nothing to look for"); return false })
      XCTAssertNil(path)
      XCTAssertEqual(presses, 0)
      XCTAssertEqual(board.string(forType: .string), "new copy")
      XCTAssertEqual(status, "skippedChanged")
    }
  }

  /// The act looks at its field with the text still on the board, so an app that reads the board a moment after
  /// the press finds the text there. What was on the board before is back once that look has answered.
  func testTheTextStaysOnTheBoardWhileTheActLooksAtItsField() throws {
    for seen in [true, false] {
      try withBoard(holding: "previous copy") { board in
        var status: String?, during: String?, asked = 0
        let path = try AX.heldPaste(text, on: board, restoration: { status = $0 }, press: { staged in
          XCTAssertTrue(staged())
          return "Edit > Paste"
        }, shown: {
          asked += 1
          during = board.string(forType: .string)
          return seen
        })
        XCTAssertEqual(path, "Edit > Paste", "seen \(seen)")
        XCTAssertEqual(asked, 1, "seen \(seen)")
        XCTAssertEqual(during, text, "seen \(seen)")
        XCTAssertEqual(board.string(forType: .string), "previous copy", "seen \(seen)")
        XCTAssertEqual(status, "restored", "seen \(seen)")
      }
    }
  }

  /// The older way in, for a paste that nobody reads back, is the same paste with nothing seen.
  func testAPasteThatNobodyReadsBackStillGivesTheAppItsTime() throws {
    try withBoard(holding: "previous copy") { board in
      var pressed = 0.0, putBack: TimeInterval?
      let clipboard = Clipboard(on: board, afterPut: { if putBack == nil { putBack = ProcessInfo.processInfo.systemUptime } })
      let receipt = try clipboard.paste(text, pressPaste: { pressed = ProcessInfo.processInfo.systemUptime; return "Edit > Paste" }).get()
      XCTAssertEqual(receipt.path, "Edit > Paste")
      XCTAssertEqual(receipt.restoration, .restored)
      let back = try XCTUnwrap(putBack)
      XCTAssertGreaterThanOrEqual(back - pressed, Clipboard.readTime - 0.005)
      XCTAssertEqual(board.string(forType: .string), "previous copy")
    }
  }

  /// Where nobody saw the text arrive the app gets `readTime` from the press to read the board. Where the text was
  /// seen the board is put back at once.
  func testTheBoardIsPutBackAtOnceWhereTheTextWasSeenAndAfterTheAppsTimeWhereItWasNot() throws {
    XCTAssertEqual(Clipboard.readWait(shown: true, sincePress: 0), 0)
    XCTAssertEqual(Clipboard.readWait(shown: true, sincePress: 1), 0)
    XCTAssertEqual(Clipboard.readWait(shown: false, sincePress: 0), Clipboard.readTime)
    XCTAssertEqual(Clipboard.readWait(shown: false, sincePress: 0.05), Clipboard.readTime - 0.05, accuracy: 0.0001)
    XCTAssertEqual(Clipboard.readWait(shown: false, sincePress: Clipboard.readTime), 0)
    XCTAssertEqual(Clipboard.readWait(shown: false, sincePress: 2), 0, "a look that took longer than the app's time adds nothing to it")
    // On a board: not seen, so the board is put back no sooner than the app's time after the press.
    try withBoard(holding: "previous copy") { board in
      var pressed = 0.0, putBack: TimeInterval?
      let clipboard = Clipboard(on: board, afterPut: { if putBack == nil { putBack = ProcessInfo.processInfo.systemUptime } })
      _ = try clipboard.paste(text, press: { _ in pressed = ProcessInfo.processInfo.systemUptime; return "Edit > Paste" },
                              shown: { false }).get()
      let back = try XCTUnwrap(putBack)
      XCTAssertGreaterThanOrEqual(back - pressed, Clipboard.readTime - 0.005)
    }
  }
}
