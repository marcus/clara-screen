import CoreGraphics
import XCTest
@testable import ScreenCore

/// The arithmetic of a field's selected range, on texts where a count of characters as a person reads them and a
/// count of UTF-16 units come apart. All strings are synthetic.
final class FieldRangeTests: XCTestCase {
  typealias Span = FieldRange.Span

  /// Each text with its length in UTF-16 units, which is what a range counts.
  private let texts: [(what: String, text: String, units: Int, shorterToRead: Bool)] = [
    ("plain letters", "Pier 9", 6, false),
    ("an emoji outside the basic plane", "ok \u{1F642}", 5, true),
    ("a letter with a combining mark", "cafe\u{301}", 5, true),
    ("a flag", "\u{1F1F8}\u{1F1EA} north", 10, true),
    ("a line end of two characters", "one\r\ntwo", 8, true),
    ("an emoji with a skin tone and a joiner", "\u{1F469}\u{1F3FD}\u{200D}\u{1F680}", 7, true),
  ]

  /// A field as accessibility has it: its text in UTF-16 units, a selected range in the same units that is kept
  /// inside the text, and a key that replaces what is selected and leaves the caret after it.
  private struct UnitField {
    var units: [UInt16]
    var selected = Span(location: 0, length: 0)
    init(_ text: String) { units = Array(text.utf16) }
    var text: String { String(decoding: units, as: UTF16.self) }
    mutating func select(_ span: Span) {
      let start = min(max(span.location, 0), units.count)
      selected = Span(location: start, length: min(max(span.length, 0), units.count - start))
    }
    mutating func type(_ s: String) {
      units.replaceSubrange(selected.location..<selected.location + selected.length, with: Array(s.utf16))
      selected = Span(location: selected.location + s.utf16.count, length: 0)
    }
  }

  func testARangeCountsATextInUTF16Units() {
    for t in texts {
      XCTAssertEqual(FieldRange.units(t.text), t.units, t.what)
      XCTAssertEqual(FieldRange.whole(of: t.text), Span(location: 0, length: t.units), t.what)
      XCTAssertEqual(FieldRange.end(of: t.text), Span(location: t.units, length: 0), t.what)
      if t.shorterToRead { XCTAssertLessThan(t.text.count, t.units, "\(t.what): a count of characters as they read is shorter") }
    }
    XCTAssertEqual(FieldRange.whole(of: ""), Span(location: 0, length: 0), "an empty text has nothing to select")
    XCTAssertEqual(FieldRange.end(of: ""), Span(location: 0, length: 0))
  }

  func testTheWholeRangeOfATextLeavesNothingOfItBehindTheKeysThatFollow() {
    for t in texts {
      var field = UnitField(t.text)
      field.select(FieldRange.whole(of: t.text))
      XCTAssertTrue(FieldRange.covers(field.selected, characters: field.units.count, text: nil), t.what)
      field.type("Pier 9")
      XCTAssertEqual(field.text, "Pier 9", "\(t.what): the keys replaced all of it")
      XCTAssertTrue(FieldRange.isEnd(field.selected, of: field.text), "\(t.what): the caret is after what was typed")
    }
  }

  func testTheEndOfATextIsAfterItsLastUnit() {
    for t in texts {
      var field = UnitField(t.text)
      field.select(FieldRange.end(of: t.text))
      XCTAssertTrue(FieldRange.isEnd(field.selected, of: t.text), t.what)
      field.type("!")
      XCTAssertEqual(field.text, t.text + "!", "\(t.what): a key at that caret follows the whole of the text")
    }
  }

  func testASelectionCoversATextWhenItStartsAtItsFirstUnitAndReachesItsLast() {
    for t in texts {
      let whole = FieldRange.whole(of: t.text)
      // By the field's own count, and by its value where it gives none.
      XCTAssertTrue(FieldRange.covers(whole, characters: t.units, text: nil), t.what)
      XCTAssertTrue(FieldRange.covers(whole, characters: nil, text: t.text), t.what)
      // One unit short is not the whole, by either count, and neither is a selection that starts after the first unit.
      let short = Span(location: 0, length: t.units - 1)
      XCTAssertFalse(FieldRange.covers(short, characters: nil, text: t.text), t.what)
      XCTAssertFalse(FieldRange.covers(short, characters: t.units, text: t.text), t.what)
      XCTAssertFalse(FieldRange.covers(Span(location: 1, length: t.units - 1), characters: nil, text: t.text), t.what)
      XCTAssertFalse(FieldRange.covers(Span(location: 1, length: t.units), characters: t.units, text: nil), t.what)
      // A caret is not, at either end.
      XCTAssertFalse(FieldRange.covers(FieldRange.end(of: t.text), characters: nil, text: t.text), t.what)
      XCTAssertFalse(FieldRange.covers(Span(location: 0, length: 0), characters: nil, text: t.text), t.what)
      // A selection that a field reports as reaching past the end of its text is the whole of it.
      XCTAssertTrue(FieldRange.covers(Span(location: 0, length: t.units + 1), characters: nil, text: t.text), t.what)
    }
    // As many units as this text has characters to read stop short of the emoji's second half.
    XCTAssertFalse(FieldRange.covers(Span(location: 0, length: 4), characters: nil, text: "ok \u{1F642}"))
  }

