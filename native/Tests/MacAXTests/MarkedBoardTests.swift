import ScreenCore
import AppKit
import ApplicationServices
import XCTest
@testable import clara_screen

/// A board that is marked is not the person's to save. An app marks what it writes (nspasteboard.org): transient
/// for content that is on the board only for a moment, as the text a tool stages for a paste, and concealed for a
/// secret, as a password manager's copy. Saved and put back, a tool's staged text would go to the person as their
/// own, and a secret would be read and written again. So a paste and a copy stand off from such a board, and a read
/// returns nothing of a concealed item. The answer is `marked`, a word of its own beside `busy` for a board that
/// another clipboard call is using. One marked board is saved all the same: a text this type staged itself that
/// no paste owns any more, since its helper ended before it put the board back.
///
/// Every board is a private one of the test process, never the general pasteboard. All strings are synthetic.
final class MarkedBoardTests: XCTestCase {
  private let marks = [(name: "transient", type: Clipboard.transientMark), (name: "concealed", type: Clipboard.concealedMark)]
  private let secret = "synthetic-passphrase"
  private let copyRequest = Request(["action": "copy", "window": 8, "lease": "test"])

  private func withBoard(_ body: (NSPasteboard) throws -> Void) rethrows {
    let board = NSPasteboard.ofThisProcess()
    defer { board.releaseGlobally() }
    board.clearContents()
    try body(board)
  }
  /// Text beside a mark, as a tool that stages a paste and a password manager write it. Answers the board's count.
  @discardableResult
  private func put(_ text: String, marked mark: NSPasteboard.PasteboardType, on board: NSPasteboard) -> Int {
    let count = board.declareTypes([.string, mark], owner: nil)
    board.setData(Data(), forType: mark)
    board.setString(text, forType: .string)
    return count
  }
  private func failure<T>(_ result: Result<T, Clipboard.Failure>) -> Clipboard.Failure? {
    if case .failure(let failure) = result { return failure }
    return nil
  }

  /// A paste inside an act stages nothing on a marked board and presses nothing, so the keys carry the text. The
  /// board is as it was, for whoever marked it.
  func testAPasteOnAMarkedBoardStagesAndPressesNothing() {
    for mark in marks {
      withBoard { board in
        let count = put("held by another", marked: mark.type, on: board)
        var status = "-", pressed = 0
        let path = AX.pasteText("abc@example.test", on: board, restoration: { status = $0 }) { pressed += 1; return "Edit > Paste" }
        XCTAssertNil(path, mark.name)
        XCTAssertEqual(pressed, 0, mark.name)
        XCTAssertEqual(status, "unchanged", mark.name)
        XCTAssertEqual(failure(Clipboard(on: board).paste("abc@example.test") { pressed += 1; return "Edit > Paste" })?.code, .marked, mark.name)
        XCTAssertEqual(pressed, 0, mark.name)
        XCTAssertEqual(board.changeCount, count, "nothing was written to it: \(mark.name)")
        XCTAssertEqual(board.string(forType: .string), "held by another", mark.name)
        XCTAssertTrue(board.types?.contains(mark.type) == true, mark.name)
      }
    }
  }

  /// A copy sends nothing there: `marked`, with the board unchanged. On the wire the answer holds the two words and
  /// nothing of the board.
  func testACopyOnAMarkedBoardSendsNothing() {
    for mark in marks {
      withBoard { board in
        let count = put("held by another", marked: mark.type, on: board)
        var sent = 0
        let refused = failure(Clipboard(on: board).copy { sent += 1 })
        XCTAssertEqual(refused?.code, .marked, mark.name)
        XCTAssertEqual(refused?.restoration, .unchanged, mark.name)
        do {
          _ = try Clipboard(on: board).handle(copyRequest) { _ in sent += 1 }
          XCTFail("answered ok: \(mark.name)")
        } catch let refused as ScreenError {
          XCTAssertEqual(refused.code, .failed, mark.name)
          XCTAssertEqual(refused.extra["clipboard_code"] as? String, "marked", mark.name)
          XCTAssertEqual(refused.extra["restoration"] as? String, "unchanged", mark.name)
          XCTAssertNil(refused.extra["clipboard_changed"], mark.name)
          XCTAssertFalse(refused.detail.contains("held by another"), mark.name)
        } catch {
          XCTFail("\(error)")
        }
        XCTAssertEqual(sent, 0, mark.name)
        XCTAssertEqual(board.changeCount, count, mark.name)
        XCTAssertEqual(board.string(forType: .string), "held by another", mark.name)
      }
    }
  }

