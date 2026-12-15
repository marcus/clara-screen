import ScreenCore
import AppKit
import XCTest
@testable import clara_screen

/// A clipboard copy takes the first change of the board after its save for the Copy it sent, and macOS does not say
/// who made a change. A person who copies in the same moment makes one too. These are the cases of that moment: what
/// the agent is told, and what the person's clipboard holds afterwards.
///
/// Every board is a private one of the test process, never the general pasteboard. When the person pressed a copy
/// or cut key of their own is said by the test (`theirCopy`): no key is pressed and no tap runs. All strings are
/// synthetic.
final class CopyTiedTests: XCTestCase {
  private let had = "what the person had", theirs = "the person's new copy", selection = "the window's selection"
  private struct Held: Error {}

  /// A board that holds what the person had.
  private func withBoard(_ body: (NSPasteboard) throws -> Void) rethrows {
    let board = NSPasteboard.ofThisProcess()
    defer { board.releaseGlobally() }
    put(had, on: board)
    try body(board)
  }
  private func put(_ text: String, on board: NSPasteboard) {
    board.clearContents()
    board.setString(text, forType: .string)
  }
  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
  private func failure(_ result: Result<Clipboard.Content, Clipboard.Failure>) -> Clipboard.Failure? {
    if case .failure(let failure) = result { return failure }
    return nil
  }
  private let copyRequest = Request(["action": "copy", "window": 8, "lease": "test"])

  // MARK: after Copy went out

  /// a. No copy key of theirs, whatever else they do: the app's copy is the selection, and what they had goes back.
  /// A key of five seconds ago is not one since the save.
  func testWithNoCopyKeyOfTheirsTheSelectionIsReturnedAndTheirContentPutBack() throws {
    let longAgo = now - 5
    for key: TimeInterval? in [nil, longAgo] {
      try withBoard { board in
        let result = try Clipboard(on: board, theirCopy: { key }).copy(send: { ours in
          XCTAssertTrue(ours())
          self.put(self.selection, on: board)
        }).get()
        XCTAssertEqual(result.text, selection)
        XCTAssertEqual(result.restoration, .restored)
        XCTAssertEqual(board.string(forType: .string), had)
      }
    }
  }

  /// b. Their copy lands and the app's does not come (nothing was selected, or its copy comes late). On an empty
  /// board this is the scene of ClipboardTests.testDelayedCopyIsObservedWithoutResending with a copy key in it:
  /// there the late change is the app's and is returned, here it is theirs. It is not read and not waited for.
  func testTheirCopyThatLandsAloneIsNotReturnedAndStays() {
    for empty in [false, true] {
      withBoard { board in
        if empty { board.clearContents() }
        var key: TimeInterval?, pauses = 0, sent = 0
        let clipboard = Clipboard(on: board, pause: {
          pauses += 1
          if pauses == 1 { key = self.now; self.put(self.theirs, on: board) }
        }, theirCopy: { key })
        let refused = failure(clipboard.copy { sent += 1 })
        XCTAssertEqual(refused?.code, .changed, "empty \(empty)")
        XCTAssertEqual(refused?.restoration, .skippedChanged, "empty \(empty)")
        XCTAssertEqual(sent, 1, "empty \(empty)")
        XCTAssertEqual(board.string(forType: .string), theirs, "their copy stays: empty \(empty)")
        XCTAssertEqual(pauses, 1, "nothing more is waited for or read once the change is theirs: empty \(empty)")
      }
    }
  }