  func testTheFieldsOwnCountComesBeforeTheLengthOfItsValue() {
    // A field that holds more than its value reads is held to its own count.
    XCTAssertFalse(FieldRange.covers(Span(location: 0, length: 6), characters: 9, text: "Pier 9"))
    XCTAssertTrue(FieldRange.covers(Span(location: 0, length: 9), characters: 9, text: "Pier 9"))
    // The value is asked for only where the field gives no count.
    var asked = 0
    func value() -> String? { asked += 1; return "Pier 9" }
    XCTAssertTrue(FieldRange.covers(Span(location: 0, length: 6), characters: 6, text: value()))
    XCTAssertEqual(asked, 0)
    XCTAssertTrue(FieldRange.covers(Span(location: 0, length: 6), characters: nil, text: value()))
    XCTAssertEqual(asked, 1)
  }

  func testAnEmptyTextIsNeverCovered() {
    XCTAssertFalse(FieldRange.covers(Span(location: 0, length: 0), characters: 0, text: ""))
    XCTAssertFalse(FieldRange.covers(Span(location: 0, length: 3), characters: 0, text: "Pier 9"), "a field that counts nothing has nothing selected")
    XCTAssertFalse(FieldRange.covers(Span(location: 0, length: 0), characters: nil, text: ""))
    XCTAssertFalse(FieldRange.covers(Span(location: 0, length: 3), characters: nil, text: nil), "nor is a text that cannot be read")
  }

  func testACaretIsAtTheEndOnlyAfterTheLastUnitWithNothingSelected() {
    for t in texts {
      XCTAssertTrue(FieldRange.isEnd(Span(location: t.units, length: 0), of: t.text), t.what)
      XCTAssertFalse(FieldRange.isEnd(Span(location: t.units - 1, length: 0), of: t.text), t.what)
      XCTAssertFalse(FieldRange.isEnd(Span(location: t.units - 1, length: 1), of: t.text), "\(t.what): a selection that ends there is not a caret")
      XCTAssertFalse(FieldRange.isEnd(Span(location: 0, length: t.units), of: t.text), t.what)
      XCTAssertFalse(FieldRange.isEnd(Span(location: t.units + 1, length: 0), of: t.text), t.what)
    }
    XCTAssertTrue(FieldRange.isEnd(Span(location: 0, length: 0), of: ""), "the end of an empty text is its start")
    // By characters as they read, the caret of this text would be taken for one before its end.
    XCTAssertFalse(FieldRange.isEnd(Span(location: 4, length: 0), of: "ok \u{1F642}"))
  }

  func testAWrittenRangeIsLookedForSixTimesATwentiethOfASecondApart() {
    XCTAssertEqual(FieldRange.looks, 6)
    XCTAssertEqual(FieldRange.looksApart, 0.05)
  }
}