  /// A read of a board that holds a concealed item returns nothing of it: no text, no length and no type names,
  /// only that it is there. What a read returns goes into an agent's answer and onto its trail.
  func testAConcealedItemIsNotRead() throws {
    try withBoard { board in
      put(secret, marked: Clipboard.concealedMark, on: board)
      let clipboard = Clipboard(on: board)
      for types in [false, true] {
        let read = try clipboard.read(includeTypes: types).get()
        XCTAssertTrue(read.concealed, "types \(types)")
        XCTAssertNil(read.text, "types \(types)")
        XCTAssertNil(read.types, "types \(types)")
        XCTAssertEqual(read.restoration, .notRequested, "types \(types)")
      }
      let reply = try clipboard.handle(Request(["action": "read", "include_types": true])) { _ in XCTFail("a read sends nothing") }
      XCTAssertEqual(reply.keys.sorted(), ["concealed", "restoration"])
      XCTAssertEqual(reply["concealed"] as? Bool, true)
      XCTAssertEqual(reply["restoration"] as? String, "notRequested")
      XCTAssertFalse("\(reply)".contains(secret))
      // An ordinary board says nothing of the kind.
      try clipboard.write("an ordinary line").get()
      let plain = try clipboard.handle(Request(["action": "read"])) { _ in XCTFail("a read sends nothing") }
      XCTAssertEqual(plain.keys.sorted(), ["restoration", "text"])
      XCTAssertFalse(try clipboard.read().get().concealed)
    }
  }

  /// The mark counts wherever it is on the board: here on the second of two items, written past AppKit as a source
  /// with several items writes them.
  func testAMarkOnAnyItemCounts() throws {
    try withBoard { board in
      var made: Pasteboard?
      XCTAssertEqual(PasteboardCreate(board.name.rawValue as CFString, &made), noErr)
      let handle = try XCTUnwrap(made)
      XCTAssertEqual(PasteboardClear(handle), noErr)
      XCTAssertTrue(PasteboardSynchronize(handle).contains(.clientIsOwner))
      func flavor(_ id: Int, _ type: NSPasteboard.PasteboardType, _ data: Data) {
        XCTAssertEqual(PasteboardPutItemFlavor(handle, PasteboardItemID(bitPattern: id)!, type.rawValue as CFString, data as CFData, []), noErr)
      }
      flavor(1, .string, Data("an ordinary line".utf8))
      flavor(2, .string, Data(secret.utf8))
      flavor(2, Clipboard.concealedMark, Data([1]))
      // Written past AppKit, which hears of it a moment late: let it see both items before the board is read.
      let deadline = Date().addingTimeInterval(2)
      while board.pasteboardItems?.count != 2, Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
      XCTAssertEqual(board.pasteboardItems?.count, 2)

      let read = try Clipboard(on: board).read(includeTypes: true).get()
      XCTAssertTrue(read.concealed)
      XCTAssertNil(read.text)
      XCTAssertNil(read.types)
      var sent = 0
      XCTAssertEqual(failure(Clipboard(on: board).copy { sent += 1 })?.code, .marked)
      XCTAssertEqual(sent, 0)
    }
  }

  /// Left as it was: a read returns an item that is marked transient only.
  func testAReadOfATransientItemReturnsIt() throws {
    try withBoard { board in
      put("a tool's staged text", marked: Clipboard.transientMark, on: board)
      let read = try Clipboard(on: board).read().get()
      XCTAssertEqual(read.text, "a tool's staged text")
      XCTAssertFalse(read.concealed)
    }
  }

  /// A write replaces what is there, marked or not, and reads nothing of it.
  func testAWriteReplacesAMarkedBoard() throws {
    try withBoard { board in
      put(secret, marked: Clipboard.concealedMark, on: board)
      try Clipboard(on: board).write("an ordinary line").get()
      XCTAssertEqual(board.string(forType: .string), "an ordinary line")
      XCTAssertFalse(board.types?.contains(Clipboard.concealedMark) == true)
    }
  }