  /// c. Both land, and the later one stays. Their copy and then the app's, before the tool looks: the window's
  /// selection stays, on top of their copy. (Without their key the tool would return the selection and put back
  /// what they had: their new copy is gone either way.) The app's and then theirs, before the tool has read: theirs
  /// stays. The tool replaces neither.
  func testWhereBothCopiesLandTheLaterOneStays() {
    withBoard { board in
      var key: TimeInterval?
      let refused = failure(Clipboard(on: board, theirCopy: { key }).copy {
        key = self.now
        self.put(self.theirs, on: board)
        self.put(self.selection, on: board)
      })
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .skippedChanged)
      XCTAssertEqual(board.string(forType: .string), selection)
    }
    withBoard { board in
      var key: TimeInterval?, pauses = 0
      let clipboard = Clipboard(on: board, pause: {
        pauses += 1
        if pauses == 1 { key = self.now; self.put(self.theirs, on: board) }
      }, theirCopy: { key })
      let refused = failure(clipboard.copy { self.put(self.selection, on: board) })
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .skippedChanged)
      XCTAssertEqual(board.string(forType: .string), theirs)
    }
  }

  /// d. Their key copied nothing (nothing was selected where they pressed it), and the app's copy lands. The tool
  /// cannot tell this from b, so it lets the board be: the window's selection stays on their clipboard and what
  /// they had is not put back. This is what the rule costs.
  func testACopyKeyThatCopiedNothingLeavesTheSelectionOnTheBoard() {
    withBoard { board in
      var key: TimeInterval?, pauses = 0
      let clipboard = Clipboard(on: board, pause: { pauses += 1 }, theirCopy: { key })
      let refused = failure(clipboard.copy {
        self.put(self.selection, on: board)   // the tool's Copy went out, and the app copied
        key = self.now                        // their key, in the same moment
      })
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .skippedChanged)
      XCTAssertEqual(board.string(forType: .string), selection)
      XCTAssertEqual(pauses, 0, "the copy was not waited for, and so not read")
    }
  }

  /// The same where their key comes while the tool reads the copy: nothing is put back over it then either.
  func testACopyKeyThatComesWhileTheCopyIsReadStopsTheRestore() {
    withBoard { board in
      var key: TimeInterval?
      let clipboard = Clipboard(on: board, pause: { key = self.now }, theirCopy: { key })
      let refused = failure(clipboard.copy { self.put(self.selection, on: board) })
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .skippedChanged)
      XCTAssertEqual(board.string(forType: .string), selection)
    }
  }

  // MARK: before Copy goes out

  /// A copy key of theirs since the save, or in the half second before it: nothing is sent. Their copy may be on its
  /// way to the board, and a Copy sent now would land beside it. Nothing of the tool's is on the board, so
  /// `unchanged`.
  func testACopyKeyOfTheirsBeforeTheSendSendsNothing() {
    for ago in [0.0, 0.3] {
      withBoard { board in
        let count = board.changeCount, key = now - ago
        var sent = 0
        let refused = failure(Clipboard(on: board, theirCopy: { key }).copy { sent += 1 })
        XCTAssertEqual(refused?.code, .changed, "\(ago) s before")
        XCTAssertEqual(refused?.restoration, .unchanged, "\(ago) s before")
        XCTAssertEqual(sent, 0, "\(ago) s before")
        XCTAssertEqual(board.changeCount, count, "\(ago) s before")
        XCTAssertEqual(board.string(forType: .string), had, "\(ago) s before")
      }
    }
    // One that comes while the board is saved: an empty board is looked at more than once.
    withBoard { board in
      board.clearContents()
      var key: TimeInterval?, sent = 0
      let clipboard = Clipboard(on: board, whileEmpty: { key = self.now }, theirCopy: { key })
      let refused = failure(clipboard.copy { sent += 1 })
      XCTAssertNotNil(key, "the save waited on the empty board")
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .unchanged)
      XCTAssertEqual(sent, 0)
    }
  }

  /// A key of theirs in the half second before the call is asked for first, before the board is saved. The save
  /// reads everything on the board, and what is on it may be the copy they just made: it is not read at all. The
  /// board here is empty, which a save looks at more than once (`whileEmpty`): it is not looked at once.
  func testTheirCopyKeyIsAskedBeforeTheBoardIsSaved() {
    withBoard { board in
      board.clearContents()
      let count = board.changeCount, key = now - 0.3
      var looks = 0, sent = 0
      let refused = failure(Clipboard(on: board, whileEmpty: { looks += 1 }, theirCopy: { key }).copy { sent += 1 })
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .unchanged)
      XCTAssertEqual(looks, 0, "the board was not saved, so nothing on it was read")
      XCTAssertEqual(sent, 0)
      XCTAssertEqual(board.changeCount, count)
    }
    // With no key of theirs the same board is saved, and looked at more than once on the way.
    withBoard { board in
      board.clearContents()
      var looks = 0
      _ = Clipboard(on: board, whileEmpty: { looks += 1 }, theirCopy: { nil }).copy(timeoutMs: 0) {}
      XCTAssertGreaterThan(looks, 0)
    }
  }

  /// The sender takes the look last, right before Copy goes out. A copy the person made on the act's way to its
  /// press has moved the board: nothing is sent, and their copy stays.
  func testTheLookRightBeforeCopyGoesOutSeesABoardThatMoved() {
    withBoard { board in
      var sent = 0
      let refused = failure(Clipboard(on: board).copy(send: { ours in
        XCTAssertTrue(ours(), "nothing has come yet")
        self.put(self.theirs, on: board)   // while the act searched the menu bar
        guard ours() else { throw Held() }
        sent += 1
      }))
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .skippedChanged)
      XCTAssertEqual(sent, 0)
      XCTAssertEqual(board.string(forType: .string), theirs)
    }
  }

  /// And their copy key in that time, with their copy not on the board yet: nothing is sent either.
  func testTheLookRightBeforeCopyGoesOutSeesTheirCopyKey() {
    withBoard { board in
      let count = board.changeCount
      var key: TimeInterval?, sent = 0
      let refused = failure(Clipboard(on: board, theirCopy: { key }).copy(send: { ours in
        XCTAssertTrue(ours(), "nothing has come yet")
        key = self.now
        guard ours() else { throw Held() }
        sent += 1
      }))
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .unchanged)
      XCTAssertEqual(sent, 0)
      XCTAssertEqual(board.changeCount, count)
    }
  }

  /// A sender that was told no and sent all the same gets nothing back: what is on the board is not read, and
  /// nothing is put back over it.
  func testASenderThatWasToldNoAndSentAnywayGetsNothingBack() {
    withBoard { board in
      let refused = failure(Clipboard(on: board).copy(send: { ours in
        self.put(self.theirs, on: board)
        XCTAssertFalse(ours())
        self.put(self.selection, on: board)
      }))
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(refused?.restoration, .skippedChanged)
      XCTAssertEqual(board.string(forType: .string), selection)
    }
  }

  /// A sender that throws for a reason of its own is `sendFailed`, as before.
  func testASendersOwnRefusalIsStillSendFailed() {
    withBoard { board in
      let refused = failure(Clipboard(on: board).copy(send: { _ in throw Held() }))
      XCTAssertEqual(refused?.code, .sendFailed)
      XCTAssertEqual(refused?.restoration, .unchanged)
      XCTAssertEqual(board.string(forType: .string), had)
    }
  }

  // MARK: on the wire

  /// The act is given the look and asks it last (ActRequest.beforeSend). What the look throws is the act's refusal,
  /// and the answer says `changed` and nothing of the helper's own words. With nothing coming the same call copies
  /// and puts back what the person had.
  func testTheActAsksTheLookLastAndTheAnswerIsChanged() throws {
    try withBoard { board in
      let clipboard = Clipboard(on: board)
      var sent = 0
      do {
        _ = try clipboard.handle(copyRequest) { act in
          XCTAssertEqual(act.keys.count, 1)
          let look = try XCTUnwrap(act.beforeSend, "the act carries the look")
          try look()                          // nothing has come: the act goes on to its press
          self.put(self.theirs, on: board)    // the person copies while the menu bar is searched
          try look()                          // asked last, and the act throws what this throws
          sent += 1
        }
        XCTFail("answered ok")
      } catch let refused as ScreenError {
        XCTAssertEqual(refused.code, .failed)
        XCTAssertEqual(refused.detail, "Clipboard operation failed")
        XCTAssertEqual(refused.extra["clipboard_code"] as? String, "changed")
        XCTAssertEqual(refused.extra["restoration"] as? String, "skippedChanged")
        XCTAssertEqual(refused.extra["clipboard_changed"] as? Bool, true)
        XCTAssertEqual(refused.retryable, false)
      }
      XCTAssertEqual(sent, 0)
      XCTAssertEqual(board.string(forType: .string), theirs)

      put(had, on: board)
      let reply = try clipboard.handle(copyRequest) { act in
        try act.beforeSend?()
        self.put(self.selection, on: board)
      }
      XCTAssertEqual(reply["text"] as? String, selection)
      XCTAssertEqual(reply["restoration"] as? String, "restored")
      XCTAssertEqual(board.string(forType: .string), had)
    }
  }

  /// The scene of the review: the app copies nothing, and the person copies inside the wait. Their copy is not
  /// answered as the selection, and what they had is not put back over it.
  func testTheirCopyInsideTheWaitIsNotAnsweredAsTheSelection() {
    withBoard { board in
      var key: TimeInterval?, pauses = 0, sent = 0
      let clipboard = Clipboard(on: board, pause: {
        pauses += 1
        if pauses == 1 { key = self.now; self.put(self.theirs, on: board) }
      }, theirCopy: { key })
      do {
        let reply = try clipboard.handle(copyRequest) { _ in sent += 1 }
        XCTFail("answered ok, with \(reply.keys.sorted())")
      } catch let refused as ScreenError {
        XCTAssertEqual(refused.code, .failed)
        XCTAssertEqual(refused.extra["clipboard_code"] as? String, "changed")
        XCTAssertEqual(refused.extra["restoration"] as? String, "skippedChanged")
        XCTAssertNil(refused.extra["text"])
      } catch {
        XCTFail("\(error)")
      }
      XCTAssertEqual(sent, 1)
      XCTAssertEqual(board.string(forType: .string), theirs)
    }
  }

  // MARK: what is kept of their key

  /// When the last one came, and nothing else. A clipboard of the app asks there.
  func testWhenTheirLastCopyKeyCameIsKeptAndAsked() {
    defer { Clipboard.sawTheirCopyKey(at: -1_000) }   // long ago, for every test after this one
    Clipboard.sawTheirCopyKey(at: -1_000)
    XCTAssertEqual(Clipboard.lastCopyKey, -1_000)
    withBoard { board in
      var sent = 0
      XCTAssertNil(failure(Clipboard(on: board).copy { sent += 1; self.put(self.selection, on: board) }))
      XCTAssertEqual(sent, 1)
      Clipboard.sawTheirCopyKey()
      let refused = failure(Clipboard(on: board).copy { sent += 1 })
      XCTAssertEqual(refused?.code, .changed)
      XCTAssertEqual(sent, 1, "nothing was sent after their key")
    }
  }

  /// The character of a key is read from its event, as the system put it there. Which character a key carries
  /// under a keyboard layout is the system's, and is not asked here: the event is made by the test, given a
  /// character, and never posted.
  func testTheCharacterOfAKeyIsReadFromItsEvent() throws {
    let made = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
    try XCTSkipIf(made == nil, "no key event can be made in this session")
    let event = try XCTUnwrap(made)
    for text in ["c", "x", "C", "\u{0441}"] {
      var units = Array(text.utf16)
      event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
      XCTAssertEqual(InputTap.character(of: event), text)
    }
    var none: [UniChar] = [0]
    event.keyboardSetUnicodeString(stringLength: 0, unicodeString: &none)
    XCTAssertNil(InputTap.character(of: event))
  }

  /// The tap is where their key is noted: a key of the person's own, Command with c or x, and no other event.
  /// Each event is made by the test and handed to the tap's handler. None is posted and no tap is installed.
  func testTheTapNotesTheirCopyKeyAndNoOther() throws {
    defer { Clipboard.sawTheirCopyKey(at: -1_000) }   // long ago, for every test after this one
    /// A key going down, as the tap is handed one: from the keyboard, or as this helper makes its own for an
    /// app in front (a source of its own state, with the helper's tag).
    func key(_ character: String, _ flags: CGEventFlags, ours: Bool = false) throws -> CGEvent {
      let source = CGEventSource(stateID: ours ? .privateState : .hidSystemState)
      if ours { source?.userData = TapClassifier.tag }
      let made = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
      try XCTSkipIf(made == nil, "no key event can be made in this session")
      let event = try XCTUnwrap(made)
      var units = Array(character.utf16)
      event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
      event.flags = flags
      if ours { event.setIntegerValueField(.eventSourceUserData, value: TapClassifier.tag) }
      return event
    }
    let copy = try key("c", .maskCommand), cut = try key("x", .maskCommand)
    let typed = try key("c", []), paste = try key("v", .maskCommand)
    let own = try key("c", .maskCommand, ours: true)
    try XCTSkipUnless(copy.getIntegerValueField(.eventSourceStateID) == TapClassifier.hidState,
                      "a key event made here does not read as one of the keyboard's")
    let tap = InputTap()
    func noted(_ event: CGEvent) -> Bool {
      Clipboard.sawTheirCopyKey(at: -1_000)
      let before = now
      tap.handle(.keyDown, event)
      return (Clipboard.lastCopyKey ?? -1_000) >= before
    }
    XCTAssertTrue(noted(copy), "their Copy")
    XCTAssertTrue(noted(cut), "their Cut")
    XCTAssertFalse(noted(typed), "a c that is typed")
    XCTAssertFalse(noted(paste), "their Paste")
    XCTAssertFalse(noted(own), "the Copy this helper sends to an app in front")
  }
}