/// A caret that was written is looked for as a written selection is: an app can report it a moment after it took
/// the write. All strings are synthetic.
final class CaretLooksTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Search", value: "", frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func act(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private var keysPosted: String {
    mac.posted.compactMap { e -> String? in if case .key(let k) = e, k.down { return k.unicode }; return nil }.joined()
  }

  /// How the fake's field reports its caret, look by look: at the end from the look numbered `from` on (never, for
  /// nil). `pausesAt` is how many pauses the act had made at each look, so the pauses between two looks can be read.
  private var pausesAt: [Int] = []
  private func caretShows(from look: Int?) {
    pausesAt = []
    mac.caretShown = { [unowned self] _ in
      self.pausesAt.append(self.mac.paused.count)
      return look.map { self.pausesAt.count >= $0 } ?? false
    }
  }
  /// The pauses between the first look at the caret and the last.
  private var pausesBetweenLooks: [Double] {
    guard let first = pausesAt.first, let last = pausesAt.last else { return [] }
    return Array(mac.paused[first..<last])
  }

  /// A field the app does not name: it is clicked once for the keyboard, which leaves the caret where the click
  /// landed, and its caret takes a write. Keys land in the field once it has the keyboard, after what it holds.
  private func clickedForTheKeyboard(holding text: String) {
    mac.values["field"] = text
    mac.focused = "other"
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in
      if case .mouse(.up, _, _, _, _, _) = e { self.mac.focused = "field" }
      if case .key(let k) = e, k.down, let s = k.unicode, self.mac.focused == "field" { self.mac.values["field", default: ""] += s }
    }
    mac.onCaretToEnd = { $0 == "field" }
  }

  func testACaretThatShowsAMomentAfterItsWriteIsSaidToBeAtTheEnd() throws {
    clickedForTheKeyboard(holding: "harbour")
    caretShows(from: 3)
    let r = try act(.type, ref("field")) { $0.text = "!" }
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    XCTAssertEqual(r["caret_at_end"] as? Bool, true, "the third look found it there")
    XCTAssertEqual(pausesAt.count, 3, "and no look followed it")
    XCTAssertEqual(pausesBetweenLooks, [FieldRange.looksApart, FieldRange.looksApart])
    XCTAssertEqual(mac.log.filter { $0 == "caret-to-end field" }.count, 1, "the caret is written once")
    XCTAssertEqual(keysPosted, "!")
    XCTAssertEqual(mac.values["field"], "harbour!")
  }

  func testACaretThatNeverShowsIsLookedForSixTimesAndSaidNotToBeAtTheEnd() throws {
    clickedForTheKeyboard(holding: "harbour")
    caretShows(from: nil)
    let r = try act(.type, ref("field")) { $0.text = "!" }
    XCTAssertEqual(r["caret_at_end"] as? Bool, false)
    XCTAssertEqual(pausesAt.count, FieldRange.looks)
    XCTAssertEqual(pausesBetweenLooks, Array(repeating: FieldRange.looksApart, count: FieldRange.looks - 1), "five pauses between six looks")
    XCTAssertEqual(keysPosted, "!", "the text goes all the same, and the reply says where it may have gone")
  }

  func testACaretThatShowsAtOnceIsNotWaitedFor() throws {
    clickedForTheKeyboard(holding: "harbour")
    caretShows(from: 1)
    let r = try act(.type, ref("field")) { $0.text = "!" }
    XCTAssertEqual(r["caret_at_end"] as? Bool, true)
    XCTAssertEqual(pausesAt.count, 1)
    XCTAssertEqual(pausesBetweenLooks, [])
  }

  func testAFieldThatDoesNotTakeTheCaretIsNotLookedAt() throws {
    clickedForTheKeyboard(holding: "harbour")
    mac.onCaretToEnd = { _ in false }
    caretShows(from: 1)
    let r = try act(.type, ref("field")) { $0.text = "!" }
    XCTAssertEqual(r["caret_at_end"] as? Bool, false)
    XCTAssertEqual(pausesAt.count, 0, "a write the app refused left no caret to look for")
    XCTAssertFalse(mac.log.contains("caret? field"))
    XCTAssertEqual(keysPosted, "!")
  }

  /// The keys of a value into a field the app names, in an app with no Select All to press: the field is selected
  /// through its own selection. One that reports the whole of its text selected beforehand has its caret put at the
  /// end first, so that the report afterwards is the write's.
  private func selectedBeforehand() {
    mac.values["field"] = "Ferry ticket"
    mac.focused = "field"
    mac.wholeSelected = ["field"]
    mac.onCaretToEnd = { $0 == "field" }
    mac.onSelectWhole = { $0 == "field" }
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down, !k.flags.contains(.maskCommand), let s = k.unicode else { return }
      let whole = self.mac.wholeSelected.contains("field")
      self.mac.values["field"] = (whole ? "" : self.mac.values["field", default: ""]) + s
    }
  }

  func testTheCaretPutAtTheEndBeforeAFieldsOwnSelectionIsWaitedForToo() throws {
    selectedBeforehand()
    caretShows(from: 3)
    let r = try act(.setValue, ref("field")) { $0.text = "Pier 9"; $0.method = .event }
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "Pier 9")
    XCTAssertEqual(pausesAt.count, 3)
    XCTAssertEqual(pausesBetweenLooks, [FieldRange.looksApart, FieldRange.looksApart])
    XCTAssertEqual(mac.log.filter { $0 == "caret-to-end field" || $0 == "select-whole field" }, ["caret-to-end field", "select-whole field"])
  }

  func testAFieldWhoseCaretNeverShowsAtTheEndIsNotSelectedThroughItself() {
    selectedBeforehand()
    caretShows(from: nil)
    let e = error { try self.act(.setValue, self.ref("field")) { $0.text = "Pier 9"; $0.method = .event } }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "no_select_all")
    XCTAssertEqual(pausesAt.count, FieldRange.looks)
    XCTAssertEqual(pausesBetweenLooks, Array(repeating: FieldRange.looksApart, count: FieldRange.looks - 1))
    XCTAssertFalse(mac.log.contains("select-whole field"), "nothing was written to its selection")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
  }
}