  /// The text a paste stages carries the transient mark itself. A second helper that comes while it is staged finds
  /// a marked board and stands off: it saves nothing, so it cannot put the first one's text back as the person's,
  /// and it presses nothing, so its own text goes by keys. That is the right answer for both.
  func testASecondHelperStandsOffTheTextThisOneStages() throws {
    try withBoard { board in
      board.setString("what the person had", forType: .string)
      // What the first helper has on the board while it pastes, taken as it is, type for type.
      var staged: [(type: NSPasteboard.PasteboardType, data: Data)] = []
      _ = try Clipboard(on: board).paste("abc@example.test") {
        for item in board.pasteboardItems ?? [] {
          for type in item.types { staged.append((type, item.data(forType: type) ?? Data())) }
        }
        return "Edit > Paste"
      }.get()
      XCTAssertTrue(staged.contains { $0.type == Clipboard.transientMark }, "the staged text is marked")
      XCTAssertEqual(board.string(forType: .string), "what the person had")

      // The same board as the second helper finds it. One process has one lock for all of its boards, so here the
      // second helper is this process again, on a board that holds what the first had staged.
      let other = NSPasteboard.ofThisProcess()
      defer { other.releaseGlobally() }
      let count = other.declareTypes(staged.map { $0.type }, owner: nil)
      for flavor in staged { XCTAssertTrue(other.setData(flavor.data, forType: flavor.type)) }
      var pressed = 0, sent = 0
      XCTAssertTrue(staged.contains { $0.type == Clipboard.stagedMark }, "and carries the type's own mark, with a time of a moment ago")
      XCTAssertEqual(failure(Clipboard(on: other).paste("def@example.test") { pressed += 1; return "Edit > Paste" })?.code, .marked)
      XCTAssertEqual(failure(Clipboard(on: other).copy { sent += 1 })?.code, .marked)
      XCTAssertEqual(pressed, 0)
      XCTAssertEqual(sent, 0)
      XCTAssertEqual(other.changeCount, count)
      XCTAssertEqual(other.string(forType: .string), "abc@example.test", "the first helper's text is still there for the app it pastes into")
    }
  }

  // MARK: the word for a marked board

  /// A marked board has a word of its own. A board that another clipboard call is using says `busy`, which is over
  /// in a moment. A marked one says `marked`, which lasts for as long as the item is on the board. Both say that
  /// the board is as it was (`unchanged`): an act reads its typed text back whole on that word, whichever it was.
  func testAMarkedBoardAndABoardInUseAnswerApartAndBothAsUnchanged() {
    enum Held: Error { case nothingSent }
    withBoard { board in
      board.setString("what the person had", forType: .string)
      let count = board.changeCount
      var status = "-", pressed = 0, inner: Clipboard.Failure?
      // Another clipboard call is at work: a copy, which calls its sender while it holds the board.
      let outer = Clipboard(on: board).copy {
        XCTAssertNil(AX.pasteText("abc@example.test", on: board, restoration: { status = $0 }) { pressed += 1; return "Edit > Paste" })
        inner = self.failure(Clipboard(on: board).paste("abc@example.test") { pressed += 1; return "Edit > Paste" })
        throw Held.nothingSent
      }
      XCTAssertEqual(failure(outer)?.code, .sendFailed)
      XCTAssertEqual(status, "unchanged")
      XCTAssertEqual(inner?.code, .busy)
      XCTAssertEqual(inner?.restoration, .unchanged)
      XCTAssertEqual(pressed, 0)
      XCTAssertEqual(board.changeCount, count)
      XCTAssertEqual(board.string(forType: .string), "what the person had")

      put("held by another", marked: Clipboard.transientMark, on: board)
      status = "-"
      XCTAssertNil(AX.pasteText("abc@example.test", on: board, restoration: { status = $0 }) { pressed += 1; return "Edit > Paste" })
      let marked = failure(Clipboard(on: board).paste("abc@example.test") { pressed += 1; return "Edit > Paste" })
      XCTAssertEqual(status, "unchanged")
      XCTAssertEqual(marked?.code, .marked)
      XCTAssertEqual(marked?.restoration, .unchanged)
      XCTAssertEqual(pressed, 0)
    }
  }

  // MARK: a staged text that its helper left behind

  /// The clock of these tests. A clipboard reads the age of a staged text off the uptime it is given
  /// (`Clipboard.init(uptime:)`), so a test says how old a text is and waits for nothing.
  private let now: TimeInterval = 5_000
  private func clipboard(_ board: NSPasteboard) -> Clipboard {
    let time = now
    return Clipboard(on: board, uptime: { time })
  }

  /// What a helper that ended between staging its text and putting the board back leaves there: the text, the
  /// transient mark and the type's own mark with the time of the staging in it. Answers the board's count.
  @discardableResult
  private func leftBehind(_ text: String, staged: TimeInterval, on board: NSPasteboard) -> Int {
    let count = board.declareTypes([.string, Clipboard.transientMark, Clipboard.stagedMark], owner: nil)
    board.setData(Data(), forType: Clipboard.transientMark)
    board.setData(Data(String(staged).utf8), forType: Clipboard.stagedMark)
    board.setString(text, forType: .string)
    return count
  }

  /// A text this type staged that no paste owns any more is not another tool's: its helper ended before it put the
  /// board back. A paste and a copy go on from it as they did before marked boards were stood off from: the board
  /// is saved as it is and put back as it was. Standing off would last until somebody wrote the board. Here the
  /// text was staged a second more than a stage life before the clock's time.
  func testAStagedTextItsHelperLeftBehindIsSavedAndPutBack() throws {
    try withBoard { board in
      leftBehind("staged before the helper ended", staged: now - Clipboard.stageLife - 1, on: board)
      var atPress: String?
      let pasted = try clipboard(board).paste("abc@example.test") {
        atPress = board.string(forType: .string)
        return "Edit > Paste"
      }.get()
      XCTAssertEqual(pasted.path, "Edit > Paste")
      XCTAssertEqual(atPress, "abc@example.test", "the text was staged for the press")
      XCTAssertEqual(pasted.restoration, .restored)
      XCTAssertEqual(board.string(forType: .string), "staged before the helper ended", "and what was there is back")
      XCTAssertTrue(board.types?.contains(Clipboard.stagedMark) == true, "with its marks, so the next call knows it too")
      XCTAssertTrue(board.types?.contains(Clipboard.transientMark) == true)

      var sent = 0
      let copied = try clipboard(board).copy {
        sent += 1
        board.clearContents()
        XCTAssertTrue(board.setString("the selection", forType: .string))
      }.get()
      XCTAssertEqual(sent, 1)
      XCTAssertEqual(copied.text, "the selection")
      XCTAssertEqual(copied.restoration, .restored)
      XCTAssertEqual(board.string(forType: .string), "staged before the helper ended")
    }
  }

  /// A staged text that a paste may still own is stood off from, as any marked board is. A second helper cannot
  /// see the first one's paste, so only the time in the mark says it: staged at the clock's time, and staged
  /// exactly a stage life before it, which is not yet more. So is an old one beside a concealed item, which is
  /// somebody's secret first. And so is a mark with no data in it: a staging declares its types first and sets
  /// their data after, so that is what a paste looks like in its first moment.
  func testAStagedTextThatAPasteMayStillOwnIsStoodOffFrom() {
    func stoodOff(_ what: String, _ board: NSPasteboard, _ count: Int, holding text: String?) {
      var pressed = 0, sent = 0
      let paste = failure(clipboard(board).paste("abc@example.test") { pressed += 1; return "Edit > Paste" })
      XCTAssertEqual(paste?.code, .marked, what)
      XCTAssertEqual(paste?.restoration, .unchanged, what)
      XCTAssertEqual(failure(clipboard(board).copy { sent += 1 })?.code, .marked, what)
      XCTAssertEqual(pressed, 0, what)
      XCTAssertEqual(sent, 0, what)
      XCTAssertEqual(board.changeCount, count, what)
      if let text { XCTAssertEqual(board.string(forType: .string), text, what) }
    }
    let young: [(what: String, staged: TimeInterval)] = [("staged a moment ago", now), ("staged exactly a stage life ago", now - Clipboard.stageLife)]
    for text in young {
      withBoard { board in
        let count = leftBehind(text.what, staged: text.staged, on: board)
        stoodOff(text.what, board, count, holding: text.what)
      }
    }
    withBoard { board in
      let count = board.declareTypes([.string, Clipboard.transientMark, Clipboard.stagedMark, Clipboard.concealedMark], owner: nil)
      board.setData(Data(), forType: Clipboard.transientMark)
      board.setData(Data(String(now - Clipboard.stageLife - 1).utf8), forType: Clipboard.stagedMark)
      board.setData(Data(), forType: Clipboard.concealedMark)
      board.setString(secret, forType: .string)
      stoodOff("beside a concealed item", board, count, holding: secret)
    }
    // As a staging is in its first moment: the types are declared and the transient mark is set, and neither the
    // time nor the text is there yet.
    withBoard { board in
      let count = board.declareTypes([.string, Clipboard.transientMark, Clipboard.stagedMark], owner: nil)
      board.setData(Data(), forType: Clipboard.transientMark)
      stoodOff("a mark with no data in it yet", board, count, holding: nil)
    }
    // The same with the mark's data set and empty, which is no time and no data either.
    withBoard { board in
      let count = board.declareTypes([.string, Clipboard.transientMark, Clipboard.stagedMark], owner: nil)
      board.setData(Data(), forType: Clipboard.transientMark)
      board.setData(Data(), forType: Clipboard.stagedMark)
      board.setString("staged a moment ago", forType: .string)
      stoodOff("a mark whose data is empty", board, count, holding: "staged a moment ago")
    }
  }

  /// A mark whose data is there and is no time was written by no staging, in flight or not. Such a text is taken as
  /// left behind, so that it is not stood off from for as long as it stays. Words are no time, and neither is what
  /// reads as a number and is not finite: "nan" would be neither ahead of the clock nor older than any age.
  func testAMarkWhoseDataIsNoTimeIsTakenAsLeftBehind() throws {
    for data in ["no time", "nan", "inf", "-inf"] {
      try withBoard { board in
        board.declareTypes([.string, Clipboard.transientMark, Clipboard.stagedMark], owner: nil)
        board.setData(Data(), forType: Clipboard.transientMark)
        board.setData(Data(data.utf8), forType: Clipboard.stagedMark)
        board.setString("staged by something else", forType: .string)
        var pressed = 0
        let pasted = try clipboard(board).paste("abc@example.test") { pressed += 1; return "Edit > Paste" }.get()
        XCTAssertEqual(pressed, 1, data)
        XCTAssertEqual(pasted.path, "Edit > Paste", data)
        XCTAssertEqual(pasted.restoration, .restored, data)
        XCTAssertEqual(board.string(forType: .string), "staged by something else", data)
      }
    }
  }

  /// A time that is ahead of the clock was not written a moment ago, whatever wrote it. Such a text is taken as
  /// left behind, so that it is not stood off from for as long as it stays.
  func testATimeAheadOfTheClockIsTakenAsLeftBehind() throws {
    try withBoard { board in
      leftBehind("staged on another clock", staged: now + 1, on: board)
      var pressed = 0
      let pasted = try clipboard(board).paste("abc@example.test") { pressed += 1; return "Edit > Paste" }.get()
      XCTAssertEqual(pressed, 1)
      XCTAssertEqual(pasted.path, "Edit > Paste")
      XCTAssertEqual(pasted.restoration, .restored)
      XCTAssertEqual(board.string(forType: .string), "staged on another clock")
    }
  }

  /// What a paste stages carries the type's own mark, and in it the time of the staging as the clock gave it. The
  /// mark goes when the board is put back.
  func testWhatAPasteStagesCarriesItsOwnMarkAndTheTime() throws {
    try withBoard { board in
      board.setString("what the person had", forType: .string)
      var stamp: String?, marked = false
      _ = try clipboard(board).paste("abc@example.test") {
        stamp = board.data(forType: Clipboard.stagedMark).flatMap { String(data: $0, encoding: .utf8) }
        marked = board.types?.contains(Clipboard.transientMark) == true
        return "Edit > Paste"
      }.get()
      XCTAssertTrue(marked, "beside the transient mark")
      XCTAssertEqual(stamp.flatMap { TimeInterval($0) }, now, "the mark holds the time of the staging")
      XCTAssertEqual(board.string(forType: .string), "what the person had")
      XCTAssertFalse(board.types?.contains(Clipboard.stagedMark) == true, "the mark goes when the board is put back")
    }
  }

  /// Through an act's paste the clock is the system's own. A text staged a moment ago by it holds the paste back,
  /// and the answer says that the board is as it was. One staged two stage lives ago is gone on from, and the
  /// answer says that the board was put back.
  func testAnActsPasteReadsTheAgeOffTheSystemsClock() {
    withBoard { board in
      let count = leftBehind("staged a moment ago", staged: ProcessInfo.processInfo.systemUptime, on: board)
      var status = "-", pressed = 0
      XCTAssertNil(AX.pasteText("abc@example.test", on: board, restoration: { status = $0 }) { pressed += 1; return "Edit > Paste" })
      XCTAssertEqual(status, "unchanged")
      XCTAssertEqual(pressed, 0)
      XCTAssertEqual(board.changeCount, count)
      XCTAssertEqual(board.string(forType: .string), "staged a moment ago")
    }
    withBoard { board in
      leftBehind("staged before the helper ended", staged: ProcessInfo.processInfo.systemUptime - 2 * Clipboard.stageLife, on: board)
      var status = "-", atPress: String?
      let path = AX.pasteText("abc@example.test", on: board, restoration: { status = $0 }) {
        atPress = board.string(forType: .string)
        return "Edit > Paste"
      }
      XCTAssertEqual(path, "Edit > Paste")
      XCTAssertEqual(atPress, "abc@example.test", "the text was staged for the press")
      XCTAssertEqual(status, "restored")
      XCTAssertEqual(board.string(forType: .string), "staged before the helper ended", "and what was there is back")
    }
  }
}
